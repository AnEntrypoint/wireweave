import * as P from './private.js';
import { cleanName } from './files.js';
import { readAll } from './policy/paging.js';
import { EVERYONE } from './policy/bits.js';

// The living side of a private channel (zellous docs/notes/private-channels.md): what a signed in person's client
// asks the relays for, which keys it holds, what it may send, and the key duty of whoever may hand keys out.
// Keys and opened texts are held in memory only, for one identity, and go with it.
const LOAD_WAIT_MS = 6000;
const SETTLE_MS = 30;
const HISTORY = 200;
const PAGE = 500;

// What a message of a private channel reads as, or null where it says nothing of its own (a file renamed or removed).
export const sealedLine = (m) => {
  if (m.unfile) return null;
  const file = Array.isArray(m.files) ? m.files[0] : null;
  if (!file) return m.text;
  return file.changed ? null : m.text || 'Added a file: ' + cleanName(file.name) + ' (see Files)';
};

export const CHANNEL_ID = /^[0-9a-f]{32}$/;
export const PRIVATE_TYPE = 'private';

export const cipherFor = (auth, nostrTools) => {
  if (auth.privkey) return P.localCipher({ nostrTools, secretKey: auth.privkey });
  const outside = auth.extension?.nip44;
  return outside ? { encrypt: (pubkey, text) => outside.encrypt(pubkey, text), decrypt: (pubkey, text) => outside.decrypt(pubkey, text) } : null;
};

class Room extends EventTarget {
  constructor(sessions, serverId, channelId) {
    super();
    Object.assign(this, { sessions, serverId, channelId, closed: false });
    this.me = sessions.auth.pubkey;
    this.cipher = cipherFor(sessions.auth, sessions.nostrTools);
    this.records = new Map();
    this.wraps = new Map();
    this.posts = new Map();
    this.epochs = new Map();
    this.held = new Map();
    this.rejected = [];
    this.messages = [];
    this.loaded = false;
    this.postsLoaded = false;
    this.opening = 0;
    this._asked = new Map();
    this._given = new Set();
    this._chain = Promise.resolve();
    this._timer = null;
    this._onPolicy = (e) => { if (e.detail.serverId === serverId) this.touch(); };
    sessions.policy.addEventListener('updated', this._onPolicy);
    this.touch();
  }

  get state() { return this.sessions.policy.state(this.serverId); }

  _sub(name, filters, take, done) {
    const id = 'private-' + name + '-' + this.channelId;
    const asked = JSON.stringify(filters);
    if (this._asked.get(id) === asked) return;
    this._asked.set(id, asked);
    if (!filters.length) { this.sessions.pool.unsubscribe(id); done?.(); return; }
    const finished = done ? this.sessions.pool.eoseFromAll(done, LOAD_WAIT_MS) : undefined;
    this.sessions.pool.subscribe(id, filters, (event) => { if (!this.closed) take(event); }, finished);
  }

  _distributors() {
    const state = this.state;
    return [...new Set([state.owner, ...state.members.keys()])].filter((p) => P.mayManageKeys(state, p, this.channelId)).sort();
  }

  _keep(map) { return (event) => { if (map.has(event.id)) return; map.set(event.id, event); this.touch(); }; }

  touch() {
    if (this.closed || this._timer) return;
    this._timer = setTimeout(() => {
      this._timer = null;
      this._chain = this._chain.then(() => this._work()).catch((error) => { this.failure = error; this._changed(); });
    }, SETTLE_MS);
  }

  settled() { return new Promise((done) => setTimeout(done, SETTLE_MS * 2)).then(() => this._chain); }

  async _work() {
    if (this.closed) return;
    const { sessions, serverId: server, channelId: channel, state } = this;
    const { nostrTools } = sessions;
    const verify = nostrTools.verifyEvent;
    const distributors = this._distributors();
    this._sub('epochs', await P.epochFilters({ server, channel, distributors }), this._keep(this.records), () => { this.loaded = true; this.touch(); });
    this.epochs = await P.readEpochs({ events: [...this.records.values()], server, channel, state, verify });
    if (this.cipher) {
      for (const n of this.epochs.keys()) {
        if (this.held.has(n)) continue;
        const own = await P.ownWrapFilters({ server, channel, n, distributors, cipher: this.cipher });
        const all = async () => this._sub('all-' + n, await P.wrapFilters({ server, channel, n, distributors }), this._keep(this.wraps), () => { this.searched = n; this.touch(); });
        if (!own.length) await all();
        else this._sub('own-' + n, own, this._keep(this.wraps), () => { setTimeout(() => { if (!this.closed && !this.held.has(n)) all(); }, SETTLE_MS * 3); });
      }
      const opened = await P.openWraps({ events: [...this.wraps.values()], epochs: this.epochs, server, channel, state, cipher: this.cipher, verify });
      this.held = opened.held;
      this.rejected = opened.rejected;
    }
    this._sub('posts', await P.messageFilters({ held: this.held, limit: HISTORY }), this._keep(this.posts), () => { this.postsLoaded = true; this.touch(); });
    if (this.wantsAll) await this._all();
    await this._read();
    await this._duty();
    this._changed();
  }

  // Every message under the keys held, not only the newest: a list of files must not end where a page of history does.
  async _all() {
    const count = this.held.size;
    if (!count || count === this.allAt) return;
    for (const filter of await P.messageFilters({ held: this.held, limit: PAGE })) {
      for (const event of await readAll(this.sessions.pool, filter)) if (!this.closed) this.posts.set(event.id, event);
    }
    this.allAt = count;
  }

  async everything() {
    this.wantsAll = true;
    const end = Date.now() + LOAD_WAIT_MS * 2;
    for (;;) {
      this.touch();
      await this.settled();
      if (this.closed || Date.now() > end || (this.postsLoaded && this.held.size && this.allAt === this.held.size)) return;
      await new Promise((r) => setTimeout(r, 200));
    }
  }

  async _read() {
    const { sessions, serverId: server, channelId: channel, state } = this;
    const read = [];
    for (const event of this.posts.values()) {
      const got = await P.openMessage({ event, epochs: this.epochs, held: this.held, server, channel, state, nostrTools: sessions.nostrTools, verify: sessions.nostrTools.verifyEvent });
      if (got.ok) read.push({ event, n: got.n, ...got.body });
    }
    this.messages = read.sort((a, b) => a.event.created_at - b.event.created_at || (a.event.id < b.event.id ? -1 : 1));
  }

  _candidates() {
    const state = this.state;
    const named = [...state.overrides.keys()].filter((key) => key.startsWith(this.channelId + ':')).map((key) => key.slice(this.channelId.length + 1)).filter((who) => /^[0-9a-f]{64}$/.test(who));
    return [...new Set([...state.members.keys(), ...named])];
  }

  // A channel whose closing to everyone has not arrived yet would be keyed to whoever is around.
  _closedToEveryone() { return !!this.state.overrides.get(this.channelId + ':everyone')?.deny.includes('view'); }

  mayManage() { return P.mayManageKeys(this.state, this.me, this.channelId); }

  _mayHandOut() { return !!this.cipher && this.loaded && this.sessions.healthy(this.serverId) && this._closedToEveryone() && this.mayManage(); }

  async _duty() {
    if (!this._mayHandOut() || !this.epochs.size || !this.sessions.keeps(this.serverId)) return;
    const { state, channelId: channel } = this;
    const plan = P.keyPlan({ epochs: this.epochs, held: this.held, state, channel, candidates: this._candidates(), nostrTools: this.sessions.nostrTools, now: this.sessions.now(), history: !!this.sessions.channelEntry(this.serverId, this.channelId)?.history });
    if (plan.missing) return;
    const latest = this.held.get(Math.max(...this.epochs.keys()));
    if (plan.rotate) return this._epoch({ n: plan.n, key: P.newEpochKey(), wrap: plan.wrap, roster: plan.wrap, reason: plan.rotate, name: latest.name, topic: latest.topic });
    const fresh = plan.wrap.filter((p) => !this._given.has(plan.n + ':' + p));
    if (!fresh.length) return;
    const epoch = this.epochs.get(plan.n);
    return this._epoch({ n: plan.n, key: latest.key, wrap: fresh, roster: [...new Set([...plan.roster, ...fresh])].sort(), reason: 'joined', name: latest.name, topic: latest.topic, made: epoch.made });
  }

  _earlier(n) {
    if (!this.sessions.channelEntry(this.serverId, this.channelId)?.history) return [];
    return [...this.held].filter(([past]) => past < n).sort(([a], [b]) => a - b).map(([past, h]) => ({ n: past, key: h.key }));
  }

  async _publish(template, sign = null) {
    if (this.closed || this.sessions.auth.pubkey !== this.me) throw new Error('The identity changed while this was being sent');
    const signed = await (sign ? sign(template) : this.sessions.auth.sign(template));
    this.sessions.pool.publish(signed);
    return signed;
  }

  async _epoch({ n, key, wrap, roster, reason, name, topic, made = null }) {
    const { sessions, serverId: server, channelId: channel, state, cipher } = this;
    const now = sessions.now();
    // Wraps first and the record last, so nobody learns of a key they cannot yet be given.
    for (const recipient of wrap) {
      const event = await this._publish(await P.wrapTemplate({ server, channel, n, key, recipient, name, topic, earlier: this._earlier(n), state, cipher, now }));
      this.wraps.set(event.id, event);
    }
    const record = await this._publish(await P.epochTemplate({ server, channel, n, key, roster, reason, made: made ?? Math.floor(now / 1000), nostrTools: sessions.nostrTools }));
    this.records.set(record.id, record);
    for (const p of wrap) this._given.add(n + ':' + p);
    this.touch();
  }

  async create({ name, topic = '' }) {
    await this.settled();
    if (!this.cipher) throw new Error('This identity cannot encrypt, so it cannot make or join private channels');
    if (!this.mayManage()) throw new Error('You may not hand out keys for this channel');
    if (!this._closedToEveryone()) throw new Error('The channel is not yet closed to everyone');
    if (!this.sessions.healthy(this.serverId)) throw new Error('Most relays are not answering, so no key is made');
    if (this.epochs.size) throw new Error('This channel already has a key');
    const roster = P.recipientsFor({ state: this.state, channel: this.channelId, candidates: [...this._candidates(), this.me] });
    await this._epoch({ n: 1, key: P.newEpochKey(), wrap: roster, roster, reason: 'first', name, topic });
    await this.settled();
  }

  // The name travels inside the wraps, so a new name is a new key given to everyone allowed, under that name.
  async rename({ name, topic = null }) {
    const wanted = String(name || '').trim().slice(0, 100);
    if (!wanted) throw new Error('channel name cannot be empty');
    await this.settled();
    const turn = this._chain.then(async () => {
      const latest = this.epochs.size ? this.held.get(Math.max(...this.epochs.keys())) : null;
      if (!this._mayHandOut() || !this.sessions.keeps(this.serverId) || !latest) throw new Error('Only someone who hands out the keys of this channel and holds the current one can rename it, with most relays answering');
      const roster = P.recipientsFor({ state: this.state, channel: this.channelId, candidates: this._candidates() });
      await this._epoch({ n: Math.max(...this.epochs.keys()) + 1, key: P.newEpochKey(), wrap: roster, roster, reason: 'renamed', name: wanted, topic: topic ?? latest.topic });
    });
    this._chain = turn.catch(() => {});
    await turn;
    await this.settled();
  }

  get name() { return this.epochs.size ? [...this.held].sort(([a], [b]) => b - a)[0]?.[1].name || '' : ''; }

  canSend() {
    if (!this.cipher) return { ok: false, why: 'no-cipher', n: null };
    return P.sendCheck({ epochs: this.epochs, held: this.held, state: this.state, channel: this.channelId, me: this.me, healthy: this.sessions.healthy(this.serverId), nostrTools: this.sessions.nostrTools, now: this.sessions.now() });
  }

  async send(text, { reply = null, edit = null, files = null, unfile = null, sign = null } = {}) {
    await this._chain;
    const check = this.canSend();
    if (!check.ok) return { ok: false, why: check.why };
    const template = await P.messageTemplate({ server: this.serverId, channel: this.channelId, n: check.n, key: this.held.get(check.n).key, text, reply, edit, files, unfile, nostrTools: this.sessions.nostrTools, now: this.sessions.now() });
    const event = await this._publish(template, sign);
    this.posts.set(event.id, event);
    await this._read();
    this._changed();
    return { ok: true, event };
  }

  _changed() { if (!this.closed) this.dispatchEvent(new CustomEvent('changed')); }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this._timer);
    this.sessions.policy.removeEventListener('updated', this._onPolicy);
    for (const id of this._asked.keys()) this.sessions.pool.unsubscribe(id);
    this.held = new Map();
    this.messages = [];
    this.posts.clear();
    this.wraps.clear();
  }
}

export class PrivateSessions extends EventTarget {
  // keeps(serverId): whether key duty is done there. It needs the server's channel list, held for one server at a time.
  constructor({ relayPool, auth, policy, nostrTools, healthy = () => true, channelEntry = () => null, keeps = () => true, now = () => Date.now() }) {
    super();
    Object.assign(this, { pool: relayPool, auth, policy, nostrTools, healthy, channelEntry, keeps, now });
    this.rooms = new Map();
    this._who = auth.pubkey;
    const changed = () => { if (auth.pubkey === this._who) return; this._who = auth.pubkey; this.reset(); };
    for (const name of ['login', 'logout', 'locked']) auth.addEventListener?.(name, name === 'locked' ? () => this.reset() : changed);
  }

  open(serverId, channelId) {
    if (!CHANNEL_ID.test(channelId)) throw new Error('private: not a private channel id');
    if (!this.auth.pubkey) return null;
    const key = serverId + '|' + channelId;
    let room = this.rooms.get(key);
    if (!room) {
      room = new Room(this, serverId, channelId);
      room.addEventListener('changed', () => this.dispatchEvent(new CustomEvent('changed', { detail: { serverId, channelId } })));
      this.rooms.set(key, room);
    }
    return room;
  }

  // Closed to everyone first and listed second, so nobody who sees the entry is ahead of the rule that hides it.
  async make({ serverId, channels, roles, name, topic = '', categoryId = null, allow = [], history = false }) {
    const wanted = String(name || '').trim().slice(0, 100);
    if (!wanted) throw new Error('channel name cannot be empty');
    if (!channels.isOwner() || channels.serverId !== serverId) throw new Error('owner only');
    if (!cipherFor(this.auth, this.nostrTools)) throw new Error('This identity cannot encrypt, so it cannot make or join private channels');
    if (!this.healthy(serverId)) throw new Error('Most relays are not answering, so no key is made');
    const id = P.newChannelId();
    await roles.setOverride(serverId, id, EVERYONE, { deny: ['view'] });
    for (const who of allow) await roles.setOverride(serverId, id, who, { allow: ['view'] });
    await channels.createPrivate({ id, categoryId, history });
    await this.open(serverId, id).create({ name: wanted, topic });
    return id;
  }

  lineOf(m) { return sealedLine(m); }

  drop(serverId) {
    for (const [key, room] of this.rooms) if (room.serverId === serverId) { room.close(); this.rooms.delete(key); }
  }

  reset() {
    for (const room of this.rooms.values()) room.close();
    this.rooms.clear();
    this.dispatchEvent(new CustomEvent('changed', { detail: {} }));
  }
}

export const createPrivateSessions = (options) => new PrivateSessions(options);
