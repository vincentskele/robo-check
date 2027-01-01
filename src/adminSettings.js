const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { dataDir } = require('./accountStore');
const { withFileLock, writeJsonAtomic } = require('./atomicJson');

const settingsFile = path.join(dataDir, 'admin-settings.json');
const numeric = {
  SOLANA_POLL_INTERVAL: ['Verification polling (seconds)', 10000, 1000, 300000, 1000],
  ROLE_CHECK_INTERVAL: ['Role reconciliation (minutes)', 300000, 60000, 86400000, 60000],
  GENERATE_HOLDERS_INTERVAL: ['Full holder scan (minutes)', 3600000, 60000, 86400000, 60000],
  HOLDER_RPC_DELAY_MS: ['Holder RPC delay (milliseconds)', 500, 0, 60000, 1],
  VERIFICATION_EXPIRATION_MS: ['Verification expiration (minutes)', 900000, 60000, 3600000, 60000],
};
const channels = { SOLARIAN_SALES_CHANNEL_ID: 'Sales channel', SOLARIAN_LISTINGS_CHANNEL_ID: 'Listings channel' };

function readState() {
  try { return JSON.parse(fs.readFileSync(settingsFile, 'utf8')); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { overrides: {}, audit: [], commands: [], retiredRoles: [] };
  }
}

function updateState(change) {
  fs.mkdirSync(dataDir, { recursive: true });
  return withFileLock(settingsFile, () => {
    const state = readState();
    const result = change(state);
    writeJsonAtomic(settingsFile, state);
    return result;
  });
}

function definitions(state = readState()) {
  if (process.env.COLLECTION === 'oxen') {
    return Object.entries(numeric).map(([key, [label, fallback, min, max, scale]]) =>
      ({ key, label, type: 'number', fallback, min, max, scale }));
  }
  const roles = { ROLE_ID: 'Verified role', HOLDER_ROLE_ID: 'Holder role' };
  for (const key of new Set([...Object.keys(process.env), ...Object.keys(state.overrides)])) {
    if (key.startsWith('TITLE_ROLE_')) roles[key] = `Title: ${key.slice(11).replaceAll('_', ' ').toLowerCase()}`;
  }
  return [
    ...Object.entries(channels).map(([key, label]) => ({ key, label, type: 'channel', optional: true })),
    ...Object.entries(roles).map(([key, label]) => ({ key, label, type: 'role', optional: key.startsWith('TITLE_ROLE_') })),
    ...Object.entries(numeric).map(([key, [label, fallback, min, max, scale]]) => ({ key, label, type: 'number', fallback, min, max, scale })),
  ];
}

function setting(key, state = readState()) {
  if (Object.hasOwn(state.overrides, key)) return state.overrides[key];
  if (numeric[key]) {
    const value = Number.parseInt(process.env[key], 10);
    const [, fallback] = numeric[key];
    const minimum = key === 'HOLDER_RPC_DELAY_MS' ? 0 : 1;
    return Number.isFinite(value) && value >= minimum ? value : fallback;
  }
  return process.env[key]?.trim() || '';
}

function listSettings(state = readState()) {
  return definitions(state).map(def => ({ ...def, value: setting(def.key, state), overridden: Object.hasOwn(state.overrides, def.key) }));
}

function audit(state, actor, action, details) {
  state.audit.push({ at: Date.now(), actor, action, details });
  state.audit = state.audit.slice(-1000);
}

function recordAudit(actor, action, details) {
  updateState(state => audit(state, actor, action, details));
}

function validateSettings(changes, state = readState()) {
  if (!changes || typeof changes !== 'object' || Array.isArray(changes)) throw new Error('Settings must be an object.');
  const defs = new Map(definitions(state).map(def => [def.key, def]));
  for (const [key, value] of Object.entries(changes)) {
    const def = defs.get(key);
    if (!def) throw new Error('Unknown setting.');
    if (def.type === 'number') {
      if (!Number.isSafeInteger(value) || value < def.min || value > def.max) throw new Error(`${def.label} is outside its allowed range.`);
    } else if (typeof value !== 'string' || (!/^\d{17,20}$/.test(value) && !(def.optional && value === ''))) {
      throw new Error(`Select a valid ${def.type} for ${def.label}.`);
    }
  }
  const roles = [...defs.values()].filter(def => def.type === 'role').map(def => changes[def.key] ?? setting(def.key, state)).filter(Boolean);
  if (new Set(roles).size !== roles.length) throw new Error('Each managed role must be distinct.');
  return defs;
}

function saveSettings(changes, actor, expected) {
  return updateState(state => {
    if (expected !== JSON.stringify(listSettings(state))) throw new Error('Settings changed. Reload and try again.');
    const defs = validateSettings(changes, state);
    const differences = {};
    for (const [key, value] of Object.entries(changes)) {
      const previous = setting(key, state);
      if (previous === value) continue;
      if (defs.get(key).type === 'role' && previous) state.retiredRoles.push(previous);
      state.overrides[key] = value;
      differences[key] = { previous, value };
    }
    const active = new Set(listSettings(state).filter(def => def.type === 'role').map(def => def.value));
    state.retiredRoles = [...new Set(state.retiredRoles)].filter(id => !active.has(id));
    if (Object.keys(differences).length) audit(state, actor, 'Settings changed', differences);
    return listSettings(state);
  });
}

function updateAdminList(discordId, enabled, actor) {
  return updateState(state => {
    const ids = new Set(state.adminIds || []);
    if (ids.has(discordId) !== enabled) {
      if (enabled) ids.add(discordId);
      else ids.delete(discordId);
      state.adminIds = [...ids];
      audit(state, actor, enabled ? 'Administrator added' : 'Administrator removed', { discordId });
    }
    return [...ids];
  });
}

function enqueueCommand(type, target, actor) {
  return updateState(state => {
    const existing = state.commands.find(command => command.type === type && command.target === target && !command.completedAt);
    if (existing) return existing;
    if (state.commands.filter(command => !command.completedAt).length >= 200) throw new Error('Too many pending operations.');
    const command = { id: crypto.randomUUID(), type, target, requestedAt: Date.now(), actor };
    state.commands.push(command);
    audit(state, actor, 'Operation requested', { type, target });
    return command;
  });
}

function completeCommand(id, outcome = 'completed') {
  updateState(state => {
    const command = state.commands.find(item => item.id === id);
    if (command) { command.completedAt = Date.now(); command.outcome = outcome; }
    state.commands = state.commands.filter(item => !item.completedAt || item.completedAt > Date.now() - 86400000);
  });
}

function clearRetiredRoles(ids, mapping) {
  updateState(state => {
    const current = listSettings(state).filter(config => config.type === 'role');
    if (JSON.stringify(current) === JSON.stringify(mapping)) state.retiredRoles = state.retiredRoles.filter(id => !ids.includes(id));
  });
}

function reportService(name, status) {
  writeJsonAtomic(path.join(dataDir, `${name}-status.json`), { ...status, updatedAt: Date.now() });
}

module.exports = { settingsFile, readState, setting, listSettings, validateSettings, saveSettings, recordAudit, updateAdminList, enqueueCommand, completeCommand, clearRetiredRoles, reportService };
