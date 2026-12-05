import { dtag, parseDtag } from '../dtag.js';
import { admissionOf } from './admission.js';
import { slowmodeFrom } from './slowmode.js';
import { automodFrom } from './automod.js';
import { BOT_BITS, botsFrom, declaredBots } from './bots.js';
import { storesFrom } from './stores.js';
import { BUILTIN_ROLES, BRIDGE, EVERYONE, OWNER_POSITION, BITS, MODERATION, MAX_ROLES, MAX_MEMBER_ROLES, MAX_CHANNEL_OVERRIDES, FUTURE_SKEW_S, cleanBits } from './bits.js';

export const POLICY_KIND = 30078;
const HEX64 = /^[0-9a-f]{64}$/;
const isKey = (v) => typeof v === 'string' && HEX64.test(v);
const str = (v) => (typeof v === 'string' ? v : '');
const num = (v) => (typeof v === 'number' || typeof v === 'string' ? Number(v) : NaN);
const ROLE_ID = /^[a-z0-9-]{1,32}$/;
const OBJECT_NS = ['role', 'member', 'override', 'rules', 'admit', 'invite-revoke', 'bot', 'store'];

export const ownerOf = (server) => String(server || '').split(':')[0].toLowerCase();

const tagOf = (event, name) => (event.tags || []).find((t) => t[0] === name)?.[1];
const parse = (text) => { try { const v = JSON.parse(text); return v && typeof v === 'object' ? v : null; } catch { return null; } };
export const newer = (a, b) => a.created_at > b.created_at || (a.created_at === b.created_at && a.id < b.id);

const objectKey = (server, event) => {
  const d = tagOf(event, 'd') || '';
  const parsed = parseDtag(d);
  if (!parsed) return null;
  const { ns } = parsed;
  if (ns === 'roles') return d === dtag('roles', server) ? { ns, key: '' } : null;
  const scope = tagOf(event, 's');
  const untagged = scope === undefined && ns in MODERATION && ns !== 'kick' && event.pubkey === ownerOf(server);
  if (scope !== server && !untagged) return null;
  if (ns === 'rules') return d === dtag('rules', server) ? { ns, key: '' } : null;
  if (ns === 'kick') return HEX64.test(parsed.parts.join(':')) ? { ns, key: parsed.parts[0] } : null;
  if (!OBJECT_NS.includes(ns) && !(ns in MODERATION)) return null;
  const head = dtag(ns, server) + ':';
  return d.startsWith(head) ? { ns, key: d.slice(head.length) } : null;
};

export const isPolicyRecord = (server, event) => objectKey(server, event) !== null;

const index = (events, server, now, verify) => {
  const byNs = new Map();
  const limit = Math.floor(now / 1000) + FUTURE_SKEW_S;
  const seen = new Set();
  for (const event of events || []) {
    if (!event || event.kind !== POLICY_KIND || seen.has(event.id) || !HEX64.test(event.pubkey || '')) continue;
    if (!Number.isFinite(event.created_at) || event.created_at > limit) continue;
    const object = objectKey(server, event);
    if (!object || !verify(event)) continue;
    seen.add(event.id);
    const body = parse(event.content) || {};
    const objects = byNs.get(object.ns) || byNs.set(object.ns, new Map()).get(object.ns);
    const authors = objects.get(object.key) || objects.set(object.key, new Map()).get(object.key);
    const prev = authors.get(event.pubkey);
    if (!prev || newer(event, prev.event)) authors.set(event.pubkey, { event, body });
  }
  return byNs;
};

const legacyRoles = (byNs, owner) => {
  const authors = byNs.get('roles')?.get('');
  const base = authors?.get(owner);
  const list = (v) => (Array.isArray(v) ? v.filter(isKey) : []);
  const admins = list(base?.body.admins);
  let latest = base || null;
  if (base) {
    const same = (v) => { const a = list(v); return a.length === admins.length && a.every((p) => admins.includes(p)); };
    for (const [author, entry] of authors) if (admins.includes(author) && same(entry.body.admins) && newer(entry.event, latest.event)) latest = entry;
  }
  const out = new Map();
  const put = (pubkey, role) => { if (!out.has(pubkey) && pubkey !== owner) out.set(pubkey, [role]); };
  for (const p of admins) put(p, 'admin');
  for (const p of list(latest?.body.mods)) put(p, 'moderator');
  for (const p of list(latest?.body.editors)) put(p, 'editor');
  return out;
};

export const createState = (server) => ({
  server, owner: ownerOf(server),
  roles: new Map(Object.values(BUILTIN_ROLES).map((r) => [r.id, r])),
  members: new Map(), overrides: new Map(), rules: { relays: [], verification: 0 },
  banned: new Set(), timeouts: new Map(), muted: new Map(), kickedAt: new Map(), serverKickedAt: new Map(), voiceMods: new Map(), nicks: new Map(),
  admitted: new Map(), actions: [], bots: new Map(), stores: new Map()
});

export const rolesOf = (state, pubkey) => (state.members.get(pubkey) || []).map((id) => state.roles.get(id)).filter(Boolean);

export const positionOf = (state, pubkey) => {
  if (pubkey === state.owner) return OWNER_POSITION;
  return rolesOf(state, pubkey).reduce((top, r) => Math.max(top, r.position), 0);
};

export const bitsOf = (state, pubkey) => {
  if (pubkey === state.owner) return new Set(BITS);
  if (state.bots.has(pubkey)) return new Set(BOT_BITS);
  const held = rolesOf(state, pubkey);
  if (held.some((r) => r.id === BRIDGE)) return new Set(BUILTIN_ROLES.bridge.allow);
  const out = new Set(state.roles.get(EVERYONE).allow);
  for (const r of held) for (const b of r.allow) out.add(b);
  return out;
};

const within = (wanted, held, existing = []) => wanted.every((b) => held.has(b) || existing.includes(b));

const roleFrom = (id, body, entry) => {
  const position = Math.floor(num(body.position));
  if (!ROLE_ID.test(id) || BUILTIN_ROLES[id] || !(position >= 1 && position <= OWNER_POSITION - 1)) return null;
  return { id, name: (str(body.name) || id).slice(0, 40), color: /^#[0-9a-fA-F]{3,8}$/.test(str(body.color)) ? body.color : '', position, allow: cleanBits(body.allow), deleted: body.deleted === true, by: entry.event.pubkey, at: entry.event.created_at };
};

const resolveObjects = (state, byNs, legacy) => {
  const claims = new Map();
  for (const ns of ['role', 'member', 'override']) for (const [key, authors] of byNs.get(ns) || []) for (const [author, entry] of authors) (claims.get(author) || claims.set(author, []).get(author)).push({ ns, key, entry });
  const settled = { role: new Map(), member: new Map(), override: new Map() };
  const rebuild = () => {
    state.roles = new Map(Object.values(BUILTIN_ROLES).map((r) => [r.id, r]));
    for (const { value } of settled.role.values()) if (!value.deleted) state.roles.set(value.id, value);
    state.members = new Map(legacy);
    for (const [pubkey, { value }] of settled.member) state.members.set(pubkey, value);
    state.overrides = new Map([...settled.override].map(([key, { value }]) => [key, value]));
  };
  rebuild();
  const done = new Set();
  for (;;) {
    let author = null;
    let rank = -1;
    for (const candidate of claims.keys()) {
      if (done.has(candidate) || !bitsOf(state, candidate).has('manage-roles')) continue;
      const p = positionOf(state, candidate);
      if (p > rank || (p === rank && candidate < author)) { author = candidate; rank = p; }
    }
    if (!author) return;
    done.add(author);
    const held = bitsOf(state, author);
    const isOwner = author === state.owner;
    const above = { roles: new Map(settled.role), members: new Map(state.members), overrides: new Map(state.overrides) };
    const accepted = [];
    const order = { role: 0, member: 1, override: 2 };
    for (const claim of claims.get(author).sort((a, b) => order[a.ns] - order[b.ns] || (a.key < b.key ? -1 : 1))) {
      const { ns, key, entry } = claim;
      let value = null;
      if (ns === 'role') {
        value = roleFrom(key, entry.body, entry);
        const was = above.roles.get(key)?.value;
        if (!value || value.position >= rank || (was && was.position >= rank) || !within(value.allow, held, was?.allow)) continue;
      } else if (ns === 'member') {
        if (!HEX64.test(key) || key === state.owner) continue;
        const wanted = (Array.isArray(entry.body.roles) ? entry.body.roles : []).filter((id) => typeof id === 'string' && ROLE_ID.test(id) && id !== EVERYONE).slice(0, MAX_MEMBER_ROLES);
        const was = above.members.get(key) || [];
        const rankOf = (ids) => ids.reduce((top, id) => Math.max(top, state.roles.get(id)?.position || 0), 0);
        if (rankOf(was) >= rank || rankOf(wanted) >= rank) continue;
        if (!isOwner && (wanted.includes(BRIDGE) || was.includes(BRIDGE))) continue;
        if (wanted.some((id) => !was.includes(id) && !within(state.roles.get(id)?.allow || [], held))) continue;
        value = wanted.includes(BRIDGE) ? [BRIDGE] : wanted;
      } else {
        const cut = key.lastIndexOf(':');
        if (cut < 1) continue;
        const who = key.slice(cut + 1);
        const targetRank = HEX64.test(who) ? positionOf(state, who) : state.roles.get(who)?.position;
        value = { channel: key.slice(0, cut), who, allow: cleanBits(entry.body.allow), deny: cleanBits(entry.body.deny), by: author, at: entry.event.created_at };
        if (targetRank === undefined || targetRank >= rank || !within(value.allow, held, above.overrides.get(key)?.allow)) continue;
      }
      accepted.push({ ns, key, value, event: entry.event });
      if (ns === 'role') {
        const current = settled.role.get(key);
        if (!current || newer(entry.event, current.event)) { settled.role.set(key, { value, event: entry.event }); rebuild(); }
      }
    }
    for (const claim of accepted) {
      if (claim.ns === 'role') continue;
      const current = settled[claim.ns].get(claim.key);
      if (!current || newer(claim.event, current.event)) settled[claim.ns].set(claim.key, claim);
    }
    rebuild();
  }
};

const applyLimits = (state) => {
  const custom = [...state.roles.values()].filter((r) => !BUILTIN_ROLES[r.id]);
  custom.sort((a, b) => positionOf(state, b.by) - positionOf(state, a.by) || a.at - b.at || (a.id < b.id ? -1 : 1));
  for (const role of custom.slice(MAX_ROLES)) state.roles.delete(role.id);
  const perChannel = new Map();
  const overrides = [...state.overrides].sort(([ka, a], [kb, b]) => positionOf(state, b.by) - positionOf(state, a.by) || a.at - b.at || (ka < kb ? -1 : 1));
  for (const [key, value] of overrides) {
    const n = (perChannel.get(value.channel) || 0) + 1;
    perChannel.set(value.channel, n);
    if (n > MAX_CHANNEL_OVERRIDES) state.overrides.delete(key);
  }
};

const resolveModeration = (state, byNs, now) => {
  const nowSec = Math.floor(now / 1000);
  const latest = new Map();
  for (const [ns, bit] of Object.entries(MODERATION)) for (const [key, authors] of byNs.get(ns) || []) {
    const parts = key.split(':');
    const target = parts[parts.length - 1];
    if (!HEX64.test(target) || target === state.owner) continue;
    for (const [author, { event, body }] of authors) {
      if (author !== state.owner && (!bitsOf(state, author).has(bit) || positionOf(state, author) <= positionOf(state, target))) continue;
      state.actions.push({ type: ns, action: typeof body.action === 'string' ? body.action.slice(0, 20) : ns, target, by: author, at: event.created_at, id: event.id });
      const channel = ns === 'mute' ? str(body.channelId ?? parts.slice(0, -1).join(':')) : '';
      const slot = (ns === 'unban' ? 'ban' : ns) + '|' + channel + '|' + target;
      const prev = latest.get(slot);
      if (!prev || newer(event, prev.event)) latest.set(slot, { ns, target, channel, event, body });
    }
  }
  for (const { ns, target, channel, event, body } of latest.values()) {
    if (ns === 'ban') state.banned.add(target);
    else if (ns === 'timeout' && num(body.expiry) > nowSec) state.timeouts.set(target, num(body.expiry));
    else if (ns === 'mute' && body.action !== 'unmute') (state.muted.get(channel) || state.muted.set(channel, new Map()).get(channel)).set(target, num(body.since) > 0 && num(body.since) < event.created_at ? num(body.since) : event.created_at);
    else if (ns === 'kick') state.kickedAt.set(target, event.created_at);
    else if (ns === 'srvkick') state.serverKickedAt.set(target, event.created_at);
    else if (ns === 'vmod') state.voiceMods.set(target, { mute: body.mute === true, deaf: body.deaf === true, moveTo: typeof body.moveTo === 'string' ? body.moveTo.slice(0, 200) : '', moveAt: Number.isFinite(body.moveAt) ? body.moveAt : 0, at: event.created_at });
    else if (ns === 'modnick') state.nicks.set(target, { nick: str(body.nick).slice(0, 32), at: event.created_at });
  }
  state.actions.sort((a, b) => b.at - a.at || (a.id < b.id ? -1 : 1));
};

export const resolve = ({ events, server, now = Date.now(), verify }) => {
  if (typeof verify !== 'function') throw new Error('policy: verify required');
  const state = createState(server);
  if (!HEX64.test(state.owner)) return state;
  const byNs = index(events, server, now, verify);
  const owned = byNs.get('rules')?.get('')?.get(state.owner);
  const rules = owned?.body;
  state.bots = new Map([...declaredBots(byNs)].filter((key) => key !== state.owner).map((key) => [key, { declared: true, name: 'bot ' + key.slice(0, 6), issuer: null, windows: [], exp: 0, revoked: false }]));
  resolveObjects(state, byNs, legacyRoles(byNs, state.owner));
  for (const key of state.bots.keys()) state.members.delete(key);
  if (rules) {
    if (Array.isArray(rules.everyone)) state.roles.set(EVERYONE, { ...BUILTIN_ROLES.everyone, allow: cleanBits(rules.everyone).filter((b) => !b.startsWith('bridge-') && b !== 'publish-bridge-state') });
    state.rules = { relays: (Array.isArray(rules.relays) ? rules.relays.filter((u) => typeof u === 'string' && u.startsWith('wss://')) : []).slice(0, 8), verification: Math.max(0, Math.min(4, Math.floor(num(rules.verification) || 0))), at: Math.floor(num(rules.everyoneSince) || 0) || owned.event.created_at };
    state.rules.slowmode = slowmodeFrom(rules, owned.event.created_at);
    const automod = automodFrom(rules, owned.event.created_at);
    if (automod) state.rules.automod = automod;
    if (state.rules.verification) state.rules.verificationSince = Math.max(0, Math.floor(num(rules.verificationSince) || 0)) || owned.event.created_at;
    if (rules.screening) state.rules.screening = { since: Math.max(0, Math.floor(num(rules.screening.since) || 0)) || owned.event.created_at };
  }
  applyLimits(state);
  resolveModeration(state, byNs, now);
  state.admitted = admissionOf(state, byNs);
  state.bots = botsFrom(state, byNs, now);
  state.stores = storesFrom(state, byNs, now);
  return state;
};
