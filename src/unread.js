import { hexChannelId } from './channel-hex.js';
import { dtag } from './dtag.js';
import { normalizeChannelData } from './channels-normalize.js';

const BACKGROUND_DEBOUNCE_MS = 800;
const BACKGROUND_LIMIT = 500;
const UNLISTED_CHANNELS = ['general', 'announcements'];
const ownerOf = (serverId) => String(serverId).split(':')[0].toLowerCase();

const nowSec = () => Math.floor(Date.now() / 1000);
const HISTORY_SEC = 7 * 24 * 3600;
const HISTORY_LIMIT = 500;

const trySetItem = (storage, key, value) => {
  try { storage.setItem(key, value); return true; } catch { return false; }
};

export class Unread extends EventTarget {
  constructor({ relayPool, auth, storage = null }) {
    super();
    if (!relayPool || !auth) throw new Error('Unread: relayPool + auth required');
    this.pool = relayPool;
    this.auth = auth;
    this.storage = storage;
    this.counts = {};
    this.pings = {};
    this.pingTest = null;
    this.seenTest = null;
    this._counted = new Set();
    this.lastRead = {};
    this.boundaries = {};
    this.activeChannelId = null;
    this.serverId = null;
    this.hexToChannel = new Map();
    this._emitTimer = null;
    this._others = [];
    this._otherChannels = new Map();
    this._otherCounts = new Map();
    this._otherHex = new Map();
    this._otherSeen = new Set();
    this._otherKey = '';
    this._otherTimer = null;
    this._sealed = new Map();
    this._load();
  }

  watchServers(serverIds) {
    this._others = [...new Set(serverIds || [])].filter((id) => /^[0-9a-f]{64}:/.test(id));
    this._rewatch();
  }

  _rewatch() {
    const ids = this._others.filter((id) => id !== this.serverId).sort();
    const key = ids.join(',');
    if (key === this._otherKey) return;
    this._otherKey = key;
    this.pool.unsubscribe('unread-others-channels');
    this.pool.unsubscribe('unread-others');
    clearTimeout(this._otherTimer);
    this._otherChannels = new Map();
    this._otherCounts = new Map();
    this._otherHex = new Map();
    this._otherSeen = new Set();
    this._emit();
    if (!ids.length) return;
    const byTag = new Map(ids.map((id) => [dtag('channels', id), id]));
    const stamps = new Map();
    this.pool.subscribe('unread-others-channels',
      [{ kinds: [30078], authors: [...new Set(ids.map(ownerOf))], '#d': [...byTag.keys()] }],
      (event) => {
        const serverId = byTag.get((event.tags || []).find((t) => t[0] === 'd')?.[1]);
        if (!serverId || event.pubkey !== ownerOf(serverId) || event.created_at < (stamps.get(serverId) || 0)) return;
        stamps.set(serverId, event.created_at);
        let data; try { data = JSON.parse(event.content); } catch { return; }
        if (!data || !Array.isArray(data.channels) || !Array.isArray(data.categories)) return;
        const listed = normalizeChannelData(data).channels;
        this.dispatchEvent(new CustomEvent('listed', { detail: { serverId, channels: listed } }));
        this._otherChannels.set(serverId, listed.filter((c) => c && c.id && (!c.restricted || ownerOf(serverId) === this.auth?.pubkey)).map((c) => c.id));
        this._scheduleOthers(ids, key);
      },
      this.pool.eoseFromAll(() => this._scheduleOthers(ids, key), 4000));
  }

  _scheduleOthers(ids, key) {
    clearTimeout(this._otherTimer);
    this._otherTimer = setTimeout(() => { this._subscribeOthers(ids, key); }, BACKGROUND_DEBOUNCE_MS);
  }

  async _subscribeOthers(ids, key) {
    const hexes = new Map();
    let since = nowSec();
    for (const serverId of ids) {
      for (const channelId of this._otherChannels.get(serverId) || UNLISTED_CHANNELS) {
        hexes.set(await hexChannelId(channelId, serverId), { serverId, channelId });
        const read = this._floor(serverId, channelId);
        if (read < since) since = read;
      }
    }
    if (key !== this._otherKey || !hexes.size) return;
    this._otherHex = hexes;
    this._otherCounts = new Map();
    this._otherSeen = new Set();
    this.pool.unsubscribe('unread-others');
    this.pool.subscribe('unread-others', [{ kinds: [42], '#e': [...hexes.keys()], since, limit: BACKGROUND_LIMIT }], (event) => this._onOtherEvent(event));
    for (const held of this._sealed.values()) if (held.serverId !== this.serverId) this._applySealed(held);
    this._emit();
  }

  _onOtherEvent(event) {
    const tags = event.tags || [];
    const at = this._otherHex.get(tags.find((t) => t[0] === 'e')?.[1]);
    if (at) this._countOther(at, event);
  }

  // What a private channel's room has opened, given as messages: no relay filter can count what only the key reads.
  // Held in memory; nothing of them is stored.
  setSealed(serverId, channelId, events) {
    const held = { serverId, channelId, events };
    this._sealed.set(serverId + '|' + channelId, held);
    this._applySealed(held);
  }

  clearSealed() { this._sealed.clear(); }

  _applySealed({ serverId, channelId, events }) {
    const floor = this._floor(serverId, channelId);
    for (const event of events) {
      if (event.created_at <= floor) continue;
      if (serverId === this.serverId) this._count(channelId, event);
      else if (this._others.includes(serverId)) this._countOther({ serverId, channelId }, event);
    }
  }

  _countOther(at, event) {
    const tags = event.tags || [];
    if (event.pubkey === this.auth.pubkey || tags.some((t) => t[0] === 'edit') || this._otherSeen.has(event.id)) return;
    if ((event.created_at || 0) <= this._floor(at.serverId, at.channelId)) return;
    this._otherSeen.add(event.id);
    const key = at.serverId + '|' + at.channelId;
    const entry = this._otherCounts.get(key) || { ...at, unread: 0, pings: 0 };
    entry.unread += 1;
    if (this.pingTest && this.pingTest(event, at)) {
      entry.pings += 1;
      this.dispatchEvent(new CustomEvent('ping', { detail: { ...at, event } }));
    }
    this._otherCounts.set(key, entry);
    this._emit();
  }

  otherCounts() { return [...this._otherCounts.values()].map((e) => ({ ...e })); }

  markServerRead(serverId) {
    if (!serverId) return;
    const now = nowSec();
    if (serverId === this.serverId) { for (const channelId of this.hexToChannel.values()) this.markRead(channelId); return; }
    for (const held of this._sealed.values()) if (held.serverId === serverId) this.lastRead[serverId + '|' + held.channelId] = now;
    for (const at of this._otherHex.values()) if (at.serverId === serverId) this.lastRead[serverId + '|' + at.channelId] = now;
    for (const [key, entry] of this._otherCounts) if (entry.serverId === serverId) this._otherCounts.delete(key);
    this._save();
    this._emit();
  }

  _lk(channelId) { return this.serverId + '|' + channelId; }

  // A channel never read here counts from when this device first saw its server, at most HISTORY_SEC back: a new
  // browser or an import does not pull a week of every channel to show badges that clamp at 99.
  _floor(serverId, channelId) {
    const read = this.lastRead[serverId + '|' + channelId];
    if (read) return read;
    const seenKey = '#seen|' + serverId;
    let seen = this.lastRead[seenKey];
    if (seen === undefined) {
      seen = this.lastRead[seenKey] = nowSec();
      this._save();
    }
    return Math.max(seen, nowSec() - HISTORY_SEC);
  }

  _key() { return 'wireweave.unread.' + (this.auth.pubkey || 'anon'); }

  _load() {
    this.lastRead = {};
    try {
      const raw = this.storage && this.storage.getItem(this._key());
      const parsed = raw ? JSON.parse(raw) : null;
      if (parsed && typeof parsed === 'object') this.lastRead = parsed;
    } catch { this.lastRead = {}; }
    if (!this.lastRead['#v']) {
      for (const k of Object.keys(this.lastRead)) if (!k.startsWith('#')) this.lastRead['#seen|' + k.slice(0, k.lastIndexOf('|'))] = 0;
      this.lastRead['#v'] = 1;
    }
  }

  _save() {
    if (this.storage) trySetItem(this.storage, this._key(), JSON.stringify(this.lastRead));
  }

  _emit() {
    if (this._emitTimer) return;
    this._emitTimer = setTimeout(() => {
      this._emitTimer = null;
      this.dispatchEvent(new CustomEvent('unread', { detail: { counts: this.countsFor() } }));
    }, 120);
  }

  setPingTest(fn) { this.pingTest = typeof fn === 'function' ? fn : null; }

  setSeenTest(fn) { this.seenTest = typeof fn === 'function' ? fn : null; }

  catchUp(channelId) {
    if (!channelId || !this.serverId || !(this.counts[channelId] || this.pings[channelId])) return;
    this.counts[channelId] = 0;
    this.pings[channelId] = 0;
    this.lastRead[this._lk(channelId)] = Math.max(this.lastRead[this._lk(channelId)] || 0, nowSec());
    this._save();
    this._emit();
  }

  countsFor() { return { ...this.counts }; }

  pingsFor() { return { ...this.pings }; }

  countFor(channelId) { return this.counts[channelId] || 0; }

  boundaryFor(channelId) { return this.boundaries[channelId] || null; }

  setActive(channelId) {
    if (channelId && !this.serverId) return;
    if (channelId && channelId !== this.activeChannelId) this.boundaries[channelId] = this.lastRead[this._lk(channelId)] || null;
    this.activeChannelId = channelId || null;
    if (!channelId) return;
    this.counts[channelId] = 0;
    this.pings[channelId] = 0;
    this.lastRead[this._lk(channelId)] = Math.max(this.lastRead[this._lk(channelId)] || 0, nowSec());
    this._save();
    this._emit();
  }

  markRead(channelId) {
    if (!channelId || !this.serverId) return;
    delete this.boundaries[channelId];
    this.counts[channelId] = 0;
    this.pings[channelId] = 0;
    this.lastRead[this._lk(channelId)] = Math.max(this.lastRead[this._lk(channelId)] || 0, nowSec());
    this._save();
    this._emit();
  }

  markUnread(channelId, atSec) {
    if (!channelId || !this.serverId) return;
    const at = Math.max(1, Math.floor(atSec || 0));
    this.lastRead[this._lk(channelId)] = at;
    this.boundaries[channelId] = at;
    this.counts[channelId] = Math.max(1, this.counts[channelId] || 0);
    this._save();
    this._emit();
  }

  async start(serverId, channels = []) {
    if (!serverId) return this.stop();
    const text = (channels || []).filter((c) => c && c.id);
    if (!text.length) return this.stop();
    const startKey = serverId + '|' + text.map((c) => c.id).sort().join(',');
    if (this.serverId === serverId && this._startKey === startKey) return;
    this.stop({ rewatch: false });
    this._startKey = startKey;
    this.serverId = serverId;
    this.counts = {};
    this.pings = {};
    this._counted = new Set();
    this.hexToChannel = new Map();
    const hexes = [];
    for (const c of text) {
      const hex = await hexChannelId(c.id, serverId);
      this.hexToChannel.set(hex, c.id);
      hexes.push(hex);
    }
    const now = nowSec();
    let since = now;
    for (const c of text) {
      const lr = this._floor(serverId, c.id);
      if (lr < since) since = lr;
    }
    this._rewatch();
    this.pool.subscribe('unread-' + serverId,
      [{ kinds: [42], '#e': hexes, since, limit: HISTORY_LIMIT }],
      (event) => this._onEvent(event));
    for (const held of this._sealed.values()) if (held.serverId === serverId) this._applySealed(held);
    this._emit();
  }

  stop({ rewatch = true } = {}) {
    this._startKey = null;
    if (this.serverId) this.pool.unsubscribe('unread-' + this.serverId);
    this.serverId = null;
    this.hexToChannel = new Map();
    if (rewatch) this._rewatch();
  }

  _onEvent(event) {
    const tags = event.tags || [];
    const hex = tags.find((t) => t[0] === 'e')?.[1];
    const channelId = hex && this.hexToChannel.get(hex);
    if (channelId) this._count(channelId, event);
  }

  _count(channelId, event) {
    const tags = event.tags || [];
    if (channelId === this.activeChannelId && (!this.seenTest || this.seenTest())) {
      if ((event.created_at || 0) > (this.lastRead[this._lk(channelId)] || 0)) {
        this.lastRead[this._lk(channelId)] = event.created_at;
        this._save();
      }
      return;
    }
    if ((event.created_at || 0) <= this._floor(this.serverId, channelId)) return;
    if (event.pubkey === this.auth.pubkey || tags.some((t) => t[0] === 'edit')) return;
    if (this._counted.has(event.id)) return;
    if (this.gate?.(this.serverId, channelId, event)) return;
    this._counted.add(event.id);
    this.counts[channelId] = (this.counts[channelId] || 0) + 1;
    if (this.pingTest && this.pingTest(event, { channelId, serverId: this.serverId })) {
      this.pings[channelId] = (this.pings[channelId] || 0) + 1;
      this.dispatchEvent(new CustomEvent('ping', { detail: { channelId, event } }));
    }
    this._emit();
  }
}

export const createUnread = (opts) => new Unread(opts);
