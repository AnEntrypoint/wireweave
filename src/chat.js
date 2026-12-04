import { buildMentionTags, mentionTagsOf } from './mentions.js';
import { joinContent, greetingFor } from './membership.js';
import { hexChannelId } from './channel-hex.js';
import { watchServer } from './server-search.js';
import { Deletions } from './deletions.js';
import { safeImageUrl } from './account.js';
import { loadSealed, sendSealed } from './chat-sealed.js';
const BRIDGE_TAG = 'zdb-bridge';
const BRIDGE_USER_PREFIX = 'zdb-user:';
const safeDecode = (s) => { try { return decodeURIComponent(s); } catch { return s; } };
const TYPING_KIND = 20042;
const TYPING_TTL_MS = 6000;
const TYPING_THROTTLE_MS = 3000;
const DELETION_LIVE_SLACK_S = 300;


const countLeadingZeroBits = (hexId) => {
  let bits = 0;
  for (let i = 0; i < hexId.length; i++) {
    const nibble = parseInt(hexId[i], 16);
    if (nibble === 0) { bits += 4; continue; }
    bits += Math.clz32(nibble) - 28;
    break;
  }
  return bits;
};

const MINE_SLICE_MS = 12;
// In slices, so the page keeps answering while the work is done.
const minePow = async (getEventHash, template, difficulty, maxIterations = 4_000_000) => {
  const tags = (template.tags || []).filter((t) => t[0] !== 'nonce');
  let pause = Date.now() + MINE_SLICE_MS;
  for (let nonce = 0; nonce < maxIterations; nonce++) {
    const candidate = { ...template, tags: [...tags, ['nonce', String(nonce), String(difficulty)]] };
    if (countLeadingZeroBits(getEventHash(candidate)) >= difficulty) return candidate;
    if (!(nonce & 63) && Date.now() >= pause) { await new Promise((r) => setTimeout(r)); pause = Date.now() + MINE_SLICE_MS; }
  }
  throw new Error('the proof of work asked here could not be finished');
};

const PROFILE_MISS_TTL_MS = 10 * 60 * 1000;
const PROFILE_BATCH_MS = 150;
const PROFILE_BATCH_MAX = 40;
const PROFILE_LIVE_MAX = 150;
const PROFILE_EOSE_WAIT_MS = 4000;

const HISTORY_WAIT_MS = 6000;
const HISTORY_PAGE = 50;
const PURGE_MAX = 500;
const PURGE_BATCH = 50;

const supersedes = (edit, other) => edit.edited && other.userId === edit.userId && (other.id === edit.editOf || (other.edited && other.editOf === edit.editOf && other.editedAt < edit.editedAt));

export const applyEdits = (list) => list.filter((m) => !list.some((e) => e !== m && supersedes(e, m)));

export class Chat extends EventTarget {
  constructor({ relayPool, auth, getChannelContext = () => ({ channelId: null, serverId: '' }), isAdmin = () => false, isRoleOf = () => 'member', mayRemove, bans = null, mutes = null, getEventHash = null, powDifficulty = 0, getNick = null, isServerDeleted = () => false }) {
    super();
    // null for an ordinary channel; the room of a private one, or false when this identity can open none.
    this.sealed = () => null;
    if (!relayPool || !auth) throw new Error('Chat: relayPool + auth required');
    this.pool = relayPool; this.auth = auth;
    this.getChannelContext = getChannelContext; this.isAdmin = isAdmin; this.isRoleOf = isRoleOf; this.isServerDeleted = isServerDeleted;

    this.bans = bans; this.mutes = mutes; this.getNick = getNick;

    this.getEventHash = getEventHash; this.powDifficulty = powDifficulty;
    this.activeChannelId = null;
    this.activeScope = null;
    this.typers = new Map(); this.lastTypingSent = 0; this.typingTimer = null;
    this.messages = [];
    this.deletedIds = new Set();
    this.deletions = new Deletions({ pool: relayPool, isRoleOf: (sid, pk) => this.isRoleOf(sid, pk), mayRemove });
    this._historyStartSec = 0;
    this.profiles = new Map(); this.fetching = new Set();
    this._sendTimes = [];
    this._posted = new Map();
    this._profileQueue = new Set();
    this._profileTimer = null;
    this.pool.addEventListener('publish-status', (e) => this._applySendStatus(e.detail));
    this.rateLimitMax = 5;
    this.rateLimitWindowMs = 10000;
  }

  async _signPost(serverId, channelId, template) {
    const bits = Math.max(this.powDifficulty, this.bans?.workOwed(serverId, channelId, this.auth.pubkey) || 0);
    const full = { ...template, pubkey: this.auth.pubkey };
    if (!bits) return this.auth.sign(full);
    if (!this.getEventHash) throw new Error('this app cannot do the proof of work asked here');
    this._emit('working', { bits });
    return this.auth.sign(await minePow(this.getEventHash, full, bits));
  }

  _isBlocked(serverId, pubkey, channelId = null, atSec = Math.floor(Date.now() / 1000)) {
    if (this.bans?.refuses(serverId, channelId, pubkey, 'send', atSec)) return true;
    if (this.mutes && this.mutes.isMuted(pubkey)) return true;
    return false;
  }

  _refuses(serverId, channelId, event) {
    if (this.bans?.workMissing(serverId, channelId, event.pubkey, event.id, event.created_at)) return true;
    if (this._isBlocked(serverId, event.pubkey, channelId, event.created_at)) return true;
    return (event.tags || []).some((t) => t[0] === 'imeta') && !!this.bans?.refuses(serverId, channelId, event.pubkey, 'upload', event.created_at);
  }

  pruneRefused() {
    const { serverId, channelId } = this.getChannelContext();
    if (!this.bans || !serverId || !channelId) return;
    const next = this.messages.filter((m) => {
      if (!m.userId || m.type === 'system') return true;
      const at = Math.floor((m.editedAt || m.timestamp) / 1000);
      return !this.bans.workMissing(serverId, channelId, m.userId, m.id, at) && !this.bans.channelRefuses(serverId, channelId, m.userId, 'send', at) && !(m.media && this.bans.channelRefuses(serverId, channelId, m.userId, 'upload', at));
    });
    if (next.length === this.messages.length) return;
    this.messages = next;
    this._emit('messages', { list: next });
  }

  slowmodeWaitMs(serverId, channelId) {
    const seconds = this.bans?.slowmodeFor(serverId, channelId, this.auth.pubkey);
    if (!seconds) return 0;
    const here = channelId === this.activeChannelId ? this.messages.filter((m) => m.userId === this.auth.pubkey && m.type !== 'system') : [];
    const last = here.reduce((at, m) => Math.max(at, Math.floor(m.timestamp / 1000)), this._posted.get(serverId + '|' + channelId) || 0);
    return last && last >= this.bans.slowmodeSince(serverId, channelId) ? Math.max(0, (last + seconds) * 1000 - Date.now()) : 0;
  }

  notePost(serverId, channelId, atSec = Math.floor(Date.now() / 1000)) { this._posted.set(serverId + '|' + channelId, atSec); }

  repace() { if (this.activeScope) this._emit('messages', { list: this.messages }); }

  _paced(list) {
    const { serverId } = this.getChannelContext();
    if (!this.bans || !serverId || !this.activeChannelId) return list;
    const hidden = this.bans.tooSoon(serverId, this.activeChannelId, list);
    return hidden.size ? list.filter((m) => !hidden.has(m.id)) : list;
  }

  rateLimitRetryAfterMs() {
    const now = Date.now();
    this._sendTimes = (this._sendTimes || []).filter(t => now - t < this.rateLimitWindowMs);
    if (this._sendTimes.length < this.rateLimitMax) return 0;
    return this._sendTimes[0] + this.rateLimitWindowMs - now;
  }

  _isGone(msg, serverId) { return this.deletedIds.has(msg.id) || this.deletions.covers(msg, serverId); }

  pruneDeleted() {
    const { serverId } = this.getChannelContext();
    const next = this.messages.filter((m) => !this._isGone(m, serverId));
    if (next.length === this.messages.length) return;
    this.messages = next;
    this._emit('messages', { list: next });
  }

  _notePage(messages, serverId) {
    for (const m of messages) {
      this._cursorSec = Math.min(this._cursorSec, Math.floor(m.timestamp / 1000));
      if (this._isGone(m, serverId)) this._dropped.add(m.id);
    }
    return messages.filter((m) => !this._isGone(m, serverId));
  }

  _checkDeleted(messages) { return this.deletions.fetch(messages.map((m) => m.id), () => this.pruneDeleted()); }

  async send(content, { announcement = false, replyTo = null, previews = [], mentions = [], _ctx = null, _queued = false } = {}) {
    const { channelId, serverId, channelType } = _ctx || this.getChannelContext();
    if (!this.auth.isLoggedIn()) {
      this._emit('send-blocked', { reason: 'not-signed-in' });
      return;
    }
    if (!serverId) {
      this._emit('send-blocked', { reason: 'no-server' });
      return;
    }
    if (this.isServerDeleted(serverId)) {
      this._emit('send-blocked', { reason: 'server-deleted' });
      return;
    }
    if (!channelId) {
      this._emit('send-blocked', { reason: 'no-channel' });
      return;
    }
    const refusal = this.bans?.sendRefusal(serverId, channelId, this.auth.pubkey);
    if (refusal) {
      this._emit('send-blocked', { reason: refusal });
      return;
    }

    const slowed = this.slowmodeWaitMs(serverId, channelId);
    if (slowed > 0) {
      this._emit('send-blocked', { reason: 'slowmode', retryAfterMs: slowed });
      return false;
    }

    const isAnnouncementPost = announcement || channelType === 'announcement';
    if (isAnnouncementPost && !this.isAdmin(serverId)) {
      this._emit('send-blocked', { reason: 'announcement-admin-only' });
      return;
    }
    const trimmed = content.trim(); if (!trimmed) return;
    const retryAfter = this.rateLimitRetryAfterMs();
    if (!_queued && (retryAfter > 0 || this._rateQueued > 0)) {
      this._rateQueued = (this._rateQueued || 0) + 1;
      this._emit('rate-limited', { retryAfterMs: retryAfter, queued: true });
      const ctx = { channelId, serverId, channelType };
      this._rateChain = (this._rateChain || Promise.resolve()).then(async () => {
        const wait = this.rateLimitRetryAfterMs();
        if (wait > 0) await new Promise((r) => setTimeout(r, wait));
        this._rateQueued--;
        return this.send(content, { announcement, replyTo, previews, mentions, _ctx: ctx, _queued: true });
      });
      return this._rateChain;
    }
    this._sendTimes.push(Date.now());
    this.notePost(serverId, channelId);
    const room = this.sealed(serverId, channelId);
    if (room !== null) return sendSealed(this, { room, serverId, channelId, text: trimmed, reply: replyTo?.id || null });
    const chanHex = await hexChannelId(channelId, serverId);
    const tags = [['e', chanHex, '', 'root']];
    if (replyTo?.id) tags.push(['e', replyTo.id, '', 'reply']);
    tags.push(...buildMentionTags(mentions));
    if (isAnnouncementPost) tags.push(['t', 'announcement']);
    for (const p of previews.slice(0, 3)) tags.push(['preview', p.url, String(p.title || '').slice(0, 120), String(p.description || '').slice(0, 240), p.image || '']);
    const signed = await this._signPost(serverId, channelId, { kind: 42, created_at: Math.floor(Date.now() / 1000), tags, content: trimmed });
    this._addMessage({ ...this._eventToMsg(signed), send: { state: 'pending', ok: 0, failed: 0, total: 0, failures: [] } });
    this.pool.publish(signed);
  }

  hasChannel() { const c = this.getChannelContext(); return !!(c.channelId && c.serverId); }

  retrySend(id) {
    if (this.pool.retryPublish(id)) return true;
    const event = (this.pool.outboxEvents ? this.pool.outboxEvents() : []).find((e) => e.id === id);
    return event ? this.pool.publish(event) : false;
  }

  _applySendStatus(status) {
    if (!status) return;
    const i = this.messages.findIndex((m) => m.id === status.id && m.send);
    if (i < 0) return;
    const { id, ...send } = status;
    const prev = this.messages[i].send;
    if (prev.state === send.state && prev.ok === send.ok && prev.failed === send.failed && prev.total === send.total) return;
    this.messages = [...this.messages.slice(0, i), { ...this.messages[i], send }, ...this.messages.slice(i + 1)];
    this._emit('messages', { list: this.messages });
  }

  async sendTo(serverId, channelId, content) {
    if (!this.auth.isLoggedIn() || !serverId || !channelId) return;
    if (this.isServerDeleted(serverId)) { this._emit('send-blocked', { reason: 'server-deleted' }); return; }
    if (this.bans?.sendRefusal(serverId, channelId, this.auth.pubkey)) return;
    if (this.sealed(serverId, channelId) !== null) { this._emit('send-blocked', { reason: 'private-elsewhere' }); return false; }
    const trimmed = String(content || '').trim();
    if (!trimmed) return;
    const slowed = this.slowmodeWaitMs(serverId, channelId);
    if (slowed > 0) { this._emit('send-blocked', { reason: 'slowmode', retryAfterMs: slowed }); return false; }
    this.notePost(serverId, channelId);
    const chanHex = await hexChannelId(channelId, serverId);
    const signed = await this._signPost(serverId, channelId, { kind: 42, created_at: Math.floor(Date.now() / 1000), tags: [['e', chanHex, '', 'root']], content: trimmed });
    const ctx = this.getChannelContext();
    if (ctx.serverId === serverId && ctx.channelId === channelId) this._addMessage({ ...this._eventToMsg(signed), send: { state: 'pending', ok: 0, failed: 0, total: 0, failures: [] } });
    this.pool.publish(signed);
  }

  announceJoin(serverId, channelId) {
    return this.sendTo(serverId, channelId, joinContent(greetingFor(this.auth.pubkey)));
  }

  async loadHistory(channelId) {
    const { serverId } = this.getChannelContext();
    if (this.activeScope) {
      this.pool.unsubscribe('chat-' + this.activeScope);
      this.pool.unsubscribe('chat-older-' + this.activeScope);
      this.pool.unsubscribe('chat-live-' + this.activeScope);
    }
    const scope = serverId && channelId && !this.isServerDeleted(serverId) ? serverId + '|' + channelId : null;
    this._unwatchSealed?.();
    this._unwatchSealed = null;
    this.activeScope = scope;
    this.activeChannelId = channelId;
    this._emit('channel', { channelId });
    this.messages = [];
    this.history = { loading: !!scope, olderLoading: false, olderLoaded: false, complete: false };
    this._emit('history', this.history);
    this.deletions.reset();
    this._historyStartSec = Math.floor(Date.now() / 1000);
    this._cursorSec = this._historyStartSec;
    this._dropped = new Set();
    this._emit('messages', { list: [] });
    if (!scope) return;
    const room = this.sealed(serverId, channelId);
    if (room !== null) { this.typers.clear(); return loadSealed(this, { scope, room, serverId, channelId, applyEdits }); }
    const chanHex = await hexChannelId(channelId, serverId);
    if (this.activeScope !== scope) return;
    const collected = [];
    let loaded = false;
    let shown = Promise.resolve();
    const settle = () => { if (this.activeScope === scope && this.history.loading) this._setHistory({ loading: false }); };
    const everyone = this.pool.eoseFromAll(() => shown.then(settle), HISTORY_WAIT_MS);
    this.pool.subscribe('chat-' + scope,
      [{ kinds: [42], '#e': [chanHex], limit: 50 }],
      (ev) => {
        if (!((ev.tags || []).some(t => t[0] === 'e' && t[1] === chanHex) && !this._refuses(serverId, channelId, ev) && !this.deletedIds.has(ev.id))) return;
        const msg = this._eventToMsg(ev);
        if (this.deletions.covers(msg, serverId)) return;
        if (this.activeScope !== scope) return;
        if (loaded) this._addMessage(msg); else collected.push(msg);
      },
      (url, asked) => {
        if (!loaded && this.activeScope === scope) {
          loaded = true;
          const first = collected.slice();
          shown = this._checkDeleted(first).then(() => {
            if (this.activeScope !== scope) return;
            this._notePage(first, serverId);
            const known = new Set(first.map((m) => m.id));
            const merged = [...first, ...this.messages.filter((m) => !known.has(m.id))].filter((m) => !this._isGone(m, serverId));
            merged.sort((a, b) => a.timestamp - b.timestamp);
            this.messages = applyEdits(merged);
            this._emit('messages', { list: this.messages });
            if (this.messages.length) settle();
          });
        }
        everyone(url, asked);
      });
    for (const ev of (this.pool.outboxEvents ? this.pool.outboxEvents() : [])) {
      if (ev.kind !== 42 || ev.pubkey !== this.auth.pubkey || !(ev.tags || []).some((t) => t[0] === 'e' && t[1] === chanHex)) continue;
      this._addMessage({ ...this._eventToMsg(ev), send: { state: 'queued', ok: 0, failed: 0, total: 0, failures: [] } });
    }
    this.typers.clear();
    this.pool.subscribe('chat-live-' + scope,
      [{ kinds: [TYPING_KIND], '#e': [chanHex], since: Math.floor(Date.now() / 1000) - 5 }, { kinds: [5], since: this._historyStartSec - DELETION_LIVE_SLACK_S }],
      (ev) => {
        if (ev.kind === 5) { if (this.deletions.claim(ev)) this.pruneDeleted(); return; }
        if (this.activeScope !== scope || ev.pubkey === this.auth.pubkey || this._isBlocked(serverId, ev.pubkey, channelId)) return;
        if (!(ev.tags || []).some((t) => t[0] === 'e' && t[1] === chanHex)) return;
        this.typers.set(ev.pubkey, Date.now() + TYPING_TTL_MS);
        this._emitTyping();
        clearTimeout(this.typingTimer);
        this.typingTimer = setTimeout(() => this._emitTyping(), TYPING_TTL_MS + 50);
      });
  }

  async editMessage(id, content, { mentions = [] } = {}) {
    const msg = this.messages.find((m) => m.id === id);
    const trimmed = String(content || '').trim();
    if (!msg || !trimmed || trimmed === msg.content) return false;
    if (msg.userId !== this.auth.pubkey) throw new Error('Only the author can edit a message');
    const { channelId, serverId } = this.getChannelContext();
    if (!channelId || !serverId) throw new Error('Channels are still loading, try again in a moment');
    const chanHex = await hexChannelId(channelId, serverId);
    const originalSec = Math.floor(msg.timestamp / 1000);
    const room = this.sealed(serverId, channelId);
    if (room !== null) {
      const edited = await sendSealed(this, { room, serverId, channelId, text: trimmed, reply: msg.replyTo?.id || null, edit: msg.editOf || msg.id });
      if (!edited) return false;
      this.pool.publish(await this.auth.sign({ kind: 5, created_at: Math.floor(Date.now() / 1000), tags: [['e', id]], content: 'replaced by an edit' }));
      this._retire(id);
      return edited;
    }
    const tags = [['e', chanHex, '', 'root']];
    if (msg.replyTo?.id) tags.push(['e', msg.replyTo.id, '', 'reply']);
    tags.push(...buildMentionTags(mentions));
    tags.push(['edit', msg.editOf || msg.id, String(originalSec)]);
    const signed = await this._signPost(serverId, channelId, { kind: 42, created_at: Math.max(originalSec, Math.floor(Date.now() / 1000)), tags, content: trimmed });
    this._addMessage({ ...this._eventToMsg(signed), send: { state: 'pending', ok: 0, failed: 0, total: 0, failures: [] } });
    this.pool.publish(signed);
    const retire = await this.auth.sign({ kind: 5, created_at: Math.floor(Date.now() / 1000), tags: [['e', id]], content: 'replaced by an edit' });
    this.pool.publish(retire);
    this._retire(id);
    return signed.id;
  }

  _retire(id) {
    (this.deletedIds = this.deletedIds || new Set()).add(id);
    if (!this.messages.some((m) => m.id === id)) return;
    this.messages = this.messages.filter((m) => m.id !== id);
    this._emit('messages', { list: this.messages });
  }

  _setHistory(patch) {
    this.history = { ...this.history, ...patch };
    this._emit('history', this.history);
  }

  watchServer(serverId, channelIds, onChange) {
    return watchServer(this, { serverId, channelIds, applyEdits, onChange });
  }

  async loadOlder() {
    const scope = this.activeScope;
    if (!scope || !this.history || this.history.loading || this.history.olderLoading || this.history.complete) return false;
    this._setHistory({ olderLoading: true });
    const { serverId } = this.getChannelContext();
    const chanHex = await hexChannelId(this.activeChannelId, serverId);
    if (this.activeScope !== scope) return false;
    const oldest = this.messages.reduce((t, m) => Math.min(t, Math.floor(m.timestamp / 1000)), this._cursorSec);
    const known = new Set([...this.messages.map((m) => m.id), ...this._dropped]);
    const older = [];
    const subId = 'chat-older-' + scope;
    return new Promise((resolve) => {
      const done = async () => {
        this.pool.unsubscribe(subId);
        await this._checkDeleted(older);
        if (this.activeScope !== scope) return resolve(false);
        if (!older.length) { this._setHistory({ olderLoading: false, complete: true }); return resolve(false); }
        const fresh = this._notePage(older, serverId);
        if (!fresh.length) { this._setHistory({ olderLoading: false }); return resolve(this.loadOlder()); }
        const merged = applyEdits([...fresh, ...this.messages].sort((a, b) => a.timestamp - b.timestamp));
        this.messages = merged;
        this._setHistory({ olderLoading: false, olderLoaded: true });
        this._emit('messages', { list: merged });
        resolve(true);
      };
      this.pool.subscribe(subId, [{ kinds: [42], '#e': [chanHex], until: oldest, limit: HISTORY_PAGE }],
        (ev) => {
          if (known.has(ev.id) || !(ev.tags || []).some((t) => t[0] === 'e' && t[1] === chanHex) || this._refuses(serverId, this.activeChannelId, ev)) return;
          known.add(ev.id);
          older.push(this._eventToMsg(ev));
        },
        this.pool.eoseFromAll(done, HISTORY_WAIT_MS));
    });
  }

  canModerate(serverId, msg) {
    return this.isAdmin(serverId) || this.deletions.mayRemove(serverId, this.auth.pubkey, msg);
  }

  async deleteMessage(id) {
    const msg = this.messages.find(m => m.id === id);
    if (!msg) return;
    const { serverId } = this.getChannelContext();
    const isAuthor = msg.userId === this.auth.pubkey;
    if (!isAuthor && !this.canModerate(serverId, msg)) throw new Error('Cannot delete: not author or admin');
    const signed = await this.auth.sign({ kind: 5, created_at: Math.floor(Date.now() / 1000), tags: [['e', id]], content: 'deleted' });
    this.pool.publish(signed);
    if (!isAuthor) this.audit?.record(serverId, 'message-deleted', { subject: msg.userId, channel: this.activeChannelId });
    (this.deletedIds = this.deletedIds || new Set()).add(id);
    this.messages = this.messages.filter(m => m.id !== id);
    this._emit('messages', { list: this.messages });
  }

  // Everything one person posted in the open channel since a time, asked of the relays and not only of what is on screen.
  async deleteRecent(pubkey, sinceSec) {
    const { serverId, channelId } = this.getChannelContext();
    if (!serverId || !channelId) throw new Error('Open the channel first');
    const chanHex = await hexChannelId(channelId, serverId);
    const found = new Map(this.messages.filter((m) => m.userId === pubkey && m.timestamp / 1000 >= sinceSec && m.type !== 'system').map((m) => [m.id, m]));
    await new Promise((resolve) => {
      const id = 'chat-purge-' + Math.random().toString(36).slice(2);
      const done = this.pool.eoseFromAll(() => { this.pool.unsubscribe(id); resolve(); }, HISTORY_WAIT_MS);
      this.pool.subscribe(id, [{ kinds: [42], authors: [pubkey], '#e': [chanHex], since: sinceSec, limit: PURGE_MAX }], (event) => { if (!found.has(event.id)) found.set(event.id, this._eventToMsg(event)); }, done);
    });
    const mine = [...found.values()].filter((m) => !this.deletedIds.has(m.id) && this.canModerate(serverId, m)).map((m) => m.id);
    for (let i = 0; i < mine.length; i += PURGE_BATCH) {
      const batch = mine.slice(i, i + PURGE_BATCH);
      const signed = await this.auth.sign({ kind: 5, created_at: Math.floor(Date.now() / 1000), tags: batch.map((id) => ['e', id]), content: 'deleted' });
      this.pool.publish(signed);
      for (const id of batch) this.deletedIds.add(id);
    }
    if (!mine.length) return 0;
    this.messages = this.messages.filter((m) => !this.deletedIds.has(m.id));
    this._emit('messages', { list: this.messages });
    this.audit?.record(serverId, 'message-deleted', { subject: pubkey, channel: channelId, detail: mine.length + ' messages' });
    return mine.length;
  }

  _noteBridgeIdentity(event, tTags) {
    if (!tTags.includes(BRIDGE_TAG)) return;
    const tags = event.tags || [];
    const tagged = (key) => (tags.find((t) => t[0] === key) || [])[1];
    const legacy = tTags.find((t) => typeof t === 'string' && t.startsWith(BRIDGE_USER_PREFIX));
    let name = String(tagged('zdb-name') || (legacy ? safeDecode(legacy.slice(BRIDGE_USER_PREFIX.length)) : '')).trim().slice(0, 64);
    const picture = safeImageUrl(String(tagged('zdb-avatar') || ''));
    if (!name && !picture) return;
    const known = this._bridgeProfiles?.get(event.pubkey);
    if (known && known.ts > event.created_at) return;
    (this._bridgeProfiles ||= new Map()).set(event.pubkey, { ts: event.created_at, name, picture });
    this._applyBridgeIdentity(event.pubkey);
  }

  _bridgeUserOf(event, tTags) {
    if (!tTags.includes(BRIDGE_TAG)) return null;
    const tags = event.tags || [];
    const tagged = (key) => (tags.find((t) => t[0] === key) || [])[1];
    const legacy = tTags.find((t) => typeof t === 'string' && t.startsWith(BRIDGE_USER_PREFIX));
    const name = String(tagged('zdb-name') || (legacy ? safeDecode(legacy.slice(BRIDGE_USER_PREFIX.length)) : '')).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 64);
    const picture = safeImageUrl(String(tagged('zdb-avatar') || ''));
    if (!name && !picture) return null;
    return { name, picture };
  }

  _applyBridgeIdentity(pubkey) {
    const b = this._bridgeProfiles?.get(pubkey);
    if (!b) return;
    const cur = this.profiles.get(pubkey) || {};
    const next = { ...cur, ...(b.name ? { name: b.name } : {}), ...(b.picture ? { picture: b.picture } : {}) };
    if (next.name === cur.name && next.picture === cur.picture) return;
    this.profiles.set(pubkey, next);
    this._emit('profile', { pubkey, profile: next });
  }

  _eventToMsg(event) {
    const tTags = (event.tags || []).filter(t => t[0] === 't').map(t => t[1]);
    this._noteBridgeIdentity(event, tTags);
    this._fetchProfile(event.pubkey);
    const replyTag = (event.tags || []).find(t => t[0] === 'e' && t[3] === 'reply');
    let replyTo = null;
    if (replyTag) {
      const cached = this.messages.find(m => m.id === replyTag[1]);
      replyTo = cached ? { id: cached.id, userId: cached.userId, content: cached.content } : { id: replyTag[1] };
    }
    const imeta = (event.tags || []).find(t => t[0] === 'imeta');
    const field = (key) => { const f = imeta && imeta.slice(1).find(x => typeof x === 'string' && x.startsWith(key + ' ')); return f ? f.slice(key.length + 1) : null; };
    const media = imeta && field('url') ? { url: field('url'), mime: field('m') || '', size: Number(field('size')) || null } : null;
    const previews = (event.tags || []).filter((t) => t[0] === 'preview' && /^https?:\/\//.test(t[1] || '')).slice(0, 3).map((t) => ({ url: t[1], title: String(t[2] || '').slice(0, 120), description: String(t[3] || '').slice(0, 240), image: /^https:\/\//.test(t[4] || '') ? t[4] : '' }));
    const bridgeUser = this._bridgeUserOf(event, tTags);
    const mentioned = mentionTagsOf(event.tags);
    const editTag = (event.tags || []).find((t) => t[0] === 'edit' && t[1]);
    const originalSec = editTag ? Number(editTag[2]) : 0;
    const edit = originalSec > 0 && originalSec <= event.created_at ? { edited: true, editOf: editTag[1], editedAt: event.created_at * 1000 } : null;
    return { ...(edit || {}), id: event.id, type: 'text', userId: event.pubkey, ...(bridgeUser ? { bridgeUser } : {}), channelRefs: (event.tags || []).filter((t) => t[0] === 'e' && t[3] !== 'reply').map((t) => t[1]), content: event.content, timestamp: (edit ? originalSec : event.created_at) * 1000, tags: tTags, replyTo, ...(media ? { media } : {}), ...(previews.length ? { previews } : {}), ...(mentioned.length ? { mentions: mentioned } : {}) };
  }

  _addMessage(msg) {
    const existing = this.messages.find(m => m.id === msg.id);
    if (existing) {
      if (existing.send && existing.send.state !== 'sent' && !msg.send) {
        const send = { ...existing.send, state: 'sent', ok: Math.max(existing.send.ok, 1) };
        this.messages = this.messages.map((m) => (m.id === msg.id ? { ...m, send } : m));
        this._emit('messages', { list: this.messages });
      }
      return;
    }
    if (this.messages.some((m) => m.userId === msg.userId && m.edited && (m.editOf === msg.id || (msg.edited && m.editOf === msg.editOf && m.editedAt >= msg.editedAt)))) return;
    if (msg.edited) this.messages = this.messages.filter((m) => !(m.userId === msg.userId && (m.id === msg.editOf || (m.editOf === msg.editOf && m.editedAt < msg.editedAt))));
    if (this._isGone(msg, this.getChannelContext().serverId)) return;
    if (!msg.send && msg.timestamp / 1000 < this._historyStartSec - DELETION_LIVE_SLACK_S) this._checkDeleted([msg]);
    let i = this.messages.length;
    while (i > 0 && this.messages[i - 1].timestamp > msg.timestamp) i--;
    this.messages = [...this.messages.slice(0, i), msg, ...this.messages.slice(i)];
    this._emit('message', { message: msg });
    this._emit('messages', { list: this.messages });
  }

  resolveProfile(pubkey) {
    const nick = this.getNick ? this.getNick(pubkey) : '';
    if (nick) return nick;
    const p = this.profiles.get(pubkey);
    if (p) return p.name || this.auth.npubShort(pubkey);
    this._fetchProfile(pubkey);
    return this.auth.npubShort(pubkey);
  }

  _fetchProfile(pubkey) {
    if (this.fetching.has(pubkey)) return;
    // A known author in the live profile subscription gets changes pushed; asking again would repeat it on every message.
    if (this.profiles.has(pubkey) && this._liveAuthors?.has(pubkey)) return;
    const missedAt = this._profileMiss?.get(pubkey);
    if (missedAt !== undefined && Date.now() - missedAt < PROFILE_MISS_TTL_MS) return;
    this.fetching.add(pubkey);
    this._profileQueue.add(pubkey);
    if (this._profileTimer) return;
    this._profileTimer = setTimeout(() => { this._profileTimer = null; this._flushProfiles(); }, PROFILE_BATCH_MS);
  }

  _ingestProfile(event) {
    const known = this._profileEvents?.get(event.pubkey);
    if (known && known >= event.created_at) return;
    (this._profileEvents ||= new Map()).set(event.pubkey, event.created_at);
    try { this.profiles.set(event.pubkey, JSON.parse(event.content)); this._profileMiss?.delete(event.pubkey); this._applyBridgeIdentity(event.pubkey); this._emit('profile', { pubkey: event.pubkey, profile: this.profiles.get(event.pubkey) }); } catch {}
  }

  _watchProfilesLive(batch) {
    const live = (this._liveAuthors ||= new Set());
    const added = batch.some((pk) => !live.has(pk));
    for (const pk of batch) { live.delete(pk); live.add(pk); }
    while (live.size > PROFILE_LIVE_MAX) live.delete(live.values().next().value);
    if (!added) return;
    this._liveSince ||= Math.floor(Date.now() / 1000) - 5;
    this.pool.subscribe('profiles-live', [{ kinds: [0], authors: [...live], since: this._liveSince }], (event) => this._ingestProfile(event));
  }

  _flushProfiles() {
    const batch = [...this._profileQueue].slice(0, PROFILE_BATCH_MAX);
    batch.forEach((pk) => this._profileQueue.delete(pk));
    if (this._profileQueue.size) this._profileTimer = setTimeout(() => { this._profileTimer = null; this._flushProfiles(); }, PROFILE_BATCH_MS);
    if (!batch.length) return;
    this._watchProfilesLive(batch);
    const subId = 'profiles-' + batch[0].slice(0, 8) + '-' + batch.length + '-' + Date.now().toString(36);
    const eoseFrom = new Set();
    const openCount = () => [...(this.pool.relays?.values() || [])].filter((r) => r.ws?.readyState === 1).length;
    const openRelays = () => Math.max(1, openCount());
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(finishTimer);
      this.pool.unsubscribe(subId);
      batch.forEach((pk) => {
        this.fetching.delete(pk);
        if (!this.profiles.has(pk) && openCount() > 0) (this._profileMiss ||= new Map()).set(pk, Date.now());
      });
    };
    this.pool.subscribe(subId,
      [{ kinds: [0], authors: batch }],
      (event) => this._ingestProfile(event),
      (url) => {
        eoseFrom.add(url);
        if (eoseFrom.size >= openRelays()) finish();
      });
    const finishTimer = setTimeout(finish, PROFILE_EOSE_WAIT_MS);
  }

  updateProfile(pubkey, profile) { this.profiles.set(pubkey, profile); this._emit('profile', { pubkey, profile }); }

  typingPubkeys() {
    const now = Date.now();
    for (const [pk, until] of this.typers) if (until <= now) this.typers.delete(pk);
    return [...this.typers.keys()];
  }

  _emitTyping() { this._emit('typing', { pubkeys: this.typingPubkeys() }); }

  async sendTyping() {
    const { serverId, channelId } = this.getChannelContext();
    if (!this.auth.isLoggedIn() || !serverId || !channelId || this.sealed(serverId, channelId) !== null) return;
    const now = Date.now();
    if (now - this.lastTypingSent < TYPING_THROTTLE_MS) return;
    this.lastTypingSent = now;
    const chanHex = await hexChannelId(channelId, serverId);
    const signed = await this.auth.sign({ kind: TYPING_KIND, created_at: Math.floor(now / 1000), tags: [['e', chanHex, '', 'root']], content: '', pubkey: this.auth.pubkey });
    this.pool.publish(signed);
  }

  _emit(t, d) {
    if (t === 'messages') d = { ...d, list: this._paced(d.list) };
    if (t === 'message' && !this._paced(this.messages).some((m) => m.id === d.message.id)) return;
    this.dispatchEvent(new CustomEvent(t, { detail: d }));
  }
}

export const createChat = (opts) => new Chat(opts);
