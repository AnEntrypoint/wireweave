import { ownerOf, bitsOf, POLICY_KIND } from './policy/resolve.js';

export const AUDIT_KIND = 4400;
export const MAX_AUDIT_READERS = 32;
const HEX64 = /^[0-9a-f]{64}$/;
const FETCH_MS = 6000;
const LIMIT = 500;
const SKEW_S = 120;
const DELEGATION = 'zellous-delegation:';

// The permission an entry's author must hold for it to be believed; 'owner' means only the owner can have done it.
export const AUDIT_TYPES = Object.freeze({
  ban: 'ban', unban: 'ban', 'server-kick': 'ban', timeout: 'timeout', 'timeout-lifted': 'timeout', mute: 'mute', unmute: 'mute',
  'voice-disconnect': 'kick', 'voice-moderate': 'voice-moderate', nickname: 'nicknames', role: 'manage-roles', 'role-deleted': 'manage-roles',
  'member-roles': 'manage-roles', 'channel-permissions': 'manage-roles', rules: 'owner', admit: 'admit', refuse: 'admit',
  'message-deleted': 'manage-messages', 'event-cancelled': 'manage-messages', 'poll-closed': 'manage-messages', 'file-removed': 'manage-messages', 'report-resolved': 'manage-messages', 'appeal-answered': 'appeal', 'bot-granted': 'cap-host:bot', 'bot-revoked': 'cap-host:bot',
  'bot-started': 'bot', 'bot-stopped': 'bot', 'bot-refused': 'bot', 'bot-limited': 'bot',
  'store-granted': 'cap-host:store', 'store-revoked': 'cap-host:store', 'store-started': 'store', 'store-deposit': 'store', 'store-delete': 'store', 'store-refused': 'store'
});
const STORE_ENTRIES_MAX = 40;
const storeEntries = (list) => (Array.isArray(list) ? list.slice(0, STORE_ENTRIES_MAX).filter((e) => HEX64.test(e?.sha256 || '') && Number.isInteger(e.size) && e.size >= 0)
  .map((e) => ({ sha256: e.sha256, size: e.size, ...(HEX64.test(e.subject || '') ? { subject: e.subject } : {}) })) : []);
export const BOT_ENTRIES_PER_MINUTE = 6;
const FIELDS = ['subject', 'channel', 'minutes', 'detail'];

const clean = (v) => (typeof v === 'string' ? v : '').replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, '').slice(0, 200);

export class Audit extends EventTarget {
  constructor({ relayPool, auth, policy, nostrTools }) {
    super();
    if (!relayPool || !auth || !policy || !nostrTools) throw new Error('Audit: deps required');
    this.pool = relayPool; this.auth = auth; this.policy = policy; this.NT = nostrTools;
  }

  readers(serverId) {
    const state = this.policy.state(serverId);
    const out = new Set([state.owner]);
    for (const pubkey of state.members.keys()) if (bitsOf(state, pubkey).has('view-audit') && !state.banned.has(pubkey)) out.add(pubkey);
    return [...out].slice(0, MAX_AUDIT_READERS);
  }

  async _seal(reader, text) {
    if (this.auth.privkey) return this.NT.nip44.v2.encrypt(text, this.NT.nip44.v2.utils.getConversationKey(this.auth.privkey, reader));
    const ext = this.auth.getExtension?.();
    if (typeof ext?.nip44?.encrypt !== 'function') throw new Error('this signer cannot encrypt (NIP-44)');
    return ext.nip44.encrypt(reader, text);
  }

  async _open(author, payload) {
    if (this.auth.privkey) return this.NT.nip44.v2.decrypt(payload, this.NT.nip44.v2.utils.getConversationKey(this.auth.privkey, author));
    return this.auth.getExtension().nip44.decrypt(author, payload);
  }

  // Never stands in the way of the action itself: a record that could not be written is reported.
  async record(serverId, type, fields = {}) {
    if (!HEX64.test(ownerOf(serverId)) || !AUDIT_TYPES[type]) return null;
    try {
      const body = { zellous: 'audit', v: 1, type, at: Math.floor(Date.now() / 1000) };
      for (const name of FIELDS) if (fields[name] !== undefined && fields[name] !== '') body[name] = typeof fields[name] === 'number' ? fields[name] : clean(fields[name]);
      const to = {};
      for (const reader of this.readers(serverId)) to[reader] = await this._seal(reader, JSON.stringify(body));
      const signed = await this.auth.sign({ kind: AUDIT_KIND, created_at: body.at, tags: [['s', serverId]], content: JSON.stringify({ zellous: 'audit', v: 1, to }) });
      this.pool.publish(signed);
      return signed;
    } catch (error) {
      this.dispatchEvent(new CustomEvent('failed', { detail: { serverId, type, error } }));
      return null;
    }
  }

  _fetch(filters) {
    return new Promise((resolve) => {
      const found = new Map();
      const id = 'audit-' + Math.random().toString(36).slice(2);
      const done = this.pool.eoseFromAll(() => { this.pool.unsubscribe(id); resolve([...found.values()]); }, FETCH_MS);
      this.pool.subscribe(id, filters, (event) => found.set(event.id, event), done);
    });
  }

  // Standing is judged by what the author holds now: an entry from someone since demoted is shown as such, one from a stranger is only counted.
  async read(serverId) {
    const me = this.auth.pubkey;
    const state = this.policy.state(serverId);
    if (me !== state.owner && !this.policy.decide(serverId, me, 'view-audit').allow) throw new Error('you may not read the audit log here');
    const events = await this._fetch([{ kinds: [AUDIT_KIND], '#s': [serverId], limit: LIMIT }]);
    const hosts = [state.owner, ...[...state.members.keys()].filter((p) => [...bitsOf(state, p)].some((b) => b.startsWith('cap-host:')))];
    const shares = await this._fetch([{ kinds: [POLICY_KIND], authors: [...new Set(hosts)], '#s': [serverId], limit: LIMIT }]);
    const sessions = new Map();
    for (const e of shares) {
      const d = e.tags.find((t) => t[0] === 'd')?.[1] || '';
      if (d.startsWith(DELEGATION) && HEX64.test(d.slice(DELEGATION.length))) sessions.set(d.slice(DELEGATION.length), e.pubkey);
    }
    const entries = [];
    let unreadable = 0;
    const limit = Math.floor(Date.now() / 1000) + SKEW_S;
    for (const event of events) {
      if (event.created_at > limit || (event.tags || []).find((t) => t[0] === 's')?.[1] !== serverId) continue;
      let body = null;
      try {
        const content = JSON.parse(event.content);
        if (content.zellous !== 'audit' || !content.to?.[me]) { unreadable++; continue; }
        body = JSON.parse(await this._open(event.pubkey, content.to[me]));
      } catch { unreadable++; continue; }
      if (body?.zellous !== 'audit' || typeof body.type !== 'string') { unreadable++; continue; }
      // A bot program may say only that it started, stopped or refused, and how often: no words of its own to carry a payload or a token.
      if (AUDIT_TYPES[body.type] === 'bot') {
        if (!state.bots.has(event.pubkey)) { unreadable++; continue; }
        const recent = entries.filter((e) => e.by === event.pubkey && Math.abs(e.at - event.created_at) < 60).length;
        if (recent >= BOT_ENTRIES_PER_MINUTE) continue;
        entries.push({ id: event.id, by: event.pubkey, host: false, bot: true, at: event.created_at, type: body.type, standing: 'holds', ...(Number.isInteger(body.count) && body.count >= 0 ? { count: body.count } : {}) });
        continue;
      }
      // The same for a file store: hashes, sizes, who deposited and how many were refused, nothing else.
      if (AUDIT_TYPES[body.type] === 'store') {
        if (!state.stores.has(event.pubkey)) { unreadable++; continue; }
        const recent = entries.filter((e) => e.by === event.pubkey && Math.abs(e.at - event.created_at) < 60).length;
        if (recent >= BOT_ENTRIES_PER_MINUTE) continue;
        entries.push({ id: event.id, by: event.pubkey, host: false, store: true, at: event.created_at, type: body.type, standing: 'holds', files: storeEntries(body.entries), ...(Number.isInteger(body.count) && body.count >= 0 ? { count: body.count } : {}) });
        continue;
      }
      if (state.bots.has(event.pubkey) || state.stores.has(event.pubkey)) { unreadable++; continue; }
      const sharer = sessions.get(event.pubkey);
      const bit = AUDIT_TYPES[body.type] === 'appeal' ? (String(body.detail).startsWith('ban ') ? 'ban' : 'timeout') : AUDIT_TYPES[body.type];
      const holds = event.pubkey === state.owner || (bit !== 'owner' && bit && !state.banned.has(event.pubkey) && bitsOf(state, event.pubkey).has(bit));
      // 'none' is a key nobody ever gave a role by member event: anyone can address an entry to a reader, so it is marked, not trusted.
      const standing = sharer || holds ? 'holds' : state.members.has(event.pubkey) ? 'lapsed' : 'none';
      const entry = { id: event.id, by: sharer || event.pubkey, host: !!sharer, at: event.created_at, type: clean(body.type), standing };
      for (const name of [...FIELDS, 'cap', 'label', 'scope', 'reason']) if (body[name] !== undefined) entry[name] = typeof body[name] === 'number' ? body[name] : clean(body[name]);
      entries.push(entry);
    }
    entries.sort((a, b) => b.at - a.at || (a.id < b.id ? -1 : 1));
    return { entries, unreadable };
  }
}

export const createAudit = (opts) => new Audit(opts);
