const CHUNK = 100;
const WAIT_MS = 2500;
const BATCH_GAP_MS = 80;
const TRUSTED_ROLES = ['owner', 'admin'];

export class Deletions {
  constructor({ pool, isRoleOf, mayRemove = () => false, prefix = 'chat-deleted-' }) {
    this.prefix = prefix;
    this.pool = pool;
    this.isRoleOf = isRoleOf;
    this.mayRemove = mayRemove;
    this.claims = new Map();
    this.queued = new Set();
    this.asked = new Set();
    this.open = new Set();
    this.timer = null;
    this.serial = 0;
    this.waiting = [];
  }

  claim(event) {
    let changed = false;
    for (const tag of event.tags || []) {
      if (tag[0] !== 'e' || !tag[1]) continue;
      const authors = this.claims.get(tag[1]) || new Set();
      if (authors.has(event.pubkey)) continue;
      authors.add(event.pubkey);
      this.claims.set(tag[1], authors);
      changed = true;
    }
    return changed;
  }

  covers(msg, serverId) {
    const authors = this.claims.get(msg.id);
    if (!authors) return false;
    return authors.has(msg.userId) || [...authors].some((a) => TRUSTED_ROLES.includes(this.isRoleOf(serverId, a)) || this.mayRemove(serverId, a, msg));
  }

  fetch(ids, onChange) {
    for (const id of ids) if (!this.asked.has(id)) { this.asked.add(id); this.queued.add(id); }
    if (!this.queued.size) return Promise.resolve();
    return new Promise((resolve) => {
      this.waiting.push({ resolve, onChange });
      this.timer ||= setTimeout(() => this._flush(), BATCH_GAP_MS);
    });
  }

  _flush() {
    this.timer = null;
    const ids = [...this.queued];
    const waiting = this.waiting.splice(0);
    this.queued.clear();
    let left = Math.ceil(ids.length / CHUNK);
    const changed = () => { for (const w of waiting) w.onChange?.(); };
    for (let i = 0; i < ids.length; i += CHUNK) {
      const subId = this.prefix + (++this.serial);
      this.open.add(subId);
      const done = () => {
        if (!this.open.delete(subId)) return;
        this.pool.unsubscribe(subId);
        if (--left === 0) for (const w of waiting) w.resolve();
      };
      this.pool.subscribe(subId, [{ kinds: [5], '#e': ids.slice(i, i + CHUNK) }],
        (event) => { if (this.claim(event)) changed(); },
        this.pool.eoseFromAll(done, WAIT_MS));
    }
  }

  // Ask again about these the next time: a removal may have been published while nobody was listening.
  forget(ids) { for (const id of ids) this.asked.delete(id); }

  reset() {
    clearTimeout(this.timer);
    this.timer = null;
    for (const subId of this.open) this.pool.unsubscribe(subId);
    this.open.clear();
    this.queued.clear();
    this.asked.clear();
    for (const w of this.waiting.splice(0)) w.resolve();
  }
}
