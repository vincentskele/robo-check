require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { setTimeout: delay } = require('node:timers/promises');
const { writeJsonAtomic } = require('./atomicJson');
const { Connection, clusterApiUrl, PublicKey } = require('@solana/web3.js');
const { HolderSubscriptions, TOKEN_PROGRAM } = require('./holderSubscriptions');
const { featureEnabled } = require('./featureSettings');
const { setting, readState, completeCommand } = require('./adminSettings');
const {
  dataDir,
  holdersFile,
  walletHoldingsFile,
  buildVerifiedAccountIndex,
  readVerifiedEntries,
  readHolders,
  readWalletHoldings,
} = require('./accountStore');

const oxen = process.env.COLLECTION === 'oxen';
const collectionMints = oxen
  ? require('./data/oxen-mintlist.json')
  : require('./data/solarians-mintlist.json').solariansMintList;
const solarianMints = new Set(collectionMints);
if (!solarianMints.size) throw new Error('Collection mint list is empty.');
console.log(`✅ Loaded ${solarianMints.size} collection mint(s)`);

const rpcUrl = process.env.SOLANA_RPC_URL || clusterApiUrl('mainnet-beta');
const connection = new Connection(rpcUrl, {
  commitment: 'confirmed',
  fetchMiddleware: (url, options, next) => next(url, { ...options, signal: AbortSignal.timeout(25000) }),
});
const rpcHostname = new URL(rpcUrl).hostname;
const supportsDas = ['mainnet.helius-rpc.com', 'devnet.helius-rpc.com', 'rpc.helius.xyz'].includes(rpcHostname);
const batchSize = 1000;
const batchCreditCost = 10 * Math.ceil(solarianMints.size / batchSize);
const priorityInterval = 2000;
const priorityRetryInterval = 30000;
const knownAccounts = new Map();
const retryAfter = new Map();
const pendingChecks = new Map();
const cachedWalletTokens = new Map();
const eventDelayMs = 5000;
let fullScanRequested = true;
let lastPriorityCheck = 0;
let lastScanMethod = null;
let lastScanFailed = false;
let lastStatusWrite = 0;
let phase = 'starting';
const monitor = oxen ? null : new HolderSubscriptions(rpcUrl, solarianMints, wallet => {
  // Keep the first event's deadline so an active wallet cannot postpone its
  // check indefinitely. A notification during a read queues another check.
  if (!pendingChecks.has(wallet)) pendingChecks.set(wallet, Date.now() + eventDelayMs);
}, () => { fullScanRequested = true; });

function readAccounts() {
  return buildVerifiedAccountIndex(readVerifiedEntries());
}

function walletSignature(account) {
  if (!account) return '';
  // Old verification records may have timestamps synthesized at read time.
  // Compare stable identity and link fields so those records remain checkable.
  const wallets = account.wallets.map(wallet => [wallet.walletAddress, wallet.verifiedAt, wallet.isPrimary]).sort();
  return JSON.stringify([account.twitterHandle, account.primaryWalletAddress, wallets]);
}

function readMetadata() {
  if (oxen) return {};
  return JSON.parse(fs.readFileSync(path.join(dataDir, 'metadata.json'), 'utf8'));
}

async function getTokenAccounts(wallet, retries = 3) {
  try {
    const pubkey = new PublicKey(wallet);
    await delay(setting('HOLDER_RPC_DELAY_MS'));
    const tokenAccounts = await connection.getParsedTokenAccountsByOwner(
      pubkey,
      { programId: TOKEN_PROGRAM },
      'confirmed'
    );
    const accounts = tokenAccounts.value
      .filter(acc => acc.account.data.parsed.info.tokenAmount.uiAmount > 0 &&
        solarianMints.has(acc.account.data.parsed.info.mint))
      .map(acc => ({ address: acc.pubkey.toBase58(), mint: acc.account.data.parsed.info.mint }));
    const mints = [...new Set(accounts.map(account => account.mint))];
    monitor.setTokenAccounts(wallet, mints, accounts);
    return mints;
  } catch (err) {
    console.error(`❌ Error fetching tokens for wallet ${wallet}: ${err.message}`);
    if (retries > 0) return getTokenAccounts(wallet, retries - 1);
    throw err;
  }
}

async function getAssetBatch(ids) {
  await delay(Math.max(setting('HOLDER_RPC_DELAY_MS'), 650));
  const response = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'holders', method: 'getAssetBatch', params: { ids } }),
    signal: AbortSignal.timeout(25000),
  });
  if (!response.ok) throw new Error(`Helius asset batch returned HTTP ${response.status}.`);
  const { result } = await response.json();
  if (!Array.isArray(result)) throw new Error('Helius asset batch returned an invalid result.');
  const expected = new Set(ids);
  for (const asset of result) {
    if (!expected.delete(asset?.id) || (!asset.burnt && !asset.ownership?.owner)) {
      throw new Error('Helius asset batch returned incomplete ownership data.');
    }
  }
  if (expected.size) throw new Error('Helius asset batch omitted requested mints.');
  return result;
}

// Metaplex Core assets have no SPL token accounts. Read the entire mint list
// once per scan and share the validated ownership snapshot across wallets.
async function getOxenOwnership(metadata) {
  const owners = new Map();
  const mints = [...solarianMints];
  for (let index = 0; index < mints.length; index += batchSize) {
    const assets = await getAssetBatch(mints.slice(index, index + batchSize));
    for (const asset of assets) {
      if (asset.burnt) continue;
      const image = asset.content?.links?.image;
      const trustedImage = typeof image === 'string' && /^https:\/\/(?:f2|gateway)\.pinit\.io\//.test(image);
      metadata[asset.id] = {
        name: asset.content?.metadata?.name || 'Oxen',
        image: trustedImage ? 'https://cdn.helius-rpc.com/cdn-cgi/image/width=256,format=auto/' + image : null,
      };
      const owner = asset.ownership.owner;
      if (!owners.has(owner)) owners.set(owner, []);
      owners.get(owner).push(asset.id);
    }
  }
  return owners;
}

function buildHolder(account, walletTokens, metadata) {
  const mints = new Set(account.wallets.flatMap(wallet => walletTokens.get(wallet.walletAddress)));
  if (!mints.size) return null;
  return {
    walletAddress: account.primaryWalletAddress || account.walletAddress || null,
    primaryWalletAddress: account.primaryWalletAddress || account.walletAddress || null,
    wallets: account.wallets,
    discordId: account.discordId,
    twitterHandle: account.twitterHandle || null,
    tokens: [...mints].sort().map(mint => ({ mint, metadata: metadata[mint] || null })),
  };
}

function buildWalletHoldings(account, walletTokens, metadata) {
  return {
    discordId: account.discordId,
    wallets: account.wallets.map(wallet => ({
      walletAddress: wallet.walletAddress,
      verifiedAt: wallet.verifiedAt,
      solarians: [...walletTokens.get(wallet.walletAddress)].sort().map(mint => {
        const details = metadata[mint] || {};
        const attributes = Array.isArray(details.attributes) ? details.attributes : [];
        return {
          mint,
          name: details.name || (oxen ? 'Oxen' : 'Solarian'),
          image: details.image || null,
          title: attributes.find(attribute => String(attribute?.trait_type).toLowerCase() === 'title')?.value || null,
        };
      }),
    })),
  };
}

function publishAccountSnapshot(file, records, previous) {
  records.sort((left, right) => String(left.discordId).localeCompare(String(right.discordId)));
  if (JSON.stringify(records) !== JSON.stringify(previous)) writeJsonAtomic(file, records);
}

function syncWallets(accounts) {
  monitor?.setEnabled(featureEnabled('liveHolderMonitoring'));
  const wallets = new Set([...accounts.values()].flatMap(account => account.wallets.map(wallet => wallet.walletAddress)));
  for (const wallet of pendingChecks.keys()) if (!wallets.has(wallet)) pendingChecks.delete(wallet);
  for (const wallet of cachedWalletTokens.keys()) if (!wallets.has(wallet)) cachedWalletTokens.delete(wallet);
  monitor?.setWallets(wallets);
  return wallets;
}

// Only this process writes holders.json. Prioritize new links and wallet events,
// even while a full scan is running. Publish only complete account results.
async function refreshPriorityAccounts(priorityResults = new Map(), metadata) {
  let ownership;
  const accounts = readAccounts();
  syncWallets(accounts);
  const ids = new Set([...accounts.keys(), ...knownAccounts.keys()]);
  for (const id of ids) {
    const account = accounts.get(id);
    const signature = walletSignature(account);
    const changed = signature !== (knownAccounts.get(id) || '');
    const wallets = account?.wallets.map(wallet => wallet.walletAddress) || [];
    const dirty = wallets.filter(wallet => pendingChecks.has(wallet) && pendingChecks.get(wallet) <= Date.now());
    if ((!changed && !dirty.length) || Date.now() < (retryAfter.get(id) || 0)) continue;
    const toCheck = changed ? wallets : wallets.filter(wallet => dirty.includes(wallet) || !cachedWalletTokens.has(wallet));
    try {
      const results = new Map();
      for (const wallet of toCheck) {
        pendingChecks.delete(wallet);
        if (oxen) {
          ownership ||= await getOxenOwnership(metadata ||= readMetadata());
          results.set(wallet, ownership.get(wallet) || []);
        } else {
          results.set(wallet, await getTokenAccounts(wallet));
        }
      }
      // A wallet might have been unlinked or relinked while RPC calls ran.
      const latestAccount = readAccounts().get(id);
      if (walletSignature(latestAccount) !== signature) continue;
      const allResults = new Map(wallets.map(wallet => [wallet, results.get(wallet) || cachedWalletTokens.get(wallet)]));
      const holder = latestAccount ? buildHolder(latestAccount, allResults, metadata ||= readMetadata()) : null;
      const previousWalletHoldings = readWalletHoldings();
      const holdings = previousWalletHoldings.filter(entry => String(entry.discordId) !== id);
      if (latestAccount) holdings.push(buildWalletHoldings(latestAccount, allResults, metadata));
      publishAccountSnapshot(walletHoldingsFile, holdings, previousWalletHoldings);
      const previous = readHolders();
      const holders = previous.filter(entry => String(entry.discordId) !== id);
      if (holder) holders.push(holder);
      publishAccountSnapshot(holdersFile, holders, previous);
      if (signature) knownAccounts.set(id, signature);
      else knownAccounts.delete(id);
      retryAfter.delete(id);
      for (const [wallet, mints] of results) {
        cachedWalletTokens.set(wallet, mints);
        priorityResults.set(wallet, mints);
      }
      lastPriorityCheck = Date.now();
      console.log(`✅ Priority holder check completed for Discord ID ${id}.`);
    } catch (error) {
      retryAfter.set(id, Date.now() + priorityRetryInterval);
      for (const wallet of toCheck) {
        if (!pendingChecks.has(wallet)) pendingChecks.set(wallet, Date.now());
      }
      console.error('❌ Priority holder check failed; retrying:', error.message);
    }
  }
  monitor?.sync();
  if (phase === 'full_scan') publishMonitorStatus();
}

async function generateHoldersList() {
  console.log(`🔄 Running generateHoldersList at ${new Date().toLocaleString()}`);
  const metadata = readMetadata();
  const accounts = readAccounts();
  const wallets = syncWallets(accounts);
  const walletTokens = new Map();
  const priorityResults = new Map();
  const checkPriority = () => refreshPriorityAccounts(priorityResults, metadata);
  if (!oxen) await checkPriority();

  const scanCollection = oxen || (supportsDas && wallets.size > batchCreditCost);
  if (oxen) {
    const ownership = wallets.size ? await getOxenOwnership(metadata) : new Map();
    for (const wallet of wallets) walletTokens.set(wallet, ownership.get(wallet) || []);
  } else if (scanCollection) {
    console.log(`🔎 Scanning collection in batches for ${wallets.size} linked wallets.`);
    for (const wallet of wallets) walletTokens.set(wallet, []);
    const mints = [...solarianMints];
    for (let index = 0; index < mints.length; index += batchSize) {
      const assets = await getAssetBatch(mints.slice(index, index + batchSize));
      for (const asset of assets) {
        const owner = asset.ownership?.owner;
        if (!asset.burnt && walletTokens.has(owner)) walletTokens.get(owner).push(asset.id);
      }
      await checkPriority();
    }
  } else {
    console.log(`🔎 Scanning ${wallets.size} individual wallets.`);
    for (const wallet of wallets) {
      walletTokens.set(wallet, await getTokenAccounts(wallet));
      priorityResults.delete(wallet);
      await checkPriority();
    }
  }

  for (const [wallet, mints] of priorityResults) walletTokens.set(wallet, mints);
  const latestAccounts = readAccounts();
  const previousHolders = readHolders();
  const previous = new Map(previousHolders.map(holder => [String(holder.discordId), holder]));
  const previousWalletHoldings = readWalletHoldings();
  const previousHoldings = new Map(previousWalletHoldings.map(entry => [String(entry.discordId), entry]));
  const holders = [];
  const holdings = [];
  const completedAccounts = [];
  for (const [id, account] of latestAccounts) {
    // Preserve an existing holder if a newly changed wallet has not been checked yet.
    const signature = walletSignature(account);
    if (!account.wallets.every(wallet => walletTokens.has(wallet.walletAddress)) ||
        (signature !== walletSignature(accounts.get(id)) && signature !== knownAccounts.get(id))) {
      if (previous.has(id)) holders.push(previous.get(id));
      if (previousHoldings.has(id)) holdings.push(previousHoldings.get(id));
      continue;
    }
    const holder = buildHolder(account, walletTokens, metadata);
    if (holder) holders.push(holder);
    holdings.push(buildWalletHoldings(account, walletTokens, metadata));
    completedAccounts.push([id, signature]);
  }

  publishAccountSnapshot(walletHoldingsFile, holdings, previousWalletHoldings);
  publishAccountSnapshot(holdersFile, holders, previousHolders);
  const latestWallets = syncWallets(latestAccounts);
  for (const [wallet, mints] of walletTokens) {
    if (!latestWallets.has(wallet)) continue;
    cachedWalletTokens.set(wallet, mints);
    if (scanCollection && !priorityResults.has(wallet)) monitor?.setTokenAccounts(wallet, mints);
  }
  monitor?.sync();
  for (const [id, signature] of completedAccounts) {
    knownAccounts.set(id, signature);
    retryAfter.delete(id);
  }
  lastScanMethod = scanCollection ? 'collection' : 'wallets';
  console.log(`🎉 Holders list checked at ${new Date().toLocaleString()}`);
}

// On restart, prioritize accounts verified since the last published snapshot.
const lastPublished = fs.existsSync(holdersFile) ? fs.statSync(holdersFile).mtimeMs : 0;
for (const [id, account] of readAccounts()) {
  if (!lastPublished || account.wallets.every(wallet => Number(wallet.verifiedAt) <= lastPublished)) {
    knownAccounts.set(id, walletSignature(account));
  }
}

let running = false;
let lastFullScan = 0;
let fullScanRetryAfter = 0;

function scanIntervalMs() {
  const interval = setting('GENERATE_HOLDERS_INTERVAL');
  if (oxen) return featureEnabled('liveHolderMonitoring') ? Math.min(interval, 300000) : interval;
  return monitor.healthy ? interval : Math.min(interval, 900000);
}

function publishMonitorStatus(force = false) {
  const now = Date.now();
  const intervalMs = setting('GENERATE_HOLDERS_INTERVAL');
  const fallbackIntervalMs = oxen ? scanIntervalMs() : Math.min(intervalMs, 900000);
  if (!force && now - lastStatusWrite < 10000) return;
  try {
    writeJsonAtomic(path.join(dataDir, 'holder-status.json'), {
      updatedAt: now, phase, lastFullScan: lastFullScan || null, lastPriorityCheck: lastPriorityCheck || null,
      lastScanMethod, lastScanFailed, pendingWalletChecks: pendingChecks.size, retryingAccounts: retryAfter.size,
      scanIntervalMs: intervalMs, fallbackIntervalMs, subscriptions: monitor?.status() || {
        enabled: false, healthy: false, activeSubscriptions: 0, connectedSockets: 0,
      },
    });
    lastStatusWrite = now;
  } catch (error) {
    console.error('❌ Unable to publish holder monitoring status:', error.message);
  }
}

async function runHolderChecks() {
  if (running) return;
  running = true;
  try {
    monitor?.setEnabled(featureEnabled('liveHolderMonitoring'));
    const now = Date.now();
    const scanInterval = scanIntervalMs();
    const commands = readState().commands.filter(command => !command.completedAt);
    const scans = commands.filter(command => command.type === 'holderScan');
    const checks = commands.filter(command => command.type === 'walletCheck');
    if (scans.length) fullScanRequested = true;
    const accounts = readAccounts();
    const linked = new Set([...accounts.values()].flatMap(account => account.wallets.map(wallet => wallet.walletAddress)));
    for (const command of checks) {
      if (!linked.has(command.target)) completeCommand(command.id, 'wallet unlinked');
      else if (!pendingChecks.has(command.target)) pendingChecks.set(command.target, now);
    }
    if (now >= fullScanRetryAfter && (fullScanRequested || now - lastFullScan >= scanInterval)) {
      fullScanRequested = false;
      phase = 'full_scan';
      publishMonitorStatus(true);
      try {
        await generateHoldersList();
        lastFullScan = Date.now();
        lastScanFailed = false;
        for (const command of scans) completeCommand(command.id);
      } catch (error) {
        fullScanRequested = true;
        fullScanRetryAfter = Date.now() + priorityRetryInterval;
        lastScanFailed = true;
        throw error;
      }
    } else {
      phase = 'priority';
      await refreshPriorityAccounts();
    }
    for (const command of checks) {
      if (linked.has(command.target) && !pendingChecks.has(command.target) && cachedWalletTokens.has(command.target)) completeCommand(command.id);
    }
  } catch (error) {
    console.error('❌ Holder generation failed; keeping the previous holders list:', error.message);
  } finally {
    running = false;
    const fullScanFinished = phase === 'full_scan';
    phase = 'idle';
    publishMonitorStatus(fullScanFinished);
  }
}

runHolderChecks();
setInterval(runHolderChecks, priorityInterval);
console.log('⏳ Holder monitoring started. Scan timing follows runtime settings.');
