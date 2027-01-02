const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { Keypair } = require('@solana/web3.js');
const { solariansMintList } = require('../src/data/solarians-mintlist.json');
const { TENSOR, MAGIC_EDEN, MAGIC_EDEN_MMM, parseMarketplaceEvents, mmmSaleFromLogs } = require('../src/marketplaceEvents');
const { MarketplaceInbox, marketplaceSignatures, marketplaceWebhookAuth, validWebhookAuth } = require('../src/marketplaceInbox');
const { marketplaceWebhookConfig, ensureMarketplaceWebhook, pauseMarketplaceWebhook } = require('../src/marketplaceWebhook');
const { marketplaceEnabled, marketplaceEventEnabled } = require('../src/featureSettings');
const { MarketplaceOutbox, MarketplaceInboxWorker, decodedMarketplaceEvents, decodeMarketplaceBatch, buildMarketplaceMessage, royaltyLabel } = require('../src/marketplaceFeed');

const [mint, otherMint] = solariansMintList;
const address = () => Keypair.generate().publicKey.toBase58();
const seller = address(), buyer = address(), escrow = address();
const signature = '1'.repeat(64), signature2 = '2'.repeat(64);
const data = (instructions, tokenTransfers = [], firstSignature = signature, status = 'ok') => ({ transaction: { signature: firstSignature, status, error: status === 'ok' ? null : 'failed', blockTime: 1750000000, tokenTransfers }, instructions });
const tensorEvent = (kind, event) => ({ programId: TENSOR, instructionName: 'tcomp_noop', instructionIndex: 2, decoded: { args: { event: { [kind]: [event] } } } });
const maker = { asset_id: mint, amount: '1500000000', bid_id: null, currency: null, private_taker: null, quantity: 1, maker: seller };
const taker = { asset_id: mint, amount: '1000000000', creator_fee: '50000000', currency: null, bid_id: 'bid', taker: seller };
const tokenTransfer = (from, to) => ({ mint, fromUserAccount: from, toUserAccount: to, decimals: 0, rawTokenAmount: 1 });
const magic = (name, mintAddress = mint, amount = '1442000000') => ({ programId: MAGIC_EDEN, instructionName: name,
  decoded: { args: { buyer_price: amount, token_size: '1' }, accounts: [{ name: 'token_mint', pubkey: mintAddress }, { name: 'wallet', pubkey: seller }, { name: 'seller', pubkey: seller }, { name: 'buyer', pubkey: buyer }] } });
const decoded = (sig, instructions, tokenTransfers = []) => ({ signature: sig, parserStatus: 'OK', parsed: { transactionStatus: 'OK', error: null, instructions, tokenTransfers, blockTime: 1750000000 } });
const raw = (sig, program = TENSOR, mintAddress = mint, err = null) => ({ blockTime: 1750000000, transaction: { signatures: [sig], message: { accountKeys: [seller, program, mintAddress], instructions: [{ programIdIndex: 1 }] } }, meta: { err, innerInstructions: [], loadedAddresses: { writable: [], readonly: [] }, preTokenBalances: [], postTokenBalances: [] } });

async function eventually(fn) {
  for (let i = 0; i < 50; i++) {
    if (fn()) return;
    await delay(20);
  }
  assert.fail('Expected asynchronous operation to complete');
}

test('marketplace parser identifies Tensor sales, listings and cancellations, and Magic Eden sales and listings', () => {
  const listing = parseMarketplaceEvents(data([tensorEvent('Maker', maker), tensorEvent('Maker', maker)]));
  assert.equal(listing.length, 1);
  assert.deepEqual([listing[0].type, listing[0].price, listing[0].seller], ['listing', '1500000000', seller]);
  for (const cancelled of [{ quantity: 0 }, { bid_id: 'bid' }, { private_taker: buyer }, { currency: address() }, { asset_id: address() }]) {
    assert.deepEqual(parseMarketplaceEvents(data([tensorEvent('Maker', { ...maker, ...cancelled })])), []);
  }
  const sale = parseMarketplaceEvents(data([tensorEvent('Taker', taker)], [tokenTransfer(seller, escrow), tokenTransfer(escrow, buyer)]));
  assert.equal(sale.length, 1);
  assert.equal(sale[0].buyer, buyer);
  assert.equal(sale[0].seller, seller);
  assert.equal(sale[0].creatorFee, '50000000');
  assert.deepEqual(parseMarketplaceEvents(data([tensorEvent('Taker', { ...taker, currency: address() })], [tokenTransfer(seller, buyer)])), []);
  assert.deepEqual(parseMarketplaceEvents(data([tensorEvent('Taker', taker)], [tokenTransfer(seller, buyer)], signature, 'error')), []);
  assert.deepEqual(parseMarketplaceEvents(data([magic('buy'), magic('cancel_sell')])), []);
  assert.deepEqual(parseMarketplaceEvents(data([magic('sell'), magic('cancel_sell')])), []);
  assert.deepEqual(parseMarketplaceEvents(data([tensorEvent('Maker', maker), tensorEvent('Maker', { ...maker, quantity: 0 })])), []);
  const bulk = parseMarketplaceEvents(data([magic('sell'), magic('sell', otherMint, '1500000000')]));
  assert.equal(bulk.length, 2);
  assert.equal(bulk[1].price, '1500000000');
  const instant = parseMarketplaceEvents(data([magic('sell'), magic('execute_sale_v2')]));
  assert.equal(instant.length, 1);
  assert.equal(instant[0].type, 'sale');
  assert.equal(instant[0].marketplace, 'Magic Eden');
  assert.equal(instant[0].buyer, buyer);
});

test('webhook filters failed, unrelated and duplicate transactions, including loaded addresses and CPI instructions', () => {
  const loaded = raw(signature2);
  loaded.transaction.message.accountKeys = [seller];
  loaded.transaction.message.instructions = [];
  loaded.meta.loadedAddresses = { writable: [mint], readonly: [MAGIC_EDEN] };
  loaded.meta.innerInstructions = [{ instructions: [{ programIdIndex: 2 }] }];
  const result = marketplaceSignatures([raw(signature), raw(signature), raw('3'.repeat(64), address()), raw('4'.repeat(64), TENSOR, address()), raw('5'.repeat(64), TENSOR, mint, 'failed'), loaded]);
  assert.deepEqual(result, [signature, signature2]);
  assert.deepEqual(marketplaceSignatures([raw(signature, MAGIC_EDEN_MMM)]), [signature]);
  const auth = marketplaceWebhookAuth('test-secret');
  assert.equal(validWebhookAuth(auth, auth), true);
  assert.equal(validWebhookAuth(auth.slice(1), auth), false);
  assert.equal(validWebhookAuth('z'.repeat(64), auth), false);
  assert.equal(validWebhookAuth(undefined, auth), false);
});

test('Magic Eden MMM pool sales use executed price and royalty logs rather than minimum payment', async () => {
  const instruction = { programId: MAGIC_EDEN_MMM, instructionName: 'sol_fulfill_buy',
    decoded: { args: { args: { asset_amount: '1', min_payment_amount: '978323850' } },
      accounts: [{ name: 'asset_mint', pubkey: mint }, { name: 'payer', pubkey: seller }, { name: 'owner', pubkey: buyer }] } };
  const logs = [`Program ${MAGIC_EDEN_MMM} invoke [1]`,
    'Program log: {"lp_fee":0,"royalty_paid":0,"total_price":1290800019}',
    `Program ${MAGIC_EDEN_MMM} success`];
  const response = await decodeMarketplaceBatch('test', [signature], async (url, options) => {
    if (url.pathname === '/v1/parsed-events/transactions') return Response.json([decoded(signature, [instruction], [tokenTransfer(seller, buyer)])]);
    assert.equal(JSON.parse(options.body).method, 'getTransaction');
    return Response.json({ result: { meta: { err: null, logMessages: logs } } });
  });
  const [event] = response.get(signature);
  assert.deepEqual([event.marketplace, event.seller, event.buyer, event.price, event.creatorFee], ['Magic Eden', seller, buyer, '1290800019', '0']);
  const paidLogs = [logs[0], 'Program log: {"lp_fee":0,"royalty_paid":47000000,"total_price":987000000}', logs[2]];
  const poolSale = mmmSaleFromLogs(paidLogs);
  const [buy] = decodedMarketplaceEvents(decoded(signature, [instruction]), poolSale);
  assert.equal(buy.royaltyBase, '940000000');
  const [sell] = decodedMarketplaceEvents(decoded(signature, [{ ...instruction, instructionName: 'sol_fulfill_sell' }]), poolSale);
  assert.equal(sell.royaltyBase, undefined);
  assert.deepEqual(decodedMarketplaceEvents(decoded(signature, [instruction])), []);
  assert.equal(mmmSaleFromLogs(logs.slice(1)), null);
  assert.equal(mmmSaleFromLogs([...logs, ...logs]), null);
  assert.equal(royaltyLabel({ status: 'meets_target' }), 'PAID');
  assert.equal(royaltyLabel({ status: 'below_target' }), 'UNPAID');
  assert.equal(royaltyLabel({ status: 'no_payout_observed' }), 'UNPAID');
  assert.equal(royaltyLabel(null), null);
});

test('sales and listings include the Solarian Title trait when available', () => {
  const metadata = { name: 'Solarian', attributes: [{ trait_type: 'Title', value: 'Spy' }] };
  const [sale] = parseMarketplaceEvents(data([magic('execute_sale_v2')]));
  const [listing] = parseMarketplaceEvents(data([magic('sell')]));
  for (const event of [sale, listing]) {
    const message = buildMarketplaceMessage(event, metadata);
    assert.equal(message.embeds[0].fields.find(field => field.name === 'Title').value, 'Spy');
    assert.equal(message.embeds[0].title, 'Solarian');
    assert.equal(buildMarketplaceMessage(event).embeds[0].fields.some(field => field.name === 'Title'), false);
  }
});

test('marketplace webhook registration covers the collection once and preserves existing unrelated webhooks', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'robo-webhook-test-'));
  const existing = [{ webhookID: 'unrelated', webhookURL: 'https://other.example/webhook', webhookType: 'raw' }];
  const methodCalls = [];
  const request = async (url, options = {}) => {
    const target = String(url);
    const method = options.method || 'GET';
    methodCalls.push(method);
    if (target.startsWith('https://verify.example/')) {
      assert.equal(options.headers.Authorization, marketplaceWebhookAuth('secret'));
      assert.equal(options.body, '[]');
      return new Response(null, { status: 200, headers: { 'X-Robo-Check-Marketplace': 'ready' } });
    }
    if (method === 'GET') return Response.json(existing);
    if (method === 'PATCH') {
      assert.match(target, /\/webhooks\/robo-check\?/);
      const { active } = JSON.parse(options.body);
      assert.equal(typeof active, 'boolean');
      existing.at(-1).active = active;
      return Response.json(existing.at(-1));
    }
    assert.equal(method, 'POST');
    const body = JSON.parse(options.body);
    assert.equal(body.webhookType, 'raw');
    assert.equal(body.accountAddresses.length, 9900);
    assert.equal(new Set(body.accountAddresses).size, 9900);
    assert.equal(body.webhookURL, 'https://verify.example/api/marketplace/webhook');
    existing.push({ ...body, webhookID: 'robo-check' });
    // Some providers redact the auth header on subsequent reads.
    delete existing.at(-1).authHeader;
    return Response.json({ webhookID: 'robo-check' });
  };
  try {
    const config = { rpcUrl: 'https://mainnet.helius-rpc.com/?api-key=test', baseUrl: 'https://verify.example', secret: 'secret', dataDir: dir, request };
    assert.equal((await ensureMarketplaceWebhook({ ...config, baseUrl: 'http://localhost:3000' })).status, 'needs_public_url');
    assert.deepEqual(methodCalls, []);
    assert.equal((await ensureMarketplaceWebhook(config)).addressCount, 9900);
    assert.deepEqual(methodCalls, ['POST', 'GET', 'POST']);
    await ensureMarketplaceWebhook(config);
    assert.deepEqual(methodCalls, ['POST', 'GET', 'POST', 'POST', 'GET']);
    assert.equal(existing.length, 2);
    assert.equal(existing[0].webhookID, 'unrelated');
    existing.at(-1).active = false;
    await ensureMarketplaceWebhook(config);
    assert.deepEqual(methodCalls.slice(-3), ['POST', 'GET', 'PATCH']);
    assert.equal(existing.at(-1).active, true);
    await pauseMarketplaceWebhook(config);
    assert.deepEqual(methodCalls.slice(-2), ['GET', 'PATCH']);
    assert.equal(existing.at(-1).active, false);
    await ensureMarketplaceWebhook(config);
    assert.equal(existing.at(-1).active, true);
    assert.equal(existing[0].webhookID, 'unrelated');
    assert.equal(marketplaceWebhookConfig('https://verify.example/api/marketplace/webhook', 'secret').accountAddresses.length, 9900);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('marketplace switches suppress disabled types and previous activation windows', () => {
  const now = Date.now();
  const settings = {
    marketplaceFeed: { enabled: false, updatedAt: now - 1000 },
    marketplaceSales: { enabled: true, updatedAt: 0 }, marketplaceListings: { enabled: true, updatedAt: 0 },
  };
  const event = { type: 'sale', receivedAt: now, blockTime: Math.floor(now / 1000) };
  assert.equal(marketplaceEnabled(settings), false);
  assert.equal(marketplaceEventEnabled(event, settings), false);
  settings.marketplaceFeed = { enabled: true, updatedAt: now };
  assert.equal(marketplaceEnabled(settings), true);
  assert.equal(marketplaceEventEnabled(event, settings), true);
  assert.equal(marketplaceEventEnabled({ ...event, receivedAt: now - 1 }, settings), false);
  settings.marketplaceSales.enabled = false;
  assert.equal(marketplaceEventEnabled(event, settings), false);
  assert.equal(marketplaceEventEnabled({ ...event, type: 'listing' }, settings), true);
  settings.marketplaceListings.enabled = false;
  assert.equal(marketplaceEnabled(settings), false);
});

test('relisting cooldown survives restart and applies only to the same seller and mint', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'robo-relist-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'outbox.json');
  const sent = [];
  const send = async event => { sent.push(event.id); };
  const [listing] = parseMarketplaceEvents(data([magic('sell')]));
  const outbox = new MarketplaceOutbox(file, send);
  outbox.enqueue([{ ...listing, id: 'first' }]);
  await eventually(() => !outbox.running);
  const restarted = new MarketplaceOutbox(file, send);
  restarted.enqueue([
    { ...listing, id: 'repeat', marketplace: 'Tensor', price: '1200000000' },
    { ...listing, id: 'seller', seller: buyer },
    { ...listing, id: 'mint', mint: otherMint },
    { ...listing, id: 'sale', type: 'sale', buyer },
  ]);
  await eventually(() => !restarted.running);
  assert.deepEqual(sent, ['first', 'seller', 'mint', 'sale']);
  const hour = 60 * 60 * 1000;
  restarted.entries.get('first').sentAt -= 3 * hour;
  restarted.enqueue([{ ...listing, id: 'hourly', price: '1404300000' }]);
  await eventually(() => !restarted.running);
  assert.equal(restarted.entries.get('hourly').delivery, 'relist');
  assert.deepEqual(sent, ['first', 'seller', 'mint', 'sale']);
  restarted.entries.get('first').sentAt -= hour;
  restarted.enqueue([{ ...listing, id: 'later' }]);
  await eventually(() => !restarted.running);
  assert.equal(sent.at(-1), 'later');
});

test('durable inbox batches decoding and deduplicates announcements across restarts and retries', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'robo-marketplace-test-'));
  const inboxFile = path.join(dir, 'inbox.json');
  const outboxFile = path.join(dir, 'outbox.json');
  const inbox = new MarketplaceInbox(inboxFile);
  let attempted = 0;
  let fail = true;
  const sent = [];
  const send = async event => {
    if (event.type === 'sale' && fail) { attempted++; throw Error('simulated Discord failure'); }
    sent.push(event);
  };
  const outbox = new MarketplaceOutbox(outboxFile, send);
  const response = [decoded(signature, [tensorEvent('Taker', taker)], [tokenTransfer(seller, buyer)]), decoded(signature2, [magic('sell')])];
  const decoder = sigs => decodeMarketplaceBatch('test', sigs, async (url, options) => {
    assert.deepEqual(JSON.parse(options.body).transactions, sigs);
    return Response.json(response);
  });
  try {
    assert.equal(inbox.enqueue([signature, signature2, signature]), 2);
    const worker = new MarketplaceInboxWorker(inbox, outbox, decoder, new Set(['sale', 'listing']));
    await worker.drain();
    await eventually(() => !outbox.running && sent.length === 1 && attempted === 1);
    assert.equal(sent[0].type, 'listing');
    assert.equal(inbox.pending().length, 0);
    assert.equal(inbox.enqueue([signature, signature2]), 0);
    // Simulate the scheduled retry after restarting the service.
    const file = JSON.parse(fs.readFileSync(outboxFile));
    file.find(entry => entry.event.type === 'sale').retryAt = 0;
    fs.writeFileSync(outboxFile, JSON.stringify(file));
    fail = false;
    const restarted = new MarketplaceOutbox(outboxFile, send);
    await restarted.drain();
    assert.deepEqual(sent.map(event => event.type), ['listing', 'sale']);
    const { archivedEvents } = require('../src/marketplaceHistory');
    assert.equal(archivedEvents(dir, signature).length, 1);
    assert.equal(archivedEvents(dir, signature2).length, 1);
    restarted.enqueue(decodedMarketplaceEvents(response[0]));
    await restarted.drain();
    assert.equal(sent.length, 2);
    const message = buildMarketplaceMessage(sent[1], { name: 'Solarian', image: 'https://arweave.net/example' }, { status: 'meets_target', marketplaceFeeLamports: '50000000', netCreditLamports: '50000000' });
    assert.equal(message.embeds[0].fields.find(field => field.name === 'Royalties').value, 'PAID');
    assert.equal(message.embeds[0].image.url, 'https://arweave.net/example');
    assert.deepEqual(message.allowedMentions, { parse: [] });
    assert.ok(message.enforceNonce && message.nonce.length <= 25);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('HTTP receiver authenticates Helius and persists matching transactions before acknowledging', { timeout: 15000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'robo-marketplace-http-'));
  const port = 20000 + crypto.randomInt(20000);
  const base = `http://127.0.0.1:${port}`;
  const secret = 'webhook-test-secret';
  const adminId = '123456789012345678';
  const tokenPayload = Buffer.from(JSON.stringify({discordId: adminId, exp: Date.now() + 60000})).toString('base64url');
  const adminToken = `${tokenPayload}.${crypto.createHmac('sha256', secret).update(tokenPayload).digest('base64url')}`;
  const child = spawn(process.execPath, ['--experimental-sqlite', 'src/server.js'], { cwd: path.resolve(__dirname, '..'),
    env: { ...process.env, PORT: String(port), BASE_URL: base, TOKEN: 'test-bot', DISCORD_ACCOUNT_TOKEN_SECRET: secret, ROBO_CHECK_DATA_DIR: dir,
      ADMIN_DISCORD_IDS: adminId, SOLARIAN_MARKETPLACE_FEED_ENABLED: 'false' }, stdio: 'ignore' });
  const url = `${base}/api/marketplace/webhook`;
  const post = (auth, payload) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: auth }, body: JSON.stringify(payload) });
  const toggle = enabled => fetch(`${base}/api/admin/features/marketplaceFeed`, { method: 'PATCH', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` }, body: JSON.stringify({ enabled }) });
  try {
    let ready = false;
    for (let i = 0; i < 50; i++) {
      try { ready = (await fetch(`${base}/api/address`)).ok; } catch {}
      if (ready) break;
      await delay(100);
    }
    assert.ok(ready);
    const chooser = await fetch(`${base}/tx/${signature}`);
    assert.equal(chooser.status, 200);
    const page = await chooser.text();
    for (const host of ['explorer.solana.com', 'solscan.io', 'solana.fm', 'orbmarkets.io']) {
      assert.ok(page.includes(`href="https://${host}/tx/${signature}"`));
    }
    assert.equal((await fetch(`${base}/tx/invalid`)).status, 400);
    const [sale] = parseMarketplaceEvents(data([magic('execute_sale_v2')]));
    const [listing] = parseMarketplaceEvents(data([magic('sell')], [], signature2));
    fs.writeFileSync(path.join(dir, 'metadata.json'), JSON.stringify({
      [mint]: { image: 'https://arweave.net/solarian' },
    }));
    fs.writeFileSync(path.join(dir, 'marketplace-outbox.json'), JSON.stringify([{ event: sale }, { event: listing }]));
    const sold = await (await fetch(`${base}/tx/${signature}`)).text();
    assert.ok(sold.includes('https://arweave.net/solarian'));
    for (const wallet of [sale.seller, sale.buyer]) {
      assert.ok(sold.includes(`href="https://magiceden.io/u/${wallet}" target="_blank" rel="noopener noreferrer"`));
    }
    assert.ok(sold.includes('class="arrow left"'));
    const listed = await (await fetch(`${base}/tx/${signature2}`)).text();
    assert.ok(listed.includes('Asking price'));
    assert.ok(!listed.includes('Buyer'));
    const outboxFile = path.join(dir, 'marketplace-outbox.json');
    const expired = [sale, listing].map(event => ({ event, delivery: 'sent', sentAt: Date.now() - 8 * 86400000 }));
    fs.writeFileSync(outboxFile, JSON.stringify(expired));
    new MarketplaceOutbox(outboxFile).save();
    assert.deepEqual(JSON.parse(fs.readFileSync(outboxFile)), []);
    assert.equal(await (await fetch(`${base}/tx/${signature}`)).text(), sold);
    assert.equal(await (await fetch(`${base}/tx/${signature2}`)).text(), listed);
    const inboxFile = path.join(dir, 'marketplace-inbox.json');
    assert.equal((await post('bad', [raw(signature)])).status, 401);
    assert.equal(fs.existsSync(inboxFile), false);
    const auth = marketplaceWebhookAuth(secret);
    assert.equal((await post(auth, {})).status, 400);
    const disabled = await post(auth, [raw(signature)]);
    assert.equal(disabled.status, 200);
    assert.equal(disabled.headers.get('X-Robo-Check-Marketplace'), 'disabled');
    assert.equal(fs.existsSync(inboxFile), false);
    assert.equal((await toggle(true)).status, 200);
    assert.equal((await post(auth, [raw(signature), raw(signature), raw(signature2, address())])).status, 200);
    assert.deepEqual(new MarketplaceInbox(inboxFile).pending().map(entry => entry.signature), [signature]);
    assert.equal((await post(auth, [raw(signature)])).status, 200);
    assert.equal(new MarketplaceInbox(inboxFile).pending().length, 1);
    assert.equal((await toggle(false)).status, 200);
    assert.equal((await post(auth, [raw(signature2)])).headers.get('X-Robo-Check-Marketplace'), 'disabled');
    assert.equal(new MarketplaceInbox(inboxFile).pending().length, 1);
  } finally {
    const exited = once(child, 'exit');
    child.kill('SIGTERM');
    await exited;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
