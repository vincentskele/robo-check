const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
const { PublicKey } = require('@solana/web3.js');
const { dataDir, readWalletHoldings, buildVerifiedAccountIndex, readVerifiedEntries } = require('./accountStore');
const { rpcCall, identifyTransfer, assessRoyalty, confirmsMagicEdenPayment } = require('./royalties');
const { MARKETPLACE_PROGRAMS } = require('./marketplaceEvents');
const { decodeMarketplaceBatch } = require('./marketplaceFeed');
const { heliusApiKey } = require('./marketplaceWebhook');

const file = path.join(dataDir, 'solarian-fees.sqlite');
const finalized = { commitment: 'finalized' };
const transactionOptions = { ...finalized, encoding: 'jsonParsed', maxSupportedTransactionVersion: 1 };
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
      slot INTEGER, payment TEXT
    );
    CREATE TABLE IF NOT EXISTS payments (signature TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS batches (
      discord TEXT, recipient TEXT, amount TEXT, slot INTEGER, sales TEXT,
      PRIMARY KEY (discord, sales)
    );
    CREATE TABLE IF NOT EXISTS fee_overrides (
      mint TEXT PRIMARY KEY, owner TEXT, discord TEXT, acquisition TEXT, revision TEXT,
      status TEXT, amount TEXT, recipient TEXT, actor TEXT, reason TEXT, changed INTEGER
    );
    CREATE VIEW IF NOT EXISTS effective_fees AS
      SELECT a.mint, a.owner, a.sale, a.status, a.amount, a.recipient
      FROM audits a WHERE NOT EXISTS (
        SELECT 1 FROM fee_overrides o WHERE o.mint = a.mint AND o.owner = a.owner
      )
      UNION ALL
      SELECT mint, owner, revision, status, amount, recipient FROM fee_overrides;
  `);
  if (db.prepare("PRAGMA index_list(requests)").all().some(index => index.origin === 'u')) {
    db.exec(`
      BEGIN IMMEDIATE;
      INSERT OR IGNORE INTO payments SELECT payment FROM requests WHERE payment IS NOT NULL;
      ALTER TABLE requests RENAME TO old_requests;
      CREATE TABLE requests (
        sale TEXT PRIMARY KEY, mint TEXT, owner TEXT, discord TEXT, amount TEXT, recipient TEXT,
        slot INTEGER, payment TEXT
      );
      INSERT INTO requests SELECT * FROM old_requests;
      DROP TABLE old_requests;
      COMMIT;
    `);
  }
  if (!db.prepare('PRAGMA table_info(audits)').all().some(column => column.name === 'breakdown')) {
    db.exec('ALTER TABLE audits ADD COLUMN breakdown TEXT');
  }
  if (!db.prepare('PRAGMA table_info(audits)').all().some(column => column.name === 'acquisition')) {
    db.exec('ALTER TABLE audits ADD COLUMN acquisition TEXT');
  }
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
  const row = db.prepare(`SELECT a.*, audit.breakdown, r.payment, r.discord, r.amount AS quotedAmount, r.recipient AS quotedRecipient FROM effective_fees a
    LEFT JOIN audits audit ON audit.mint = a.mint AND audit.owner = a.owner AND audit.sale = a.sale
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
    ...(row.breakdown && { breakdown: JSON.parse(row.breakdown) }),
  };
}

function eligibleMints(db, accounts, unpaid) {
  const result = new Map();
  for (const { discord, owner, mint } of holdings(accounts)) {
    const { status } = feeFor(db, discord, owner, mint);
    if (status === 'unpaid' || status === 'pending') unpaid?.add(discord);
    if (status !== 'paid') continue;
    if (!result.has(discord)) result.set(discord, new Set());
    result.get(discord).add(mint);
  }
  return result;
}

function paidHolders(db, accounts, holders, unpaid) {
  const eligible = eligibleMints(db, accounts, unpaid);
  const result = new Map();
  for (const holder of holders) {
    const id = String(holder.discordId);
    const tokens = (holder.tokens || []).filter(token => eligible.get(id)?.has(token.mint));
    if (tokens.length) result.set(id, { ...holder, tokens });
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

const ENTANGLER = 'qntmGodpGkrM42mN68VCZHXnKqDCT8rdY23wFcXCLPd';
const DAO_WALLETS = new Set([
  '8sWinYWJV94nqNkDkG5wUgDk4N8v2ETD98m73FxmNp2P',
  '2TpMt2hY7LGTedvgJyCyPqtidDSgSmvhQGKEPgBtMpxQ',
]);

function isDaoGift(tx, mint, holder, destination) {
  const { accountKeys, instructions } = tx.transaction.message;
  const source = tx.meta.preTokenBalances.find(b => b.mint === mint && b.uiTokenAmount.amount === '1');
  if (!DAO_WALLETS.has(source?.owner) || !accountKeys.some(k => k.pubkey === source.owner && k.signer)) return false;
  if (!tx.meta.postTokenBalances.some(b => b.mint === mint && b.owner === holder &&
      accountKeys[b.accountIndex]?.pubkey === destination && b.uiTokenAmount.amount === '1')) return false;
  const address = accountKeys[source.accountIndex]?.pubkey;
  let gifted = false;
  for (const [index, instruction] of instructions.entries()) {
    const { program, programId, parsed } = instruction;
    if (programId === 'ComputeBudget111111111111111111111111111111') continue;
    if (program === 'spl-associated-token-account' && ['create', 'createIdempotent'].includes(parsed?.type)) continue;
    // The DAO's giveaway transaction includes this instruction without any inner calls.
    if (programId === 'DeJBGdMFa1uynnnKiwrVioatTuHmNLpyFKnmB5kaFdzQ' &&
        tx.meta.innerInstructions?.every(group => group.index !== index)) continue;
    if (program !== 'spl-token') return false;
    if (parsed?.type === 'closeAccount' && parsed.info.account === address) continue;
    if (!['transfer', 'transferChecked'].includes(parsed?.type)) return false;
    const { authority, multisigAuthority, source: from, destination: to } = parsed.info;
    if ((authority || multisigAuthority) !== source.owner) return false;
    if (from === address && to === destination) gifted = true;
  }
  return gifted;
}

function entanglerInstruction(tx, name) {
  const { instructions } = tx.transaction.message;
  return instructions.filter(i => i.programId === ENTANGLER).length === 1 &&
    instructions.every(i => i.programId === ENTANGLER ||
      (i.program === 'spl-token' && ['approve', 'revoke'].includes(i.parsed?.type)) ||
      i.programId === 'ComputeBudget111111111111111111111111111111') &&
    tx.meta.logMessages?.includes('Program log: Instruction: ' + name);
}

function hasOriginalMint(tx, mint, address, amount) {
  const instructions = tx.transaction.message.instructions || [];
  return instructions.some(i => i.program === 'spl-token' &&
    ['mintTo', 'mintToChecked'].includes(i.parsed?.type) &&
    i.parsed.info.mint === mint && i.parsed.info.account === address &&
    (i.parsed.info.amount ?? i.parsed.info.tokenAmount?.amount) === amount) &&
    instructions.every(i => ['spl-token', 'spl-associated-token-account'].includes(i.program) ||
      (i.program === 'system' && i.parsed?.type === 'createAccount') ||
      i.programId === 'metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s');
}

// A swap can only establish original ownership when both assets trace to issuance.
async function originalPair(tx, transfer, escrow, signature) {
  const { accountKeys: keys } = tx.transaction.message;
  const legacy = tx.meta.preTokenBalances.find(b => b.owner === transfer.to &&
    b.uiTokenAmount.decimals === 9 && b.uiTokenAmount.amount === '1000000000');
  if (!legacy) return false;
  const { mint, accountIndex } = legacy;
  const deposit = tx.meta.postTokenBalances.find(b => b.mint === mint && b.owner === transfer.from &&
    b.uiTokenAmount.amount === '1000000000');
  if (!deposit || !tx.meta.postTokenBalances.some(b => b.accountIndex === accountIndex &&
    b.mint === mint && b.uiTokenAmount.amount === '0')) return false;
  const history = await auditRpc('getSignaturesForAddress', [escrow, { ...finalized, before: signature, limit: 1 }]);
  if (!history.length) return false;
  const pair = await auditRpc('getTransaction', [history[0].signature, transactionOptions]);
  if (!pair?.meta || pair.meta.err || !entanglerInstruction(pair, 'CreateEntangledPair')) return false;
  const pairKeys = pair.transaction.message.accountKeys;
  if (!pairKeys.some(k => k.pubkey === mint) || !pairKeys.some(k => k.pubkey === keys[deposit.accountIndex].pubkey)) return false;
  const initial = pair.meta.preTokenBalances.find(b => b.mint === transfer.mint && b.uiTokenAmount.amount === '1');
  if (!initial?.owner || !pair.meta.postTokenBalances.some(b => b.mint === transfer.mint &&
      pairKeys[b.accountIndex].pubkey === escrow && b.uiTokenAmount.amount === '1')) return false;
  let address = keys[accountIndex].pubkey;
  let before = signature;
  for (let remaining = 20; remaining > 0;) {
    const entries = await auditRpc('getSignaturesForAddress', [address, { ...finalized, before, limit: remaining }]);
    let moved = false;
    for (const entry of entries) {
      remaining--;
      if (entry.err) continue;
      const prior = await auditRpc('getTransaction', [entry.signature, transactionOptions]);
      if (!prior?.meta) throw new Error('Transaction unavailable');
      const message = prior.transaction.message;
      const index = message.accountKeys.findIndex(k => k.pubkey === address);
      const holds = balances => balances.some(b => b.accountIndex === index && b.mint === mint &&
        b.uiTokenAmount.amount === '1000000000');
      if (!holds(prior.meta.postTokenBalances) || holds(prior.meta.preTokenBalances)) continue;
      if (hasOriginalMint(prior, mint, address, '1000000000')) {
        return { address: pairKeys[initial.accountIndex].pubkey, holder: initial.owner, before: history[0].signature };
      }
      const source = prior.meta.preTokenBalances.find(b => b.mint === mint && b.uiTokenAmount.amount === '1000000000');
      const previous = source && message.accountKeys[source.accountIndex]?.pubkey;
      if (!previous || !isWalletTransfer(message.instructions, previous, address)) return false;
      address = previous;
      before = entry.signature;
      moved = true;
      break;
    }
    if (!moved) break;
  }
  return false;
}

async function acquisition({ mint, owner }) {
  const accounts = await auditRpc('getTokenAccountsByOwner', [owner, { mint }, { ...finalized, encoding: 'jsonParsed' }]);
  const token = accounts.value.find(item => item.account.data.parsed.info.tokenAmount.amount === '1');
  if (!token) return { status: 'review' };
  let address = token.pubkey;
  let holder = owner;
  let before;
  let acquisition;
  let originalSwap = false;
  // Follow the exact source token account, excluding the transfer we just traced.
  // Bound RPC work even for accounts with long histories.
  let remaining = 30;
  while (remaining > 0) {
    const history = await auditRpc('getSignaturesForAddress', [address, { ...finalized, before, limit: remaining }]);
    let previous;
    for (const { signature, err } of history) {
      remaining--;
      if (err) continue;
      const tx = await auditRpc('getTransaction', [signature, transactionOptions]);
      if (!tx?.meta) throw new Error('Transaction unavailable');
      if (tx.meta.err) continue;
      const { accountKeys: keys, instructions } = tx.transaction.message;
      const index = keys.findIndex(key => key.pubkey === address);
      const balance = entries => entries?.find(item => item.accountIndex === index && item.mint === mint)?.uiTokenAmount.amount;
      if (balance(tx.meta.postTokenBalances) !== '1' || balance(tx.meta.preTokenBalances) === '1') continue;
      acquisition ??= signature;
      if (isDaoGift(tx, mint, holder, address)) return { status: 'paid', acquisition };
      if (originalSwap && tx.meta.postTokenBalances.some(b => b.accountIndex === index && b.owner === holder) &&
          hasOriginalMint(tx, mint, address, '1')) {
        return { status: 'paid', acquisition };
      }
      const transfer = identifyTransfer(tx.meta);
      if (transfer?.mint !== mint || transfer.to !== holder) return { status: 'review', sale: acquisition, acquisition };
      if (keys.some(key => MARKETPLACE_PROGRAMS.includes(key.pubkey))) {
        return { signature, acquisition, transfer, tx };
      }
      const source = tx.meta.preTokenBalances.find(item => item.mint === mint && item.uiTokenAmount.amount === '1');
      const sourceAddress = keys[source.accountIndex]?.pubkey;
      if (!sourceAddress) return { status: 'review', sale: acquisition, acquisition };
      if (keys.some(key => key.pubkey === ENTANGLER)) {
        if (originalSwap || !entanglerInstruction(tx, 'Swap')) return { status: 'review', sale: acquisition, acquisition };
        previous = await originalPair(tx, transfer, sourceAddress, signature);
        originalSwap = true;
        break;
      }
      if (!isWalletTransfer(instructions, sourceAddress, address)) {
        // Other programs can also transfer a single Solarian. Ask the decoder
        // before deciding whether the transfer has a detectable sale.
        if (instructions?.some(instruction => instruction.programId)) {
          return { signature, acquisition, transfer, tx };
        }
        return { status: 'review', sale: acquisition, acquisition };
      }
      previous = { address: sourceAddress, holder: transfer.from, before: signature };
      break;
    }
    if (!previous) break;
    ({ address, holder, before } = previous);
  }
  // A completed trace with no sale qualifies. An exhausted scan is inconclusive.
  if (acquisition && remaining > 0) return { status: 'paid', acquisition };
  return { status: 'review', sale: acquisition, acquisition };
}

function isWalletTransfer(instructions, source, destination) {
  let transfers = 0;
  for (const instruction of instructions || []) {
    const { program, programId, parsed } = instruction;
    if (programId === 'ComputeBudget111111111111111111111111111111') continue;
    if (program === 'spl-associated-token-account' && ['create', 'createIdempotent'].includes(parsed?.type)) continue;
    if (program !== 'spl-token') return false;
    if (parsed?.type === 'closeAccount' && parsed.info.account === source) continue;
    if (!['transfer', 'transferChecked'].includes(parsed?.type) ||
        parsed.info.source !== source || parsed.info.destination !== destination) return false;
    transfers++;
  }
  return transfers === 1;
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
  for (const { item, signature, acquisition, transfer, tx } of candidates) {
    try {
      const events = decoded.get(signature);
      if (!events) throw new Error('Marketplace decoder unavailable');
      const sales = events.filter(event => event.type === 'sale');
      if (sales.length === 0) {
        saveAudit(db, item, { status: 'paid', acquisition });
        continue;
      }
      if (sales.length !== 1 || sales[0].mint !== item.mint || sales[0].buyer !== transfer.to) {
        saveAudit(db, item, { status: 'review', sale: signature, acquisition });
        continue;
      }
      const sale = sales[0];
      const asset = await auditRpc('getAsset', { id: item.mint });
      const price = BigInt(sale.price);
      const marketplace = sale.creatorFee === undefined ? null : {
        price: BigInt(sale.royaltyBase ?? sale.price), fee: BigInt(sale.creatorFee), marketplace: sale.marketplace,
      };
      const audit = assessRoyalty(tx, asset, { ...transfer, from: sale.seller }, price, marketplace);
      const missingCreator = audit.creators?.some(creator => creator.netLamports === null);
      const confirmedSale = sale.marketplace === 'Magic Eden' && sale.seller === transfer.from &&
        audit.status === 'no_payout_observed' && audit.creators.length === 1 &&
        !tx.transaction.message.accountKeys.some(key => key.pubkey === audit.creators[0].address) &&
        confirmsMagicEdenPayment(tx, transfer, price);
      const result = missingCreator && !confirmedSale ? { status: 'review' } : quote(audit);
      if (result.recipient === item.owner) {
        saveAudit(db, item, { status: 'review', sale: signature, acquisition });
        continue;
      }
      if (result.status === 'paid') result.amount = audit.netCreditLamports;
      if (result.status === 'unpaid') {
        result.breakdown = {
          salePriceLamports: audit.salePriceLamports,
          basisPoints: audit.basisPoints,
          expectedLamports: audit.expectedLamports,
          netCreditLamports: audit.netCreditLamports,
        };
      }
      saveAudit(db, item, { sale: signature, acquisition, ...result });
    } catch {
      failed.push(item);
    }
  }
  return failed;
}

function saveAudit(db, holding, audit) {
  const acquisition = audit.acquisition || audit.sale || null;
  db.prepare(`DELETE FROM fee_overrides WHERE mint = ? AND
    (owner != ? OR discord != ? OR (acquisition IS NOT NULL AND ? IS NOT NULL AND acquisition != ?))`)
    .run(holding.mint, holding.owner, holding.discord, acquisition, acquisition);
  if (acquisition) {
    db.prepare('UPDATE fee_overrides SET acquisition = ? WHERE mint = ? AND acquisition IS NULL')
      .run(acquisition, holding.mint);
  }
  db.prepare('INSERT OR REPLACE INTO audits (mint, owner, sale, status, amount, recipient, checked, breakdown, acquisition) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    holding.mint, holding.owner, audit.sale || null, audit.status, audit.amount || null, audit.recipient || null, Date.now(),
    audit.breakdown ? JSON.stringify(audit.breakdown) : null, acquisition
  );
}

function adminFee(db, holding) {
  const { mint, owner, discord } = holding;
  const fee = feeFor(db, discord, owner, mint);
  const audit = db.prepare('SELECT sale, acquisition, status, amount, checked FROM audits WHERE mint = ? AND owner = ?').get(mint, owner);
  const manual = db.prepare('SELECT revision, actor, reason, changed, amount FROM fee_overrides WHERE mint = ? AND owner = ?').get(mint, owner);
  const receipt = db.prepare('SELECT payment, amount FROM requests WHERE sale = ?').get(manual?.revision || audit?.sale || '');
  return {
    ...fee, amount: fee.amount || receipt?.amount || (manual ? manual.amount : audit?.amount) || null,
    sale: audit?.sale || null, payment: receipt?.payment || null,
    acquisition: audit?.acquisition || audit?.sale || null,
    automatic: audit?.status || 'checking', manual: manual || null,
    version: JSON.stringify([owner, audit?.sale, audit?.acquisition, manual?.revision, fee.status, fee.amount, receipt?.payment]),
  };
}

function setFee(db, holding, { status, amount, reason, version }, actor) {
  const { mint, owner, discord } = holding;
  const current = adminFee(db, holding);
  if (current.version !== version) throw new Error('Fee details changed. Reload and try again.');
  if (!['paid', 'unpaid', 'review', 'automatic'].includes(status)) throw new Error('Invalid fee status.');
  if (typeof reason !== 'string' || !reason.trim() || reason.length > 300) throw new Error('Enter a reason of up to 300 characters.');
  if (status === 'automatic') {
    db.prepare('DELETE FROM fee_overrides WHERE mint = ? AND owner = ?').run(mint, owner);
  } else {
    let recipient = null;
    if (status === 'unpaid' || (status === 'paid' && amount)) {
      if (!/^[1-9]\d{0,15}$/.test(amount) || !Number.isSafeInteger(Number(amount))) throw new Error('Enter a positive SOL amount.');
    }
    if (status === 'unpaid') {
      recipient = process.env.ROYALTIES_WALLET?.trim() || current.recipient;
      if (!recipient || recipient === owner) throw new Error('Check the royalty wallet configuration.');
      recipient = new PublicKey(recipient).toBase58();
    }
    db.prepare('INSERT OR REPLACE INTO fee_overrides VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(mint, owner, discord, current.acquisition, randomUUID(), status, ['unpaid', 'paid'].includes(status) ? amount ?? null : null,
        recipient, actor, reason.trim(), Date.now());
  }
  return adminFee(db, holding);
}

function requestPayment(db, holding, slot) {
  const { mint, owner, discord } = holding;
  if (!Number.isSafeInteger(slot) || slot <= 0) throw new Error('Finalized slot unavailable');
  const fee = feeFor(db, discord, owner, mint);
  if (fee.status !== 'unpaid') return fee;
  db.prepare(`INSERT INTO requests SELECT sale, mint, owner, ?, amount, recipient, ?, NULL
    FROM effective_fees WHERE mint = ? AND owner = ? AND status = 'unpaid'
    ON CONFLICT(sale) DO UPDATE SET discord = excluded.discord, slot = excluded.slot
    WHERE requests.payment IS NULL AND requests.discord != excluded.discord`).run(discord, slot, mint, owner);
  return feeFor(db, discord, owner, mint);
}

function atomic(db, operation) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = operation();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function requestAll(db, holdings, slot, expected) {
  return atomic(db, () => {
    const due = holdings.map(item => ({
      ...item, fee: feeFor(db, item.discord, item.owner, item.mint),
    })).filter(item => ['unpaid', 'pending'].includes(item.fee.status));
    const recipient = due[0]?.fee.recipient;
    const amount = String(due.reduce((sum, item) => sum + BigInt(item.fee.amount), 0n));
    if (due.length < 2 || due.length !== expected.count || amount !== expected.amount ||
        recipient !== expected.recipient || due.some(item => item.fee.recipient !== recipient) ||
        !Number.isSafeInteger(Number(amount))) return null;

    const sales = [];
    for (const item of due) {
      if (requestPayment(db, item, slot).status !== 'pending') throw new Error('Fee changed');
      const row = db.prepare('SELECT sale FROM effective_fees WHERE mint = ? AND owner = ?')
        .get(item.mint, item.owner);
      sales.push(row.sale);
    }
    const unique = [...new Set(sales)];
    if (unique.length !== due.length) throw new Error('Duplicate sale');
    db.prepare('INSERT OR IGNORE INTO batches VALUES (?, ?, ?, ?, ?)')
      .run(due[0].discord, recipient, amount, slot, JSON.stringify(unique.sort()));
    return { count: due.length, recipient, amount };
  });
}

function matchPayment(db, accounts, signature, tx) {
  if (!tx?.meta || tx.meta.err) return;
  const message = tx.transaction.message;
  for (const instruction of message.instructions) {
    if (instruction.program !== 'system' || instruction.parsed?.type !== 'transfer') continue;
    const { source, destination, lamports } = instruction.parsed.info;
    if (source === destination || !Number.isSafeInteger(lamports) || !message.accountKeys.some(key => key.signer && key.pubkey === source)) continue;
    const requests = db.prepare(`SELECT r.* FROM requests r JOIN effective_fees a ON a.sale = r.sale
      WHERE r.payment IS NULL AND r.slot < ? AND r.recipient = ?
      AND a.mint = r.mint AND a.owner = r.owner
      AND a.status = 'unpaid' AND a.amount = r.amount AND a.recipient = r.recipient
      ORDER BY r.slot, r.sale`).all(tx.slot, destination).filter(request => {
      const wallets = accounts.get(request.discord)?.wallets || [];
      return wallets.some(w => w.walletAddress === request.owner) &&
        wallets.some(w => w.walletAddress === source && w.verifiedAt && w.verifiedAt <= tx.blockTime * 1000);
    });
    const bySale = new Map(requests.map(request => [request.sale, request]));
    const batches = db.prepare('SELECT * FROM batches WHERE recipient = ? AND amount = ? AND slot < ? ORDER BY slot')
      .all(destination, String(lamports), tx.slot);
    let selected;
    for (const batch of batches) {
      const members = JSON.parse(batch.sales).map(sale => bySale.get(sale));
      if (members.every(row => row?.discord === batch.discord && row.slot <= batch.slot) &&
          members.reduce((sum, row) => sum + BigInt(row.amount), 0n) === BigInt(lamports)) {
        selected = members;
        break;
      }
    }
    selected ||= requests.filter(row => row.amount === String(lamports)).slice(0, 1);
    if (!selected.length) continue;
    atomic(db, () => {
      if (!db.prepare('INSERT OR IGNORE INTO payments VALUES (?)').run(signature).changes) return;
      for (const row of selected) {
        const result = db.prepare(`UPDATE requests SET payment = ? WHERE sale = ? AND payment IS NULL
          AND discord = ? AND slot = ?`).run(signature, row.sale, row.discord, row.slot);
        if (!result.changes) throw new Error('Payment request changed');
      }
      for (const batch of db.prepare('SELECT sales FROM batches WHERE discord = ?').all(selected[0].discord)) {
        if (JSON.parse(batch.sales).some(sale => selected.some(row => row.sale === sale))) {
          db.prepare('DELETE FROM batches WHERE discord = ? AND sales = ?').run(selected[0].discord, batch.sales);
        }
      }
    });
    return;
  }
}

async function watchPayments(db, cursors) {
  const pending = db.prepare(`SELECT r.recipient, min(r.slot) AS slot FROM requests r
    JOIN effective_fees a ON a.sale = r.sale AND a.amount = r.amount AND a.recipient = r.recipient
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

module.exports = { adminFee, setFee, inspectBatch, file, openFees, holdings, feeFor, eligibleMints, paidHolders, quote, saveAudit, requestPayment, requestAll, matchPayment, startFees, rpc };
