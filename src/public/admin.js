'use strict';

const oxen = document.body.classList.contains('oxen');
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
let currentSettings = null;
let settingsChoices = null;
let savingSettings = false;
let loadingSettings = false;
let loadingOperations = false;
let savingAccess = false;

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
  $('feeDialog')?.close();
  $('feeRows')?.replaceChildren();
  $('adminRows').replaceChildren();
  $('adminForm').reset();
  $('adminFeedback').textContent = '';
  $('adminAccess').hidden = true;
  $('pendingRows').replaceChildren();
  $('royaltyResult')?.replaceChildren();
  $('featureList').replaceChildren();
  $('roleRows')?.replaceChildren();
  $('roleAccessForm')?.reset();
  if (!oxen) $('roleFeedback').textContent = '';
  currentFeatures = [];
  currentSettings = null;
  settingsChoices = null;
  for (const id of ['settingsFields', 'serviceHealth', 'configurationHealth', 'operationRows', 'marketplaceRows', 'auditRows']) $(id)?.replaceChildren();
  $('saveSettings').disabled = true;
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
    oxen ? 'Metaplex Core ownership is checked in batches and when a wallet is linked or rechecked.' :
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
  if (oxen) return;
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
    for (const wallet of user.wallets) {
      const item = element('div', undefined, 'wallet-item');
      item.append(addressLink(wallet.walletAddress), actionButton('Recheck', { type: 'walletCheck', discordId: user.discordId, walletAddress: wallet.walletAddress }),
        actionButton('Unlink', { type: 'unlinkWallet', discordId: user.discordId, walletAddress: wallet.walletAddress, linkedAt: wallet.linkedAt }, 'Unlink this wallet from the Discord account?'));
      wallets.append(item);
    }
    const tokens = element('td', number(user.tokenCount));
    const fees = element('button', 'View fees', 'secondary');
    fees.onclick = () => showFees(user.discordId);
    if (!oxen) tokens.append(fees);
    row.append(identity, wallets, tokens, element('td', date(latestVerification(user))));

    return row;
  });
  $('userRows').replaceChildren(...(rows.length ? rows : [emptyRow(4, 'No matching accounts.')]));
  $('pageInfo').textContent = `${filtered.length ? start + 1 : 0}–${Math.min(start + pageSize, filtered.length)} of ${number(filtered.length)} accounts`;
  $('prev').disabled = page === 0;
  $('next').disabled = start + pageSize >= filtered.length;
}

function renderAdminAccess(access) {
  $('adminAccess').hidden = !access?.managers;
  if (!access?.managers) return;
  const entries = [...access.managers, ...access.ids];
  $('adminRows').replaceChildren(...entries.map(id => {
    const row = element('tr');
    const actions = element('td');
    const protectedId = access.managers.includes(id);
    if (!protectedId) {
      const remove = element('button', 'Remove', 'secondary compact');
      remove.addEventListener('click', () => {
        if (confirm(`Remove dashboard access for ${id}?`)) void changeAccess(id, false);
      });
      actions.append(remove);
    }
    const label = id === access.managers[0] ? 'Server owner' : protectedId ? 'Operator' : 'Administrator';
    row.append(element('td', id, 'mono'), element('td', label), actions);
    return row;
  }));
}

async function changeAccess(discordId, enabled) {
  if (savingAccess) return;
  savingAccess = true;
  const version = sessionVersion;
  try {
    const access = await request('/api/admin/administrators', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ discordId, enabled }),
    });
    if (version !== sessionVersion) return;
    renderAdminAccess(access);
    $('adminForm').reset();
    $('adminFeedback').textContent = enabled ? 'Administrator added.' : 'Administrator removed.';
    void loadOperations();
  } catch (error) {
    if (version === sessionVersion) $('adminFeedback').textContent = error.message;
  } finally {
    savingAccess = false;
  }
}

$('adminForm').addEventListener('submit', event => {
  event.preventDefault();
  void changeAccess($('adminId').value.trim(), true);
});

const feeLabels = {
  paid: 'Paid', unpaid: 'Unpaid', review: 'Needs review', checking: 'Checking', pending: 'Awaiting payment',
};

function feeEditor(discord, token) {
  const fee = token.fees;
  const row = element('article', undefined, 'fee-row');
  const heading = element('div', undefined, 'section-title');
  heading.append(element('strong', token.name || 'Solarian'), element('span', feeLabels[fee.status], 'badge ' + (fee.status === 'paid' ? 'ok' : 'warn')));
  row.append(heading, addressLink(token.mint));
  const origin = fee.manual ? `Manual · ${fee.manual.reason} · ${date(fee.manual.changed)}` : 'Automatic';
  row.append(element('p', origin, 'muted'));
  if (fee.amount) row.append(element('p', `${fee.status === 'paid' ? 'Recorded amount' : 'Balance'} · ${sol(fee.amount)}`));
  if (fee.sale) row.append(element('small', 'Acquisition'), addressLink(fee.sale, 'tx'));
  if (fee.status === 'review' || (fee.status === 'paid' && fee.lastSale?.signature && fee.lastSale.signature !== fee.sale)) {
    const sale = fee.lastSale;
    const labels = {
      meets_target: 'Royalties paid', below_target: 'Partial royalties',
      no_payout_observed: 'No payout observed', no_royalty_configured: 'Current rate is zero',
      net_credit_meets_target: 'Creator credits need verification', unverifiable: 'Payment unclear',
    };
    if (sale) {
      row.append(element('p', `Last sale · ${labels[sale.status] || 'Payment unclear'}`), addressLink(sale.signature, 'tx'));
      if (sale.paid != null && sale.expected != null) {
        row.append(element('p', `Recorded royalty · ${sol(sale.paid)} · Current target · ${sol(sale.expected)}`));
      }
    } else {
      row.append(element('p', sale === null ? 'Last sale could not be verified' : 'Last sale check pending', 'muted'));
    }
  }
  if (fee.payment) row.append(element('small', 'Payment'), addressLink(fee.payment, 'tx'));

  const editor = element('details');
  const form = element('form');
  const select = element('select');
  for (const [value, label] of Object.entries({ paid: 'Mark paid', unpaid: 'Set unpaid balance', review: 'Needs review', automatic: 'Use automatic status' })) {
    const option = element('option', label);
    option.value = value;
    select.append(option);
  }
  const amountLabel = element('label');
  const amountCaption = element('span');
  const amount = element('input');
  amount.inputMode = 'decimal';
  amountLabel.append(amountCaption, amount);
  select.onchange = () => {
    amountLabel.hidden = !['paid', 'unpaid'].includes(select.value);
    amount.required = select.value === 'unpaid';
    amountCaption.textContent = amount.required ? 'Amount due in SOL' : 'Amount paid in SOL (optional)';
    amount.value = fee.amount && (amount.required || fee.status === 'paid') ? sol(fee.amount).replace(' SOL', '') : '';
  };
  select.onchange();
  const reason = element('input');
  reason.required = true;
  reason.maxLength = 300;
  const reasonLabel = element('label', 'Reason for change');
  reasonLabel.append(reason);
  const submit = element('button', 'Save fee status');
  const feedback = element('p');
  feedback.setAttribute('role', 'status');
  const statusLabel = element('label', 'Fee status');
  statusLabel.append(select);
  form.append(statusLabel, amountLabel, reasonLabel, submit, feedback);
  editor.append(element('summary', 'Edit fees'), form);
  row.append(editor);
  form.onsubmit = async event => {
    event.preventDefault();
    submit.disabled = true;
    try {
      const result = await request(`/api/admin/fees/${discord}/${encodeURIComponent(token.mint)}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: select.value, amount: amount.value, reason: reason.value, version: fee.version }),
      });
      row.replaceWith(feeEditor(discord, { ...token, fees: result }));
      $('feeFeedback').textContent = 'Fee status saved. Discord roles update automatically.';
      void loadOperations();
    } catch (error) {
      feedback.textContent = error.message;
      submit.disabled = false;
    }
  };
  return row;
}

async function showFees(discord) {
  const dialog = $('feeDialog');
  $('feeHeading').textContent = `Solarian fees · ${discord}`;
  $('feeFeedback').textContent = 'Loading fees…';
  $('feeRows')?.replaceChildren();
  dialog.showModal();
  try {
    const data = await request('/api/admin/fees/' + discord);
    if (!dialog.open || !$('feeHeading').textContent.endsWith(discord)) return;
    $('feeFeedback').textContent = '';
    for (const wallet of data.wallets) {
      const section = element('section');
      section.append(addressLink(wallet.walletAddress));
      if (!wallet.solarians?.length) section.append(element('p', wallet.solarians ? 'No Solarians' : 'Waiting for wallet scan'));
      for (const token of wallet.solarians || []) section.append(feeEditor(discord, token));
      $('feeRows').append(section);
    }
  } catch (error) {
    $('feeFeedback').textContent = error.message;
  }
}

$('closeFees')?.addEventListener('click', () => $('feeDialog').close());

function renderRoleAccess(access) {
  const rows = Object.entries(access).filter(([, grant]) => grant.expiresAt > Date.now()).map(([mint, grant]) => {
    const row = element('tr');
    const remove = element('button', 'Remove', 'secondary');
    remove.onclick = () => saveRoleAccess({ mint, type: 'remove' });
    row.append(element('td', mint), element('td', grant.wallet), element('td', grant.type),
      element('td', date(grant.expiresAt)), element('td'));
    row.lastChild.append(remove);
    return row;
  });
  $('roleRows').replaceChildren(...rows);
}

async function saveRoleAccess(body) {
  const version = sessionVersion;
  $('roleFeedback').textContent = 'Saving…';
  try {
    const result = await request('/api/admin/role-access', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    if (version !== sessionVersion) return;
    renderRoleAccess(result.roleAccess);
    $('roleFeedback').textContent = body.type === 'remove' ? 'Access removed.' : 'Access saved.';
  } catch (error) {
    if (version === sessionVersion) $('roleFeedback').textContent = error.message;
  }
}

if (!oxen) $('roleAccessForm').onsubmit = event => {
  event.preventDefault();
  saveRoleAccess({
    mint: $('roleMint').value.trim(), wallet: $('roleWallet').value.trim(),
    type: $('roleType').value, expiresAt: new Date($('roleExpiry').value).getTime(),
  });
};

function renderOverview(data, refreshFeatures = true) {
  signedIn = true;
  $('login').hidden = true;
  $('dashboard').hidden = false;
  $('logout').hidden = false;
  if (!savingAccess) renderAdminAccess(data.adminAccess);
  for (const key of ['accounts', 'wallets', 'holders', 'solarians', 'pending']) $(key).textContent = number(data.counts[key]);
  $('collection').textContent = `of ${number(data.counts.collection)} in collection`;
  $('updated').textContent = `Updated ${date(Date.now())}`;
  users = data.users.sort((a, b) => latestVerification(b) - latestVerification(a));
  renderUsers();
  renderMonitor(data.monitoring);
  if (refreshFeatures) renderFeatures(data.features);
  if (!oxen) {
    renderMarketplace(data.marketplace);
    renderRoleAccess(data.roleAccess);
  }
  const pending = data.pending.sort((a, b) => a.expiresAt - b.expiresAt);
  $('pendingCount').textContent = `${number(pending.length)} active`;
  const pendingRows = pending.map(item => {
    const row = element('tr');
    const wallet = element('td');
    wallet.append(addressLink(item.walletAddress));
    const actions = element('td');
    actions.append(actionButton('Cancel', { type: 'cancelVerification', discordId: item.discordId, walletAddress: item.walletAddress, createdAt: item.createdAt, expiresAt: item.expiresAt }, 'Cancel this pending wallet verification?'));
    row.append(element('td', item.discordId, 'mono'), wallet, element('td', date(item.expiresAt)), actions);
    return row;
  });
  $('pendingRows').replaceChildren(...(pendingRows.length ? pendingRows : [emptyRow(4, 'No pending verifications.')]));
}

async function refresh() {
  if (loading) return;
  loading = true;
  const version = sessionVersion;
  const settingsVersion = featureVersion;
  $('refresh').disabled = true;
  try {
    const overview = await request('/api/admin/overview');
    if (version === sessionVersion) {
      renderOverview(overview, !savingFeature && settingsVersion === featureVersion);
      if (!currentSettings) void loadSettings();
      void loadOperations();
    }
  } catch (error) {
    if (signedIn) $('updated').textContent = error.message;
    else if ($('loginStatus').textContent === 'Checking administrator access…') showLogin(error.message);
  } finally {
    loading = false;
    $('refresh').disabled = false;
  }
}

function renderSettings() {
  const fields = currentSettings.map(config => {
    const box = element('div', undefined, 'setting-field');
    const label = element('label', config.label);
    label.htmlFor = config.key;
    let input;
    if (config.type === 'number') {
      input = element('input');
      input.type = 'number';
      input.min = Math.ceil(config.min / config.scale);
      input.max = Math.floor(config.max / config.scale);
      input.step = 'any';
      input.required = true;
      input.value = config.value / config.scale;
    } else {
      input = element('select');
      const choices = config.type === 'role' ? settingsChoices?.roles : settingsChoices?.channels;
      if (config.optional) input.append(new Option(config.type === 'channel' ? 'Auto-discover channel' : 'None', ''));
      if (config.value && !choices?.some(choice => choice.id === config.value && choice.selectable)) {
        const current = choices?.find(choice => choice.id === config.value);
        input.append(new Option(current?.name || config.value, config.value));
      }
      for (const choice of choices || []) {
        if (choice.selectable) input.append(new Option(choice.name, choice.id));
      }
      input.value = config.value;
      input.disabled = !choices;
    }
    input.id = config.key;
    box.append(label, input, element('small', config.overridden ? 'Saved override' : 'Environment default', 'muted'));
    return box;
  });
  $('settingsFields').replaceChildren(...fields);
  $('saveSettings').disabled = false;
}

async function loadSettings() {
  if (savingSettings || loadingSettings) return;
  loadingSettings = true;
  const version = sessionVersion;
  $('reloadSettings').disabled = true;
  try {
    const result = await request('/api/admin/settings');
    if (version !== sessionVersion) return;
    currentSettings = result.settings;
    settingsChoices = result.choices;
    renderSettings();
    if (oxen) {
      const role = result.holderRole;
      $('holderRole').textContent = 'Holder role: ' + (role.name || role.id || 'Unconfigured') +
        (role.selectable === false ? ' · Check bot permissions' : '');
    }
    $('settingsFeedback').textContent = oxen || result.choices ? '' : 'Discord choices unavailable. Numeric settings can still be edited.';
  } catch (error) {
    if (version === sessionVersion) $('settingsFeedback').textContent = error.message;
  } finally { loadingSettings = false; $('reloadSettings').disabled = false; }
}

$('reloadSettings').addEventListener('click', loadSettings);
$('settingsForm').addEventListener('submit', async event => {
  event.preventDefault();
  if (!currentSettings || savingSettings) return;
  const changes = {};
  for (const config of currentSettings) {
    const input = $(config.key);
    if (input.disabled) continue;
    const value = config.type === 'number' ? Math.round(Number(input.value) * config.scale) : input.value;
    if (value !== config.value) changes[config.key] = value;
  }
  if (!Object.keys(changes).length) { $('settingsFeedback').textContent = 'No changes to save.'; return; }
  if (currentSettings.some(config => config.type === 'role' && Object.hasOwn(changes, config.key)) &&
      !confirm('Changing managed roles will remove previous role assignments during reconciliation. Save changes?')) return;
  savingSettings = true;
  const version = sessionVersion;
  $('saveSettings').disabled = true;
  $('reloadSettings').disabled = true;
  try {
    const result = await request('/api/admin/settings', { method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ changes, expected: JSON.stringify(currentSettings) }) });
    if (version !== sessionVersion) return;
    currentSettings = result.settings;
    renderSettings();
    $('settingsFeedback').textContent = 'Settings saved.';
  } catch (error) {
    if (version === sessionVersion) $('settingsFeedback').textContent = error.message;
  } finally {
    savingSettings = false;
    $('saveSettings').disabled = !currentSettings;
    $('reloadSettings').disabled = false;
  }
});

const operationLabels = { holderScan: 'Full holder scan', roleSync: 'Discord role sync', walletCheck: 'Wallet recheck', unlinkWallet: 'Wallet unlinked', cancelVerification: 'Verification canceled' };
async function runOperation(body, button, confirmation) {
  if (confirmation && !confirm(confirmation)) return;
  const version = sessionVersion;
  button.disabled = true;
  const label = button.textContent;
  button.textContent = 'Working…';
  try {
    const result = await request('/api/admin/operations', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (version !== sessionVersion) return;
    $('operationFeedback').textContent = result.command ? 'Operation queued.' : 'Operation completed.';
    void refresh();
  } catch (error) {
    if (version === sessionVersion) $('operationFeedback').textContent = error.message;
  } finally { button.disabled = false; button.textContent = label; }
}

function actionButton(label, body, confirmation) {
  const button = element('button', label, 'secondary compact');
  button.addEventListener('click', () => runOperation(body, button, confirmation));
  return button;
}

for (const button of document.querySelectorAll('[data-operation]')) {
  button.addEventListener('click', () => runOperation({ type: button.dataset.operation }, button));
}

function renderOperations(data) {
  const names = { server: 'Website', listener: 'Verification listener', bot: 'Discord bot', holders: 'Holder scanner', marketplace: 'Marketplace feed' };
  $('serviceHealth').replaceChildren(...Object.entries(data.services).map(([key, status]) => {
    const box = element('div', undefined, 'feature-row');
    const details = element('div');
    const stale = !status || Date.now() - status.updatedAt > 120000;
    const state = stale ? 'Unavailable' : key === 'marketplace' ? status.state : status.healthy === false || status.lastScanFailed ? 'Degraded' : 'Running';
    const extra = key === 'listener' ? 'RPC: ' + (status?.rpcHealthy === true ? 'Connected' : status?.rpcHealthy === false ? 'Unavailable' : 'Unknown') :
      key === 'bot' ? 'Last role sync: ' + date(status?.lastRoleSync) + (status?.lastRoleSyncSucceeded === false ? ' · failed' : '') : date(status?.updatedAt);
    details.append(element('h3', names[key]), element('p', extra, 'muted'));
    box.append(details, element('span', state, 'badge ' + (stale || state === 'Degraded' || state === 'error' ? 'error' : ['Running', 'active'].includes(state) ? 'ok' : 'warn')));
    return box;
  }));
  $('configurationHealth').replaceChildren(...Object.entries({
    'RPC configured': data.configuration.rpcConfigured,
    'Discord configured': data.configuration.discordConfigured,
    'Public HTTPS': data.configuration.publicHttps,
    'Explicit admin allowlist': data.configuration.explicitAdminAllowlist,
  }).map(([label, enabled]) => metric(label, enabled ? 'Yes' : 'No')));
  function rows(id, entries, columns, empty, render) {
    $(id).replaceChildren(...(entries.length ? entries.map(render) : [emptyRow(columns, empty)]));
  }
  rows('operationRows', data.commands, 4, 'No operations requested.', command => {
    const row = element('tr');
    row.append(element('td', operationLabels[command.type] || command.type), element('td', command.target || 'All accounts', 'mono'),
      element('td', date(command.requestedAt)), element('td', command.completedAt ? (command.outcome === 'wallet unlinked' ? 'Wallet unlinked' : 'Completed') + ' · ' + date(command.completedAt) : 'Queued / running'));
    return row;
  });
  if (!oxen) renderMarketplaceHistory(data.marketplace);
  rows('auditRows', data.audit, 4, 'No administrator actions recorded.', entry => {
    const row = element('tr');
    row.append(element('td', date(entry.at)), element('td', entry.actor, 'mono'), element('td', operationLabels[entry.action] || entry.action),
      element('td', JSON.stringify(entry.details), 'audit-details'));
    return row;
  });
}

function renderMarketplaceHistory(market) {
  $('marketplaceQueue').textContent = number(market.pendingDecode) + ' awaiting decoding · ' + number(market.retryingDecode) + ' retrying decode · ' + number(market.pendingDelivery) + ' pending delivery';
  rows('marketplaceRows', market.entries, 4, 'No recorded marketplace events.', entry => {
    const row = element('tr');
    const transaction = element('td');
    transaction.append(addressLink(entry.signature, 'tx'));
    row.append(element('td', entry.type + ' · ' + entry.marketplace), transaction, element('td', date(entry.receivedAt)),
      element('td', entry.delivery === 'skipped' ? 'Skipped' : entry.sentAt ? 'Processed ' + date(entry.sentAt) : entry.retryAt ? 'Retrying ' + date(entry.retryAt) : 'Queued'));
    return row;
  });

}

async function loadOperations() {
  if (loadingOperations) return;
  loadingOperations = true;
  const version = sessionVersion;
  try {
    const result = await request('/api/admin/operations');
    if (version === sessionVersion) renderOperations(result);
  } catch (error) {
    if (version === sessionVersion) $('operationFeedback').textContent = error.message;
  } finally { loadingOperations = false; }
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
$('royaltyForm')?.addEventListener('submit', async event => {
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
