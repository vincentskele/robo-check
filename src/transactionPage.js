const fs = require('node:fs/promises');
const path = require('node:path');
const { dataDir } = require('./accountStore');
const { formatSol } = require('./marketplaceEvents');
const { archivedEvents } = require('./marketplaceHistory');

const explorers = [
  ['Solana Explorer', 'explorer.solana.com'],
  ['Solscan', 'solscan.io'],
  ['SolanaFM', 'solana.fm'],
  ['Orb', 'orbmarkets.io'],
];

// Reuse parsed snapshots until the bot atomically replaces either file.
const snapshots = new Map();
async function snapshot(name, fallback) {
  const file = path.join(dataDir, name);
  const stat = await fs.stat(file).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (!stat) return fallback;
  const cached = snapshots.get(name);
  if (cached?.inode === stat.ino && cached.mtime === stat.mtimeMs) return cached.data;
  const data = JSON.parse(await fs.readFile(file, 'utf8'));
  snapshots.set(name, { inode: stat.ino, mtime: stat.mtimeMs, data });
  return data;
}

function wallet(address, label, escrow = false) {
  const short = address.slice(0, 4) + '…' + address.slice(-4);
  const content = `<strong>${label}</strong><code>${short}</code>`;
  if (escrow) return `<div class="wallet">${content}</div>`;
  return `<a class="wallet" href="https://magiceden.io/u/${address}" target="_blank" rel="noopener noreferrer"
    aria-label="${label} ${address} NFT portfolio (opens in a new tab)">
    ${content}<small>Portfolio ↗</small>
  </a>`;
}

function movement(event, metadata) {
  const { seller, buyer, sellerIsEscrow, price, type } = event;
  const sale = type === 'sale';
  const validWallet = address => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address);
  if (!validWallet(seller) || (sale && !validWallet(buyer)) || !/^\d+$/.test(price)) return '';
  const image = metadata?.image;
  const artwork = /^https:\/\/arweave\.net\/[\w-]+$/.test(image)
    ? `<img src="${image}" alt="Solarian" width="112" height="112">`
    : 'Solarian';
  const amount = `<span class="amount"><i aria-hidden="true"></i>${formatSol(price)}</span>`;
  const source = wallet(seller, sellerIsEscrow ? 'Escrow' : 'Seller', sellerIsEscrow);
  if (!sale) return `<section class="listing"><h1>Solarian listed</h1>
    ${source}<div>${artwork}</div><div>Asking price ${amount}</div>
  </section>`;
  return `<section><h1>Solarian sold</h1>
    <div class="trade">
      ${source}
      <div class="arrow right" role="img" aria-label="Solarian to buyer">${artwork}</div>
      ${wallet(buyer, 'Buyer')}
      <div class="arrow left" role="img" aria-label="${formatSol(price)} from buyer">${amount}</div>
    </div>
  </section>`;
}

module.exports = async function transactionPage(req, res) {
  const { signature } = req.params;
  if (!/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(signature)) {
    return res.status(400).type('text').send('Invalid Solana transaction signature.');
  }
  let details = '';
  try {
    let matches = archivedEvents(dataDir, signature);
    if (!matches.length) {
      const outbox = await snapshot('marketplace-outbox.json', []);
      matches = outbox.map(entry => entry.event).filter(event => event.signature === signature);
    }
    if (matches.length) {
      const metadata = await snapshot('metadata.json', {});
      details = matches.map(event => movement(event, metadata[event.mint])).join('');
    }
  } catch (error) {
    console.error('Unable to load transaction details:', error.message);
  }
  const links = explorers.map(([name, host]) =>
    `<a href="https://${host}/tx/${signature}">${name} <span aria-hidden="true">→</span></a>`
  ).join('');
  res.send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>View transaction | Robo-Check</title>
  <link rel="icon" href="/favicon.png">
  <link rel="stylesheet" href="/transaction.css">
</head>
<body>
  <main>
    ${details}
    <h2>Choose a Solana explorer</h2>
    <code class="signature">${signature}</code>
    <nav aria-label="Transaction explorers">${links}</nav>
  </main>
</body>
</html>`);
};
