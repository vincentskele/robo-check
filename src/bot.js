require('dotenv').config();
const {
  Client,
  GatewayIntentBits,
  REST,
  Routes
} = require('discord.js');
const verifyCommand = require('./commands/verify');
const fees = require('./solarianFees');
const feeDb = fees.openFees();
const fs = require('fs');
const WebSocket = require('ws');
const { startMarketplaceFeed } = require('./marketplaceFeed');
const { featureEnabled, featureSettingsFile } = require('./featureSettings');
const { setting, readState, listSettings, completeCommand, clearRetiredRoles, reportService } = require('./adminSettings');
const { safeManagedRole } = require('./adminDiscord');
const {
  holdersFile: holdersFilePath,
  verifiedFile: verifiedFilePath,
  buildVerifiedAccountIndex,
  readVerifiedEntries,
  readHolders,
  walletHoldingsFile,
} = require('./accountStore');

// === Load and Validate Environment Variables ===
const API_BASE_URL = process.env.API_BASE_URL?.trim() || "http://localhost:3000";
const WEBSOCKET_URL = process.env.WEBSOCKET_URL?.trim() || "ws://127.0.0.1:4000";
const REQUIRED_ENV_VARS = ["TOKEN", "CLIENT_ID", "GUILD_ID", "HOLDER_ROLE_ID", "ROLE_ID"];

REQUIRED_ENV_VARS.forEach(varName => {
  if (!process.env[varName]) {
    console.error(`❌ ERROR: Missing required environment variable: ${varName}`);
    process.exit(1);
  }
});

// === Initialize Bot ===
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers
  ]
});

// === Debugging Logs ===
console.log(`🌎 API_BASE_URL: ${API_BASE_URL}`);
console.log(`🔗 WEBSOCKET_URL: ${WEBSOCKET_URL}`);

// === Register Slash Commands on Startup ===
const commands = [verifyCommand.data.toJSON()];

const rest = new REST({ version: '10' }).setToken(process.env.TOKEN);

(async () => {
  try {
    console.log("🔄 Refreshing application (/) commands...");
    await rest.put(
      Routes.applicationGuildCommands(process.env.CLIENT_ID, process.env.GUILD_ID),
      { body: commands }
    );
    console.log("✅ Slash commands registered successfully!");
  } catch (error) {
    console.error("❌ Error registering commands:", error);
  }
})();

function getHolderTitles(holder) {
  return new Set(
    (Array.isArray(holder?.tokens) ? holder.tokens : [])
      .map(token => token.metadata?.attributes?.find(attr => attr.trait_type === 'Title')?.value)
      .filter(Boolean)
      .map(title => String(title).toLowerCase())
  );
}

// === Function to Check and Update Roles ===
let lastRoleSync = null;
let lastRoleSyncSucceeded = null;

async function reconcileRoles(discordIds) {
  if (!featureEnabled('discordRoleSync')) return false;
  let success = true;
  try {
    const state = readState();
    const guild = await client.guilds.fetch(process.env.GUILD_ID);
    if (!fs.existsSync(holdersFilePath) || !fs.existsSync(verifiedFilePath)) return false;
    const { holders, unpaid } = roleHoldings();
    const roles = [];
    const mapping = listSettings(state).filter(item => item.type === 'role');
    for (const config of mapping.filter(item => item.value)) {
      const role = await guild.roles.fetch(config.value);
      if (!role || ((config.overridden || config.key === 'UNPAID_FEES_ROLE_ID') && (!role.editable || !safeManagedRole(role)))) {
        console.warn('Managed role unavailable or unsafe:', config.key);
        success = false;
        continue;
      }
      roles.push({ config, role });
    }
    const retired = [];
    for (const id of state.retiredRoles) {
      const role = await guild.roles.fetch(id);
      if (role) retired.push(role);
    }
    const members = discordIds ? new Map() : await guild.members.fetch();
    if (discordIds) {
      for (const id of discordIds) {
        try { members.set(id, await guild.members.fetch(id)); }
        catch (error) { if (error.code !== 10007) success = false; }
      }
    }
    for (const [id, member] of members) {
      if (!featureEnabled('discordRoleSync')) return false;
      const titles = getHolderTitles(holders.get(id));
      try {
        for (const { config, role } of roles) {
          if (!featureEnabled('discordRoleSync')) return false;
          const wanted = config.key === 'UNPAID_FEES_ROLE_ID' ? unpaid.has(id) :
            ['ROLE_ID', 'HOLDER_ROLE_ID'].includes(config.key) ? holders.has(id) :
            titles.has(config.key.slice(11).replaceAll('_', ' ').toLowerCase());
          const has = member.roles.cache.has(role.id);
          if (wanted && !has) await member.roles.add(role);
          else if (!wanted && has) await member.roles.remove(role);
        }
        for (const role of retired) {
          if (!featureEnabled('discordRoleSync')) return false;
          if (readState().retiredRoles.includes(role.id) && member.roles.cache.has(role.id)) await member.roles.remove(role);
        }
      } catch (error) {
        success = false;
        console.error('Failed to reconcile member roles:', error.message);
      }
    }
    if (!discordIds && success && state.retiredRoles.length) clearRetiredRoles(state.retiredRoles, mapping);
    return success;
  } catch (error) {
    console.error('Role update failed:', error.message);
    return false;
  } finally {
    // The caller records the actual result after the reconciliation finishes.
    lastRoleSync = Date.now();
  }
}

// Queue targeted updates while a scheduled reconciliation is running.
const pendingRoleIds = new Set();
let fullRoleUpdatePending = false;
let updatingRoles = false;
async function updateRoles(discordIds) {
  if (!featureEnabled('discordRoleSync')) return;
  if (discordIds) {
    for (const id of discordIds) pendingRoleIds.add(id);
  } else {
    fullRoleUpdatePending = true;
  }
  if (updatingRoles) return;
  updatingRoles = true;
  try {
    while (fullRoleUpdatePending || pendingRoleIds.size) {
      const targets = fullRoleUpdatePending ? null : [...pendingRoleIds];
      fullRoleUpdatePending = false;
      pendingRoleIds.clear();
      const commands = targets ? [] : readState().commands.filter(command => command.type === 'roleSync' && !command.completedAt);
      lastRoleSyncSucceeded = await reconcileRoles(targets);
      if (lastRoleSyncSucceeded) for (const command of commands) completeCommand(command.id);
    }
  } catch (error) {
    lastRoleSyncSucceeded = false;
    console.error('Role queue failed:', error.message);
  } finally {
    updatingRoles = false;
  }
}

// Detect role-relevant changes when the listener or holder scanner publishes data.
// Comparing the persisted snapshots also recovers from a missed WebSocket message.
function roleHoldings() {
  const unpaid = new Set();
  const accounts = buildVerifiedAccountIndex(readVerifiedEntries());
  const holders = fees.paidHolders(feeDb, accounts, readHolders(), unpaid);
  return { holders, unpaid };
}

function readRoleState() {
  if (!fs.existsSync(holdersFilePath) || !fs.existsSync(verifiedFilePath)) return null;
  const state = new Map();
  const { holders, unpaid } = roleHoldings();
  for (const id of new Set([...holders.keys(), ...unpaid])) {
    const titles = [...getHolderTitles(holders.get(id))].sort();
    state.set(id, JSON.stringify([holders.has(id), unpaid.has(id), titles]));
  }
  return state;
}

function watchRoleData() {
  let previous = null;
  let previouslyEnabled = featureEnabled('discordRoleSync');
  const check = () => {
    try {
      const enabled = featureEnabled('discordRoleSync');
      const resumed = enabled && !previouslyEnabled;
      previouslyEnabled = enabled;
      const current = readRoleState();
      if (!current) return;
      if (!previous || resumed) {
        previous = current;
        if (enabled) updateRoles();
        return;
      }
      const changed = [...new Set([...previous.keys(), ...current.keys()])]
        .filter(id => previous.get(id) !== current.get(id));
      previous = current;
      if (enabled && changed.length) updateRoles(changed);
    } catch (error) {
      console.error('❌ Failed to read changed role data:', error.message);
    }
  };
  try {
    previous = readRoleState();
  } catch (error) {
    console.error('❌ Failed to read initial role data:', error.message);
  }
  for (const file of [verifiedFilePath, holdersFilePath, walletHoldingsFile, fees.file, featureSettingsFile]) {
    fs.watchFile(file, { interval: 1000 }, check);
  }
}


// === WebSocket Integration for Verification Confirmation ===
let ws;

function connectWebSocket() {
  ws = new WebSocket(WEBSOCKET_URL);

  ws.on('open', () => {
    console.log("🔗 Connected to WebSocket for verification updates.");
  });

  ws.on('message', async (data) => {
    try {
      const message = JSON.parse(data);
      if (message.status === "confirmed" && message.discordId) {
        console.log(`✅ Verification confirmed for Discord ID: ${message.discordId}`);

        if (!featureEnabled('verificationMessages')) return;
        const user = await client.users.fetch(message.discordId);
        if (user && featureEnabled('verificationMessages')) {
          await user.send(`🎉 **You have been successfully verified!**\n` +
            `✅ Your wallet \`${message.walletAddress}\` is now linked.\n` +
            `🔗 **Transaction ID:** \`${message.txId}\`\n`);

          console.log(`📩 Confirmation message sent to ${user.tag}`);
        }
      }
    } catch (error) {
      console.error("❌ Error handling WebSocket message:", error);
    }
  });

  ws.on('close', () => {
    console.warn("⚠️ WebSocket connection closed. Reconnecting in 5 seconds...");
    setTimeout(connectWebSocket, 5000);
  });

  ws.on('error', (error) => {
    console.error("❌ WebSocket error:", error);
  });
}

// === When the Bot is Ready ===
client.once('ready', async () => {
  console.log(`✅ Logged in as ${client.user.tag}`);

  watchRoleData();
  connectWebSocket();
  startMarketplaceFeed(client).catch(error => console.error('❌ Marketplace feed startup failed:', error.message));
  let previousMapping = '';
  let lastScheduled = 0;
  let lastCommandAttempt = 0;
  function tick() {
    try {
      const state = readState();
      const mapping = JSON.stringify(listSettings(state).filter(config => config.type === 'role').map(config => config.value));
      const now = Date.now();
      const requested = state.commands.some(command => command.type === 'roleSync' && !command.completedAt);
      if (featureEnabled('discordRoleSync') && !updatingRoles &&
          (mapping !== previousMapping || now - lastScheduled >= setting('ROLE_CHECK_INTERVAL', state) ||
           (requested && now - lastCommandAttempt >= 30000))) {
        previousMapping = mapping;
        lastScheduled = now;
        lastCommandAttempt = now;
        void updateRoles();
      }
    } catch (error) { console.error('Role scheduler failed:', error.message); }
  }
  function publishStatus() {
    try {
      reportService('bot', { healthy: client.isReady() && ws?.readyState === WebSocket.OPEN && (!featureEnabled('discordRoleSync') || lastRoleSyncSucceeded !== false),
        discordConnected: client.isReady(), listenerConnected: ws?.readyState === WebSocket.OPEN,
        lastRoleSync, lastRoleSyncSucceeded, updatingRoles });
    } catch (error) { console.error('Unable to publish bot status:', error.message); }
  }
  tick();
  publishStatus();
  setInterval(tick, 2000);
  setInterval(publishStatus, 10000);

});

// === Load Interaction Handler ===
const interactionCreateHandler = require('./events/interactionCreate.js');
client.on('interactionCreate', (interaction) => {
  if (interaction.guildId === process.env.GUILD_ID) return interactionCreateHandler(interaction, client);
});

// === Log in to Discord ===
client.login(process.env.TOKEN);
