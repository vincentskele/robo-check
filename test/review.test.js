const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { test } = require('node:test');
const { writeJsonAtomic, withFileLock } = require('../src/atomicJson');
const { matchesPaymentRequest } = require('../src/paymentMatch');

test('atomic JSON write replaces data without leaving a temporary file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'robo-check-test-'));
  const file = path.join(dir, 'data.json');
  try {
    writeJsonAtomic(file, [{ value: 1 }]);
    withFileLock(file, () => writeJsonAtomic(file, [{ value: 2 }]));
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), [{ value: 2 }]);
    assert.deepEqual(fs.readdirSync(dir), ['data.json']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('payment matching rejects wrong source, failed timing, and reused amounts', () => {
  const now = Date.now();
  const entry = {
    walletAddress: 'wallet-A', receivingAddress: 'receiver', amount: '0.00000100',
    createdAt: now - 10000, expiresAt: now + 10000,
  };
  const transfer = { source: 'wallet-A', destination: 'receiver', lamports: 1000 };
  assert.equal(matchesPaymentRequest(entry, transfer, now, 'receiver', now), true);
  assert.equal(matchesPaymentRequest(entry, { ...transfer, source: 'wallet-B' }, now, 'receiver', now), false);
  assert.equal(matchesPaymentRequest(entry, transfer, now - 20000, 'receiver', now), false);
  assert.equal(matchesPaymentRequest(entry, transfer, now + 20000, 'receiver', now), false);
  assert.equal(matchesPaymentRequest(entry, transfer, now, 'receiver', now + 20000), false);
  assert.equal(matchesPaymentRequest(entry, { ...transfer, lamports: 999 }, now, 'receiver', now), false);

  const selfTransferEntry = { ...entry, receivingAddress: entry.walletAddress };
  const selfTransfer = { ...transfer, destination: entry.walletAddress };
  assert.equal(matchesPaymentRequest(selfTransferEntry, selfTransfer, now, entry.walletAddress, now), true);
  assert.equal(matchesPaymentRequest(selfTransferEntry, transfer, now, entry.walletAddress, now), false);
  assert.equal(matchesPaymentRequest(selfTransferEntry, { ...selfTransfer, source: 'wallet-B' }, now, entry.walletAddress, now), false);
});

test('unlinking a primary wallet promotes another linked wallet and blocks a second owner', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'robo-check-account-'));
  const priorDataDir = process.env.ROBO_CHECK_DATA_DIR;
  process.env.ROBO_CHECK_DATA_DIR = dataDir;
  const accounts = require('../src/accountStore');
  try {
    accounts.upsertVerifiedWallet({ discordId: '123456789012345678', walletAddress: 'wallet-A' });
    accounts.upsertVerifiedWallet({ discordId: '123456789012345678', walletAddress: 'wallet-B' });
    assert.throws(() => accounts.upsertVerifiedWallet({
      discordId: '999999999999999999', walletAddress: 'wallet-A',
    }), /already linked/);
    accounts.unlinkWallet('123456789012345678', 'wallet-A');
    const account = accounts.getAccountByDiscordId('123456789012345678');
    assert.equal(account.primaryWalletAddress, 'wallet-B');
    assert.equal(account.walletCount, 1);
  } finally {
    if (priorDataDir === undefined) delete process.env.ROBO_CHECK_DATA_DIR;
    else process.env.ROBO_CHECK_DATA_DIR = priorDataDir;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('payment requests require the matching Discord account or bot signature', async () => {
  const port = 20000 + crypto.randomInt(20000);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'robo-check-data-'));
  const botToken = 'test-bot-token';
  const accountSecret = 'test-account-secret';
  const child = spawn(process.execPath, ['src/server.js'], {
    cwd: path.resolve(__dirname, '..'),
    env: {
      ...process.env,
      PORT: String(port),
      BASE_URL: `http://127.0.0.1:${port}`,
      TOKEN: botToken,
      DISCORD_ACCOUNT_TOKEN_SECRET: accountSecret,
      DISCORD_CLIENT_ID: '123456789012345678',
      ROBO_CHECK_DATA_DIR: dataDir,
      RECEIVING_ADDRESS: 'legacy-recipient',
    },
    stdio: 'ignore',
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    let ready = false;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      if (child.exitCode !== null) throw new Error(`Server exited with ${child.exitCode}`);
      try {
        const response = await fetch(`${baseUrl}/api/address`);
        ready = response.ok;
        if (ready) break;
      } catch (_) {}
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(ready, 'server started');

    const body = { discordId: '123456789012345678', walletAddress: '11111111111111111111111111111111' };
    const post = (headers, payload = body) => fetch(`${baseUrl}/payment-request`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(payload),
    });
    assert.equal((await post({})).status, 401);

    const tokenPayload = Buffer.from(JSON.stringify({ discordId: '999999999999999999', exp: Date.now() + 60000 })).toString('base64url');
    const tokenSignature = crypto.createHmac('sha256', accountSecret).update(tokenPayload).digest('base64url');
    assert.equal((await post({ Authorization: `Bearer ${tokenPayload}.${tokenSignature}` })).status, 403);

    const timestamp = Date.now();
    const signature = crypto.createHmac('sha256', botToken)
      .update(`${timestamp}:${body.discordId}:${body.walletAddress}`).digest('hex');
    assert.equal((await post({ 'X-Robo-Check-Timestamp': String(timestamp), 'X-Robo-Check-Signature': signature }, {
      ...body, walletAddress: '22222222222222222222222222222222',
    })).status, 401);
    assert.equal((await post({ 'X-Robo-Check-Timestamp': String(timestamp), 'X-Robo-Check-Signature': signature }, {
      ...body, twitterHandle: 'invalid-handle!',
    })).status, 400);

    const authenticatedHeaders = {
      'X-Robo-Check-Timestamp': String(timestamp),
      'X-Robo-Check-Signature': signature,
    };
    const created = await post(authenticatedHeaders);
    assert.equal(created.status, 200);
    const payment = await created.json();
    assert.match(payment.amount, /^0\.\d{8}$/);
    assert.equal(payment.receivingAddress, body.walletAddress);
    const repeated = await post(authenticatedHeaders);
    assert.equal(repeated.status, 200);
    assert.deepEqual(await repeated.json(), payment);
    const pending = JSON.parse(fs.readFileSync(path.join(dataDir, 'tokens.json'), 'utf8'));
    assert.equal(pending.length, 1);
    assert.equal(pending[0].receivingAddress, body.walletAddress);

    // Requests already issued before the switch retain their original recipient.
    pending[0].receivingAddress = 'legacy-recipient';
    writeJsonAtomic(path.join(dataDir, 'tokens.json'), pending);
    const legacy = await post(authenticatedHeaders);
    assert.equal(legacy.status, 200);
    assert.deepEqual(await legacy.json(), { ...payment, receivingAddress: 'legacy-recipient' });
    const wrongAccountPayload = { ...body, discordId: '999999999999999999' };
    assert.equal((await post(authenticatedHeaders, wrongAccountPayload)).status, 401);

    // The linked-wallet response distinguishes empty, unscanned, and populated wallets.
    const walletAddresses = [body.walletAddress, '22222222222222222222222222222222', '33333333333333333333333333333333'];
    writeJsonAtomic(path.join(dataDir, 'verified.json'), walletAddresses.map((walletAddress, index) => ({
      discordId: body.discordId, walletAddress, verifiedAt: 100, isPrimary: index === 0,
    })));
    const accountTokenPayload = Buffer.from(JSON.stringify({ discordId: body.discordId, exp: Date.now() + 60000 })).toString('base64url');
    const accountTokenSignature = crypto.createHmac('sha256', accountSecret).update(accountTokenPayload).digest('base64url');
    const getAccount = async () => {
      const response = await fetch(`${baseUrl}/api/account`, {
        headers: { Authorization: `Bearer ${accountTokenPayload}.${accountTokenSignature}` },
      });
      assert.equal(response.status, 200);
      return new Map((await response.json()).wallets.map(wallet => [wallet.walletAddress, wallet.solarians]));
    };
    assert.equal((await getAccount()).get(walletAddresses[0]), null);
    const solarian = { mint: 'mint-A', name: 'Solarian #1', image: null, title: 'Pilot' };
    writeJsonAtomic(path.join(dataDir, 'wallet-holdings.json'), [{
      discordId: body.discordId,
      wallets: [
        { walletAddress: walletAddresses[0], verifiedAt: 100, solarians: [solarian] },
        { walletAddress: walletAddresses[1], verifiedAt: 100, solarians: [] },
        { walletAddress: walletAddresses[2], verifiedAt: 99, solarians: [solarian] },
      ],
    }]);
    const accountWallets = await getAccount();
    assert.deepEqual(accountWallets.get(walletAddresses[0]), [solarian]);
    assert.deepEqual(accountWallets.get(walletAddresses[1]), []);
    assert.equal(accountWallets.get(walletAddresses[2]), null, 'ignore results from a previous link');

    const oauth = await fetch(`${baseUrl}/auth/discord`, { redirect: 'manual' });
    const redirect = new URL(oauth.headers.get('location'));
    assert.ok(redirect.searchParams.get('state'));
    assert.match(oauth.headers.get('set-cookie'), /HttpOnly/i);
    assert.equal((await fetch(`${baseUrl}/auth/discord/callback?code=fake&state=wrong`)).status, 400);
  } finally {
    child.kill('SIGTERM');
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
