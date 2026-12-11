import { dtag, replaceableTs } from './dtag.js';
import { normalizeChannelData } from './channels-normalize.js';
import { bridgeChannelsDtag, mergeBridgeChannels, parseBridgeChannels } from './bridge-channels.js';
import { hexChannelId } from './channel-hex.js';
import { mayPublishBridgeChannels } from './policy/decide.js';
import { ownerOf } from './policy/resolve.js';
import { mayList } from './policy/listing.js';
import { PRIVATE_TYPE } from './private-session.js';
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
  constructor({ relayPool, auth, roles = null, bans = null, policy = roles?.policy || null }) {
    super();
    if (!relayPool || !auth) throw new Error('Channels: relayPool + auth required');
    this.pool = relayPool; this.auth = auth; this.roles = roles; this.bans = bans; this.policy = policy;
    this._bridgeLists = new Map();
    this._bridgeAsked = '';
    this._channelKey = ''; this._bridgedFor = ''; this._bridgedHex = new Map(); this._bridgedIds = new Set();
    policy?.addEventListener('updated', (e) => { if (e.detail.serverId === this.serverId) { this._watchBridge(); this.refresh(); } });
    this._threadStores = new Map();
    this._threadTimer = null;
    this.serverId = ''; this.channels = []; this.categories = [];
    this.sealedName = () => '';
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

  _base() { return this.channels.filter((c) => !c.memberThread && !c.bridged); }

  _ownCategories() { return this.categories.filter((c) => !c.bridged); }

  _bridged() {
    const state = this.policy?.state(this.serverId);
    const accepted = (pubkey) => (state ? mayPublishBridgeChannels(state, pubkey) : pubkey === ownerOf(this.serverId));
    return [...(this._bridgeLists.get(this.serverId) || [])]
      .filter(([pubkey]) => accepted(pubkey))
      .sort(([a, x], [b, y]) => y.at - x.at || (a < b ? -1 : 1))
      .map(([, entry]) => entry.list);
  }

  channelOf(serverId, refs) {
    if (serverId !== this._bridgedFor || !refs?.length || !refs.every((ref) => this._bridgedHex.has(ref))) return null;
    return this._bridgedHex.get(refs[0]);
  }

  bridgedChannelOf(serverId, refs) {
    const found = this.channelOf(serverId, refs);
    return found && refs.every((ref) => this._bridgedIds.has(this._bridgedHex.get(ref))) ? found : null;
  }

  async _noteChannels(serverId, channels) {
    const ids = channels.map((c) => c.id);
    const bridged = new Set(channels.filter((c) => c.bridged).map((c) => c.id));
    const key = serverId + ' ' + ids.join(' ') + ' ' + [...bridged].join(' ');
    if (key === this._channelKey) return;
    this._channelKey = key;
    const pairs = await Promise.all(ids.map(async (id) => [await hexChannelId(id, serverId), id]));
    if (key !== this._channelKey) return;
    this._bridgedFor = serverId;
    this._bridgedHex = new Map(pairs);
    this._bridgedIds = bridged;
    this._emit('bridged', { serverId });
  }

  _listable(composed) {
    if (!composed.some((c) => c.restricted)) return composed;
    const state = this.policy?.state(this.serverId) || null;
    const shown = composed.filter((c) => mayList({ channels: composed, channelId: c.id, subject: this.auth.pubkey, owner: ownerOf(this.serverId), state }));
    const kept = new Set(shown.map((c) => c.categoryId));
    const emptied = new Set(composed.map((c) => c.categoryId).filter((id) => id && !kept.has(id)));
    this.categories = this.categories.filter((c) => !emptied.has(c.id));
    return shown;
  }

  _compose(base) {
    const merged = mergeBridgeChannels({ channels: base, categories: this._ownCategories() }, this._bridged());
    this.categories = merged.categories;
    const composed = composeThreads(merged.channels, this._threads(), {
      isStaff: (pk) => this._isStaff(pk),
      isBanned: (pk) => !!this.bans?.isBanned(this.serverId, pk),
      isRefused: (pk, parentId, atSec) => !!this.bans?.channelRefuses(this.serverId, parentId, pk, 'thread', atSec)
    });
    this.policy?.setParents(this.serverId, new Map(composed.filter((c) => c.parentChannelId).map((c) => [c.id, c.parentChannelId])));
    if (this.serverId) this._noteChannels(this.serverId, composed);
    return this._listable(composed.map((c) => (c.type === PRIVATE_TYPE ? { ...c, restricted: true, name: this.sealedName(this.serverId, c.id) || 'private-channel' } : c)));
  }

  _ingestBridge(serverId, event) {
    const list = parseBridgeChannels(event.content);
    if (!list) return;
    const lists = this._bridgeLists.get(serverId) || this._bridgeLists.set(serverId, new Map()).get(serverId);
    if ((lists.get(event.pubkey)?.at ?? -1) >= event.created_at) return;
    lists.set(event.pubkey, { at: event.created_at, list });
    if (this.serverId === serverId) this._scheduleRefresh();
  }

  _watchBridge() {
    const serverId = this.serverId;
    if (!serverId || !this.policy) return;
    const state = this.policy.state(serverId);
    const holders = [...state.members.keys()].filter((pubkey) => pubkey !== state.owner && mayPublishBridgeChannels(state, pubkey)).sort();
    const asked = holders.length ? serverId + ' ' + holders.join(' ') : '';
    if (asked === this._bridgeAsked) return;
    const subId = 'channels-bridge-' + serverId;
    if (!holders.length) this.pool.unsubscribe(subId);
    this._bridgeAsked = asked;
    if (holders.length) this.pool.subscribe(subId, [{ kinds: [30078], authors: holders, '#d': [bridgeChannelsDtag(serverId)] }], (event) => { if (holders.includes(event.pubkey)) this._ingestBridge(serverId, event); });
  }

  _requireOwnCategory(id) {
    if (this.categories.some((c) => c.bridged && c.id === id)) throw new Error('the bridge publishes this category, so it cannot be changed here');
  }

  _requireOwn(...ids) {
    if (this.channels.some((c) => c.bridged && ids.includes(c.id))) throw new Error('the bridge publishes this channel, so it cannot be changed here');
  }

  refresh() {
    clearTimeout(this._threadTimer);
    this._threadTimer = null;
    if (!this.serverId || !this.channels.length) return;
    const before = JSON.stringify([this.channels, this.categories]);
    const next = this._compose(this._listed || this._base());
    if (JSON.stringify([next, this.categories]) === before) return;
    this.channels = next;
    this._remember();
    this._emit('updated', { channels: this.channels, categories: this.categories, ...(this.loaded ? {} : { provisional: true }) });
  }

  _scheduleRefresh() { if (!this._threadTimer) this._threadTimer = setTimeout(() => this.refresh(), THREAD_BATCH_MS); }

  canCreateThread(parentId) {
    const me = this.auth.pubkey;
    const parent = this.channels.find((c) => c.id === parentId);
    if (!me || !this.serverId || !parent || parent.parentChannelId || parent.type === PRIVATE_TYPE || parent.type === 'voice') return false;
    if (this.bans && (this.bans.isBanned(this.serverId, me) || this.bans.isTimedOut(this.serverId, me) || this.bans.isMuted(this.serverId, parentId, me) || !this.bans.can(this.serverId, me, 'thread', parentId))) return false;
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
    if (this._bridgeAsked) this.pool.unsubscribe('channels-bridge-' + this.serverId);
    this._bridgeAsked = '';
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
    const bridgeTag = bridgeChannelsDtag(serverId);
    let channelsTs = 0;
    this.pool.subscribe('channels-' + serverId,
      [{ kinds: [30078], authors: [ownerPubkey], '#d': [dTag, bridgeTag] }, threadFilter(serverId)],
      (event) => {
        if (event.tags?.some((t) => t[0] === 't' && t[1] === threadTag(serverId))) {
          if (this.serverId === serverId && applyThreadEvent(this._threads(), serverId, event)) this._scheduleRefresh();
          return;
        }
        if (event.pubkey !== ownerPubkey) return;
        if (event.tags?.some((t) => t[0] === 'd' && t[1] === bridgeTag)) { this._ingestBridge(serverId, event); return; }
        if (event.created_at < channelsTs) return;
        channelsTs = event.created_at;
        const hasTag = event.tags?.some(t => t[0] === 'd' && t[1] === dTag);
        if (!hasTag) return;
        try {
          const data = JSON.parse(event.content);
          if (!data || typeof data !== 'object' || !Array.isArray(data.channels) || !Array.isArray(data.categories)) return;
          const norm = normalizeChannelData(data);
          this._listed = norm.channels.map(({ bridged, ...c }) => c);
          this.categories = norm.categories.map(({ bridged, ...c }) => c);
          this.channels = this._compose(this._listed);
          this.loaded = true;
          this._remember();
          this._emit('updated', { channels: this.channels, categories: this.categories });
        } catch {}
      },
      this.pool.eoseFromAll(() => {
        if (!this.channels.length) this._setDefaults();
        onReady?.();
      }, CHANNELS_EOSE_WAIT_MS));
    this._watchBridge();
  }

  _remember() {
    if (!this.serverId) return;
    this._known.set(this.serverId, { listed: this._listed ? this._listed.slice() : null, channels: this.channels.slice(), categories: this.categories.slice() });
  }

  _setDefaults() {
    this._listed = DEFAULT_CHANNELS.map(c => ({ ...c }));
    this.categories = DEFAULT_CATEGORIES.map(c => ({ ...c }));
    this.channels = this._compose(this._listed);
    this._emit('updated', { channels: this.channels, categories: this.categories, provisional: !this.loaded });
  }

  async _publish() {
    if (!this.isOwner()) return;
    const listed = this._base().map((c) => { if (c.type !== PRIVATE_TYPE) return c; const { name, topic, ...entry } = c; return entry; });
    const categories = this._ownCategories();
    const signed = await this.auth.sign({
      kind: 30078, created_at: replaceableTs(),
      tags: [['d', dtag('channels', this.serverId)]],
      content: JSON.stringify({ channels: listed, categories })
    });
    this._listed = listed;
    this.categories = categories;
    this.channels = this._compose(listed);
    this._remember();
    this.pool.publish(signed);
  }

  // The whole list at once, for a server being set up from a template.
  async replace(channels, categories) {
    if (!this.isOwner()) throw new Error('owner only');
    const prev = [this.channels, this.categories];
    this.channels = channels;
    this.categories = categories;
    this._listed = null;
    this.loaded = true;
    await this._publishOrRevert(prev);
    this._emit('updated', { channels: this.channels, categories: this.categories });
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

  // The list says nothing about a private channel but that it is one: its name travels inside the key wraps.
  async createPrivate({ id, categoryId = null, history = false }) {
    if (!this.isOwner()) throw new Error('owner only');
    const prev = [this.channels, this.categories];
    const created = { id, type: PRIVATE_TYPE, restricted: true, categoryId, position: this._base().length, ...(history ? { history: true } : {}) };
    this.channels = this._compose([...(this._listed || this._base()), created]);
    this._listed = [...(this._listed || []), created];
    await this._publishOrRevert(prev);
    this._emit('updated', { channels: this.channels, categories: this.categories });
    return created;
  }

  async rename(id, name) {
    name = (name || '').trim();
    if (!name) throw new Error('channel name cannot be empty');
    this._requireOwn(id);
    const target = this.channels.find(c => c.id === id);
    if (target?.type === PRIVATE_TYPE) throw new Error('A private channel cannot be renamed yet');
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
    this._requireOwn(id);
    const prev = [this.channels, this.categories];
    if (!patch || typeof patch !== 'object') return;
    this.channels = this.channels.map(c => c.id === id ? { ...c, ...patch, memberThread: undefined } : c);
    await this._publishOrRevert(prev); this._emit('updated', { channels: this.channels, categories: this.categories });
  }

  async remove(id) {
    this._requireOwn(id);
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
    this._requireOwnCategory(id);
    const prev = [this.channels, this.categories];
    this.categories = this.categories.map(c => c.id === id ? { ...c, name } : c);
    await this._publishOrRevert(prev); this._emit('updated', { channels: this.channels, categories: this.categories });
  }

  async deleteCategory(id) {
    if (!this.isOwner()) throw new Error('owner only');
    this._requireOwnCategory(id);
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
