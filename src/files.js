import { dtag, parseDtag, replaceableTs } from './dtag.js';
import { decide } from './policy/decide.js';
import { readAll } from './policy/paging.js';
import { newer } from './policy/resolve.js';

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

export const totalBytes = (files) => files.reduce((sum, file) => sum + file.size + file.versions.reduce((s, v) => s + v.size, 0), 0);

export class Files extends EventTarget {
  isRisky(name, type) { return isRisky(name, type); }
  renderType(name, type) { return renderType(name, type); }

  constructor({ relayPool, auth, policy, bans, media, audit, nostrTools, refused }) {
    super();
    Object.assign(this, { pool: relayPool, auth, policy, bans, media, audit, nostrTools, refusedEvent: refused });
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

  read(serverId, channelId, events) { return readFiles({ events, server: serverId, channel: channelId, ...this._judge(serverId, channelId) }); }

  // Every page of the channel's records, then what arrives while the list is open.
  async open(serverId, channelId) {
    const key = serverId + '|' + channelId;
    if (this.lists.has(key)) return this.lists.get(key);
    const list = { events: new Map(), loaded: false, id: 'files-' + channelId, serverId, channelId };
    this.lists.set(key, list);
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
    if (this.media.sealed?.(serverId, channelId)) return 'private';
    if (this.bans.goodAsOf(serverId) !== null) return 'policy-unreadable';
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
  async restore(file, copy) {
    if (copy.size !== file.size || !(await verifyBytes(await copy.arrayBuffer(), file.sha256))) throw new Error('That is not the same file: its bytes differ from the ones listed');
    return this.media.upload(copy);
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
    this.media._assertMayPost(serverId, channelId);
    const sha256 = await sha256Hex(await file.arrayBuffer());
    const address = url || (publicCopy ? (await this.media.upload(file, { signal, onProgress })).url : null);
    const signed = await this._publish(serverId, channelId, await fileTemplate({ server: serverId, channel: channelId, id: newFileId(), name: file.name, folder, size: file.size, type: file.type, sha256, urls: address ? [address] : [], stores, replaces, addressOk: this.addressOk }));
    this.media.posted?.(serverId, channelId);
    return signed;
  }

  async rename(serverId, channelId, file, name, folder = file.folder) {
    if (file.author !== this.auth.pubkey) throw new Error('files: only whoever added it can rename it');
    return this._publish(serverId, channelId, await fileTemplate({ server: serverId, channel: channelId, id: file.id, name, folder, size: file.size, type: file.type, sha256: file.sha256, urls: file.urls, stores: file.stores, replaces: file.replaces, addressOk: this.addressOk }));
  }

  // Names a store on your own record. A store takes bytes only under a record that already stands.
  async keep(serverId, channelId, file, store) {
    if (file.author !== this.auth.pubkey) throw new Error('files: only whoever added it can have a copy kept');
    return this._publish(serverId, channelId, await fileTemplate({ server: serverId, channel: channelId, id: file.id, name: file.name, folder: file.folder, size: file.size, type: file.type, sha256: file.sha256, urls: file.urls, stores: [store, ...file.stores.filter((s) => s !== store)], replaces: file.replaces, addressOk: this.addressOk }));
  }

  mayRemove(serverId, channelId, file) { return !!this.auth.pubkey && (file.author === this.auth.pubkey || this._judge(serverId, channelId).mayRemove(this.auth.pubkey, file.author)); }

  async remove(serverId, channelId, file) {
    if (!this.mayRemove(serverId, channelId, file)) throw new Error('files: you may not remove this');
    for (const version of [file, ...file.versions]) {
      if (version !== file && !this.mayRemove(serverId, channelId, version)) continue;
      await this._publish(serverId, channelId, await removeTemplate({ server: serverId, channel: channelId, id: version.id, author: version.author }));
    }
    if (file.author !== this.auth.pubkey) await this.audit?.record(serverId, 'file-removed', { subject: file.author, channel: channelId, detail: file.name });
  }

  // The bytes of a listed file, from whichever address still has the right ones.
  async bytes(file, { signal = null } = {}) {
    const failures = [];
    // After the listed addresses, ask every file server for these bytes by their hash: a copy put back lands there.
    const byHash = (this.media.servers || []).map((server) => server.replace(/\/$/, '') + '/' + file.sha256);
    for (const url of new Set([...file.urls, ...byHash])) {
      try {
        const got = await this.media.download(url, { maxBytes: MAX_FILE_BYTES, signal });
        if (await verifyBytes(got.bytes, file.sha256)) return got.bytes;
        failures.push('different');
      } catch (e) { failures.push('gone: ' + e.message); }
    }
    const error = new Error(failures.includes('different') ? 'The server returned different bytes than were shared, so nothing was opened' : 'No server returned the file');
    error.code = failures.includes('different') ? 'different' : 'gone';
    throw error;
  }
}

export const createFiles = (options) => new Files(options);
