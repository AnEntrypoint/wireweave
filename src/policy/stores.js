import { decide } from './decide.js';
import { newer, positionOf } from './resolve.js';
import { dtag } from '../dtag.js';
import { botNameRefusal } from './bots.js';

// File stores (zellous docs/notes/file-store.md): a program an admin runs that keeps the bytes of shared files. It
// posts nothing and is judged for nothing; its grant says which channels it serves, who may deposit and how much.
export const STORE_TAG = 'zellous-store';
export const STORE_DEFAULT_S = 30 * 86400;
export const STORE_MAX_S = 180 * 86400;
export const STORE_CHANNELS = 20;
export const STORE_TOTAL_MAX = 2 ** 40;
export const STORE_FILE_MAX = 20 * 1024 * 1024;
export const STORE_DEFAULTS = Object.freeze({ total: 1024 ** 3, perFile: STORE_FILE_MAX, perPerson: 100 * 1024 * 1024 });
const LISTED = 32;
const HEX64 = /^[0-9a-f]{64}$/;
const ROLE = /^[a-z0-9-]{1,32}$/;
// The shape of a private channel's id (private.js newChannelId): a store is never given one.
const PRIVATE_ID = /^[0-9a-f]{32}$/;

export const storeNameRefusal = (name, taken = []) => botNameRefusal(name, taken).replace(/^A bot name/, 'A store name');

const count = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;
const channelList = (value) => (Array.isArray(value) ? [...new Set(value.filter((c) => typeof c === 'string' && c && c.length <= 200 && !PRIVATE_ID.test(c)))] : []);
const listOf = (value, shape) => (Array.isArray(value) ? value.filter((v) => typeof v === 'string' && shape.test(v)).slice(0, LISTED) : []);

const terms = (body, made) => {
  if (body.v !== 1 || body.cap !== 'store' || typeof body.revoked !== 'boolean') return null;
  const channels = channelList(body.channels);
  const scopes = Array.isArray(body.scopes) ? body.scopes.join() : '';
  if (!channels.length || channels.length > STORE_CHANNELS || (scopes !== 'read' && scopes !== 'read,deposit')) return null;
  if (!count(body.total, 0, STORE_TOTAL_MAX) || !count(body.perFile, 1, STORE_FILE_MAX) || !count(body.perPerson, 0, STORE_TOTAL_MAX)) return null;
  if (!Number.isInteger(body.exp) || body.exp > made + STORE_MAX_S + 60) return null;
  const who = body.deposit || {};
  return {
    channels, mayDeposit: scopes === 'read,deposit', total: body.total, perFile: body.perFile, perPerson: body.perPerson, since: Number.isInteger(body.since) ? body.since : made, exp: body.exp, revoked: body.revoked,
    deposit: { server: who.server === true, roles: listOf(who.roles, ROLE), users: listOf(who.users, HEX64) },
  };
};

export const storesFrom = (state, byNs, now) => {
  const may = (issuer, channel) => ['cap-host:store', 'view', 'upload'].every((permission) => decide({ state, subject: issuer, permission, channel, now }).allow);
  const out = new Map();
  for (const [key, authors] of byNs.get('store') || []) {
    if (!HEX64.test(key) || key === state.owner || state.bots.has(key) || (state.members.get(key) || []).length) continue;
    const grants = [];
    const stops = [];
    for (const [author, { event, body }] of authors) {
      if (author === key || !decide({ state, subject: author, permission: 'cap-host:store', now }).allow) continue;
      const grant = terms(body, event.created_at);
      if (!grant) continue;
      if (grant.revoked) stops.push({ at: event.created_at, by: author, event });
      grants.push({ ...grant, name: storeNameRefusal(body.name) ? 'store ' + key.slice(0, 6) : body.name, by: author, made: event.created_at, event });
    }
    if (!grants.length) continue;
    const kicked = state.serverKickedAt.get(key);
    if (kicked) stops.push({ at: kicked, by: null, event: null });
    // A revocation or a kick ends every older grant, and every grant of someone ranking below whoever revoked.
    const ended = (grant) => stops.some((s) => s.event !== grant.event && (!s.by ? grant.made <= s.at : newer(s.event, grant.event) || positionOf(state, grant.by) < positionOf(state, s.by)));
    const live = grants.filter((g) => !g.revoked && !ended(g) && !state.banned.has(key))
      .map((g) => ({ ...g, channels: g.channels.filter((channel) => may(g.by, channel)) }))
      .filter((g) => g.channels.length)
      .sort((a, b) => (newer(a.event, b.event) ? -1 : 1));
    const latest = grants.sort((a, b) => (newer(a.event, b.event) ? -1 : 1))[0];
    out.set(key, { name: latest.name, issuer: latest.by, exp: latest.exp, removed: !live.length, grants: live });
  }
  return out;
};

const seconds = (now) => { if (!Number.isFinite(now)) throw new Error('stores: now required, in milliseconds'); return Math.floor(now / 1000); };

// The program passes the admin who paired it and acts on nobody else's grant.
export const storeGrant = (state, key, { issuer = null, now }) => {
  const at = seconds(now);
  return state.stores.get(key)?.grants.find((g) => g.exp > at && (!issuer || g.by === issuer)) || null;
};

export const storeMayServe = (state, key, subject, channel, options) => {
  const grant = storeGrant(state, key, options);
  return !!grant && grant.channels.includes(channel) && decide({ state, subject, permission: 'view', channel, now: options.now }).allow;
};

const named = (grant, state, subject) => grant.deposit.server || grant.deposit.users.includes(subject) || grant.deposit.roles.some((role) => (state.members.get(subject) || []).includes(role));

export const storeMayTake = (state, key, subject, channel, options) => {
  const grant = storeGrant(state, key, options);
  return storeMayServe(state, key, subject, channel, options) && grant.mayDeposit && named(grant, state, subject)
    && ['send', 'upload'].every((permission) => decide({ state, subject, permission, channel, now: options.now }).allow);
};

const record = (server, store, body, at) => ({ kind: 30078, created_at: at, tags: [['d', dtag('store', server, store)], ['s', server], ['r', store], ['t', STORE_TAG]], content: JSON.stringify(body) });

export const storeGrantTemplate = ({ state, issuer, server, store, name, channels, deposits = true, deposit = { server: true }, total = STORE_DEFAULTS.total, perFile = STORE_DEFAULTS.perFile, perPerson = STORE_DEFAULTS.perPerson, lasts = STORE_DEFAULT_S, previous = null, taken = [], now }) => {
  const at = seconds(now);
  if (!HEX64.test(store || '') || store === state.owner || store === issuer || state.bots.has(store) || (state.members.get(store) || []).length) throw new Error('A store needs a key of its own that holds no role here and is no bot');
  const refused = storeNameRefusal(name, taken);
  if (refused) throw new Error(refused);
  const list = channelList(channels);
  if (!list.length || list.length !== channels.length || list.length > STORE_CHANNELS) throw new Error('Choose 1 to ' + STORE_CHANNELS + ' channels; private channels cannot be served');
  for (const channel of list) if (!['cap-host:store', 'view', 'upload'].every((permission) => decide({ state, subject: issuer, permission, channel, now }).allow)) throw new Error('You may not let a store serve that channel');
  if (!count(total, 0, STORE_TOTAL_MAX) || !count(perFile, 1, STORE_FILE_MAX) || !count(perPerson, 0, STORE_TOTAL_MAX)) throw new Error('Those sizes are out of bounds; one file is at most 20 MB');
  if (!Number.isInteger(lasts) || lasts < 60 || lasts > STORE_MAX_S) throw new Error('A grant lasts at most 180 days');
  const live = previous?.v === 1 && previous.revoked !== true && previous.exp > at && Number.isInteger(previous.since);
  return record(server, store, { v: 1, cap: 'store', name, channels: list, scopes: deposits ? ['read', 'deposit'] : ['read'], total, perFile, perPerson, deposit: { server: deposit.server === true, roles: listOf(deposit.roles, ROLE), users: listOf(deposit.users, HEX64) }, since: live ? previous.since : at, exp: at + lasts, revoked: false }, at);
};

export const storeRevokeTemplate = ({ server, store, previous, now }) => {
  const at = seconds(now);
  const old = previous?.v === 1 ? previous : { v: 1, cap: 'store', name: 'store', channels: ['-'], scopes: ['read'], total: 0, perFile: 1, perPerson: 0, deposit: {}, since: at, exp: at };
  return record(server, store, { ...old, revoked: true }, at);
};
