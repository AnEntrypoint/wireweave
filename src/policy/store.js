import { resolve, newer, ownerOf, isPolicyRecord, POLICY_KIND } from './resolve.js';
import { loadRead, saveRead, sinceOf, sinceAll } from './checkpoint.js';
import { decide, filters } from './decide.js';
import { FUTURE_SKEW_S } from './bits.js';
import { mayBeCut, readAll } from './paging.js';

const SETTLE_MS = 25;
const OWNER_HISTORY = 300;

// A changed request is answered from the start. What is asked about the owner never changes, so it stands alone: only the
// questions about other staff, learned from the owner's records, are asked again.
export const requests = (server, state, { since } = {}) => {
  const first = ownerOf(server);
  const owner = [];
  const others = [];
  const wanted = filters({ server, state });
  const staff = new Set(wanted.find((f) => f['#s'] && !f['#t'])?.authors);
  for (const filter of wanted) {
    if (!filter.authors) { owner.push(filter); continue; }
    // An admission record names the server too, so a staff member's are already among those asked by '#s'.
    if (filter['#t']) {
      const outside = filter.authors.filter((a) => !staff.has(a));
      if (outside.length) others.push({ ...filter, authors: outside });
      continue;
    }
    if (filter.authors.includes(first)) owner.push({ ...filter, authors: [first] });
    const rest = filter.authors.filter((a) => a !== first);
    if (rest.length) others.push({ ...filter, authors: rest });
  }
  owner.push({ kinds: [POLICY_KIND], authors: [first], limit: OWNER_HISTORY, ...(since === undefined ? {} : { since }) });
  return { owner, others };
};

export class PolicyStore extends EventTarget {
  constructor({ relayPool, auth = null, storage = null }) {
    super();
    if (!relayPool) throw new Error('PolicyStore: relayPool required');
    this.pool = relayPool; this.auth = auth; this.storage = storage;
    this.servers = new Map();
  }

  _entry(serverId) {
    let entry = this.servers.get(serverId);
    if (!entry) {
      entry = { events: new Map(), state: null, holders: new Set(), asked: new Map(), timer: null, parents: new Map(), lineage: '', paged: new Set() };
      this.servers.set(serverId, entry);
      entry.read = loadRead(this.storage, serverId, this.pool.verifyEvent);
      entry.since = sinceAll(entry.read, this.pool.urls);
      for (const event of entry.read?.events || []) this.ingest(serverId, event);
    }
    return entry;
  }

  state(serverId) {
    const entry = this._entry(serverId);
    entry.state ||= { ...resolve({ events: [...entry.events.values()], server: serverId, verify: () => true }), parents: entry.parents };
    return entry.state;
  }

  setParents(serverId, parents) {
    const entry = this._entry(serverId);
    const lineage = [...parents].map((pair) => pair.join(' ')).sort().join('\n');
    if (lineage === entry.lineage) return;
    entry.lineage = lineage;
    entry.parents = parents;
    entry.state = null;
    entry.timer ||= setTimeout(() => this.flush(serverId), SETTLE_MS);
  }

  events(serverId) { return [...(this.servers.get(serverId)?.events.values() || [])]; }

  decide(serverId, subject, permission, { channel = null, target = null, joinedAt = null } = {}) {
    return decide({ state: this.state(serverId), subject, permission, channel, target, joinedAt });
  }

  ingest(serverId, event) {
    if (!serverId || !event || event.kind !== POLICY_KIND) return false;
    if (event.created_at > Math.floor(Date.now() / 1000) + FUTURE_SKEW_S) return false;
    const d = (event.tags || []).find((t) => t[0] === 'd')?.[1];
    if (!d?.startsWith('zellous-')) return false;
    const entry = this._entry(serverId);
    const key = event.pubkey + '|' + d;
    const prev = entry.events.get(key);
    if (prev && !newer(event, prev)) return false;
    entry.events.set(key, event);
    entry.state = null;
    entry.timer ||= setTimeout(() => this.flush(serverId), SETTLE_MS);
    return true;
  }

  flush(serverId) {
    const entry = this._entry(serverId);
    clearTimeout(entry.timer); entry.timer = null;
    if (entry.holders.size) this._ask(serverId, entry);
    this.dispatchEvent(new CustomEvent('updated', { detail: { serverId } }));
  }

  _ask(serverId, entry) {
    const { owner, others } = requests(serverId, this.state(serverId), { since: entry.since });
    this._readOlder(serverId, entry, [...owner, ...others]);
    this._subscribe(serverId, entry, 'policy-', owner);
    this._subscribe(serverId, entry, 'policy-staff-', others);
  }

  _subscribe(serverId, entry, prefix, wanted) {
    const asked = wanted.length ? JSON.stringify(wanted) : '';
    if (asked === (entry.asked.get(prefix) || '')) return;
    if (!asked) { entry.asked.delete(prefix); this.pool.unsubscribe(prefix + serverId); return; }
    entry.asked.set(prefix, asked);
    this.pool.subscribe(prefix + serverId, wanted, (event) => this.ingest(serverId, event));
  }

  // Once enough records of a question are held that the answer may have been cut, each author it names is read to the end, once.
  _readOlder(serverId, entry, wanted) {
    const held = [...entry.events.values()];
    for (const filter of wanted) {
      // All the owner wrote is the one long list: what was read through before is not read again, relay by relay.
      const everything = filter.authors && Object.keys(filter).every((name) => name[0] !== '#') && filter.authors.join() === ownerOf(serverId);
      if (!filter.authors || (!mayBeCut(filter, held) && !(everything && entry.read))) continue;
      const { authors, ...question } = filter;
      const mark = (author) => JSON.stringify(question) + author;
      const unread = authors.filter((a) => !entry.paged.has(mark(a)));
      if (!unread.length) continue;
      for (const author of unread) entry.paged.add(mark(author));
      const { since, ...whole } = { ...filter, authors: unread };
      const started = Math.floor(Date.now() / 1000);
      const kept = everything ? { since: (url) => sinceOf(entry.read, url), onEvent: (event) => this.ingest(serverId, event), onRead: (url, complete) => { if (url && complete) this._keepRead(serverId, entry, url, started); } } : {};
      readAll(this.pool, everything ? whole : { ...filter, authors: unread }, kept)
        .then((events) => { for (const event of events) this.ingest(serverId, event); })
        .catch((e) => this.dispatchEvent(new CustomEvent('read-failed', { detail: { serverId, message: String(e?.message || e) } })));
    }
  }

  _keepRead(serverId, entry, url, through) {
    if (!this.storage) return;
    const owner = ownerOf(serverId);
    const events = [...entry.events.values()].filter((e) => e.pubkey === owner && !e.tags.some((t) => t[0] === 's') && isPolicyRecord(serverId, e));
    entry.read = { relays: { ...entry.read?.relays, [url]: through }, full: entry.read?.full || Date.now() / 1000, events };
    saveRead(this.storage, serverId, entry.read);
  }

  subscribe(serverId, holder) {
    if (!serverId || !/^[0-9a-f]{64}$/.test(ownerOf(serverId))) return;
    const entry = this._entry(serverId);
    entry.holders.add(holder);
    this._ask(serverId, entry);
  }

  unsubscribe(serverId, holder) {
    const entry = this.servers.get(serverId);
    if (!entry?.holders.delete(holder) || entry.holders.size) return;
    entry.asked.clear();
    entry.paged.clear();
    this.pool.unsubscribe('policy-' + serverId);
    this.pool.unsubscribe('policy-staff-' + serverId);
  }
}

export const createPolicyStore = (opts) => new PolicyStore(opts);
