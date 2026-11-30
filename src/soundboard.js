import { dtag, replaceableTs } from './dtag.js';
import { builtinClips, sha256Hex } from './soundboard-builtin.js';
import {
  SOUNDBOARD_KIND, MAX_CLIP_BYTES, MAX_CLIP_MS, MAX_CLIPS_PER_MEMBER, BUILTIN_AUTHOR,
  boardDtag, hideDtag, muteDtag, clipKey, splitClipKey, parseBoardEvent, parseHideEvent, parseMuteEvent, parsePlayEvent,
  buildBoardContent, buildHideContent, buildMuteContent, cleanName, normalizeAllow, normalizeVolume, normalizeClip, mayPlay, roleRank,
  buildExport, parseExport
} from './soundboard-schema.js';

const newId = () => Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => b.toString(36).padStart(2, '0')).join('').slice(0, 10);

const LOAD_TIMEOUT_MS = 4000;
const FETCH_TIMEOUT_MS = 15000;
const BUFFER_CACHE_MAX = 16;

export class Soundboard extends EventTarget {
  constructor({ relayPool, auth, roles, media, now = () => Date.now() }) {
    super();
    if (!relayPool || !auth || !roles || !media) throw new Error('Soundboard: deps required');
    this.pool = relayPool; this.auth = auth; this.roles = roles; this.media = media; this.now = now;
    this.boards = new Map();
    this.hides = new Map();
    this.mutes = new Map();
    this.rolesOff = new Map();
    this.loaded = new Set();
    this.subs = new Map();
    this.buffers = new Map();
    this.pending = new Map();
    this.builtins = null;
    this.ctx = null;
  }

  _markLoaded(serverId) { if (!this.subs.has(serverId) || this.loaded.has(serverId)) return; this.loaded.add(serverId); this._changed(serverId); }

  status(serverId) { return this.loaded.has(serverId) ? 'ready' : 'loading'; }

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
    const onRoles = (e) => { if (e.detail.serverId === serverId) this._changed(serverId); };
    this.roles.addEventListener('updated', onRoles);
    this.rolesOff.set(serverId, () => this.roles.removeEventListener('updated', onRoles));
    this.boards.set(serverId, new Map());
    this.hides.set(serverId, new Map());
    this.mutes.set(serverId, new Map());
    this.ready().then(() => this._changed(serverId));
    this.pool.subscribe(subId, [{ kinds: [SOUNDBOARD_KIND], '#d': [boardDtag(serverId), hideDtag(serverId), muteDtag(serverId)], limit: 500 }], (event) => this._ingest(serverId, event), () => this._markLoaded(serverId));
    setTimeout(() => this._markLoaded(serverId), LOAD_TIMEOUT_MS);
  }

  unsubscribe(serverId) {
    const subId = this.subs.get(serverId);
    if (!subId) return;
    this.pool.unsubscribe(subId);
    const off = this.rolesOff.get(serverId);
    if (off) { off(); this.rolesOff.delete(serverId); }
    this.subs.delete(serverId); this.boards.delete(serverId); this.hides.delete(serverId); this.mutes.delete(serverId); this.loaded.delete(serverId);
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
    } else if (d === muteDtag(serverId)) {
      const mutes = this.mutes.get(serverId);
      if (!mutes) return;
      const prev = mutes.get(event.pubkey);
      if (prev && prev.created >= event.created_at) return;
      const parsed = parseMuteEvent(event);
      if (!parsed) return;
      mutes.set(event.pubkey, parsed);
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

  mutedPlayers(serverId) {
    const out = new Map();
    for (const m of (this.mutes.get(serverId) || new Map()).values()) {
      const rank = roleRank(this._roleOf(serverId, m.signer));
      if (rank < 2) continue;
      for (const pk of m.muted) if (roleRank(this._roleOf(serverId, pk)) < rank && !out.has(pk)) out.set(pk, m.signer);
    }
    return out;
  }

  isPlayerMuted(serverId, pubkey) { return this.mutedPlayers(serverId).has(pubkey); }

  canMutePlayer(serverId, target) {
    const mine = roleRank(this._roleOf(serverId, this.auth.pubkey));
    return mine >= 2 && target !== this.auth.pubkey && roleRank(this._roleOf(serverId, target)) < mine;
  }

  async setPlayerMuted(serverId, target, muted) {
    if (!this.canMutePlayer(serverId, target)) throw new Error('you may not mute that member\'s sounds');
    const mine = this.mutes.get(serverId)?.get(this.auth.pubkey)?.muted || [];
    const next = muted ? [...new Set([...mine, target])] : mine.filter((k) => k !== target);
    const signed = await this.auth.sign({ kind: SOUNDBOARD_KIND, created_at: replaceableTs(), tags: [['d', muteDtag(serverId)]], content: buildMuteContent(next) });
    this.pool.publish(signed);
    this._ingest(serverId, signed);
  }

  list(serverId, { includeHidden = false } = {}) {
    const me = this.auth.pubkey;
    const hidden = this.hiddenKeys(serverId);
    const myRank = roleRank(this._roleOf(serverId, me));
    const entries = [];
    for (const b of this.builtins || []) entries.push({ key: b.key, author: BUILTIN_AUTHOR, id: b.id, name: b.name, e: b.e, sha256: b.sha256, bytes: b.bytes, durMs: b.durMs, volume: 1, allow: 'all', builtin: true, mine: false });
    const authors = [...(this.boards.get(serverId) || new Map()).keys()].sort((a, b) => (a === me ? -1 : b === me ? 1 : a < b ? -1 : 1));
    for (const author of authors) {
      for (const c of this.boards.get(serverId).get(author).clips) entries.push({ key: clipKey(author, c.id), author, id: c.id, name: c.name, e: '🔊', sha256: c.sha256, bytes: c.bytes, durMs: c.durMs, volume: c.volume, url: c.url, allow: c.allow, builtin: false, mine: author === me });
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
    if (this.isPlayerMuted(serverId, play.by)) return null;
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

  async _fetch(url) {
    try { return await fetch(url, { signal: globalThis.AbortSignal.timeout(FETCH_TIMEOUT_MS) }); }
    catch (e) { throw new Error(e && e.name === 'TimeoutError' ? 'the storage host did not answer within ' + FETCH_TIMEOUT_MS / 1000 + ' s' : 'the storage host could not be reached'); }
  }

  _remember(sha, buf) {
    this.buffers.delete(sha);
    this.buffers.set(sha, buf);
    while (this.buffers.size > BUFFER_CACHE_MAX) this.buffers.delete(this.buffers.keys().next().value);
  }

  async buffer(entry, voice) {
    const cached = this.buffers.get(entry.sha256);
    if (cached) return cached;
    if (this.pending.has(entry.sha256)) return this.pending.get(entry.sha256);
    const job = (async () => {
      let bytes;
      if (entry.builtin) bytes = (this.builtins || await this.ready()).find((b) => b.key === entry.key).data;
      else {
        const res = await this._fetch(entry.url);
        if (!res.ok) throw new Error('clip download failed: ' + res.status);
        bytes = new Uint8Array(await res.arrayBuffer());
        if (bytes.length > MAX_CLIP_BYTES) throw new Error('clip is larger than the ' + MAX_CLIP_BYTES + ' byte limit');
        if (await sha256Hex(bytes) !== entry.sha256) throw new Error('clip bytes do not match the recorded hash');
      }
      const buf = await this.decode(bytes, voice);
      if (buf.duration * 1000 > MAX_CLIP_MS + 50) throw new Error('clip is longer than ' + MAX_CLIP_MS / 1000 + ' s');
      this._remember(entry.sha256, buf);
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
    const back = await this._fetch(result.url);
    if (!back.ok) throw new Error('uploaded clip could not be read back: ' + back.status);
    if (await sha256Hex(new Uint8Array(await back.arrayBuffer())) !== sha256) throw new Error('the storage server returned different bytes than were uploaded');
    const clean = cleanName(name || file.name.replace(/\.[^.]+$/, '')) || 'clip';
    const clip = { id: newId(), name: clean, url: result.url, sha256, bytes: bytes.length, durMs, allow: normalizeAllow(allow), volume: 1 };
    onStage('publishing');
    await this._publishMine(serverId, [...this._mine(serverId), clip]);
    this._remember(sha256, buf);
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

  async setVolume(serverId, id, volume) {
    const { clips, at } = this._requireMine(serverId, id);
    clips[at].volume = normalizeVolume(volume);
    await this._publishMine(serverId, clips);
  }

  exportBoard(serverId) {
    const clips = this._mine(serverId);
    if (!clips.length) throw new Error('you have no clips to export');
    return buildExport(clips);
  }

  async importBoard(serverId, text, { voice = null, onStage = () => {} } = {}) {
    const incoming = parseExport(text);
    const mine = this._mine(serverId);
    const added = [];
    const skipped = [];
    for (const raw of incoming) {
      if (mine.length + added.length >= MAX_CLIPS_PER_MEMBER) { skipped.push({ name: String(raw && raw.name), reason: 'you already have ' + MAX_CLIPS_PER_MEMBER + ' clips' }); continue; }
      const clip = normalizeClip({ ...raw, id: newId(), order: 0 });
      if (!clip) { skipped.push({ name: String(raw && raw.name), reason: 'the entry is not a valid clip' }); continue; }
      onStage('checking ' + clip.name);
      try {
        if (mine.concat(added).some((c) => c.sha256 === clip.sha256 && c.name === clip.name)) throw new Error('already on your board');
        const res = await this._fetch(clip.url);
        if (!res.ok) throw new Error('download failed: ' + res.status);
        const bytes = new Uint8Array(await res.arrayBuffer());
        if (bytes.length > MAX_CLIP_BYTES) throw new Error('larger than 1 MB');
        if (await sha256Hex(bytes) !== clip.sha256) throw new Error('the file does not match its recorded hash');
        const buf = await this.decode(bytes, voice);
        if (buf.duration * 1000 > MAX_CLIP_MS + 50) throw new Error('longer than ' + MAX_CLIP_MS / 1000 + ' s');
        this._remember(clip.sha256, buf);
        added.push(clip);
      } catch (e) { skipped.push({ name: clip.name, reason: e.message }); }
    }
    if (added.length) { onStage('publishing'); await this._publishMine(serverId, [...mine, ...added]); }
    return { added: added.length, skipped };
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

  _sharedSha(sha) {
    for (const board of this.boards.values()) for (const member of board.values()) for (const c of member.clips) if (c.sha256 === sha) return true;
    return false;
  }

  async remove(serverId, id) {
    const { clips, at } = this._requireMine(serverId, id);
    const [gone] = clips.splice(at, 1);
    await this._publishMine(serverId, clips);
    this.buffers.delete(gone.sha256);
    if (this._sharedSha(gone.sha256)) return { blob: 'kept', reason: 'another clip uses the same file' };
    try { const res = await this.media.deleteBlob(gone.url); return { blob: 'deleted', host: res.host, status: res.status }; }
    catch (e) { return { blob: 'failed', reason: e.message }; }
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
    if (this.isPlayerMuted(serverId, this.auth.pubkey)) throw new Error('a moderator muted your soundboard plays');
    return { entry, buffer: await this.buffer(entry, voice) };
  }
}

export const createSoundboard = (opts) => new Soundboard(opts);
