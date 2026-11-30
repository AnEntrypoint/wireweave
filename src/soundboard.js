import { dtag, replaceableTs } from './dtag.js';
import { builtinClips, sha256Hex } from './soundboard-builtin.js';
import {
  SOUNDBOARD_KIND, MAX_CLIP_BYTES, MAX_CLIP_MS, MAX_CLIPS_PER_MEMBER, BUILTIN_AUTHOR,
  boardDtag, hideDtag, clipKey, splitClipKey, parseBoardEvent, parseHideEvent, parsePlayEvent,
  buildBoardContent, buildHideContent, cleanName, normalizeAllow, mayPlay, roleRank
} from './soundboard-schema.js';

const newId = () => Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => b.toString(36).padStart(2, '0')).join('').slice(0, 10);

export class Soundboard extends EventTarget {
  constructor({ relayPool, auth, roles, media, now = () => Date.now() }) {
    super();
    if (!relayPool || !auth || !roles || !media) throw new Error('Soundboard: deps required');
    this.pool = relayPool; this.auth = auth; this.roles = roles; this.media = media; this.now = now;
    this.boards = new Map();
    this.hides = new Map();
    this.subs = new Map();
    this.buffers = new Map();
    this.pending = new Map();
    this.builtins = null;
    this.ctx = null;
  }

  _changed(serverId) { this.dispatchEvent(new CustomEvent('updated', { detail: { serverId } })); }

  async ready() {
    if (!this.builtins) this.builtins = await builtinClips();
    return this.builtins;
  }

  subscribe(serverId) {
    if (!serverId || this.subs.has(serverId)) return;
    const subId = 'soundboard-' + String(serverId).slice(0, 48);
    this.subs.set(serverId, subId);
    this.roles.subscribe(serverId);
    this.roles.addEventListener('updated', (e) => { if (e.detail.serverId === serverId) this._changed(serverId); });
    this.boards.set(serverId, new Map());
    this.hides.set(serverId, new Map());
    this.ready().then(() => this._changed(serverId));
    this.pool.subscribe(subId, [{ kinds: [SOUNDBOARD_KIND], '#d': [boardDtag(serverId), hideDtag(serverId)], limit: 500 }], (event) => this._ingest(serverId, event));
  }

  unsubscribe(serverId) {
    const subId = this.subs.get(serverId);
    if (!subId) return;
    this.pool.unsubscribe(subId);
    this.subs.delete(serverId); this.boards.delete(serverId); this.hides.delete(serverId);
  }

  _ingest(serverId, event) {
    const d = ((event.tags || []).find((t) => t[0] === 'd') || [])[1];
    if (d === boardDtag(serverId)) {
      const board = this.boards.get(serverId);
      if (!board) return;
      const prev = board.get(event.pubkey);
      if (prev && prev.created >= event.created_at) return;
      const parsed = parseBoardEvent(event);
      if (!parsed) return;
      board.set(event.pubkey, parsed);
      this._changed(serverId);
    } else if (d === hideDtag(serverId)) {
      const hides = this.hides.get(serverId);
      if (!hides) return;
      const prev = hides.get(event.pubkey);
      if (prev && prev.created >= event.created_at) return;
      const parsed = parseHideEvent(event);
      if (!parsed) return;
      hides.set(event.pubkey, parsed);
      this._changed(serverId);
    }
  }

  _roleOf(serverId, pubkey) { return this.roles.getRole(serverId, pubkey); }

  hiddenKeys(serverId) {
    const out = new Set();
    for (const h of (this.hides.get(serverId) || new Map()).values()) {
      if (roleRank(this._roleOf(serverId, h.signer)) >= 3) h.hidden.forEach((k) => out.add(k));
    }
    return out;
  }

  list(serverId, { includeHidden = false } = {}) {
    const me = this.auth.pubkey;
    const hidden = this.hiddenKeys(serverId);
    const myRank = roleRank(this._roleOf(serverId, me));
    const entries = [];
    for (const b of this.builtins || []) entries.push({ key: b.key, author: BUILTIN_AUTHOR, id: b.id, name: b.name, e: b.e, sha256: b.sha256, bytes: b.bytes, durMs: b.durMs, allow: 'all', builtin: true, mine: false });
    const authors = [...(this.boards.get(serverId) || new Map()).keys()].sort((a, b) => (a === me ? -1 : b === me ? 1 : a < b ? -1 : 1));
    for (const author of authors) {
      for (const c of this.boards.get(serverId).get(author).clips) entries.push({ key: clipKey(author, c.id), author, id: c.id, name: c.name, e: '🔊', sha256: c.sha256, bytes: c.bytes, durMs: c.durMs, url: c.url, allow: c.allow, builtin: false, mine: author === me });
    }
    return entries
      .map((c) => ({ ...c, hidden: hidden.has(c.key), canPlay: !!me && !hidden.has(c.key) && mayPlay({ allow: c.allow, author: c.author, player: me, roleOfPlayer: this._roleOf(serverId, me) }), canEdit: c.mine, canHide: myRank >= 3 }))
      .filter((c) => includeHidden || !c.hidden);
  }

  find(serverId, key) { return this.list(serverId, { includeHidden: true }).find((c) => c.key === key) || null; }

  verifyPlay(serverId, play) {
    if (!play || !play.author) return null;
    const entry = this.find(serverId, clipKey(play.author, play.id));
    if (!entry || entry.hidden || !play.sha || entry.sha256 !== play.sha) return null;
    if (!mayPlay({ allow: entry.allow, author: entry.author, player: play.by, roleOfPlayer: this._roleOf(serverId, play.by) })) return null;
    return entry;
  }

  verifyPlayEvent(serverId, event) {
    const play = parsePlayEvent(event);
    return play ? this.verifyPlay(serverId, play) : null;
  }

  audioCtx(voice) {
    const live = voice && voice.audioContext && voice.audioContext();
    if (live) return live;
    if (!this.ctx) { const C = globalThis.AudioContext || globalThis.webkitAudioContext; if (!C) throw new Error('no audio support in this browser'); this.ctx = new C(); }
    return this.ctx;
  }

  async decode(bytes, voice) {
    const ctx = this.audioCtx(voice);
    const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    try { return await ctx.decodeAudioData(copy); }
    catch { throw new Error('that file is not audio this browser can decode'); }
  }

  async buffer(entry, voice) {
    const cached = this.buffers.get(entry.sha256);
    if (cached) return cached;
    if (this.pending.has(entry.sha256)) return this.pending.get(entry.sha256);
    const job = (async () => {
      let bytes;
      if (entry.builtin) bytes = (this.builtins || await this.ready()).find((b) => b.key === entry.key).data;
      else {
        const res = await fetch(entry.url);
        if (!res.ok) throw new Error('clip download failed: ' + res.status);
        bytes = new Uint8Array(await res.arrayBuffer());
        if (bytes.length > MAX_CLIP_BYTES) throw new Error('clip is larger than the ' + MAX_CLIP_BYTES + ' byte limit');
        if (await sha256Hex(bytes) !== entry.sha256) throw new Error('clip bytes do not match the recorded hash');
      }
      const buf = await this.decode(bytes, voice);
      if (buf.duration * 1000 > MAX_CLIP_MS + 50) throw new Error('clip is longer than ' + MAX_CLIP_MS / 1000 + ' s');
      this.buffers.set(entry.sha256, buf);
      return buf;
    })();
    this.pending.set(entry.sha256, job);
    try { return await job; } finally { this.pending.delete(entry.sha256); }
  }

  _mine(serverId) { return (this.boards.get(serverId)?.get(this.auth.pubkey)?.clips || []).map((c) => ({ ...c })); }

  async _publishMine(serverId, clips) {
    if (!this.auth.isLoggedIn()) throw new Error('Sign in first');
    if (clips.length > MAX_CLIPS_PER_MEMBER) throw new Error('at most ' + MAX_CLIPS_PER_MEMBER + ' clips per member');
    const signed = await this.auth.sign({ kind: SOUNDBOARD_KIND, created_at: replaceableTs(), tags: [['d', boardDtag(serverId)]], content: buildBoardContent(clips) });
    this.pool.publish(signed);
    this._ingest(serverId, signed);
    return signed;
  }

  async addClip(serverId, file, { name, allow = 'all', voice = null, onStage = () => {} } = {}) {
    if (!this.subs.has(serverId)) throw new Error('soundboard is not loaded for this server');
    if (!this.auth.isLoggedIn()) throw new Error('Sign in first');
    if (!String(file.type || '').startsWith('audio/')) throw new Error('choose an audio file');
    if (file.size > MAX_CLIP_BYTES) throw new Error('clip is ' + (file.size / 1048576).toFixed(2) + ' MB, the limit is 1 MB');
    if (this._mine(serverId).length >= MAX_CLIPS_PER_MEMBER) throw new Error('you already have ' + MAX_CLIPS_PER_MEMBER + ' clips');
    onStage('checking');
    const bytes = new Uint8Array(await file.arrayBuffer());
    const buf = await this.decode(bytes, voice);
    const durMs = Math.round(buf.duration * 1000);
    if (durMs > MAX_CLIP_MS) throw new Error('clip is ' + (durMs / 1000).toFixed(1) + ' s, the limit is ' + MAX_CLIP_MS / 1000 + ' s');
    if (durMs < 50) throw new Error('clip is too short');
    const sha256 = await sha256Hex(bytes);
    onStage('uploading');
    const result = await this.media.upload(file);
    onStage('verifying');
    const back = await fetch(result.url);
    if (!back.ok) throw new Error('uploaded clip could not be read back: ' + back.status);
    if (await sha256Hex(new Uint8Array(await back.arrayBuffer())) !== sha256) throw new Error('the storage server returned different bytes than were uploaded');
    const clean = cleanName(name || file.name.replace(/\.[^.]+$/, '')) || 'clip';
    const clip = { id: newId(), name: clean, url: result.url, sha256, bytes: bytes.length, durMs, allow: normalizeAllow(allow) };
    onStage('publishing');
    await this._publishMine(serverId, [...this._mine(serverId), clip]);
    this.buffers.set(sha256, buf);
    return clip;
  }

  _requireMine(serverId, id) {
    const clips = this._mine(serverId);
    const at = clips.findIndex((c) => c.id === id);
    if (at < 0) throw new Error('only the author can edit a clip');
    return { clips, at };
  }

  async rename(serverId, id, name) {
    const { clips, at } = this._requireMine(serverId, id);
    const clean = cleanName(name);
    if (!clean) throw new Error('a clip needs a name');
    clips[at].name = clean;
    await this._publishMine(serverId, clips);
  }

  async setAllow(serverId, id, allow) {
    const { clips, at } = this._requireMine(serverId, id);
    clips[at].allow = normalizeAllow(allow);
    await this._publishMine(serverId, clips);
  }

  async reorder(serverId, ids) {
    const clips = this._mine(serverId);
    const byId = new Map(clips.map((c) => [c.id, c]));
    if (ids.length !== clips.length || ids.some((i) => !byId.has(i)) || new Set(ids).size !== ids.length) throw new Error('reorder must list every one of your clips once');
    await this._publishMine(serverId, ids.map((i) => byId.get(i)));
  }

  async move(serverId, id, delta) {
    const ids = this._mine(serverId).map((c) => c.id);
    const from = ids.indexOf(id);
    const to = from + delta;
    if (from < 0 || to < 0 || to >= ids.length) return;
    ids.splice(to, 0, ids.splice(from, 1)[0]);
    await this.reorder(serverId, ids);
  }

  async remove(serverId, id) {
    const { clips, at } = this._requireMine(serverId, id);
    clips.splice(at, 1);
    await this._publishMine(serverId, clips);
  }

  async setHidden(serverId, key, hide) {
    if (!splitClipKey(key)) throw new Error('bad clip key');
    if (roleRank(this._roleOf(serverId, this.auth.pubkey)) < 3) throw new Error('only an admin can hide a clip');
    const mine = this.hides.get(serverId)?.get(this.auth.pubkey)?.hidden || [];
    const next = hide ? [...new Set([...mine, key])] : mine.filter((k) => k !== key);
    const signed = await this.auth.sign({ kind: SOUNDBOARD_KIND, created_at: replaceableTs(), tags: [['d', hideDtag(serverId)]], content: buildHideContent(next) });
    this.pool.publish(signed);
    this._ingest(serverId, signed);
  }

  async prepare(serverId, key, voice) {
    const entry = this.find(serverId, key);
    if (!entry) throw new Error('that clip is not on this server\'s soundboard');
    if (entry.hidden) throw new Error('an admin hid this clip');
    if (!entry.canPlay) throw new Error('you may not play this clip');
    return { entry, buffer: await this.buffer(entry, voice) };
  }
}

export const createSoundboard = (opts) => new Soundboard(opts);
