require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { setTimeout: delay } = require('node:timers/promises');
const { writeJsonAtomic } = require('./atomicJson');
const { Connection, clusterApiUrl, PublicKey } = require('@solana/web3.js');
const {
  dataDir,
  holdersFile,
  buildVerifiedAccountIndex,
  readVerifiedEntries,
  readHolders,
} = require('./accountStore');

const { solariansMintList } = require('./data/solarians-mintlist.json');
const solarianMints = new Set(solariansMintList);
if (!solarianMints.size) throw new Error('Solarians mint list is empty.');
console.log(`✅ Loaded ${solarianMints.size} solarian mint(s)`);

const rpcUrl = process.env.SOLANA_RPC_URL || clusterApiUrl('mainnet-beta');
const connection = new Connection(rpcUrl, 'confirmed');
const rpcHostname = new URL(rpcUrl).hostname;
const supportsDas = ['mainnet.helius-rpc.com', 'devnet.helius-rpc.com', 'rpc.helius.xyz'].includes(rpcHostname);
const batchSize = 1000;
const batchCreditCost = 10 * Math.ceil(solarianMints.size / batchSize);
const configuredRpcDelay = Number.parseInt(process.env.HOLDER_RPC_DELAY_MS, 10);
const rpcDelayMs = Number.isFinite(configuredRpcDelay) && configuredRpcDelay >= 0
  ? configuredRpcDelay
  : 500;

const priorityInterval = 2000;
const priorityRetryInterval = 30000;
const knownAccounts = new Map();
const retryAfter = new Map();

function readAccounts() {
  return buildVerifiedAccountIndex(readVerifiedEntries());
}

function walletSignature(account) {
  return account?.wallets.map(wallet => `${wallet.walletAddress}:${wallet.verifiedAt}`).sort().join(',') || '';
}

function readMetadata() {
  return JSON.parse(fs.readFileSync(path.join(dataDir, 'metadata.json'), 'utf8'));
}

async function getTokenAccounts(wallet, retries = 3) {
  try {
    const pubkey = new PublicKey(wallet);
    await delay(rpcDelayMs);
    const tokenAccounts = await connection.getParsedTokenAccountsByOwner(
      pubkey,
      { programId: new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA') },
      'confirmed'
    );
    return tokenAccounts.value
      .filter(acc => acc.account.data.parsed.info.tokenAmount.uiAmount > 0)
      .map(acc => acc.account.data.parsed.info.mint)
      .filter(mint => solarianMints.has(mint));
  } catch (err) {
    console.error(`❌ Error fetching tokens for wallet ${wallet}: ${err.message}`);
    if (retries > 0) return getTokenAccounts(wallet, retries - 1);
    throw err;
  }
}

async function getAssetBatch(ids) {
  await delay(Math.max(rpcDelayMs, 650));
  const response = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'holders', method: 'getAssetBatch', params: { ids } }),
    signal: AbortSignal.timeout(25000),
  });
  if (!response.ok) throw new Error(`Helius asset batch returned HTTP ${response.status}.`);
  const { result } = await response.json();
  if (!Array.isArray(result)) throw new Error('Helius asset batch returned an invalid result.');
  const expected = new Set(ids);
  for (const asset of result) {
    if (!expected.delete(asset?.id) || (!asset.burnt && !asset.ownership?.owner)) {
      throw new Error('Helius asset batch returned incomplete ownership data.');
    }
  }
  if (expected.size) throw new Error('Helius asset batch omitted requested mints.');
  return result;
}

function buildHolder(account, walletTokens, metadata) {
  const mints = new Set(account.wallets.flatMap(wallet => walletTokens.get(wallet.walletAddress)));
  if (!mints.size) return null;
  return {
    walletAddress: account.primaryWalletAddress || account.walletAddress || null,
    primaryWalletAddress: account.primaryWalletAddress || account.walletAddress || null,
    wallets: account.wallets,
    discordId: account.discordId,
    twitterHandle: account.twitterHandle || null,
    tokens: [...mints].map(mint => ({ mint, metadata: metadata[mint] || null })),
  };
}

// Only this process writes holders.json. Process changed wallet sets between full
// scan requests and publish each account as soon as its own scan succeeds.
async function refreshPriorityAccounts(priorityResults = new Map(), metadata) {
  const accounts = readAccounts();
  const ids = new Set([...accounts.keys(), ...knownAccounts.keys()]);
  for (const id of ids) {
    const account = accounts.get(id);
    const signature = walletSignature(account);
    if (signature === (knownAccounts.get(id) || '') || Date.now() < (retryAfter.get(id) || 0)) continue;
    try {
      const results = new Map();
      for (const wallet of account?.wallets || []) {
        results.set(wallet.walletAddress, await getTokenAccounts(wallet.walletAddress));
      }
      // A wallet might have been unlinked or relinked while RPC calls ran.
      const latestAccount = readAccounts().get(id);
      if (walletSignature(latestAccount) !== signature) continue;
      const holder = latestAccount ? buildHolder(latestAccount, results, metadata ||= readMetadata()) : null;
      const holders = readHolders().filter(entry => String(entry.discordId) !== id);
      if (holder) holders.push(holder);
      writeJsonAtomic(holdersFile, holders);
      if (signature) knownAccounts.set(id, signature);
      else knownAccounts.delete(id);
      retryAfter.delete(id);
      for (const [wallet, mints] of results) priorityResults.set(wallet, mints);
      console.log(`✅ Priority holder check completed for Discord ID ${id}.`);
    } catch (error) {
      retryAfter.set(id, Date.now() + priorityRetryInterval);
      console.error('❌ Priority holder check failed; retrying:', error.message);
    }
  }
}

async function generateHoldersList() {
  console.log(`🔄 Running generateHoldersList at ${new Date().toLocaleString()}`);
  const metadata = readMetadata();
  const accounts = readAccounts();
  const wallets = new Set([...accounts.values()].flatMap(account => account.wallets.map(wallet => wallet.walletAddress)));
  const walletTokens = new Map();
  const priorityResults = new Map();
  const checkPriority = () => refreshPriorityAccounts(priorityResults, metadata);
  await checkPriority();

  if (supportsDas && wallets.size > batchCreditCost) {
    console.log(`🔎 Scanning collection in batches for ${wallets.size} linked wallets.`);
    for (const wallet of wallets) walletTokens.set(wallet, []);
    const mints = [...solarianMints];
    for (let index = 0; index < mints.length; index += batchSize) {
      const assets = await getAssetBatch(mints.slice(index, index + batchSize));
      for (const asset of assets) {
        const owner = asset.ownership?.owner;
        if (!asset.burnt && walletTokens.has(owner)) walletTokens.get(owner).push(asset.id);
      }
      await checkPriority();
    }
  } else {
    console.log(`🔎 Scanning ${wallets.size} individual wallets.`);
    for (const wallet of wallets) {
      walletTokens.set(wallet, await getTokenAccounts(wallet));
      await checkPriority();
    }
  }

  for (const [wallet, mints] of priorityResults) walletTokens.set(wallet, mints);
  const latestAccounts = readAccounts();
  const previous = new Map(readHolders().map(holder => [String(holder.discordId), holder]));
  const holders = [];
  const completedAccounts = [];
  for (const [id, account] of latestAccounts) {
    // Preserve an existing holder if a newly changed wallet has not been checked yet.
    if (!account.wallets.every(wallet => walletTokens.has(wallet.walletAddress))) {
      if (previous.has(id)) holders.push(previous.get(id));
      continue;
    }
    const holder = buildHolder(account, walletTokens, metadata);
    if (holder) holders.push(holder);
    completedAccounts.push([id, walletSignature(account)]);
  }

  writeJsonAtomic(holdersFile, holders);
  for (const [id, signature] of completedAccounts) {
    knownAccounts.set(id, signature);
    retryAfter.delete(id);
  }
  console.log(`🎉 Holders list updated at ${new Date().toLocaleString()}`);
  console.log(`📝 File written to: ${holdersFile}`);
}

// On restart, prioritize accounts verified since the last published snapshot.
const lastPublished = fs.existsSync(holdersFile) ? fs.statSync(holdersFile).mtimeMs : 0;
for (const [id, account] of readAccounts()) {
  if (!lastPublished || account.wallets.every(wallet => Number(wallet.verifiedAt) <= lastPublished)) {
    knownAccounts.set(id, walletSignature(account));
  }
}

const intervalMs = Number.parseInt(process.env.GENERATE_HOLDERS_INTERVAL, 10) || 900000;
let running = false;
let nextFullScan = 0;
async function runHolderChecks() {
  if (running) return;
  running = true;
  try {
    if (Date.now() >= nextFullScan) {
      nextFullScan = Date.now() + intervalMs;
      await generateHoldersList();
    } else {
      await refreshPriorityAccounts();
    }
  } catch (error) {
    console.error('❌ Holder generation failed; keeping the previous holders list:', error.message);
  } finally {
    running = false;
  }
}

runHolderChecks();
setInterval(runHolderChecks, priorityInterval);
console.log(`⏳ Full holder scans run every ${intervalMs / 60000} minute(s), with priority checks every ${priorityInterval / 1000} seconds.`);
