const { solariansMintList } = require('./data/solarians-mintlist.json');
const { PublicKey } = require('@solana/web3.js');

const TENSOR = 'TCMPhJdwDryooaGtiocG1u3xcYbRpiJzb283XfCZsDp';
const MAGIC_EDEN = 'M2mx93ekt1fmXSVkTrUL9xVFHkmME8HTUi5Cyc5aF7K';
const MAGIC_EDEN_MMM = 'mmm3XBJg5gk8XJxEKBvdgptZz6SgK4tXvn36sodowMc';
const MARKETPLACE_PROGRAMS = [TENSOR, MAGIC_EDEN, MAGIC_EDEN_MMM];
const solarianMints = new Set(solariansMintList);
const magicEdenListings = new Set(['sell', 'sell_v2', 'sell_v3']);
const magicEdenSales = new Set(['execute_sale', 'execute_sale_v2', 'execute_sale_v3', 'execute_sale_v4']);

function formatSol(amount) {
  const value = BigInt(amount);
  const fractional = (value % 1000000000n).toString().padStart(9, '0').replace(/0+$/, '');
  return `${value / 1000000000n}${fractional ? `.${fractional}` : ''} SOL`;
}

function lamports(value, allowZero = false) {
  if (!/^\d+$/.test(String(value))) return null;
  const amount = BigInt(value);
  return amount > 0n || allowZero ? amount.toString() : null;
}

function account(instruction, name) {
  return instruction?.decoded?.accounts?.find(entry => entry.name === name)?.pubkey;
}

function transferParties(transfers, mint) {
  // Marketplace escrows can route one NFT through several token accounts.
  // Aggregate owner changes to identify the two endpoints of that chain.
  const changes = new Map();
  for (const transfer of transfers || []) {
    if (transfer.mint !== mint || transfer.decimals !== 0 || String(transfer.rawTokenAmount) !== '1') continue;
    const from = transfer.fromUserAccount;
    const to = transfer.toUserAccount;
    if (!from || !to || from === to) continue;
    changes.set(from, (changes.get(from) || 0) - 1);
    changes.set(to, (changes.get(to) || 0) + 1);
  }
  const sellers = [...changes].filter(([, amount]) => amount === -1);
  const buyers = [...changes].filter(([, amount]) => amount === 1);
  if (sellers.length !== 1 || buyers.length !== 1 || [...changes.values()].some(amount => Math.abs(amount) > 1)) return null;
  return { seller: sellers[0][0], buyer: buyers[0][0] };
}

function tensorEvents(instruction, instructions, transaction) {
  if (instruction.instructionName !== 'tcomp_noop') return [];
  const event = instruction.decoded?.args?.event;
  const results = [];
  for (const maker of event?.Maker || []) {
    // A Maker event with zero remaining quantity represents a cancellation.
    // A bid has a bid_id; a private listing is not intended for a public feed.
    const price = lamports(maker.amount);
    if (solarianMints.has(maker.asset_id) && maker.bid_id === null && Number(maker.quantity) === 0) {
      results.push({ type: 'cancel', mint: maker.asset_id });
    } else if (solarianMints.has(maker.asset_id) && maker.bid_id === null && maker.currency === null &&
        maker.private_taker === null && Number(maker.quantity) > 0 && maker.maker && price) {
      results.push({ type: 'listing', marketplace: 'Tensor', mint: maker.asset_id, seller: maker.maker, price });
    }
  }
  for (const taker of event?.Taker || []) {
    const mint = taker.asset_id;
    const price = lamports(taker.amount);
    const creatorFee = lamports(taker.creator_fee, true);
    if (!solarianMints.has(mint) || taker.currency !== null || !price || creatorFee === null || BigInt(creatorFee) > BigInt(price)) continue;
    const parent = instructions.find(candidate => candidate.programId === TENSOR && candidate !== instruction &&
      candidate.instructionIndex === instruction.instructionIndex && account(candidate, 'nft_mint') === mint);
    const parties = transferParties(transaction.tokenTransfers, mint);
    // For an accepted bid, the taker is the seller. For a listing purchase,
    // the taker is the buyer. Named roles can recover escrow-routed parties.
    const namedSeller = account(parent, 'owner') || account(parent, 'seller');
    const seller = taker.bid_id ? taker.taker : namedSeller || parties?.seller;
    const buyer = taker.bid_id ? account(parent, 'owner') || parties?.buyer : taker.taker;
    if (!seller || !buyer || seller === buyer) continue;
    const sellerIsEscrow = !taker.bid_id && !namedSeller && !PublicKey.isOnCurve(new PublicKey(seller).toBuffer());
    results.push({ type: 'sale', marketplace: 'Tensor', mint, seller, buyer, price, creatorFee, sellerIsEscrow });
  }
  return results;
}

function magicEdenEvent(instruction) {
  const mint = account(instruction, 'token_mint') || account(instruction, 'mint');
  if (solarianMints.has(mint) && ['cancel_sell', 'cancel_sell_v2'].includes(instruction.instructionName)) {
    return { type: 'cancel', mint };
  }
  const args = instruction.decoded?.args;
  const price = lamports(args?.buyer_price);
  if (!solarianMints.has(mint) || !price || String(args?.token_size) !== '1') return null;
  if (magicEdenListings.has(instruction.instructionName)) {
    const seller = account(instruction, 'wallet') || account(instruction, 'seller');
    return seller ? { type: 'listing', marketplace: 'Magic Eden', mint, seller, price } : null;
  }
  if (magicEdenSales.has(instruction.instructionName)) {
    const seller = account(instruction, 'seller');
    const buyer = account(instruction, 'buyer');
    return seller && buyer && buyer !== seller ? { type: 'sale', marketplace: 'Magic Eden', mint, seller, buyer, price } : null;
  }
  return null;
}

function mmmSaleInstruction(instruction) {
  return instruction.programId === MAGIC_EDEN_MMM &&
    ['sol_fulfill_buy', 'sol_fulfill_sell'].includes(instruction.instructionName);
}

function mmmSaleFromLogs(logs) {
  const stack = [];
  const sales = [];
  for (const log of logs || []) {
    const invoke = /^Program (\w+) invoke \[\d+\]$/.exec(log);
    if (invoke) stack.push(invoke[1]);
    const end = /^Program (\w+) (?:success|failed:.*)$/.exec(log);
    if (end) stack.pop();
    if (stack.at(-1) !== MAGIC_EDEN_MMM || !log.startsWith('Program log: {')) continue;
    try {
      const value = JSON.parse(log.slice('Program log: '.length));
      if (Number.isSafeInteger(value.total_price) && Number.isSafeInteger(value.royalty_paid) &&
          value.total_price > 0 && value.royalty_paid >= 0 && value.royalty_paid <= value.total_price) {
        const lpFee = value.lp_fee ?? 0;
        if (!Number.isSafeInteger(lpFee) || lpFee < 0 || lpFee > value.total_price - value.royalty_paid) continue;
        sales.push({ price: String(value.total_price), creatorFee: String(value.royalty_paid), lpFee: String(lpFee) });
      }
    } catch { /* Ignore other program logs. */ }
  }
  return sales.length === 1 ? sales[0] : null;
}

function mmmEvent(instruction, transaction) {
  const mint = account(instruction, 'asset_mint');
  const args = instruction.decoded?.args?.args;
  if (!solarianMints.has(mint) || String(args?.asset_amount) !== '1' || !transaction.mmmSale) return null;
  const payer = account(instruction, 'payer');
  const owner = account(instruction, 'owner');
  const poolBuys = instruction.instructionName === 'sol_fulfill_buy';
  const seller = poolBuys ? payer : owner;
  const buyer = poolBuys ? owner : payer;
  if (!seller || !buyer || seller === buyer) return null;
  const { price, creatorFee, lpFee } = transaction.mmmSale;
  const sale = { type: 'sale', marketplace: 'Magic Eden', mint, seller, buyer, price, creatorFee };
  // Pool buys log the gross escrow debit. Pool sells charge royalties on total_price.
  if (poolBuys) {
    const base = BigInt(price) - BigInt(creatorFee) - BigInt(lpFee ?? 0);
    if (base <= 0n) return null;
    sale.royaltyBase = String(base);
  }
  return sale;
}

function parseMarketplaceEvents(value) {
  const { transaction, instructions } = value || {};
  if (!transaction?.signature || transaction.status !== 'ok' || transaction.error || !Array.isArray(instructions)) return [];
  const events = new Map();
  for (const instruction of instructions) {
    let parsed = [];
    if (instruction.programId === TENSOR) parsed = tensorEvents(instruction, instructions, transaction);
    if (instruction.programId === MAGIC_EDEN) {
      const event = magicEdenEvent(instruction);
      if (event) parsed.push(event);
    }
    if (mmmSaleInstruction(instruction) && instructions.filter(mmmSaleInstruction).length === 1) {
      const event = mmmEvent(instruction, transaction);
      if (event) parsed.push(event);
    }
    for (const event of parsed) {
      if (event.type === 'cancel') {
        events.delete(`${transaction.signature}:listing:${event.mint}`);
        continue;
      }
      const id = `${transaction.signature}:${event.type}:${event.mint}`;
      events.set(id, { ...event, id, signature: transaction.signature, blockTime: transaction.blockTime });
    }
  }
  // A mint listed and bought in the same transaction is already sold.
  for (const event of events.values()) {
    if (event.type === 'sale') events.delete(`${event.signature}:listing:${event.mint}`);
  }
  return [...events.values()];
}

module.exports = { formatSol, TENSOR, MAGIC_EDEN, MAGIC_EDEN_MMM, MARKETPLACE_PROGRAMS, parseMarketplaceEvents, mmmSaleInstruction, mmmSaleFromLogs };
