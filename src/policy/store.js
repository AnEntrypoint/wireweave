import { resolve, newer, ownerOf, POLICY_KIND } from './resolve.js';
import { decide, filters } from './decide.js';
import { FUTURE_SKEW_S } from './bits.js';

const SETTLE_MS = 25;
const OWNER_HISTORY = 300;

export class PolicyStore extends EventTarget {
  constructor({ relayPool, auth = null }) {
    super();
    if (!relayPool) throw new Error('PolicyStore: relayPool required');
    this.pool = relayPool; this.auth = auth;
    this.servers = new Map();
  }

  _entry(serverId) {
    let entry = this.servers.get(serverId);
    if (!entry) {
      entry = { events: new Map(), state: null, holders: new Set(), asked: '', timer: null, parents: new Map(), lineage: '' };
      this.servers.set(serverId, entry);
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
    const wanted = [...filters({ server: serverId, state: this.state(serverId) }), { kinds: [POLICY_KIND], authors: [ownerOf(serverId)], limit: OWNER_HISTORY }];
    const asked = JSON.stringify(wanted);
    if (asked === entry.asked) return;
    entry.asked = asked;
    this.pool.subscribe('policy-' + serverId, wanted, (event) => this.ingest(serverId, event));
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
    entry.asked = '';
    this.pool.unsubscribe('policy-' + serverId);
  }
}

export const createPolicyStore = (opts) => new PolicyStore(opts);
