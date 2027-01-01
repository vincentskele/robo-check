const test = require('node:test');
const assert = require('node:assert/strict');
const { openFees, quote, saveAudit, feeFor, requestPayment, matchPayment } = require('../src/solarianFees');

test('royalty quotes collect only the shortfall and reject ambiguous recipients', () => {
  const address = 'So11111111111111111111111111111111111111112';
  const audit = {
    status: 'below_target', expectedLamports: '50000000', netCreditLamports: '20000000',
    creators: [{ address }],
  };
  const previous = process.env.ROYALTIES_WALLET;
  delete process.env.ROYALTIES_WALLET;
  try {
    assert.deepEqual(quote(audit), { status: 'unpaid', amount: '30000000', recipient: address });
    assert.equal(quote({ ...audit, creators: [audit.creators[0], { address: 'another' }] }).status, 'review');
    assert.equal(quote({ ...audit, status: 'unverifiable' }).status, 'review');
    assert.equal(quote({ ...audit, status: 'meets_target' }).status, 'paid');
  } finally {
    if (previous !== undefined) process.env.ROYALTIES_WALLET = previous;
  }
});

test('a finalized exact transfer from a second linked wallet settles one sale only', t => {
  const db = openFees(':memory:');
  t.after(() => db.close());
  const holding = { discord: 'user', owner: 'holder', mint: 'one' };
  const second = { ...holding, mint: 'two' };
  const fee = { status: 'unpaid', amount: '5000', recipient: 'royalties' };
  saveAudit(db, holding, { ...fee, sale: 'sale1' });
  saveAudit(db, second, { ...fee, sale: 'sale2' });
  const accounts = new Map([['user', { wallets: ['holder', 'payer'].map(walletAddress => ({
    walletAddress, verifiedAt: 1000,
  })) }]]);
  const status = mint => feeFor(db, 'user', 'holder', mint).status;
  function pay({ source = 'payer', destination = 'royalties', lamports = 5000, slot = 11, err = null, signer = true } = {}) {
    matchPayment(db, accounts, 'payment', {
      slot, blockTime: 10, meta: { err },
      transaction: { message: {
        accountKeys: [{ pubkey: source, signer }],
        instructions: [{ program: 'system', parsed: { type: 'transfer', info: { source, destination, lamports } } }],
      } },
    });
  }
  pay();
  assert.equal(status('one'), 'unpaid');
  requestPayment(db, holding, 10);
  requestPayment(db, second, 10);
  for (const invalid of [{ source: 'other' }, { destination: 'other' }, { slot: 10 }, { lamports: 4999 },
    { err: 'failed' }, { signer: false }]) {
    pay(invalid);
    assert.equal(status('one'), 'pending');
  }
  pay();
  pay();
  assert.equal(status('one'), 'paid');
  assert.equal(status('two'), 'pending');
  saveAudit(db, holding, { ...fee, sale: 'resale' });
  assert.equal(status('one'), 'unpaid');
});
