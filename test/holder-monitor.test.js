const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { Keypair, PublicKey } = require('@solana/web3.js');
const { WebSocketServer } = require('ws');
const { openFees, saveAudit, requestPayment, matchPayment } = require('../src/solarianFees');
const { TOKEN_PROGRAM, HolderSubscriptions, associatedTokenAddress } = require('../src/holderSubscriptions');
const { solariansMintList } = require('../src/data/solarians-mintlist.json');
const [mintA, mintB] = solariansMintList;
const unrelatedMint = Keypair.generate().publicKey.toBase58();
const address = () => Keypair.generate().publicKey.toBase58();

function tokenData(mint, wallet, amount) {
  const data = Buffer.alloc(165);
  new PublicKey(mint).toBuffer().copy(data);
  new PublicKey(wallet).toBuffer().copy(data, 32);
  data.writeBigUInt64LE(BigInt(amount), 64);
  return [data.toString('base64'), 'base64'];
}

async function eventually(condition, description, timeout = 12000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (condition()) return;
    await delay(50);
  }
  assert.fail(`Timed out waiting for ${description}`);
}

async function mockRpc() {
  const holdings = new Map();
  const requests = [];
  const subscriptions = new Map();
  const failures = new Set();
  const batches = [];
  let nextSubscription = 1;
  let beforeRead;
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const request = JSON.parse(Buffer.concat(chunks));
    const answer = { jsonrpc: '2.0', id: request.id };
    if (request.method === 'getAssetBatch') {
      batches.push(request.params.ids);
      answer.result = request.params.ids.map(id => {
        const owner = [...holdings].find(([, tokens]) => tokens.some(token => token.mint === id))?.[0];
        return { id, burnt: !owner, ownership: { owner: owner || null } };
      });
    } else if (request.method === 'getTokenAccountsByOwner') {
      const wallet = request.params[0];
      requests.push(wallet);
      if (beforeRead) await beforeRead(wallet);
      if (failures.has(wallet)) answer.error = { code: -32000, message: 'simulated RPC failure' };
      else answer.result = {
        context: { slot: 100 },
        value: (holdings.get(wallet) || []).map(({ mint, tokenAccount }) => ({
          pubkey: tokenAccount,
          account: {
            executable: false, owner: TOKEN_PROGRAM.toBase58(), lamports: 2039280, rentEpoch: 0,
            data: { program: 'spl-token', space: 165, parsed: { type: 'account', info: {
              mint, owner: wallet, tokenAmount: { amount: '1', decimals: 0, uiAmount: 1, uiAmountString: '1' },
            } } },
          },
        })),
      };
    } else answer.error = { code: -32601, message: 'unsupported method' };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(answer));
  });
  const wss = new WebSocketServer({ server });
  wss.on('connection', socket => {
    socket.on('message', raw => {
      const request = JSON.parse(raw);
      const answer = { jsonrpc: '2.0', id: request.id };
      if (request.method === 'programSubscribe' || request.method === 'accountSubscribe') {
        const type = request.method.replace('Subscribe', '');
        const id = nextSubscription++;
        if (type === 'program') {
          assert.equal(request.params[0], TOKEN_PROGRAM.toBase58());
          assert.deepEqual(request.params[1].filters[0], { dataSize: 165 });
          assert.equal(request.params[1].filters[1].memcmp.offset, 32);
        }
        assert.equal(request.params[1].commitment, 'confirmed');
        assert.equal(request.params[1].encoding, 'base64');
        const watched = type === 'program' ? request.params[1].filters[1].memcmp.bytes : request.params[0];
        subscriptions.set(id, { socket, type, watched });
        answer.result = id;
      } else if (request.method.endsWith('Unsubscribe')) {
        answer.result = subscriptions.delete(request.params[0]);
      } else answer.error = { code: -32601, message: 'unsupported method' };
      socket.send(JSON.stringify(answer));
    });
    socket.on('close', () => {
      for (const [id, sub] of subscriptions) if (sub.socket === socket) subscriptions.delete(id);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const notify = (type, watched, value) => {
    let sent = 0;
    for (const [id, sub] of subscriptions) {
      if (sub.type !== type || sub.watched !== watched) continue;
      sub.socket.send(JSON.stringify({ jsonrpc: '2.0', method: `${type}Notification`, params: {
        subscription: id, result: { context: { slot: 101 }, value },
      } }));
      sent++;
    }
    return sent;
  };
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    holdings, requests, subscriptions, failures, batches,
    setBeforeRead(callback) { beforeRead = callback; },
    watching: (type, watched) => [...subscriptions.values()].some(sub => sub.type === type && sub.watched === watched),
    programEvent: (wallet, mint, amount = 1, key = address()) => notify('program', wallet, {
      pubkey: key, account: { data: tokenData(mint, wallet, amount), owner: TOKEN_PROGRAM.toBase58() },
    }),
    accountEvent: (key, value = null) => notify('account', key, value),
    disconnect: () => { for (const socket of wss.clients) socket.terminate(); },
    async close() {
      for (const socket of wss.clients) socket.terminate();
      wss.close();
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}

function fixture(rpc, entries, das = false) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'robo-check-holders-'));
  const file = path.join(dataDir, 'scanned-holders.json');
  const verifiedFile = path.join(dataDir, 'verified.json');
  fs.writeFileSync(verifiedFile, JSON.stringify(entries));
  fs.writeFileSync(path.join(dataDir, 'metadata.json'), JSON.stringify({ [mintA]: { name: 'Sol A' }, [mintB]: { name: 'Sol B' } }));
  fs.writeFileSync(file, '[]');
  let url = rpc.url;
  let args = ['src/generateHolders.js'];
  if (das) {
    // Exercise production Helius host detection with a local mock server.
    const preload = path.join(dataDir, 'local-dns.cjs');
    fs.writeFileSync(preload, `const dns = require('node:dns'); const lookup = dns.lookup; dns.lookup = function(host, ...args) { return lookup.call(this, host === 'mainnet.helius-rpc.com' ? '127.0.0.1' : host, ...args); };`);
    url = rpc.url.replace('127.0.0.1', 'mainnet.helius-rpc.com');
    args = ['--require', preload, ...args];
  }
  const child = spawn(process.execPath, ['--experimental-sqlite', ...args], {
    cwd: path.resolve(__dirname, '..'),
    env: { ...process.env, SOLANA_RPC_URL: url, ROBO_CHECK_DATA_DIR: dataDir, GENERATE_HOLDERS_INTERVAL: '3600000', HOLDER_RPC_DELAY_MS: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', data => { logs += data; });
  child.stderr.on('data', data => { logs += data; });
  return {
    get logs() { return logs; },
    openFees: () => openFees(path.join(dataDir, 'solarian-fees.sqlite')),
    volt: () => JSON.parse(fs.readFileSync(path.join(dataDir, 'holders.json'), 'utf8')),
    read: () => JSON.parse(fs.readFileSync(file, 'utf8')),
    walletHoldings: () => JSON.parse(fs.readFileSync(path.join(dataDir, 'wallet-holdings.json'), 'utf8')),
    monitoring: () => {
      const statusFile = path.join(dataDir, 'holder-status.json');
      return fs.existsSync(statusFile) ? JSON.parse(fs.readFileSync(statusFile, 'utf8')) : null;
    },
    mtime: () => fs.statSync(file).mtimeMs,
    writeEntries: entries => fs.writeFileSync(verifiedFile, JSON.stringify(entries)),
    async close() {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit');
        child.kill('SIGTERM');
        await exited;
      }
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

const entry = (walletAddress, discordId, isPrimary = true) => ({ walletAddress, discordId, isPrimary, verifiedAt: 1, verified: true });
const owned = (mint, tokenAccount = address()) => ({ mint, tokenAccount });
const tokensOf = (fixture, id) => fixture.read().find(holder => holder.discordId === id)?.tokens.map(token => token.mint) || [];
const walletSolarians = (fixture, id, wallet) => fixture.walletHoldings()
  .find(account => account.discordId === id)?.wallets.find(entry => entry.walletAddress === wallet)?.solarians;

test('Volt reflects a settled fee and a later sale without another ownership scan', async () => {
  const rpc = await mockRpc();
  const owner = address();
  rpc.holdings.set(owner, [owned(mintA), owned(mintB)]);
  const scanner = fixture(rpc, [entry(owner, '1')]);
  const db = scanner.openFees();
  try {
    const holding = { discord: '1', owner, mint: mintA };
    const fee = { status: 'unpaid', amount: '5000', recipient: 'royalties' };
    saveAudit(db, holding, { ...fee, sale: 'sale1' });
    requestPayment(db, holding, 10);
    await eventually(() => scanner.monitoring()?.subscriptions.healthy &&
      (scanner.logs.match(/Holders list checked/g) || []).length >= 2, 'startup reconciliation');
    assert.deepEqual(scanner.volt(), []);
    const requestCount = rpc.requests.length;
    matchPayment(db, new Map([['1', { wallets: [entry(owner, '1')] }]]), 'payment', {
      slot: 11, blockTime: 10, meta: { err: null },
      transaction: { message: {
        accountKeys: [{ pubkey: owner, signer: true }],
        instructions: [{ program: 'system', parsed: { type: 'transfer', info: {
          source: owner, destination: 'royalties', lamports: 5000,
        } } }],
      } },
    });
    await eventually(() => scanner.volt().length === 1, 'paid holder publication');
    assert.deepEqual(scanner.volt()[0].tokens, [{ mint: mintA, metadata: { name: 'Sol A' } }]);
    assert.equal(scanner.volt()[0].discordId, '1');
    saveAudit(db, holding, { ...fee, sale: 'sale2' });
    await eventually(() => scanner.volt().length === 0, 'expired eligibility');
    assert.equal(rpc.requests.length, requestCount);
  } finally {
    db.close();
    await scanner.close();
    await rpc.close();
  }
});

test('live holder scanner filters changes, deduplicates transfers, handles closure, preserves multi-wallet holdings, and recovers reconnects', { timeout: 120000 }, async () => {
  const rpc = await mockRpc();
  const a = address(), b = address(), c = address();
  const tokenA = owned(mintA), tokenB = owned(mintB);
  rpc.holdings.set(a, [tokenA]);
  rpc.holdings.set(b, [tokenB]);
  // Legacy entries without timestamps must remain stable across file reads.
  const entries = [entry(a, '1'), entry(b, '1', false), { walletAddress: c, discordId: '2', verified: true }];
  const scanner = fixture(rpc, entries);
  try {
    await eventually(() => tokensOf(scanner, '1').length === 2 && rpc.watching('account', tokenA.tokenAccount), 'initial ownership and subscriptions');
    assert.deepEqual(walletSolarians(scanner, '1', a).map(token => token.mint), [mintA]);
    assert.deepEqual(walletSolarians(scanner, '1', b).map(token => token.mint), [mintB]);
    assert.equal(walletSolarians(scanner, '1', a)[0].name, 'Sol A');
    assert.deepEqual(walletSolarians(scanner, '2', c), []);
    await eventually(() => (scanner.logs.match(/Holders list checked/g) || []).length >= 2, 'startup reconciliation');
    await eventually(() => scanner.monitoring()?.subscriptions.healthy && scanner.monitoring()?.lastFullScan, 'admin monitoring status');
    assert.equal(scanner.monitoring().lastScanMethod, 'wallets');
    rpc.requests.length = 0;
    const initialMtime = scanner.mtime();
    assert.equal(rpc.programEvent(c, unrelatedMint), 1);
    await delay(7500);
    assert.deepEqual(rpc.requests, [], 'unrelated mint did not trigger a scan');
    assert.equal(scanner.mtime(), initialMtime, 'unchanged snapshot was not rewritten');

    // Incoming events and outgoing account closure in the same transfer.
    const received = owned(mintA);
    rpc.holdings.set(a, []);
    rpc.holdings.set(c, [received]);
    assert.equal(rpc.accountEvent(tokenA.tokenAccount), 1);
    for (let i = 0; i < 5; i++) assert.equal(rpc.programEvent(c, mintA, 1, received.tokenAccount), 1);
    await eventually(() => tokensOf(scanner, '1').length === 1 && tokensOf(scanner, '2').length === 1, 'transfer publication');
    assert.deepEqual(tokensOf(scanner, '1'), [mintB]);
    assert.deepEqual(tokensOf(scanner, '2'), [mintA]);
    assert.deepEqual(walletSolarians(scanner, '1', a), []);
    assert.deepEqual(walletSolarians(scanner, '1', b).map(token => token.mint), [mintB]);
    assert.deepEqual(walletSolarians(scanner, '2', c).map(token => token.mint), [mintA]);
    assert.deepEqual([...rpc.requests].sort(), [a, c].sort(), 'only the two affected wallets were read once');
    await eventually(() => rpc.watching('account', received.tokenAccount) && !rpc.watching('account', tokenA.tokenAccount), 'token watches updated');

    // Relevant notification with unchanged ownership must not rewrite the file.
    rpc.requests.length = 0;
    const unchanged = scanner.mtime();
    rpc.programEvent(c, mintA, 1, received.tokenAccount);
    await eventually(() => rpc.requests.includes(c), 'unchanged wallet read');
    await delay(500);
    assert.equal(scanner.mtime(), unchanged);

    // An event that arrives while a wallet read is in flight is retained.
    let release;
    const blocked = new Promise(resolve => { release = resolve; });
    let reading = false;
    rpc.setBeforeRead(async wallet => { if (wallet === c && !reading) { reading = true; await blocked; } });
    rpc.requests.length = 0;
    rpc.programEvent(c, mintA, 1, received.tokenAccount);
    await eventually(() => reading, 'in-flight wallet read');
    rpc.programEvent(c, mintA, 1, received.tokenAccount);
    release();
    await eventually(() => rpc.requests.filter(wallet => wallet === c).length === 2, 'event queued during read');
    rpc.setBeforeRead(undefined);

    // Simulate a missed event while the socket is offline. Reconnect triggers a
    // complete reconciliation, including removal of the final holder role.
    rpc.holdings.set(c, []);
    rpc.disconnect();
    await eventually(() => tokensOf(scanner, '2').length === 0 && rpc.watching('program', c), 'reconnect reconciliation');
    assert.deepEqual(tokensOf(scanner, '1'), [mintB]);
    assert.deepEqual(walletSolarians(scanner, '1', b).map(token => token.mint), [mintB]);

    // A failed read may never revoke a holder. The dirty wallet must retry
    // even if no further blockchain notification arrives.
    rpc.requests.length = 0;
    rpc.holdings.set(b, []);
    rpc.failures.add(b);
    assert.equal(rpc.accountEvent(tokenB.tokenAccount), 1);
    await eventually(() => rpc.requests.filter(wallet => wallet === b).length >= 4, 'transient RPC retries');
    await delay(500);
    assert.deepEqual(tokensOf(scanner, '1'), [mintB]);
    rpc.failures.delete(b);
    await eventually(() => tokensOf(scanner, '1').length === 0, 'automatic retry and revocation', 40000);
    assert.deepEqual(walletSolarians(scanner, '1', b), []);

    // New link and unlink update the file and subscription set without waiting
    // for the hourly scan.
    const d = address();
    rpc.holdings.set(d, [owned(mintA)]);
    scanner.writeEntries([...entries.filter(e => e.walletAddress !== b), entry(d, '3')]);
    await eventually(() => tokensOf(scanner, '1').length === 0 && tokensOf(scanner, '3').length === 1 &&
      rpc.watching('program', d) && !rpc.watching('program', b), 'link and unlink');
    assert.equal(walletSolarians(scanner, '1', b), undefined);
    assert.deepEqual(walletSolarians(scanner, '3', d).map(token => token.mint), [mintA]);
  } catch (error) {
    console.error(scanner.logs);
    throw error;
  } finally {
    await scanner.close();
    await rpc.close();
  }
});

test('subscription manager shards more than 1,000 wallet filters and cleans up removed wallets', { timeout: 30000 }, async () => {
  const rpc = await mockRpc();
  const wallets = Array.from({ length: 1001 }, address);
  const changes = [];
  let ready = 0;
  const monitor = new HolderSubscriptions(rpc.url, new Set([mintA]), wallet => changes.push(wallet), () => ready++);
  try {
    monitor.setWallets(wallets);
    await eventually(() => monitor.healthy && rpc.subscriptions.size === 1001, 'sharded subscriptions', 15000);
    assert.equal(ready, 2);
    const counts = new Map();
    for (const { socket } of rpc.subscriptions.values()) counts.set(socket, (counts.get(socket) || 0) + 1);
    assert.deepEqual([...counts.values()].sort((a, b) => a - b), [1, 1000]);
    const wallet = wallets.at(-1);
    rpc.programEvent(wallet, mintA);
    rpc.programEvent(wallet, unrelatedMint);
    await eventually(() => changes.length === 1, 'filtered notification on second socket');
    assert.deepEqual(changes, [wallet]);
    monitor.setWallets([wallet]);
    await eventually(() => rpc.subscriptions.size === 1 && monitor.healthy, 'removed subscription cleanup');
    assert.equal(rpc.watching('program', wallet), true);

    // During an ownership-authority change the same token account can briefly
    // appear in both wallets' cached results. Use a single subscription and
    // notify both wallets until their reads agree on ownership again.
    const other = wallets[0];
    const sharedAccount = address();
    monitor.setWallets([wallet, other]);
    monitor.setTokenAccounts(wallet, [mintA], [{ address: sharedAccount, mint: mintA }]);
    monitor.setTokenAccounts(other, [mintA], [{ address: sharedAccount, mint: mintA }]);
    monitor.sync();
    await eventually(() => monitor.healthy && rpc.watching('account', sharedAccount), 'shared token account watch');
    assert.equal([...rpc.subscriptions.values()].filter(sub => sub.watched === sharedAccount).length, 1);
    changes.length = 0;
    rpc.accountEvent(sharedAccount);
    await eventually(() => changes.length === 2, 'both prior and current token account authorities');
    assert.deepEqual(new Set(changes), new Set([wallet, other]));
    monitor.setEnabled(false);
    await eventually(() => rpc.subscriptions.size === 0 && !monitor.healthy, 'live monitoring disabled');
    assert.equal(monitor.status().enabled, false);
    monitor.setEnabled(true);
    await eventually(() => monitor.healthy && rpc.watching('account', sharedAccount), 'live monitoring restored');
  } finally {
    monitor.setWallets([]);
    await rpc.close();
  }
});

test('large wallet sets retain the 9,900-mint DAS batch path and catch transfers using associated token watches', { timeout: 45000 }, async () => {
  const rpc = await mockRpc();
  const wallets = Array.from({ length: 101 }, address);
  const [a, b] = wallets;
  const tokenAccount = associatedTokenAddress(a, mintA);
  rpc.holdings.set(a, [owned(mintA, tokenAccount)]);
  const scanner = fixture(rpc, wallets.map((wallet, i) => entry(wallet, String(i + 1))), true);
  try {
    await eventually(() => tokensOf(scanner, '1').length === 1 && rpc.watching('account', tokenAccount), 'batched snapshot', 20000);
    assert.deepEqual(walletSolarians(scanner, '1', a).map(token => token.mint), [mintA]);
    assert.deepEqual(walletSolarians(scanner, '2', b), []);
    assert.deepEqual(rpc.batches.slice(0, 10).map(batch => batch.length), [...Array(9).fill(1000), 900]);
    assert.equal(new Set(rpc.batches.slice(0, 10).flat()).size, 9900);
    assert.deepEqual(rpc.requests, []);
    await eventually(() => (scanner.logs.match(/Holders list checked/g) || []).length >= 2, 'startup reconciliation', 20000);
    const newAccount = associatedTokenAddress(b, mintA);
    rpc.holdings.set(a, []);
    rpc.holdings.set(b, [owned(mintA, newAccount)]);
    assert.equal(rpc.accountEvent(tokenAccount), 1);
    assert.equal(rpc.programEvent(b, mintA, 1, newAccount), 1);
    await eventually(() => tokensOf(scanner, '1').length === 0 && tokensOf(scanner, '2').length === 1, 'batched holders transferred');
    assert.deepEqual(walletSolarians(scanner, '1', a), []);
    assert.deepEqual(walletSolarians(scanner, '2', b).map(token => token.mint), [mintA]);
    assert.deepEqual([...rpc.requests].sort(), [a, b].sort());
  } catch (error) {
    console.error(scanner.logs);
    throw error;
  } finally {
    await scanner.close();
    await rpc.close();
  }
});
