import { dtag, replaceableTs } from './dtag.js';
import { createPolicyStore } from './policy/store.js';
import { bitsOf, positionOf } from './policy/resolve.js';
import { deniedSince, lineOf, admissionTag } from './policy/decide.js';
import { MODERATION } from './policy/bits.js';
import { slowmodeOf, slowmodeFor, slowmodeHidden } from './policy/slowmode.js';
import { workOwed, workMissing } from './policy/verification.js';
import { botAllows, botHidden } from './policy/bots.js';
import { quorum } from './capabilities/health.js';

const AUDIT_LOG_MAX = 200;
const KICK_HOLD_S = 10;
const NICK_MAX = 32;
const nowSec = () => Math.floor(Date.now() / 1000);
const EMPTY = JSON.stringify({ banned: [], timeouts: {}, kickedAt: {}, serverKicks: {}, voiceMods: {}, modNicks: {}, muted: {} });

export class Bans extends EventTarget {
  constructor({ relayPool, auth = null, roles = null, policy = null }) {
    super();
    if (!relayPool) throw new Error('Bans: relayPool required');
    this.pool = relayPool; this.auth = auth; this.roles = roles;
    this.policy = policy || roles?.policy || createPolicyStore({ relayPool, auth });
    this.store = new Map();
    const total = this.pool.urls?.length;
    this._goodAsOf = total && this.pool.connectedCount ? 0 : null;
    this.pool.addEventListener?.('relay-status', () => this._health());
    this._health();

    this.auditLog = [];
    this._audited = new Set();
    this._seen = new Map();
    this.policy.addEventListener('updated', (e) => this._derive(e.detail.serverId));
  }

  _derive(serverId) {
    const s = this.policy.state(serverId);
    const data = {
      banned: [...s.banned].sort(),
      timeouts: Object.fromEntries([...s.timeouts].sort().map(([pk, expiry]) => [pk, { expiry }])),
      kickedAt: Object.fromEntries([...s.kickedAt].sort()),
      serverKicks: Object.fromEntries([...s.serverKickedAt].sort()),
      voiceMods: Object.fromEntries([...s.voiceMods].sort()),
      modNicks: Object.fromEntries([...s.nicks].sort()),
      muted: Object.fromEntries([...s.muted].sort().map(([channel, who]) => [channel, [...who.keys()].sort()]))
    };
    for (const act of [...s.actions].reverse()) {
      if (this._audited.has(act.id)) continue;
      this._audited.add(act.id);
      this._recordAudit({ serverId, ns: act.type, pubkey: act.target, actor: act.by, action: act.action, at: act.at, eventId: act.id });
    }
    const print = JSON.stringify(data);
    if (print === (this._seen.get(serverId) || EMPTY)) return;
    this._seen.set(serverId, print);
    this.store.set(serverId, data);
    this.dispatchEvent(new CustomEvent('updated', { detail: { serverId, data } }));
  }

  _state(serverId) { return serverId ? this.policy.state(serverId) : null; }

  kickedFromServerAt(serverId, pubkey) { return this._state(serverId)?.serverKickedAt.get(pubkey) || 0; }
  moderatorNick(serverId, pubkey) { return this._state(serverId)?.nicks.get(pubkey) || null; }

  isBanned(serverId, pubkey) { return !!this._state(serverId)?.banned.has(pubkey); }
  isKicked(serverId, pubkey, since = null) {
    const at = this.kickedAt(serverId, pubkey);
    if (!at) return false;
    return since == null ? nowSec() - at < KICK_HOLD_S : at >= since;
  }
  kickedAt(serverId, pubkey) { return this._state(serverId)?.kickedAt.get(pubkey) || 0; }
  voiceMod(serverId, pubkey) { return this._state(serverId)?.voiceMods.get(pubkey) || null; }
  mutedSince(serverId, channelId, pubkey) {
    const state = this._state(serverId);
    const since = state ? lineOf(state, channelId).map((id) => state.muted.get(id)?.get(pubkey)).filter((at) => at !== undefined) : [];
    return since.length ? Math.min(...since) : null;
  }
  isMuted(serverId, channelId, pubkey) { return this.mutedSince(serverId, channelId, pubkey) !== null; }

  isTimedOut(serverId, pubkey) {
    const expiry = this._state(serverId)?.timeouts.get(pubkey);
    return !!expiry && expiry > nowSec();
  }

  can(serverId, pubkey, permission, channelId = null) {
    return !serverId || this.policy.decide(serverId, pubkey, permission, { channel: channelId }).allow;
  }

  refuses(serverId, channelId, pubkey, permission, atSec = nowSec()) {
    if (!serverId) return false;
    return this.isBanned(serverId, pubkey) || this.isTimedOut(serverId, pubkey) || this.channelRefuses(serverId, channelId, pubkey, permission, atSec);
  }

  botOf(serverId, pubkey) { return this._state(serverId)?.bots.get(pubkey) || null; }
  // Kept apart from refuses(): a bot's post is held and shown once its grant is read, never thrown away.
  botRefuses(serverId, channelId, pubkey, atSec = nowSec()) {
    const state = this._state(serverId);
    return !!state?.bots.has(pubkey) && !botAllows(state, pubkey, channelId, atSec, { goodAsOf: this.goodAsOf(serverId) });
  }

  // Null while most relays answer. Otherwise the time that stopped being so, and nothing a bot said since is shown:
  // the relays that are gone may be the ones holding its revocation.
  goodAsOf() { return this._goodAsOf; }
  _health() {
    const total = this.pool.urls?.length;
    if (!total || !this.pool.connectedCount) return;
    const healthy = this.pool.connectedCount() >= quorum(total);
    if (healthy === (this._goodAsOf === null)) return;
    this._goodAsOf = healthy ? null : nowSec();
    this.dispatchEvent(new CustomEvent('health', { detail: { healthy } }));
    for (const serverId of this.policy.servers?.keys() || []) if (this.policy.state(serverId).bots.size) this.policy.dispatchEvent(new CustomEvent('updated', { detail: { serverId } }));
  }

  channelRefuses(serverId, channelId, pubkey, permission, atSec = nowSec()) {
    const mutedAt = channelId ? this.mutedSince(serverId, channelId, pubkey) : null;
    if (mutedAt !== null && atSec >= mutedAt) return true;
    const since = deniedSince({ state: this.policy.state(serverId), subject: pubkey, permission, channel: channelId });
    return since !== null && atSec >= since;
  }

  slowmodeSet(serverId, channelId) { return serverId ? slowmodeOf(this.policy.state(serverId), channelId)?.seconds || 0 : 0; }
  slowmodeSince(serverId, channelId) { return serverId ? slowmodeOf(this.policy.state(serverId), channelId)?.since || 0 : 0; }
  slowmodeFor(serverId, channelId, pubkey) { return serverId ? slowmodeFor(this.policy.state(serverId), pubkey, channelId) : 0; }
  workOwed(serverId, channelId, pubkey) { return serverId ? workOwed(this.policy.state(serverId), pubkey, channelId) : 0; }
  workMissing(serverId, channelId, pubkey, id, atSec) { return !!serverId && workMissing(this.policy.state(serverId), pubkey, channelId, id, atSec); }
  tooSoon(serverId, channelId, messages) {
    const state = this.policy.state(serverId);
    return new Set([...slowmodeHidden(state, channelId, messages), ...botHidden(state, channelId, messages, { goodAsOf: this.goodAsOf(serverId) })]);
  }

  sendRefusal(serverId, channelId, pubkey) {
    const verdict = this.policy.decide(serverId, pubkey, 'send', { channel: channelId });
    if (verdict.allow) return '';
    return verdict.reason === 'banned' || verdict.reason === 'timed-out' ? 'banned-or-timed-out' : verdict.reason;
  }

  // The same engine every reader runs decides whether an action would count, so a role of any name works.
  _assertMay(serverId, bit, target) {
    if (!this.auth?.isLoggedIn()) throw new Error('Not logged in');
    if (!this.policy || !serverId) return;
    const verdict = this.policy.decide(serverId, this.auth.pubkey, bit, { target });
    if (verdict.allow) return;
    if (verdict.reason === 'outranked') throw new Error(target === this.policy.state(serverId).owner ? 'Cannot take action against the server owner' : 'They rank as high as you or higher here');
    throw new Error('Insufficient permissions');
  }

  async ban(serverId, pubkey) {
    this._assertMay(serverId, 'ban', pubkey);
    const dTag = dtag('ban', serverId, pubkey);
    const signed = await this.auth.sign({
      kind: 30078, created_at: replaceableTs(),
      tags: [['d', dTag], ['s', serverId]],
      content: JSON.stringify({ action: 'ban', pubkey, timestamp: Math.floor(Date.now() / 1000) })
    });
    this.pool.publish(signed);
    this.audit?.record(serverId, 'ban', { subject: pubkey });
  }

  async unban(serverId, pubkey) {
    this._assertMay(serverId, 'ban', pubkey);
    const dTag = dtag('unban', serverId, pubkey);
    const signed = await this.auth.sign({
      kind: 30078, created_at: replaceableTs(),
      tags: [['d', dTag], ['s', serverId]],
      content: JSON.stringify({ action: 'unban', pubkey, timestamp: Math.floor(Date.now() / 1000) })
    });
    this.pool.publish(signed);
    this.audit?.record(serverId, 'unban', { subject: pubkey });
  }

  async timeout(serverId, pubkey, minutes) {
    this._assertMay(serverId, 'timeout', pubkey);
    const expiry = Math.floor(Date.now() / 1000) + (minutes * 60);
    const dTag = dtag('timeout', serverId, pubkey);
    const signed = await this.auth.sign({
      kind: 30078, created_at: replaceableTs(),
      tags: [['d', dTag], ['s', serverId]],
      content: JSON.stringify({ action: 'timeout', pubkey, expiry })
    });
    this.pool.publish(signed);
    this.audit?.record(serverId, 'timeout', { subject: pubkey, minutes });
  }

  async clearTimeout(serverId, pubkey) {
    this._assertMay(serverId, 'timeout', pubkey);
    const dTag = dtag('timeout', serverId, pubkey);
    const signed = await this.auth.sign({
      kind: 30078, created_at: replaceableTs(),
      tags: [['d', dTag], ['s', serverId]],
      content: JSON.stringify({ action: 'timeout', pubkey, expiry: Math.floor(Date.now() / 1000) - 1 })
    });
    this.pool.publish(signed);
    this.audit?.record(serverId, 'timeout-lifted', { subject: pubkey });
  }

  _mayModerate(serverId, author, target, action) {
    const s = this.policy.state(serverId);
    if (target === s.owner) return false;
    return author === s.owner || (bitsOf(s, author).has(MODERATION[action]) && positionOf(s, author) > positionOf(s, target));
  }

  async kickFromVoice(serverId, pubkey, { quiet = false } = {}) {
    if (!this.auth?.isLoggedIn()) throw new Error('Not logged in');
    if (serverId) this._assertMay(serverId, 'kick', pubkey);
    const signed = await this.auth.sign({
      kind: 30078, created_at: replaceableTs(),
      tags: [['d', dtag('kick', pubkey)], ...(serverId ? [['s', serverId]] : [])], content: ''
    });
    this.pool.publish(signed);
    if (serverId && !quiet) this.audit?.record(serverId, 'voice-disconnect', { subject: pubkey });
  }

  async mute(serverId, channelId, pubkey) {
    this._assertMay(serverId, 'mute', pubkey);
    const dTag = dtag('mute', serverId, channelId, pubkey);
    const signed = await this.auth.sign({
      kind: 30078, created_at: replaceableTs(),
      tags: [['d', dTag], ['s', serverId], ['channel', channelId]],
      content: JSON.stringify({ action: 'mute', pubkey, channelId, timestamp: Math.floor(Date.now() / 1000) })
    });
    this.pool.publish(signed);
    this.audit?.record(serverId, 'mute', { subject: pubkey, channel: channelId });
  }

  async unmute(serverId, channelId, pubkey) {
    this._assertMay(serverId, 'mute', pubkey);
    const dTag = dtag('mute', serverId, channelId, pubkey);
    const signed = await this.auth.sign({
      kind: 30078, created_at: replaceableTs(),
      tags: [['d', dTag], ['s', serverId], ['channel', channelId]],
      content: JSON.stringify({ action: 'unmute', pubkey, channelId, timestamp: Math.floor(Date.now() / 1000) })
    });
    this.pool.publish(signed);
    this.audit?.record(serverId, 'unmute', { subject: pubkey, channel: channelId });
  }

  async setVoiceMod(serverId, pubkey, patch) {
    this._assertMay(serverId, 'voice-moderate', pubkey);
    const was = this.voiceMod(serverId, pubkey) || {};
    const next = { mute: !!was.mute, deaf: !!was.deaf, ...patch };
    if (patch.moveTo) next.moveAt = nowSec();
    const signed = await this.auth.sign({
      kind: 30078, created_at: replaceableTs(),
      tags: [['d', dtag('vmod', serverId, pubkey)], ['s', serverId]],
      content: JSON.stringify({ action: 'vmod', pubkey, ...next })
    });
    this.pool.publish(signed);
    this.audit?.record(serverId, 'voice-moderate', { subject: pubkey, detail: next.moveTo && patch.moveTo ? 'moved to ' + next.moveTo : 'server mute ' + (next.mute ? 'on' : 'off') + ', deafen ' + (next.deaf ? 'on' : 'off') });
  }

  async kickFromServer(serverId, pubkey) {
    this._assertMay(serverId, 'ban', pubkey);
    const signed = await this.auth.sign({
      kind: 30078, created_at: replaceableTs(),
      tags: [['d', dtag('srvkick', serverId, pubkey)], ['s', serverId]],
      content: JSON.stringify({ action: 'srvkick', pubkey })
    });
    this.pool.publish(signed);
    this.audit?.record(serverId, 'server-kick', { subject: pubkey });
    await this.kickFromVoice(serverId, pubkey, { quiet: true });
  }

  async setNickname(serverId, pubkey, nick) {
    this._assertMay(serverId, 'nicknames', pubkey);
    const clean = String(nick || '').replace(/\s+/g, ' ').trim().slice(0, NICK_MAX);
    const signed = await this.auth.sign({
      kind: 30078, created_at: replaceableTs(),
      tags: [['d', dtag('modnick', serverId, pubkey)], ['s', serverId]],
      content: JSON.stringify({ action: 'modnick', pubkey, nick: clean })
    });
    this.pool.publish(signed);
    this.audit?.record(serverId, 'nickname', { subject: pubkey, detail: clean });
    return clean;
  }

  async keep(serverId, items) {
    if (!this.auth?.isLoggedIn()) throw new Error('Not logged in');
    const signed = [];
    for (const item of items) {
      const { ns, pubkey, channel } = item;
      const action = ns === 'mute' ? (item.since ? 'mute' : 'unmute') : ns;
      const body = ns === 'timeout' ? { expiry: item.expiry }
        : ns === 'mute' ? { channelId: channel, ...(item.since ? { since: item.since } : {}) }
        : ns === 'vmod' ? { mute: item.mute, deaf: item.deaf }
        : ns === 'modnick' ? { nick: item.nick }
        : ns === 'admit' ? { admitted: true }
        : { timestamp: nowSec() };
      signed.push(await this.auth.sign({
        kind: 30078, created_at: replaceableTs(),
        tags: [['d', ns === 'mute' ? dtag('mute', serverId, channel, pubkey) : dtag(ns, serverId, pubkey)], ['s', serverId], ...(ns === 'mute' ? [['channel', channel]] : []), ...(ns === 'admit' ? [['t', admissionTag(serverId)]] : [])],
        content: JSON.stringify({ action, pubkey, ...body })
      }));
    }
    for (const event of signed) { this.pool.publish(event); this.policy.ingest(serverId, event); }
    this.policy.flush(serverId);
    return signed.length;
  }

  getAuditLog(serverId = null) {
    return serverId ? this.auditLog.filter((e) => e.serverId === serverId) : this.auditLog.slice();
  }

  _emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }

  _recordAudit(entry) {
    this.auditLog.unshift(entry);
    this.auditLog.sort((a, b) => b.at - a.at);
    if (this.auditLog.length > AUDIT_LOG_MAX) this.auditLog.length = AUDIT_LOG_MAX;
    this._emit('audit', { entry });
  }

  subscribe(serverId) { this.policy.subscribe(serverId, 'bans'); }

  unsubscribe(serverId) { this.policy.unsubscribe(serverId, 'bans'); }
}

export const createBans = (opts) => new Bans(opts);
