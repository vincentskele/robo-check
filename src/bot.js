require('dotenv').config();
const {
  Client,
  GatewayIntentBits,
  REST,
  Routes,
  SlashCommandBuilder
} = require('discord.js');
const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');
const {
  buildVerifiedAccountIndex,
  readVerifiedEntries,
} = require('./accountStore');

// === Load and Validate Environment Variables ===
const API_BASE_URL = process.env.API_BASE_URL?.trim() || "http://localhost:3000";
const WEBSOCKET_URL = process.env.WEBSOCKET_URL?.trim() || "ws://localhost:4000";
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

// === Define File Paths for Data Storage ===
const holdersFilePath = path.join(__dirname, 'data', 'holders.json');
const verifiedFilePath = path.join(__dirname, 'data', 'verified.json');

// === Register Slash Commands on Startup ===
const commands = [
  new SlashCommandBuilder()
    .setName('verify')
    .setDescription('Start the verification process')
].map(cmd => cmd.toJSON());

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

// === Function to Check and Update Roles ===
async function updateRoles() {
  if (updateRoles.running) return;
  updateRoles.running = true;
  try {
  console.log("🔄 Checking for role updates...");

  const guild = await client.guilds.fetch(process.env.GUILD_ID);
  if (!guild) {
    console.error("❌ Guild not found!");
    return;
  }

  const holderRole = await guild.roles.fetch(process.env.HOLDER_ROLE_ID);
  const verifiedRole = await guild.roles.fetch(process.env.ROLE_ID);

  if (!holderRole || !verifiedRole) {
    console.error("❌ One or more base roles not found (HOLDER_ROLE_ID or ROLE_ID).");
    return;
  }

  let holders = [], verified = [];
  try {
    if (!fs.existsSync(holdersFilePath) || !fs.existsSync(verifiedFilePath)) {
      console.warn('⚠️ Holder or verified data is missing; skipping role updates.');
      return;
    }
    holders = JSON.parse(fs.readFileSync(holdersFilePath, 'utf8'));
    if (!Array.isArray(holders)) throw new Error('Invalid holders data.');
    verified = readVerifiedEntries();
  } catch (err) {
    console.error("❌ Error reading JSON files:", err);
    return;
  }

  const holderEntriesByDiscordId = new Map(
    holders
      .map(holder => [String(holder?.discordId || '').trim(), holder])
      .filter(([discordId]) => discordId)
  );
  const holderDiscordIds = new Set(holderEntriesByDiscordId.keys());
  const verifiedDiscordIds = new Set([...buildVerifiedAccountIndex(verified).keys()]);

  console.log(`✅ Holders: ${holderDiscordIds.size}, Verified: ${verifiedDiscordIds.size}`);

  // Fetch each configured title role once per update. Keeping this list independent
  // of the holders list lets us remove stale title roles from former holders too.
  const titleRoles = [];
  const allTitleEnvKeys = Object.keys(process.env).filter(k => k.startsWith('TITLE_ROLE_'));

  for (const envKey of allTitleEnvKeys) {
    const roleId = process.env[envKey]?.trim();
    if (!roleId) continue;

    const expectedTitle = envKey
      .replace('TITLE_ROLE_', '')
      .replace(/_/g, ' ')
      .toLowerCase();

    try {
      const role = await guild.roles.fetch(roleId);
      if (role) titleRoles.push({ expectedTitle, role });
    } catch (e) {
      console.warn(`⚠️ Failed to fetch role for ${envKey}:`, e.message);
    }
  }

  const members = await guild.members.fetch();

  for (const [userId, member] of members) {
    try {
      // --- Holder Role ---
      if (holderDiscordIds.has(userId) && !member.roles.cache.has(holderRole.id)) {
        await member.roles.add(holderRole);
        console.log(`✅ Assigned holder role to ${member.user.tag}`);
      } else if (!holderDiscordIds.has(userId) && member.roles.cache.has(holderRole.id)) {
        await member.roles.remove(holderRole);
        console.log(`❌ Removed holder role from ${member.user.tag}`);
      }

      // --- Verified Role ---
      if (verifiedDiscordIds.has(userId) && !member.roles.cache.has(verifiedRole.id)) {
        await member.roles.add(verifiedRole);
        console.log(`✅ Assigned verified role to ${member.user.tag}`);
      } else if (!verifiedDiscordIds.has(userId) && member.roles.cache.has(verifiedRole.id)) {
        await member.roles.remove(verifiedRole);
        console.log(`❌ Removed verified role from ${member.user.tag}`);
      }

      // --- NFT Title Roles ---
      const holderEntry = holderEntriesByDiscordId.get(userId);
      const currentTitles = new Set(
        (Array.isArray(holderEntry?.tokens) ? holderEntry.tokens : [])
          .map(token => token.metadata?.attributes?.find(attr => attr.trait_type === 'Title')?.value)
          .filter(Boolean)
          .map(title => String(title).toLowerCase())
      );

      for (const { expectedTitle, role } of titleRoles) {
        const hasTitle = currentTitles.has(expectedTitle);
        const hasRole = member.roles.cache.has(role.id);

        if (hasTitle && !hasRole) {
          await member.roles.add(role);
          console.log(`🎖️ Assigned "${role.name}" role to ${member.user.tag}`);
        } else if (!hasTitle && hasRole) {
          await member.roles.remove(role);
          console.log(`🗑️ Removed stale role "${role.name}" from ${member.user.tag}`);
        }
      }
    } catch (err) {
      console.error(`❌ Failed to update roles for ${member.user?.tag || userId}:`, err);
    }
  }
  } catch (error) {
    console.error('❌ Role update failed:', error);
  } finally {
    updateRoles.running = false;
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

        const user = await client.users.fetch(message.discordId);
        if (user) {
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

  // Initial role check
  await updateRoles();

  // Schedule role updates at intervals
  const interval = process.env.ROLE_CHECK_INTERVAL || 300000; // default 5 minutes
  setInterval(updateRoles, interval);
  console.log(`⏳ Role updates will run every ${interval / 60000} minutes.`);

  // Connect WebSocket for verification confirmations
  connectWebSocket();
});

// === Load Interaction Handler ===
const interactionCreateHandler = require('./events/interactionCreate.js');
client.on('interactionCreate', (interaction) => interactionCreateHandler(interaction, client));

// === Log in to Discord ===
client.login(process.env.TOKEN);
