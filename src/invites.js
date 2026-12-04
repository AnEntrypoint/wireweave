import { dtag, replaceableTs } from './dtag.js';
import { resolve, ownerOf, POLICY_KIND } from './policy/resolve.js';
import { decide, filters, admissionTag } from './policy/decide.js';
import { KEEP_MAX } from './policy/admission.js';
import { mayBeCut, readAll } from './policy/paging.js';
import { FUTURE_SKEW_S, cleanBits } from './policy/bits.js';

const FETCH_MS = 6000;
const LIMIT = 500;
const LIST_MAX = 50;
const CODE = /^[0-9a-f]{16}$/;
const HEX64 = /^[0-9a-f]{64}$/;

const tagOf = (server) => 'zellous-invite:' + server;
const dOf = (event) => (event.tags || []).find((t) => t[0] === 'd')?.[1] || '';
const bodyOf = (event) => { try { return JSON.parse(event.content) || {}; } catch { return {}; } };

export const parseInvite = (param) => {
  const [author, code] = String(param || '').split('.');
  return HEX64.test(author) && CODE.test(code) ? { author, code } : null;
};

export const judgeInvite = ({ state, server, param, events, joiner = null, now = Date.now() }) => {
  const out = (reason, extra = {}) => ({ ok: reason === 'ok', reason, ...extra });
  const ref = parseInvite(param);
  if (!ref) return out('not-found');
  const nowSec = Math.floor(now / 1000);
  const seen = events.filter((e) => e.kind === POLICY_KIND && e.created_at <= nowSec + FUTURE_SKEW_S);
  const named = (ns) => dtag(ns, server, ref.author + '.' + ref.code);
  const made = seen.filter((e) => e.pubkey === ref.author && dOf(e) === named('invite')).sort((a, b) => b.created_at - a.created_at)[0];
  if (!made) return out('not-found');
  const body = bodyOf(made);
  const expires = Number(body.expires) || 0;
  const maxUses = Math.max(0, Math.floor(Number(body.maxUses) || 0));
  const users = new Map();
  for (const e of seen) if (dOf(e) === named('invite-use') && (!expires || e.created_at <= expires)) users.set(e.pubkey, Math.min(e.created_at, users.get(e.pubkey) ?? Infinity));
  const order = [...users].sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1)).map(([pubkey]) => pubkey);
  const info = { author: ref.author, code: ref.code, expires, maxUses, uses: order.length, createdAt: made.created_at };
  const may = (pubkey, permission) => decide({ state, subject: pubkey, permission, now }).allow;
  if (seen.some((e) => dOf(e) === named('invite-revoke') && (e.pubkey === ref.author || may(e.pubkey, 'manage-server')))) return out('revoked', info);
  if (!may(ref.author, 'invite')) return out('inviter-lost-permission', info);
  if (joiner && state.banned.has(joiner)) return out('banned', info);
  if (expires && nowSec >= expires) return out('expired', info);
  if (maxUses) {
    const place = order.indexOf(joiner);
    if (place >= maxUses || (place < 0 && order.length >= maxUses)) return out('used-up', info);
  }
  return out('ok', info);
};

let seq = 0;

export class Invites {
  constructor({ relayPool, auth, policy }) {
    if (!relayPool || !auth || !policy) throw new Error('Invites: relayPool, auth and policy required');
    this.pool = relayPool; this.auth = auth; this.policy = policy;
  }

  async _fetch(wanted) {
    const found = await this._ask(wanted);
    const all = new Map(found.map((e) => [e.id, e]));
    for (const filter of wanted) if (mayBeCut(filter, found)) for (const event of await readAll(this.pool, filter)) all.set(event.id, event);
    return [...all.values()];
  }

  _ask(wanted) {
    return new Promise((done) => {
      const id = 'invite-collect-' + (++seq);
      const found = new Map();
      this.pool.subscribe(id, wanted, (event) => found.set(event.id, event), this.pool.eoseFromAll(() => { this.pool.unsubscribe(id); done([...found.values()]); }, FETCH_MS));
    });
  }

  async _gather(serverId) {
    if (!HEX64.test(ownerOf(serverId))) throw new Error('this server has no owner, so it has no invites');
    const first = await this._fetch(filters({ server: serverId }));
    const early = resolve({ events: [...first, ...this.policy.events(serverId)], server: serverId, verify: () => true });
    const [rules] = filters({ server: serverId, state: early });
    const second = await this._fetch(filters({ server: serverId, state: early }));
    const policy = [...first, ...second, ...this.policy.events(serverId)];
    return { policy, staff: rules.authors, state: resolve({ events: policy, server: serverId, verify: () => true }) };
  }

  _about(serverId, params, staff) {
    const named = (ns) => params.map((param) => dtag(ns, serverId, param));
    const authors = [...new Set([...staff, ...params.map((p) => parseInvite(p).author)])];
    return [
      { kinds: [POLICY_KIND], authors: params.map((p) => parseInvite(p).author), '#d': named('invite') },
      { kinds: [POLICY_KIND], authors, '#d': named('invite-revoke') },
      { kinds: [POLICY_KIND], '#d': named('invite-use'), limit: LIMIT }
    ];
  }

  async check(serverId, param) {
    if (!parseInvite(param)) return { ok: false, reason: 'not-found' };
    const { policy, staff, state } = await this._gather(serverId);
    const about = await this._fetch(this._about(serverId, [param], staff));
    return judgeInvite({ state, server: serverId, param, events: [...policy, ...about], joiner: this.auth.pubkey });
  }

  async list(serverId) {
    const { policy, staff, state } = await this._gather(serverId);
    const me = this.auth.pubkey;
    const all = decide({ state, subject: me, permission: 'manage-server' }).allow;
    const made = await this._fetch([{ kinds: [POLICY_KIND], '#t': [tagOf(serverId)], ...(all ? {} : { authors: [me] }), limit: LIMIT }]);
    const prefix = dtag('invite', serverId) + ':';
    const params = [...new Set(made.filter((e) => dOf(e).startsWith(prefix) && dOf(e).startsWith(prefix + e.pubkey + '.') && (all || e.pubkey === me)).map((e) => dOf(e).slice(prefix.length)).filter(parseInvite))].slice(0, LIST_MAX);
    if (!params.length) return [];
    const about = await this._fetch(this._about(serverId, params, staff));
    return params.map((param) => ({ param, ...judgeInvite({ state, server: serverId, param, events: [...policy, ...about] }) })).filter((i) => i.author).sort((a, b) => b.createdAt - a.createdAt);
  }

  async _publish(serverId, ns, param, body, tags = []) {
    const signed = await this.auth.sign({ kind: POLICY_KIND, created_at: replaceableTs(), tags: [['d', dtag(ns, serverId, param)], ['t', tagOf(serverId)], ...tags], content: JSON.stringify(body) });
    if (!await this.pool.publishAndWait(signed)) throw new Error('no relay accepted it');
    this.policy.ingest(serverId, signed);
    return signed;
  }

  _admitting(serverId, joiner, body) {
    return this._publish(serverId, 'admit', joiner, body, [['s', serverId], ['t', admissionTag(serverId)]]);
  }

  async _screen(serverId) {
    const gathered = await this._gather(serverId);
    const tickets = await this._fetch(filters({ server: serverId, state: gathered.state }));
    for (const event of tickets) this.policy.ingest(serverId, event);
    const policy = [...gathered.policy, ...tickets];
    return { ...gathered, policy, state: resolve({ events: policy, server: serverId, verify: () => true }) };
  }

  async screening(serverId) {
    if (!HEX64.test(ownerOf(serverId))) return { required: false, admitted: true };
    const { state } = await this._screen(serverId);
    return { required: !!state.rules.screening, admitted: state.admitted.has(this.auth.pubkey) };
  }

  async admit(serverId, joiner, admitted = true) {
    if (!this.policy.decide(serverId, this.auth.pubkey, 'admit').allow) throw new Error('you do not have permission to let people in here');
    await this._admitting(serverId, joiner, { admitted });
    this.audit?.record(serverId, admitted ? 'admit' : 'refuse', { subject: joiner });
  }

  // Rules are one replaceable event: every change carries the rest forward, and each setting keeps the date it began.
  async _setRules(serverId, change, said = null) {
    if (this.auth.pubkey !== ownerOf(serverId)) throw new Error('only the owner changes the server rules');
    const { policy } = await this._screen(serverId);
    const d = dtag('rules', serverId);
    const last = policy.filter((e) => e.pubkey === this.auth.pubkey && dOf(e) === d).sort((a, b) => b.created_at - a.created_at)[0];
    const was = last ? bodyOf(last) : {};
    const kept = Array.isArray(was.everyone) ? { everyoneSince: was.everyoneSince || last.created_at } : {};
    const body = change({ ...was, ...kept }, Math.floor(Date.now() / 1000));
    const signed = await this.auth.sign({ kind: POLICY_KIND, created_at: replaceableTs(), tags: [['d', d], ['s', serverId]], content: JSON.stringify(body) });
    if (!await this.pool.publishAndWait(signed)) throw new Error('no relay accepted it');
    this.policy.ingest(serverId, signed);
    if (said) this.audit?.record(serverId, 'rules', said);
  }

  setEveryone(serverId, bits) {
    return this._setRules(serverId, (rules, now) => ({ ...rules, everyone: cleanBits(bits), everyoneSince: now }), { detail: 'everyone may: ' + (cleanBits(bits).join(' ') || 'nothing') });
  }

  setScreening(serverId, on) {
    return this._setRules(serverId, ({ screening, ...rest }, now) => (on ? { ...rest, screening: screening || { since: now } } : rest), { detail: 'join screening ' + (on ? 'on' : 'off') });
  }

  setVerification(serverId, level) {
    return this._setRules(serverId, ({ verification, verificationSince, ...rest }, now) => (level > 0 ? { ...rest, verification: level, verificationSince: verification ? verificationSince || now : now } : rest), { detail: level > 0 ? 'proof of work level ' + level : 'proof of work off' });
  }

  setAutomod(serverId, set) {
    return this._setRules(serverId, ({ automod, ...rest }, now) => (set ? { ...rest, automod: { ...set, since: automod?.since || now } } : rest), { detail: set ? 'auto moderation on: ' + set.action : 'auto moderation off' });
  }

  setSlowmode(serverId, channelId, seconds) {
    return this._setRules(serverId, (rules, now) => {
      const slowmode = { ...rules.slowmode };
      const slowmodeSince = { ...rules.slowmodeSince };
      if (seconds > 0) { slowmodeSince[channelId] = slowmode[channelId] ? slowmodeSince[channelId] || now : now; slowmode[channelId] = seconds; }
      else { delete slowmode[channelId]; delete slowmodeSince[channelId]; }
      return { ...rules, slowmode, slowmodeSince };
    }, { channel: channelId, detail: seconds > 0 ? 'slowmode ' + seconds + ' s' : 'slowmode off' });
  }

  requestFilters(serverIds) { return [{ kinds: [POLICY_KIND], '#t': serverIds.map(tagOf), limit: LIMIT }]; }

  readRequest(serverId, event) {
    const prefix = dtag('invite-use', serverId) + ':';
    const d = dOf(event);
    const param = d.startsWith(prefix) ? d.slice(prefix.length) : '';
    return parseInvite(param) ? { param, joiner: event.pubkey, at: event.created_at } : null;
  }

  // The invite's maker signs the ticket while online; the joiner's own use record only asks for it.
  async redeem(serverId, param, joiner) {
    const ref = parseInvite(param);
    if (!ref || ref.author !== this.auth.pubkey) return { ok: false, reason: 'not-mine' };
    const { policy, staff, state } = await this._screen(serverId);
    if (!state.rules.screening) return { ok: false, reason: 'not-screened' };
    if (state.admitted.has(joiner)) return { ok: true, reason: 'already' };
    const about = await this._fetch(this._about(serverId, [param], staff));
    const uses = dtag('invite-use', serverId, param);
    const verdict = judgeInvite({ state, server: serverId, param, events: [...policy, ...about].filter((e) => dOf(e) !== uses), joiner });
    if (!verdict.ok) return verdict;
    const mine = [...state.admitted.values()].filter((a) => a.by === this.auth.pubkey && a.code === ref.code).length;
    if (verdict.maxUses && mine >= verdict.maxUses) return { ok: false, reason: 'used-up' };
    await this._admitting(serverId, joiner, { invite: ref.code, expires: verdict.expires, maxUses: verdict.maxUses });
    return { ok: true, reason: 'ok' };
  }

  async create(serverId, { expiresInS = 0, maxUses = 0 } = {}) {
    if (!this.auth.isLoggedIn()) throw new Error('Not logged in');
    if (!this.policy.decide(serverId, this.auth.pubkey, 'invite').allow) throw new Error('you do not have permission to invite people here');
    const code = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join('');
    const param = this.auth.pubkey + '.' + code;
    const expires = expiresInS > 0 ? Math.floor(Date.now() / 1000) + Math.floor(expiresInS) : 0;
    await this._publish(serverId, 'invite', param, { expires, maxUses: Math.max(0, Math.floor(maxUses)) });
    return param;
  }

  // The revoker lists who the invite had already let in, so no ticket dated back past the revocation can count.
  async revoke(serverId, param) {
    const ref = parseInvite(param);
    const { state } = await this._screen(serverId);
    const keep = [...state.admitted].filter(([, a]) => a.by === ref.author && a.code === ref.code).map(([pubkey]) => pubkey).slice(0, KEEP_MAX);
    await this._publish(serverId, 'invite-revoke', param, { revoked: true, keep }, [['s', serverId], ['t', admissionTag(serverId)]]);
  }

  async use(serverId, param) { await this._publish(serverId, 'invite-use', param, {}); }
}

export const createInvites = (opts) => new Invites(opts);
