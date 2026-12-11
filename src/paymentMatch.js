const { LAMPORTS_PER_SOL } = require('@solana/web3.js');

function matchesPaymentRequest(entry, transfer, transactionTimeMs, receivingAddress, now = Date.now()) {
  const expiresAt = Number(entry?.expiresAt);
  const createdAt = Number(entry?.createdAt) || expiresAt - 15 * 60 * 1000;
  const amount = Number(entry?.amount);
  return Boolean(entry && transfer && !entry.verified &&
    Number.isFinite(expiresAt) && expiresAt > now &&
    Number.isFinite(createdAt) && transactionTimeMs >= createdAt - 1000 &&
    transactionTimeMs <= expiresAt &&
    (!entry.receivingAddress || entry.receivingAddress === receivingAddress) &&
    transfer.destination === receivingAddress &&
    transfer.source === entry.walletAddress &&
    Number.isFinite(amount) && Number(transfer.lamports) === Math.round(amount * LAMPORTS_PER_SOL));
}

module.exports = { matchesPaymentRequest };
