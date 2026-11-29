import { STABLE_HUB_HOLD_MS, linkAlive, silenceMs } from './hub-liveness.js';

export const PEER_STALE_MS = 15000;
export const PRESENCE_LAPSE_MS = 10000;
export const HUB_CONTRADICT_MS = 3000;
export const HUB_UNCONNECTED_MS = 4000;

export const buildLiveSet = ({ now, selfPk, selfClaim, selfClass, selfStable, selfJoinTs, seen, hub, suspect, peerOf }) => {
  const live = new Map();
  live.set(selfPk, { claim: selfClaim, cls: selfClass || 0, stable: selfStable, ts: Infinity, joinTs: selfJoinTs || 0 });
  for (const [pk, entry] of seen) {
    const hubLinked = pk === hub && linkAlive(peerOf(pk), now);
    const held = pk === hub && entry.stable && now - entry.at <= STABLE_HUB_HOLD_MS;
    if (now - entry.at > PEER_STALE_MS && !held && !hubLinked) continue;
    const suspectedAt = suspect.get(pk);
    if (suspectedAt && entry.at <= suspectedAt) continue;
    live.set(pk, { claim: entry.claim, cls: entry.cls, stable: !!entry.stable, ts: entry.ts, joinTs: entry.joinTs, lapsed: now - entry.at > PRESENCE_LAPSE_MS && !held && !hubLinked });
  }
  return live;
};

export const ownClaim = ({ hub, selfPk, hubConnected, confirmed }) => {
  if (!hub) return { claim: null, confirmed };
  const nowConfirmed = confirmed || hub === selfPk || hubConnected;
  return { claim: nowConfirmed ? hub : null, confirmed: nowConfirmed };
};

export const pickHub = ({ live, stableBan, now }) => {
  const tally = new Map();
  for (const [, v] of live) if (v.claim && live.has(v.claim) && v.ts >= live.get(v.claim).joinTs) tally.set(v.claim, (tally.get(v.claim) || 0) + 1);
  const stable = [...live].filter(([pk, v]) => v.stable && !v.lapsed && !(stableBan?.get(pk) > now)).map(([pk]) => pk);
  const pool = stable.length ? stable : tally.size ? [...tally.keys()] : [...live.keys()];
  pool.sort((a, b) => ((tally.get(b) || 0) - (tally.get(a) || 0)) || (Number(!!live.get(a).lapsed) - Number(!!live.get(b).lapsed)) || (live.get(b).cls - live.get(a).cls) || (a > b ? -1 : 1));
  return pool[0];
};

export const hubContradicted = ({ live, hub, selfPk, hubConnected, hubLink, hubStable, hubAt, confirmed, now, seenAt }) => {
  if (!hub || hub === selfPk || hubConnected) return false;
  if (hubLink && (hubLink.hbAt || hubLink.netAt) && hubStable && silenceMs(hubLink, now) <= STABLE_HUB_HOLD_MS) return false;
  const elected = now - (hubAt || 0);
  if (elected < HUB_CONTRADICT_MS) return false;
  if (confirmed && elected >= (hubStable ? STABLE_HUB_HOLD_MS : HUB_UNCONNECTED_MS)) return true;
  for (const [pk, v] of live) {
    if (pk === hub || pk === selfPk || !v.claim || v.claim === hub || !live.has(v.claim)) continue;
    if ((seenAt(pk) || 0) > hubAt) return true;
  }
  return false;
};

export const reelectDelayMs = (stable) => (stable ? STABLE_HUB_HOLD_MS : HUB_UNCONNECTED_MS) + 100;

export const holdsDisconnectedHub = ({ stable, connectionState, link, now }) => !!stable && connectionState === 'disconnected' && silenceMs(link, now) <= STABLE_HUB_HOLD_MS;
