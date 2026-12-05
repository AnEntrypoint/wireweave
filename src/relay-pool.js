import { safeSetItem } from './safe-storage.js';
import { createOutbox } from './outbox.js';
import * as debug from './debug.js';
import { RelayCompare } from './relay-compare.js';

const DEFAULT_RELAYS = [
  'wss://relay.primal.net',
  'wss://relay.snort.social',
  'wss://relay.nostr.net',
  'wss://nostr.sathoarder.com',
  'wss://purplerelay.com',
  'wss://x.kojira.io'
];

const LEGACY_DEFAULT_LISTS = [
  ['wss://relay.primal.net', 'wss://relay.snort.social', 'wss://relay.nostr.net', 'wss://nostr.sathoarder.com', 'wss://purplerelay.com', 'wss://relay.nostrcheck.me'],
  ['wss://relay.primal.net', 'wss://relay.snort.social', 'wss://relay.nostr.net', 'wss://nostr.sathoarder.com', 'wss://purplerelay.com'],
  ['wss://relay.primal.net', 'wss://relay.snort.social', 'wss://relay.nostr.net', 'wss://nostr.sathoarder.com'],
  ['wss://relay.damus.io', 'wss://relay.primal.net', 'wss://nos.lol', 'wss://relay.snort.social'],
  ['wss://relay.primal.net', 'wss://nos.lol', 'wss://offchain.pub', 'wss://nostr-pub.wellorder.net', 'wss://relay.snort.social', 'wss://relay.damus.io'],
  ['wss://relay.damus.io', 'wss://relay.primal.net', 'wss://nos.lol', 'wss://relay.snort.social', 'wss://relay.nostr.band', 'wss://nostr.wine', 'wss://offchain.pub']
];

export const isLegacyDefaultRelayList = (urls) => {
  const have = [...new Set((urls || []).map(normalizeRelayUrl).filter(Boolean))].sort().join(',');
  return LEGACY_DEFAULT_LISTS.some((list) => [...list].sort().join(',') === have);
};

const FALLBACK_RELAYS = [
  'wss://offchain.pub',
  'wss://nostr-pub.wellorder.net',
  'wss://relay.nostr.band',
  'wss://nostr.wine',
  'wss://relay.current.fyi',
  'wss://relay.0xchat.com'
];

export const normalizeRelayUrl = (input) => {
  let u = String(input || '').trim();
  if (!u) return '';
  if (!/^wss?:\/\//i.test(u)) return '';
  try { const x = new URL(u); if (!x.hostname) return ''; u = x.protocol + '//' + x.host + (x.pathname === '/' ? '' : x.pathname); } catch { return ''; }
  return u.replace(/\/$/, '');
};

const SEEN_MAX = 10000;
const PENDING_MAX = 500;
const OUTBOX_FLUSH_DELAY_MS = 1500;
const PENDING_TTL_MS = 120000;
const CONNECT_TIMEOUT_MS = 10000;
const DEFAULT_MAX_REQS = 40;
const MIN_MAX_REQS = 4;
const RATE_LIMIT_BASE_MS = 30000;
const RATE_LIMIT_MAX_MS = 300000;
const NOTICE_PAUSE_MS = 2000;
const NOTICE_PAUSE_MAX_MS = 60000;
const RESUME_GAP_MS = 250;
const CAP_PROBE_MS = 60000;
const CAP_PROBE_MAX_MS = 900000;
const PUBLISH_TIMEOUT_MS = 12000;
const PUBLISH_TRACK_MAX = 300;
const AUTH_RETRY_MS = 2000;
const AUTH_RETRY_MAX = 8;
const ACCEPTED_REASONS = /^(duplicate|exists)/i;
const SUB_LIMIT_REASON = /subscription limit|too many (concurrent )?(subscriptions|reqs)/i;
const RATE_NOTICE = /rate.?limit|too many (messages|requests|events)|slow down|too fast/i;
const AUTH_REASONS = /^auth-required|^restricted:.*auth/i;
// strfry puts "ERROR: " in front of the machine readable prefix
const bareReason = (reason) => String(reason || '').replace(/^error:\s*/i, '');
const SUB_TIERS = [/^(chat-|private-|dm-|forum-|policy-|channels-|voice-presence-|voice-signals-|voice-rooms-|edges-voice-rooms-|joined-server-|my-servers|[a-z]+-collect-)/, /^(unread-|discover-|presence-|profiles-live|events-server-|soundboard-|selfroles-|mutes-|nicks-|pages-)/, /^profile/];
const subPriority = (subId) => (SUB_TIERS[0].test(subId) ? 0 : SUB_TIERS[2].test(subId) && !SUB_TIERS[1].test(subId) ? 3 : SUB_TIERS[1].test(subId) ? 2 : 1);
// What a read limit may take from fewer relays: history, counts, names and faces. Authority, deletions, direct messages,
// private channels, voice and everything unnamed here is asked of every relay.
const TRIMMABLE = /^(chat-(?!deleted|purge|live)|th-|unread-|profiles-|profile-once-|profile-sub-|reactions-|presence-|discover-)/;
const jitter = (ms) => Math.round(ms * (0.75 + Math.random() * 0.5));

const EWMA_ALPHA = 0.3;
const ewma = (prev, sample) => prev === null ? sample : prev + EWMA_ALPHA * (sample - prev);

const HEALTH_STORAGE_KEY = 'ww_relay_health';
const HEALTH_SAVE_DEBOUNCE_MS = 2000;

const scoreLatency = (ms) => ms === null ? 50 : Math.max(0, 100 - Math.min(ms, 3000) / 30);
const scoreEose = (ms) => ms === null ? 50 : Math.max(0, 100 - Math.min(ms, 5000) / 50);
const scoreUptime = (attempts, successes) => attempts === 0 ? 50 : Math.round((successes / attempts) * 100);

const computeRank = (health) => Math.round(
  0.35 * scoreLatency(health.connectLatencyMs) +
  0.35 * scoreEose(health.eoseLatencyMs) +
  0.30 * scoreUptime(health.attempts, health.successes)
);

class RelayHealth {
  constructor(url) {
    this.url = url;
    this.connectLatencyMs = null;
    this.eoseLatencyMs = null;
    this.attempts = 0;
    this.successes = 0;
    this.rank = 50;
  }

  recordConnectAttempt() { this.attempts++; this.rank = computeRank(this); }

  recordConnectLatency(ms) {
    this.connectLatencyMs = ewma(this.connectLatencyMs, ms);
    this.rank = computeRank(this);
  }

  recordSustainedConnection() {
    this.successes++;
    this.rank = computeRank(this);
  }

  recordEoseLatency(ms) {
    this.eoseLatencyMs = ewma(this.eoseLatencyMs, ms);
    this.rank = computeRank(this);
  }

  toJSON() {
    return {
      url: this.url,
      connectLatencyMs: this.connectLatencyMs,
      eoseLatencyMs: this.eoseLatencyMs,
      attempts: this.attempts,
      successes: this.successes,
      rank: this.rank,
      ...(this.compares === true ? { compares: true } : {})
    };
  }

  static fromJSON(obj) {
    const h = new RelayHealth(obj.url);
    h.connectLatencyMs = obj.connectLatencyMs ?? null;
    h.eoseLatencyMs = obj.eoseLatencyMs ?? null;
    h.attempts = obj.attempts ?? 0;
    h.successes = obj.successes ?? 0;
    h.rank = obj.rank ?? computeRank(h);
    if (obj.compares === true) h.compares = true;
    return h;
  }
}

const lruTouch = (map, key) => {
  if (map.has(key)) { map.delete(key); map.set(key, 1); return false; }
  map.set(key, 1);
  if (map.size > SEEN_MAX) { const first = map.keys().next().value; map.delete(first); }
  return true;
};

const fnv1a = (s) => {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0; }
  return h.toString(16).padStart(8, '0');
};

const safeSubId = (subId) => subId.length <= 64 ? subId : subId.slice(0, 55) + '-' + fnv1a(subId);

const DEFAULT_BUDGET_BURST = 30;
const DEFAULT_BUDGET_REFILL_PER_SEC = 3;

class PublishBudget {
  constructor({ burstCap = DEFAULT_BUDGET_BURST, refillPerSec = DEFAULT_BUDGET_REFILL_PER_SEC } = {}) {
    this.burstCap = burstCap;
    this.refillPerSec = refillPerSec;
    this.tokens = burstCap;
    this.lastRefillAt = Date.now();
  }

  _refill() {
    const now = Date.now();
    const elapsedSec = (now - this.lastRefillAt) / 1000;
    if (elapsedSec <= 0) return;
    this.tokens = Math.min(this.burstCap, this.tokens + elapsedSec * this.refillPerSec);
    this.lastRefillAt = now;
  }

  tryConsume() {
    this._refill();
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }

  retryAfterMs() {
    this._refill();
    if (this.tokens >= 1) return 0;
    return Math.ceil((1 - this.tokens) / this.refillPerSec * 1000);
  }
}

export class RelayPool extends EventTarget {
  constructor({ relays = DEFAULT_RELAYS, verifyEvent = null, WebSocketImpl = null, storage = null, fallbackRelays = FALLBACK_RELAYS, autoRotate = true, publishBudget = {}, outboxStorage = null, noticePauseMs = NOTICE_PAUSE_MS, capProbeMs = CAP_PROBE_MS, negentropy = null, compareOptions = {} } = {}) {
    super();
    this.compare = negentropy ? new RelayCompare(this, negentropy, compareOptions) : null;
    this.noticePauseMs = noticePauseMs;
    this.capProbeMs = capProbeMs;
    this.outbox = outboxStorage ? createOutbox({ storage: outboxStorage, onChange: (c) => this._emit('outbox', c) }) : null;
    this._outboxTimer = null;
    this.urls = [...relays];
    this.relays = new Map();
    this.subs = new Map();
    this.pending = [];
    this._pendingIds = new Set();
    this.seen = new Map();
    this._reconnectTimers = new Map();
    this._acks = new Map();
    this._closed = false;
    this.verifyEvent = verifyEvent;
    this.WS = WebSocketImpl || (typeof WebSocket !== 'undefined' ? WebSocket : null);
    if (!this.WS) throw new Error('No WebSocket implementation available');

    this.storage = storage;
    this.autoRotate = autoRotate;
    this.fallbackRelays = [...fallbackRelays];
    this.health = new Map();
    this.traffic = new Map();
    for (const url of this.urls) this.health.set(url, new RelayHealth(url));
    this._loadHealth();
    this._saveHealthTimer = null;

    this._pubs = new Map();
    this._signAuth = null;
    this.readLimit = 0;
    this.budget = publishBudget === false ? null : new PublishBudget(publishBudget);
    this._budgetDrainTimer = null;

    this._debugKey = 'relayPool';
    let n = 2;
    while (debug.get(this._debugKey)) this._debugKey = 'relayPool' + n++;
    debug.register(this._debugKey, this);
  }

  // 0 reads everything from every relay. Publishing always goes to all of them.
  setReadLimit(count) {
    this.readLimit = count > 0 ? Math.floor(count) : 0;
    this._reconcileReads();
  }

  _isReader(url) {
    let place = 0;
    for (const u of this.urls) {
      if (this.relays.get(u)?.ws?.readyState !== 1) continue;
      if (u === url) return place < this.readLimit;
      place += 1;
    }
    return false;
  }

  _asks(url, subId) {
    const only = this.subs.get(subId)?.only;
    if (only) return url === only;
    return !this.readLimit || !TRIMMABLE.test(subId) || this._isReader(url);
  }

  _askedCount(subId) {
    const connected = this.connectedCount();
    if (this.subs.get(subId)?.only) return 1;
    return this.readLimit && TRIMMABLE.test(subId) ? Math.min(this.readLimit, connected) : connected;
  }

  _reconcileReads() {
    for (const [url, relay] of this.relays) {
      if (relay.ws?.readyState !== 1) continue;
      for (const subId of this.subs.keys()) {
        if (this._asks(url, subId)) { this._sendReq(url, relay, subId); continue; }
        if (relay.subIds.has(subId)) { relay.ws.send(JSON.stringify(['CLOSE', subId])); this._bump(url, 'out'); relay.subIds.delete(subId); }
        relay.queue = relay.queue.filter((id) => id !== subId);
        relay.deferred.delete(subId);
      }
      this._drainQueue(url, relay);
    }
  }

  _bump(url, dir) {
    let t = this.traffic.get(url);
    if (!t) { t = { in: 0, out: 0 }; this.traffic.set(url, t); }
    t[dir] += 1;
  }

  relayTraffic() {
    return [...this.urls].map((url) => { const t = this.traffic.get(url) || { in: 0, out: 0 }; return { url, in: t.in, out: t.out }; });
  }

  _getHealth(url) {
    let h = this.health.get(url);
    if (!h) { h = new RelayHealth(url); this.health.set(url, h); }
    return h;
  }

  _loadHealth() {
    if (!this.storage) return;
    try {
      const raw = this.storage.getItem(HEALTH_STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return;
      for (const entry of parsed) {
        if (!entry?.url) continue;
        this.health.set(entry.url, RelayHealth.fromJSON(entry));
      }
    } catch {                                                                          }
  }

  _scheduleSaveHealth() {
    if (!this.storage) return;
    if (this._saveHealthTimer) return;
    this._saveHealthTimer = setTimeout(() => {
      this._saveHealthTimer = null;
      this._saveHealthNow();
    }, HEALTH_SAVE_DEBOUNCE_MS);
  }

  _saveHealthNow() {
    if (!this.storage) return;
    const out = [];
    for (const [, h] of this.health) out.push(h.toJSON());
    safeSetItem(this.storage, this, HEALTH_STORAGE_KEY, JSON.stringify(out));
  }

  healthReport() {
    const out = [];
    for (const [, h] of this.health) out.push(h.toJSON());
    out.sort((a, b) => b.rank - a.rank);
    return out;
  }

  _maybeRotate() {
    if (!this.autoRotate || this._closed) return;
    const MIN_ACTIVE_RELAYS = 2;
    const ROTATE_GAP = 20;
    if (this.urls.length <= MIN_ACTIVE_RELAYS) return;

    const active = this.urls
      .map((url) => this._getHealth(url))
      .filter((h) => h.attempts >= 2);
    if (active.length === 0) return;
    const worst = active.reduce((a, b) => (a.rank <= b.rank ? a : b));

    const candidates = this.fallbackRelays.filter((u) => !this.urls.includes(u));
    if (candidates.length === 0) return;
    const candidateHealth = candidates.map((u) => this._getHealth(u));
    const best = candidateHealth.reduce((a, b) => (a.rank >= b.rank ? a : b));

    if (best.attempts === 0) return;
    if (best.rank - worst.rank < ROTATE_GAP) return;

    this._rotate(worst.url, best.url);
  }

  _rotate(outUrl, inUrl) {
    const idx = this.urls.indexOf(outUrl);
    if (idx === -1) return;
    this.urls[idx] = inUrl;
    this.fallbackRelays = this.fallbackRelays.filter((u) => u !== inUrl);
    this.fallbackRelays.push(outUrl);

    const old = this.relays.get(outUrl);
    if (old) {
      this._stopTimers(old);
      if (old.ws) { old.ws.onclose = null; old.ws.onerror = null; old.ws.onopen = null; old.ws.onmessage = null; try { old.ws.close(); } catch {} }
      this.relays.delete(outUrl);
    }
    const t = this._reconnectTimers.get(outUrl);
    if (t) { clearTimeout(t); this._reconnectTimers.delete(outUrl); }

    this._emit('relay-rotated', { out: outUrl, in: inUrl, outRank: this._getHealth(outUrl).rank, inRank: this._getHealth(inUrl).rank });
    if (!this._closed) this._open(inUrl);
  }

  connect() {
    this._closed = false;
    for (const url of this.urls) this._open(url);
  }

  disconnect() {
    this._closed = true;
    for (const [, t] of this._reconnectTimers) clearTimeout(t);
    this._reconnectTimers.clear();
    if (this._budgetDrainTimer) { clearTimeout(this._budgetDrainTimer); this._budgetDrainTimer = null; }
    for (const [, rec] of this._acks) { clearTimeout(rec.timer); rec.resolve(false); }
    this._acks.clear();
    for (const [, r] of this.relays) {
      this._stopTimers(r);
      if (r.ws) {
        r.ws.onclose = null; r.ws.onerror = null; r.ws.onopen = null; r.ws.onmessage = null;
        if (typeof r.ws.removeAllListeners === 'function') r.ws.removeAllListeners();
        if (typeof r.ws.on === 'function') r.ws.on('error', () => {});
        try { r.ws.close(); } catch {}
      }
    }
    this.relays.clear();
    if (this._saveHealthTimer) { clearTimeout(this._saveHealthTimer); this._saveHealthTimer = null; }
    this._saveHealthNow();
    debug.deregister(this._debugKey);
  }

  _stopTimers(relay) {
    clearTimeout(relay._connectTimer);
    clearTimeout(relay._resumeTimer);
    clearTimeout(relay._probeTimer);
    relay._resumeTimer = null;
  }

  _open(url) {
    if (this._closed) return;
    this._reconnectTimers.delete(url);
    const existing = this.relays.get(url);
    if (existing?.ws && (existing.ws.readyState === 0 || existing.ws.readyState === 1)) return;
    const relay = existing || { ws: null, status: 'connecting', subIds: new Set(), latencyMs: null, failCount: 0, reconnectDelay: 1000, _reqSentAt: null, _openedAt: null, _eoseReqSentAt: new Map(), maxReqs: DEFAULT_MAX_REQS, queue: [], blocked: new Map(), deferred: new Set(), authRequired: new Set(), authEvents: new Set(), rateLimitedUntil: 0, rateLimitLevel: 0, noticeLevel: 0, noticeAt: 0, probeWait: 0, raisedAt: 0, challenge: null, authed: false, authPending: false };
    if (!relay._eoseReqSentAt) relay._eoseReqSentAt = new Map();
    relay.status = 'connecting';
    relay.latencyMs = null;
    this.relays.set(url, relay);
    const health = this._getHealth(url);
    health.recordConnectAttempt();
    const connectStartedAt = Date.now();
    let ws;
    try { ws = new this.WS(url); }
    catch (e) { relay.status = 'error'; this._emit('relay-status', { url, status: 'error' }); return; }
    relay.ws = ws;
    const connectTimer = setTimeout(() => {
      if (relay.ws !== ws || relay.status !== 'connecting') return;
      try { ws.close(); } catch {}
    }, CONNECT_TIMEOUT_MS);
    relay._connectTimer = connectTimer;
    ws.onopen = () => {
      clearTimeout(connectTimer);
      relay.status = 'connected';
      relay._openedAt = Date.now();
      health.recordConnectLatency(relay._openedAt - connectStartedAt);
      this._scheduleSaveHealth();
      this._emit('relay-status', { url, status: 'connected' });
      relay.subIds.clear();
      relay.queue = [];
      relay.authed = false;
      relay.authFailed = false;
      relay.challenge = null;
      this.compare?.closed(url);
      this.compare?.probe(url, relay);
      for (const subId of this.subs.keys()) this._sendReq(url, relay, subId);
      if (this.readLimit) this._reconcileReads();
      this._drainPending(url, ws);
      this._scheduleOutboxFlush();
    };
    ws.onmessage = (e) => {
      this._bump(url, 'in');
      if (relay._reqSentAt && relay.latencyMs === null) {
        relay.latencyMs = Date.now() - relay._reqSentAt;
        relay._reqSentAt = null;
      }
      try { this._handle(url, typeof e.data === 'string' ? e.data : e.data.toString()); } catch (err) { this._emit('relay-message-error', { url, message: String((err && err.message) || err).slice(0, 120) }); }
    };
    ws.onerror = () => { clearTimeout(connectTimer); relay.status = 'error'; this._emit('relay-status', { url, status: 'error' }); };
    ws.onclose = () => {
      clearTimeout(connectTimer);
      relay.status = 'closed';
      this.compare?.closed(url);
      this._emit('relay-status', { url, status: 'closed' });
      const sustained = relay._openedAt && Date.now() - relay._openedAt > 5000;
      if (sustained) {
        relay.failCount = 0;
        relay.reconnectDelay = 1000;
        health.recordSustainedConnection();
        this._scheduleSaveHealth();
      } else {
        relay.failCount++;
        relay.reconnectDelay = Math.min(relay.reconnectDelay * 2, 30000);
      }

      this._maybeRotate();
      relay._openedAt = null;
      if (this._closed) return;
      if (this.readLimit) this._reconcileReads();
      const t = setTimeout(() => this._open(url), jitter(relay.reconnectDelay));
      this._reconnectTimers.set(url, t);
    };
  }

  _handle(url, raw) {
    const msg = JSON.parse(raw);
    if (!Array.isArray(msg) || msg.length < 2) return;
    let [type, subId] = msg;
    if (this.compare) {
      if (type === 'EVENT') subId = this.compare.fetching(url, subId) || subId;
      else if (type !== 'OK' && type !== 'AUTH' && this.compare.message(url, type, subId, msg[2])) return;
    }
    if (type === 'EVENT') {
      const event = msg[2];
      if (!event?.id) return;
      if (event.created_at > Math.floor(Date.now() / 1000) + 300) return;
      const sub = this.subs.get(subId);
      if (sub) {
        if (sub.seen.has(event.id)) return;
      } else if (this.seen.has(event.id)) return;
      if (this.verifyEvent) {
        try { if (!this.verifyEvent(event)) return; } catch { return; }
      }
      if (sub) {
        sub.seen.add(event.id);
        sub.items?.set(event.id, event.created_at);
        if (sub.items?.size > SEEN_MAX) sub.items.delete(sub.items.keys().next().value);
        if (sub.seen.size > SEEN_MAX) sub.seen.delete(sub.seen.values().next().value);
      }
      const firstSighting = lruTouch(this.seen, event.id);
      sub?.onEvent?.(event);
      if (firstSighting) this._emit('event', { subId, event });
    } else if (type === 'EOSE') {
      const relay = this.relays.get(url);
      const sentAt = relay?._eoseReqSentAt?.get(subId);
      if (sentAt) {
        relay._eoseReqSentAt.delete(subId);
        this._getHealth(url).recordEoseLatency(Date.now() - sentAt);
        this._scheduleSaveHealth();
      }
      if (relay) { relay.rateLimitLevel = 0; if (relay.subIds.has(subId)) relay.deferred.delete(subId); }
      // The empty answer to the live half of a compared request is not this relay having answered.
      if (this.compare?.pending(url, subId)) return;
      this.subs.get(subId)?.eosed?.add(url);
      this.compare?.heard(subId);
      this.subs.get(subId)?.onEose?.(url, this._askedCount(subId));
      this._emit('eose', { subId });
    } else if (type === 'NOTICE') {
      this._onNotice(url, String(msg[1] || ''));
      this._emit('notice', { url, message: msg[1] });
    } else if (type === 'CLOSED') {
      this._onClosed(url, subId, bareReason(msg[2]));
    } else if (type === 'AUTH') {
      this._onAuthChallenge(url, msg[1]);
    } else if (type === 'OK') {
      const accepted = msg[2] === true;
      const id = msg[1], reason = bareReason(msg[3]);
      if (accepted) this._emit('ok', { url, id });
      else this._emit('reject', { url, id, reason });
      this._onAck(url, id, accepted, reason);
    }
  }

  _sendReq(url, relay, subId) {
    const sub = this.subs.get(subId);
    if (!sub || relay.ws?.readyState !== 1 || relay.blocked.has(subId) || relay.subIds.has(subId) || !this._asks(url, subId)) return;
    if (Date.now() < relay.rateLimitedUntil) { relay.deferred.add(subId); this._scheduleResume(url, relay); return; }
    if (relay.subIds.size >= relay.maxReqs && !this._evictLowerPriority(relay, subId)) {
      if (!relay.queue.includes(subId)) {
        relay.queue.push(subId);
        relay.queue.sort((a, b) => subPriority(a) - subPriority(b));
      }
      return;
    }
    // limit 0: nothing stored, only what arrives from now on, however it is dated. What is stored is compared.
    const compared = !!this.compare?.compares(url, subId);
    relay.ws.send(JSON.stringify(['REQ', subId, ...(compared ? sub.filters.map((f) => ({ ...f, limit: 0 })) : sub.filters)]));
    this._bump(url, 'out');
    relay.subIds.add(subId);
    if (compared) this.compare.begin(url, relay, subId);
    if (!relay._reqSentAt) relay._reqSentAt = Date.now();
    if (!relay._eoseReqSentAt) relay._eoseReqSentAt = new Map();
    relay._eoseReqSentAt.set(subId, Date.now());
  }

  _drainQueue(url, relay) {
    while (relay.queue.length && relay.subIds.size < relay.maxReqs && Date.now() >= relay.rateLimitedUntil) {
      const subId = relay.queue.shift();
      this._sendReq(url, relay, subId);
    }
  }

  _scheduleResume(url, relay, gap = 0) {
    if (relay._resumeTimer) return;
    relay._resumeTimer = setTimeout(() => {
      relay._resumeTimer = null;
      if (this._closed) return;
      if (Date.now() < relay.rateLimitedUntil) { this._scheduleResume(url, relay); return; }
      const [next] = [...relay.deferred].sort((a, b) => subPriority(a) - subPriority(b));
      if (next !== undefined) {
        relay.deferred.delete(next);
        relay.subIds.delete(next);
        this._sendReq(url, relay, next);
      }
      if (relay.deferred.size) this._scheduleResume(url, relay, RESUME_GAP_MS);
      else this._drainQueue(url, relay);
    }, Math.max(gap, relay.rateLimitedUntil - Date.now()));
  }

  _evictLowerPriority(relay, incoming) {
    const incomingPriority = subPriority(incoming);
    let victim = null;
    for (const subId of relay.subIds) {
      if (subPriority(subId) <= incomingPriority) continue;
      if (!victim || subPriority(subId) > subPriority(victim)) victim = subId;
    }
    if (!victim) return false;
    this._parkSub(relay, victim);
    return true;
  }

  _parkSub(relay, subId) {
    for (const [url, r] of this.relays) if (r === relay) this.compare?.drop(url, subId);
    if (relay.ws?.readyState === 1) relay.ws.send(JSON.stringify(['CLOSE', subId]));
    relay.subIds.delete(subId);
    relay.deferred.delete(subId);
    relay._eoseReqSentAt?.delete(subId);
    if (!relay.queue.includes(subId)) relay.queue.push(subId);
    relay.queue.sort((a, b) => subPriority(a) - subPriority(b));
  }

  _onNotice(url, message) {
    const relay = this.relays.get(url);
    if (!relay) return;
    if (!SUB_LIMIT_REASON.test(message)) {
      if (RATE_NOTICE.test(message)) this._onRateNotice(url, relay);
      return;
    }
    let dropped = null;
    for (const [subId, sentAt] of relay._eoseReqSentAt || []) {
      if (!relay.subIds.has(subId)) continue;
      if (!dropped || subPriority(subId) > subPriority(dropped) || (subPriority(subId) === subPriority(dropped) && sentAt >= relay._eoseReqSentAt.get(dropped))) dropped = subId;
    }
    if (!dropped) return;
    this._parkSub(relay, dropped);
    this._capped(url, relay);
  }

  // A notice does not say which message was refused, so every request still unanswered is asked again after the pause.
  _onRateNotice(url, relay) {
    const now = Date.now();
    if (now < relay.rateLimitedUntil) return;
    relay.noticeLevel = now - relay.noticeAt > NOTICE_PAUSE_MAX_MS ? 1 : relay.noticeLevel + 1;
    relay.noticeAt = now;
    relay.rateLimitedUntil = now + Math.min(this.noticePauseMs * 2 ** (relay.noticeLevel - 1), NOTICE_PAUSE_MAX_MS);
    for (const subId of relay._eoseReqSentAt?.keys() || []) if (relay.subIds.has(subId)) relay.deferred.add(subId);
    this._scheduleResume(url, relay);
  }

  _capped(url, relay) {
    relay.maxReqs = Math.max(MIN_MAX_REQS, relay.subIds.size);
    const early = Date.now() - relay.raisedAt < this.capProbeMs;
    relay.probeWait = early && relay.probeWait ? Math.min(relay.probeWait * 2, CAP_PROBE_MAX_MS) : relay.probeWait || this.capProbeMs;
    clearTimeout(relay._probeTimer);
    this._scheduleProbe(url, relay);
  }

  _scheduleProbe(url, relay) {
    relay._probeTimer = setTimeout(() => {
      if (this._closed || relay.maxReqs >= DEFAULT_MAX_REQS) return;
      if (relay.queue.length) {
        relay.maxReqs += 1;
        relay.raisedAt = Date.now();
        this._drainQueue(url, relay);
      }
      this._scheduleProbe(url, relay);
    }, relay.probeWait);
    relay._probeTimer.unref?.();
  }

  _onClosed(url, subId, reason) {
    const relay = this.relays.get(url);
    if (!relay) return;
    relay.subIds.delete(subId);
    relay._eoseReqSentAt?.delete(subId);
    const code = reason.split(':')[0].toLowerCase();
    if (code === 'auth-required') {
      relay.authRequired.add(subId);
      this._maybeAuth(url);
    } else if (SUB_LIMIT_REASON.test(reason)) {
      this._capped(url, relay);
      this._sendReq(url, relay, subId);
    } else if (code === 'rate-limited') {
      relay.rateLimitLevel += 1;
      relay.rateLimitedUntil = Date.now() + Math.min(RATE_LIMIT_BASE_MS * 2 ** (relay.rateLimitLevel - 1), RATE_LIMIT_MAX_MS);
      relay.deferred.add(subId);
      this._scheduleResume(url, relay);
    } else {
      relay.blocked.set(subId, reason);
    }
    this._emit('sub-closed', { url, subId, reason });
    this._drainQueue(url, relay);
  }

  setAuthSigner(signer) {
    this._signAuth = signer;
    for (const url of this.relays.keys()) this._maybeAuth(url);
  }

  _onAuthChallenge(url, challenge) {
    const relay = this.relays.get(url);
    if (!relay || typeof challenge !== 'string') return;
    relay.challenge = challenge;
    relay.authed = false;
    relay.authTries = 0;
    this._maybeAuth(url);
  }

  async _maybeAuth(url) {
    const relay = this.relays.get(url);
    if (!relay?.challenge || !this._signAuth || relay.authPending || relay.authed || relay.authFailed || relay.ws?.readyState !== 1) return;
    relay.authPending = true;
    let signed = null;
    try {
      signed = await this._signAuth({ kind: 22242, created_at: Math.floor(Date.now() / 1000), tags: [['relay', url], ['challenge', relay.challenge]], content: '' });
    } catch {}
    relay.authPending = false;
    if (signed?.id && relay.ws?.readyState === 1) {
      relay.authEvents.add(signed.id);
      relay.ws.send(JSON.stringify(['AUTH', signed]));
      this._bump(url, 'out');
    } else if ((relay.authTries = (relay.authTries || 0) + 1) <= AUTH_RETRY_MAX) {
      setTimeout(() => this._maybeAuth(url), AUTH_RETRY_MS);
    }
  }

  _onAuthAccepted(url, relay) {
    relay.authed = true;
    const subIds = [...relay.authRequired];
    relay.authRequired.clear();
    for (const subId of subIds) this._sendReq(url, relay, subId);
    for (const rec of this._pubs.values()) {
      if (rec.fail.get(url) && AUTH_REASONS.test(rec.fail.get(url)) && relay.ws?.readyState === 1) {
        rec.fail.delete(url);
        relay.ws.send(JSON.stringify(['EVENT', rec.event]));
        this._bump(url, 'out');
      }
    }
  }

  _track(event, sentTo) {
    if (!event?.id) return null;
    let rec = this._pubs.get(event.id);
    if (!rec) {
      rec = { id: event.id, event, sent: new Set(), ok: new Set(), fail: new Map(), state: 'pending', timer: null, at: Date.now() };
      this._pubs.set(event.id, rec);
      while (this._pubs.size > PUBLISH_TRACK_MAX) this._pubs.delete(this._pubs.keys().next().value);
    }
    for (const url of sentTo) rec.sent.add(url);
    if (rec.timer) clearTimeout(rec.timer);
    rec.timer = setTimeout(() => this._settlePublish(rec, true), PUBLISH_TIMEOUT_MS);
    this._emitPublish(rec);
    return rec;
  }

  _onAck(url, id, accepted, reason) {
    const relay = this.relays.get(url);
    if (relay?.authEvents.has(id)) {
      relay.authEvents.delete(id);
      if (accepted) this._onAuthAccepted(url, relay);
      else { relay.authFailed = true; this._emit('auth-failed', { url, reason }); }
      return;
    }
    const rec = this._pubs.get(id);
    if (!rec) { this._settleAck(id, accepted); return; }
    if (accepted || ACCEPTED_REASONS.test(reason)) { rec.ok.add(url); rec.fail.delete(url); }
    else {
      rec.fail.set(url, reason || 'rejected');
      if (AUTH_REASONS.test(reason)) { if (relay) { relay.authRequired.add('pub:' + id); this._maybeAuth(url); } }
    }
    this._settlePublish(rec, false);
  }

  _settlePublish(rec, timedOut) {
    const answered = rec.ok.size + rec.fail.size;
    const next = rec.ok.size > 0 ? 'sent' : (timedOut || (rec.sent.size > 0 && answered >= rec.sent.size && ![...rec.fail.values()].some((r) => AUTH_REASONS.test(r)))) ? 'failed' : 'pending';
    if (rec.state === 'sent' && next === 'failed') return;
    rec.state = next;
    if (this.outbox && (next === 'sent' || (next === 'failed' && !timedOut))) this.outbox.settle(rec.id);
    if (next !== 'pending' && rec.timer) { clearTimeout(rec.timer); rec.timer = null; }
    this._emitPublish(rec);
    if (next !== 'pending') this._settleAck(rec.id, next === 'sent');
  }

  _emitPublish(rec) {
    this._emit('publish-status', this.publishStatus(rec.id));
  }

  publishStatus(id) {
    const rec = this._pubs.get(id);
    if (!rec) return null;
    const waiting = !!this.outbox && this.outbox.has(id) && (rec.state === 'failed' || (rec.state === 'pending' && !rec.sent.size && !this.connectedCount()));
    return { id, state: waiting ? 'queued' : rec.state, ok: rec.ok.size, failed: rec.fail.size, total: Math.max(rec.sent.size, this.connectedCount()), failures: [...rec.fail].map(([url, reason]) => ({ url, reason })) };
  }

  eoseFromAll(done, timeoutMs = 0) {
    const seen = new Set();
    let fired = false;
    const fire = () => {
      if (fired) return;
      fired = true;
      clearTimeout(timer);
      done();
    };
    const timer = timeoutMs ? setTimeout(fire, timeoutMs) : null;
    return (url, asked) => {
      seen.add(url);
      if (seen.size >= Math.max(1, asked ?? this.connectedCount())) fire();
    };
  }

  connectedCount() {
    let n = 0;
    for (const [, r] of this.relays) if (r.ws?.readyState === 1) n++;
    return n;
  }

  retryPublish(id) {
    const rec = this._pubs.get(id);
    if (!rec) return false;
    rec.ok.clear();
    rec.fail.clear();
    rec.sent.clear();
    rec.state = 'pending';
    const sentTo = new Set();
    for (const [url, relay] of this.relays) {
      if (relay.ws?.readyState === 1) { relay.ws.send(JSON.stringify(['EVENT', rec.event])); this._bump(url, 'out'); sentTo.add(url); }
    }
    this._track(rec.event, sentTo);
    return sentTo.size > 0;
  }

  // only: ask this one relay and no other.
  subscribe(subId, filters, onEvent, onEose, { only = null } = {}) {
    subId = safeSubId(subId);
    const previous = this.subs.get(subId);
    const changed = !!previous && JSON.stringify(previous.filters) !== JSON.stringify(filters);
    const staged = !!this.compare?.staged(subId, filters);
    const kept = previous && !changed ? previous : null;
    this.subs.set(subId, { filters, only, onEvent, onEose, seen: new Set(), eosed: kept?.eosed || new Set(), full: kept?.full || new Set(), items: staged ? kept?.items || new Map() : null });
    // The same request again: what is on the wire stays, and comparisons under way now answer to the new listener.
    if (kept) this.compare?.adopt(subId, this.subs.get(subId));
    for (const [url, relay] of this.relays) {
      relay.blocked.delete(subId);
      if (changed) this.compare?.drop(url, subId);
      if (changed && relay.ws?.readyState === 1 && relay.subIds.has(subId)) {
        relay.ws.send(JSON.stringify(['CLOSE', subId]));
        relay.subIds.delete(subId);
      }
      this._sendReq(url, relay, subId);
    }
    return subId;
  }

  unsubscribe(subId) {
    subId = safeSubId(subId);
    for (const [url, relay] of this.relays) {
      if (relay.ws?.readyState === 1 && relay.subIds.has(subId)) {
        relay.ws.send(JSON.stringify(['CLOSE', subId]));
        relay.subIds.delete(subId);
      }
      relay.queue = relay.queue.filter((id) => id !== subId);
      relay.deferred.delete(subId);
      relay.authRequired.delete(subId);
      relay.blocked.delete(subId);
      this.compare?.drop(url, subId);
      this._drainQueue(url, relay);
    }
    this.subs.delete(subId);
  }

  _scheduleOutboxFlush() {
    if (!this.outbox || this._outboxTimer || this._closed) return;
    this._outboxTimer = setTimeout(() => {
      this._outboxTimer = null;
      if (this._closed || !this.connectedCount()) return;
      for (const event of this.outbox.events()) {
        const rec = this._pubs.get(event.id);
        if (this.pending.some((e) => e.event?.id === event.id && !e.sentTo?.size) || (rec && rec.state === 'pending')) continue;
        this.publish(event);
      }
    }, OUTBOX_FLUSH_DELAY_MS);
  }

  outboxEvents() { return this.outbox ? this.outbox.events() : []; }

  outboxCount() { return this.outbox ? this.outbox.count() : 0; }

  publish(event) {
    if (this.outbox) this.outbox.add(event);
    if (this.budget && !this.budget.tryConsume()) {
      this._emit('rate-limited', { retryAfterMs: this.budget.retryAfterMs() });
      this._queuePending(event, new Set());
      this._scheduleBudgetDrain();
      return false;
    }
    let sent = false;
    let anyDisconnected = false;
    const sentTo = new Set();
    for (const [url, relay] of this.relays) {
      if (relay.ws?.readyState === 1) {
        relay.ws.send(JSON.stringify(['EVENT', event]));
        this._bump(url, 'out');
        sent = true;
        sentTo.add(url);
      } else {
        anyDisconnected = true;
      }
    }
    this._track(event, sentTo);
    if (anyDisconnected || !sent) this._queuePending(event, sentTo);
    else if (event?.id) this._pendingIds.delete(event.id);
    return sent;
  }

  budgetStatus() {
    if (!this.budget) return { enabled: false };
    this.budget._refill();
    return { enabled: true, tokens: this.budget.tokens, burstCap: this.budget.burstCap, refillPerSec: this.budget.refillPerSec, retryAfterMs: this.budget.retryAfterMs() };
  }

  _scheduleBudgetDrain() {
    if (this._budgetDrainTimer || !this.budget || this._closed) return;
    const delay = Math.max(50, this.budget.retryAfterMs());
    this._budgetDrainTimer = setTimeout(() => {
      this._budgetDrainTimer = null;
      if (this._closed) return;
      let anyOpen = false;
      for (const [url, relay] of this.relays) {
        if (relay.ws?.readyState === 1) { anyOpen = true; this._drainPending(url, relay.ws); }
      }

      if (!anyOpen && this.pending.length > 0 && this.budget.retryAfterMs() > 0) this._scheduleBudgetDrain();
    }, delay);
  }

  _queuePending(event, sentTo) {
    if (event?.id && this._pendingIds.has(event.id)) {
      const existing = this.pending.find((p) => p.event?.id === event.id);
      if (existing) { for (const url of sentTo) existing.sentTo.add(url); }
      return;
    }
    this._dropSuperseded(event);
    if (event?.id) this._pendingIds.add(event.id);
    this.pending.push({ event, sentTo, ts: Date.now() });
    while (this.pending.length > PENDING_MAX) {
      const dropped = this.pending.shift();
      if (dropped.event?.id) this._pendingIds.delete(dropped.event.id);
    }
  }

  // A relay that opens later needs only the newest version of a replaceable event, not every one waiting for it.
  _dropSuperseded(event) {
    if (!(event?.kind >= 30000 && event.kind < 40000)) return;
    const address = (e) => e.kind + ':' + e.pubkey + ':' + (e.tags?.find((t) => t[0] === 'd')?.[1] || '');
    const mine = address(event);
    this.pending = this.pending.filter((entry) => {
      const older = entry.event?.kind === event.kind && address(entry.event) === mine && entry.event.created_at < event.created_at;
      if (older) this._pendingIds.delete(entry.event.id);
      return !older;
    });
  }

  publishAndWait(event, { timeoutMs = 8000 } = {}) {
    const sent = this.publish(event);
    if (!event?.id) return Promise.resolve(sent);
    return new Promise((resolve) => {
      const prior = this._acks.get(event.id);
      if (prior) clearTimeout(prior.timer);
      const settle = (ok) => {
        const rec = this._acks.get(event.id);
        if (rec) { clearTimeout(rec.timer); this._acks.delete(event.id); }
        resolve(ok);
      };
      const timer = setTimeout(() => settle(false), timeoutMs);
      this._acks.set(event.id, { resolve: settle, timer });
    });
  }

  _settleAck(id, accepted) {
    const rec = this._acks.get(id);
    if (rec) rec.resolve(accepted);
  }

  _drainPending(url, ws) {
    const cutoff = Date.now() - PENDING_TTL_MS;
    this.pending = this.pending.filter((entry) => {
      const alive = entry.ts >= cutoff;
      if (!alive && entry.event?.id) this._pendingIds.delete(entry.event.id);
      return alive;
    });
    if (ws) {
      for (const entry of this.pending) {
        if (!entry.sentTo) entry.sentTo = new Set();
        if (entry.sentTo.has(url)) continue;
        ws.send(JSON.stringify(['EVENT', entry.event]));
        entry.sentTo.add(url);
        this._track(entry.event, [url]);
      }
    }
    // An event waits until every relay in the set has had it, not only those open right now, or until it is stale.
    this.pending = this.pending.filter((entry) => {
      const everyRelay = this.relays.size > 0 && [...this.relays.keys()].every((u) => entry.sentTo?.has(u));
      if (everyRelay && entry.event?.id) this._pendingIds.delete(entry.event.id);
      return !everyRelay;
    });
  }

  isConnected() {
    for (const [, r] of this.relays) if (r.ws?.readyState === 1) return true;
    return false;
  }

  status() {
    const out = [];
    for (const [url, r] of this.relays) out.push({ url, status: r.status, latencyMs: r.latencyMs });
    return out;
  }

  defaultRelays() { return [...DEFAULT_RELAYS]; }

  relayList() { return [...this.urls]; }

  addRelay(url) {
    const clean = normalizeRelayUrl(url);
    if (!clean) throw new Error('Relay URL must start with wss:// or ws://');
    if (this.urls.includes(clean)) return false;
    this.urls.push(clean);
    if (!this.health.has(clean)) this.health.set(clean, new RelayHealth(clean));
    this._open(clean);
    this._emit('relays', { urls: this.relayList() });
    return true;
  }

  removeRelay(url) {
    const i = this.urls.indexOf(url);
    if (i < 0) return false;
    if (this.urls.length === 1) throw new Error('Keep at least one relay');
    this.urls.splice(i, 1);
    const t = this._reconnectTimers.get(url);
    if (t) { clearTimeout(t); this._reconnectTimers.delete(url); }
    const r = this.relays.get(url);
    if (r) {
      this._stopTimers(r);
      if (r.ws) {
        r.ws.onclose = null; r.ws.onerror = null; r.ws.onopen = null; r.ws.onmessage = null;
        if (typeof r.ws.on === 'function') r.ws.on('error', () => {});
        try { r.ws.close(); } catch {}
      }
      this.relays.delete(url);
    }
    if (this.readLimit) this._reconcileReads();
    this._emit('relays', { urls: this.relayList() });
    return true;
  }

  setRelays(urls) {
    const next = [...new Set((urls || []).map(normalizeRelayUrl).filter(Boolean))];
    if (!next.length) throw new Error('Keep at least one relay');
    for (const u of next) this.addRelay(u);
    for (const u of [...this.urls]) if (!next.includes(u)) this.removeRelay(u);
    return this.relayList();
  }

  reconnectRelay(url) {
    if (!this.urls.includes(url)) return false;
    const r = this.relays.get(url);
    if (r && r.ws && r.ws.readyState === 1) return true;
    this._open(url);
    return true;
  }

  heal() {
    for (const [url, r] of this.relays) {
      if (!r.ws || r.ws.readyState === 2 || r.ws.readyState === 3) {
        r.reconnectDelay = 1000;
        this._open(url);
      }
    }
  }

  _emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }
}

export const createRelayPool = (opts) => new RelayPool(opts);
export { RelayHealth };
