const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { PermissionFlagsBits } = require('discord.js');
const { dataDir, buildVerifiedAccountIndex, readVerifiedEntries } = require('./accountStore');
const { writeJsonAtomic } = require('./atomicJson');
const { identifyTransfer, assessRoyalty, rpcCall } = require('./royalties');
const { formatSol, parseMarketplaceEvents, mmmSaleInstruction, mmmSaleFromLogs } = require('./marketplaceEvents');
const { MarketplaceInbox } = require('./marketplaceInbox');
const { heliusApiKey, marketplaceWebhookUrl, ensureMarketplaceWebhook, pauseMarketplaceWebhook } = require('./marketplaceWebhook');
const { readFeatureSettings, marketplaceEnabled, marketplaceEventEnabled } = require('./featureSettings');
const { setting } = require('./adminSettings');
const { archiveEvents } = require('./marketplaceHistory');

const SENT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const RETRY_MS = 30000;
const RELIST_COOLDOWN_MS = 4 * 60 * 60 * 1000;

function walletLabel(wallet, linkedAccounts = new Map(), includeLinkedWallet = true) {
  const id = linkedAccounts.get(wallet);
  const short = `${wallet.slice(0, 3)}…${wallet.slice(-3)}`;
  const link = `[${short}](https://explorer.solana.com/address/${encodeURIComponent(wallet)})`;
  if (!id) return link;
  return includeLinkedWallet ? `<@${id}> (${link})` : `<@${id}>`;
}

function royaltyLabel(audit) {
  switch (audit?.status) {
    case 'meets_target': return 'PAID';
    case 'below_target':
    case 'no_payout_observed': return 'UNPAID';
    default: return null;
  }
}

function buildMarketplaceMessage(event, metadata = {}, audit, linkedAccounts = new Map()) {
  const sale = event.type === 'sale';
  const fields = [
    { name: 'Price', value: formatSol(event.price), inline: true },
    { name: 'Marketplace', value: event.marketplace, inline: true },
    { name: event.sellerIsEscrow ? 'Escrow source' : sale ? 'Seller' : 'Listed by', value: walletLabel(event.seller, linkedAccounts), inline: true },
  ];
  if (sale) {
    fields.push({ name: 'Buyer', value: walletLabel(event.buyer, linkedAccounts), inline: true });
    const royalties = royaltyLabel(audit);
    if (royalties) fields.push({ name: 'Royalties', value: royalties, inline: true });
  }
  const title = Array.isArray(metadata.attributes) && metadata.attributes.find(attr => attr?.trait_type === 'Title')?.value;
  if (typeof title === 'string' && title.trim()) fields.push({ name: 'Title', value: title.trim().slice(0, 1024), inline: true });
  const mint = encodeURIComponent(event.mint);
  const webhook = marketplaceWebhookUrl(process.env.BASE_URL);
  const transactionUrl = new URL(`/tx/${encodeURIComponent(event.signature)}`, webhook || 'https://explorer.solana.com');
  const marketplaceUrl = event.marketplace === 'Tensor' ? `https://www.tensor.trade/item/${mint}` : `https://magiceden.io/item-details/${mint}`;
  const embed = {
    title: String(metadata.name || `Solarian ${event.mint.slice(0, 6)}`).slice(0, 256),
    url: marketplaceUrl,
    color: sale ? 0x56c5a0 : 0xf2a24b,
    description: sale
      ? `Congrats ${walletLabel(event.buyer, linkedAccounts, false)} on the purchase! 🎉\n[View transaction](${transactionUrl})`
      : `🟠 Solarian listed · [View transaction](${transactionUrl})`,
    fields, footer: { text: 'ROBO-CHECK • Solarians' },
    timestamp: new Date(event.blockTime ? event.blockTime * 1000 : event.receivedAt || Date.now()).toISOString(),
  };
  if (typeof metadata.image === 'string' && /^https:\/\//i.test(metadata.image)) embed.image = { url: metadata.image };
  return {
    embeds: [embed], allowedMentions: { parse: [] },
    // Discord enforces a nonce during its recent message window. The persisted
    // outbox also suppresses later duplicate stream deliveries.
    nonce: crypto.createHash('sha256').update(event.id).digest('hex').slice(0, 24), enforceNonce: true,
  };
}

async function attachSaleArtwork(message) {
  const embed = message.embeds[0];
  const url = embed.image?.url;
  if (!url || !/^https:\/\/arweave\.net\/[\w-]{43}$/i.test(url)) return;

  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const extension = {
      'image/gif': 'gif',
      'image/png': 'png',
      'image/jpeg': 'jpg',
      'image/webp': 'webp',
    }[response.headers.get('content-type')?.split(';')[0]];
    if (!extension) return;

    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > 10 * 1024 * 1024) return;
      chunks.push(chunk);
    }
    if (!size) return;
    const name = `solarian.${extension}`;
    message.files = [{ attachment: Buffer.concat(chunks), name }];
    embed.image.url = `attachment://${name}`;
  } catch (error) {
    console.warn('⚠️ Using the original sale artwork URL:', error.message);
  }
}

async function auditMarketplaceSale(rpcUrl, event) {
  const options = { encoding: 'jsonParsed', commitment: 'confirmed', maxSupportedTransactionVersion: 0 };
  let transaction = await rpcCall(rpcUrl, 'getTransaction', [event.signature, options]);
  for (let i = 0; !transaction && i < 2; i++) {
    await delay(750);
    transaction = await rpcCall(rpcUrl, 'getTransaction', [event.signature, options]);
  }
  if (!transaction?.meta || transaction.meta.err) return null;
  const transfer = identifyTransfer(transaction.meta);
  if (!transfer || transfer.mint !== event.mint || transfer.to !== event.buyer) return null;
  await delay(650);
  const asset = await rpcCall(rpcUrl, 'getAsset', { id: event.mint });
  const price = BigInt(event.price);
  const marketplaceSale = event.creatorFee === undefined ? null : {
    price: BigInt(event.royaltyBase ?? event.price), fee: BigInt(event.creatorFee), marketplace: event.marketplace,
  };
  // Use the decoded marketplace seller when a listing was held by escrow.
  return assessRoyalty(transaction, asset, { ...transfer, from: event.seller, to: event.buyer }, price, marketplaceSale);
}

class MarketplaceOutbox {
  constructor(file, send) {
    this.file = file;
    this.send = send;
    const stored = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
    if (!Array.isArray(stored)) throw new Error('Invalid marketplace outbox.');
    this.entries = new Map(stored.map(entry => [entry.event.id, entry]));
    this.unarchived = new Set(stored.filter(entry => entry.delivery === 'sent'));
    this.archive();
    this.running = false;
  }

  archive() {
    if (!this.unarchived.size) return;
    try {
      archiveEvents(path.dirname(this.file), this.unarchived);
      this.unarchived.clear();
    } catch (error) {
      console.error('Marketplace archive failed, retrying:', error.message);
    }
  }

  save() {
    const cutoff = Date.now() - SENT_RETENTION_MS;
    const retained = [...this.entries.values()].filter(entry =>
      !entry.sentAt || entry.sentAt >= cutoff || this.unarchived.has(entry));
    writeJsonAtomic(this.file, retained);
    this.entries = new Map(retained.map(entry => [entry.event.id, entry]));
  }

  enqueue(events) {
    const added = [];
    for (const event of events) {
      if (this.entries.has(event.id)) continue;
      added.push(event.id);
      this.entries.set(event.id, { event: { ...event, receivedAt: event.receivedAt || Date.now() }, sentAt: null, retryAt: 0 });
    }
    if (!added.length) return;
    try { this.save(); }
    catch (error) {
      for (const id of added) this.entries.delete(id);
      throw error;
    }
    void this.drain();
  }

  isRecentRelist(event) {
    if (event.type !== 'listing') return false;
    const cutoff = Date.now() - RELIST_COOLDOWN_MS;
    for (const { event: previous, sentAt, delivery } of this.entries.values()) {
      if (delivery === 'sent' && sentAt > cutoff && previous.type === 'listing' &&
          previous.mint === event.mint && previous.seller === event.seller) return true;
    }
    return false;
  }

  async drain() {
    if (this.running) return;
    this.running = true;
    try {
      this.archive();
      for (const entry of this.entries.values()) {
        if (entry.sentAt || entry.retryAt > Date.now()) continue;
        try {
          if (this.isRecentRelist(entry.event)) {
            entry.delivery = 'relist';
          } else {
            entry.delivery = await this.send(entry.event) === false ? 'skipped' : 'sent';
          }
          entry.sentAt = Date.now();
          this.save();
          if (entry.delivery === 'sent') {
            this.unarchived.add(entry);
            this.archive();
          }
        } catch (error) {
          entry.sentAt = null;
          entry.retryAt = Date.now() + RETRY_MS;
          console.error('❌ Marketplace announcement failed; retrying:', error.message);
          this.save();
        }
      }
    } catch (error) {
      console.error('❌ Marketplace outbox could not be saved:', error.message);
    } finally {
      this.running = false;
    }
  }
}

function decodedMarketplaceEvents(decoded, mmmSale) {
  if (decoded?.parserStatus !== 'OK' || !decoded.parsed) return null;
  const { transactionStatus, error, blockTime, tokenTransfers, instructions } = decoded.parsed;
  if (!Array.isArray(instructions)) return null;
  return parseMarketplaceEvents({
    transaction: { signature: decoded.signature, status: transactionStatus === 'OK' ? 'ok' : 'error', error, blockTime, tokenTransfers, mmmSale },
    instructions,
  });
}

async function decodeMarketplaceBatch(apiKey, signatures, request = fetch) {
  const endpoint = new URL('https://mainnet.helius-rpc.com/v1/parsed-events/transactions');
  endpoint.searchParams.set('api-key', apiKey);
  const response = await request(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ transactions: signatures }), signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw new Error(`Marketplace decoder returned HTTP ${response.status}.`);
  const result = await response.json();
  if (!Array.isArray(result)) throw new Error('Marketplace decoder returned invalid data.');
  const events = new Map();
  const rpcUrl = new URL('https://mainnet.helius-rpc.com/');
  rpcUrl.searchParams.set('api-key', apiKey);
  for (const decoded of result) {
    let mmmSale;
    if (decoded.parserStatus === 'OK' && decoded.parsed?.transactionStatus === 'OK' &&
        decoded.parsed.instructions?.some(mmmSaleInstruction)) {
      try {
        const transaction = await rpcCall(rpcUrl, 'getTransaction', [decoded.signature, {
          encoding: 'jsonParsed', commitment: 'confirmed', maxSupportedTransactionVersion: 0,
        }], request);
        if (!transaction?.meta) continue;
        if (!transaction.meta.err) mmmSale = mmmSaleFromLogs(transaction.meta.logMessages);
      } catch {
        // Retry this signature if the chain data was temporarily unavailable.
        continue;
      }
    }
    events.set(decoded.signature, decodedMarketplaceEvents(decoded, mmmSale));
  }
  return events;
}

class MarketplaceInboxWorker {
  constructor(inbox, outbox, decode, enabledTypes, acceptEntry = () => true, acceptEvent = () => true) {
    this.inbox = inbox;
    this.outbox = outbox;
    this.decode = decode;
    this.enabledTypes = enabledTypes;
    this.acceptEntry = acceptEntry;
    this.acceptEvent = acceptEvent;
    this.running = false;
  }

  async drain() {
    if (this.running) return;
    this.running = true;
    const completed = new Set();
    const retry = new Set();
    try {
      const pending = this.inbox.pending().filter(entry => {
        if (this.acceptEntry(entry)) return true;
        completed.add(entry.signature);
        return false;
      });
      if (!pending.length) return;
      for (const entry of pending) retry.add(entry.signature);
      const decoded = await this.decode(pending.map(entry => entry.signature));
      for (const entry of pending) {
        const events = decoded.get(entry.signature);
        if (!events) continue;
        // Queue events durably before acknowledging their source signature.
        this.outbox.enqueue(events.map(event => ({ ...event, receivedAt: entry.receivedAt }))
          .filter(event => this.enabledTypes.has(event.type) && this.acceptEvent(event)));
        completed.add(entry.signature);
        retry.delete(entry.signature);
      }
    } catch (error) {
      console.error('❌ Marketplace decoding failed; retrying:', error.message);
    } finally {
      try { this.inbox.update(completed, retry); }
      catch (error) { console.error('❌ Marketplace inbox could not be updated:', error.message); }
      this.running = false;
    }
  }
}

async function createMarketplaceWorkers(client) {
  const config = { sale: setting('SOLARIAN_SALES_CHANNEL_ID'), listing: setting('SOLARIAN_LISTINGS_CHANNEL_ID') };
  if (!config.sale || !config.listing) {
    const guild = await client.guilds.fetch(process.env.GUILD_ID);
    const available = await guild.channels.fetch();
    for (const [type, name] of [['sale', 'sales'], ['listing', 'listings']]) {
      if (config[type]) continue;
      const matches = [...available.values()].filter(channel => channel?.isTextBased() &&
        new RegExp(`(?:^|[^a-z])${name}$`, 'i').test(channel.name));
      if (matches.length === 1) config[type] = matches[0].id;
    }
  }
  if (!config.sale && !config.listing) throw new Error('No sales or listings channels were found.');
  const channels = {};
  for (const [type, id] of Object.entries(config)) {
    if (!id) continue;
    try {
      const channel = await client.channels.fetch(id);
      const required = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks];
      if (!channel?.isTextBased() || channel.guildId !== process.env.GUILD_ID || !channel.permissionsFor(client.user)?.has(required)) {
        throw new Error('Channel must belong to the configured server and allow messages and embeds.');
      }
      channels[type] = channel;
    } catch (error) {
      console.error(`❌ Marketplace ${type} channel unavailable:`, error.message);
    }
  }
  if (!Object.keys(channels).length) throw new Error('No marketplace channels are available.');
  const rpcUrl = process.env.SOLANA_RPC_URL;
  const apiKey = heliusApiKey(rpcUrl);
  fs.mkdirSync(dataDir, { recursive: true });
  const metadataFile = path.join(dataDir, 'metadata.json');
  let metadata = {};
  let metadataMtime = 0;
  function readMetadata(mint) {
    try {
      const mtime = fs.statSync(metadataFile).mtimeMs;
      if (metadataMtime !== mtime) {
        metadata = JSON.parse(fs.readFileSync(metadataFile, 'utf8'));
        metadataMtime = mtime;
      }
    } catch (error) {
      console.warn('⚠️ Marketplace artwork metadata unavailable:', error.message);
    }
    return metadata[mint] || {};
  }
  const outbox = new MarketplaceOutbox(path.join(dataDir, 'marketplace-outbox.json'), async event => {
    if (!marketplaceEventEnabled(event)) return false;
    if (!channels[event.type]) throw new Error('Marketplace channel is unavailable.');
    const linked = new Map();
    try {
      for (const account of buildVerifiedAccountIndex(readVerifiedEntries()).values()) {
        for (const wallet of account.wallets) linked.set(wallet.walletAddress, account.discordId);
      }
    } catch (error) { console.warn('⚠️ Marketplace linked wallet lookup failed:', error.message); }
    let audit = null;
    if (event.type === 'sale' && readFeatureSettings().marketplaceRoyalties.enabled) {
      try { audit = await auditMarketplaceSale(rpcUrl, event); }
      catch { console.warn('⚠️ Marketplace royalty evidence unavailable for this sale.'); }
    }
    const message = buildMarketplaceMessage(event, readMetadata(event.mint), audit, linked);
    if (event.type === 'sale' && channels.sale.permissionsFor(client.user)?.has(PermissionFlagsBits.AttachFiles)) {
      await attachSaleArtwork(message);
    }
    if (!marketplaceEventEnabled(event)) return false;
    await channels[event.type].send(message);
    console.log(`✅ Posted Solarian ${event.type} to Discord (${event.marketplace}).`);
  });
  const inbox = new MarketplaceInbox(path.join(dataDir, 'marketplace-inbox.json'));
  const worker = new MarketplaceInboxWorker(inbox, outbox, signatures => decodeMarketplaceBatch(apiKey, signatures), new Set(Object.keys(channels)), entry => {
    const settings = readFeatureSettings();
    return marketplaceEnabled(settings) && entry.receivedAt >= (settings.marketplaceFeed.updatedAt || 0);
  }, marketplaceEventEnabled);
  return { worker, outbox, channels: Object.keys(channels) };
}

async function startMarketplaceFeed(client) {
  const config = {
    rpcUrl: process.env.SOLANA_RPC_URL,
    baseUrl: process.env.BASE_URL,
    secret: process.env.DISCORD_ACCOUNT_TOKEN_SECRET || process.env.DISCORD_CLIENT_SECRET || process.env.CLIENT_SECRET || process.env.TOKEN,
    dataDir,
  };
  const webhookFile = path.join(dataDir, 'marketplace-webhook.json');
  const statusFile = path.join(dataDir, 'marketplace-status.json');
  fs.mkdirSync(dataDir, { recursive: true });
  let needsPause = false;
  if (fs.existsSync(webhookFile)) {
    try { needsPause = JSON.parse(fs.readFileSync(webhookFile, 'utf8')).active !== false; }
    catch { needsPause = true; }
  }
  let workers;
  let workerSelection;
  let configured = false;
  let previousSelection;
  let running = false;
  let retryAt = 0;
  let previousStatus;
  let lastReport = 0;

  function report(state, message) {
    const status = { state, message, channels: workers?.channels || [] };
    const serialized = JSON.stringify(status);
    if (serialized === previousStatus && Date.now() - lastReport < 30000) return;
    writeJsonAtomic(statusFile, { ...status, updatedAt: Date.now() });
    previousStatus = serialized;
    lastReport = Date.now();
  }

  async function tick() {
    if (running) return;
    running = true;
    try {
      const settings = readFeatureSettings();
      const enabled = marketplaceEnabled(settings);
      const selection = [settings.marketplaceFeed.enabled, settings.marketplaceSales.enabled, settings.marketplaceListings.enabled].join(':');
      if (selection !== previousSelection) {
        previousSelection = selection;
        if (!enabled) configured = false;
        retryAt = 0;
      }
      if (!enabled) {
        if (needsPause) {
          if (Date.now() < retryAt) return;
          report('pausing', 'Pausing the Helius webhook. Announcements are disabled.');
          await pauseMarketplaceWebhook(config);
          needsPause = false;
        }
        report('disabled', 'Marketplace announcements and event intake are disabled.');
        return;
      }
      const channelSelection = JSON.stringify([setting('SOLARIAN_SALES_CHANNEL_ID'), setting('SOLARIAN_LISTINGS_CHANNEL_ID')]);
      if (workerSelection !== channelSelection) {
        if (workers?.worker.running || workers?.outbox.running) return;
        workers = null;
        workerSelection = channelSelection;
        retryAt = 0;
      }
      if (!workers) {
        if (Date.now() < retryAt) return;
        report('starting', 'Connecting to the configured Discord channels.');
        workers = await createMarketplaceWorkers(client);
      }
      const currentSettings = readFeatureSettings();
      if (!marketplaceEnabled(currentSettings)) return;
      const enabledChannels = workers.channels.filter(type => type === 'sale' ? currentSettings.marketplaceSales.enabled : currentSettings.marketplaceListings.enabled);
      if (!enabledChannels.length) {
        if (needsPause && Date.now() >= retryAt) {
          await pauseMarketplaceWebhook(config);
          needsPause = false;
          configured = false;
        }
        report('waiting', 'No enabled announcement channel is available. Check the configured sales and listings channels.');
        return;
      }
      void workers.worker.drain();
      void workers.outbox.drain();
      if (!configured && Date.now() >= retryAt) {
        if (!marketplaceWebhookUrl(config.baseUrl)) {
          report('waiting', 'A public HTTPS BASE_URL is required to register the marketplace webhook.');
          return;
        }
        report('starting', 'Registering the marketplace event webhook.');
        needsPause = true;
        const registered = await ensureMarketplaceWebhook(config);
        configured = registered.status === 'configured';
        if (configured) console.log(`✅ Helius marketplace webhook configured for ${registered.addressCount} Solarians.`);
      }
      if (configured) report('active', `Marketplace event intake is active for ${enabledChannels.map(type => type === 'sale' ? 'sales' : 'listings').join(' and ')}.`);
    } catch (error) {
      retryAt = Date.now() + 60000;
      console.error('❌ Marketplace feed state update failed; retrying:', error.message);
      try { report('error', 'Marketplace configuration could not be updated. Retrying in one minute.'); }
      catch (statusError) { console.error('❌ Marketplace status could not be saved:', statusError.message); }
    } finally {
      running = false;
    }
  }
  setInterval(() => { void tick(); }, 3000);
  await tick();
}

module.exports = { startMarketplaceFeed, MarketplaceOutbox, MarketplaceInboxWorker, buildMarketplaceMessage, auditMarketplaceSale, royaltyLabel, decodedMarketplaceEvents, decodeMarketplaceBatch };
