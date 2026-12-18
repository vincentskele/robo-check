const { PermissionFlagsBits } = require('discord.js');

async function discord(path) {
  const response = await fetch(`https://discord.com/api/v10/${path}`, {
    headers: { Authorization: `Bot ${process.env.TOKEN}` }, signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error('Discord configuration could not be checked.');
  return response.json();
}

// Roles granted automatically to wallet owners must not grant moderation or server management powers.
const privileged = Object.entries(PermissionFlagsBits)
  .filter(([name]) => /^(Administrator|Manage|Ban|Kick|Moderate|Mute|Deafen|Move|MentionEveryone|ViewAuditLog|ViewGuildInsights)/.test(name))
  .reduce((bits, [, value]) => bits | value, 0n);

function safeManagedRole(role) {
  return role && (BigInt(role.permissions?.bitfield ?? role.permissions) & privileged) === 0n;
}

async function discordOptions() {
  const guild = process.env.GUILD_ID;
  const [roles, channels, bot] = await Promise.all([
    discord(`guilds/${guild}/roles`), discord(`guilds/${guild}/channels`), discord('users/@me'),
  ]);
  const member = await discord(`guilds/${guild}/members/${bot.id}`);
  const botRoles = roles.filter(role => member.roles.includes(role.id) || role.id === guild);
  const highest = botRoles.reduce((position, role) => Math.max(position, role.position), 0);
  const permissions = botRoles.reduce((bits, role) => bits | BigInt(role.permissions), 0n);
  const canManage = Boolean(permissions & (PermissionFlagsBits.Administrator | PermissionFlagsBits.ManageRoles));
  return {
    roles: roles.filter(role => role.id !== guild).map(role => ({ id: role.id, name: role.name,
      selectable: canManage && !role.managed && role.position < highest && safeManagedRole(role) })),
    channels: channels.filter(channel => [0, 5].includes(channel.type)).map(channel => {
      let actual = permissions;
      if (!(actual & PermissionFlagsBits.Administrator)) {
        const apply = entry => { if (entry) actual = (actual & ~BigInt(entry.deny)) | BigInt(entry.allow); };
        apply(channel.permission_overwrites.find(entry => entry.id === guild));
        const overwrites = channel.permission_overwrites.filter(entry => entry.type === 0 && member.roles.includes(entry.id));
        apply({ deny: overwrites.reduce((bits, entry) => bits | BigInt(entry.deny), 0n), allow: overwrites.reduce((bits, entry) => bits | BigInt(entry.allow), 0n) });
        apply(channel.permission_overwrites.find(entry => entry.id === bot.id));
      }
      const required = PermissionFlagsBits.ViewChannel | PermissionFlagsBits.SendMessages | PermissionFlagsBits.EmbedLinks;
      return { id: channel.id, name: channel.name, selectable: Boolean(actual & PermissionFlagsBits.Administrator) || (actual & required) === required };
    }),
  };
}

module.exports = { discordOptions, safeManagedRole };
