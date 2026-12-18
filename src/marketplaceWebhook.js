const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { solariansMintList } = require('./data/solarians-mintlist.json');
const { writeJsonAtomic } = require('./atomicJson');
const { marketplaceWebhookAuth } = require('./marketplaceInbox');

function heliusApiKey(rpcUrl) {
  const rpc = new URL(rpcUrl);
  const apiKey = rpc.searchParams.get('api-key');
  if (!['mainnet.helius-rpc.com', 'rpc.helius.xyz'].includes(rpc.hostname) || !apiKey) {
    throw new Error('Marketplace notifications require a mainnet Helius API key.');
  }
  return apiKey;
}

function marketplaceWebhookUrl(baseUrl) {
  if (!baseUrl) return null;
  const url = new URL(baseUrl.includes('://') ? baseUrl : `https://${baseUrl}`);
  if (url.protocol !== 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) return null;
  return new URL('/api/marketplace/webhook', url).toString();
}

function marketplaceWebhookConfig(webhookURL, secret) {
  return {
    webhookURL, transactionTypes: ['ANY'], accountAddresses: [...new Set(solariansMintList)],
    webhookType: 'raw', authHeader: marketplaceWebhookAuth(secret),
  };
}

function sameConfiguration(existing, config, saved) {
  const addresses = new Set(existing.accountAddresses || []);
  const addressMatch = addresses.size === config.accountAddresses.length && config.accountAddresses.every(address => addresses.has(address));
  const authFingerprint = crypto.createHash('sha256').update(config.authHeader).digest('hex');
  const authMatch = existing.authHeader
    ? existing.authHeader === config.authHeader
    : saved?.webhookID === existing.webhookID && saved.authFingerprint === authFingerprint;
  return existing.webhookType === 'raw' && existing.transactionTypes?.length === 1 && existing.transactionTypes[0] === 'ANY' && addressMatch && authMatch;
}

function webhookEndpoint(rpcUrl) {
  const endpoint = new URL('https://api-mainnet.helius-rpc.com/v0/webhooks');
  endpoint.searchParams.set('api-key', heliusApiKey(rpcUrl));
  return endpoint;
}

async function findMarketplaceWebhook(endpoint, webhookURL, saved, request) {
  const response = await request(endpoint, { signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error(`Helius webhook lookup returned HTTP ${response.status}.`);
  const webhooks = await response.json();
  if (!Array.isArray(webhooks)) throw new Error('Helius webhook lookup returned invalid data.');
  const matching = webhooks.filter(webhook => webhook.webhookURL === webhookURL);
  if (matching.length > 1) throw new Error('Multiple webhooks use the Robo-Check endpoint; remove duplicate registrations before enabling the feed.');
  let existing = matching[0];
  // Recover a disabled registration by its saved ID if it is absent from the list.
  if (!existing && saved?.webhookID && saved.webhookURL === webhookURL) {
    const savedEndpoint = new URL(endpoint);
    savedEndpoint.pathname += `/${encodeURIComponent(saved.webhookID)}`;
    const response = await request(savedEndpoint, { signal: AbortSignal.timeout(15000) });
    if (response.ok) {
      const candidate = await response.json();
      if (candidate.webhookURL === webhookURL) existing = candidate;
    } else if (response.status !== 404) throw new Error(`Helius saved webhook lookup returned HTTP ${response.status}.`);
  }
  return existing;
}

async function toggleMarketplaceWebhook(rpcUrl, webhookID, active, request) {
  const endpoint = webhookEndpoint(rpcUrl);
  endpoint.pathname += `/${encodeURIComponent(webhookID)}`;
  const result = await request(endpoint, { method: 'PATCH', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ active }), signal: AbortSignal.timeout(15000) });
  if (!result.ok) throw new Error(`Helius webhook toggle returned HTTP ${result.status}.`);
}

// Registration is idempotent and limited to Robo-Check's dedicated endpoint.
// The webhook is created only when the deployed HTTPS receiver is reachable.
async function ensureMarketplaceWebhook({ rpcUrl, baseUrl, secret, dataDir, request = fetch }) {
  const webhookURL = marketplaceWebhookUrl(baseUrl);
  if (!webhookURL) return { status: 'needs_public_url' };
  const config = marketplaceWebhookConfig(webhookURL, secret);
  const probe = await request(webhookURL, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: config.authHeader },
    body: '[]', signal: AbortSignal.timeout(10000) });
  if (!probe.ok) throw new Error(`Marketplace receiver returned HTTP ${probe.status}.`);
  if (probe.headers.get('X-Robo-Check-Marketplace') !== 'ready') throw new Error('Marketplace receiver readiness response was not recognized.');
  const endpoint = webhookEndpoint(rpcUrl);
  const file = path.join(dataDir, 'marketplace-webhook.json');
  const saved = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
  const existing = await findMarketplaceWebhook(endpoint, webhookURL, saved, request);
  let webhookID = existing?.webhookID;
  if (!existing || !sameConfiguration(existing, config, saved)) {
    if (existing) {
      if (!webhookID) throw new Error('Helius webhook ID is missing.');
      endpoint.pathname += `/${encodeURIComponent(webhookID)}`;
    }
    const result = await request(endpoint, { method: existing ? 'PUT' : 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(config), signal: AbortSignal.timeout(25000) });
    if (!result.ok) throw new Error(`Helius webhook registration returned HTTP ${result.status}.`);
    const registered = await result.json();
    webhookID = registered.webhookID || webhookID;
    if (!webhookID) throw new Error('Helius did not return a registered webhook ID.');
  }
  if (existing?.active === false) {
    await toggleMarketplaceWebhook(rpcUrl, webhookID, true, request);
  }
  writeJsonAtomic(file, { webhookID, webhookURL, authFingerprint: crypto.createHash('sha256').update(config.authHeader).digest('hex'), active: true });
  return { status: 'configured', webhookID, addressCount: config.accountAddresses.length };
}

async function pauseMarketplaceWebhook({ rpcUrl, baseUrl, dataDir, request = fetch }) {
  const webhookURL = marketplaceWebhookUrl(baseUrl);
  if (!webhookURL) return;
  const file = path.join(dataDir, 'marketplace-webhook.json');
  const saved = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
  const existing = await findMarketplaceWebhook(webhookEndpoint(rpcUrl), webhookURL, saved, request);
  if (!existing) return;
  if (!existing.webhookID) throw new Error('Helius webhook ID is missing.');
  if (existing.active !== false) await toggleMarketplaceWebhook(rpcUrl, existing.webhookID, false, request);
  writeJsonAtomic(file, { webhookID: existing.webhookID, webhookURL,
    authFingerprint: saved?.webhookID === existing.webhookID ? saved.authFingerprint : null, active: false });
}

module.exports = { heliusApiKey, marketplaceWebhookUrl, marketplaceWebhookConfig, ensureMarketplaceWebhook, pauseMarketplaceWebhook };
