const fs = require('node:fs');
const path = require('node:path');
const bs58 = require('bs58');

function archiveEvents(directory, entries) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(directory, 'marketplace-history.sqlite'));
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS history (
        signature BLOB NOT NULL,
        mint BLOB NOT NULL,
        seller BLOB NOT NULL,
        buyer BLOB,
        price INTEGER NOT NULL,
        escrow INTEGER NOT NULL,
        PRIMARY KEY (signature, mint)
      ) WITHOUT ROWID;
      BEGIN IMMEDIATE;
    `);
    const insert = db.prepare('INSERT OR IGNORE INTO history VALUES (?, ?, ?, ?, ?, ?)');
    for (const { event } of entries) {
      insert.run(
        bs58.decode(event.signature), bs58.decode(event.mint), bs58.decode(event.seller),
        event.type === 'sale' ? bs58.decode(event.buyer) : null,
        BigInt(event.price), Number(Boolean(event.sellerIsEscrow))
      );
    }
    db.exec('COMMIT');
  } finally {
    db.close();
  }
}

function archivedEvents(directory, signature) {
  const file = path.join(directory, 'marketplace-history.sqlite');
  if (!fs.existsSync(file)) return [];
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const query = db.prepare('SELECT mint, seller, buyer, price, escrow FROM history WHERE signature = ?');
    query.setReadBigInts(true);
    return query.all(bs58.decode(signature)).map(row => ({
      mint: bs58.encode(row.mint),
      seller: bs58.encode(row.seller),
      buyer: row.buyer ? bs58.encode(row.buyer) : undefined,
      type: row.buyer ? 'sale' : 'listing',
      price: row.price.toString(),
      sellerIsEscrow: Boolean(row.escrow),
    }));
  } finally {
    db.close();
  }
}

module.exports = { archiveEvents, archivedEvents };
