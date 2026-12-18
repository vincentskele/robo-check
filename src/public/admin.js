'use strict';

const $ = id => document.getElementById(id);
const number = value => Number(value || 0).toLocaleString();
const date = value => value ? new Date(value).toLocaleString() : '—';
const pageSize = 30;
let users = [];
let page = 0;
let loading = false;
let signedIn = false;
let sessionVersion = 0;
let featureVersion = 0;
let savingFeature = false;
let currentFeatures = [];

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function addressLink(address, kind = 'address') {
  const link = element('a', address, 'mono');
  link.href = `https://explorer.solana.com/${kind}/${encodeURIComponent(address)}`;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  return link;
}

function showLogin(message) {
  sessionVersion++;
  signedIn = false;
  $('login').hidden = false;
  $('loginStatus').textContent = message;
  $('dashboard').hidden = true;
  $('logout').hidden = true;
  users = [];
  $('userRows').replaceChildren();
  $('pendingRows').replaceChildren();
  $('royaltyResult').replaceChildren();
  $('featureList').replaceChildren();
  currentFeatures = [];
  $('featureFeedback').textContent = '';
}

async function request(url, options = {}) {
  const response = await fetch(url, { credentials: 'same-origin', ...options });
  if (response.status === 401 || response.status === 403) {
    showLogin(response.status === 401 ? 'Sign in to view the dashboard.' : 'Your Discord account does not have administrator access.');
    throw new Error('Administrator access required.');
  }
  if (response.status === 204) return null;
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'Request failed.');
  return result;
}

function metric(label, value) {
  const box = element('div');
  box.append(element('dt', label), element('dd', value));
  return box;
}

function renderMonitor(status) {
  const badge = $('monitorBadge');
  const stale = !status || Date.now() - status.updatedAt > 120000;
  const healthy = !stale && status.subscriptions?.healthy;
  const liveDisabled = status?.subscriptions?.enabled === false;
  badge.textContent = stale ? 'Status unavailable' : liveDisabled ? 'Scheduled scans' : healthy ? 'Live' : 'Polling fallback';
  badge.className = `badge ${stale ? 'error' : healthy ? 'ok' : 'warn'}`;
  $('monitorMessage').textContent = stale ? 'Waiting for a recent report from the holder scanner.' :
    status.lastScanFailed ? 'The last full scan failed. The previous ownership snapshot is retained.' :
    status.subscriptions?.capacityExceeded ? 'Subscription capacity reached. Scheduled scans cover remaining wallets.' :
    liveDisabled ? 'Live subscriptions are disabled. Scheduled scans and new wallet checks continue.' :
    healthy ? 'Relevant token changes trigger targeted wallet checks.' : 'Scheduled scans cover unavailable subscriptions.';
  const subscriptions = status?.subscriptions;
  $('monitorMetrics').replaceChildren(
    metric('Last full scan', date(status?.lastFullScan)),
    metric('Last targeted check', date(status?.lastPriorityCheck)),
    metric('Full scan method', status?.lastScanMethod === 'collection' ? 'Collection batches' : status?.lastScanMethod === 'wallets' ? 'Individual wallets' : '—'),
    metric('Full scan interval', status ? `${number((healthy ? status.scanIntervalMs : status.fallbackIntervalMs) / 60000)} min` : '—'),
    metric('Live subscriptions', status ? number(subscriptions?.activeSubscriptions) : '—'),
    metric('WebSocket connections', status ? number(subscriptions?.connectedSockets) : '—'),
    metric('Queued wallet checks', status ? number(status.pendingWalletChecks) : '—'),
    metric('Retrying accounts', status ? number(status.retryingAccounts) : '—'),
    metric('Scanner activity', status?.phase === 'full_scan' ? 'Full scan running' : status?.phase === 'priority' ? 'Targeted checks' : status ? 'Waiting for changes' : '—'),
    metric('Last report', date(status?.updatedAt)),
  );
}

function renderFeatures(features = []) {
  if (JSON.stringify(currentFeatures) === JSON.stringify(features)) return;
  currentFeatures = features;
  const rows = features.map(feature => {
    const row = element('div', undefined, 'feature-row');
    const info = element('div');
    info.append(element('h3', feature.label), element('p', feature.description, 'muted'));
    const toggle = element('button', feature.enabled ? 'On' : 'Off', 'feature-switch');
    toggle.type = 'button';
    toggle.setAttribute('role', 'switch');
    toggle.setAttribute('aria-label', feature.label);
    toggle.setAttribute('aria-checked', String(feature.enabled));
    toggle.dataset.feature = feature.key;
    toggle.disabled = savingFeature;
    toggle.addEventListener('click', () => updateFeature(feature));
    row.append(info, toggle);
    return row;
  });
  $('featureList').replaceChildren(...rows);
  const auditEnabled = features.find(feature => feature.key === 'royaltyAudit')?.enabled !== false;
  $('royaltyForm').hidden = !auditEnabled;
  $('royaltyDisabled').hidden = auditEnabled;
}

function renderMarketplace(status) {
  const labels = { disabled: ['Disabled', ''], active: ['Active', 'ok'], starting: ['Starting', 'warn'], pausing: ['Pausing', 'warn'], waiting: ['Waiting', 'warn'], error: ['Retrying', 'error'] };
  const [label, style] = labels[status?.state] || ['Awaiting status', 'warn'];
  $('marketplaceBadge').textContent = label;
  $('marketplaceBadge').className = `badge ${style}`;
  $('marketplaceMessage').textContent = status?.message || 'Waiting for the marketplace service to report its state.';
}

async function updateFeature(feature) {
  if (savingFeature) return;
  savingFeature = true;
  featureVersion++;
  const version = sessionVersion;
  for (const button of $('featureList').querySelectorAll('button')) button.disabled = true;
  $('featureFeedback').textContent = 'Saving…';
  try {
    const result = await request(`/api/admin/features/${encodeURIComponent(feature.key)}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: !feature.enabled }),
    });
    if (version !== sessionVersion) return;
    renderFeatures(result.features);
    $('featureFeedback').textContent = `${feature.label} ${feature.enabled ? 'disabled' : 'enabled'}.`;
  } catch (error) {
    if (version === sessionVersion) $('featureFeedback').textContent = error.message;
  } finally {
    savingFeature = false;
    if (version === sessionVersion) {
      for (const button of $('featureList').querySelectorAll('button')) button.disabled = false;
      [...$('featureList').querySelectorAll('button')].find(button => button.dataset.feature === feature.key)?.focus();
      void refresh();
    }
  }
}

function emptyRow(columns, message) {
  const row = element('tr');
  const cell = element('td', message, 'muted');
  cell.colSpan = columns;
  row.append(cell);
  return row;
}

function latestVerification(user) {
  return Math.max(0, ...user.wallets.map(wallet => Number(wallet.verifiedAt) || 0));
}

function renderUsers() {
  const query = $('search').value.trim().toLowerCase();
  const filtered = users.filter(user => [user.discordId, user.twitterHandle, ...user.wallets.map(wallet => wallet.walletAddress)]
    .some(value => String(value || '').toLowerCase().includes(query)));
  page = Math.min(page, Math.max(0, Math.ceil(filtered.length / pageSize) - 1));
  const start = page * pageSize;
  const rows = filtered.slice(start, start + pageSize).map(user => {
    const row = element('tr');
    const identity = element('td', user.discordId, 'mono');
    if (user.twitterHandle) identity.append(element('small', `@${user.twitterHandle}`));
    const wallets = element('td');
    for (const wallet of user.wallets) wallets.append(addressLink(wallet.walletAddress));
    row.append(identity, wallets, element('td', number(user.tokenCount)), element('td', date(latestVerification(user))));
    return row;
  });
  $('userRows').replaceChildren(...(rows.length ? rows : [emptyRow(4, 'No matching accounts.')]));
  $('pageInfo').textContent = `${filtered.length ? start + 1 : 0}–${Math.min(start + pageSize, filtered.length)} of ${number(filtered.length)} accounts`;
  $('prev').disabled = page === 0;
  $('next').disabled = start + pageSize >= filtered.length;
}

function renderOverview(data, refreshFeatures = true) {
  signedIn = true;
  $('login').hidden = true;
  $('dashboard').hidden = false;
  $('logout').hidden = false;
  for (const key of ['accounts', 'wallets', 'holders', 'solarians', 'pending']) $(key).textContent = number(data.counts[key]);
  $('collection').textContent = `of ${number(data.counts.collection)} in collection`;
  $('updated').textContent = `Updated ${date(Date.now())}`;
  users = data.users.sort((a, b) => latestVerification(b) - latestVerification(a));
  renderUsers();
  renderMonitor(data.monitoring);
  if (refreshFeatures) renderFeatures(data.features);
  renderMarketplace(data.marketplace);
  const pending = data.pending.sort((a, b) => a.expiresAt - b.expiresAt);
  $('pendingCount').textContent = `${number(pending.length)} active`;
  const pendingRows = pending.map(item => {
    const row = element('tr');
    const wallet = element('td');
    wallet.append(addressLink(item.walletAddress));
    row.append(element('td', item.discordId, 'mono'), wallet, element('td', date(item.expiresAt)));
    return row;
  });
  $('pendingRows').replaceChildren(...(pendingRows.length ? pendingRows : [emptyRow(3, 'No pending verifications.')]));
}

async function refresh() {
  if (loading) return;
  loading = true;
  const version = sessionVersion;
  const settingsVersion = featureVersion;
  $('refresh').disabled = true;
  try {
    const overview = await request('/api/admin/overview');
    if (version === sessionVersion) renderOverview(overview, !savingFeature && settingsVersion === featureVersion);
  } catch (error) {
    if (signedIn) $('updated').textContent = error.message;
    else if ($('loginStatus').textContent === 'Checking administrator access…') showLogin(error.message);
  } finally {
    loading = false;
    $('refresh').disabled = false;
  }
}

function sol(lamports) {
  if (lamports === null || lamports === undefined) return '—';
  const amount = BigInt(lamports);
  const absolute = amount < 0n ? -amount : amount;
  const fraction = (absolute % 1000000000n).toString().padStart(9, '0').replace(/0+$/, '');
  return `${amount < 0n ? '-' : ''}${absolute / 1000000000n}${fraction ? `.${fraction}` : ''} SOL`;
}

function renderRoyalty(result) {
  const labels = {
    meets_target: ['Matches target', 'ok'], below_target: ['Below target', 'warn'], no_payout_observed: ['No direct payout observed', 'warn'],
    net_credit_meets_target: ['Net credit matches target', 'warn'],
    observed: ['Payment evidence', ''], unverifiable: ['Manual review', 'warn'], no_royalty_configured: ['Zero royalty configured', ''],
  };
  const [label, style] = labels[result.status] || ['Manual review', 'warn'];
  const section = $('royaltyResult');
  section.replaceChildren(element('span', label, `badge ${style}`), element('p', result.message));
  if (!result.mint) return;
  const details = element('dl', undefined, 'metrics');
  details.append(metric('Current royalty rate', `${result.basisPoints / 100}%`), metric(result.priceSource === 'tensor' ? 'Tensor sale price' : 'Supplied sale price', sol(result.salePriceLamports)),
    metric('Observed direct payout', sol(result.observedLamports)), metric('Net creator SOL credit', sol(result.netCreditLamports)),
    metric('Expected payout', sol(result.expectedLamports)));
  if (result.priceSource === 'tensor') details.append(metric('Tensor creator fee', sol(result.marketplaceFeeLamports)));
  section.append(details);
  if (result.priceSource === 'tensor' && result.suppliedPriceLamports && result.suppliedPriceLamports !== result.salePriceLamports) {
    section.append(element('p', 'The decoded Tensor sale price differs from the supplied price. The audit uses the decoded sale amount.', 'fineprint'));
  }
  const mint = element('p', 'Solarian mint');
  mint.append(addressLink(result.mint));
  section.append(mint);
  if (result.signature) section.append(addressLink(result.signature, 'tx'));
  for (const creator of result.creators || []) {
    const row = element('div');
    row.append(addressLink(creator.address), element('small', `Share ${creator.share}% · Received ${sol(creator.observedLamports)} · Net change ${sol(creator.netLamports)} · Target ${sol(creator.expectedLamports)}`, 'muted'));
    section.append(row);
  }
  section.append(element('p', 'Based on current metadata and the supplied price. Payment evidence can require marketplace context.', 'fineprint'));
}

$('refresh').addEventListener('click', refresh);
$('search').addEventListener('input', () => { page = 0; renderUsers(); });
$('prev').addEventListener('click', () => { page--; renderUsers(); });
$('next').addEventListener('click', () => { page++; renderUsers(); });
$('logout').addEventListener('click', async () => {
  try { await request('/api/admin/logout', { method: 'POST' }); showLogin('Signed out.'); }
  catch (error) { $('updated').textContent = error.message; }
});
$('royaltyForm').addEventListener('submit', async event => {
  event.preventDefault();
  const version = sessionVersion;
  $('checkRoyalty').disabled = true;
  $('royaltyResult').textContent = 'Checking finalized transaction…';
  try {
    const result = await request('/api/admin/royalty-check', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ signature: $('signature').value.trim(), salePrice: $('salePrice').value.trim() }),
    });
    if (version === sessionVersion) renderRoyalty(result);
  } catch (error) { if (version === sessionVersion) $('royaltyResult').textContent = error.message; }
  finally { $('checkRoyalty').disabled = false; }
});
refresh();
setInterval(() => { if (signedIn && !document.hidden) refresh(); }, 15000);
