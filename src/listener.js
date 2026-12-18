const path = require('path'); // Ensure path is loaded first
require('dotenv').config({ path: path.resolve(__dirname, '../.env') }); // Load .env explicitly

const { Connection, PublicKey } = require('@solana/web3.js');
const express = require('express');
const fs = require('fs');
const http = require('http');
const WebSocket = require('ws'); // Import WebSocket
const { writeJsonAtomic, withFileLock } = require('./atomicJson');
const { matchesPaymentRequest } = require('./paymentMatch');
const { setting, reportService } = require('./adminSettings');
const {
  dataDir,
  verifiedFile,
  readVerifiedEntries,
  upsertVerifiedWallet,
} = require('./accountStore');

// Ensure required environment variables exist
if (!process.env.LISTENER_PORT || !process.env.SOLANA_RPC_URL) {
  console.error("❌ ERROR: Missing required environment variables in .env file.");
  process.exit(1);
}

// Load environment variables
const SOLANA_RPC_URL = process.env.SOLANA_RPC_URL;
const RECEIVING_ADDRESS = process.env.RECEIVING_ADDRESS || null;
const LISTENER_PORT = process.env.LISTENER_PORT || 4000;


const connection = new Connection(SOLANA_RPC_URL, {
  commitment: 'confirmed',
  fetchMiddleware: (url, options, next) => next(url, { ...options, signal: AbortSignal.timeout(25000) }),
});

// Paths to JSON storage
const tokensFile = path.join(dataDir, 'tokens.json');

// Ensure the `data/` directory exists
if (!fs.existsSync(dataDir)) {
  fs.mkdirSync(dataDir, { recursive: true });
}

// Initialize JSON files if missing
const ensureFileExists = (filePath, defaultValue = []) => {
  if (!fs.existsSync(filePath)) {
    writeJsonAtomic(filePath, defaultValue);
  }
};

ensureFileExists(tokensFile);
ensureFileExists(verifiedFile);

// Read & Write JSON helper functions
const readJson = (filePath) => {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!Array.isArray(parsed)) throw new Error('Expected a JSON array.');
    return parsed;
  } catch (error) {
    console.error(`❌ Error reading ${filePath}:`, error);
    throw error;
  }
};

const writeJson = (filePath, data) => {
  writeJsonAtomic(filePath, data);
};

// Keep track of processed transaction signatures (avoid re-checking)
const processedSignatures = new Map();
let checking = false;
let lastPoll = 0;
let lastPollSucceeded = null;
let rpcHealthy = null;
let checkingRpc = false;
async function reportHealth() {
  if (checkingRpc) return;
  checkingRpc = true;
  try { await connection.getSlot(); rpcHealthy = true; }
  catch { rpcHealthy = false; }
  finally {
    checkingRpc = false;
    try { reportService('listener', { healthy: rpcHealthy && lastPollSucceeded !== false, rpcHealthy, lastPoll, lastPollSucceeded, checking, pollIntervalMs: setting('SOLANA_POLL_INTERVAL') }); }
    catch (error) { console.error('Unable to publish listener status:', error.message); }
  }
}

// === Express & WebSocket Setup ===
const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

// Broadcast function to notify connected clients of a confirmed payment
const broadcastPaymentConfirmed = (paymentData) => {
  // paymentData might include: { discordId, amount, walletAddress, verifiedAt, txId }
  const message = JSON.stringify({ status: "confirmed", ...paymentData });
  wss.clients.forEach(client => {
    if (client.readyState === WebSocket.OPEN) {
      client.send(message);
    }
  });
};

// Scan each pending wallet's transaction history, including transfers to itself.
async function checkWalletTransactions(pending, now) {
  const wallet = new PublicKey(pending.walletAddress);
  const earliestCreatedAt = Number(pending.createdAt) || Number(pending.expiresAt) - 15 * 60 * 1000;

  const signatures = [];
  let before;
  do {
    const page = await connection.getSignaturesForAddress(wallet, { limit: 100, before }, 'confirmed');
    if (!page.length) break;
    signatures.push(...page);
    before = page[page.length - 1].signature;
    if (page.length < 100 || (page[page.length - 1].blockTime &&
      page[page.length - 1].blockTime * 1000 < earliestCreatedAt - 1000)) break;
  } while (signatures.length < 10000);

  if (signatures.length >= 10000) {
    console.warn(`⚠️ Transaction scan reached 10000 signatures for ${pending.walletAddress}; pending verification needs review.`);
  }

  for (const sigInfo of signatures.reverse()) {
    const signature = sigInfo.signature;
    const cacheKey = `${pending.walletAddress}:${signature}`;
    if (processedSignatures.has(cacheKey)) continue;
    if (sigInfo.err || (sigInfo.blockTime && sigInfo.blockTime * 1000 < earliestCreatedAt - 1000)) {
      processedSignatures.set(cacheKey, now);
      continue;
    }

    const txn = await connection.getParsedTransaction(signature, {
      commitment: 'confirmed',
      maxSupportedTransactionVersion: 0
    });
    if (!txn) continue;
    if (!txn.meta || txn.meta.err || !txn.blockTime) {
      processedSignatures.set(cacheKey, now);
      continue;
    }

    const message = txn.transaction.message;
    if (!message.accountKeys.some(account => account.signer && account.pubkey.equals(wallet))) {
      processedSignatures.set(cacheKey, now);
      continue;
    }

    // A self-transfer has no net SOL balance change apart from fees.
    // Match the transfer instruction's amount and both addresses directly.
    for (const ix of message.instructions) {
      if (ix.program !== 'system' || ix.parsed?.type !== 'transfer') continue;

      const matched = withFileLock(tokensFile, () => {
        const tokens = readJson(tokensFile);
        const token = tokens.find(entry => entry.walletAddress === pending.walletAddress &&
          entry.token === pending.token &&
          matchesPaymentRequest(entry, ix.parsed.info, txn.blockTime * 1000,
            entry.receivingAddress || RECEIVING_ADDRESS || entry.walletAddress, now));
        if (!token) return null;

        const previouslyUsed = readVerifiedEntries().find(entry => entry.txId === signature);
        if (previouslyUsed) {
          // Recover if verification was saved before the pending request could be removed.
          if (previouslyUsed.token === token.token && previouslyUsed.walletAddress === token.walletAddress) {
            writeJson(tokensFile, tokens.filter(entry => entry !== token));
          }
          return null;
        }

        upsertVerifiedWallet({ ...token, txId: signature, verifiedAt: now });
        writeJson(tokensFile, tokens.filter(entry => entry !== token));
        return token;
      });

      if (matched) {
        console.log(`✅ Payment verified for Discord ID: ${matched.discordId} (Tx: ${signature})`);
        broadcastPaymentConfirmed({
          discordId: matched.discordId,
          amount: matched.amount,
          walletAddress: matched.walletAddress,
          verifiedAt: new Date(now).toISOString(),
          txId: signature,
        });
        processedSignatures.set(cacheKey, now);
        return;
      }
    }
    processedSignatures.set(cacheKey, now);
  }
}

const checkForTransactions = async () => {
  if (checking) return;
  checking = true;
  lastPoll = Date.now();
  lastPollSucceeded = true;
  try {
    const now = Date.now();
    for (const [signature, checkedAt] of processedSignatures) {
      if (now - checkedAt > 20 * 60 * 1000) processedSignatures.delete(signature);
    }
    const pending = readJson(tokensFile).filter(token => !token.verified && token.expiresAt > now);
    for (const token of pending) {
      try {
        await checkWalletTransactions(token, now);
      } catch (error) {
        lastPollSucceeded = false;
        console.error(`❌ Error checking transactions for ${token.walletAddress}:`, error);
      }
    }
  } catch (error) {
    lastPollSucceeded = false;
    console.error("❌ Error checking transactions:", error);
  } finally {
    checking = false;
  }
};

// === Poll the network at intervals for new transactions
setInterval(() => {
  if (Date.now() - lastPoll >= setting('SOLANA_POLL_INTERVAL')) void checkForTransactions();
}, 1000);
checkForTransactions();
void reportHealth();
setInterval(reportHealth, 30000);

// === Basic Express API Endpoint
app.get('/status', (req, res) => {
  res.json({ message: "Listener is running and monitoring transactions." });
});

// === Start Express & WebSocket Server
server.listen(LISTENER_PORT, '127.0.0.1', () => {
  console.log(`📡 Listener API running on http://localhost:${LISTENER_PORT}`);
});

console.log("🔍 Listener started: Watching pending verification wallets for SOL transfers...");
console.log('⏳ Verification polling follows runtime settings.');
