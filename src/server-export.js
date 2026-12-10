// Two files made from a server. A backup holds the signed records themselves: restoring publishes them again, nothing
// is signed anew, and the policy engine judges them as it did before. A template holds the shape only, with no key,
// event or person in it, and whoever makes a server from it signs every record. Neither holds messages, files,
// private channels or their keys, anyone's secret key or an invite code. Design: zellous docs/notes/server-export.md.
import { dtag, parseDtag, replaceableTs } from './dtag.js';
import { requests } from './policy/store.js';
import { newer, ownerOf } from './policy/resolve.js';
import { readAll } from './policy/paging.js';
import { threadFilter, threadTag } from './channel-threads.js';
import { BITS, BUILTIN_ROLES, BRIDGE, EVERYONE, cleanBits } from './policy/bits.js';
import { automodFrom } from './policy/automod.js';
import { SLOWMODE_MAX_S } from './policy/slowmode.js';

export const BACKUP_FORMAT = 'zellous-server-backup';
export const TEMPLATE_FORMAT = 'zellous-server-template';
const BACKUP_BYTES = 5 * 1024 * 1024;
const BACKUP_EVENTS = 5000;
const TEMPLATE_BYTES = 200 * 1024;
const LIMITS = { categories: 50, channels: 200, roles: 50, overrides: 500, pages: 20 };
const SERVER_KIND = 34550;
const KEPT = new Set(['channels', 'channels-bridge', 'settings', 'roles', 'role', 'member', 'override', 'rules', 'page', 'thread', 'thread-mod', 'ban', 'unban', 'timeout', 'srvkick', 'modnick', 'vmod', 'mute', 'bot', 'store', 'admit']);
// Who holds which role. A restore leaves these out unless asked: a grant withdrawn since the file was saved, whose
// withdrawal every relay has lost, would come back.
export const GRANTS = new Set(['roles', 'member']);
const CHANNEL_TYPES = ['text', 'announcement', 'voice', 'stage', 'threaded', 'forum', 'page', 'rules'];
const ROLE_ID = /^[a-z0-9-]{1,32}$/;
const HEX64 = /^[0-9a-f]{64}$/;

const tagOf = (event, name) => (event.tags || []).find((t) => t[0] === name)?.[1];
const bytes = (text) => new TextEncoder().encode(text).length;
const parsed = (text) => { try { return JSON.parse(text); } catch { return null; } };
const addressOf = (event) => event.kind + '|' + event.pubkey + '|' + (tagOf(event, 'd') || '');
const dtagOfServer = (serverId) => serverId.slice(serverId.indexOf(':') + 1);

// The record's namespace if it is one a backup of this server may hold, else null.
export const recordOf = (serverId, event) => {
  if (!event || !Array.isArray(event.tags)) return null;
  if (event.kind === SERVER_KIND) return event.pubkey === ownerOf(serverId) && tagOf(event, 'd') === dtagOfServer(serverId) && tagOf(event, 'deleted') !== '1' ? 'server' : null;
  if (event.kind !== 30078) return null;
  const d = tagOf(event, 'd');
  const ns = parseDtag(d)?.ns;
  if (!ns || !KEPT.has(ns)) return null;
  const head = dtag(ns, serverId);
  const scope = tagOf(event, 's');
  const mine = d === head || d.startsWith(head + ':') || (scope === serverId) || tagOf(event, 't') === threadTag(serverId);
  if (!mine || (scope !== undefined && scope !== serverId)) return null;
  // An admission record made by using an invite carries the code.
  if (ns === 'admit' && parsed(event.content)?.invite !== undefined) return null;
  return ns;
};

const newestPerAddress = (events) => {
  const held = new Map();
  for (const event of events) { const at = addressOf(event); if (!held.has(at) || newer(event, held.get(at))) held.set(at, event); }
  return held;
};

const reachable = (pool) => [...(pool.relays?.values?.() || [])].some((r) => r.ws?.readyState === 1);

export const createServerExport = ({ pool, auth, policy, servers, channels, roles, invites, pages, wait = (ms) => new Promise((r) => setTimeout(r, ms)) }) => {
  const readEach = async (filters) => {
    if (!reachable(pool)) throw new Error('No relay is connected, so nothing can be read');
    return (await Promise.all(filters.map((filter) => readAll(pool, filter)))).flat();
  };

  const collect = async (serverId) => {
    const owner = ownerOf(serverId);
    const first = await readEach([
      { kinds: [SERVER_KIND], authors: [owner], '#d': [dtagOfServer(serverId)] },
      { kinds: [30078], authors: [owner], limit: 500 },
      threadFilter(serverId),
    ]);
    for (const event of first) policy.ingest(serverId, event);
    const { owner: ours, others } = requests(serverId, policy.state(serverId));
    const all = first.concat(await readEach([...ours, ...others]));
    const kept = all.filter((e) => recordOf(serverId, e) && pool.verifyEvent(e));
    return [...newestPerAddress(kept).values()].sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : 1));
  };

  const backup = async (serverId) => {
    const events = await collect(serverId);
    if (!events.length) throw new Error('The relays returned no record of this server');
    return JSON.stringify({ format: BACKUP_FORMAT, v: 1, server: serverId, savedAt: Math.floor(Date.now() / 1000), events }, null, 1);
  };

  const parseBackup = (text, serverId) => {
    if (bytes(text) > BACKUP_BYTES) throw new Error('This file is too large to be a backup');
    const file = parsed(text);
    if (!file || file.format !== BACKUP_FORMAT || file.v !== 1 || !Array.isArray(file.events)) throw new Error('This is not a server backup');
    if (file.server !== serverId) throw new Error('This backup is of another server');
    if (file.events.length > BACKUP_EVENTS) throw new Error('This backup holds too many records');
    for (const event of file.events) {
      if (!recordOf(serverId, event)) throw new Error('The file holds a record that is not part of this server');
      // A copy, so that no mark left on the object by an earlier check is taken for a signature.
      const { id, pubkey, sig, kind, tags, content, created_at } = event;
      if (!pool.verifyEvent({ id, pubkey, sig, kind, tags, content, created_at })) throw new Error('A record in this file was changed: its signature does not match');
    }
    return { savedAt: Number(file.savedAt) || 0, events: file.events };
  };

  // What a restore would publish: every record for which no relay holds a newer one, or the same one.
  const plan = async (serverId, records, { grants = false } = {}) => {
    if (servers?.isDeleted?.(serverId)) throw new Error('This server was deleted by its owner and stays deleted');
    const wanted = records.filter((e) => grants || !GRANTS.has(recordOf(serverId, e)));
    const questions = new Map();
    for (const event of wanted) {
      const key = event.kind + '|' + event.pubkey;
      (questions.get(key) || questions.set(key, { kinds: [event.kind], authors: [event.pubkey], ds: new Set() }).get(key)).ds.add(tagOf(event, 'd'));
    }
    const filters = [];
    for (const { kinds, authors, ds } of questions.values()) {
      const list = [...ds];
      for (let i = 0; i < list.length; i += 100) filters.push({ kinds, authors, '#d': list.slice(i, i + 100), limit: 500 });
    }
    const held = newestPerAddress((await readEach(filters)).filter((e) => pool.verifyEvent(e)));
    const out = { publish: [], older: [], present: [], skippedGrants: records.length - wanted.length };
    for (const event of wanted) {
      const there = held.get(addressOf(event));
      if (!there || newer(event, there)) out.publish.push(event);
      else if (there.id === event.id) out.present.push(event);
      else out.older.push(event);
    }
    return out;
  };

  const restore = async (records, { onProgress = null, signal = null, gapMs = 250 } = {}) => {
    const done = { published: 0, refused: 0, stopped: false };
    for (const event of records) {
      if (signal?.aborted) { done.stopped = true; break; }
      if (await pool.publishAndWait(event)) done.published += 1; else done.refused += 1;
      onProgress?.(done.published + done.refused, records.length);
      await wait(gapMs);
    }
    return done;
  };

  const template = (serverId, { name = '' } = {}) => {
    if (channels.serverId !== serverId) throw new Error('Open the server first');
    const state = policy.state(serverId);
    const listed = channels.channels.filter((c) => CHANNEL_TYPES.includes(c.type) && !c.bridged && !c.createdBy && !c.parentChannelId);
    const categoryKey = new Map(channels.categories.map((c, i) => [c.id, 'cat' + (i + 1)]));
    const channelKey = new Map(listed.map((c, i) => [c.id, 'ch' + (i + 1)]));
    const custom = [...state.roles.values()].filter((r) => r.id !== BRIDGE && r.id !== EVERYONE && (r.by || !BUILTIN_ROLES[r.id]));
    const roleKeys = new Set([EVERYONE, ...custom.map((r) => r.id), ...Object.keys(BUILTIN_ROLES).filter((id) => id !== BRIDGE)]);
    const overrides = [];
    for (const [key, o] of state.overrides) {
      const at = key.lastIndexOf(':');
      const channel = channelKey.get(key.slice(0, at)); const role = key.slice(at + 1);
      if (channel && roleKeys.has(role)) overrides.push({ channel, role, allow: cleanBits([...(o.allow || [])]), deny: cleanBits([...(o.deny || [])]) });
    }
    const automod = state.rules?.automod;
    return JSON.stringify({
      format: TEMPLATE_FORMAT, v: 1, name: String(name).slice(0, 40),
      categories: channels.categories.map((c) => ({ key: categoryKey.get(c.id), name: String(c.name || '').slice(0, 40) })),
      channels: listed.map((c) => ({
        key: channelKey.get(c.id), name: String(c.name || '').slice(0, 40), type: c.type, category: categoryKey.get(c.categoryId) || null,
        ...(c.topic ? { topic: String(c.topic).slice(0, 200) } : {}), ...(c.voiceMode ? { voiceMode: c.voiceMode } : {}), ...(c.restricted ? { restricted: true } : {}),
        ...(state.rules?.slowmode?.get?.(c.id) ? { slowmode: state.rules.slowmode.get(c.id).seconds } : {}),
      })),
      everyone: [...state.roles.get(EVERYONE).allow],
      roles: custom.map((r) => ({ key: r.id, name: r.name, color: r.color || '', position: r.position, allow: [...r.allow] })),
      overrides,
      verification: state.rules?.verification || 0,
      screening: !!state.rules?.screening,
      automod: automod ? { words: automod.words, links: automod.links, burst: automod.burst, raid: automod.raid, action: automod.action } : null,
      pages: (pages?.getPages?.(serverId) || []).slice(0, LIMITS.pages).map((p) => ({ slug: p.slug, title: p.title, html: p.html })),
    }, null, 1);
  };

  return { collect, backup, parseBackup, plan, restore, template, parseTemplate, applyTemplate: (t, options) => applyTemplate({ servers, channels, roles, invites, pages, wait }, t, options) };
};

const only = (object, fields, what) => {
  if (!object || typeof object !== 'object' || Array.isArray(object)) throw new Error('The template has a broken ' + what);
  for (const key of Object.keys(object)) if (!fields.includes(key)) throw new Error('The template has an unknown field in a ' + what + ': ' + key.slice(0, 40));
  return object;
};
const list = (value, max, what) => {
  if (!Array.isArray(value)) throw new Error('The template has no list of ' + what);
  if (value.length > max) throw new Error('The template has too many ' + what);
  return value;
};
const text = (value, max, what) => {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error('The template has a bad ' + what);
  return value;
};
const bits = (value) => {
  if (!Array.isArray(value)) throw new Error('The template has a bad permission list');
  for (const b of value) if (!BITS.includes(b) || b.startsWith('bridge-') || b === 'publish-bridge-state') throw new Error('The template names a permission that does not exist or cannot be given: ' + String(b).slice(0, 40));
  return [...new Set(value)];
};

export const parseTemplate = (source) => {
  if (bytes(source) > TEMPLATE_BYTES) throw new Error('This file is too large to be a template');
  const file = parsed(source);
  if (!file || file.format !== TEMPLATE_FORMAT || file.v !== 1) throw new Error('This is not a server template');
  only(file, ['format', 'v', 'name', 'categories', 'channels', 'everyone', 'roles', 'overrides', 'verification', 'screening', 'automod', 'pages'], 'template');
  const categories = list(file.categories, LIMITS.categories, 'categories').map((c) => { only(c, ['key', 'name'], 'category'); return { key: text(c.key, 40, 'category key'), name: text(c.name, 40, 'category name') }; });
  const catKeys = new Set(categories.map((c) => c.key));
  const channels = list(file.channels, LIMITS.channels, 'channels').map((c) => {
    only(c, ['key', 'name', 'type', 'category', 'topic', 'voiceMode', 'restricted', 'slowmode'], 'channel');
    if (!CHANNEL_TYPES.includes(c.type)) throw new Error('The template has a channel of an unknown type');
    if (c.category !== null && !catKeys.has(c.category)) throw new Error('The template puts a channel in a category it does not have');
    if (c.voiceMode !== undefined && !['ptt', 'realtime'].includes(c.voiceMode)) throw new Error('The template has a bad voice mode');
    const slowmode = Math.floor(Number(c.slowmode) || 0);
    if (slowmode < 0 || slowmode > SLOWMODE_MAX_S) throw new Error('The template has a bad slowmode');
    return { key: text(c.key, 40, 'channel key'), name: text(c.name, 40, 'channel name'), type: c.type, category: c.category, topic: c.topic ? text(c.topic, 200, 'topic') : '', voiceMode: c.voiceMode || '', restricted: c.restricted === true, slowmode };
  });
  if (!channels.length) throw new Error('The template has no channels');
  const roles = list(file.roles, LIMITS.roles, 'roles').map((r) => {
    only(r, ['key', 'name', 'color', 'position', 'allow'], 'role');
    if (!ROLE_ID.test(r.key) || r.key === BRIDGE || r.key === EVERYONE) throw new Error('The template has a role it may not set');
    const position = Math.floor(Number(r.position));
    if (!(position > 0 && position < 1000)) throw new Error('The template has a bad role rank');
    return { key: r.key, name: text(r.name, 40, 'role name'), color: /^#[0-9a-f]{6}$/i.test(r.color) ? r.color : '', position, allow: bits(r.allow) };
  });
  const roleKeys = new Set([EVERYONE, ...Object.keys(BUILTIN_ROLES).filter((id) => id !== BRIDGE), ...roles.map((r) => r.key)]);
  const channelKeys = new Set(channels.map((c) => c.key));
  const overrides = list(file.overrides, LIMITS.overrides, 'channel permissions').map((o) => {
    only(o, ['channel', 'role', 'allow', 'deny'], 'channel permission');
    if (!channelKeys.has(o.channel) || !roleKeys.has(o.role) || HEX64.test(o.role)) throw new Error('The template has a channel permission for a channel or role it does not have');
    return { channel: o.channel, role: o.role, allow: bits(o.allow), deny: bits(o.deny) };
  });
  let automod = null;
  if (file.automod) {
    only(file.automod, ['words', 'links', 'burst', 'raid', 'action'], 'auto moderation setting');
    automod = automodFrom({ automod: file.automod }, 1);
    if (automod) delete automod.since;
  }
  const pages = list(file.pages || [], LIMITS.pages, 'pages').map((p) => { only(p, ['slug', 'title', 'html'], 'page'); return { slug: text(p.slug, 60, 'page address').replace(/[^a-z0-9-]/gi, '-'), title: text(p.title, 80, 'page title'), html: String(p.html || '').slice(0, 20000) }; });
  return { name: typeof file.name === 'string' ? file.name.slice(0, 40) : '', categories, channels, everyone: bits(file.everyone), roles, overrides, verification: Math.max(0, Math.min(4, Math.floor(Number(file.verification) || 0))), screening: file.screening === true, automod, pages };
};

// What the template would let everyone do beyond a new server's default; each needs the person's own yes.
export const extraForEveryone = (t) => t.everyone.filter((b) => !BUILTIN_ROLES[EVERYONE].allow.includes(b));

const applyTemplate = async ({ servers, channels, roles, invites, pages, wait }, t, { name, color, allowExtra = false, onProgress = null } = {}) => {
  const step = (what) => onProgress?.(what);
  step('server');
  await servers.create(String(name || t.name || 'New server').slice(0, 40), color);
  const serverId = servers.servers[servers.servers.length - 1].id;
  if (channels.serverId !== serverId) await new Promise((done) => channels.load(serverId, done));
  for (let i = 0; i < 100 && !channels.channels.length; i += 1) await wait(100);
  step('channels');
  const stamp = Date.now().toString(36);
  const categoryId = new Map(t.categories.map((c, i) => [c.key, 'cat-' + stamp + i]));
  const channelId = new Map(t.channels.map((c, i) => [c.key, 'ch-' + stamp + i]));
  await channels.replace(
    t.channels.map((c, i) => ({ id: channelId.get(c.key), name: c.name, type: c.type, categoryId: categoryId.get(c.category) || null, position: i, ...(c.topic ? { topic: c.topic } : {}), ...(c.voiceMode ? { voiceMode: c.voiceMode } : {}), ...(c.restricted ? { restricted: true } : {}) })),
    t.categories.map((c, i) => ({ id: categoryId.get(c.key), name: c.name, position: i })),
  );
  const extra = new Set(extraForEveryone(t));
  const everyone = t.everyone.filter((b) => allowExtra || !extra.has(b));
  const standard = BUILTIN_ROLES[EVERYONE].allow;
  step('roles');
  if (everyone.length !== standard.length || everyone.some((b) => !standard.includes(b))) await invites.setEveryone(serverId, everyone);
  for (const r of t.roles) { await roles.saveRole(serverId, { id: r.key, name: r.name, color: r.color, position: r.position, allow: r.allow }); await wait(150); }
  for (const o of t.overrides) { await roles.setOverride(serverId, channelId.get(o.channel), o.role, { allow: o.allow, deny: o.deny }); await wait(150); }
  step('rules');
  for (const c of t.channels) if (c.slowmode) await invites.setSlowmode(serverId, channelId.get(c.key), c.slowmode);
  if (t.verification) await invites.setVerification(serverId, t.verification);
  if (t.screening) await invites.setScreening(serverId, true);
  if (t.automod) await invites.setAutomod(serverId, t.automod);
  for (const p of t.pages) await pages.publish(serverId, p.slug, p.title, p.html);
  step('done');
  return { serverId, leftOut: allowExtra ? [] : [...extra] };
};
