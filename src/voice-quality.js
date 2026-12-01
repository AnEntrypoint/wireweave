import { roleRank } from './soundboard-schema.js';

export const QUALITY_PREFIX = 'zellous-voice-quality:';
export const qualityDtag = (roomId) => QUALITY_PREFIX + roomId;
export const QUALITY_MIN_KBPS = 8;
export const QUALITY_MAX_KBPS = 510;

export const normalizeQuality = (data) => {
  if (!data || typeof data !== 'object' || data.clear === true) return null;
  const kbps = Math.round(Number(data.bitrateKbps));
  if (!Number.isFinite(kbps)) return null;
  return { bitrateKbps: Math.min(QUALITY_MAX_KBPS, Math.max(QUALITY_MIN_KBPS, kbps)), stereo: data.stereo !== false, fec: data.fec !== false };
};

export const buildQualityContent = (policy, now = Date.now()) => JSON.stringify(policy ? { v: 1, ...normalizeQuality(policy), ts: now } : { v: 1, clear: true, ts: now });

export const mayChangeQuality = (roles, serverId, pubkey) => !!roles && roleRank(roles.getRole(serverId, pubkey)) >= 3;

export const resolveHubConfig = (settings, policy) => policy
  ? { bitrateKbps: policy.bitrateKbps, stereo: policy.stereo, fec: policy.fec, source: 'admin' }
  : { bitrateKbps: settings.hubBitrateKbps, stereo: settings.hubStereo, fec: settings.hubFec, source: 'hub' };

export const mungeRemoteOpus = (sdp, cfg) => {
  if (!sdp || !cfg) return sdp;
  const lines = sdp.split('\r\n');
  const pts = new Set();
  for (const line of lines) { const m = /^a=rtpmap:(\d+)\s+opus\//i.exec(line); if (m) pts.add(m[1]); }
  if (!pts.size) return sdp;
  const want = { maxaveragebitrate: cfg.bitrateKbps * 1000, stereo: cfg.stereo ? 1 : 0, 'sprop-stereo': cfg.stereo ? 1 : 0, useinbandfec: cfg.fec ? 1 : 0 };
  return lines.map((line) => {
    const m = /^a=fmtp:(\d+)\s+(.*)$/.exec(line);
    if (!m || !pts.has(m[1])) return line;
    const params = m[2].split(';').map((p) => p.trim()).filter((p) => p && !Object.keys(want).some((k) => p.toLowerCase().startsWith(k + '=')));
    for (const [k, v] of Object.entries(want)) params.push(k + '=' + v);
    return 'a=fmtp:' + m[1] + ' ' + params.join(';');
  }).join('\r\n');
};
