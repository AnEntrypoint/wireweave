import { dtag, replaceableTs } from './dtag.js';
import { hexChannelId } from './channel-hex.js';

const MAX_OPTIONS = 5;
const KIND = 30078;
// A closed result carries the signed votes it counts, since a voter's later vote replaces the old one on a relay.
export const MAX_CLOSED_VOTES = 400;
const nowSec = () => Math.floor(Date.now() / 1000);
const votesTag = (pollId) => dtag('polls', pollId);
export const closeTag = (serverId, pollId) => 'zellous-poll-close:' + serverId + ':' + pollId;
export const limitTag = (serverId, pollId) => 'zellous-poll-limit:' + serverId + ':' + pollId;
const tagValue = (ev, key) => ((ev.tags || []).find((t) => t[0] === key) || [])[1] || '';
const body = (ev) => { try { return JSON.parse(ev.content) || {}; } catch { return {}; } };
const earliest = (events) => [...events].sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : 1));

export class Polls extends EventTarget {
  constructor({ relayPool, auth, nostrTools }) {
    super();
    if (!relayPool || !auth || !nostrTools) throw new Error('Polls: deps required');
    this.pool = relayPool; this.auth = auth; this.NT = nostrTools;
    this.votes = new Map();
    this.subs = new Map();
    // meta: what the poll's message says of it: {serverId, channelId, author, question}.
    this.meta = new Map();
    this.records = new Map();
    this._checked = new Map();
    this.audit = null;
    // rules, from the host: refused(meta, pubkey, atSec) who may not vote there; mayClose(meta, pubkey) who else may
    // close; holds(serverId, pubkey, roleIds).
    this.rules = { refused: () => false, mayClose: () => false, holds: () => false };
  }

  _records(pollId, tag) {
    return [...(this.records.get(pollId)?.values() || [])].filter((ev) => tagValue(ev, 'd') === tag);
  }

  // The roles a poll's author limited it to: the author's earliest such record.
  limitOf(pollId) {
    const meta = this.meta.get(pollId);
    if (!meta?.serverId) return null;
    for (const ev of earliest(this._records(pollId, limitTag(meta.serverId, pollId)))) {
      const said = body(ev);
      if (ev.pubkey !== meta.author || said.channel !== meta.channelId || !Array.isArray(said.roles)) continue;
      const roles = said.roles.filter((r) => typeof r === 'string' && r).slice(0, 20);
      if (roles.length) return roles;
    }
    return null;
  }

  // The close every reader honours: the earliest by someone who may close this poll, ties by id.
  closeOf(pollId) {
    const meta = this.meta.get(pollId);
    if (!meta?.serverId) return null;
    return earliest(this._records(pollId, closeTag(meta.serverId, pollId))).find((ev) => {
      const said = body(ev);
      if (said.channel !== meta.channelId || !Array.isArray(said.votes)) return false;
      return (ev.pubkey === meta.author && !this.rules.refused(meta, ev.pubkey, ev.created_at)) || this.rules.mayClose(meta, ev.pubkey);
    }) || null;
  }

  // The votes a close names, kept only where the signature holds: nothing is taken on the closer's word.
  _named(pollId, close) {
    let held = this._checked.get(close.id);
    if (held) return held;
    const meta = this.meta.get(pollId);
    const place = this._places?.get(pollId);
    if (!place) return [];
    held = [];
    for (const entry of body(close).votes.slice(0, MAX_CLOSED_VOTES)) {
      if (!Array.isArray(entry)) continue;
      const [pubkey, at, i, sig, placed] = entry;
      const tags = [['d', votesTag(pollId)], ...(placed ? [['s', meta.serverId], ['e', place]] : [])];
      const event = { kind: KIND, pubkey, created_at: at, tags, content: JSON.stringify({ i }), sig };
      try {
        event.id = this.NT.getEventHash(event);
        if (Number.isInteger(i) && at <= close.created_at && this.NT.verifyEvent(event)) held.push({ author: pubkey, i, ts: at });
      } catch {}
    }
    this._checked.set(close.id, held);
    return held;
  }

  _counted(pollId, optionCount, close) {
    const meta = this.meta.get(pollId);
    const limit = this.limitOf(pollId);
    const latest = new Map();
    const votes = close ? this._named(pollId, close) : [...(this.votes.get(pollId) || [])].map(([author, v]) => ({ author, ...v }));
    for (const v of votes) if (!latest.has(v.author) || latest.get(v.author).ts <= v.ts) latest.set(v.author, v);
    return [...latest.values()].filter((v) => v.i >= 0 && v.i < optionCount && !this.rules.refused(meta, v.author, v.ts) && (!limit || this.rules.holds(meta.serverId, v.author, limit)));
  }

  // Why this person's vote would not count now, or ''.
  voteRefusal(pollId) {
    const meta = this.meta.get(pollId);
    if (this.closeOf(pollId)) return 'closed';
    if (this.rules.refused(meta, this.auth.pubkey, nowSec())) return 'cannot-post';
    const limit = this.limitOf(pollId);
    if (limit && !this.rules.holds(meta.serverId, this.auth.pubkey, limit)) return 'role';
    return '';
  }

  mayClose(pollId) {
    const meta = this.meta.get(pollId);
    if (!meta?.serverId || !this.auth.pubkey || this.closeOf(pollId)) return false;
    return (meta.author === this.auth.pubkey && !this.rules.refused(meta, this.auth.pubkey, nowSec())) || this.rules.mayClose(meta, this.auth.pubkey);
  }

  tally(pollId, optionCount) {
    const close = this.closeOf(pollId);
    const counts = new Array(optionCount).fill(0);
    let mine = -1;
    for (const v of this._counted(pollId, optionCount, close)) {
      counts[v.i] += 1;
      if (v.author === this.auth.pubkey) mine = v.i;
    }
    return {
      counts, total: counts.reduce((n, c) => n + c, 0), mine,
      closed: close ? { by: close.pubkey, at: close.created_at } : null,
      limit: this.limitOf(pollId), refusal: this.voteRefusal(pollId), mayClose: this.mayClose(pollId),
      mayLimit: this.meta.get(pollId)?.author === this.auth.pubkey && !!this.meta.get(pollId)?.serverId && !close && !this.limitOf(pollId) && !(this.votes.get(pollId)?.size),
    };
  }

  async _publish(pollId, tag, content, created = replaceableTs()) {
    const meta = this.meta.get(pollId);
    const tags = [['d', tag]];
    if (meta?.serverId) tags.push(['s', meta.serverId], ['e', await this._place(pollId)]);
    const signed = await this.auth.sign({ kind: KIND, created_at: created, tags, content: JSON.stringify(content) });
    this.pool.publish(signed);
    return signed;
  }

  async _place(pollId) {
    this._places ||= new Map();
    const meta = this.meta.get(pollId);
    if (!this._places.has(pollId)) this._places.set(pollId, await hexChannelId(meta.channelId, meta.serverId));
    return this._places.get(pollId);
  }

  async vote(pollId, optionIndex, optionCount) {
    if (!pollId || !Number.isInteger(optionIndex) || optionIndex < 0 || optionIndex >= MAX_OPTIONS) throw new Error('Polls: pollId and a valid option index required');
    const why = this.voteRefusal(pollId);
    if (why) throw new Error(why === 'closed' ? 'Polls: this poll is closed' : why === 'role' ? 'Polls: your vote is not counted, this poll is for certain roles' : 'Polls: your vote is not counted in this channel');
    const next = this.tally(pollId, optionCount).mine === optionIndex ? -1 : optionIndex;
    const signed = await this._publish(pollId, votesTag(pollId), { i: next });
    this._store(pollId, signed, next);
    return signed;
  }

  async close(pollId, optionCount) {
    if (!this.mayClose(pollId)) throw new Error('Polls: you cannot close this poll');
    const meta = this.meta.get(pollId);
    const place = await this._place(pollId);
    const counted = this._counted(pollId, optionCount, null);
    if (counted.length > MAX_CLOSED_VOTES) throw new Error('Polls: a poll with more than ' + MAX_CLOSED_VOTES + ' votes cannot be closed yet');
    const votes = counted.map((v) => [v.author, v.ts, v.i, v.event.sig, v.event.tags.some((t) => t[0] === 'e' && t[1] === place) ? 1 : 0]);
    const counts = new Array(optionCount).fill(0);
    for (const v of counted) counts[v.i] += 1;
    const signed = await this._publish(pollId, closeTag(meta.serverId, pollId), { channel: meta.channelId, votes, counts }, nowSec());
    this._keep(pollId, signed);
    if (meta.author !== this.auth.pubkey) await this.audit?.record(meta.serverId, 'poll-closed', { subject: meta.author, channel: meta.channelId, detail: meta.question });
    return signed;
  }

  // Only the poll's author, and only while nobody has voted.
  async limit(pollId, roles) {
    if (!this.tally(pollId, MAX_OPTIONS).mayLimit) throw new Error('Polls: only the author can limit a poll, before anyone has voted');
    const meta = this.meta.get(pollId);
    if (!Array.isArray(roles) || !roles.length) throw new Error('Polls: choose at least one role');
    const signed = await this._publish(pollId, limitTag(meta.serverId, pollId), { channel: meta.channelId, roles }, nowSec());
    this._keep(pollId, signed);
    return signed;
  }

  subscribe(pollId, meta = null) {
    if (!pollId) return;
    const known = this.meta.get(pollId);
    if (this.subs.has(pollId) && (!meta?.serverId || known?.serverId === meta.serverId)) return;
    if (meta?.serverId) {
      this.meta.set(pollId, meta);
      this._place(pollId).then(() => this._changed(pollId), () => {});
    }
    const subId = 'polls-' + pollId.slice(0, 48);
    this.subs.set(pollId, subId);
    const tags = [votesTag(pollId), ...(meta?.serverId ? [closeTag(meta.serverId, pollId), limitTag(meta.serverId, pollId)] : [])];
    this.pool.subscribe(subId, [{ kinds: [KIND], '#d': tags }], (ev) => {
      if (tagValue(ev, 'd') !== votesTag(pollId)) return this._keep(pollId, ev);
      const data = body(ev);
      if (Number.isInteger(data.i)) this._store(pollId, ev, data.i);
    });
  }

  rulesChanged() { for (const pollId of new Set([...this.votes.keys(), ...this.records.keys()])) this._changed(pollId); }

  _changed(pollId) { this.dispatchEvent(new CustomEvent('updated', { detail: { pollId } })); }

  // A record once seen is kept, whatever a relay replaces it with later.
  _keep(pollId, ev) {
    if (!this.records.has(pollId)) this.records.set(pollId, new Map());
    this.records.get(pollId).set(ev.id, ev);
    this._changed(pollId);
  }

  _store(pollId, event, i) {
    if (!this.votes.has(pollId)) this.votes.set(pollId, new Map());
    const byAuthor = this.votes.get(pollId);
    const prev = byAuthor.get(event.pubkey);
    if (prev && prev.ts > event.created_at) return;
    byAuthor.set(event.pubkey, { i, ts: event.created_at, event });
    this._changed(pollId);
  }

  unsubscribe(pollId) {
    const subId = this.subs.get(pollId);
    if (subId) { this.pool.unsubscribe(subId); this.subs.delete(pollId); }
  }
}

export const createPolls = (opts) => new Polls(opts);
