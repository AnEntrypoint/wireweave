import { dtag } from './dtag.js';

export const GUESTS_KIND = 30078;
export const GUEST_EDGE_KIND = 20043;
export const GUESTS_SCHEMA_VERSION = 1;
export const GUESTS_HEARTBEAT_MS = 45000;
export const GUESTS_STALE_MS = 120000;
export const EDGE_STALE_MS = 4000;
export const EDGE_REPEAT_MS = 3000;
export const EDGE_MAX_PER_SEC = 5;
export const EDGE_COALESCE_MS = 100;
export const EDGE_COALESCE_QUIET_MS = 500;
export const EDGE_COALESCE_MAX_HOLD_MS = 2000;
export const EDGE_MAX_AGE_MS = 30000;
export const EDGE_LAG_TOLERANCE_MS = 1500;
export const EDGE_LAG_WINDOW = 20;
export const MAX_GUESTS = 99;
export const MAX_GUEST_NAME = 64;
const ID_RE = /^[0-9]{1,25}$/;
const ROOM_RE = /^zellous[0-9a-f]{16}$/;
const IMAGE_URL_RE = /^https:\/\/[^\s"'<>]{1,1900}$/;
const clean = (s, max) => String(s == null ? '' : s).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim().slice(0, max);

export const guestsDtag = (roomId) => dtag('voice-guests', roomId);

export const normalizeGuest = (g) => {
  if (!g || typeof g !== 'object') return null;
  const id = String(g.id == null ? '' : g.id);
  if (!ID_RE.test(id)) return null;
  const name = clean(g.name, MAX_GUEST_NAME);
  const avatar = typeof g.avatar === 'string' && IMAGE_URL_RE.test(g.avatar.trim()) ? g.avatar.trim() : '';
  const since = Number(g.since);
  return { id, name: name || 'Discord user', avatar, selfMute: g.selfMute === true, selfDeaf: g.selfDeaf === true, since: Number.isFinite(since) && since > 0 ? Math.floor(since) : 0 };
};

export const parseGuestsContent = (content) => {
  let data; try { data = JSON.parse(content); } catch { return null; }
  if (!data || typeof data !== 'object' || !Array.isArray(data.guests)) return null;
  const seen = new Set(); const guests = [];
  for (const raw of data.guests) {
    const g = normalizeGuest(raw);
    if (!g || seen.has(g.id)) continue;
    seen.add(g.id); guests.push(g);
    if (guests.length >= MAX_GUESTS) break;
  }
  const ts = Number(data.ts);
  return { guests, ts: Number.isFinite(ts) && ts > 0 ? Math.floor(ts) : 0 };
};

export const buildGuestsContent = ({ guests, ts }) => JSON.stringify({ v: GUESTS_SCHEMA_VERSION, ts: ts || Date.now(), guests: (guests || []).map(normalizeGuest).filter(Boolean).slice(0, MAX_GUESTS) });

export const parseEdge = (event) => {
  if (!event || event.kind !== GUEST_EDGE_KIND || !Array.isArray(event.tags)) return null;
  const tag = (k) => (event.tags.find((t) => t[0] === k) || [])[1];
  const roomId = tag('r'); const userId = tag('u'); const s = tag('s');
  if (!ROOM_RE.test(roomId || '') || !ID_RE.test(userId || '') || (s !== '1' && s !== '0')) return null;
  const created = Number(event.created_at) * 1000;
  if (!Number.isFinite(created)) return null;
  const ms = Number(tag('ms'));
  const at = Number.isFinite(ms) && Math.abs(ms - created) < 2000 ? ms : created;
  return { roomId, userId, on: s === '1', at, created };
};

export const buildEdgeTags = (roomId, userId, on, ms = Date.now()) => [['r', roomId], ['u', String(userId)], ['s', on ? '1' : '0'], ['ms', String(Math.floor(ms))]];

export const createGuestStore = () => {
  let roster = { by: null, at: 0, ts: 0, guests: [], eventAt: 0 };
  const edges = new Map();
  const lags = [];
  const reset = () => { roster = { by: null, at: 0, ts: 0, guests: [], eventAt: 0 }; edges.clear(); lags.length = 0; };
  const lateBy = (edge, now, live) => {
    const lag = now - edge.at;
    if (live) { lags.push(lag); if (lags.length > EDGE_LAG_WINDOW) lags.shift(); }
    return Math.max(0, lag - (lags.length ? Math.min(...lags) : 0) - EDGE_LAG_TOLERANCE_MS);
  };
  return {
    setRoster(event, parsed, now) {
      if (event.created_at < roster.eventAt) return false;
      roster = { by: event.pubkey, at: now, ts: Math.max(parsed.ts, event.created_at * 1000), guests: parsed.guests, eventAt: event.created_at };
      const ids = new Set(parsed.guests.map((g) => g.id));
      for (const id of [...edges.keys()]) if (!ids.has(id)) edges.delete(id);
      return true;
    },
    applyEdge(edge, now, { live = true } = {}) {
      if (now - edge.created > EDGE_MAX_AGE_MS) return false;
      if (!roster.guests.some((g) => g.id === edge.userId)) return false;
      const e = edges.get(edge.userId) || { on: false, at: 0, seen: 0, recent: [], applied: -Infinity, pending: null };
      const lastAt = Math.max(e.at, e.pending ? e.pending.at : 0);
      if (edge.at < lastAt) return false;
      const late = lateBy(edge, now, live);
      if (e.applied > -Infinity && edge.at - lastAt < EDGE_COALESCE_MS) {
        const since = e.pending ? e.pending.since : now;
        e.pending = { on: edge.on, at: edge.at, late, since, due: Math.min(now + EDGE_COALESCE_QUIET_MS, since + EDGE_COALESCE_MAX_HOLD_MS) };
        edges.set(edge.userId, e);
        return false;
      }
      e.recent = e.recent.filter((t) => now - t < 1000);
      if (e.recent.length >= EDGE_MAX_PER_SEC) { edges.set(edge.userId, e); return false; }
      e.recent.push(now);
      e.on = edge.on; e.at = edge.at; e.seen = now - late; e.applied = now; e.pending = null;
      edges.set(edge.userId, e);
      return true;
    },
    flush(now) {
      let changed = false;
      for (const e of edges.values()) {
        if (!e.pending || now < e.pending.due) continue;
        if (e.on !== e.pending.on) changed = true;
        e.on = e.pending.on; e.at = e.pending.at; e.seen = now - e.pending.late; e.applied = now; e.pending = null;
      }
      return changed;
    },
    live(now) { return roster.by && now - roster.ts < GUESTS_STALE_MS; },
    signer() { return roster.by; },
    view(now) {
      if (!this.live(now)) return [];
      this.flush(now);
      return roster.guests.map((g) => {
        const e = edges.get(g.id);
        const speaking = !!e && e.on && now - e.seen < EDGE_STALE_MS && !g.selfMute && !g.selfDeaf;
        return { ...g, speaking, via: 'discord' };
      });
    },
    nextExpiry(now) {
      let next = Infinity;
      for (const e of edges.values()) if (e.pending) next = Math.min(next, e.pending.due);
      for (const e of edges.values()) if (e.on && e.seen + EDGE_STALE_MS > now) next = Math.min(next, e.seen + EDGE_STALE_MS);
      if (roster.by) next = Math.min(next, roster.ts + GUESTS_STALE_MS);
      return next === Infinity ? 0 : Math.max(0, next - now);
    },
    reset,
  };
};
