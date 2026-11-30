import { dtag } from './dtag.js';

export const SOUNDBOARD_KIND = 30078;
export const SCHEMA_VERSION = 1;
export const MAX_CLIP_BYTES = 1024 * 1024;
export const MAX_CLIP_MS = 15000;
export const MAX_CLIPS_PER_MEMBER = 24;
export const MAX_NAME_CHARS = 32;
export const BUILTIN_AUTHOR = 'builtin';
export const ALLOW_KEYWORDS = ['all', 'mods', 'admins'];

export const boardDtag = (serverId) => dtag('soundboard', serverId);
export const hideDtag = (serverId) => dtag('soundboard-hide', serverId);
export const playDtag = (roomId) => dtag('sound', roomId);
export const radioDtag = (roomId) => dtag('radio', roomId);

export const clipKey = (author, id) => author + ':' + id;
export const splitClipKey = (key) => { const i = String(key).indexOf(':'); return i < 0 ? null : { author: key.slice(0, i), id: key.slice(i + 1) }; };

const isHex = (s, n) => typeof s === 'string' && s.length === n && /^[0-9a-f]+$/.test(s);
const isPubkey = (s) => isHex(s, 64);

export const normalizeAllow = (allow) => {
  if (ALLOW_KEYWORDS.includes(allow)) return allow;
  if (Array.isArray(allow)) {
    const list = [...new Set(allow.filter(isPubkey))];
    return list.length ? list : 'admins';
  }
  return 'all';
};

export const cleanName = (name) => String(name == null ? '' : name).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_NAME_CHARS);

export const validUrl = (url) => { try { const u = new URL(url); return u.protocol === 'https:' || u.protocol === 'http:'; } catch { return false; } };

export const normalizeClip = (raw) => {
  if (!raw || typeof raw !== 'object') return null;
  const id = typeof raw.id === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(raw.id) ? raw.id : null;
  const name = cleanName(raw.name);
  const bytes = Number(raw.bytes);
  const durMs = Number(raw.durMs);
  if (!id || !name || !validUrl(raw.url) || !isHex(raw.sha256, 64)) return null;
  if (!(bytes > 0 && bytes <= MAX_CLIP_BYTES) || !(durMs > 0 && durMs <= MAX_CLIP_MS)) return null;
  return { id, name, url: raw.url, sha256: raw.sha256, bytes: Math.floor(bytes), durMs: Math.floor(durMs), order: Number.isFinite(Number(raw.order)) ? Number(raw.order) : 0, allow: normalizeAllow(raw.allow) };
};

export const parseBoardEvent = (event) => {
  let data;
  try { data = JSON.parse(event.content); } catch { return null; }
  if (!data || !Array.isArray(data.clips)) return null;
  const seen = new Set();
  const clips = [];
  for (const raw of data.clips) {
    const clip = normalizeClip(raw);
    if (!clip || seen.has(clip.id)) continue;
    seen.add(clip.id);
    clips.push(clip);
    if (clips.length >= MAX_CLIPS_PER_MEMBER) break;
  }
  clips.sort((a, b) => a.order - b.order);
  return { author: event.pubkey, created: event.created_at, clips };
};

export const buildBoardContent = (clips) => JSON.stringify({ v: SCHEMA_VERSION, clips: clips.map((c, i) => ({ id: c.id, name: cleanName(c.name), url: c.url, sha256: c.sha256, bytes: c.bytes, durMs: c.durMs, order: i, allow: normalizeAllow(c.allow) })) });

export const parseHideEvent = (event) => {
  let data;
  try { data = JSON.parse(event.content); } catch { return null; }
  if (!data || !Array.isArray(data.hidden)) return null;
  return { signer: event.pubkey, created: event.created_at, hidden: data.hidden.filter((k) => typeof k === 'string' && splitClipKey(k)).slice(0, 200) };
};

export const buildHideContent = (keys) => JSON.stringify({ v: SCHEMA_VERSION, hidden: [...new Set(keys)] });

export const parsePlayEvent = (event) => {
  let data;
  try { data = JSON.parse(event.content); } catch { return null; }
  if (!data || typeof data.id !== 'string') return null;
  const author = typeof data.author === 'string' ? data.author : null;
  const sha = typeof data.sha === 'string' ? data.sha : null;
  return { id: data.id, author, sha, by: event.pubkey, at: event.created_at * 1000 };
};

export const buildPlayContent = ({ id, author, sha }) => JSON.stringify({ v: SCHEMA_VERSION, id, author, sha });

export const normalizeRadio = (data) => {
  if (!data || typeof data !== 'object') return null;
  const url = data.url == null || data.url === '' ? '' : (validUrl(data.url) ? String(data.url) : null);
  if (url === null) return null;
  const volume = Number(data.volume);
  return { on: !!data.on, url, name: cleanName(data.name), volume: Number.isFinite(volume) ? Math.min(1, Math.max(0, volume)) : 1 };
};

export const buildRadioContent = (radio) => JSON.stringify({ v: SCHEMA_VERSION, ...normalizeRadio(radio) });

export const roleRank = (role) => ({ owner: 4, admin: 3, moderator: 2, editor: 1 }[role] || 0);

export const mayPlay = ({ allow, author, player, roleOfPlayer }) => {
  if (player === author) return true;
  const rank = roleRank(roleOfPlayer);
  if (allow === 'all') return true;
  if (allow === 'mods') return rank >= 2;
  if (allow === 'admins') return rank >= 3;
  if (Array.isArray(allow)) return allow.includes(player) || rank >= 3;
  return false;
};

export const mayEditBoard = ({ eventPubkey, author }) => eventPubkey === author;
