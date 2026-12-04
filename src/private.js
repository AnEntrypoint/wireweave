import { decide, deniedSince } from './policy/decide.js';
import { rolesOf, newer } from './policy/resolve.js';
import { BRIDGE } from './policy/bits.js';
import { dtag } from './dtag.js';

// Encrypted private channels (zellous docs/notes/private-channels.md). Pure functions: keys, wraps and messages are
// built here and signed by the caller; nothing here logs or puts a key, a name or a text anywhere but inside a ciphertext.
export const PRIVATE_KIND = 4401;
export const RECORD_KIND = 30078;
export const MANAGE_BIT = 'manage-channel-keys';
export const MAX_RECIPIENTS = 500;
export const ROTATE_AFTER_S = 30 * 24 * 60 * 60;
export const EPOCH_SKEW_S = 120;
const MAX_EARLIER = 200;
const HEX64 = /^[0-9a-f]{64}$/;
const CHANNEL = /^[0-9a-f]{32}$/;

const encoder = new TextEncoder();
const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
const unhex = (text) => Uint8Array.from(text.match(/../g), (pair) => parseInt(pair, 16));
const random = (n) => hex(globalThis.crypto.getRandomValues(new Uint8Array(n)));
const digest = async (text) => hex(new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', encoder.encode(text))));
const mac = async (key, text) => {
  const handle = await globalThis.crypto.subtle.importKey('raw', unhex(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(new Uint8Array(await globalThis.crypto.subtle.sign('HMAC', handle, encoder.encode(text))));
};
const tagOf = (event, name) => (event?.tags || []).find((t) => t[0] === name)?.[1];
const json = (text) => { try { const v = JSON.parse(text); return v && typeof v === 'object' ? v : null; } catch { return null; } };
const seconds = (now) => { if (!Number.isFinite(now)) throw new Error('private: now required, in milliseconds'); return Math.floor(now / 1000); };
const record = (made, tags, body) => ({ kind: RECORD_KIND, created_at: made, tags, content: typeof body === 'string' ? body : JSON.stringify(body) });

export const newChannelId = () => random(16);
export const newEpochKey = () => random(32);
export const commitOf = (key) => digest('zellous-epoch-commit:' + key);
export const messageTag = (key) => mac(key, 'tag');
const epochsTag = (server, channel) => digest('zellous-epochs:' + server + ':' + channel);
const wrapsTag = (server, channel, n) => digest('zellous-keys:' + server + ':' + channel + ':' + n);

// With the secret key at hand, a distributor and a recipient can name their wrap in a way nobody else can, so it is
// found with one decryption. An outside signer cannot do that, and its wraps are found by trying each.
export const localCipher = ({ nostrTools, secretKey }) => {
  const known = new Map();
  const shared = (pubkey) => known.get(pubkey) || known.set(pubkey, nostrTools.nip44.v2.utils.getConversationKey(secretKey, pubkey)).get(pubkey);
  return {
    encrypt: async (pubkey, text) => nostrTools.nip44.v2.encrypt(text, shared(pubkey)),
    decrypt: async (pubkey, text) => nostrTools.nip44.v2.decrypt(text, shared(pubkey)),
    lookup: async (pubkey, text) => (await digest('zellous-key-lookup:' + hex(shared(pubkey)) + ':' + text)).slice(0, 32),
  };
};
const ownName = async (cipher, other, server, channel, n) => (cipher.lookup ? dtag('key', await cipher.lookup(other, server + ':' + channel + ':' + n)) : null);

export const mayManageKeys = (state, pubkey, channel) => decide({ state, subject: pubkey, permission: MANAGE_BIT, channel }).allow;
// The bridge never holds a key, since what it holds could cross to Discord: the engine gives a bridge role holder no
// 'view' anywhere, override or not.
const isBridge = (state, pubkey) => rolesOf(state, pubkey).some((r) => r.id === BRIDGE);
export const mayHold = (state, pubkey, channel) => !state.bots.has(pubkey) && decide({ state, subject: pubkey, permission: 'view', channel }).allow;

export const recipientsFor = ({ state, channel, candidates }) => {
  const list = [...new Set([state.owner, ...candidates])].filter((p) => HEX64.test(p) && mayHold(state, p, channel)).sort();
  if (list.length > MAX_RECIPIENTS) throw new Error('A private channel holds at most ' + MAX_RECIPIENTS + ' people in this version; ' + list.length + ' are allowed in');
  return list;
};

const sealed = (nostrTools, key, value) => nostrTools.nip44.v2.encrypt(JSON.stringify(value), unhex(key));
const opened = (nostrTools, key, text) => { try { return JSON.parse(nostrTools.nip44.v2.decrypt(text, unhex(key))); } catch { return null; } };

export async function epochTemplate({ server, channel, n, key, roster, reason = '', made, nostrTools }) {
  if (!CHANNEL.test(channel) || !Number.isInteger(n) || n < 1 || !HEX64.test(key)) throw new Error('private: not a channel key');
  const body = { n, commit: await commitOf(key), made, recipients: roster.length, reason: String(reason).slice(0, 80), roster: sealed(nostrTools, key, roster) };
  return record(made, [['d', dtag('epoch', server, channel, String(n))], ['t', await epochsTag(server, channel)]], body);
}

export async function wrapTemplate({ server, channel, n, key, recipient, name = '', topic = '', earlier = [], state, cipher, now }) {
  if (!mayHold(state, recipient, channel)) throw new Error(isBridge(state, recipient) ? 'The bridge is never given a channel key' : 'That person may not be in this channel');
  const body = { server, channel, n, key, name, topic, earlier: earlier.slice(-MAX_EARLIER) };
  const own = await ownName(cipher, recipient, server, channel, n);
  // The tags say only which channel epoch the wrap is for, never whom.
  return record(seconds(now), [['d', own || dtag('key', random(16))], ['t', await wrapsTag(server, channel, n)]], await cipher.encrypt(recipient, JSON.stringify(body)));
}

export const epochFilters = async ({ server, channel, distributors }) => [{ kinds: [RECORD_KIND], authors: distributors, '#t': [await epochsTag(server, channel)], limit: 500 }];
export const wrapFilters = async ({ server, channel, n, distributors }) => [{ kinds: [RECORD_KIND], authors: distributors, '#t': [await wrapsTag(server, channel, n)], limit: MAX_RECIPIENTS }];

// Ask for these first; only when they bring nothing are all wraps of the epoch needed.
export async function ownWrapFilters({ server, channel, n, distributors, cipher }) {
  const names = [];
  for (const from of distributors) { const found = await ownName(cipher, from, server, channel, n); if (found) names.push(found); }
  return names.length ? [{ kinds: [RECORD_KIND], authors: distributors, '#d': names }] : [];
}

export async function readEpochs({ events, server, channel, state, verify }) {
  const tag = await epochsTag(server, channel);
  const byN = new Map();
  for (const event of events) {
    if (event.kind !== RECORD_KIND || tagOf(event, 't') !== tag) continue;
    const body = json(event.content);
    if (!body || !Number.isInteger(body.n) || body.n < 1 || tagOf(event, 'd') !== dtag('epoch', server, channel, String(body.n))) continue;
    if (!HEX64.test(body.commit) || !Number.isInteger(body.made) || typeof body.roster !== 'string') continue;
    if (!mayManageKeys(state, event.pubkey, channel) || !verify(event)) continue;
    (byN.get(body.n) || byN.set(body.n, []).get(body.n)).push({ event, body });
  }
  const out = new Map();
  for (const [n, records] of byN) {
    records.sort((a, b) => a.body.made - b.body.made || (a.event.id < b.event.id ? -1 : 1));
    const { commit, made } = records[0].body;
    out.set(n, { n, commit, made, records: records.filter((r) => r.body.commit === commit) });
  }
  return out;
}

export async function openWraps({ events, epochs, server, channel, state, cipher, verify }) {
  const held = new Map();
  const rejected = [];
  const tags = new Map();
  for (const n of epochs.keys()) tags.set(await wrapsTag(server, channel, n), n);
  const take = async (n, key, from) => {
    const epoch = epochs.get(n);
    if (!epoch || !HEX64.test(key)) return false;
    if (await commitOf(key) !== epoch.commit) { rejected.push({ n, from, why: 'split' }); return false; }
    return true;
  };
  const own = new Set();
  for (const event of events) {
    const n = tags.get(tagOf(event, 't'));
    if (n !== undefined && tagOf(event, 'd') === await ownName(cipher, event.pubkey, server, channel, n)) own.add(event);
  }
  for (const event of [...events].sort((a, b) => own.has(b) - own.has(a) || (newer(a, b) ? -1 : 1))) {
    const n = tags.get(tagOf(event, 't'));
    if (n === undefined || held.has(n) || event.kind !== RECORD_KIND) continue;
    if (!mayManageKeys(state, event.pubkey, channel) || !verify(event)) continue;
    let body;
    try { body = json(await cipher.decrypt(event.pubkey, event.content)); } catch { continue; }
    if (!body || body.server !== server || body.channel !== channel || body.n !== n || !await take(n, body.key, event.pubkey)) continue;
    held.set(n, { key: body.key, name: String(body.name || '').slice(0, 100), topic: String(body.topic || '').slice(0, 500) });
    for (const past of Array.isArray(body.earlier) ? body.earlier.slice(-MAX_EARLIER) : []) {
      if (past && !held.has(past.n) && await take(past.n, past.key, event.pubkey)) held.set(past.n, { key: past.key, name: held.get(n).name, topic: held.get(n).topic });
    }
  }
  return { held, rejected };
}

// Who the holders of an epoch's key can see was given it: the union of what every accepted record says.
export const rosterOf = ({ epoch, key, nostrTools }) => [...new Set(epoch.records.flatMap((r) => { const list = opened(nostrTools, key, r.body.roster); return Array.isArray(list) ? list.filter((p) => HEX64.test(p)) : []; }))].sort();

const latestOf = (epochs) => (epochs.size ? epochs.get(Math.max(...epochs.keys())) : null);

export function keyPlan({ epochs, held, state, channel, candidates, nostrTools, now, history = false }) {
  const latest = latestOf(epochs);
  const allowed = recipientsFor({ state, channel, candidates });
  if (!latest) return { rotate: 'first', n: 1, wrap: allowed };
  const mine = held.get(latest.n);
  if (!mine) return { rotate: null, n: latest.n, wrap: [], missing: true };
  const roster = rosterOf({ epoch: latest, key: mine.key, nostrTools });
  const gone = roster.filter((p) => !mayHold(state, p, channel));
  const added = allowed.filter((p) => !roster.includes(p));
  // The current key opens everything posted under it, so a newcomer who is to read nothing earlier gets a new one.
  const reason = gone.length ? 'removed' : seconds(now) - latest.made >= ROTATE_AFTER_S ? 'age' : added.length && !history ? 'joined' : null;
  if (reason) return { rotate: reason, n: latest.n + 1, wrap: allowed };
  return { rotate: null, n: latest.n, wrap: added, roster };
}

export function sendCheck({ epochs, held, state, channel, me, healthy, nostrTools, now }) {
  const no = (why) => ({ ok: false, why, n: null });
  if (!healthy) return no('policy-unreadable');
  if (!decide({ state, subject: me, permission: 'send', channel }).allow || !mayHold(state, me, channel)) return no('not-allowed');
  const latest = latestOf(epochs);
  const mine = latest && held.get(latest.n);
  if (!mine) return no('no-key');
  if (rosterOf({ epoch: latest, key: mine.key, nostrTools }).some((p) => !mayHold(state, p, channel))) return no('waiting-new-keys');
  if (seconds(now) - latest.made >= ROTATE_AFTER_S) return no('waiting-new-keys');
  return { ok: true, why: 'ok', n: latest.n };
}

export async function messageTemplate({ server, channel, n, key, text, reply = null, edit = null, files = null, unfile = null, nostrTools, now }) {
  const body = { server, channel, n, text: String(text), ...(reply ? { reply } : {}), ...(edit ? { edit } : {}), ...(files ? { files } : {}), ...(unfile ? { unfile } : {}) };
  return { kind: PRIVATE_KIND, created_at: seconds(now), tags: [['x', await messageTag(key)]], content: sealed(nostrTools, key, body) };
}

export const messageFilters = async ({ held, limit = 200 }) => (held.size ? [{ kinds: [PRIVATE_KIND], '#x': await Promise.all([...held.values()].map((h) => messageTag(h.key))), limit }] : []);

// The same rule every channel is read by: a ban or time out hides, a mute or a lost permission hides from when it began.
const allowedThen = (state, subject, permission, channel, at) => {
  if (state.banned.has(subject) || state.timeouts.has(subject)) return false;
  const muted = state.muted.get(channel)?.get(subject);
  if (muted !== undefined && at >= muted) return false;
  const since = deniedSince({ state, subject, permission, channel });
  return since === null || at < since;
};

export async function openMessage({ event, epochs, held, server, channel, state, nostrTools, verify }) {
  const no = (why) => ({ ok: false, why });
  if (event.kind !== PRIVATE_KIND || !verify(event)) return no('bad');
  const tag = tagOf(event, 'x');
  let found = null;
  for (const [n, h] of held) if (await messageTag(h.key) === tag) found = { n, key: h.key };
  if (!found) return no('no-key');
  const body = opened(nostrTools, found.key, event.content);
  if (!body) return no('bad');
  // The channel and epoch are inside the ciphertext, so it cannot be replayed into another one.
  if (body.server !== server || body.channel !== channel || body.n !== found.n) return no('replay');
  const epoch = epochs.get(found.n);
  const next = [...epochs.values()].filter((e) => e.n > found.n).sort((a, b) => a.n - b.n)[0];
  if (!epoch || event.created_at < epoch.made - EPOCH_SKEW_S || (next && event.created_at > next.made + EPOCH_SKEW_S)) return no('outside-epoch');
  if (!['view', 'send'].every((p) => allowedThen(state, event.pubkey, p, channel, event.created_at))) return no('not-allowed');
  return { ok: true, n: found.n, body: { text: String(body.text ?? ''), reply: body.reply ?? null, edit: body.edit ?? null, files: body.files ?? null, unfile: body.unfile ?? null } };
}
