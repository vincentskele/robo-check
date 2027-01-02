const { solariansMintList } = require('./data/solarians-mintlist.json');
const solarianMints = new Set(solariansMintList);
const TENSOR_MARKETPLACE = 'TCMPhJdwDryooaGtiocG1u3xcYbRpiJzb283XfCZsDp';

function parseSalePrice(value) {
  if (value === undefined || value === null || value === '') return null;
  const text = String(value).trim();
  if (!/^\d{1,9}(\.\d{1,9})?$/.test(text)) throw new Error('Enter a valid SOL price with up to nine decimal places.');
  const [whole, fraction = ''] = text.split('.');
  const lamports = BigInt(whole) * 1000000000n + BigInt(fraction.padEnd(9, '0'));
  if (!lamports) throw new Error('The sale price must be greater than zero.');
  return lamports;
}

// A unique NFT should move from exactly one positive-balance owner to another.
// Reject bundles of indivisible tokens because their payments cannot be reliably
// allocated to individual NFTs without a marketplace-specific sale decoder.
function identifyTransfer(meta) {
  if (!Array.isArray(meta?.preTokenBalances) || !Array.isArray(meta?.postTokenBalances)) return null;
  const balances = new Map();
  for (const [side, entries] of [['before', meta.preTokenBalances], ['after', meta.postTokenBalances]]) {
    for (const entry of entries) {
      if (entry.uiTokenAmount?.decimals !== 0 || entry.uiTokenAmount?.amount !== '1') continue;
      if (!balances.has(entry.mint)) balances.set(entry.mint, { before: [], after: [] });
      balances.get(entry.mint)[side].push(entry.owner || null);
    }
  }
  const transfers = [];
  for (const [mint, { before, after }] of balances) {
    if (before.length !== 1 || after.length !== 1 || !before[0] || !after[0] || before[0] === after[0]) continue;
    transfers.push({ mint, from: before[0], to: after[0] });
  }
  if (transfers.length !== 1 || !solarianMints.has(transfers[0].mint)) return null;
  return transfers[0];
}

function directSolTransfers(transaction) {
  const message = transaction.transaction?.message;
  const inner = (transaction.meta.innerInstructions || []).flatMap(group => group.instructions || []);
  return [...(message?.instructions || []), ...inner].filter(instruction => {
    const info = instruction.parsed?.info;
    return instruction.program === 'system' && ['transfer', 'transferWithSeed'].includes(instruction.parsed?.type) &&
      Number.isSafeInteger(info?.lamports) && info.lamports > 0 && info.source !== info.destination;
  }).map(instruction => instruction.parsed.info);
}

function extractTensorSale(decoded, signature, transfer) {
  if (decoded?.signature !== signature || decoded.parserStatus !== 'OK' || decoded.parsed?.transactionStatus !== 'OK') return null;
  const events = (decoded.parsed.instructions || []).flatMap(instruction => {
    if (instruction.programId !== TENSOR_MARKETPLACE || instruction.instructionName !== 'tcomp_noop') return [];
    return instruction.decoded?.args?.event?.Taker || [];
  }).filter(event => event.asset_id === transfer.mint);
  if (events.length !== 1) return null;
  const event = events[0];
  if (event.currency !== null || ![transfer.from, transfer.to].includes(event.taker) ||
      !/^\d+$/.test(String(event.amount)) || !/^\d+$/.test(String(event.creator_fee))) return null;
  const price = BigInt(event.amount);
  const fee = BigInt(event.creator_fee);
  return price > 0n && fee <= price ? { price, fee } : null;
}

function assessRoyalty(transaction, asset, transfer, suppliedPrice, marketplaceSale = null) {
  const salePrice = marketplaceSale?.price ?? suppliedPrice;
  const royalty = asset?.royalty;
  const bps = royalty?.basis_points;
  const creators = Array.isArray(asset?.creators) ? asset.creators.filter(creator => creator.share > 0) : [];
  if (asset?.id !== transfer.mint || royalty?.royalty_model !== 'creators' || !Number.isInteger(bps) || bps < 0 || bps > 10000 ||
      (bps > 0 && (!creators.every(creator => typeof creator.address === 'string' && Number.isInteger(creator.share)) ||
      new Set(creators.map(creator => creator.address)).size !== creators.length || creators.reduce((sum, creator) => sum + creator.share, 0) !== 100))) {
    return { status: 'unverifiable', message: 'The current royalty configuration could not be established for this mint.' };
  }
  const instructions = directSolTransfers(transaction);
  const keys = transaction.transaction?.message?.accountKeys || [];
  const results = creators.map(creator => {
    const incoming = instructions.filter(info => info.destination === creator.address)
      .reduce((sum, info) => sum + BigInt(info.lamports), 0n);
    const index = keys.findIndex(key => (typeof key === 'string' ? key : key.pubkey) === creator.address);
    const pre = transaction.meta.preBalances?.[index];
    const post = transaction.meta.postBalances?.[index];
    const net = Number.isSafeInteger(pre) && Number.isSafeInteger(post) ? BigInt(post) - BigInt(pre) : null;
    const expected = salePrice === null ? null : salePrice * BigInt(bps) * BigInt(creator.share) / 1000000n;
    return { address: creator.address, share: creator.share, incoming, net, expected };
  });
  const overlap = results.some(creator => [transfer.from, transfer.to].includes(creator.address));
  const observed = results.reduce((sum, creator) => sum + creator.incoming, 0n);
  const netCredit = results.reduce((sum, creator) => sum + (creator.net !== null && creator.net > 0n ? creator.net : 0n), 0n);
  const target = salePrice === null ? null : results.reduce((sum, creator) => sum + creator.expected, 0n);
  let status = 'observed';
  let message = 'Enter the confirmed sale price to compare the observed payments with the current royalty target.';
  if (bps === 0) {
    status = 'no_royalty_configured';
    message = 'The mint currently specifies a zero-percent royalty.';
  } else if (overlap) {
    status = 'unverifiable';
    message = 'A royalty recipient is also an NFT sender or receiver. Sale proceeds and royalties cannot be separated reliably.';
  } else if (marketplaceSale) {
    const marketplace = marketplaceSale.marketplace || 'Tensor';
    const recipientsMet = results.every(creator => creator.net !== null && creator.net >= creator.expected);
    if (marketplaceSale.fee >= target && recipientsMet) {
      status = 'meets_target';
      message = `${marketplace}’s sale event records a creator fee meeting the current royalty target, and creator wallet credits corroborate it.`;
    } else if (marketplaceSale.fee < target && netCredit === marketplaceSale.fee) {
      status = marketplaceSale.fee > 0n ? 'below_target' : 'no_payout_observed';
      message = `${marketplace}’s recorded creator fee and the observed creator wallet credits are below the current royalty target.`;
    } else {
      status = 'unverifiable';
      message = `${marketplace}’s recorded creator fee and creator wallet credits require manual review.`;
    }
  } else if (salePrice !== null) {
    // Require both a direct payment and a corresponding retained SOL credit.
    // A direct account credit without a decoded transfer is evidence to review,
    // but could be an unrelated balance change, rent refund, or payment.
    const meetsTarget = results.every(creator => creator.incoming >= creator.expected && creator.net !== null && creator.net >= creator.expected);
    const netMeetsTarget = results.every(creator => creator.net !== null && creator.net >= creator.expected);
    const ambiguous = results.some(creator => (creator.net === null && creator.incoming > 0n) ||
      (creator.net !== null && creator.net !== creator.incoming));
    if (meetsTarget) {
      status = 'meets_target';
      message = 'Direct SOL transfers and retained SOL balances meet the current royalty target for the supplied sale price.';
    } else if (netMeetsTarget) {
      status = 'net_credit_meets_target';
      message = 'Creator wallet balance increases meet the target. Review marketplace instructions to attribute the credits to royalties.';
    } else if (ambiguous) {
      status = 'unverifiable';
      message = 'The recipient balance changes and decoded SOL transfers differ. Review the transaction manually.';
    } else {
      status = observed > 0n ? 'below_target' : 'no_payout_observed';
      message = observed > 0n ? 'Observed direct SOL payments are below the current royalty target.' : 'No direct SOL royalty payout was observed in this transaction.';
    }
  }
  return {
    status, message, mint: transfer.mint, from: transfer.from, to: transfer.to,
    basisPoints: bps, metadataMutable: Boolean(asset.mutable), salePriceLamports: salePrice?.toString() ?? null,
    priceSource: marketplaceSale ? (marketplaceSale.marketplace === 'Magic Eden' ? 'magic-eden' : 'tensor') : suppliedPrice === null ? null : 'manual',
    suppliedPriceLamports: suppliedPrice?.toString() ?? null, marketplaceFeeLamports: marketplaceSale?.fee.toString() ?? null,
    observedLamports: observed.toString(), netCreditLamports: netCredit.toString(),
    expectedLamports: target?.toString() ?? null,
    creators: results.map(creator => ({
      address: creator.address, share: creator.share, observedLamports: creator.incoming.toString(),
      netLamports: creator.net?.toString() ?? null, expectedLamports: creator.expected?.toString() ?? null,
    })),
  };
}

async function tensorSale(rpcUrl, signature, transaction, transfer) {
  const instructions = [...(transaction.transaction?.message?.instructions || []),
    ...(transaction.meta.innerInstructions || []).flatMap(group => group.instructions || [])];
  if (!instructions.some(instruction => instruction.programId === TENSOR_MARKETPLACE)) return null;
  const url = new URL(rpcUrl);
  if (!['mainnet.helius-rpc.com', 'rpc.helius.xyz'].includes(url.hostname)) return null;
  const apiKey = url.searchParams.get('api-key');
  if (!apiKey) return null;
  const endpoint = new URL('https://mainnet.helius-rpc.com/v1/parsed-events/transactions');
  endpoint.searchParams.set('api-key', apiKey);
  try {
    const response = await fetch(endpoint, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ transactions: [signature] }), signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) return null;
    const result = await response.json();
    const decoded = Array.isArray(result) ? result[0] : result.transactions?.[0] || result.result?.[0];
    return extractTensorSale(decoded, signature, transfer);
  } catch {
    // Marketplace parsing is optional. Native transaction evidence remains
    // available if the decoder is unavailable or does not support the sale.
    return null;
  }
}

async function rpcCall(rpcUrl, method, params, request = fetch) {
  const response = await request(rpcUrl, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'royalty-check', method, params }),
    signal: AbortSignal.timeout(25000),
  });
  if (!response.ok) throw new Error('Solana RPC request failed.');
  const body = await response.json();
  if (body.error || !Object.hasOwn(body, 'result')) throw new Error('Solana RPC could not return the requested data.');
  return body.result;
}

async function checkRoyalty(rpcUrl, signature, salePrice) {
  const transaction = await rpcCall(rpcUrl, 'getTransaction', [signature, {
    encoding: 'jsonParsed', commitment: 'finalized', maxSupportedTransactionVersion: 0,
  }]);
  if (!transaction?.meta || transaction.meta.err) return { status: 'unverifiable', message: 'A successful finalized transaction could not be found.' };
  const transfer = identifyTransfer(transaction.meta);
  if (!transfer) return { status: 'unverifiable', message: 'A single Solarian ownership transfer could not be isolated. Bundles and unsupported transactions require manual review.' };
  const asset = await rpcCall(rpcUrl, 'getAsset', { id: transfer.mint });
  const marketplaceSale = await tensorSale(rpcUrl, signature, transaction, transfer);
  return { signature, blockTime: transaction.blockTime, ...assessRoyalty(transaction, asset, transfer, salePrice, marketplaceSale) };
}

function confirmsMagicEdenPayment(transaction, transfer, price) {
  const payments = directSolTransfers(transaction).filter(info => info.source === transfer.to);
  return payments.some(info => info.destination === transfer.from) &&
    payments.reduce((total, info) => total + BigInt(info.lamports), 0n) === price;
}

module.exports = { parseSalePrice, identifyTransfer, assessRoyalty, extractTensorSale, checkRoyalty, rpcCall, confirmsMagicEdenPayment };
