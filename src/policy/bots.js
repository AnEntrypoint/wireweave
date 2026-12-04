import { decide, lineOf } from './decide.js';
import { newer, positionOf } from './resolve.js';
import { dtag } from '../dtag.js';
import { skeleton } from '../skeleton.js';

// Bots (zellous docs/notes/bots-and-webhooks.md): a program with its own key that may post, in the channels and for
// the time its grant names. A webhook token is the program's alone and has no field here to travel in.
export const BOT_TAG = 'zellous-bot';
export const BOT_BITS = Object.freeze(['view', 'send']);
export const BOT_DEFAULT_S = 30 * 86400;
export const BOT_MAX_S = 180 * 86400;
export const BOT_PER_MINUTE = 10;
export const BOT_PER_MINUTE_MAX = 60;
export const BOT_CHANNELS = 20;
const BOT_PAST = 20;
const HEX64 = /^[0-9a-f]{64}$/;
const NAME = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,31}$/;
const RESERVED = ['admin', 'moderator', 'owner', 'staff', 'support', 'system', 'official', 'everyone'].map(skeleton);

export const botNameRefusal = (name, taken = []) => {
  if (typeof name !== 'string' || !NAME.test(name) || name !== name.trim()) return 'A bot name is 1 to 32 plain letters, numbers, spaces, dots, dashes or underscores';
  const looks = skeleton(name);
  if (RESERVED.some((word) => looks.includes(word))) return 'That name reads as staff';
  if (taken.some((other) => skeleton(other) === looks)) return 'Someone here already has that name';
  return '';
};

const channelList = (value) => (Array.isArray(value) ? [...new Set(value.filter((c) => typeof c === 'string' && c && c.length <= 200))].slice(0, BOT_CHANNELS) : []);
const rate = (value) => (Number.isInteger(value) && value >= 1 ? Math.min(value, BOT_PER_MINUTE_MAX) : BOT_PER_MINUTE);

const readGrant = (event, body) => {
  if (body.v !== 1 || body.cap !== 'bot') return null;
  const channels = channelList(body.channels);
  if (!channels.length || !Array.isArray(body.scopes) || body.scopes.join() !== 'post') return null;
  if (!Number.isInteger(body.since) || !Number.isInteger(body.exp)) return null;
  const made = event.created_at;
  const since = Math.min(body.since, made);
  if (body.exp > made + BOT_MAX_S + 60) return null;
  const revoked = body.revoked === true;
  const base = { channels, perMinute: rate(body.perMinute), bridge: body.bridge === true, by: event.pubkey, made };
  const past = (Array.isArray(body.past) ? body.past.slice(-BOT_PAST) : [])
    .filter((w) => w && Number.isInteger(w.from) && Number.isInteger(w.to) && w.from < w.to && w.to <= made && w.to - w.from <= BOT_MAX_S)
    .map((w) => ({ ...base, from: w.from, to: w.to, channels: channelList(w.channels) }));
  return { ...base, name: body.name, since, exp: body.exp, revoked, windows: [...past, { ...base, from: since, to: revoked ? Math.min(body.exp, made) : body.exp }] };
};

// The keys that said themselves that they are a bot. Nothing anybody else writes takes that back.
export const declaredBots = (byNs) => new Set([...(byNs.get('bot') || [])].filter(([key, authors]) => HEX64.test(key) && authors.has(key)).map(([key]) => key));

export const botsFrom = (state, byNs, now) => {
  const may = (issuer, channel) => ['cap-host:bot', 'send'].every((permission) => decide({ state, subject: issuer, permission, channel, now }).allow);
  const out = new Map(state.bots);
  for (const [key, authors] of byNs.get('bot') || []) {
    if (!HEX64.test(key) || key === state.owner) continue;
    const grants = [];
    const stops = [];
    for (const [author, { event, body }] of authors) {
      if (author === key || !decide({ state, subject: author, permission: 'cap-host:bot', now }).allow) continue;
      // A key holding a role is a person; only the key's own word makes it a bot.
      if (!out.has(key) && (state.members.get(key) || []).length) continue;
      const grant = readGrant(event, body);
      if (!grant) continue;
      if (grant.revoked) stops.push({ at: event.created_at, by: author, event });
      grants.push({ ...grant, event });
    }
    if (!grants.length && !out.has(key)) continue;
    const kicked = state.serverKickedAt.get(key);
    if (kicked) stops.push({ at: kicked, by: null, event: null });
    const windows = [];
    for (const grant of grants) {
      // A revocation or a kick ends every older grant, and every grant of someone ranking below whoever revoked.
      const ends = stops.filter((s) => s.event !== grant.event && (!s.by ? grant.made <= s.at : s.by !== grant.by && (newer(s.event, grant.event) || positionOf(state, grant.by) < positionOf(state, s.by)))).map((s) => s.at);
      const end = Math.min(Infinity, ...ends);
      for (const w of grant.windows) {
        const channels = w.channels.filter((channel) => may(w.by, channel));
        if (channels.length && w.from < Math.min(w.to, end)) windows.push({ ...w, channels, to: Math.min(w.to, end) });
      }
    }
    const latest = grants.sort((a, b) => (newer(a.event, b.event) ? -1 : 1))[0];
    out.set(key, {
      declared: out.has(key),
      name: latest && !botNameRefusal(latest.name) ? latest.name : 'bot ' + key.slice(0, 6),
      issuer: latest?.by || null,
      windows,
      exp: latest?.exp || 0,
      revoked: !!latest && (latest.revoked || (!!stops.length && !windows.some((w) => w.to > Math.floor(now / 1000)))),
    });
  }
  return out;
};

const covering = (state, key, channel, at) => {
  const line = lineOf(state, channel);
  return (state.bots.get(key)?.windows || []).filter((w) => at >= w.from && at < w.to && line.some((id) => w.channels.includes(id)));
};

// goodAsOf: when the policy relays cannot be read, the time of the last good read; nothing a bot said after it is shown.
export const botAllows = (state, key, channel, atSec, { goodAsOf = null } = {}) => (goodAsOf === null || atSec <= goodAsOf) && covering(state, key, channel, atSec).length > 0;

export const botBridged = (state, key, channel, atSec) => covering(state, key, channel, atSec).some((w) => w.bridge);

// Counted over everything the bot posted, shown or not, so every reader holding the same minute agrees.
export const botHidden = (state, channel, messages, { goodAsOf = null } = {}) => {
  const hidden = new Set();
  if (!state.bots.size) return hidden;
  const recent = new Map();
  const ordered = messages.filter((m) => state.bots.has(m.userId)).sort((a, b) => a.timestamp - b.timestamp || (a.id < b.id ? -1 : 1));
  for (const m of ordered) {
    const at = Math.floor(m.timestamp / 1000);
    const times = (recent.get(m.userId) || []).filter((t) => t > at - 60);
    const grant = covering(state, m.userId, channel, at).sort((a, b) => b.made - a.made)[0];
    if (!botAllows(state, m.userId, channel, at, { goodAsOf })) hidden.add(m.id);
    else if (times.length >= grant.perMinute) hidden.add(m.id);
    recent.set(m.userId, [...times, at]);
  }
  return hidden;
};

const record = (server, bot, body, at) => ({ kind: 30078, created_at: at, tags: [['d', dtag('bot', server, bot)], ['s', server], ['r', bot], ['t', BOT_TAG]], content: JSON.stringify(body) });
const seconds = (now) => { if (!Number.isFinite(now)) throw new Error('bots: now required, in milliseconds'); return Math.floor(now / 1000); };

// Signed by the bot program once it sees its grant.
export const botDeclaration = ({ server, bot, now }) => record(server, bot, { v: 1, cap: 'bot' }, seconds(now));

// previous: the content of the issuer's own earlier record for this key, so what was posted under it stays readable.
export const botGrantTemplate = ({ state, issuer, server, bot, name, channels, perMinute = BOT_PER_MINUTE, lasts = BOT_DEFAULT_S, bridge = false, previous = null, taken = [], nonce, now }) => {
  const at = seconds(now);
  if (!HEX64.test(bot || '') || bot === state.owner || (state.members.get(bot) || []).length) throw new Error('A bot needs a key of its own that holds no role here');
  const refused = botNameRefusal(name, taken);
  if (refused) throw new Error(refused);
  const list = channelList(channels);
  if (!list.length || list.length !== channels.length) throw new Error('Choose 1 to ' + BOT_CHANNELS + ' channels');
  for (const channel of list) if (!['cap-host:bot', 'send'].every((permission) => decide({ state, subject: issuer, permission, channel, now }).allow)) throw new Error('You may not let a bot post in that channel');
  if (!Number.isInteger(perMinute) || perMinute < 1 || perMinute > BOT_PER_MINUTE_MAX) throw new Error('A bot posts 1 to ' + BOT_PER_MINUTE_MAX + ' messages a minute');
  if (!Number.isInteger(lasts) || lasts < 60 || lasts > BOT_MAX_S) throw new Error('A grant lasts at most 180 days');
  const old = previous?.v === 1 ? previous : null;
  const live = old && old.revoked !== true && old.exp > at && old.channels?.join() === list.join();
  const past = old && !live ? [...(old.past || []), { from: old.since, to: Math.min(old.exp, old.revoked ? old.revokedAt || at : at), channels: old.channels }].filter((w) => w.from < w.to) : old?.past || [];
  return record(server, bot, { v: 1, cap: 'bot', name, channels: list, scopes: ['post'], perMinute, since: live ? old.since : at, exp: at + lasts, past: past.slice(-BOT_PAST), bridge: bridge === true, nonce, revoked: false }, at);
};

export const botRevokeTemplate = ({ server, bot, previous, now }) => {
  const at = seconds(now);
  const old = previous?.v === 1 ? previous : { v: 1, cap: 'bot', name: 'bot', channels: ['-'], scopes: ['post'], since: at, exp: at, past: [] };
  return record(server, bot, { ...old, revoked: true, revokedAt: at }, at);
};
