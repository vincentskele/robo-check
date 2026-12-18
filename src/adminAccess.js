const ADMINISTRATOR = 8n;

function hasGuildAdminPermission(guild, member, discordId) {
  if (!guild || !member) return false;
  if (guild.owner_id === discordId) return true;
  const memberRoles = new Set([guild.id, ...(member.roles || [])]);
  return (guild.roles || []).some(role => memberRoles.has(role.id) && (BigInt(role.permissions) & ADMINISTRATOR) !== 0n);
}

function createAdminAccess({ guildId, botToken, allowedIds }) {
  const allowlist = new Set(String(allowedIds || '').split(',').map(id => id.trim()).filter(Boolean));
  const cache = new Map();
  return async discordId => {
    if (!/^\d{17,20}$/.test(discordId)) return false;
    if (allowlist.size) return allowlist.has(discordId);
    if (!guildId || !botToken) return false;
    const cached = cache.get(discordId);
    if (cached && Date.now() < cached.expiresAt) return cached.allowed;
    const options = { headers: { Authorization: `Bot ${botToken}` }, signal: AbortSignal.timeout(10000) };
    const [guildResponse, memberResponse] = await Promise.all([
      fetch(`https://discord.com/api/v10/guilds/${guildId}`, options),
      fetch(`https://discord.com/api/v10/guilds/${guildId}/members/${discordId}`, options),
    ]);
    if (memberResponse.status === 404) return false;
    if (!guildResponse.ok || !memberResponse.ok) throw new Error('Discord could not confirm administrator permissions.');
    const [guild, member] = await Promise.all([guildResponse.json(), memberResponse.json()]);
    const allowed = hasGuildAdminPermission(guild, member, discordId);
    if (cache.size >= 1000) cache.clear();
    cache.set(discordId, { allowed, expiresAt: Date.now() + 30000 });
    return allowed;
  };
}

module.exports = { createAdminAccess, hasGuildAdminPermission };
