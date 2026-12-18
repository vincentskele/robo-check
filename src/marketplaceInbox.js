const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { writeJsonAtomic, withFileLock } = require('./atomicJson');
const { solariansMintList } = require('./data/solarians-mintlist.json');
const { MARKETPLACE_PROGRAMS } = require('./marketplaceEvents');

const mints = new Set(solariansMintList);
const programs = new Set(MARKETPLACE_PROGRAMS);
const retentionMs = 7 * 24 * 60 * 60 * 1000;

function marketplaceWebhookAuth(secret) {
  return crypto.createHmac('sha256', secret).update('robo-check-marketplace-webhook-v1').digest('hex');
}

function validWebhookAuth(received, expected) {
  if (typeof received !== 'string' || !/^[a-f0-9]{64}$/.test(received)) return false;
  return crypto.timingSafeEqual(Buffer.from(received), Buffer.from(expected));
}

function marketplaceSignatures(payload) {
  const signatures = new Set();
  for (const entry of payload) {
    const message = entry?.transaction?.message;
    const signature = entry?.transaction?.signatures?.[0];
    if (!message || !entry.meta || entry.meta.err !== null || !/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(signature || '')) continue;
    const keys = [...(message.accountKeys || []), ...(entry.meta.loadedAddresses?.writable || []), ...(entry.meta.loadedAddresses?.readonly || [])]
      .map(key => typeof key === 'string' ? key : key?.pubkey);
    const instructions = [...(message.instructions || []), ...(entry.meta.innerInstructions || []).flatMap(group => group.instructions || [])];
    if (!instructions.some(instruction => programs.has(instruction.programId || keys[instruction.programIdIndex]))) continue;
    if (!keys.some(key => mints.has(key)) && ![...(entry.meta.preTokenBalances || []), ...(entry.meta.postTokenBalances || [])].some(balance => mints.has(balance.mint))) continue;
    signatures.add(signature);
  }
  return [...signatures];
}

class MarketplaceInbox {
  constructor(file) { this.file = file; }

  read() {
    if (!fs.existsSync(this.file)) return [];
    const entries = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    if (!Array.isArray(entries)) throw new Error('Invalid marketplace inbox.');
    return entries;
  }

  enqueue(signatures) {
    if (!signatures.length) return 0;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    return withFileLock(this.file, () => {
      const now = Date.now();
      const entries = this.read().filter(entry => !entry.processedAt || entry.processedAt >= now - retentionMs);
      const known = new Set(entries.map(entry => entry.signature));
      let added = 0;
      for (const signature of signatures) {
        if (known.has(signature)) continue;
        entries.push({ signature, receivedAt: now, processedAt: null, retryAt: 0 });
        known.add(signature);
        added++;
      }
      if (added) writeJsonAtomic(this.file, entries);
      return added;
    });
  }

  pending(limit = 50) {
    const now = Date.now();
    return this.read().filter(entry => !entry.processedAt && entry.retryAt <= now).slice(0, limit);
  }

  update(completed, retry) {
    if (!completed.size && !retry.size) return;
    withFileLock(this.file, () => {
      const entries = this.read();
      const now = Date.now();
      for (const entry of entries) {
        if (completed.has(entry.signature)) entry.processedAt = now;
        else if (retry.has(entry.signature)) {
          entry.attempts = (entry.attempts || 0) + 1;
          entry.retryAt = now + Math.min(3600000, 30000 * 2 ** Math.min(entry.attempts - 1, 7));
        }
      }
      writeJsonAtomic(this.file, entries.filter(entry => !entry.processedAt || entry.processedAt >= now - retentionMs));
    });
  }
}

module.exports = { MarketplaceInbox, marketplaceSignatures, marketplaceWebhookAuth, validWebhookAuth };
