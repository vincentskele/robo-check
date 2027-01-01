const fs = require('node:fs');
const path = require('node:path');
const { dataDir } = require('./accountStore');
const { writeJsonAtomic, withFileLock } = require('./atomicJson');

const featureSettingsFile = path.join(dataDir, 'feature-settings.json');

const definitions = {
  marketplaceFeed: { label: 'Marketplace feed', description: 'Receive Solarian marketplace events and send Discord announcements.', env: 'SOLARIAN_MARKETPLACE_FEED_ENABLED', defaultEnabled: false },
  marketplaceSales: { label: 'Sale announcements', description: 'Post recognized Solarian sales while the marketplace feed is enabled.', env: 'SOLARIAN_MARKETPLACE_SALES_ENABLED', defaultEnabled: true },
  marketplaceListings: { label: 'Listing announcements', description: 'Post recognized Solarian listings while the marketplace feed is enabled.', env: 'SOLARIAN_MARKETPLACE_LISTINGS_ENABLED', defaultEnabled: true },
  marketplaceRoyalties: { label: 'Marketplace royalty checks', description: 'Check royalty payments on sales before posting the announcement.', env: 'SOLARIAN_MARKETPLACE_ROYALTIES_ENABLED', defaultEnabled: true },
  verificationRequests: { label: 'New wallet verifications', description: 'Allow new verification requests on the website and through Discord. Existing requests can still finish.', env: 'VERIFICATION_REQUESTS_ENABLED', defaultEnabled: true },
  verificationMessages: { label: 'Verification confirmation DMs', description: 'Send Discord confirmation messages after wallets are linked.', env: 'VERIFICATION_MESSAGES_ENABLED', defaultEnabled: true },
  discordRoleSync: { label: 'Discord role synchronization', description: 'Automatically update verified, holder, and title roles. Re-enabling reconciles existing members.', env: 'DISCORD_ROLE_SYNC_ENABLED', defaultEnabled: true },
  allowRenters: { label: 'Allow Renters', description: 'Allow renters to acquire roles on Discord.', env: 'ALLOW_RENTERS', defaultEnabled: false },
  allowListers: { label: 'Allow Listers', description: 'Allow listers to acquire roles on Discord.', env: 'ALLOW_LISTERS', defaultEnabled: false },
  liveHolderMonitoring: { label: 'Live holder monitoring', description: 'Watch blockchain changes in real time. Scheduled scans and new wallet checks continue when disabled.', env: 'LIVE_HOLDER_MONITORING_ENABLED', defaultEnabled: true },
  royaltyAudit: { label: 'Manual royalty audit', description: 'Allow administrators to check finalized transactions from this dashboard.', env: 'ROYALTY_AUDIT_ENABLED', defaultEnabled: true },
};

if (process.env.COLLECTION === 'oxen') {
  definitions.liveHolderMonitoring.label = 'Frequent ownership checks';
  definitions.liveHolderMonitoring.description = 'Check Metaplex Core ownership at least every five minutes. Disabling this uses the configured full scan interval.';
  delete definitions.allowRenters;
  delete definitions.allowListers;
  for (const key of Object.keys(definitions)) {
    if (key.startsWith('marketplace') || key === 'royaltyAudit') delete definitions[key];
  }
  definitions.discordRoleSync.description = 'Update the Oxen holder role for verified wallets. Re-enabling checks existing holders.';
}

function readOverrides() {
  try {
    const overrides = JSON.parse(fs.readFileSync(featureSettingsFile, 'utf8'));
    if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) throw new Error('Invalid feature settings.');
    return overrides;
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
}

function readFeatureSettings() {
  const overrides = readOverrides();
  return Object.fromEntries(Object.entries(definitions).map(([key, definition]) => {
    const configured = process.env[definition.env]?.trim().toLowerCase();
    const enabled = configured === 'true' || (configured !== 'false' && definition.defaultEnabled);
    const override = overrides[key];
    return [key, typeof override?.enabled === 'boolean' ? override : { enabled, updatedAt: 0 }];
  }));
}

function featureEnabled(key) {
  try { return readFeatureSettings()[key]?.enabled === true; }
  catch (error) {
    console.error('❌ Feature settings could not be read:', error.message);
    return false;
  }
}

function listFeatures() {
  const settings = readFeatureSettings();
  return Object.entries(definitions).map(([key, { label, description }]) => ({
    key, label, description, enabled: settings[key].enabled, updatedAt: settings[key].updatedAt || null,
  }));
}

function setFeature(key, enabled, discordId) {
  if (!Object.hasOwn(definitions, key) || typeof enabled !== 'boolean') throw new Error('Unknown feature or invalid enabled value.');
  fs.mkdirSync(dataDir, { recursive: true });
  withFileLock(featureSettingsFile, () => {
    const overrides = readOverrides();
    if (readFeatureSettings()[key].enabled === enabled) return;
    overrides[key] = { enabled, updatedAt: Date.now(), updatedBy: String(discordId) };
    writeJsonAtomic(featureSettingsFile, overrides);
  });
  return listFeatures();
}

function marketplaceEnabled(settings = readFeatureSettings()) {
  return settings.marketplaceFeed.enabled && (settings.marketplaceSales.enabled || settings.marketplaceListings.enabled);
}

function marketplaceEventEnabled(event, settings = readFeatureSettings()) {
  const type = event.type === 'sale' ? settings.marketplaceSales : settings.marketplaceListings;
  const enabledSince = Math.max(settings.marketplaceFeed.updatedAt || 0, type.updatedAt || 0);
  return settings.marketplaceFeed.enabled && type.enabled && event.receivedAt >= enabledSince &&
    (!event.blockTime || event.blockTime * 1000 >= enabledSince - 1000);
}

module.exports = { featureSettingsFile, readFeatureSettings, featureEnabled, listFeatures, setFeature, marketplaceEnabled, marketplaceEventEnabled };
