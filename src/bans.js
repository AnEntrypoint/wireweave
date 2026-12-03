import { dtag, parseDtag, replaceableTs } from './dtag.js';

const AUDIT_LOG_MAX = 200;
const KICK_HOLD_S = 10;
const PENDING_MAX = 300;
const NICK_MAX = 32;
const MODERATOR_ACTIONS = ['timeout', 'kick', 'vmod', 'modnick', 'mute'];
const nowSec = () => Math.floor(Date.now() / 1000);

export class Bans extends EventTarget {
  constructor({ relayPool, auth = null, roles = null }) {
    super();
    if (!relayPool) throw new Error('Bans: relayPool required');
    this.pool = relayPool; this.auth = auth; this.roles = roles;
    this.store = new Map();
    this.subs = new Map();

    this.auditLog = [];
    this._pending = new Map();
    this.roles?.addEventListener?.('updated', (e) => this._replay(e.detail?.serverId));
  }

  _replay(serverId) {
    const held = this._pending.get(serverId);
    if (!held) return;
    this._pending.delete(serverId);
    for (const event of [...held.values()].sort((a, b) => a.created_at - b.created_at)) this._apply(serverId, event);
  }

  kickedFromServerAt(serverId, pubkey) { return this.store.get(serverId)?.serverKicks?.[pubkey] || 0; }
  moderatorNick(serverId, pubkey) { return this.store.get(serverId)?.modNicks?.[pubkey] || null; }

  isBanned(serverId, pubkey) { return !!(this.store.get(serverId)?.banned || []).includes(pubkey); }
  isKicked(serverId, pubkey, since = null) {
    const at = this.store.get(serverId)?.kickedAt?.[pubkey];
    if (!at) return false;
    return since == null ? nowSec() - at < KICK_HOLD_S : at >= since;
  }
  kickedAt(serverId, pubkey) { return this.store.get(serverId)?.kickedAt?.[pubkey] || 0; }
  voiceMod(serverId, pubkey) { return this.store.get(serverId)?.voiceMods?.[pubkey] || null; }
  isMuted(serverId, channelId, pubkey) { return !!(this.store.get(serverId)?.muted?.[channelId] || []).includes(pubkey); }

  isTimedOut(serverId, pubkey) {
    const t = this.store.get(serverId)?.timeouts?.[pubkey];
    return !!t && t.expiry > Math.floor(Date.now() / 1000);
  }

  _assertCanTarget(serverId, targetPubkey) {
    if (!this.roles) return;
    if (this.roles.isOwner(serverId)) return;
    const targetRole = this.roles.getRole(serverId, targetPubkey);
    if (targetRole === 'owner') throw new Error('Cannot take action against the server owner');
    if (targetRole === 'admin') throw new Error('Only the owner can take action against another admin');
    if (targetRole === 'moderator' && !this.roles.isAdmin(serverId)) throw new Error('Only an admin can take action against another moderator');
  }

  _assertStaff(serverId, { admin = false } = {}) {
    if (!this.auth?.isLoggedIn()) throw new Error('Not logged in');
    if (this.roles && !(admin ? this.roles.isAdmin(serverId) : this.roles.isMod(serverId))) throw new Error('Insufficient permissions');
  }

  async ban(serverId, pubkey) {
    this._assertStaff(serverId, { admin: true });
    this._assertCanTarget(serverId, pubkey);
    const dTag = dtag('ban', serverId, pubkey);
    const signed = await this.auth.sign({
      kind: 30078, created_at: replaceableTs(),
      tags: [['d', dTag], ['s', serverId]],
      content: JSON.stringify({ action: 'ban', pubkey, timestamp: Math.floor(Date.now() / 1000) })
    });
    this.pool.publish(signed);
  }

  async unban(serverId, pubkey) {
    this._assertStaff(serverId, { admin: true });
    const dTag = dtag('unban', serverId, pubkey);
    const signed = await this.auth.sign({
      kind: 30078, created_at: replaceableTs(),
      tags: [['d', dTag], ['s', serverId]],
      content: JSON.stringify({ action: 'unban', pubkey, timestamp: Math.floor(Date.now() / 1000) })
    });
    this.pool.publish(signed);
  }

  async timeout(serverId, pubkey, minutes) {
    this._assertStaff(serverId);
    this._assertCanTarget(serverId, pubkey);
    const expiry = Math.floor(Date.now() / 1000) + (minutes * 60);
    const dTag = dtag('timeout', serverId, pubkey);
    const signed = await this.auth.sign({
      kind: 30078, created_at: replaceableTs(),
      tags: [['d', dTag], ['s', serverId]],
      content: JSON.stringify({ action: 'timeout', pubkey, expiry })
    });
    this.pool.publish(signed);
  }

  async clearTimeout(serverId, pubkey) {
    this._assertStaff(serverId);
    this._assertCanTarget(serverId, pubkey);
    const dTag = dtag('timeout', serverId, pubkey);
    const signed = await this.auth.sign({
      kind: 30078, created_at: replaceableTs(),
      tags: [['d', dTag], ['s', serverId]],
      content: JSON.stringify({ action: 'timeout', pubkey, expiry: Math.floor(Date.now() / 1000) - 1 })
    });
    this.pool.publish(signed);
  }

  _mayModerate(serverId, author, target, action) {
    const creator = serverId.split(':')[0].toLowerCase();
    if (target === creator) return false;
    if (author === creator) return true;
    if (!this.roles) return false;
    const by = this.roles.getRole(serverId, author);
    const on = this.roles.getRole(serverId, target);
    if (by === 'admin') return on !== 'admin';
    return by === 'moderator' && MODERATOR_ACTIONS.includes(action) && on !== 'admin' && on !== 'moderator';
  }

  async kickFromVoice(serverId, pubkey) {
    if (!this.auth?.isLoggedIn()) throw new Error('Not logged in');
    if (serverId) this._assertStaff(serverId);
    if (serverId) this._assertCanTarget(serverId, pubkey);
    const signed = await this.auth.sign({
      kind: 30078, created_at: replaceableTs(),
      tags: [['d', dtag('kick', pubkey)], ...(serverId ? [['s', serverId]] : [])], content: ''
    });
    this.pool.publish(signed);
  }

  async mute(serverId, channelId, pubkey) {
    if (!this.auth?.isLoggedIn()) throw new Error('Not logged in');
    if (this.roles && !this.roles.isMod(serverId)) throw new Error('Insufficient permissions');
    this._assertCanTarget(serverId, pubkey);
    const dTag = dtag('mute', serverId, channelId, pubkey);
    const signed = await this.auth.sign({
      kind: 30078, created_at: replaceableTs(),
      tags: [['d', dTag], ['s', serverId], ['channel', channelId]],
      content: JSON.stringify({ action: 'mute', pubkey, channelId, timestamp: Math.floor(Date.now() / 1000) })
    });
    this.pool.publish(signed);
  }

  async unmute(serverId, channelId, pubkey) {
    if (!this.auth?.isLoggedIn()) throw new Error('Not logged in');
    if (this.roles && !this.roles.isMod(serverId)) throw new Error('Insufficient permissions');
    const dTag = dtag('mute', serverId, channelId, pubkey);
    const signed = await this.auth.sign({
      kind: 30078, created_at: replaceableTs(),
      tags: [['d', dTag], ['s', serverId], ['channel', channelId]],
      content: JSON.stringify({ action: 'unmute', pubkey, channelId, timestamp: Math.floor(Date.now() / 1000) })
    });
    this.pool.publish(signed);
  }

  async setVoiceMod(serverId, pubkey, patch) {
    this._assertStaff(serverId);
    this._assertCanTarget(serverId, pubkey);
    const was = this.voiceMod(serverId, pubkey) || {};
    const next = { mute: !!was.mute, deaf: !!was.deaf, ...patch };
    if (patch.moveTo) next.moveAt = nowSec();
    const signed = await this.auth.sign({
      kind: 30078, created_at: replaceableTs(),
      tags: [['d', dtag('vmod', serverId, pubkey)], ['s', serverId]],
      content: JSON.stringify({ action: 'vmod', pubkey, ...next })
    });
    this.pool.publish(signed);
  }

  async kickFromServer(serverId, pubkey) {
    this._assertStaff(serverId, { admin: true });
    this._assertCanTarget(serverId, pubkey);
    const signed = await this.auth.sign({
      kind: 30078, created_at: replaceableTs(),
      tags: [['d', dtag('srvkick', serverId, pubkey)], ['s', serverId]],
      content: JSON.stringify({ action: 'srvkick', pubkey })
    });
    this.pool.publish(signed);
    await this.kickFromVoice(serverId, pubkey);
  }

  async setNickname(serverId, pubkey, nick) {
    this._assertStaff(serverId);
    this._assertCanTarget(serverId, pubkey);
    const clean = String(nick || '').replace(/\s+/g, ' ').trim().slice(0, NICK_MAX);
    const signed = await this.auth.sign({
      kind: 30078, created_at: replaceableTs(),
      tags: [['d', dtag('modnick', serverId, pubkey)], ['s', serverId]],
      content: JSON.stringify({ action: 'modnick', pubkey, nick: clean })
    });
    this.pool.publish(signed);
    return clean;
  }

  getAuditLog(serverId = null) {
    return serverId ? this.auditLog.filter((e) => e.serverId === serverId) : this.auditLog.slice();
  }

  _recordAudit(entry) {
    this.auditLog.unshift(entry);
    if (this.auditLog.length > AUDIT_LOG_MAX) this.auditLog.length = AUDIT_LOG_MAX;
    this._emit('audit', { entry });
  }

  subscribe(serverId) {
    if (this.subs.has(serverId)) return;
    if (!serverId) return;
    const creator = serverId.split(':')[0].toLowerCase();
    if (!creator) return;
    const subId = 'bans-' + serverId;
    this.subs.set(serverId, subId);
    this.pool.subscribe(subId,
      [{ kinds: [30078], '#s': [serverId] }, { kinds: [30078], authors: [creator], limit: 300 }],
      (event) => this._apply(serverId, event));
  }

  _hold(serverId, event) {
    const held = this._pending.get(serverId) || new Map();
    held.set(event.id, event);
    if (held.size > PENDING_MAX) held.delete(held.keys().next().value);
    this._pending.set(serverId, held);
  }

  _apply(serverId, event) {
    try {
      const dTag = event.tags.find(t => t[0] === 'd');
      if (!dTag?.[1]) return;
      const parsed = parseDtag(dTag[1]);
      if (!parsed || !['ban', 'unban', 'timeout', 'kick', 'mute', 'vmod', 'srvkick', 'modnick'].includes(parsed.ns)) return;
      const pubkey = parsed.parts[parsed.parts.length - 1];
      if (!this._mayModerate(serverId, event.pubkey, pubkey, parsed.ns)) { this._hold(serverId, event); return; }
      const data = this.store.get(serverId) || { banned: [], timeouts: {}, kickedAt: {}, voiceMods: {}, muted: {}, _banTs: {} };
      data.muted = data.muted || {};
      data._banTs = data._banTs || {};

      const eventTs = Number.isFinite(event.created_at) ? event.created_at : Math.floor(Date.now() / 1000);

      if (parsed.ns === 'ban' && pubkey) {
        if ((data._banTs[pubkey] || 0) <= eventTs) {
          data._banTs[pubkey] = eventTs;
          if (!data.banned.includes(pubkey)) data.banned.push(pubkey);
        }
      } else if (parsed.ns === 'unban' && pubkey) {
        if ((data._banTs[pubkey] || 0) <= eventTs) {
          data._banTs[pubkey] = eventTs;
          data.banned = data.banned.filter((p) => p !== pubkey);
        }
      } else if (parsed.ns === 'kick' && pubkey) {
        data.kickedAt = data.kickedAt || {};
        data.kickedAt[pubkey] = Math.max(data.kickedAt[pubkey] || 0, eventTs);
      } else if (parsed.ns === 'timeout' && pubkey) {
        const body = JSON.parse(event.content);
        data._timeoutTs = data._timeoutTs || {};
        if ((data._timeoutTs[pubkey] || 0) > eventTs) return;
        data._timeoutTs[pubkey] = eventTs;
        if (body.expiry > Math.floor(Date.now() / 1000)) (data.timeouts = data.timeouts || {})[pubkey] = { expiry: body.expiry };
        else if (data.timeouts?.[pubkey]) delete data.timeouts[pubkey];
      } else if (parsed.ns === 'srvkick' && pubkey) {
        data.serverKicks = data.serverKicks || {};
        data.serverKicks[pubkey] = Math.max(data.serverKicks[pubkey] || 0, eventTs);
      } else if (parsed.ns === 'modnick' && pubkey) {
        const body = JSON.parse(event.content);
        data.modNicks = data.modNicks || {};
        if ((data.modNicks[pubkey]?.at || 0) <= eventTs) data.modNicks[pubkey] = { nick: String(body.nick || '').slice(0, NICK_MAX), at: eventTs };
      } else if (parsed.ns === 'vmod' && pubkey) {
        const body = JSON.parse(event.content);
        data.voiceMods = data.voiceMods || {};
        if ((data.voiceMods[pubkey]?.at || 0) <= eventTs) data.voiceMods[pubkey] = { mute: body.mute === true, deaf: body.deaf === true, moveTo: typeof body.moveTo === 'string' ? body.moveTo.slice(0, 200) : '', moveAt: Number.isFinite(body.moveAt) ? body.moveAt : 0, at: eventTs };
      } else if (parsed.ns === 'mute' && pubkey) {
        const body = JSON.parse(event.content);

        const channelId = body.channelId ?? parsed.parts[1];
        data.muted[channelId] = data.muted[channelId] || [];
        if (body.action === 'unmute') data.muted[channelId] = data.muted[channelId].filter((p) => p !== pubkey);
        else if (!data.muted[channelId].includes(pubkey)) data.muted[channelId].push(pubkey);
      }
      this.store.set(serverId, data);
      this.dispatchEvent(new CustomEvent('updated', { detail: { serverId, data } }));

      let body = null;
      try { body = JSON.parse(event.content); } catch {}
      this._recordAudit({ serverId, ns: parsed.ns, pubkey, actor: event.pubkey, action: body?.action || parsed.ns, at: eventTs, eventId: event.id });
    } catch {}
  }

  unsubscribe(serverId) {
    const subId = this.subs.get(serverId);
    if (subId) { this.pool.unsubscribe(subId); this.subs.delete(serverId); }
  }
}

export const createBans = (opts) => new Bans(opts);
