const GOOD = { rttMs: 150, lossPct: 2 };
const FAIR = { rttMs: 300, lossPct: 8 };

export const linkLevel = (s) => {
  if (!s || s.rttMs == null) return 'unknown';
  const within = (limit) => s.rttMs <= limit.rttMs && (s.lossPct || 0) <= limit.lossPct;
  return within(GOOD) ? 'good' : within(FAIR) ? 'fair' : 'poor';
};

const history = new WeakMap();

const readPeer = async (pc) => {
  const report = await pc.getStats();
  let rtt = null, received = 0, lost = 0, jitter = null;
  report.forEach((r) => {
    if (r.type === 'candidate-pair' && r.state === 'succeeded' && (r.nominated || r.selected) && r.currentRoundTripTime != null) rtt = r.currentRoundTripTime;
    if (r.type === 'inbound-rtp' && r.kind === 'audio') {
      received += r.packetsReceived || 0;
      lost += Math.max(0, r.packetsLost || 0);
      if (r.jitter != null) jitter = Math.max(jitter || 0, r.jitter);
    }
  });
  const before = history.get(pc) || { received: 0, lost: 0 };
  history.set(pc, { received, lost });
  const got = Math.max(0, received - before.received);
  const missed = Math.max(0, lost - before.lost);
  const stats = { rttMs: rtt == null ? null : Math.round(rtt * 1000), lossPct: got + missed ? Math.round((missed / (got + missed)) * 1000) / 10 : 0, jitterMs: jitter == null ? null : Math.round(jitter * 1000) };
  return { ...stats, level: linkLevel(stats) };
};

export async function readLinkStats(voice) {
  const direct = new Map();
  await Promise.all([...voice.peers].filter(([, p]) => p.pc && p.pc.connectionState === 'connected').map(async ([pk, p]) => {
    try { direct.set(pk, await readPeer(p.pc)); } catch { direct.delete(pk); }
  }));
  const hub = voice.sfu && voice.sfu.hub;
  const viaHub = hub && hub !== voice.auth.pubkey ? direct.get(hub) || null : null;
  const links = {};
  for (const p of voice.getParticipants()) {
    if (p.isLocal || !p.pubkey) continue;
    if (direct.has(p.pubkey)) links[p.pubkey] = direct.get(p.pubkey);
    else if (viaHub) links[p.pubkey] = { ...viaHub, viaHub: true };
  }
  const rank = { unknown: 0, good: 1, fair: 2, poor: 3 };
  const own = viaHub || [...direct.values()].sort((a, b) => rank[b.level] - rank[a.level])[0] || null;
  return { own, links };
}
