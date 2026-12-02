import { dtag, replaceableTs } from './dtag.js';
import { normalizeChannelData } from './channels-normalize.js';
import { MEMBER_THREAD_PARENTS, THREADS_PER_AUTHOR, THREAD_NAME_MAX, applyThreadEvent, composeThreads, emptyThreadStore, newThreadId, threadFilter, threadTag } from './channel-threads.js';

const CHANNELS_EOSE_WAIT_MS = 4000;
const THREAD_BATCH_MS = 60;

const DEFAULT_CATEGORIES = [
  { id: 'general', name: 'TEXT CHANNELS', position: 0 },
  { id: 'voice', name: 'VOICE CHANNELS', position: 1 }
];

const DEFAULT_CHANNELS = [
  { id: 'general', name: 'general', type: 'text', categoryId: 'general', position: 0 },
  { id: 'announcements', name: 'announcements', type: 'announcement', categoryId: 'general', position: 1 },
  { id: 'general-voice', name: 'General', type: 'voice', categoryId: 'voice', position: 0 }
];

export class Channels extends EventTarget {
  constructor({ relayPool, auth, roles = null, bans = null }) {
    super();
    if (!relayPool || !auth) throw new Error('Channels: relayPool + auth required');
    this.pool = relayPool; this.auth = auth; this.roles = roles; this.bans = bans;
    this._threadStores = new Map();
    this._threadTimer = null;
    this.serverId = ''; this.channels = []; this.categories = [];
    this.loaded = false;
    this._known = new Map();
  }

  isOwner() { return !!(this.auth.pubkey && this.serverId && this.auth.pubkey === this.serverId.split(':')[0].toLowerCase()); }

  _isStaff(pubkey) {
    if (!pubkey || !this.serverId) return false;
    if (pubkey === this.serverId.split(':')[0].toLowerCase()) return true;
    return this.roles?.getRole(this.serverId, pubkey) === 'admin';
  }

  _threads() {
    if (!this._threadStores.has(this.serverId)) this._threadStores.set(this.serverId, emptyThreadStore());
    return this._threadStores.get(this.serverId);
  }

  _base() { return this.channels.filter((c) => !c.memberThread); }

  _compose(base) { return composeThreads(base, this._threads(), { isStaff: (pk) => this._isStaff(pk), isBanned: (pk) => !!this.bans?.isBanned(this.serverId, pk) }); }

  refresh() {
    clearTimeout(this._threadTimer);
    this._threadTimer = null;
    if (!this.serverId || !this.channels.length) return;
    const next = this._compose(this._listed || this._base());
    if (JSON.stringify(next) === JSON.stringify(this.channels)) return;
    this.channels = next;
    this._remember();
    this._emit('updated', { channels: this.channels, categories: this.categories, ...(this.loaded ? {} : { provisional: true }) });
  }

  _scheduleRefresh() { if (!this._threadTimer) this._threadTimer = setTimeout(() => this.refresh(), THREAD_BATCH_MS); }

  canCreateThread(parentId) {
    const me = this.auth.pubkey;
    const parent = this.channels.find((c) => c.id === parentId);
    if (!me || !this.serverId || !parent || parent.parentChannelId) return false;
    if (this.bans && (this.bans.isBanned(this.serverId, me) || this.bans.isTimedOut(this.serverId, me) || this.bans.isMuted(this.serverId, parentId, me))) return false;
    return this._isStaff(me) || MEMBER_THREAD_PARENTS.has(parent.type);
  }

  canModerateThread(id) {
    const me = this.auth.pubkey;
    const c = this.channels.find((x) => x.id === id);
    return !!(me && c && c.createdBy && (c.createdBy === me || this._isStaff(me)));
  }

  async createThread(parentId, name) {
    const parent = this.channels.find((c) => c.id === parentId);
    name = String(name || '').trim().slice(0, THREAD_NAME_MAX);
    if (!name) throw new Error('thread name cannot be empty');
    if (!this.canCreateThread(parentId)) throw new Error('you cannot start a thread in this channel');
    const existing = this.channels.find((c) => c.parentChannelId === parentId && c.name === name);
    if (existing) return existing;
    if (this.isOwner()) return this.create(name, 'threaded', parent.categoryId ?? null, { parentChannelId: parentId });
    const me = this.auth.pubkey;
    if (this.channels.filter((c) => c.memberThread && c.createdBy === me).length >= THREADS_PER_AUTHOR) throw new Error('you already have ' + THREADS_PER_AUTHOR + ' threads in this server, remove one first');
    const serverId = this.serverId;
    const id = newThreadId(me);
    const createdAt = Math.floor(Date.now() / 1000);
    const signed = await this.auth.sign({ kind: 30078, created_at: replaceableTs(), tags: [['d', dtag('thread', serverId, id)], ['t', threadTag(serverId)]], content: JSON.stringify({ id, name, parentChannelId: parentId, createdAt }) });
    if (this.serverId !== serverId) throw new Error('the server changed before the thread was created');
    this.pool.publish(signed);
    applyThreadEvent(this._threads(), serverId, signed);
    this.refresh();
    return this.channels.find((c) => c.id === id) || null;
  }

  async moderateThread(id, { removed, name } = {}) {
    if (!this.canModerateThread(id)) throw new Error('only the thread author, the owner or an admin can change this thread');
    const serverId = this.serverId;
    const prev = this._threads().mods.get(id + '|' + this.auth.pubkey);
    const patch = { id, removed: removed ?? prev?.removed ?? false, name: name ?? prev?.name ?? '' };
    const signed = await this.auth.sign({ kind: 30078, created_at: replaceableTs(), tags: [['d', dtag('thread-mod', serverId, id)], ['t', threadTag(serverId)]], content: JSON.stringify(patch) });
    if (this.serverId !== serverId) throw new Error('the server changed before the thread was changed');
    this.pool.publish(signed);
    applyThreadEvent(this._threads(), serverId, signed);
    this.refresh();
  }

  load(serverId, onReady) {
    if (this.serverId) this.pool.unsubscribe('channels-' + this.serverId);
    this.serverId = serverId;
    const known = this._known.get(serverId);
    clearTimeout(this._threadTimer);
    this._threadTimer = null;
    this._listed = known ? known.listed : null;
    this.channels = known ? known.channels.slice() : [];
    this.categories = known ? known.categories.slice() : [];
    this.loaded = !!known;
    if (known) this._emit('updated', { channels: this.channels, categories: this.categories });
    const ownerPubkey = serverId.split(':')[0].toLowerCase();
    const dTag = dtag('channels', serverId);
    let channelsTs = 0;
    this.pool.subscribe('channels-' + serverId,
      [{ kinds: [30078], authors: [ownerPubkey], '#d': [dTag] }, threadFilter(serverId)],
      (event) => {
        if (event.tags?.some((t) => t[0] === 't' && t[1] === threadTag(serverId))) {
          if (this.serverId === serverId && applyThreadEvent(this._threads(), serverId, event)) this._scheduleRefresh();
          return;
        }
        if (event.pubkey !== ownerPubkey || event.created_at < channelsTs) return;
        channelsTs = event.created_at;
        const hasTag = event.tags?.some(t => t[0] === 'd' && t[1] === dTag);
        if (!hasTag) return;
        try {
          const data = JSON.parse(event.content);
          if (!data || typeof data !== 'object' || !Array.isArray(data.channels) || !Array.isArray(data.categories)) return;
          const norm = normalizeChannelData(data);
          this._listed = norm.channels;
          this.channels = this._compose(norm.channels);
          this.categories = norm.categories;
          this.loaded = true;
          this._remember();
          this._emit('updated', { channels: this.channels, categories: this.categories });
        } catch {}
      },
      this.pool.eoseFromAll(() => {
        if (!this.channels.length) this._setDefaults();
        onReady?.();
      }, CHANNELS_EOSE_WAIT_MS));
  }

  _remember() {
    if (!this.serverId) return;
    this._known.set(this.serverId, { listed: this._listed ? this._listed.slice() : null, channels: this.channels.slice(), categories: this.categories.slice() });
  }

  _setDefaults() {
    this._listed = DEFAULT_CHANNELS.map(c => ({ ...c }));
    this.channels = this._compose(this._listed);
    this.categories = DEFAULT_CATEGORIES.map(c => ({ ...c }));
    this._emit('updated', { channels: this.channels, categories: this.categories, provisional: !this.loaded });
  }

  async _publish() {
    if (!this.isOwner()) return;
    const listed = this._base();
    const signed = await this.auth.sign({
      kind: 30078, created_at: replaceableTs(),
      tags: [['d', dtag('channels', this.serverId)]],
      content: JSON.stringify({ channels: listed, categories: this.categories })
    });
    this._listed = listed;
    this.channels = this._compose(listed);
    this._remember();
    this.pool.publish(signed);
  }

  async _publishOrRevert([channels, categories]) {
    try { await this._publish(); }
    catch (e) { this.channels = channels; this.categories = categories; this._emit('updated', { channels, categories }); throw e; }
  }

  async create(name, type = 'text', categoryId = 'general', extra = {}) {
    if (!this.isOwner()) throw new Error('owner only');
    const prev = [this.channels, this.categories];
    name = (name || '').trim();
    if (!name) throw new Error('channel name cannot be empty');
    if (this._base().some(c => c.name === name && c.parentChannelId === extra.parentChannelId)) throw new Error('a channel with that name already exists');
    const thread = extra.parentChannelId ? { parentChannelId: extra.parentChannelId, createdBy: this.auth.pubkey, createdAt: Math.floor(Date.now() / 1000) } : {};
    const created = { id: 'ch-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), name, type, categoryId, position: this._base().length, ...thread };
    this.channels = [...this.channels, created];
    await this._publishOrRevert(prev);
    this._emit('updated', { channels: this.channels, categories: this.categories });
    return created;
  }

  async rename(id, name) {
    name = (name || '').trim();
    if (!name) throw new Error('channel name cannot be empty');
    const target = this.channels.find(c => c.id === id);
    if (!this.isOwner()) {
      if (target?.createdBy) return this.moderateThread(id, { name });
      throw new Error('owner only');
    }
    const prev = [this.channels, this.categories];
    if (this._base().some(c => c.id !== id && c.name === name && c.parentChannelId === target?.parentChannelId)) throw new Error('a channel with that name already exists');
    this.channels = this.channels.map(c => c.id === id ? { ...c, name, memberThread: undefined } : c);
    await this._publishOrRevert(prev); this._emit('updated', { channels: this.channels, categories: this.categories });
  }

  async update(id, patch) {
    if (!this.isOwner()) throw new Error('owner only');
    const prev = [this.channels, this.categories];
    if (!patch || typeof patch !== 'object') return;
    this.channels = this.channels.map(c => c.id === id ? { ...c, ...patch, memberThread: undefined } : c);
    await this._publishOrRevert(prev); this._emit('updated', { channels: this.channels, categories: this.categories });
  }

  async remove(id) {
    const target = this.channels.find(c => c.id === id);
    if (target?.createdBy) {
      await this.moderateThread(id, { removed: true });
      if (!this.isOwner()) return;
    }
    if (!this.isOwner()) throw new Error('owner only');
    const prev = [this.channels, this.categories];
    if (!this._base().some(c => c.id === id)) { if (this._listed?.some(c => c.id === id)) { await this._publishOrRevert(prev); this._emit('updated', { channels: this.channels, categories: this.categories }); } return; }
    if (this._base().length <= 1) throw new Error('cannot remove the last channel');
    this.channels = this.channels.filter(c => c.id !== id);
    await this._publishOrRevert(prev); this._emit('updated', { channels: this.channels, categories: this.categories });
  }

  async createCategory(name) {
    if (!this.isOwner()) throw new Error('owner only');
    const prev = [this.channels, this.categories];
    this.categories = [...this.categories, { id: 'cat-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), name, position: this.categories.length }];
    await this._publishOrRevert(prev); this._emit('updated', { channels: this.channels, categories: this.categories });
  }

  async renameCategory(id, name) {
    if (!this.isOwner()) throw new Error('owner only');
    const prev = [this.channels, this.categories];
    this.categories = this.categories.map(c => c.id === id ? { ...c, name } : c);
    await this._publishOrRevert(prev); this._emit('updated', { channels: this.channels, categories: this.categories });
  }

  async deleteCategory(id) {
    if (!this.isOwner()) throw new Error('owner only');
    const prev = [this.channels, this.categories];
    this.categories = this.categories.filter(c => c.id !== id);
    this.channels = this.channels.map(c => c.categoryId === id ? { ...c, categoryId: null } : c);
    await this._publishOrRevert(prev); this._emit('updated', { channels: this.channels, categories: this.categories });
  }

  async reorder(catId, ids) {
    if (!this.isOwner()) throw new Error('owner only');
    const prev = [this.channels, this.categories];
    ids.forEach((chId, idx) => { this.channels = this.channels.map(c => c.id === chId ? { ...c, position: idx, categoryId: catId } : c); });
    await this._publishOrRevert(prev); this._emit('updated', { channels: this.channels, categories: this.categories });
  }

  async reorderCategories(ids) {
    if (!this.isOwner()) throw new Error('owner only');
    const prev = [this.channels, this.categories];
    ids.forEach((catId, idx) => { this.categories = this.categories.map(c => c.id === catId ? { ...c, position: idx } : c); });
    await this._publishOrRevert(prev); this._emit('updated', { channels: this.channels, categories: this.categories });
  }

  _emit(t, d) { this.dispatchEvent(new CustomEvent(t, { detail: d })); }
}

export const createChannels = (opts) => new Channels(opts);
