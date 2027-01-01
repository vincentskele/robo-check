const fs = require('node:fs');
const { setTimeout: delay } = require('node:timers/promises');
const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
const { PublicKey } = require('@solana/web3.js');
const { dataDir, readWalletHoldings, buildVerifiedAccountIndex, readVerifiedEntries } = require('./accountStore');
const { rpcCall, identifyTransfer, assessRoyalty } = require('./royalties');
const { MARKETPLACE_PROGRAMS } = require('./marketplaceEvents');
const { decodeMarketplaceBatch } = require('./marketplaceFeed');
const { heliusApiKey } = require('./marketplaceWebhook');

const file = path.join(dataDir, 'solarian-fees.sqlite');
const finalized = { commitment: 'finalized' };
const transactionOptions = { ...finalized, encoding: 'jsonParsed', maxSupportedTransactionVersion: 0 };
const rpc = (method, params) => rpcCall(process.env.SOLANA_RPC_URL, method, params);

function openFees(filename = file) {
  if (filename !== ':memory:') fs.mkdirSync(path.dirname(filename), { recursive: true });
  const db = new DatabaseSync(filename);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS audits (
      mint TEXT PRIMARY KEY, owner TEXT, sale TEXT, status TEXT, amount TEXT, recipient TEXT, checked INTEGER
    );
    CREATE TABLE IF NOT EXISTS requests (
      sale TEXT PRIMARY KEY, mint TEXT, owner TEXT, discord TEXT, amount TEXT, recipient TEXT,
      slot INTEGER, payment TEXT UNIQUE
    );
  `);
  return db;
}

function holdings(accounts) {
  const result = [];
  for (const entry of readWalletHoldings()) {
    const discord = String(entry.discordId);
    const account = accounts.get(discord);
    for (const wallet of entry.wallets || []) {
      const owner = wallet.walletAddress;
      if (!account?.wallets.some(w => w.walletAddress === owner && w.verifiedAt === wallet.verifiedAt)) continue;
      for (const token of wallet.solarians || []) result.push({ discord, owner, mint: token.mint });
    }
  }
  return result;
}

function feeFor(db, discord, owner, mint) {
  const row = db.prepare(`SELECT a.*, r.payment, r.discord, r.amount AS quotedAmount, r.recipient AS quotedRecipient FROM audits a
    LEFT JOIN requests r ON a.sale = r.sale WHERE a.mint = ? AND a.owner = ?`).get(mint, owner);
  if (!row) return { status: 'checking' };
  if (row.payment || row.status === 'paid') return { status: 'paid' };
  if (row.status !== 'unpaid') return { status: row.status };
  if (row.discord === discord && (row.amount !== row.quotedAmount || row.recipient !== row.quotedRecipient)) {
    return { status: 'review' };
  }
  return {
    status: row.discord === discord ? 'pending' : 'unpaid',
    amount: row.amount, recipient: row.recipient,
  };
}

function eligibleMints(db, accounts) {
  const result = new Map();
  for (const { discord, owner, mint } of holdings(accounts)) {
    if (feeFor(db, discord, owner, mint).status !== 'paid') continue;
    if (!result.has(discord)) result.set(discord, new Set());
    result.get(discord).add(mint);
  }
  return result;
}

function quote(audit) {
  if (audit.status === 'meets_target' && BigInt(audit.expectedLamports) > 0n) return { status: 'paid' };
  if (!['below_target', 'no_payout_observed'].includes(audit.status)) return { status: 'review' };
  const amount = BigInt(audit.expectedLamports) - BigInt(audit.netCreditLamports);
  const recipient = process.env.ROYALTIES_WALLET?.trim() ||
    (audit.creators.length === 1 ? audit.creators[0].address : null);
  if (!recipient || amount <= 0n || recipient === audit.to || recipient === audit.from) return { status: 'review' };
  return { status: 'unpaid', amount: String(amount), recipient: new PublicKey(recipient).toBase58() };
}

// Keep the background audit within the RPC budget shared with wallet verification.
async function auditRpc(method, params) {
  await delay(420);
  return rpc(method, params);
}

async function acquisition({ mint, owner }) {
  const accounts = await auditRpc('getTokenAccountsByOwner', [owner, { mint }, { ...finalized, encoding: 'jsonParsed' }]);
  const token = accounts.value.find(item => item.account.data.parsed.info.tokenAmount.amount === '1');
  if (!token) return { status: 'review' };
  const history = await auditRpc('getSignaturesForAddress', [token.pubkey, { ...finalized, limit: 30 }]);
  for (const { signature, err } of history) {
    if (err) continue;
    const tx = await auditRpc('getTransaction', [signature, transactionOptions]);
    if (!tx?.meta) throw new Error('Transaction unavailable');
    if (tx.meta.err) continue;
    const index = tx.transaction.message.accountKeys.findIndex(key => key.pubkey === token.pubkey);
    const balance = entries => entries?.find(item => item.accountIndex === index && item.mint === mint)?.uiTokenAmount.amount;
    if (balance(tx.meta.postTokenBalances) !== '1' || balance(tx.meta.preTokenBalances) === '1') continue;
    const transfer = identifyTransfer(tx.meta);
    if (transfer?.mint !== mint || transfer.to !== owner) return { status: 'review' };
    const keys = tx.transaction.message.accountKeys;
    if (!keys.some(key => MARKETPLACE_PROGRAMS.includes(key.pubkey))) return { status: 'review' };
    return { signature, transfer, tx };
  }
  return { status: 'review' };
}

async function inspectBatch(db, items) {
  const candidates = [];
  const failed = [];
  for (const item of items) {
    try {
      const result = await acquisition(item);
      if (result.status) saveAudit(db, item, result);
      else candidates.push({ item, ...result });
    } catch {
      failed.push(item);
    }
  }
  if (!candidates.length) return failed;
  const signatures = [...new Set(candidates.map(candidate => candidate.signature))];
  let decoded;
  try {
    decoded = await decodeMarketplaceBatch(heliusApiKey(process.env.SOLANA_RPC_URL), signatures);
  } catch {
    return failed.concat(candidates.map(candidate => candidate.item));
  }
  for (const { item, signature, transfer, tx } of candidates) {
    try {
      if (!decoded.has(signature)) throw new Error('Marketplace decoder unavailable');
      const sales = decoded.get(signature)?.filter(event => event.type === 'sale');
      if (sales?.length !== 1 || sales[0].mint !== item.mint || sales[0].buyer !== item.owner) {
        saveAudit(db, item, { status: 'review' });
        continue;
      }
      const sale = sales[0];
      const asset = await auditRpc('getAsset', { id: item.mint });
      const price = BigInt(sale.price);
      const marketplace = sale.creatorFee === undefined ? null : { price, fee: BigInt(sale.creatorFee) };
      const audit = assessRoyalty(tx, asset, { ...transfer, from: sale.seller }, price, marketplace);
      saveAudit(db, item, { sale: signature, ...quote(audit) });
    } catch {
      failed.push(item);
    }
  }
  return failed;
}

function saveAudit(db, holding, audit) {
  db.prepare('INSERT OR REPLACE INTO audits VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    holding.mint, holding.owner, audit.sale || null, audit.status, audit.amount || null, audit.recipient || null, Date.now()
  );
}

function requestPayment(db, holding, slot) {
  const { mint, owner, discord } = holding;
  if (!Number.isSafeInteger(slot) || slot <= 0) throw new Error('Finalized slot unavailable');
  const fee = feeFor(db, discord, owner, mint);
  if (fee.status !== 'unpaid') return fee;
  db.prepare(`INSERT INTO requests SELECT sale, mint, owner, ?, amount, recipient, ?, NULL
    FROM audits WHERE mint = ? AND owner = ? AND status = 'unpaid'
    ON CONFLICT(sale) DO UPDATE SET discord = excluded.discord, slot = excluded.slot
    WHERE requests.payment IS NULL AND requests.discord != excluded.discord`).run(discord, slot, mint, owner);
  return feeFor(db, discord, owner, mint);
}

function matchPayment(db, accounts, signature, tx) {
  if (!tx?.meta || tx.meta.err) return;
  const message = tx.transaction.message;
  for (const instruction of message.instructions) {
    if (instruction.program !== 'system' || instruction.parsed?.type !== 'transfer') continue;
    const { source, destination, lamports } = instruction.parsed.info;
    if (source === destination || !Number.isSafeInteger(lamports) || !message.accountKeys.some(key => key.signer && key.pubkey === source)) continue;
    const requests = db.prepare(`SELECT r.* FROM requests r JOIN audits a ON a.sale = r.sale
      WHERE r.payment IS NULL AND r.slot < ? AND r.amount = ? AND r.recipient = ?
      AND a.status = 'unpaid' AND a.amount = r.amount AND a.recipient = r.recipient
      ORDER BY r.slot, r.sale`).all(tx.slot, String(lamports), destination);
    for (const request of requests) {
      const wallets = accounts.get(request.discord)?.wallets || [];
      if (!wallets.some(w => w.walletAddress === request.owner) ||
          !wallets.some(w => w.walletAddress === source && w.verifiedAt && w.verifiedAt <= tx.blockTime * 1000)) continue;
      db.prepare(`UPDATE OR IGNORE requests SET payment = ? WHERE sale = ? AND payment IS NULL
        AND discord = ? AND slot = ?`).run(signature, request.sale, request.discord, request.slot);
      return;
    }
  }
}

async function watchPayments(db, cursors) {
  const pending = db.prepare(`SELECT r.recipient, min(r.slot) AS slot FROM requests r
    JOIN audits a ON a.sale = r.sale AND a.amount = r.amount AND a.recipient = r.recipient
    WHERE r.payment IS NULL AND a.status = 'unpaid' GROUP BY r.recipient`).all();
  for (const recipient of cursors.keys()) {
    if (!pending.some(item => item.recipient === recipient)) cursors.delete(recipient);
  }
  for (const { recipient, slot } of pending) {
    const cursor = cursors.get(recipient);
    const options = { ...finalized, limit: 100 };
    if (cursor) options.until = cursor;
    const entries = [];
    for (;;) {
      const page = await rpc('getSignaturesForAddress', [recipient, options]);
      entries.push(...page.filter(item => item.slot > slot));
      if (page.length < options.limit || page.at(-1).slot <= slot) break;
      options.before = page.at(-1).signature;
    }
    const newest = entries[0]?.signature;
    for (const entry of entries.reverse()) {
      if (entry.err) continue;
      const tx = await rpc('getTransaction', [entry.signature, transactionOptions]);
      if (!tx) throw new Error('Payment transaction unavailable');
      matchPayment(db, buildVerifiedAccountIndex(readVerifiedEntries()), entry.signature, tx);
    }
    if (newest) cursors.set(recipient, newest);
  }
}

function startFees(db) {
  const cursors = new Map();
  const retries = new Map();
  const run = async () => {
    try {
      await watchPayments(db, cursors);
    } catch {
      console.warn('Royalty payment lookup failed. Retrying.');
    }
    try {
      const current = holdings(buildVerifiedAccountIndex(readVerifiedEntries()));
      const lookup = db.prepare('SELECT checked FROM audits WHERE mint = ? AND owner = ?');
      const queue = current.map(item => ({ ...item, checked: lookup.get(item.mint, item.owner)?.checked || 0 }))
        .sort((a, b) => a.checked - b.checked);
      const due = queue.filter(item => Date.now() - item.checked >= 3600000 && Date.now() >= (retries.get(item.mint) || 0));
      const batch = due.slice(0, 5);
      const failed = await inspectBatch(db, batch);
      for (const item of batch) retries.delete(item.mint);
      for (const item of failed) retries.set(item.mint, Date.now() + 60000);
      if (failed.length) console.warn('Solarian fee lookup failed. Retrying.');
    } catch {
      console.warn('Unable to refresh Solarian fees. Retrying.');
    } finally {
      setTimeout(run, 15000).unref();
    }
  };
  run();
}

module.exports = { inspectBatch, file, openFees, holdings, feeFor, eligibleMints, quote, saveAudit, requestPayment, matchPayment, startFees, rpc };
