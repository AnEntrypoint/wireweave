

const REACTION_TARGET_CAP = 500;
const REACTION_RESUB_DEBOUNCE_MS = 250;
// Targets gathered since the full filter was last sent travel in a second, small one; past this many they are folded in.
const REACTION_RECENT_MAX = 40;

export class Reactions extends EventTarget {
  constructor({ relayPool, auth }) {
    super();
    if (!relayPool || !auth) throw new Error('Reactions: relayPool + auth required');
    this.pool = relayPool; this.auth = auth;
    this.byTarget = new Map();
    this.gate = null;
    this.ids = new Set();
    this._deletedIds = new Set();
  }

  async react(targetEventId, targetAuthorPubkey, content = '+') {
    if (!this.auth.isLoggedIn()) throw new Error('Not logged in');
    if (!targetEventId) throw new Error('targetEventId required');
    if (this.gate?.(targetEventId, this.auth.pubkey)) throw new Error('you do not have permission to react in this channel');
    if (typeof content !== 'string' || ![...content].length || [...content].length > 64) throw new Error('reaction content must be 1-64 characters');
    const tags = [['e', targetEventId], ['k', '42']];
    if (targetAuthorPubkey) tags.push(['p', targetAuthorPubkey]);
    const signed = await this.auth.sign({ kind: 7, created_at: Math.floor(Date.now() / 1000), tags, content });
    this.pool.publish(signed);

    this._applyReaction(signed, { local: true });
    return signed;
  }

  async unreact(targetEventId) {
    if (!this.auth.isLoggedIn()) throw new Error('Not logged in');
    const mine = this.byTarget.get(targetEventId)?.get(this.auth.pubkey);
    if (!mine) return;
    const signed = await this.auth.sign({ kind: 5, created_at: Math.floor(Date.now() / 1000), tags: [['e', mine.id]], content: 'deleted' });
    this.pool.publish(signed);
    this._deletedIds.add(mine.id);
    while (this._deletedIds.size > 1000) this._deletedIds.delete(this._deletedIds.values().next().value);
    this.byTarget.get(targetEventId)?.delete(this.auth.pubkey);
    this._emitFor(targetEventId);
  }

  getFor(targetEventId) {
    const m = this.byTarget.get(targetEventId);
    if (!m) return [];
    const counts = new Map();
    const users = new Map();
    for (const [pubkey, { content, created_at }] of m) {
      if (this.gate?.(targetEventId, pubkey, created_at)) continue;
      counts.set(content, (counts.get(content) || 0) + 1);
      if (!users.has(content)) users.set(content, []);
      users.get(content).push(pubkey);
    }
    return Array.from(counts.entries()).map(([content, count]) => ({
      content, count, users: users.get(content),
      mine: users.get(content).includes(this.auth.pubkey)
    }));
  }

  subscribeMany(targetEventIds) {
    this.ids = this.ids || new Set();
    let added = false;
    for (const id of targetEventIds) if (id && !this.ids.has(id)) { this.ids.add(id); added = true; }
    while (this.ids.size > REACTION_TARGET_CAP) { const evicted = this.ids.values().next().value; this.ids.delete(evicted); this.byTarget.delete(evicted); }
    if (!added) return;
    clearTimeout(this._resubTimer);
    this._resubTimer = setTimeout(() => this._resubscribe(), REACTION_RESUB_DEBOUNCE_MS);
  }

  _resubscribe() {
    const ids = Array.from(this.ids);
    if (!ids.length) return;
    const recent = ids.filter((id) => !this._sent?.has(id));
    const fold = !this._sent || recent.length > REACTION_RECENT_MAX;
    if (!fold && !recent.length) return;
    if (fold) this._sent = new Set(ids);
    const onEvent = (event) => this._applyReaction(event);
    this.pool.subscribe(fold ? 'reactions-live' : 'reactions-recent', [{ kinds: [7], '#e': fold ? ids : recent }], onEvent);
    if (fold) this.pool.unsubscribe('reactions-recent');
  }

  _applyReaction(event, { local = false } = {}) {
    if (this._deletedIds.has(event.id)) return;
    const targetTag = (event.tags || []).find(t => t[0] === 'e');
    if (!targetTag?.[1]) return;
    const targetId = targetTag[1];
    if (!this.byTarget.has(targetId)) this.byTarget.set(targetId, new Map());
    const m = this.byTarget.get(targetId);
    const existing = m.get(event.pubkey);
    if (!local && existing && existing.created_at > event.created_at) return;
    m.set(event.pubkey, { content: event.content || '+', id: event.id, created_at: event.created_at });
    this._emitFor(targetId);
  }

  refresh() { if (this.byTarget.size) this.dispatchEvent(new CustomEvent('updated', { detail: { targetId: null } })); }

  _emitFor(targetId) {
    this.dispatchEvent(new CustomEvent('updated', { detail: { targetId, reactions: this.getFor(targetId) } }));
  }
}

export const createReactions = (opts) => new Reactions(opts);
