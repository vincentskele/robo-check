const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { Keypair } = require('@solana/web3.js');
const { hasGuildAdminPermission, createAdminAccess } = require('../src/adminAccess');
const { parseSalePrice, identifyTransfer, assessRoyalty, extractTensorSale } = require('../src/royalties');
const { solariansMintList } = require('../src/data/solarians-mintlist.json');
const mint = solariansMintList[0];
const wallet = () => Keypair.generate().publicKey.toBase58();
const seller = wallet(), buyer = wallet(), creator = wallet();
const transfer = { mint, from: seller, to: buyer };
const signature = '1'.repeat(64);
const adminId = '123456789012345678';
const memberId = '234567890123456789';

function sale({ direct = 50000000, net = direct, price = 1000000000, recipient = creator } = {}) {
  const balance = owner => ({ mint, owner, uiTokenAmount: { amount: '1', decimals: 0 } });
  return {
    blockTime: 1750000000,
    transaction: { message: { accountKeys: [buyer, seller, recipient].map(pubkey => ({ pubkey })), instructions: [] } },
    meta: { err: null, preTokenBalances: [balance(seller)], postTokenBalances: [balance(buyer)],
      preBalances: [price, 0, 100000000], postBalances: [0, price - net, 100000000 + net],
      innerInstructions: [{ instructions: direct ? [{ program: 'system', parsed: { type: 'transfer', info: { source: buyer, destination: recipient, lamports: direct } } }] : [] }],
    },
  };
}
const asset = { id: mint, royalty: { royalty_model: 'creators', basis_points: 500 }, mutable: true, creators: [{ address: creator, share: 100 }] };

test('admin permissions include guild owner and Administrator roles; explicit allowlist restricts access', async () => {
  const guild = { id: 'guild', owner_id: adminId, roles: [{ id: 'guild', permissions: '0' }, { id: 'admin', permissions: '8' }, { id: 'ordinary', permissions: '1024' }] };
  assert.equal(hasGuildAdminPermission(guild, { roles: [] }, adminId), true);
  assert.equal(hasGuildAdminPermission(guild, { roles: ['admin'] }, memberId), true);
  assert.equal(hasGuildAdminPermission(guild, { roles: ['ordinary'] }, memberId), false);
  assert.equal(hasGuildAdminPermission(guild, null, memberId), false);
  const permitted = createAdminAccess({ allowedIds: ` ${adminId} ` });
  assert.equal(await permitted(adminId), true);
  assert.equal(await permitted(memberId), false);
  assert.equal(await permitted('invalid'), false);
});

test('royalty auditor distinguishes full, partial, absent, and program-credited SOL payouts', () => {
  const price = parseSalePrice('1.000000000');
  assert.equal(price, 1000000000n);
  assert.equal(parseSalePrice('0.000000001'), 1n);
  assert.equal(parseSalePrice(''), null);
  for (const value of ['0', '-1', '1.0000000001', '1e2']) assert.throws(() => parseSalePrice(value));
  assert.deepEqual(identifyTransfer(sale().meta), transfer);
  assert.equal(assessRoyalty(sale(), asset, transfer, price).status, 'meets_target');
  assert.equal(assessRoyalty(sale({ direct: 25000000 }), asset, transfer, price).status, 'below_target');
  assert.equal(assessRoyalty(sale({ direct: 0 }), asset, transfer, price).status, 'no_payout_observed');
  const programCredit = assessRoyalty(sale({ direct: 0, net: 50000000 }), asset, transfer, price);
  assert.equal(programCredit.status, 'net_credit_meets_target');
  assert.equal(programCredit.netCreditLamports, '50000000');
  assert.equal(programCredit.observedLamports, '0');
  assert.equal(assessRoyalty(sale({ direct: 50000000, net: 0 }), asset, transfer, price).status, 'unverifiable');
  assert.equal(assessRoyalty(sale(), asset, transfer, null).status, 'observed');
  assert.equal(assessRoyalty(sale(), { ...asset, creators: [{ address: seller, share: 100 }] }, transfer, price).status, 'unverifiable');
  assert.equal(assessRoyalty(sale(), { ...asset, royalty: { ...asset.royalty, basis_points: 0 } }, transfer, price).status, 'no_royalty_configured');
  const bundle = sale();
  bundle.meta.preTokenBalances.push({ ...bundle.meta.preTokenBalances[0], mint: solariansMintList[1] });
  bundle.meta.postTokenBalances.push({ ...bundle.meta.postTokenBalances[0], mint: solariansMintList[1] });
  assert.equal(identifyTransfer(bundle.meta), null);
  const self = sale();
  self.meta.postTokenBalances[0].owner = seller;
  assert.equal(identifyTransfer(self.meta), null);
  const split = sale({ direct: 30000000 });
  const second = wallet();
  split.transaction.message.accountKeys.push({ pubkey: second });
  split.meta.preBalances.push(0);
  split.meta.postBalances.push(20000000);
  split.meta.innerInstructions[0].instructions.push({ program: 'system', parsed: { type: 'transfer', info: { source: buyer, destination: second, lamports: 20000000 } } });
  const splitResult = assessRoyalty(split, { ...asset, creators: [{ address: creator, share: 60 }, { address: second, share: 40 }] }, transfer, price);
  assert.equal(splitResult.status, 'meets_target');
  assert.equal(splitResult.expectedLamports, '50000000');
});

test('Tensor sale events establish actual native SOL price and creator fee without manual input', () => {
  const event = { asset_id: mint, taker: seller, amount: '968435000', creator_fee: '48421750', currency: null };
  const instruction = { programId: 'TCMPhJdwDryooaGtiocG1u3xcYbRpiJzb283XfCZsDp', instructionName: 'tcomp_noop', decoded: { args: { event: { Taker: [event] } } } };
  const parsed = { signature, parserStatus: 'OK', parsed: { transactionStatus: 'OK', instructions: [instruction] } };
  const marketplaceSale = extractTensorSale(parsed, signature, transfer);
  assert.deepEqual(marketplaceSale, { price: 968435000n, fee: 48421750n });
  const result = assessRoyalty(sale({ direct: 0, net: 48421750 }), asset, transfer, null, marketplaceSale);
  assert.equal(result.status, 'meets_target');
  assert.equal(result.salePriceLamports, '968435000');
  assert.equal(result.marketplaceFeeLamports, result.expectedLamports);
  assert.equal(result.netCreditLamports, result.expectedLamports);
  assert.equal(result.priceSource, 'tensor');
  assert.equal(assessRoyalty(sale({ direct: 0, net: 0 }), asset, transfer, null, { ...marketplaceSale, fee: 0n }).status, 'no_payout_observed');
  assert.equal(assessRoyalty(sale({ direct: 0, net: 20000000 }), asset, transfer, null, { ...marketplaceSale, fee: 20000000n }).status, 'below_target');
  assert.equal(assessRoyalty(sale({ direct: 0, net: 0 }), asset, transfer, null, marketplaceSale).status, 'unverifiable');
  assert.equal(extractTensorSale(parsed, 'different-signature', transfer), null);
  event.currency = wallet();
  assert.equal(extractTensorSale(parsed, signature, transfer), null);
  event.currency = null;
  parsed.parsed.instructions.push(instruction);
  assert.equal(extractTensorSale(parsed, signature, transfer), null);
});

test('admin routes require authorization and support Discord login, overview, and a read-only royalty check', { timeout: 20000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'robo-admin-test-'));
  let calls = 0;
  const rpc = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const request = JSON.parse(Buffer.concat(chunks));
    calls++;
    const result = request.method === 'getSlot' ? 100 : request.method === 'getTransaction' ? sale() : request.method === 'getAsset' ? asset : null;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }));
  });
  rpc.listen(0, '127.0.0.1');
  await once(rpc, 'listening');
  const port = 20000 + crypto.randomInt(20000);
  const base = `http://127.0.0.1:${port}`;
  const secret = 'test-account-secret';
  const now = Date.now();
  const write = (name, data) => fs.writeFileSync(path.join(dir, name), JSON.stringify(data));
  write('verified.json', [{ discordId: adminId, walletAddress: buyer, verifiedAt: now, linked: true }]);
  write('holders.json', [{ discordId: adminId, tokens: [{ mint, metadata: null }] }]);
  write('tokens.json', [{ discordId: memberId, walletAddress: seller, expiresAt: now + 100000, createdAt: now }]);
  write('holder-status.json', { updatedAt: now, subscriptions: { healthy: true }, lastFullScan: now });
  const preload = path.join(dir, 'mock-discord.cjs');
  const guildId = '345678901234567890';
  const safeRole = '567890123456789012';
  const unsafeRole = '678901234567890123';
  const botRole = '789012345678901234';
  const channelId = '890123456789012345';
  const mockDiscord = {
    'users/@me': { id: adminId },
    ['guilds/' + guildId + '/roles']: [
      { id: guildId, name: '@everyone', permissions: '0', position: 0 },
      { id: safeRole, name: 'Holder', permissions: '0', position: 1 },
      { id: unsafeRole, name: 'Admin', permissions: '8', position: 2 },
      { id: botRole, name: 'Bot', permissions: '8', position: 3, managed: true },
    ],
    ['guilds/' + guildId + '/channels']: [{ id: channelId, name: 'sales', type: 0, permission_overwrites: [] }],
    ['guilds/' + guildId + '/members/' + adminId]: { roles: [botRole] },
  };
  fs.writeFileSync(preload, `const original=global.fetch; const responses=${JSON.stringify(mockDiscord)}; global.fetch=(url,opts)=>{if(String(url)==='https://discord.com/api/oauth2/token')return Promise.resolve(Response.json({access_token:'mock'}));if(String(url)==='https://discord.com/api/users/@me')return Promise.resolve(Response.json({id:'${adminId}'}));const prefix='https://discord.com/api/v10/';if(String(url).startsWith(prefix))return Promise.resolve(Response.json(responses[String(url).slice(prefix.length)] || {}, {status:responses[String(url).slice(prefix.length)] ? 200:404}));return original(url,opts)};`);

  const child = spawn(process.execPath, ['--experimental-sqlite', '--require', preload, 'src/server.js'], {
    cwd: path.resolve(__dirname, '..'), env: { ...process.env, PORT: String(port), BASE_URL: base, TOKEN: 'test-bot-token',
      DISCORD_ACCOUNT_TOKEN_SECRET: secret, DISCORD_CLIENT_ID: adminId, DISCORD_CLIENT_SECRET: 'test-client-secret',
      ADMIN_DISCORD_IDS: adminId, GUILD_ID: guildId, ROBO_CHECK_DATA_DIR: dir, SOLANA_RPC_URL: `http://127.0.0.1:${rpc.address().port}`, ROYALTIES_WALLET: creator, SOLARIAN_MARKETPLACE_FEED_ENABLED: 'false' },
    stdio: 'ignore',
  });
  const tokenFor = id => {
    const payload = Buffer.from(JSON.stringify({ discordId: id, exp: Date.now() + 60000 })).toString('base64url');
    return `${payload}.${crypto.createHmac('sha256', secret).update(payload).digest('base64url')}`;
  };
  const overview = options => fetch(`${base}/api/admin/overview`, options);
  const audit = (headers, body = { signature, salePrice: '1' }) => fetch(`${base}/api/admin/royalty-check`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  const toggle = (headers, key, enabled) => fetch(`${base}/api/admin/features/${key}`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ enabled }),
  });
  try {
    let ready = false;
    for (let i = 0; i < 50; i++) {
      try { ready = (await fetch(`${base}/admin`)).ok; } catch {}
      if (ready) break;
      await delay(100);
    }
    assert.ok(ready);
    for (const route of ['/holders', '/holders.html']) {
      const response = await fetch(`${base}${route}`, { redirect: 'manual' });
      assert.equal(response.headers.get('location'), 'https://volt.solarians.world/verified-holders');
    }
    assert.equal((await fetch(`${base}/api/holders`)).status, 401);
    assert.equal((await fetch(`${base}/api/discord-username/${adminId}`)).status, 401);
    assert.equal((await fetch(`${base}/api/holders`, { headers: { Authorization: `Bearer ${tokenFor(adminId)}` } })).status, 401);
    assert.match(await (await fetch(`${base}/admin`)).text(), /Royalty audit/);
    assert.equal((await overview()).status, 401);
    assert.equal((await overview({ headers: { Authorization: `Bearer ${tokenFor(memberId)}` } })).status, 403);
    assert.equal((await audit({})).status, 401);
    assert.equal((await audit({ Authorization: `Bearer ${tokenFor(memberId)}` })).status, 403);
    assert.equal((await toggle({}, 'marketplaceFeed', true)).status, 401);
    assert.equal((await toggle({ Authorization: `Bearer ${tokenFor(memberId)}` }, 'marketplaceFeed', true)).status, 403);
    assert.equal(calls, 0);
    const login = await fetch(`${base}/auth/discord?admin=1`, { redirect: 'manual' });
    const state = new URL(login.headers.get('location')).searchParams.get('state');
    assert.match(state, /^admin\./);
    const stateCookie = login.headers.get('set-cookie').split(';')[0];
    const callback = await fetch(`${base}/auth/discord/callback?code=mock&state=${encodeURIComponent(state)}`, { headers: { Cookie: stateCookie }, redirect: 'manual' });
    assert.equal(callback.headers.get('location'), '/admin');
    const adminCookie = callback.headers.getSetCookie().find(cookie => cookie.startsWith('roboCheckAdminSession='));
    assert.match(adminCookie, /HttpOnly/);
    assert.match(adminCookie, /Path=\/api\/admin/);
    const headers = { Cookie: adminCookie.split(';')[0] };
    const response = await overview({ headers });
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.deepEqual(data.counts, { accounts: 1, wallets: 1, holders: 1, solarians: 1, collection: 9900, pending: 1 });
    assert.equal(data.monitoring.subscriptions.healthy, true);
    assert.equal(data.users[0].wallets[0].walletAddress, buyer);
    assert.equal(data.features.find(feature => feature.key === 'marketplaceFeed').enabled, false);
    assert.equal((await toggle(headers, 'unknown', true)).status, 400);
    assert.equal((await toggle(headers, 'marketplaceFeed', 'true')).status, 400);
    assert.equal((await toggle({ ...headers, Origin: 'https://other.example' }, 'marketplaceFeed', true)).status, 403);
    assert.equal((await toggle(headers, 'marketplaceFeed', true)).status, 200);
    assert.equal((await (await overview({ headers })).json()).features.find(feature => feature.key === 'marketplaceFeed').enabled, true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'feature-settings.json'), 'utf8')).marketplaceFeed.enabled, true);
    assert.equal((await toggle(headers, 'royaltyAudit', false)).status, 200);
    assert.equal((await audit(headers)).status, 503);
    assert.equal((await toggle(headers, 'royaltyAudit', true)).status, 200);
    assert.equal((await toggle(headers, 'verificationRequests', false)).status, 200);
    const pausedRequest = await fetch(`${base}/payment-request`, {
      method: 'POST', headers: { Authorization: `Bearer ${tokenFor(adminId)}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ discordId: adminId, walletAddress: wallet() }),
    });
    assert.equal(pausedRequest.status, 503);
    assert.equal((await audit(headers, { signature: 'invalid' })).status, 400);
    assert.equal((await audit(headers, { signature, salePrice: '-1' })).status, 400);
    assert.equal(calls, 0);
    const checked = await audit(headers);
    assert.equal(checked.status, 200);
    assert.equal((await checked.json()).status, 'meets_target');
    assert.equal(calls, 2);
    const settingsUrl = base + '/api/admin/settings';
    const operationsUrl = base + '/api/admin/operations';
    assert.equal((await fetch(settingsUrl)).status, 401);
    assert.equal((await fetch(operationsUrl)).status, 401);
    const settingsResponse = await (await fetch(settingsUrl, { headers })).json();
    assert.equal(settingsResponse.choices.roles.find(role => role.id === unsafeRole).selectable, false);
    assert.equal(settingsResponse.choices.roles.find(role => role.id === safeRole).selectable, true);
    assert.equal(settingsResponse.choices.channels.find(channel => channel.id === channelId).selectable, true);
    assert.equal(settingsResponse.settings.some(config => config.key === 'TOKEN'), false);
    const save = (changes, expected = JSON.stringify(settingsResponse.settings)) => fetch(settingsUrl, {
      method: 'PATCH', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ changes, expected }),
    });
    assert.equal((await save({ TOKEN: 'secret' })).status, 400);
    assert.equal((await save({ SOLANA_POLL_INTERVAL: 0 })).status, 400);
    assert.equal((await save({ HOLDER_ROLE_ID: unsafeRole })).status, 400);
    const saved = await save({ SOLANA_POLL_INTERVAL: 20000, SOLARIAN_SALES_CHANNEL_ID: channelId, HOLDER_ROLE_ID: safeRole });
    assert.equal(saved.status, 200);
    assert.equal((await saved.json()).settings.find(config => config.key === 'SOLANA_POLL_INTERVAL').value, 20000);
    assert.equal((await save({ SOLANA_POLL_INTERVAL: 30000 })).status, 400);
    const operation = body => fetch(operationsUrl, {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const firstScan = await (await operation({ type: 'holderScan' })).json();
    const secondScan = await (await operation({ type: 'holderScan' })).json();
    assert.equal(firstScan.command.id, secondScan.command.id);
    assert.equal((await operation({ type: 'walletCheck', discordId: adminId, walletAddress: buyer })).status, 200);
    assert.equal((await operation({ type: 'cancelVerification', discordId: memberId, walletAddress: seller, createdAt: now - 1 })).status, 400);
    assert.equal((await operation({ type: 'cancelVerification', discordId: memberId, walletAddress: seller, createdAt: now })).status, 200);
    assert.equal((await operation({ type: 'unlinkWallet', discordId: adminId, walletAddress: buyer })).status, 200);
    const after = await (await overview({ headers })).json();
    assert.equal(after.counts.wallets, 0);
    assert.equal(after.pending.length, 0);
    const operations = await (await fetch(operationsUrl, { headers })).json();
    assert.equal(operations.commands.length, 2);
    assert.ok(operations.audit.some(entry => entry.action === 'Settings changed'));
    assert.ok(operations.audit.some(entry => entry.action === 'unlinkWallet'));
    assert.ok(!JSON.stringify(operations).includes(secret));
    const logout = await fetch(`${base}/api/admin/logout`, { method: 'POST', headers });
    assert.equal(logout.status, 204);
    assert.match(logout.headers.get('set-cookie'), /Expires=Thu, 01 Jan 1970/);
  } finally {
    const exited = once(child, 'exit');
    child.kill('SIGTERM');
    await exited;
    rpc.closeAllConnections();
    await new Promise(resolve => rpc.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Oxen restricts admin access to the operator, owner and explicitly added IDs', { timeout: 20000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'robo-admin-test-'));
  let calls = 0;
  const rpc = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const request = JSON.parse(Buffer.concat(chunks));
    calls++;
    const result = request.method === 'getSlot' ? 100 : request.method === 'getTransaction' ? sale() : request.method === 'getAsset' ? asset : null;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }));
  });
  rpc.listen(0, '127.0.0.1');
  await once(rpc, 'listening');
  const port = 20000 + crypto.randomInt(20000);
  const base = `http://127.0.0.1:${port}`;
  const secret = 'test-account-secret';
  const now = Date.now();
  const write = (name, data) => fs.writeFileSync(path.join(dir, name), JSON.stringify(data));
  write('verified.json', [{ discordId: adminId, walletAddress: buyer, verifiedAt: now, linked: true }]);
  write('holders.json', [{ discordId: adminId, tokens: [{ mint, metadata: null }] }]);
  write('tokens.json', [{ discordId: memberId, walletAddress: seller, expiresAt: now + 100000, createdAt: now }]);
  write('holder-status.json', { updatedAt: now, subscriptions: { healthy: true }, lastFullScan: now });
  const preload = path.join(dir, 'mock-discord.cjs');
  const guildId = '345678901234567890';
  const safeRole = '567890123456789012';
  const unsafeRole = '678901234567890123';
  const botRole = '789012345678901234';
  const channelId = '890123456789012345';
  const mockDiscord = {
    ['guilds/' + guildId]: { owner_id: safeRole, roles: [{ id: botRole, permissions: '8' }] },
    ['guilds/' + guildId + '/members/' + memberId]: { roles: [botRole] },
    'users/@me': { id: adminId },
    ['guilds/' + guildId + '/roles']: [
      { id: guildId, name: '@everyone', permissions: '0', position: 0 },
      { id: safeRole, name: 'Holder', permissions: '0', position: 1 },
      { id: unsafeRole, name: 'Admin', permissions: '8', position: 2 },
      { id: botRole, name: 'Bot', permissions: '8', position: 3, managed: true },
    ],
    ['guilds/' + guildId + '/channels']: [{ id: channelId, name: 'sales', type: 0, permission_overwrites: [] }],
    ['guilds/' + guildId + '/members/' + adminId]: { roles: [botRole] },
  };
  fs.writeFileSync(preload, `const original=global.fetch; const responses=${JSON.stringify(mockDiscord)}; global.fetch=(url,opts)=>{if(String(url)==='https://discord.com/api/oauth2/token')return Promise.resolve(Response.json({access_token:'mock'}));if(String(url)==='https://discord.com/api/users/@me')return Promise.resolve(Response.json({id:'${adminId}'}));const prefix='https://discord.com/api/v10/';if(String(url).startsWith(prefix))return Promise.resolve(Response.json(responses[String(url).slice(prefix.length)] || {}, {status:responses[String(url).slice(prefix.length)] ? 200:404}));return original(url,opts)};`);

  const child = spawn(process.execPath, ['--experimental-sqlite', '--require', preload, 'src/server.js'], {
    cwd: path.resolve(__dirname, '..'), env: { ...process.env, PORT: String(port), BASE_URL: base, TOKEN: 'test-bot-token',
      DISCORD_ACCOUNT_TOKEN_SECRET: secret, DISCORD_CLIENT_ID: adminId, DISCORD_CLIENT_SECRET: 'test-client-secret',
      COLLECTION: 'oxen', OXEN_ADMIN_DISCORD_ID: adminId, HOLDER_ROLE_ID: safeRole, GUILD_ID: guildId, ROBO_CHECK_DATA_DIR: dir, SOLANA_RPC_URL: `http://127.0.0.1:${rpc.address().port}`, ROYALTIES_WALLET: creator, SOLARIAN_MARKETPLACE_FEED_ENABLED: 'false' },
    stdio: 'ignore',
  });
  const tokenFor = id => {
    const payload = Buffer.from(JSON.stringify({ discordId: id, exp: Date.now() + 60000 })).toString('base64url');
    return `${payload}.${crypto.createHmac('sha256', secret).update(payload).digest('base64url')}`;
  };
  const overview = options => fetch(`${base}/api/admin/overview`, options);
  const audit = (headers, body = { signature, salePrice: '1' }) => fetch(`${base}/api/admin/royalty-check`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  const toggle = (headers, key, enabled) => fetch(`${base}/api/admin/features/${key}`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ enabled }),
  });
  try {
    let ready = false;
    for (let i = 0; i < 50; i++) {
      try { ready = (await fetch(`${base}/admin`)).ok; } catch {}
      if (ready) break;
      await delay(100);
    }
    assert.ok(ready);
    const auth = id => ({ Authorization: 'Bearer ' + tokenFor(id) });
    assert.equal((await overview()).status, 401);
    assert.equal((await overview({ headers: auth(memberId) })).status, 403);
    assert.equal((await overview({ headers: auth(safeRole) })).status, 200);
    assert.match(await (await fetch(base + '/admin')).text(), /Linked Oxen/);
    assert.match((await fetch(base)).headers.get('content-security-policy'), /cdn.helius-rpc.com/);
    const login = await fetch(`${base}/auth/discord?admin=1`, { redirect: 'manual' });
    const state = new URL(login.headers.get('location')).searchParams.get('state');
    assert.match(state, /^admin\./);
    const stateCookie = login.headers.get('set-cookie').split(';')[0];
    const callback = await fetch(`${base}/auth/discord/callback?code=mock&state=${encodeURIComponent(state)}`, { headers: { Cookie: stateCookie }, redirect: 'manual' });
    assert.equal(callback.headers.get('location'), '/admin');
    const adminCookie = callback.headers.getSetCookie().find(cookie => cookie.startsWith('roboCheckAdminSession='));
    assert.match(adminCookie, /HttpOnly/);
    assert.match(adminCookie, /Path=\/api\/admin/);
    const headers = { Cookie: adminCookie.split(';')[0] };
    const response = await overview({ headers });
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.equal(data.counts.collection, 1111);
    assert.deepEqual(data.adminAccess, { managers: [safeRole, adminId], ids: [] });
    assert.equal((await audit(headers)).status, 404);
    const change = (actor, discordId, enabled) => fetch(base + '/api/admin/administrators', {
      method: 'PATCH', headers: { ...auth(actor), 'Content-Type': 'application/json' },
      body: JSON.stringify({ discordId, enabled }),
    });
    assert.equal((await change(adminId, safeRole, false)).status, 400);
    assert.equal((await change(adminId, memberId, true)).status, 200);
    assert.equal((await overview({ headers: auth(memberId) })).status, 200);
    assert.equal((await change(memberId, unsafeRole, true)).status, 403);
    assert.equal((await change(safeRole, memberId, false)).status, 200);
    assert.equal((await overview({ headers: auth(memberId) })).status, 403);
  } finally {
    const exited = once(child, 'exit');
    child.kill('SIGTERM');
    await exited;
    rpc.closeAllConnections();
    await new Promise(resolve => rpc.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
