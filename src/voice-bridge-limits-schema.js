const MAX_AGE_MS = 1500000;

const word = (v) => (typeof v === 'string' && /^[a-z-]{1,60}$/.test(v) ? v : '');
const count = (v) => (Number.isFinite(v) && v > 0 && v < 100000 ? v : null);

export const parseBridgeLimits = (content) => {
  let data;
  try { data = JSON.parse(content); } catch { return null; }
  const zellous = data && data.moderation && data.moderation.zellousUsers;
  if (!data || data.v !== 1 || !zellous) return null;
  const discord = data.discord || {};
  return {
    serverMute: word(zellous.serverMute), serverDeafen: word(zellous.serverDeafen), disconnect: word(zellous.disconnect), move: word(zellous.move),
    bridgeIsHub: !!(data.hub && data.hub.bridgeIsHub),
    sentKbps: count(discord.sentKbps), stereo: discord.stereo === true, packetMs: count(discord.packetMs),
  };
};

export const bridgeLimitsFresh = (createdAtSec, nowMs) => nowMs - createdAtSec * 1000 < MAX_AGE_MS;
