const test = require('node:test');
const assert = require('node:assert/strict');
const { adminFee, setFee, inspectBatch, openFees, quote, saveAudit, feeFor, requestPayment, requestAll, matchPayment } = require('../src/solarianFees');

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

test('a recognized finalized sale produces an exact fee and ambiguous transfers stay in review', async t => {
  const { solariansMintList } = require('../src/data/solarians-mintlist.json');
  const { MAGIC_EDEN } = require('../src/marketplaceEvents');
  const mint = solariansMintList[0];
  const creator = 'So11111111111111111111111111111111111111112';
  const holding = { mint, discord: 'user', owner: 'buyer' };
  const db = openFees(':memory:');
  const previousUrl = process.env.SOLANA_RPC_URL;
  const previousWallet = process.env.ROYALTIES_WALLET;
  process.env.SOLANA_RPC_URL = 'https://mainnet.helius-rpc.com/?api-key=test';
  process.env.ROYALTIES_WALLET = creator;
  t.after(() => {
    db.close();
    if (previousUrl === undefined) delete process.env.SOLANA_RPC_URL;
    else process.env.SOLANA_RPC_URL = previousUrl;
    if (previousWallet === undefined) delete process.env.ROYALTIES_WALLET;
    else process.env.ROYALTIES_WALLET = previousWallet;
  });
  const balance = owner => ({ accountIndex: 0, mint, owner, uiTokenAmount: { decimals: 0, amount: '1' } });
  const tx = {
    transaction: { message: { accountKeys: ['token', MAGIC_EDEN, creator].map(pubkey => ({ pubkey })) } },
    meta: {
      preTokenBalances: [{ ...balance('seller'), accountIndex: 3 }], postTokenBalances: [balance('buyer')],
      preBalances: [0, 0, 0], postBalances: [0, 0, 0],
    },
  };
  const instruction = {
    programId: MAGIC_EDEN, instructionName: 'execute_sale',
    decoded: {
      args: { buyer_price: '1234000000', token_size: '1' },
      accounts: [{ name: 'token_mint', pubkey: mint }, { name: 'buyer', pubkey: 'buyer' }, { name: 'seller', pubkey: 'seller' }],
    },
  };
  const results = {
    getTokenAccountsByOwner: { value: [{ pubkey: 'token', account: { data: { parsed: { info: { tokenAmount: { amount: '1' } } } } } }] },
    getSignaturesForAddress: [{ signature: 'sale' }],
    getTransaction: tx,
    getAsset: { id: mint, royalty: { royalty_model: 'creators', basis_points: 500 }, creators: [{ address: creator, share: 100 }] },
  };
  t.mock.method(global, 'fetch', async (url, options) => {
    const { method, params } = JSON.parse(options.body);
    if (method === 'getTransaction' && results.history?.[params[0]]) {
      return Response.json({ result: results.history[params[0]] });
    }
    if (method === 'getSignaturesForAddress' && results.history) {
      return Response.json({ result: [{ signature: params[0] }] });
    }
    if (method === 'getTransaction' && params[0] === 'move') return Response.json({ result: results.move });
    if (method === 'getSignaturesForAddress' && params[0] === 'current') {
      return Response.json({ result: [{ signature: 'move' }] });
    }
    if (method) return Response.json({ result: results[method] });
    return Response.json([{ signature: 'sale', parserStatus: results.parserStatus || 'OK',
      parsed: { transactionStatus: 'OK', instructions: [instruction] } }]);
  });
  const saleName = instruction.instructionName;
  instruction.instructionName = 'unknown';
  assert.deepEqual(await inspectBatch(db, [holding]), []);
  assert.equal(feeFor(db, 'user', 'buyer', mint).status, 'paid');
  assert.equal(adminFee(db, holding).acquisition, 'sale');
  assert.equal(adminFee(db, holding).sale, null);
  const swapProgram = 'TSWAPaqyCSx2KABk68Shruf4rp7CxcNi8hAsbdwmHbN';
  tx.transaction.message.accountKeys[1].pubkey = swapProgram;
  tx.transaction.message.accountKeys.push({ pubkey: 'source' });
  tx.transaction.message.instructions = [{ programId: swapProgram }];
  assert.deepEqual(await inspectBatch(db, [holding]), []);
  assert.equal(feeFor(db, 'user', 'buyer', mint).status, 'paid');
  tx.transaction.message.accountKeys[1].pubkey = MAGIC_EDEN;
  tx.transaction.message.accountKeys.pop();
  delete tx.transaction.message.instructions;
  results.parserStatus = 'ERROR';
  assert.deepEqual(await inspectBatch(db, [holding]), [holding]);
  delete results.parserStatus;
  instruction.instructionName = saleName;
  assert.deepEqual(await inspectBatch(db, [holding]), []);
  assert.deepEqual(feeFor(db, 'user', 'buyer', mint), { status: 'unpaid', amount: '61700000', recipient: creator,
    breakdown: {
      salePriceLamports: '1234000000', basisPoints: 500, expectedLamports: '61700000', netCreditLamports: '0',
    },
  });

  instruction.instructionName = 'execute_sale_v2';
  instruction.decoded.args.buyer_price = '1019000000';
  tx.transaction.message.accountKeys[2].pubkey = 'treasury';
  const payment = (destination, lamports) => ({
    program: 'system', parsed: { type: 'transfer', info: { source: 'buyer', destination, lamports } },
  });
  tx.meta.innerInstructions = [{ index: 0, instructions: [
    payment('seller', 1019000000), payment('treasury', 20380000),
  ] }];
  await inspectBatch(db, [holding]);
  assert.deepEqual(feeFor(db, 'user', 'buyer', mint), { status: 'review' });
  instruction.decoded.args.buyer_price = '1039380000';
  await inspectBatch(db, [holding]);
  assert.deepEqual(feeFor(db, 'user', 'buyer', mint), { status: 'unpaid', amount: '51969000', recipient: creator,
    breakdown: {
      salePriceLamports: '1039380000', basisPoints: 500, expectedLamports: '51969000', netCreditLamports: '0',
    },
  });

  const current = { ...holding, owner: 'holder' };
  results.getTokenAccountsByOwner.value[0].pubkey = 'current';
  results.move = {
    transaction: { message: {
      accountKeys: [{ pubkey: 'current' }, { pubkey: 'token' }],
      instructions: [{ program: 'spl-token', parsed: {
        type: 'transferChecked', info: { source: 'token', destination: 'current' },
      } }],
    } },
    meta: {
      preTokenBalances: [{ ...balance('buyer'), accountIndex: 1 }],
      postTokenBalances: [balance('holder')],
    },
  };
  await inspectBatch(db, [current]);
  assert.equal(adminFee(db, current).sale, 'sale');
  assert.equal(feeFor(db, 'user', 'holder', mint).amount, '51969000');
  for (const dao of [
    '8sWinYWJV94nqNkDkG5wUgDk4N8v2ETD98m73FxmNp2P',
    '2TpMt2hY7LGTedvgJyCyPqtidDSgSmvhQGKEPgBtMpxQ',
  ]) {
    results.move.meta.preTokenBalances[0].owner = dao;
    results.move.transaction.message.accountKeys[2] = { pubkey: dao, signer: true };
    results.move.transaction.message.instructions[0].parsed.info.authority = dao;
    await inspectBatch(db, [current]);
    assert.equal(feeFor(db, 'user', 'holder', mint).status, 'paid');
  }
  results.move.transaction.message.instructions.push(payment('seller', 1000));
  await inspectBatch(db, [current]);
  assert.equal(feeFor(db, 'user', 'holder', mint).status, 'review');
  results.getTokenAccountsByOwner.value[0].pubkey = 'token';
  tx.transaction.message.accountKeys[1].pubkey = 'other';
  assert.deepEqual(await inspectBatch(db, [holding]), []);
  assert.equal(feeFor(db, 'user', 'buyer', mint).status, 'review');

  const entangler = 'qntmGodpGkrM42mN68VCZHXnKqDCT8rdY23wFcXCLPd';
  const legacy = (accountIndex, owner, amount) => ({
    accountIndex, owner, mint: 'legacy', uiTokenAmount: { amount, decimals: 9 },
  });
  const transaction = (keys, instructions, preTokenBalances, postTokenBalances, event) => ({
    transaction: { message: { accountKeys: keys.map(pubkey => ({ pubkey })), instructions } },
    meta: { preTokenBalances, postTokenBalances, logMessages: ['Program log: Instruction: ' + event] },
  });
  const issue = (address, tokenMint, amount, created) => transaction([address], [
    { program: 'spl-token', parsed: { type: 'mintTo', info: { account: address, mint: tokenMint, amount } } },
  ], [], [created]);
  const escrow = { ...balance('pair'), accountIndex: 1 };
  results.history = {
    token: transaction(['token', 'escrow', 'old', 'deposit', entangler], [{ programId: entangler }],
      [escrow, legacy(2, 'buyer', '1000000000')],
      [balance('buyer'), legacy(2, 'buyer', '0'), legacy(3, 'pair', '1000000000')], 'Swap'),
    escrow: transaction(['initial', 'escrow', 'legacy', 'deposit'], [{ programId: entangler }],
      [balance('issuer')], [escrow], 'CreateEntangledPair'),
    initial: issue('initial', mint, '1', balance('issuer')),
    old: issue('old', 'legacy', '1000000000', legacy(0, 'buyer', '1000000000')),
  };
  await inspectBatch(db, [holding]);
  assert.equal(feeFor(db, 'user', 'buyer', mint).status, 'paid');
  results.history.old.transaction.message.instructions.push(payment('seller', 1000));
  await inspectBatch(db, [holding]);
  assert.equal(feeFor(db, 'user', 'buyer', mint).status, 'paid');
});

test('manual fee corrections survive refreshes but expire on a new acquisition', t => {
  const db = openFees(':memory:');
  t.after(() => db.close());
  const holding = { mint: 'mint', owner: 'wallet', discord: 'user' };
  const audit = { status: 'review', sale: 'first' };
  saveAudit(db, holding, audit);
  const edit = status => setFee(db, holding, {
    status, reason: 'Verified receipt', version: adminFee(db, holding).version,
  }, 'admin');
  assert.equal(edit('paid').status, 'paid');
  saveAudit(db, holding, audit);
  assert.equal(adminFee(db, holding).status, 'paid');
  assert.equal(edit('automatic').status, 'review');
  edit('paid');
  saveAudit(db, holding, { ...audit, sale: 'second' });
  assert.equal(adminFee(db, holding).status, 'review');
  edit('paid');
  saveAudit(db, { ...holding, owner: 'another' }, audit);
  assert.equal(feeFor(db, 'user', 'another', 'mint').status, 'review');
  assert.equal(adminFee(db, holding).status, 'checking');
});

test('Pay All settles the quoted sales across wallets once and rejects stale or partial payments', t => {
  const db = openFees(':memory:');
  t.after(() => db.close());
  const holdings = ['one', 'two', 'three'].map(mint => ({ mint, owner: mint, discord: 'user' }));
  const accounts = new Map([['user', { wallets: holdings.map(({ owner }) => ({
    walletAddress: owner, verifiedAt: 1000,
  })) }]]);
  const recipient = 'royalties';
  const quote = { count: 2, recipient, amount: '8000' };
  const statuses = () => holdings.map(({ owner, mint }) => feeFor(db, 'user', owner, mint).status);
  function pay(signature, lamports, slot = 12) {
    matchPayment(db, accounts, signature, {
      slot, blockTime: 10, meta: { err: null },
      transaction: { message: {
        accountKeys: [{ pubkey: 'one', signer: true }],
        instructions: [{ program: 'system', parsed: {
          type: 'transfer', info: { source: 'one', destination: recipient, lamports },
        } }],
      } },
    });
  }
  for (const [index, item] of holdings.entries()) {
    saveAudit(db, item, { status: 'unpaid', sale: item.mint, recipient, amount: ['3000', '5000', '8000'][index] });
  }
  const first = holdings.slice(0, 2);
  assert.equal(requestAll(db, holdings, 10, quote), null);
  assert.equal(requestAll(db, first, 10, { ...quote, amount: '7999' }), null);
  assert.deepEqual(statuses(), ['unpaid', 'unpaid', 'unpaid']);
  requestPayment(db, first[0], 9);
  assert.deepEqual(requestAll(db, first, 10, quote), quote);
  pay('early', 8000, 10);
  pay('partial', 7999);
  assert.deepEqual(statuses(), ['pending', 'pending', 'unpaid']);
  pay('combined', 8000);
  requestPayment(db, holdings[2], 11);
  pay('combined', 8000);
  assert.deepEqual(statuses(), ['paid', 'paid', 'pending']);
  for (const item of first) assert.equal(adminFee(db, item).payment, 'combined');
  pay('single', 8000);
  assert.deepEqual(statuses(), ['paid', 'paid', 'paid']);
});
