import { replaceableTs } from './dtag.js';
import { hexChannelId } from './channel-hex.js';

const EVENT_KIND = 31923;
const RSVP_KIND = 31925;
const DELETE_KIND = 5;

const channelTag = (channelId, serverId) => hexChannelId(channelId, serverId);

const tagValue = (ev, key) => ((ev.tags || []).find((t) => t[0] === key) || [])[1] || '';
const LISTED = 100;
const ANSWERS = 500;
const REASK_MS = 300;

// An event is listed only as a message of its channel would be, and what is said about it counts only from someone the
// server's rules let say it. channelOf(tag): the channel a tag names in this server, or undefined.
// rules: refused(channelId, event) for who may put an event there, unwelcome(channelId, event) for who may answer
// one, mayCancel(channelId, pubkey, author).
export const readEvents = ({ events, rsvps, deletes, channelOf, rules }) => {
  const cancels = new Map();
  for (const d of deletes) for (const t of d.tags || []) if (t[0] === 'e' && t[1]) cancels.set(t[1], [...(cancels.get(t[1]) || []), d.pubkey]);
  const listed = [];
  const byAddress = new Map();
  for (const ev of events) {
    const channelId = channelOf(tagValue(ev, 'e'));
    const start = Number(tagValue(ev, 'start'));
    if (ev.kind !== EVENT_KIND || channelId === undefined || !start || rules.refused(channelId, ev)) continue;
    if ((cancels.get(ev.id) || []).some((who) => who === ev.pubkey || rules.mayCancel(channelId, who, ev.pubkey))) continue;
    const end = Number(tagValue(ev, 'end'));
    const entry = {
      id: ev.id, channelId, addr: EVENT_KIND + ':' + ev.pubkey + ':' + tagValue(ev, 'd'), title: tagValue(ev, 'title') || 'Untitled event',
      start: start * 1000, end: end ? end * 1000 : null, location: tagValue(ev, 'location'), about: ev.content || '', author: ev.pubkey
    };
    listed.push(entry);
    byAddress.set(entry.addr, entry);
  }
  const answers = new Map();
  for (const r of rsvps) {
    const entry = byAddress.get(tagValue(r, 'a'));
    if (r.kind !== RSVP_KIND || !entry || rules.unwelcome(entry.channelId, r)) continue;
    const key = entry.id + ':' + r.pubkey;
    const held = answers.get(key);
    if (held && held.created_at > r.created_at) continue;
    answers.set(key, r);
  }
  return listed.map((entry) => {
    const going = [];
    for (const [key, r] of answers) if (key.startsWith(entry.id + ':') && tagValue(r, 'status') === 'accepted') going.push(r.pubkey);
    if (!answers.has(entry.id + ':' + entry.author)) going.unshift(entry.author);
    return { ...entry, going };
  }).sort((a, b) => a.start - b.start || (a.id < b.id ? -1 : 1));
};

const randomId = () => Array.from(crypto.getRandomValues(new Uint8Array(8))).map((b) => b.toString(16).padStart(2, '0')).join('');

export class Events extends EventTarget {
  constructor({ relayPool, auth, rules = null, audit = null }) {
    super();
    if (!relayPool || !auth) throw new Error('Events: deps required');
    this.pool = relayPool; this.auth = auth; this.audit = audit;
    // rules(serverId) as readEvents takes them; without them nothing is listed.
    this.rules = rules || (() => ({ refused: () => true, unwelcome: () => true, mayCancel: () => false }));
    this._watches = new Set();
    this._count = 0;
    // sealed(serverId, channelId): a private channel, where nothing may be said in the open.
    this.sealed = () => false;
  }

  // The listed events of these channels, as they change; answers and cancellations are asked for by the events found,
  // so what strangers say about other events cannot crowd them out. Returns what stops it.
  watch(serverId, channelIds, onList) {
    const name = 'events-' + (++this._count);
    const found = new Map();
    const rsvps = new Map();
    const deletes = new Map();
    const channels = new Map();
    let stopped = false;
    let asked = '';
    let timer = null;
    const emit = () => {
      if (stopped) return;
      const list = readEvents({ events: [...found.values()], rsvps: [...rsvps.values()], deletes: [...deletes.values()], channelOf: (tag) => channels.get(tag), rules: this.rules(serverId) });
      const me = this.auth.pubkey;
      onList(list.map((e) => ({ ...e, canCancel: !!me && (e.author === me || this.rules(serverId).mayCancel(e.channelId, me, e.author)) })));
    };
    const ask = () => {
      timer = null;
      const ids = [...found.keys()].sort();
      if (stopped || ids.join() === asked) return;
      asked = ids.join();
      const addresses = [...found.values()].map((ev) => EVENT_KIND + ':' + ev.pubkey + ':' + tagValue(ev, 'd'));
      this.pool.unsubscribe(name + '-said');
      this.pool.subscribe(name + '-said', [{ kinds: [RSVP_KIND], '#a': addresses, limit: ANSWERS }, { kinds: [DELETE_KIND], '#e': ids, limit: ANSWERS }],
        (ev) => { (ev.kind === RSVP_KIND ? rsvps : deletes).set(ev.id, ev); emit(); }, () => emit());
    };
    const take = (ev) => {
      if (found.has(ev.id) || !channels.has(tagValue(ev, 'e'))) return;
      found.set(ev.id, ev);
      timer ||= setTimeout(ask, REASK_MS);
      emit();
    };
    const changed = (e) => { if (!e.detail?.serverId || e.detail.serverId === serverId) emit(); };
    this.addEventListener('rules', changed);
    const mine = { take, emit, deletes, rsvps };
    this._watches.add(mine);
    (async () => {
      for (const id of channelIds) if (!this.sealed(serverId, id)) channels.set(await channelTag(id, serverId), id);
      if (stopped) return;
      if (!channels.size) return emit();
      this.pool.subscribe(name, [{ kinds: [EVENT_KIND], '#e': [...channels.keys()], limit: LISTED }], take, () => emit());
    })().catch((error) => this.dispatchEvent(new CustomEvent('failed', { detail: { serverId, error } })));
    return () => {
      stopped = true;
      clearTimeout(timer);
      this.removeEventListener('rules', changed);
      this._watches.delete(mine);
      this.pool.unsubscribe(name);
      this.pool.unsubscribe(name + '-said');
    };
  }

  // Something about the server's rules changed: every list is read again.
  rulesChanged(serverId) { this.dispatchEvent(new CustomEvent('rules', { detail: { serverId } })); }

  _tell(signed) {
    for (const w of this._watches) {
      if (signed.kind === EVENT_KIND) w.take(signed);
      else { (signed.kind === RSVP_KIND ? w.rsvps : w.deletes).set(signed.id, signed); w.emit(); }
    }
  }

  async create(serverId, channelId, { title, about = '', start, end = null, location = '' } = {}) {
    if (!channelId) throw new Error('Events: channelId required');
    if (this.sealed(serverId, channelId)) throw new Error('Events are not built for private channels yet, so nothing was published');
    if (this.auth.pubkey && this.rules(serverId).refused(channelId, { pubkey: this.auth.pubkey, created_at: Math.floor(Date.now() / 1000) })) throw new Error('Events: you cannot add an event in this channel');
    const name = String(title || '').trim().slice(0, 60);
    if (!name) throw new Error('Events: title required');
    const begins = Math.floor(Number(start));
    if (!Number.isFinite(begins) || begins <= 0) throw new Error('Events: start must be a unix time in seconds');
    const tags = [['d', randomId()], ['title', name], ['start', String(begins)], ['e', await channelTag(channelId, serverId)]];
    const ends = Math.floor(Number(end));
    if (Number.isFinite(ends) && ends > begins) tags.push(['end', String(ends)]);
    if (location) tags.push(['location', String(location).slice(0, 120)]);
    const signed = await this.auth.sign({ kind: EVENT_KIND, created_at: Math.floor(Date.now() / 1000), tags, content: String(about || '').slice(0, 120) });
    this.pool.publish(signed);
    this._tell(signed);
    this.dispatchEvent(new CustomEvent('created', { detail: { channelId, event: signed } }));
    return signed;
  }

  async rsvp(event, accepted) {
    if (!event || !event.id || !event.addr) throw new Error('Events: event id and address required');
    const signed = await this.auth.sign({
      kind: RSVP_KIND,
      created_at: replaceableTs(),
      tags: [['d', randomId()], ['a', event.addr], ['e', event.id], ['status', accepted ? 'accepted' : 'declined']],
      content: ''
    });
    this.pool.publish(signed);
    this._tell(signed);
    return signed;
  }

  async delete(event, { serverId = null } = {}) {
    if (!event || !event.id || !event.addr) throw new Error('Events: event id and address required');
    const signed = await this.auth.sign({
      kind: DELETE_KIND,
      created_at: Math.floor(Date.now() / 1000),
      tags: [['e', event.id], ['a', event.addr]],
      content: 'deleted'
    });
    this.pool.publish(signed);
    this._tell(signed);
    if (serverId && event.author && event.author !== this.auth.pubkey) await this.audit?.record(serverId, 'event-cancelled', { subject: event.author, channel: event.channelId, detail: event.title });
    return signed;
  }
}

export const createEvents = (opts) => new Events(opts);
