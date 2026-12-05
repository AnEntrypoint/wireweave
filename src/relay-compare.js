// Staged reading of history: where a relay can say which events it holds (NIP-77), it is read after the others and
// asked only for what they did not send. A relay that cannot, or answers wrongly or late, is read in full as before.
// Only history, reactions and profiles are staged; authority, deletions and everything live are never.
const STAGED = /^(chat-(?!deleted|purge|live)|unread-(?!others-channels)|th-|reactions-|profiles-|profile-once-|profile-sub-)/;
const RECENT_S = 3600;
const MIN_FULL = 2;
const FIRST_WAIT_MS = 2500;
const ANSWER_MS = 5000;
const PROBE_MS = 5000;
const FETCH_CHUNK = 100;
const ROUNDS_MAX = 40;
const CANNOT = /negentropy|neg-|unknown (message type|cmd|command)|bad msg|unrecogni[sz]ed/i;
const NOBODY = '0'.repeat(64);

export class RelayCompare {
  constructor(pool, negentropy, { firstWaitMs = FIRST_WAIT_MS, answerMs = ANSWER_MS } = {}) {
    this.pool = pool; this.nip77 = negentropy;
    this.firstWaitMs = firstWaitMs; this.answerMs = answerMs;
    this.can = new Map();
    this.jobs = new Map();
    this.next = 0;
    this.counts = { compared: 0, fetched: 0, fellBack: 0 };
  }

  staged(subId, filters) {
    const recent = Math.floor(Date.now() / 1000) - RECENT_S;
    return STAGED.test(subId) && filters.length > 0 && filters.every((f) => !(f.since > recent));
  }

  capable(url) { return this.can.get(url) ?? this.pool._getHealth(url).compares === true; }

  _learn(url, yes) {
    this.can.set(url, yes);
    this.pool._getHealth(url).compares = yes;
    this.pool._scheduleSaveHealth();
  }

  // Whether this relay is read by comparison: it can, and at least two others are read in full.
  compares(url, subId) {
    const sub = this.pool.subs.get(subId);
    if (!sub?.items || sub.full.has(url) || !this.capable(url)) return false;
    const able = this.pool.urls.filter((u) => this.capable(u));
    const spare = Math.max(0, MIN_FULL - (this.pool.urls.length - able.length));
    return able.indexOf(url) >= spare;
  }

  _send(relay, frame, url) {
    if (relay.ws?.readyState !== 1) return false;
    relay.ws.send(JSON.stringify(frame));
    this.pool._bump(url, 'out');
    return true;
  }

  probe(url, relay) {
    if (this.can.get(url) === false) return;
    const id = 'np' + (this.next += 1);
    const empty = new this.nip77.NegentropyStorageVector();
    empty.seal();
    const job = { id, url, relay, probe: true };
    job.timer = setTimeout(() => { this.jobs.delete(id); this._learn(url, false); }, PROBE_MS);
    job.timer.unref?.();
    this.jobs.set(id, job);
    this._send(relay, ['NEG-OPEN', id, { ids: [NOBODY] }, new this.nip77.Negentropy(empty).initiate()], url);
  }

  begin(url, relay, subId) {
    this.drop(url, subId);
    const job = { id: 'nc' + (this.next += 1), url, relay, subId, sub: this.pool.subs.get(subId), at: -1, need: [], rounds: 0, open: false };
    job.timer = setTimeout(() => this._open(job), this.firstWaitMs);
    job.timer.unref?.();
    this.jobs.set(job.id, job);
    this.heard(subId);
  }

  // A relay read in full has finished a staged request: comparisons waiting for it may start.
  heard(subId) {
    const sub = this.pool.subs.get(subId);
    if (!sub?.items) return;
    const waited = this.pool.urls.filter((u) => this.pool.relays.get(u)?.ws?.readyState === 1 && this.pool._asks(u, subId) && !this.compares(u, subId));
    if (!waited.length || !waited.every((u) => sub.eosed.has(u))) return;
    for (const job of this.jobs.values()) if (job.subId === subId && !job.open && !job.probe) this._open(job);
  }

  _watch(job) {
    clearTimeout(job.timer);
    job.timer = setTimeout(() => this._fallBack(job), this.answerMs);
    job.timer.unref?.();
  }

  _open(job) {
    if (job.open) return;
    job.open = true;
    job.at += 1;
    const filter = job.sub.filters[job.at];
    if (!filter) return this._fetch(job);
    try {
      const have = new this.nip77.NegentropyStorageVector();
      for (const [id, at] of job.sub.items) have.insert(at, id);
      have.seal();
      job.neg = new this.nip77.Negentropy(have);
      job.negId = job.id + '.' + job.at;
      this._watch(job);
      if (!this._send(job.relay, ['NEG-OPEN', job.negId, filter, job.neg.initiate()], job.url)) this._forget(job);
    } catch { this._fallBack(job); }
  }

  _fetch(job) {
    const ids = job.need.splice(0, FETCH_CHUNK);
    if (!ids.length) return this._done(job);
    job.fetchId = job.id + '.q' + (this.next += 1);
    this._watch(job);
    if (!this._send(job.relay, ['REQ', job.fetchId, { ids }], job.url)) this._forget(job);
  }

  _done(job) {
    this._forget(job);
    this.counts.compared += 1;
    if (this.pool.subs.get(job.subId) !== job.sub) return;
    job.sub.onEose?.(job.url, this.pool._askedCount(job.subId));
    this.pool._emit('eose', { subId: job.subId });
  }

  _forget(job) {
    clearTimeout(job.timer);
    this.jobs.delete(job.id);
  }

  // Anything unexpected: this relay is asked for the whole request, as it always was.
  _fallBack(job, cannot = false) {
    this._forget(job);
    this.counts.fellBack += 1;
    if (cannot) this._learn(job.url, false);
    if (job.negId) this._send(job.relay, ['NEG-CLOSE', job.negId], job.url);
    if (job.fetchId) this._send(job.relay, ['CLOSE', job.fetchId], job.url);
    if (this.pool.subs.get(job.subId) !== job.sub) return;
    job.sub.full.add(job.url);
    if (job.relay.subIds.delete(job.subId)) this._send(job.relay, ['CLOSE', job.subId], job.url);
    this.pool._sendReq(job.url, job.relay, job.subId);
  }

  drop(url, subId) {
    for (const job of [...this.jobs.values()]) {
      if (job.url !== url || job.subId !== subId || job.probe) continue;
      this._forget(job);
      if (job.negId) this._send(job.relay, ['NEG-CLOSE', job.negId], url);
      if (job.fetchId) this._send(job.relay, ['CLOSE', job.fetchId], url);
    }
  }

  adopt(subId, sub) { for (const job of this.jobs.values()) if (job.subId === subId) job.sub = sub; }

  closed(url) {
    for (const job of [...this.jobs.values()]) if (job.url === url) this._forget(job);
  }

  pending(url, subId) { return [...this.jobs.values()].some((j) => j.url === url && j.subId === subId); }

  _jobFor(url, id) {
    const job = this.jobs.get(String(id).split('.')[0]);
    return job && job.url === url ? job : null;
  }

  // The subscription an event sent in answer to a fetch belongs to.
  fetching(url, id) {
    const job = this._jobFor(url, id);
    return job && job.fetchId === id ? job.subId : null;
  }

  // Returns true when the message was part of a comparison.
  message(url, type, id, payload) {
    if (type === 'NOTICE') {
      const mine = [...this.jobs.values()].filter((j) => j.url === url && (j.probe || j.negId));
      if (!mine.length || !CANNOT.test(String(id || ''))) return false;
      for (const job of mine) { if (job.probe) { this._forget(job); this._learn(url, false); } else this._fallBack(job, true); }
      return true;
    }
    const job = this._jobFor(url, id);
    if (!job) return /^n[pc]\d/.test(String(id));
    if (job.probe) {
      this._forget(job);
      this._learn(url, type === 'NEG-MSG');
      if (type === 'NEG-MSG') this._send(job.relay, ['NEG-CLOSE', id], url);
      return true;
    }
    if (type === 'NEG-MSG' && id === job.negId) this._reconcile(job, payload);
    else if (type === 'EOSE' && id === job.fetchId) { this._send(job.relay, ['CLOSE', id], url); job.fetchId = null; this._fetch(job); }
    else if (type === 'NEG-ERR' || type === 'CLOSED') this._fallBack(job);
    return true;
  }

  _reconcile(job, payload) {
    try {
      job.rounds += 1;
      const answer = job.neg.reconcile(payload, null, (id) => { if (!job.sub.items.has(id) && !job.need.includes(id)) job.need.push(id); });
      if (answer && job.rounds < ROUNDS_MAX) { this._watch(job); this._send(job.relay, ['NEG-MSG', job.negId, answer], job.url); return; }
      if (answer) return this._fallBack(job);
      this._send(job.relay, ['NEG-CLOSE', job.negId], job.url);
      job.negId = null;
      job.open = false;
      this.counts.fetched += job.need.length;
      this._open(job);
    } catch { this._fallBack(job); }
  }
}
