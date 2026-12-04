import { dtag, parseDtag, replaceableTs } from './dtag.js';
import { createPolicyStore } from './policy/store.js';
import { lapsing } from './policy/lapse.js';
import { resolve, POLICY_KIND } from './policy/resolve.js';
import { BRIDGE, BUILTIN_ROLES, EVERYONE, cleanBits } from './policy/bits.js';

const NAMED = ['admin', 'moderator', 'editor'];
const LIST_OF = { admin: 'admins', moderator: 'mods', editor: 'editors' };

export class Roles extends EventTarget {
  constructor({ relayPool, auth, policy = null }) {
    super();
    if (!relayPool || !auth) throw new Error('Roles: deps required');
    this.pool = relayPool; this.auth = auth;
    this.policy = policy || createPolicyStore({ relayPool, auth });
    this.store = new Map();
    this._seen = new Map();
    this.policy.addEventListener('updated', (e) => this._derive(e.detail.serverId));
  }

  _creatorOf(serverId) { return serverId ? serverId.split(':')[0].toLowerCase() : null; }

  isOwner(serverId) { return !!this.auth.pubkey && this._creatorOf(serverId) === this.auth.pubkey; }
  isAdmin(serverId) { return this.isOwner(serverId) || this.getRole(serverId, this.auth.pubkey) === 'admin'; }
  isMod(serverId) { return this.isAdmin(serverId) || this.getRole(serverId, this.auth.pubkey) === 'moderator'; }

  getRole(serverId, pubkey) {
    if (pubkey === this._creatorOf(serverId)) return 'owner';
    if (!serverId) return 'member';
    const held = this.policy.state(serverId).members.get(pubkey) || [];
    return NAMED.find((role) => held.includes(role)) || 'member';
  }

  isEditor(serverId, pubkey) {
    return this.getRole(serverId, pubkey) === 'owner' || this.getRole(serverId, pubkey) === 'editor';
  }

  _lists(serverId) {
    const out = { admins: [], mods: [], editors: [] };
    for (const pubkey of this.policy.state(serverId).members.keys()) {
      const list = LIST_OF[this.getRole(serverId, pubkey)];
      if (list) out[list].push(pubkey);
    }
    for (const list of Object.values(out)) list.sort();
    return out;
  }

  _derive(serverId) {
    const known = this.policy.events(serverId).some((e) => ['roles', 'member'].includes(parseDtag(e.tags.find((t) => t[0] === 'd')?.[1])?.ns));
    if (!known) return;
    const next = this._lists(serverId);
    const print = JSON.stringify(next);
    if (this._seen.get(serverId) === print) return;
    this._seen.set(serverId, print);
    this.store.set(serverId, next);
    this.dispatchEvent(new CustomEvent('updated', { detail: { serverId, next } }));
  }

  _listsWith(serverId, targetPubkey, role) {
    const next = this._lists(serverId);
    for (const list of Object.keys(next)) next[list] = next[list].filter((p) => p !== targetPubkey);
    if (LIST_OF[role]) next[LIST_OF[role]].push(targetPubkey);
    return next;
  }

  wouldLapse(serverId, targetPubkey, role) {
    if (!this.auth.pubkey || !this.isAdmin(serverId)) return [];
    const change = { pubkey: this.auth.pubkey, tags: [['d', dtag('roles', serverId)]], content: JSON.stringify(this._listsWith(serverId, targetPubkey, role)) };
    return lapsing({ events: this.policy.events(serverId), server: serverId, change });
  }

  async setRole(serverId, targetPubkey, role) {
    if (!this.isOwner(serverId) && role === 'admin') throw new Error('Only owner can assign admin');
    if (!this.isAdmin(serverId)) throw new Error('Insufficient permissions');
    if (targetPubkey === this._creatorOf(serverId)) throw new Error('Cannot change the owner\'s role');
    if (!this.isOwner(serverId) && this.getRole(serverId, targetPubkey) === 'admin') {
      throw new Error('Only the owner can change another admin\'s role');
    }
    const next = this._listsWith(serverId, targetPubkey, role);
    const own = this.policy.events(serverId).some((e) => e.tags.find((t) => t[0] === 'd')?.[1] === dtag('member', serverId, targetPubkey));
    const signed = await this.auth.sign({ kind: 30078, created_at: replaceableTs(), tags: [['d', dtag('roles', serverId)]], content: JSON.stringify(next) });
    this.pool.publish(signed);
    this.policy.ingest(serverId, signed);
    this.policy.flush(serverId);
    this.audit?.record(serverId, 'member-roles', { subject: targetPubkey, detail: role });
    // A member event stands over the four lists, so a person who has one gets the change there too.
    if (own) {
      const custom = (this.policy.state(serverId).members.get(targetPubkey) || []).filter((id) => !BUILTIN_ROLES[id]);
      await this.setMemberRoles(serverId, targetPubkey, LIST_OF[role] ? [role, ...custom] : custom);
    }
  }

  // What a change would do is read from the same engine every reader runs, so a change nobody would honour is refused here.
  // Each record keeps its own stamps: one counter for all dated a burst of changes ahead, and a denial began that much late.
  async _draft(serverId, ns, parts, body) {
    const d = dtag(ns, serverId, ...parts);
    return this.auth.sign({ kind: POLICY_KIND, created_at: replaceableTs(d), tags: [['d', d], ['s', serverId]], content: JSON.stringify(body) });
  }

  async _put(serverId, signed, holds) {
    const d = signed.tags[0][1];
    const others = this.policy.events(serverId).filter((e) => !(e.pubkey === signed.pubkey && e.tags.find((t) => t[0] === 'd')?.[1] === d));
    if (!holds(resolve({ events: [...others, signed], server: serverId, verify: () => true }))) throw new Error('nobody would accept this change: you cannot give what you do not hold, or change a role or a person at or above your own rank');
    if (!await this.pool.publishAndWait(signed)) throw new Error('no relay accepted it');
    this.policy.ingest(serverId, signed);
    this.policy.flush(serverId);
  }

  async saveRole(serverId, { id, name, color = '', position, allow = [], deleted = false }) {
    const body = { name, color, position, allow: cleanBits(allow), ...(deleted ? { deleted: true } : {}) };
    const signed = await this._draft(serverId, 'role', [id], body);
    await this._put(serverId, signed, (state) => (deleted ? !state.roles.has(id) : state.roles.get(id)?.by === signed.pubkey && state.roles.get(id)?.at === signed.created_at));
    this.audit?.record(serverId, deleted ? 'role-deleted' : 'role', { detail: name + (deleted ? '' : ' (rank ' + position + '): ' + (body.allow.join(' ') || 'no permissions')) });
  }

  async setMemberRoles(serverId, pubkey, ids) {
    if (!/^[0-9a-f]{64}$/.test(pubkey)) throw new Error('That is not a public key');
    const wanted = [...new Set(ids)];
    const signed = await this._draft(serverId, 'member', [pubkey], { roles: wanted });
    const same = (held) => held.length === wanted.length && wanted.every((id) => held.includes(id));
    await this._put(serverId, signed, (state) => same(state.members.get(pubkey) || []));
    this.audit?.record(serverId, 'member-roles', { subject: pubkey, detail: wanted.join(' ') || 'none' });
  }

  async setOverride(serverId, channelId, who, { allow = [], deny = [] }) {
    const body = { allow: cleanBits(allow), deny: cleanBits(deny) };
    const signed = await this._draft(serverId, 'override', [channelId, who], body);
    await this._put(serverId, signed, (state) => { const o = state.overrides.get(channelId + ':' + who); return !!o && o.by === signed.pubkey && o.at === signed.created_at; });
    this.audit?.record(serverId, 'channel-permissions', { channel: channelId, ...(/^[0-9a-f]{64}$/.test(who) ? { subject: who } : {}), detail: (/^[0-9a-f]{64}$/.test(who) ? '' : who + ': ') + 'allow ' + (body.allow.join(' ') || 'nothing') + ', deny ' + (body.deny.join(' ') || 'nothing') });
  }

  everyoneBits(serverId) { return [...this.policy.state(serverId).roles.get(EVERYONE).allow]; }

  lapseOf(serverId, ns, parts, body) {
    if (!this.auth.pubkey) return [];
    const change = { pubkey: this.auth.pubkey, tags: [['d', dtag(ns, serverId, ...parts)], ['s', serverId]], content: JSON.stringify(body) };
    return lapsing({ events: this.policy.events(serverId), server: serverId, change });
  }

  bridgeKeys(serverId) {
    const members = this.policy.state(serverId).members;
    return [...members.keys()].filter((pubkey) => members.get(pubkey).includes(BRIDGE)).sort();
  }

  async setBridge(serverId, targetPubkey, on) {
    if (!this.isOwner(serverId)) throw new Error('Only the owner can assign the Bridge role');
    if (!/^[0-9a-f]{64}$/.test(targetPubkey)) throw new Error('That is not a public key');
    if (targetPubkey === this._creatorOf(serverId)) throw new Error('The owner already holds every permission');
    const d = dtag('member', serverId, targetPubkey);
    const signed = await this.auth.sign({ kind: 30078, created_at: replaceableTs(d), tags: [['d', d], ['s', serverId]], content: JSON.stringify({ roles: on ? [BRIDGE] : [] }) });
    this.pool.publish(signed);
    this.policy.ingest(serverId, signed);
    this.policy.flush(serverId);
    this.audit?.record(serverId, 'member-roles', { subject: targetPubkey, detail: on ? 'bridge' : 'none' });
  }

  subscribe(serverId) { this.policy.subscribe(serverId, 'roles'); }

  unsubscribe(serverId) { this.policy.unsubscribe(serverId, 'roles'); }
}

export const createRoles = (opts) => new Roles(opts);
