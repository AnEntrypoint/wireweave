import { cleanPicture } from './image-metadata.js';
import { dtag, parseDtag, replaceableTs } from './dtag.js';
import { decide } from './policy/decide.js';
import { readAll } from './policy/paging.js';
import { newer } from './policy/resolve.js';
import { encryptFile, decryptFile } from './dm-file.js';

// Shared files of a channel (zellous docs/notes/shared-files.md): a list of pointers to bytes on file servers.
// The rules are pure functions every reader applies the same way; the class below only asks and signs.
export const FILE_KIND = 30078;
export const MAX_FILE_BYTES = 20 * 1024 * 1024;
const NAME_CAP = 200;
const FOLDER_CAP = 200;
const MAX_URLS = 5;
const MAX_STORES = 4;
const MAX_VERSIONS = 50;
const PAGE = 500;
const HEX32 = /^[0-9a-f]{32}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const HIDDEN = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff\ufff9-\ufffb]/g;
const RUNS = new Set(['exe', 'msi', 'msp', 'scr', 'com', 'bat', 'cmd', 'ps1', 'psm1', 'vbs', 'vbe', 'wsf', 'wsh', 'hta', 'lnk', 'reg', 'cpl', 'dll', 'sys', 'js', 'mjs', 'cjs', 'jse', 'jar', 'class', 'apk', 'aab', 'app', 'dmg', 'pkg', 'command', 'scpt', 'sh', 'bash', 'zsh', 'fish', 'run', 'bin', 'deb', 'rpm', 'appimage', 'py', 'pl', 'rb', 'php', 'html', 'htm', 'xhtml', 'xht', 'shtml', 'svg', 'svgz', 'xml', 'xsl', 'mht', 'mhtml', 'swf', 'iso', 'img', 'vhd', 'docm', 'dotm', 'xlsm', 'xltm', 'pptm', 'ppsm', 'url', 'webloc', 'desktop']);
const RUNS_TYPE = /javascript|ecmascript|html|svg|xml|x-sh|x-msdownload|x-msdos|x-executable|java-archive|vnd\.android|x-apple-diskimage/i;
const PICTURES = { 'image/png': ['png'], 'image/jpeg': ['jpg', 'jpeg'], 'image/gif': ['gif'], 'image/webp': ['webp'] };

const text = (value, cap) => (typeof value === 'string' ? value : '').replace(HIDDEN, '').replace(/\s+/g, ' ').trim().slice(0, cap);
// A name as it will be shown and saved: nothing hidden or turning the text around, and no trailing dots, which some systems drop.
export const cleanName = (name) => text(String(name || '').replace(/[\\/]/g, ' '), NAME_CAP).replace(/[. ]+$/, '') || 'file';
export const cleanFolder = (folder) => String(folder || '').split('/').map((part) => text(part, 60).replace(/^\.+$/, '')).filter(Boolean).join('/').slice(0, FOLDER_CAP);
export const extensionOf = (name) => { const clean = cleanName(name); const dot = clean.lastIndexOf('.'); return dot < 0 ? '' : clean.slice(dot + 1).trim().toLowerCase(); };
// Something a computer may run or a browser may act on when opened: warned about before saving, never opened in the page.
export const isRisky = (name, type) => RUNS.has(extensionOf(name)) || RUNS_TYPE.test(String(type || ''));
// Only these are drawn in the page, and only when name and type agree. SVG is never drawn.
export const renderType = (name, type) => (PICTURES[type]?.includes(extensionOf(name)) ? type : null);

const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
export const sha256Hex = async (bytes) => hex(new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes)));
export const verifyBytes = async (bytes, sha256) => HEX64.test(sha256 || '') && (await sha256Hex(bytes)) === sha256;
export const newFileId = () => hex(globalThis.crypto.getRandomValues(new Uint8Array(16)));
export const filesTag = (server, channel) => sha256Hex(new TextEncoder().encode('zellous-files:' + server + ':' + channel));

const tagOf = (event, name) => (event?.tags || []).find((t) => t[0] === name)?.[1];
const json = (value) => { try { const v = JSON.parse(value); return v && typeof v === 'object' ? v : null; } catch { return null; } };
export const isPublicAddress = (url) => /^https:\/\//.test(url);
const listable = (url, addressOk) => typeof url === 'string' && url.length < 2000 && !/\s/.test(url) && addressOk(url);
const keptBy = (stores) => (Array.isArray(stores) ? [...new Set(stores.filter((key) => HEX64.test(key)))].slice(0, MAX_STORES) : []);

export const fileTemplate = async ({ server, channel, id, name, folder = '', size, type = '', sha256, urls, replaces = null, stores = [], addressOk = isPublicAddress }) => {
  if (!HEX32.test(id) || !HEX64.test(sha256) || !Number.isInteger(size) || size < 0 || size > MAX_FILE_BYTES) throw new Error('files: not a file that can be listed');
  const kept = (urls || []).filter((url) => listable(url, addressOk)).slice(0, MAX_URLS);
  const held = keptBy(stores);
  if (!kept.length && !held.length) throw new Error('files: no address the file can be fetched from');
  const d = dtag('file', server, id);
  return { kind: FILE_KIND, created_at: replaceableTs(d), tags: [['d', d], ['s', server], ['t', await filesTag(server, channel)]], content: JSON.stringify({ v: 1, channel, name: cleanName(name), folder: cleanFolder(folder), size, type: String(type).slice(0, 100), sha256, urls: kept, ...(held.length ? { stores: held } : {}), ...(replaces ? { replaces } : {}) }) };
};

export const removeTemplate = async ({ server, channel, id, author }) => {
  const d = dtag('file-remove', server, id, author);
  return { kind: FILE_KIND, created_at: replaceableTs(d), tags: [['d', d], ['s', server], ['t', await filesTag(server, channel)]], content: JSON.stringify({ v: 1, channel, removed: true }) };
};

const idOf = (event, ns, server) => {
  const d = tagOf(event, 'd') || '';
  const prefix = dtag(ns, server) + ':';
  return parseDtag(d) && d.startsWith(prefix) ? d.slice(prefix.length) : null;
};

// refused(event): the author may not add here at that time. mayRemove(remover, author): may take another's file out.
// goodAsOf: null while most relays answer; otherwise nothing newer from someone who is not staff is listed.
export const readFiles = async ({ events, server, channel, verify, refused, mayRemove, isStaff, goodAsOf = null, addressOk = isPublicAddress }) => {
  const tag = await filesTag(server, channel);
  const records = new Map();
  const removals = new Map();
  for (const event of events) {
    if (event?.kind !== FILE_KIND || tagOf(event, 't') !== tag || tagOf(event, 's') !== server || !verify(event)) continue;
    const body = json(event.content);
    if (!body || body.channel !== channel) continue;
    const removed = idOf(event, 'file-remove', server);
    if (removed) {
      const [id, author] = removed.split(':');
      if (body.removed === true && HEX32.test(id) && HEX64.test(author || '') && (event.pubkey === author || mayRemove(event.pubkey, author))) removals.set(author + ':' + id, event.pubkey);
      continue;
    }
    const id = idOf(event, 'file', server);
    if (!id || !HEX32.test(id) || !HEX64.test(body.sha256 || '') || !Number.isInteger(body.size) || body.size < 0 || body.size > MAX_FILE_BYTES) continue;
    const urls = Array.isArray(body.urls) ? body.urls.filter((url) => listable(url, addressOk)).slice(0, MAX_URLS) : [];
    const stores = keptBy(body.stores);
    if ((!urls.length && !stores.length) || refused(event)) continue;
    if (goodAsOf !== null && event.created_at > goodAsOf && !isStaff(event.pubkey)) continue;
    const key = event.pubkey + ':' + id;
    const held = records.get(key);
    if (held && !newer(event, held.event)) continue;
    records.set(key, { event, key, id, author: event.pubkey, at: event.created_at, name: cleanName(body.name), folder: cleanFolder(body.folder), size: body.size, type: String(body.type || '').slice(0, 100), sha256: body.sha256, urls, stores, replaces: HEX32.test(body.replaces || '') ? body.replaces : null });
  }
  return arrange(records, removals, mayRemove);
};

const arrange = (records, removals, mayRemove) => {
  const live = [...records.values()].filter((file) => !removals.has(file.key)).sort((a, b) => a.at - b.at || (a.key < b.key ? -1 : 1));
  // A later version takes the place of an earlier file only for its author or someone who may remove it.
  const byId = new Map();
  for (const file of live) if (!byId.has(file.id)) byId.set(file.id, file);
  const replacedBy = new Map();
  for (const file of live) {
    const old = file.replaces && byId.get(file.replaces);
    if (!old || old === file || old.at > file.at || (old.author !== file.author && !mayRemove(file.author, old.author))) continue;
    replacedBy.set(old.key, file);
  }
  const versionsOf = (file) => {
    const chain = [];
    let current = file;
    while (current.replaces && chain.length < MAX_VERSIONS) {
      const old = byId.get(current.replaces);
      if (!old || replacedBy.get(old.key) !== current) break;
      chain.push(old);
      current = old;
    }
    return chain;
  };
  return live.filter((file) => !replacedBy.has(file.key)).map((file) => ({ ...file, versions: versionsOf(file) })).reverse();
};

const NONCE = /^[0-9a-f]{24}$/;
// What a file message of a private channel carries: where the encrypted bytes are, the key to them, and what they are.
const privateRecord = (body, addressOk) => {
  if (!body || !HEX32.test(body.id || '') || !HEX64.test(body.sha256 || '') || !HEX64.test(body.key || '') || !HEX64.test(body.x || '') || !NONCE.test(body.nonce || '')) return null;
  if (!Number.isInteger(body.size) || body.size < 0 || body.size > MAX_FILE_BYTES) return null;
  const urls = Array.isArray(body.urls) ? body.urls.filter((url) => listable(url, addressOk)).slice(0, MAX_URLS) : [];
  if (!urls.length) return null;
  return { rev: Number.isInteger(body.rev) && body.rev > 0 && body.rev < 1e6 ? body.rev : 0, id: body.id, name: cleanName(body.name), folder: cleanFolder(body.folder), size: body.size, type: String(body.type || '').slice(0, 100), sha256: body.sha256, urls, stores: [], replaces: HEX32.test(body.replaces || '') ? body.replaces : null, secret: body.key, nonce: body.nonce, x: body.x, sealed: true };
};

// The same rules over the opened messages of a private channel, which have already passed the channel's own reading
// rule. refused(event): the author may not add here at that time.
export const readPrivateFiles = ({ messages, refused, mayRemove, goodAsOf = null, isStaff = () => false, addressOk = isPublicAddress }) => {
  const records = new Map();
  const removals = new Map();
  for (const { event, files, unfile } of messages) {
    if (unfile) {
      const { id, author } = unfile;
      if (HEX32.test(id || '') && HEX64.test(author || '') && (event.pubkey === author || mayRemove(event.pubkey, author))) removals.set(author + ':' + id, event.pubkey);
      continue;
    }
    const body = Array.isArray(files) ? privateRecord(files[0], addressOk) : null;
    if (!body || refused(event)) continue;
    if (goodAsOf !== null && event.created_at > goodAsOf && !isStaff(event.pubkey)) continue;
    const key = event.pubkey + ':' + body.id;
    const held = records.get(key);
    const at = Math.min(held ? held.at : event.created_at, event.created_at);
    // Messages have no replaceable address, and two of one second have no order: a change counts what it followed.
    if (held && (body.rev < held.rev || (body.rev === held.rev && !newer(event, held.event)))) { held.at = at; continue; }
    records.set(key, { ...body, event, key, author: event.pubkey, at });
  }
  return arrange(records, removals, mayRemove);
};

export const totalBytes = (files) => files.reduce((sum, file) => sum + file.size + file.versions.reduce((s, v) => s + v.size, 0), 0);

// What a file server is given of a private file: bytes it cannot read, under a name that says nothing.
const opaque = (bytes) => new File([bytes], 'blob', { type: 'application/octet-stream' });

export class Files extends EventTarget {
  isRisky(name, type) { return isRisky(name, type); }
  renderType(name, type) { return renderType(name, type); }

  constructor({ relayPool, auth, policy, bans, media, audit, nostrTools, refused, room = () => null, gone = async () => () => false }) {
    super();
    Object.assign(this, { pool: relayPool, auth, policy, bans, media, audit, nostrTools, refusedEvent: refused, room, gone });
    this.lists = new Map();
    // A run against a file server on this host replaces this; a record may otherwise point readers only at https.
    this.addressOk = isPublicAddress;
  }

  _judge(serverId, channelId) {
    const state = this.policy.state(serverId);
    const may = (subject, permission, target = null) => decide({ state, subject, permission, channel: channelId, target }).allow;
    return {
      verify: this.nostrTools.verifyEvent,
      refused: (event) => !!this.bans.botOf(serverId, event.pubkey) || this.refusedEvent(serverId, channelId, event) || this.bans.refuses(serverId, channelId, event.pubkey, 'upload', event.created_at),
      mayRemove: (remover, author) => may(remover, 'manage-messages', author),
      isStaff: (pubkey) => pubkey === state.owner || may(pubkey, 'manage-messages'),
      goodAsOf: this.bans.goodAsOf(serverId),
      addressOk: this.addressOk
    };
  }

  // In a private channel the list is read from its opened messages, which are held in memory only; no relay is asked
  // for a file there. room(serverId, channelId): null in any other channel.
  async read(serverId, channelId, events) {
    const room = this.room(serverId, channelId);
    if (!room) return readFiles({ events, server: serverId, channel: channelId, ...this._judge(serverId, channelId) });
    const carrying = room.messages.filter((m) => m.files || m.unfile);
    const isGone = await this.gone(serverId, channelId, carrying.map((m) => m.event));
    return readPrivateFiles({ messages: carrying.filter((m) => !isGone(m.event)), ...this._judge(serverId, channelId) });
  }

  // Every page of the channel's records, then what arrives while the list is open.
  async open(serverId, channelId) {
    const key = serverId + '|' + channelId;
    if (this.lists.has(key)) return this.lists.get(key);
    const list = { events: new Map(), loaded: false, id: 'files-' + channelId, serverId, channelId };
    this.lists.set(key, list);
    const room = this.room(serverId, channelId);
    if (room) {
      list.changed = () => this._changed(serverId, channelId);
      room.addEventListener('changed', list.changed);
      list.room = room;
      room.everything().then(() => { list.loaded = true; list.changed(); }, (error) => { list.failure = error; list.changed(); });
      return list;
    }
    const filter = { kinds: [FILE_KIND], '#t': [await filesTag(serverId, channelId)], limit: PAGE };
    const take = (event) => { if (list.events.has(event.id)) return; list.events.set(event.id, event); this._changed(serverId, channelId); };
    this.pool.subscribe(list.id, [filter], take);
    for (const event of await readAll(this.pool, filter)) take(event);
    list.loaded = true;
    this._changed(serverId, channelId);
    return list;
  }

  close(serverId, channelId) {
    const key = serverId + '|' + channelId;
    const list = this.lists.get(key);
    if (!list) return;
    this.pool.unsubscribe(list.id);
    list.room?.removeEventListener('changed', list.changed);
    this.lists.delete(key);
  }

  async list(serverId, channelId) {
    const list = await this.open(serverId, channelId);
    return this.read(serverId, channelId, [...list.events.values()]);
  }

  _changed(serverId, channelId) { this.dispatchEvent(new CustomEvent('changed', { detail: { serverId, channelId } })); }

  // Why this person cannot add here, or null.
  refusal(serverId, channelId) {
    const me = this.auth.pubkey;
    if (!me) return 'not-signed-in';
    if (this.bans.goodAsOf(serverId) !== null) return 'policy-unreadable';
    const room = this.room(serverId, channelId);
    const keyed = room?.canSend();
    if (keyed && !keyed.ok) return 'private-' + keyed.why;
    const state = this.policy.state(serverId);
    if (state.bots.has(me)) return 'bot';
    for (const permission of ['send', 'upload']) {
      const verdict = decide({ state, subject: me, permission, channel: channelId });
      if (!verdict.allow) return permission === 'upload' && verdict.reason === 'missing-permission' ? 'no-upload' : verdict.reason;
    }
    return this.bans.refuses(serverId, channelId, me, 'upload') ? 'no-upload' : null;
  }

  // The channel's or category's own permissions take Files away from this person: the panel is off for them there.
  switchedOff(serverId, channelId) {
    const state = this.policy.state(serverId);
    const subject = this.auth.pubkey;
    if (!subject || subject === state.owner || state.bots.has(subject)) return false;
    const verdict = (channel) => decide({ state, subject, permission: 'upload', channel });
    return verdict(channelId).reason === 'missing-permission' && verdict(null).allow;
  }

  // What has been added across these channels, as far as this person's own reading rule lists it.
  async serverTotal(serverId, channelIds) {
    channelIds = channelIds.filter((id) => !this.room(serverId, id));
    const tags = new Map();
    for (const channelId of channelIds) tags.set(await filesTag(serverId, channelId), channelId);
    if (!tags.size) return { files: 0, bytes: 0 };
    const events = await readAll(this.pool, { kinds: [FILE_KIND], '#t': [...tags.keys()], limit: PAGE });
    let count = 0;
    let bytes = 0;
    for (const channelId of channelIds) {
      const files = await this.read(serverId, channelId, events);
      count += files.reduce((n, f) => n + 1 + f.versions.length, 0);
      bytes += totalBytes(files);
    }
    return { files: count, bytes };
  }

  // Lists bytes already on a file server, such as an attachment posted in the channel.
  async addFromUrl({ serverId, channelId, url, name, type = '', folder = '' }) {
    const got = await this.media.download(url, { maxBytes: MAX_FILE_BYTES });
    const file = new File([got.bytes], cleanName(name), { type: type || got.type });
    return this.add({ serverId, channelId, file, folder, url });
  }

  // Anyone still holding a copy can put it back: the record names the bytes by their hash, so it stays right.
  // The listed bytes out of a copy someone still has, or a refusal. Nothing is sent anywhere.
  async listedCopy(file, copy) {
    const listed = async (c) => c.size === file.size && verifyBytes(await c.arrayBuffer(), file.sha256);
    // A picture was listed without its details; the copy its owner kept may still have them.
    if (!(await listed(copy))) copy = await cleanPicture(copy).catch(() => copy);
    if (!(await listed(copy))) throw new Error('That is not the same file: its bytes differ from the ones listed');
    return copy;
  }

  async restore(file, copy) {
    copy = await this.listedCopy(file, copy);
    if (!file.secret) return this.media.upload(copy);
    const again = await encryptFile(new Uint8Array(await copy.arrayBuffer()), { key: file.secret, nonce: file.nonce });
    if (again.x !== file.x) throw new Error('That copy cannot be encrypted to the listed bytes');
    return this.media.upload(opaque(again.cipher));
  }

  async _publish(serverId, channelId, template) {
    const signed = await this.media._signPost(serverId, channelId, template);
    const list = this.lists.get(serverId + '|' + channelId);
    if (list) list.events.set(signed.id, signed);
    this.pool.publish(signed);
    this._changed(serverId, channelId);
    return signed;
  }

  // publicCopy: false lists the file with stores only; its bytes then go to nobody until they are deposited.
  async add({ serverId, channelId, file, folder = '', replaces = null, url = null, stores = [], publicCopy = true, signal = null, onProgress = null }) {
    const refusal = this.refusal(serverId, channelId);
    if (refusal) throw new Error('files: you cannot add here (' + refusal + ')');
    if (file.size > MAX_FILE_BYTES) throw new Error('that file is over the ' + MAX_FILE_BYTES / 1048576 + ' MB limit');
    const room = this.room(serverId, channelId);
    this.media._assertMayPost(serverId, channelId, { encrypted: !!room });
    // Bytes already at an address are listed as they are: the record names them by their hash.
    if (!url) file = await this.media.prepare(file);
    if (room) return this._addPrivate({ serverId, channelId, room, file, folder, replaces, signal, onProgress });
    const sha256 = await sha256Hex(await file.arrayBuffer());
    const address = url || (publicCopy ? (await this.media.upload(file, { signal, onProgress })).url : null);
    const signed = await this._publish(serverId, channelId, await fileTemplate({ server: serverId, channel: channelId, id: newFileId(), name: file.name, folder, size: file.size, type: file.type, sha256, urls: address ? [address] : [], stores, replaces, addressOk: this.addressOk }));
    this.media.posted?.(serverId, channelId);
    return signed;
  }

  async _addPrivate({ serverId, channelId, room, file, folder, replaces, signal, onProgress }) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const sealed = await encryptFile(bytes);
    const { url } = await this.media.upload(opaque(sealed.cipher), { signal, onProgress });
    const entry = { id: newFileId(), name: cleanName(file.name), folder: cleanFolder(folder), size: file.size, type: String(file.type).slice(0, 100), sha256: await sha256Hex(bytes), urls: [url], key: sealed.key, nonce: sealed.nonce, x: sealed.x, ...(replaces ? { replaces } : {}) };
    if (!privateRecord(entry, this.addressOk)) throw new Error('files: the file server gave no address the file can be listed under');
    const sent = await this._say(serverId, channelId, room, { files: [entry] });
    this.media.posted?.(serverId, channelId);
    return sent;
  }

  async _say(serverId, channelId, room, body) {
    const sent = await room.send('', { ...body, sign: (template) => this.media._signPost(serverId, channelId, template) });
    if (!sent.ok) throw new Error('files: you cannot add here (private-' + sent.why + ')');
    this._changed(serverId, channelId);
    return sent.event;
  }

  async rename(serverId, channelId, file, name, folder = file.folder) {
    if (file.author !== this.auth.pubkey) throw new Error('files: only whoever added it can rename it');
    const room = this.room(serverId, channelId);
    if (room) {
      const { id, size, type, sha256, urls, secret, nonce, x, replaces } = file;
      return this._say(serverId, channelId, room, { files: [{ id, name: cleanName(name), folder: cleanFolder(folder), size, type, sha256, urls, key: secret, nonce, x, ...(replaces ? { replaces } : {}), rev: (file.rev || 0) + 1, changed: true }] });
    }
    return this._publish(serverId, channelId, await fileTemplate({ server: serverId, channel: channelId, id: file.id, name, folder, size: file.size, type: file.type, sha256: file.sha256, urls: file.urls, stores: file.stores, replaces: file.replaces, addressOk: this.addressOk }));
  }

  // Names a store on your own record. A store takes bytes only under a record that already stands.
  async keep(serverId, channelId, file, store) {
    if (this.room(serverId, channelId)) throw new Error('files: a store is not given files of a private channel');
    if (file.author !== this.auth.pubkey) throw new Error('files: only whoever added it can have a copy kept');
    return this._publish(serverId, channelId, await fileTemplate({ server: serverId, channel: channelId, id: file.id, name: file.name, folder: file.folder, size: file.size, type: file.type, sha256: file.sha256, urls: file.urls, stores: [store, ...file.stores.filter((s) => s !== store)], replaces: file.replaces, addressOk: this.addressOk }));
  }

  mayRemove(serverId, channelId, file) { return !!this.auth.pubkey && (file.author === this.auth.pubkey || this._judge(serverId, channelId).mayRemove(this.auth.pubkey, file.author)); }

  async remove(serverId, channelId, file) {
    if (!this.mayRemove(serverId, channelId, file)) throw new Error('files: you may not remove this');
    for (const version of [file, ...file.versions]) {
      if (version !== file && !this.mayRemove(serverId, channelId, version)) continue;
      const room = this.room(serverId, channelId);
      if (room) await this._say(serverId, channelId, room, { unfile: { id: version.id, author: version.author } });
      else await this._publish(serverId, channelId, await removeTemplate({ server: serverId, channel: channelId, id: version.id, author: version.author }));
    }
    // Those who read the log need not be in a private channel, so it names no file of one.
    if (file.author !== this.auth.pubkey) await this.audit?.record(serverId, 'file-removed', { subject: file.author, channel: channelId, detail: this.room(serverId, channelId) ? '' : file.name });
  }

  // The bytes of a listed file, from whichever address still has the right ones.
  async bytes(file, { signal = null } = {}) {
    const failures = [];
    // After the listed addresses, ask every file server for these bytes by their hash: a copy put back lands there.
    const byHash = (this.media.servers || []).map((server) => server.replace(/\/$/, '') + '/' + (file.x || file.sha256));
    for (const url of new Set([...file.urls, ...byHash])) {
      try {
        const got = await this.media.download(url, { maxBytes: MAX_FILE_BYTES, signal });
        const plain = !file.secret ? got.bytes : await decryptFile(got.bytes, { key: file.secret, nonce: file.nonce, x: file.x }).catch(() => null);
        if (plain && await verifyBytes(plain, file.sha256)) return plain;
        failures.push('different');
      } catch (e) { failures.push('gone: ' + e.message); }
    }
    const error = new Error(failures.includes('different') ? 'The server returned different bytes than were shared, so nothing was opened' : 'No server returned the file');
    error.code = failures.includes('different') ? 'different' : 'gone';
    throw error;
  }
}

export const createFiles = (options) => new Files(options);
