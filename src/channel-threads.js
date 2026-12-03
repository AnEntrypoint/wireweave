import { dtag } from './dtag.js';

export const MEMBER_THREAD_PARENTS = new Set(['text', 'threaded']);
export const THREADS_PER_AUTHOR = 25;
export const THREADS_PER_SERVER = 200;
export const THREAD_NAME_MAX = 80;

const ownThreadId = (id, pubkey) => typeof id === 'string' && /^th-[0-9a-f]{16}-[a-z0-9]{4,16}$/.test(id) && id.slice(3, 19) === pubkey.slice(0, 16);
const tagOf = (event, name) => (event.tags || []).find((t) => t[0] === name)?.[1];

export const threadTag = (serverId) => dtag('thread', serverId);

export const newThreadId = (pubkey) => 'th-' + pubkey.slice(0, 16) + '-' + (Date.now().toString(36).slice(-6) + Math.random().toString(36).slice(2, 6));

export const threadFilter = (serverId) => ({ kinds: [30078], '#t': [threadTag(serverId)], limit: 500 });

export const emptyThreadStore = () => ({ threads: new Map(), mods: new Map() });

export const applyThreadEvent = (store, serverId, event) => {
  let data;
  try { data = JSON.parse(event.content); } catch { return false; }
  if (!data || typeof data.id !== 'string') return false;
  const d = tagOf(event, 'd');
  const ts = Number(event.created_at) || 0;
  if (d === dtag('thread', serverId, data.id)) {
    if (!ownThreadId(data.id, event.pubkey)) return false;
    const name = String(data.name || '').trim().slice(0, THREAD_NAME_MAX);
    if (!name || typeof data.parentChannelId !== 'string') return false;
    const prev = store.threads.get(data.id);
    if (prev && prev.ts >= ts) return false;
    store.threads.set(data.id, { id: data.id, name, parentChannelId: data.parentChannelId, createdBy: event.pubkey, createdAt: Number(data.createdAt) || ts, ts });
    return true;
  }
  if (d !== dtag('thread-mod', serverId, data.id)) return false;
  const key = data.id + '|' + event.pubkey;
  const prev = store.mods.get(key);
  if (prev && prev.ts >= ts) return false;
  const name = typeof data.name === 'string' ? data.name.trim().slice(0, THREAD_NAME_MAX) : '';
  store.mods.set(key, { id: data.id, by: event.pubkey, removed: data.removed === true, name, ts });
  return true;
};

export const composeThreads = (base, store, { isStaff, isBanned, isRefused = () => false }) => {
  const modsFor = new Map();
  for (const m of store.mods.values()) { if (!modsFor.has(m.id)) modsFor.set(m.id, []); modsFor.get(m.id).push(m); }
  const allowed = (id, author) => (modsFor.get(id) || []).filter((m) => m.by === author || isStaff(m.by));
  const listed = base.filter((c) => !(c.createdBy && allowed(c.id, c.createdBy).some((m) => m.removed)));
  const byId = new Map(listed.map((c) => [c.id, c]));
  const perAuthor = new Map();
  const extra = [];
  const newest = [...store.threads.values()].sort((a, b) => b.createdAt - a.createdAt);
  for (const t of newest) {
    if (extra.length >= THREADS_PER_SERVER) break;
    if (base.some((c) => c.id === t.id) || isBanned(t.createdBy) || isRefused(t.createdBy, t.parentChannelId, t.createdAt)) continue;
    const parent = byId.get(t.parentChannelId);
    if (!parent || parent.parentChannelId || (!isStaff(t.createdBy) && !MEMBER_THREAD_PARENTS.has(parent.type))) continue;
    const mods = allowed(t.id, t.createdBy);
    if (mods.some((m) => m.removed)) continue;
    const count = perAuthor.get(t.createdBy) || 0;
    if (count >= THREADS_PER_AUTHOR) continue;
    perAuthor.set(t.createdBy, count + 1);
    const renamed = mods.filter((m) => m.name).sort((a, b) => b.ts - a.ts)[0];
    extra.push({ id: t.id, name: renamed ? renamed.name : t.name, type: 'threaded', parentChannelId: t.parentChannelId, categoryId: parent.categoryId, createdBy: t.createdBy, createdAt: t.createdAt, memberThread: true });
  }
  extra.reverse();
  return [...listed, ...extra.map((t, i) => ({ ...t, position: listed.length + i }))];
};
