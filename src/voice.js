import { replaceableTs, replaceableLead } from './dtag.js';
import { readLinkStats } from './voice-stats.js';
import { qualityDtag, normalizeQuality, buildQualityContent, mayChangeQuality, resolveHubConfig, mungeRemoteOpus } from './voice-quality.js';
import { VOICE_SETTINGS, BY_KEY, voiceDefaults, clampSetting, opusFmtp, RENEGOTIATE_KEYS, HUB_KEYS, VIDEO_WANTS } from './voice-settings.js';
import { CAMERA_KEYS, SCREEN_KEYS, VIDEO_SENDER_KEYS, cameraConstraints, screenConstraints, applyPeerVideo, applyAllVideo, constrainLiveVideo, replaceCamera } from './voice-video.js';
import { buildClipBus, disposeClipBus, outStream, playClip, clipReadiness, replaceMic } from './voice-clips.js';
import { createStreamTap } from './vad/stream-tap.js';
import { deriveRoomId } from './voice-room-id.js';
import { SEALED_VOICE, VOICE_SIGNAL_TTL_S, voiceStay } from './voice-seal.js';
import { restartsIce } from './restart-ice.js';
import { createLinkOutcomes, allLinkOutcomes } from './link-outcomes.js';
import { createCarry, CARRY_CHANNEL, CARRY_CHANNEL_OPTIONS } from './voice-carry.js';
import { createPaths } from './voice-paths.js';
import { predictPorts } from './port-predict.js';
import { ufragOf, candidateFits, heldFor, offerOrder } from './voice-negotiation.js';
import { SPEAKER_ACTIVE_RMS, frameRms, isActive, stepSpeaking, meterLevel } from './voice-activity.js';
import { DC_CHUNK_MAX, encodeJson, encodeBytes, decodeFrame, beginSegment, addSegmentPart, finishSegment } from './voice-segment-frames.js';
import { PEER_STALE_MS, PRESENCE_LAPSE_MS, HUB_CONTRADICT_MS, HUB_UNCONNECTED_MS, buildLiveSet, ownClaim, pickHub, hubContradicted, reelectDelayMs, holdsDisconnectedHub } from './hub-election.js';
import { presenceMark, outOfOrder } from './presence-order.js';
import { STABLE_HUB_BAN_MS, STABLE_HUB_HOLD_MS, STALL_GAP_MS, STALL_GRACE_MS, linkOf, noteHeartbeat, noteTransport, transportBytes, silenceMs, thresholdMs, linkAlive } from './hub-liveness.js';


const DEFAULT_ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:global.stun.twilio.com:3478' }
];
let ICE_SERVERS = DEFAULT_ICE_SERVERS;
export const setIceServers = (list) => { if (Array.isArray(list) && list.length) ICE_SERVERS = list; };
export const getIceServers = () => ICE_SERVERS.slice();
const isTurnUrl = (u) => typeof u === 'string' && (u.startsWith('turn:') || u.startsWith('turns:'));
// Relay-only calls are given nothing but relay servers: a STUN server in the list would still be shown the caller's address.
const relayServers = () => ICE_SERVERS.flatMap((s) => { const urls = (Array.isArray(s.urls) ? s.urls : [s.urls]).filter(isTurnUrl); return urls.length ? [{ ...s, urls }] : []; });
const RELAY_ONLY_NEEDS_SERVER = 'Relay-only calls need a relay server. Add one in Voice & Audio settings, or turn relay-only calls off.';

const PRESENCE_LIVE_MS = 30000;
const HUB_DISCONNECT_MS = 3000;
const SPEAKING_PRESENCE_MS = 1500;
const PRESENCE_LEAD_S = 2;
const HUB_ROUTE_TIMEOUT_MS = 10000;
const HUB_PING_MS = 1000;
const HUB_WATCH_MS = 500;
const OFFER_RETRY_MS = 2500;
const GATHER_STALL_MS = 3000;
const GATHER_RESTART_GAP_MS = 30000;
const reflexCandidates = (list) => (list || []).filter((r) => r?.addr && r?.port).map((r) => ({ candidate: `candidate:0 1 ${(r.protocol || 'udp').toLowerCase()} 1685987071 ${r.addr} ${r.port} typ ${r.type === 'relay' ? 'relay' : 'srflx'}`, sdpMid: '0', sdpMLineIndex: 0 }));
const fingerprintOf = (sdp) => (/a=fingerprint:(\S+ \S+)/.exec(sdp || '') || [])[1] || null;
const OFFER_RETRIES = 3;
const HEARTBEAT = 5000;
const STALL_CHECK = 5000;
const DISCONNECT_GRACE = 8000;

const CONNECT_TIMEOUT = 8000;
// The side that only answers cannot restart anything: it waits out the offerer's restart instead of closing under it.
const ANSWER_TIMEOUT = 30000;
const CANDIDATE_BATCH_MS = 150;
const OUTBOUND_START_WAIT_MS = 120;
const OUTBOUND_POST_ROLL_MS = 500;

const SPEAKER_POLL_MS = 80;
const QUEUE_MAX_SEGMENT_MS = 30000;
const QUEUE_MIME_PREFS = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/ogg'];
const DC_LABEL = 'wireweave-queue';

const OPUS_BITRATE_LADDER = {
  low: 16000,
  medium: 32000,
  high: 48000,
  max: 64000
};
const DEFAULT_AUDIO_QUALITY = 'high';

const defaultCreatePeerConnection = (config) => new RTCPeerConnection(config);
import { NO_WEBRTC, webrtcMissing } from './webrtc-available.js';

export class VoiceSession extends EventTarget {
  constructor({
    fsm, xstate, relayPool, auth, mediaDevices, bans = null, channelIdOf = (name) => name, serverId = '',
    onAudioTrack = null, onVideoTrack = null, createPeerConnection = defaultCreatePeerConnection,
    pttMode = true, micSensitivity = SPEAKER_ACTIVE_RMS, noiseSuppression = true,
    echoCancellation = true, autoGainControl = true, audioQuality = DEFAULT_AUDIO_QUALITY, dtx = false, fec = true, audioSettings = null,
    forceRelay = false, createClipVad = null, stableRelay = false, bridge = false
  }) {
    super();
    if (!fsm || !xstate || !relayPool || !auth || !mediaDevices) throw new Error('VoiceSession: missing deps');
    this.fsm = fsm; this.xstate = xstate; this.pool = relayPool; this.auth = auth; this.md = mediaDevices; this.bans = bans; this.channelIdOf = channelIdOf;
    this.serverId = serverId;
    this.outcomes = createLinkOutcomes({ also: allLinkOutcomes });
    this.carry = createCarry(this);
    this.paths = createPaths(this);
    this.onAudioTrack = onAudioTrack; this.onVideoTrack = onVideoTrack;
    this.createPeerConnection = createPeerConnection;
    this.actor = null;
    this.channelName = ''; this.roomId = '';
    this.peers = new Map(); this.relayed = new Map(); this.participants = new Map();
    this.localStream = null; this.cameraStream = null; this.screenSharing = false;
    this.heartbeat = null; this.joinTs = 0;
    this.muted = false; this.deafened = false;
    this.serverMuted = false; this.serverDeafened = false; this._movedAt = 0; this._kickSeen = 0;
    this._presenceOrder = new Map();
    this._early = heldFor();
    this._orphans = heldFor();
    this._offers = offerOrder();
    this.sfu = { mode: 'mesh', hub: null, hubLostAt: null, electionTimer: null, statsInterval: null, actor: null, seen: new Map(), suspect: new Map(), pubkeyByShortId: new Map(), routeTimer: null, routeFor: null, myClass: undefined };
    this.retrySchedule = {};
    this._epoch = 0;

    this.pttMode = !!pttMode;

    this.micSensitivity = typeof micSensitivity === 'number' && micSensitivity > 0 ? micSensitivity : SPEAKER_ACTIVE_RMS;

    this.noiseSuppression = !!noiseSuppression;
    this.echoCancellation = !!echoCancellation;
    this.autoGainControl = !!autoGainControl;
    this.deviceId = null;

    this.audioSettings = voiceDefaults();
    this.setAudioQuality(audioQuality);
    this.dtx = !!dtx;

    this.fec = !!fec;
    this.audioSettings.dtx = this.dtx; this.audioSettings.fec = this.fec;
    if (audioSettings) this.setAudioSettings(audioSettings);

    this.forceRelay = !!forceRelay;
    this.stableRelay = !!stableRelay;
    this.bridge = !!bridge;

    this.roles = null; this._roomPolicy = null; this._qualityAt = 0;
    this.createClipVad = createClipVad;
    this.clipVad = null;
    this._clipTap = null;
    this._clipSeq = 0;
    this.livePlaybackOpen = true;
  }

  linkOutcomes() { return this.outcomes.snapshot(); }

  setCarry(on) {
    const now = this.carry.set(on);
    if (this.roomId) this._publishPresence('heartbeat').catch(() => {});
    return now;
  }

  setCarryCodec(codec) {
    this.carry.useCodec(codec);
    if (this.roomId) this._publishPresence('heartbeat').catch(() => {});
  }

  // [{ pubkey, why: 'alone' | 'no-carrier' | 'unsupported' | 'off' }]; the 'paths' event says when it changes.
  noPath() { return this.paths.list(); }

  _outTrack() { return outStream(this)?.getAudioTracks()[0] || null; }

  setForceRelay(on) {
    const was = this.forceRelay;
    this.forceRelay = !!on;
    if (this.forceRelay === was) return;
    if (this.forceRelay) this._lastReflexive = null;
    if (this.roomId) this._emit('media-warning', { message: 'Leave the call and join again for the relay-only choice to apply to everyone in it.' });
    else if (this.forceRelay && !relayServers().length) this._emit('media-warning', { message: RELAY_ONLY_NEEDS_SERVER });
  }

  setMicSensitivity(rms) {
    if (typeof rms !== 'number' || !(rms > 0)) return;
    this.micSensitivity = rms;
  }

  setFec(on) { this.fec = !!on; }

  setAudioConstraints({ deviceId, noiseSuppression, autoGainControl, echoCancellation } = {}) {
    if (deviceId !== undefined) this.deviceId = deviceId || null;
    if (noiseSuppression !== undefined) this.noiseSuppression = !!noiseSuppression;
    if (autoGainControl !== undefined) this.autoGainControl = !!autoGainControl;
    if (echoCancellation !== undefined) this.echoCancellation = !!echoCancellation;
  }

  switchInput(deviceId) { return replaceMic(this, deviceId); }

  switchCamera(deviceId) { return replaceCamera(this, deviceId); }

  _micConstraints() {
    return {
      echoCancellation: this.echoCancellation, noiseSuppression: this.noiseSuppression, autoGainControl: this.autoGainControl,
      sampleRate: { ideal: this.audioSettings.sampleRate }, channelCount: { ideal: this.audioSettings.channelMode === 'stereo' ? 2 : 1 },
      ...(this.deviceId ? { deviceId: { exact: this.deviceId } } : {})
    };
  }

  setPttMode(on) { this.pttMode = !!on; }

  setAudioQuality(tier) {
    const bps = OPUS_BITRATE_LADDER[tier];
    this.audioQuality = bps ? tier : DEFAULT_AUDIO_QUALITY;
    this.setAudioSettings({ bitrateKbps: Math.round((bps || OPUS_BITRATE_LADDER[DEFAULT_AUDIO_QUALITY]) / 1000) });
  }

  setAudioSettings(patch = {}) {
    const prev = this.audioSettings;
    const next = { ...prev };
    const changed = new Set();
    for (const k of Object.keys(patch || {})) {
      if (!BY_KEY[k]) continue;
      const v = clampSetting(k, patch[k]);
      if (v !== prev[k]) { next[k] = v; changed.add(k); }
    }
    this.audioSettings = next;
    this._targetBitrate = next.bitrateKbps * 1000;
    this.dtx = next.dtx; this.fec = next.fec;
    this.echoCancellation = next.echoCancellation; this.noiseSuppression = next.noiseSuppression === 'browser'; this.autoGainControl = next.autoGain;
    if (changed.has('noiseSuppression') && this._clipBus) this._applyDenoiser();
    if (HUB_KEYS.some((k) => changed.has(k))) this._hubQualityChanged();
    if (!changed.size) return [];
    if (changed.has('bitrateKbps') || changed.has('jitterBufferMs')) for (const [, peer] of this.peers) if (peer.pc) this._applyAudioHints(peer.pc);
    if (changed.has('jitterBufferMs')) this._applyPlayoutAll();
    if (changed.has('echoCancellation') || changed.has('noiseSuppression') || changed.has('autoGain')) this._applyLiveConstraints();
    if (changed.has('inputGain') && this._clipBus) this._clipBus.setMicGain(next.inputGain);
    if (changed.has('inputLimiter') && this._clipBus) this._clipBus.setMicLimiter(next.inputLimiter);
    if ((this.screenSharing ? SCREEN_KEYS : CAMERA_KEYS).some((k) => changed.has(k))) constrainLiveVideo(this);
    if (VIDEO_SENDER_KEYS.some((k) => changed.has(k))) { this._codecWarned = null; applyAllVideo(this); }
    if (changed.has('incomingVideo')) for (const peer of this.peers.values()) this._sendVideoWant(peer);
    if ([...changed].some((k) => RENEGOTIATE_KEYS.includes(k) && BY_KEY[k].apply === 'renegotiate')) for (const [pk, peer] of this.peers) if (peer.pc) this._renegotiate(pk, peer);
    this._emit('audio-settings', { changed: [...changed], settings: next });
    return [...changed];
  }

  _shareSound(track) {
    if (!track) { this._emit('media-warning', { message: 'the screen is shared without sound: the browser gave none for that choice' }); return; }
    if (!this._clipBus) { this._emit('media-warning', { message: 'the screen is shared without sound: join with a microphone to mix it in' }); return; }
    this._shareTrack = track;
    track.enabled = !this.muted;
    this._shareOff = this._clipBus.addInput(track);
  }

  _dropShareSound() {
    if (this._shareOff) this._shareOff();
    this._shareOff = null; this._shareTrack = null;
  }

  sharingSound() { return !!this._shareTrack && this._shareTrack.readyState === 'live'; }

  _sendVideoWant(peer) { this._dcSendJSON(peer, { type: 'video-want', q: this.audioSettings.incomingVideo }); }

  _isHub() { return !!this.sfu.hub && this.sfu.hub === this.auth.pubkey; }

  _hubConfig() { return resolveHubConfig(this.audioSettings, this._roomPolicy || null); }

  _isOwnSenderTrack(t) {
    if (!t) return false;
    return (this._clipBus && this._clipBus.track === t) || (this.localStream && this.localStream.getAudioTracks().includes(t)) || this._localListenTrack === t;
  }

  _mungeRemote(desc) {
    if (!this._isHub() || !desc || !desc.sdp) return desc;
    return { type: desc.type, sdp: mungeRemoteOpus(desc.sdp, this._hubConfig()) };
  }

  roomQuality() {
    const own = this.audioSettings.bitrateKbps;
    if (!this.sfu.hub) return { mode: 'direct', ownKbps: own, hub: null, effectiveKbps: own, policy: this._roomPolicy || null };
    const self = this._isHub();
    const cfg = self ? this._hubConfig() : ((this.sfu.seen.get(this.sfu.hub) || {}).quality || null);
    const name = self ? this.displayName : ((this.participants.get('nostr-' + this.sfu.hub.slice(0, 12)) || {}).identity || this.sfu.hub.slice(0, 8));
    return { mode: 'hub', hub: this.sfu.hub, self, name, bitrateKbps: cfg ? cfg.bitrateKbps : null, stereo: cfg ? cfg.stereo : null, fec: cfg ? cfg.fec : null, source: cfg ? cfg.source : null, ownKbps: own, effectiveKbps: cfg ? Math.min(own, cfg.bitrateKbps) : own, policy: this._roomPolicy || null };
  }

  _noteRoomQuality() {
    const q = JSON.stringify(this.roomQuality());
    if (q === this._lastRoomQuality) return;
    this._lastRoomQuality = q;
    this._emit('room-quality', this.roomQuality());
  }

  _hubQualityChanged() {
    for (const [, peer] of this.peers) if (peer.pc) this._applyAudioHints(peer.pc);
    if (this._isHub()) {
      for (const [pk, peer] of this.peers) if (peer.pc) this._renegotiate(pk, peer);
      this._publishPresence('heartbeat').catch(() => {});
    }
    this._noteRoomQuality();
  }

  _subscribeQuality() {
    this.pool.subscribe('voice-quality-' + this.roomId, [{ kinds: [30078], '#d': [qualityDtag(this.roomId)] }], (event) => this._onQualityEvent(event));
  }

  _onQualityEvent(event) {
    if (!this.roomId || (this._qualityAt || 0) > event.created_at) return;
    if (!mayChangeQuality(this.roles, this.serverId, event.pubkey)) { this._qualityPending = event; return; }
    this._qualityPending = null;
    let data; try { data = JSON.parse(event.content); } catch { return; }
    this._qualityAt = event.created_at;
    this._roomPolicy = normalizeQuality(data);
    this._hubQualityChanged();
  }

  async publishRoomQuality(policy) {
    if (!this.roomId) throw new Error('join the voice room first');
    if (!mayChangeQuality(this.roles, this.serverId, this.auth.pubkey)) throw new Error('only a server admin can change the room quality');
    const signed = await this.auth.sign({ kind: 30078, created_at: Math.max(Math.floor(Date.now() / 1000), (this._qualityAt || 0) + 1), tags: [['d', qualityDtag(this.roomId)], ['s', this.serverId]], content: buildQualityContent(policy) });
    this.pool.publish(signed);
    this._onQualityEvent(signed);
    return signed.id;
  }

  setDenoiserFactory(factory) { this._denoiserFactory = factory; if (this._clipBus) this._applyDenoiser(); }

  async _applyDenoiser() {
    const bus = this._clipBus; if (!bus) return;
    const want = this.audioSettings.noiseSuppression === 'rnnoise';
    const token = (this._denoiserToken = (this._denoiserToken || 0) + 1);
    if (!want) { bus.setMicProcessor(null); return; }
    if (!this._denoiserFactory) { this._emit('media-warning', { message: 'RNNoise is not available in this build' }); return; }
    if (this._clipBusCtx.sampleRate !== 48000) { this._emit('media-warning', { message: 'RNNoise needs a 48 kHz capture rate; choose 48 kHz and rejoin' }); return; }
    try {
      const node = await this._denoiserFactory(this._clipBusCtx, this.audioSettings.channelMode === 'stereo' ? 2 : 1);
      if (token !== this._denoiserToken || this._clipBus !== bus) { if (node) node.dispose(); return; }
      bus.setMicProcessor(node);
    } catch (e) { this._emit('media-warning', { message: 'RNNoise could not start: ' + (e && e.message) }); }
  }

  _applyPlayoutHints(receiver) {
    if (!receiver) return;
    const ms = this.audioSettings.jitterBufferMs;
    try { receiver.playoutDelayHint = ms / 1000; } catch {}
    try { receiver.jitterBufferTarget = ms; } catch {}
  }

  _applyPlayoutAll() {
    for (const [, peer] of this.peers) if (peer.pc) peer.pc.getReceivers().forEach((r) => { if (r.track && r.track.kind === 'audio') this._applyPlayoutHints(r); });
  }

  _applyLiveConstraints() {
    const c = { echoCancellation: this.echoCancellation, noiseSuppression: this.noiseSuppression, autoGainControl: this.autoGainControl };
    const tracks = this.localStream ? this.localStream.getAudioTracks() : [];
    for (const t of tracks) t.applyConstraints(c).catch((e) => this._emit('media-warning', { message: 'could not change microphone processing: ' + (e && e.message) }));
  }

  setDtx(on) { this.dtx = !!on; }

  _initActor() {
    this.actor = this.xstate.createActor(this.fsm.voiceMachine);
    this.actor.subscribe((snap) => this.dispatchEvent(new CustomEvent('state', { detail: { value: snap.value } })));
    this.actor.start();
  }

  _releaseLocalMedia() {
    this._dropShareSound();
    disposeClipBus(this);
    if (this._localListenTrack) { this._localListenTrack.stop(); this._localListenTrack = null; }
    if (this.localStream) { this.localStream.getTracks().forEach(t => t.stop()); this.localStream = null; }
    if (this._activeAnalyzers) { for (const k of Array.from(this._activeAnalyzers.keys())) this._detachAnalyzer(k); }
    if (this.roomId) { this.pool.unsubscribe('voice-presence-' + this.roomId); this.pool.unsubscribe('voice-signals-' + this.roomId); }
  }

  async connect(channelName, { displayName = 'Guest' } = {}) {
    if (!this._may(this.auth.pubkey, 'voice-join', channelName)) { this._emit('removed', { reason: 'permission' }); return; }
    if (this.forceRelay && !relayServers().length) { this._emit('removed', { reason: 'relay-server', message: RELAY_ONLY_NEEDS_SERVER }); return; }
    if (this.createPeerConnection === defaultCreatePeerConnection && webrtcMissing()) { this._emit('removed', { reason: 'no-webrtc', message: NO_WEBRTC }); return; }
    if (!this.actor) this._initActor();
    if (!this.actor.getSnapshot().can({ type: 'connect' })) await this.disconnect();
    const epoch = ++this._epoch;
    this.actor.send({ type: 'connect' });
    this.channelName = channelName;
    this.joinTs = Math.floor(Date.now() / 1000);
    this.userMuted = false;
    this.serverMuted = false; this.serverDeafened = false;
    this.displayName = displayName;
    try {
      const roomId = await deriveRoomId(this.serverId, channelName);
      if (epoch !== this._epoch) return;

      let stream = null;
      try {
        stream = await this.md.getUserMedia({ audio: this._micConstraints() });
      } catch (mediaErr) {
        this._emit('media-warning', { message: 'joined listen-only: ' + mediaErr.message });
      }
      if (epoch !== this._epoch) { if (stream) stream.getTracks().forEach(t => t.stop()); return; }
      this.roomId = roomId;
      this.localStream = stream;

      this.muted = this.pttMode;
      if (this.localStream) this.localStream.getAudioTracks().forEach(t => t.enabled = !this.pttMode);
      this.participants.clear();
      this.participants.set('local', { identity: displayName, isSpeaking: false, isMuted: this.pttMode, isLocal: true, hasVideo: false, connectionQuality: 'good' });

      if (this.localStream) {
        const track = this.localStream.getAudioTracks()[0];
        this._localListenTrack = null;
        if (track && typeof track.clone === 'function') { try { this._localListenTrack = track.clone(); } catch { this._localListenTrack = null; } }
        if (this._localListenTrack) this._localListenTrack.enabled = true;
        const listenStream = this._localListenTrack && typeof MediaStream !== 'undefined' ? new MediaStream([this._localListenTrack]) : this.localStream;
        this._attachAnalyzer('local', listenStream);
        this._startClipVad(listenStream);
      }
      buildClipBus(this);
      this.actor.send({ type: 'connected' });
      this._stay?.close();
      this._stay = voiceStay(this.auth.NT);
      this._subscribeSignals();
      this._presenceOrder.clear();
      this._early.clear(); this._orphans.clear(); this._offers.clear();
      this._subscribePresence();
      this._subscribeQuality();
      this._joinTs = Date.now();
      this._hubConfirmed = false;
      await this._publishPresence('join');
      if (epoch !== this._epoch) return;
      this._startHeartbeat();
      this._sfuStart();
      this._subscribeBanEnforcement();
      this._emit('connected', { roomId: this.roomId, channelName });
      this._enforceBans();
    } catch (e) {
      if (epoch !== this._epoch) return;
      this._releaseLocalMedia();
      const snap = () => this.actor.getSnapshot();
      if (snap().can({ type: 'fail' })) this.actor.send({ type: 'fail' });
      else if (snap().can({ type: 'disconnect' })) { this.actor.send({ type: 'disconnect' }); if (snap().can({ type: 'done' })) this.actor.send({ type: 'done' }); }
      this._emit('error', { message: 'connect failed: ' + e.message });
      throw e;
    }
  }

  async disconnect() {
    if (!this.actor || this.actor.getSnapshot().matches('idle')) return;
    if (!this.actor.getSnapshot().can({ type: 'disconnect' })) return;
    ++this._epoch;
    this.actor.send({ type: 'disconnect' });
    try { await this._publishPresence('leave'); } catch {}
    this._stopHeartbeat();
    this._sfuStop();
    for (const pk of Array.from(this.peers.keys())) this._closePeer(pk);
    this.peers.clear();
    for (const pk of Array.from(this.relayed.keys())) this._dropRelayed(pk);
    for (const pk of Object.keys(this.retrySchedule)) this._cancelReconnect(pk);
    if (this._activityTimer) { clearInterval(this._activityTimer); this._activityTimer = null; }
    if (this._activeAnalyzers) { for (const k of Array.from(this._activeAnalyzers.keys())) this._detachAnalyzer(k); }
    this._stopClipVad();
    if (this._outboundRec) { try { this._outboundRec.rec.stop(); } catch {} this._outboundRec = null; }
    disposeClipBus(this);
    if (this._actx && this._actx.state !== 'closed') { try { this._actx.close(); } catch {} this._actx = null; }
    this._dropShareSound();
    if (this.cameraStream) { this.cameraStream.getTracks().forEach(t => t.stop()); this.cameraStream = null; }
    if (this.localStream) { this.localStream.getTracks().forEach(t => t.stop()); this.localStream = null; }
    if (this._localListenTrack) { this._localListenTrack.stop(); this._localListenTrack = null; }
    if (this.roomId) { this.pool.unsubscribe('voice-presence-' + this.roomId); this.pool.unsubscribe('voice-signals-' + this.roomId); this.pool.unsubscribe('voice-quality-' + this.roomId); }
    this._roomPolicy = null; this._qualityAt = 0; this._lastRoomQuality = null;
    this._unsubscribeBanEnforcement();
    this.participants.clear();
    this._stay?.close(); this._stay = null;
    this.roomId = ''; this.channelName = '';
    this.muted = false; this.deafened = false;
    this.serverMuted = false; this.serverDeafened = false; this.livePlaybackOpen = true;
    this.actor.send({ type: 'done' });
    this._dropShareSound();
    if (this.cameraStream) { this.cameraStream.getTracks().forEach(t => t.stop()); this.cameraStream = null; }
    this._emit('disconnected', {});
  }

  toggleMic() { const r = this.setMuted(!this.muted); this.userMuted = this.muted; this._scheduleMutePresence(); return r; }

  _may(pubkey, permission, channelName = this.channelName) {
    if (!this.bans?.can || !this.serverId || !pubkey) return true;
    return this.bans.can(this.serverId, pubkey, permission, this.channelIdOf(channelName));
  }

  async setCamera(on) {
    const want = !!on;
    if (want && !this._may(this.auth.pubkey, 'voice-video')) { this._emit('media-warning', { message: 'you do not have permission to use the camera in this channel' }); return; }
    if (want && this.screenSharing) await this.setScreen(false);
    if (want === !!this.cameraStream) return;
    if (!want) {
      this.screenSharing = false;
      this._dropShareSound();
      this.cameraStream.getTracks().forEach(t => t.stop());
      this.cameraStream = null;
      for (const [pk, peer] of this.peers) this._detachCamera(peer, pk);
      this._setLocalVideo(false);
      return;
    }
    let stream;
    try { stream = await this.md.getUserMedia({ video: cameraConstraints(this.audioSettings, this.videoDeviceId || null) }); }
    catch (e) { this._emit('media-warning', { message: 'camera unavailable: ' + e.message }); return; }
    this.cameraStream = stream;
    const track = stream.getVideoTracks()[0];
    track.onended = () => { if (this.cameraStream === stream) this.setCamera(false); };
    this._setLocalVideo(true);
    for (const [pk, peer] of this.peers) this._attachCamera(peer, pk);
  }

  async setScreen(on) {
    const want = !!on;
    if (want === !!this.screenSharing) return;
    if (!want) {
      this.screenSharing = false;
      if (this.cameraStream) await this.setCamera(false);
      return;
    }
    if (!this._may(this.auth.pubkey, 'screen-share')) { this._emit('media-warning', { message: 'you do not have permission to share your screen in this channel' }); return; }
    if (!this.md || typeof this.md.getDisplayMedia !== 'function') { this._emit('media-warning', { message: 'screen sharing is not available in this browser' }); return; }
    let stream;
    const sound = this.audioSettings.screenAudio;
    try { stream = await this.md.getDisplayMedia({ video: screenConstraints(this.audioSettings), audio: sound ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false } : false }); }
    catch (e) { this._emit('media-warning', { message: 'screen sharing was not started: ' + e.message }); return; }
    if (this.cameraStream) await this.setCamera(false);
    this.cameraStream = stream;
    this.screenSharing = true;
    stream.getVideoTracks()[0].contentHint = this.audioSettings.screenHint;
    if (sound) this._shareSound(stream.getAudioTracks()[0] || null);
    stream.getVideoTracks()[0].onended = () => { if (this.cameraStream === stream) this.setScreen(false); };
    this._setLocalVideo(true);
    for (const [pk, peer] of this.peers) this._attachCamera(peer, pk);
  }

  _setLocalVideo(on) {
    const screen = !!on && this.screenSharing;
    const local = this.participants.get('local'); if (local) { local.hasVideo = on; local.screen = screen; }
    for (const peer of this.peers.values()) this._dcSendJSON(peer, { type: 'video', on: !!on, screen });
    this._emit('local-video', { stream: on ? this.cameraStream : null });
    this._emit('participants', { list: this.getParticipants() });
  }

  _detachCamera(peer, peerPubkey) {
    const tr = peer.pc?.getTransceivers().find(t => t.receiver.track.kind === 'video' && t.sender.track && !peer.relayTxs?.has(t));
    if (!tr) return;
    tr.sender.replaceTrack(null).catch(() => {});
    tr.direction = 'recvonly';
    this._renegotiate(peerPubkey, peer);
  }

  _attachCamera(peer, peerPubkey) {
    const pc = peer.pc; if (!pc || !this.cameraStream) return;
    const track = this.cameraStream.getVideoTracks()[0];
    const tr = pc.getTransceivers().find(t => t.receiver.track.kind === 'video' && !t.stopped && !peer.relayTxs?.has(t));
    if (tr) { tr.direction = 'sendrecv'; tr.sender.replaceTrack(track).catch(() => {}); }
    else pc.addTrack(track, this.cameraStream);
    this._renegotiate(peerPubkey, peer);
  }

  _setRemoteVideo(peerPubkey, on, screen) {
    const p = this.participants.get('nostr-' + peerPubkey.slice(0, 12));
    if (!p) return;
    const isScreen = screen === undefined ? !!p.screen : screen;
    if (!!p.hasVideo === on && !!p.screen === isScreen) return;
    p.hasVideo = on;
    p.screen = isScreen;
    this._emit('participants', { list: this.getParticipants() });
  }

  setMuted(want) {
    const next = !!want;
    if (!next && this.serverMuted) { this._emit('server-mute-block', {}); return; }
    if (this.muted === next) return;
    this.muted = next;
    if (this.localStream) this.localStream.getAudioTracks().forEach(t => t.enabled = !this.muted);

    if (this._localListenTrack) this._localListenTrack.enabled = true;
    if (this._shareTrack) this._shareTrack.enabled = !this.muted;
    const local = this.participants.get('local'); if (local) local.isMuted = this.muted;
    this._noteLocalSpeaking();
    if (this.muted) this._localActivityClear();
    this._emit('mic', { muted: this.muted });
    this._emit('participants', { list: this.getParticipants() });
  }

  _ensureAudioCtx() {
    if (this._actx && this._actx.state !== 'closed') return this._actx;
    const Ctx = (typeof AudioContext !== 'undefined') ? AudioContext : (typeof webkitAudioContext !== 'undefined') ? webkitAudioContext : null;
    if (!Ctx) return null;
    const hint = { interactive: 'interactive', balanced: 'balanced', playback: 'playback' }[this.audioSettings.playbackQuality] || 'balanced';
    try { this._actx = new Ctx({ sampleRate: this.audioSettings.sampleRate, latencyHint: hint }); } catch { this._actx = new Ctx(); }
    this._activeAnalyzers = new Map();
    this._mixedDest = this._actx.createMediaStreamDestination();
    this._mixedGain = this._actx.createGain();
    this._mixedGain.gain.value = 1.0;
    this._mixedGain.connect(this._mixedDest);
    if (!this._activityTimer) this._activityTimer = setInterval(() => this._pollActivity(), SPEAKER_POLL_MS);
    return this._actx;
  }

  _attachAnalyzer(key, stream, { tap = false } = {}) {
    const ctx = this._ensureAudioCtx(); if (!ctx || !stream) return;
    if (this._activeAnalyzers.has(key)) return;
    try {
      const src = ctx.createMediaStreamSource(stream);
      const an = ctx.createAnalyser(); an.fftSize = 512; an.smoothingTimeConstant = 0.4;
      src.connect(an);
      let tapNode = null;
      if (tap) { tapNode = ctx.createGain(); tapNode.gain.value = 1.0; src.connect(tapNode); tapNode.connect(this._mixedGain); }
      this._activeAnalyzers.set(key, { src, an, tapNode, lastActive: 0, speaking: false });
    } catch {}
  }

  _detachAnalyzer(key) {
    const a = this._activeAnalyzers?.get(key); if (!a) return;
    try { a.tapNode?.disconnect(); } catch {}
    try { a.an?.disconnect(); } catch {}
    try { a.src?.disconnect(); } catch {}
    this._activeAnalyzers.delete(key);
    this._setSpeaking(key, false);
  }

  _pollActivity() {
    if (!this._activeAnalyzers || !this._activeAnalyzers.size) return;
    const buf = new Uint8Array(256);
    const now = Date.now();
    for (const [key, a] of this._activeAnalyzers) {
      a.an.getByteTimeDomainData(buf);
      const rms = frameRms(buf);
      const step = stepSpeaking(a, isActive({ key, rms, micSensitivity: this.micSensitivity, clipVad: this.clipVad }), now);
      if (step.changed) this._setSpeaking(key, step.speaking);
      if (key === 'local') this._emit('local-level', { level: meterLevel(rms), rms });
    }
    this._maybeAutoTransmit();
  }

  async _startClipVad(stream) {
    if (!this.createClipVad || this.clipVad) return;
    const ctx = this._ensureAudioCtx(); if (!ctx) return;
    const epoch = this._epoch;
    try {
      const vad = this.createClipVad({ sampleRate: ctx.sampleRate });
      await vad.ready;
      const tap = await createStreamTap({ ctx, stream, onSamples: (samples) => vad.push(samples) });
      if (epoch !== this._epoch) { tap.close(); return; }
      this.clipVad = vad; this._clipTap = tap;
    } catch (e) { this._emit('media-warning', { message: 'voice detector unavailable, using the energy gate: ' + e.message }); }
  }

  _stopClipVad() {
    try { this._clipTap?.close(); } catch {}
    this._clipTap = null; this.clipVad = null;
  }

  _setSpeaking(key, val) {
    const isLocal = key === 'local';
    if (isLocal) {
      this._localVad = !!val;
      this._noteLocalSpeaking();
      const p = this.participants.get('local'); if (p && p.isSpeaking !== val) { p.isSpeaking = val; this._emit('participants', { list: this.getParticipants() }); this._emit('speaker', { key: 'local', isLocal: true, speaking: val }); }
    } else {
      const shortId = 'nostr-' + key.slice(0, 12);
      const p = this.participants.get(shortId);
      if (p && p.isSpeaking !== val) { p.isSpeaking = val; this._emit('participants', { list: this.getParticipants() }); this._emit('speaker', { key, isLocal: false, speaking: val }); }
    }
  }

  _localActivityClear() {
    const a = this._activeAnalyzers?.get('local'); if (a) { a.lastActive = 0; if (a.speaking) { a.speaking = false; this._setSpeaking('local', false); } }
  }

  anyRemoteSpeaking() {
    if (!this._activeAnalyzers) return false;
    for (const [k, a] of this._activeAnalyzers) if (k !== 'local' && a.speaking && !this.sfu.seen.get(k)?.bridge) return true;
    return false;
  }

  requestTransmit() {
    if (!this.localStream) { this._emit('transmit-denied', { reason: 'no-microphone' }); return false; }
    this._wantsTransmit = true;
    if (!this.anyRemoteSpeaking()) { this.setMuted(false); this._emit('transmit', { mode: 'live' }); return true; }

    this._beginOutboundCapture();
    this._emit('transmit', { mode: 'queued' });
    return false;
  }

  releaseTransmit() {
    this._wantsTransmit = false;
    if (this._outboundRec) this._finalizeOutboundCapture();

    if (this.pttMode && !this.muted) this.setMuted(true);
    this._emit('transmit', { mode: 'idle' });
  }

  _maybeAutoTransmit() {
    if (!this._wantsTransmit) return;

    if (this._outboundRec && !this._outboundRec.releasing && !this.anyRemoteSpeaking()) {
      this.setMuted(false);
      this._releaseOutboundCapture();
      this._emit('transmit', { mode: 'live' });
    }

    else if (!this.muted && this.anyRemoteSpeaking()) {
      this._beginOutboundCapture(() => { this.setMuted(true); const o = this._outboundRec; if (o && o.muteAt === null) o.muteAt = performance.now(); });
      this._emit('transmit', { mode: 'queued' });
    }
  }

  _pickMime() {
    if (typeof MediaRecorder === 'undefined') return null;
    for (const m of QUEUE_MIME_PREFS) if (MediaRecorder.isTypeSupported(m)) return m;
    return '';
  }

  _beginOutboundCapture(onRecording = () => {}) {
    if (this._outboundRec && this._outboundRec.releasing) this._finalizeOutboundCapture();
    if (this._outboundRec) { onRecording(); return; }
    if (!this.localStream || this.userMuted) { onRecording(); return; }
    const mime = this._pickMime(); if (mime === null) { onRecording(); return; }
    let source = this.localStream;
    if (this._localListenTrack && typeof MediaStream !== 'undefined' && typeof this._localListenTrack.clone === 'function') { try { source = new MediaStream([this._localListenTrack.clone()]); } catch { source = this.localStream; } }
    const segId = (this.auth.pubkey?.slice(0, 8) || 'me') + '-' + Date.now();
    const chunks = [];
    let rec;
    try { rec = new MediaRecorder(source, mime ? { mimeType: mime } : undefined); } catch { source.getTracks().forEach(t => t.stop()); onRecording(); return; }
    rec.ondataavailable = e => { if (e.data && e.data.size) chunks.push(e.data); };
    const o = { rec, source, chunks, segId, mime: mime || rec.mimeType, ts: Date.now(), startedAt: performance.now(), muteAt: null, unmuteAt: null, releasing: false, releaseTimer: null, capLimit: setTimeout(() => this._finalizeOutboundCapture(), QUEUE_MAX_SEGMENT_MS) };
    let announced = false;
    const announce = () => { if (announced) return; announced = true; o.startedAt = performance.now(); onRecording(); };
    rec.onstart = announce;
    this._outboundRec = o;
    rec.start(250);
    setTimeout(announce, OUTBOUND_START_WAIT_MS);
    this._emit('segment-start', { kind: 'outbound', segId });
  }

  _releaseOutboundCapture() {
    const o = this._outboundRec; if (!o || o.releasing) return;
    o.releasing = true;
    o.unmuteAt = performance.now();
    o.releaseTimer = setTimeout(() => { o.releaseTimer = null; if (this._outboundRec === o) this._finalizeOutboundCapture(); }, OUTBOUND_POST_ROLL_MS);
  }

  async _finalizeOutboundCapture() {
    const o = this._outboundRec; if (!o) return;
    this._outboundRec = null;
    clearTimeout(o.capLimit);
    clearTimeout(o.releaseTimer);
    if (o.rec.state !== 'inactive') {
      const stopped = new Promise(r => o.rec.onstop = r);
      try { o.rec.stop(); } catch {}
      await stopped;
    }
    if (o.source !== this.localStream) o.source.getTracks().forEach(t => t.stop());
    if (!o.chunks.length) return;
    const blob = new Blob(o.chunks, { type: o.mime });
    const buf = new Uint8Array(await blob.arrayBuffer());
    const end = Date.now();
    const segment = { id: o.segId, seq: ++this._clipSeq, from: this.auth.pubkey, name: this.displayName || 'Me', mime: o.mime, ts: o.ts, dur: end - o.ts, muteMs: o.muteAt === null ? null : Math.round(o.muteAt - o.startedAt), unmuteMs: o.unmuteAt === null ? null : Math.round(o.unmuteAt - o.startedAt), bytes: buf };
    const verdict = this.clipVad?.assess(o.ts, end, { fragment: true });
    if (verdict && verdict.frames > 0 && !verdict.keep) { this._emit('segment-dropped', { kind: 'outbound', segment: { ...segment, bytes: null }, verdict }); return; }
    this._emit('segment-finalized', { kind: 'outbound', segment });
    this._broadcastSegment(segment);
  }

  _ensureDataChannel(peer, peerPubkey, isOfferer) {
    if (peer.dc) return;
    if (isOfferer) {
      try {
        const dc = peer.pc.createDataChannel(DC_LABEL, { ordered: true });
        peer.dc = dc; this._wireDataChannel(dc, peer, peerPubkey);
      } catch {}
    } else {
      peer.pc.ondatachannel = (ev) => { if (ev.channel.label === DC_LABEL) { peer.dc = ev.channel; this._wireDataChannel(peer.dc, peer, peerPubkey); } };
    }
  }

  _wireDataChannel(dc, peer, peerPubkey) {
    dc.binaryType = 'arraybuffer';
    peer._dcInbox = new Map();
    dc.onmessage = (e) => this._dcOnMessage(e.data, peer, peerPubkey);
    dc.onopen = () => { if (this.audioSettings.incomingVideo !== 'auto') this._sendVideoWant(peer); this._sendVideoState(peer, peerPubkey); this._emit('dc-open', { peerPubkey }); };
    dc.onclose = () => this._emit('dc-close', { peerPubkey });
  }

  _sendVideoState(peer, peerPubkey) {
    if (this.cameraStream) {
      const track = this.cameraStream.getVideoTracks()[0];
      if (peer.pc && !peer.pc.getSenders().some((s) => s.track === track)) this._attachCamera(peer, peerPubkey);
      this._dcSendJSON(peer, { type: 'video', on: true, screen: this.screenSharing });
    }
    if (this.sfu.hub !== this.auth.pubkey) return;
    for (const [pk, other] of this.peers) if (pk !== peerPubkey && other.videoOn) this._dcSendJSON(peer, { type: 'video', on: true, screen: !!other.videoScreen, src: pk });
  }

  _dcSendJSON(peer, obj) {
    if (!peer.dc || peer.dc.readyState !== 'open') return false;
    try { peer.dc.send(encodeJson(obj)); return true; } catch { return false; }
  }
  _dcSendBytes(peer, segId, idx, total, bytes) {
    if (!peer.dc || peer.dc.readyState !== 'open') return false;
    try { peer.dc.send(encodeBytes(segId, idx, total, bytes)); return true; } catch { return false; }
  }

  async _broadcastSegment(seg, exceptPk = null) {
    const open = [];
    for (const [pk, peer] of this.peers) if (pk !== exceptPk && peer.dc?.readyState === 'open') open.push([pk, peer]);
    if (!open.length) return;
    const meta = { type: 'seg-meta', segId: seg.id, from: seg.from, name: seg.name, mime: seg.mime, ts: seg.ts, dur: seg.dur, seq: seg.seq, muteMs: seg.muteMs, unmuteMs: seg.unmuteMs, total: Math.ceil(seg.bytes.length / DC_CHUNK_MAX), bytes: seg.bytes.length };
    for (const [, peer] of open) this._dcSendJSON(peer, meta);
    let idx = 0;
    for (let off = 0; off < seg.bytes.length; off += DC_CHUNK_MAX, idx++) {
      const slice = seg.bytes.subarray(off, Math.min(off + DC_CHUNK_MAX, seg.bytes.length));
      for (const [, peer] of open) this._dcSendBytes(peer, seg.id, idx, meta.total, slice);
    }
    for (const [, peer] of open) this._dcSendJSON(peer, { type: 'seg-end', segId: seg.id });
  }

  _dcOnMessage(data, peer, peerPubkey) {
    const frame = decodeFrame(data);
    if (!frame) return;
    if (frame.kind === 'json') {
      const obj = frame.obj;
      if (obj.type === 'hb') {
        noteHeartbeat(linkOf(peer), Date.now(), Date.now() >= (this.sfu.calmAt || 0));
        if (obj.relays) for (const [streamId, src] of Object.entries(obj.relays)) if (!peer.relayMap?.has(streamId)) this._noteRelay(peer, peerPubkey, streamId, src);
      }
      else if (obj.type === 'video-want') { if (VIDEO_WANTS.includes(obj.q)) { peer.videoWant = obj.q; applyPeerVideo(this, peer); } }
      else if (obj.type === 'video') {
        const source = obj.src && this.sfu.hub === peerPubkey ? obj.src : peerPubkey;
        if (source === peerPubkey) { peer.videoOn = !!obj.on; peer.videoScreen = !!obj.screen; }
        this._setRemoteVideo(source, !!obj.on, !!obj.screen);
        if (source === peerPubkey && this.sfu.hub === this.auth.pubkey) {
          for (const [pk, other] of this.peers) if (pk !== peerPubkey) this._dcSendJSON(other, { type: 'video', on: !!obj.on, screen: !!obj.screen, src: peerPubkey });
          this._sfuRelayAll();
        }
      }
      else if (obj.type === 'seg-meta') {
        beginSegment(peer._dcInbox, obj);
      } else if (obj.type === 'seg-end') {
        const done = finishSegment(peer._dcInbox, obj.segId); if (!done) return;
        const inbox = done;
        const buf = done.bytes;
        const segment = { id: inbox.meta.segId, from: inbox.meta.from || peerPubkey, name: inbox.meta.name, mime: inbox.meta.mime, ts: inbox.meta.ts, dur: inbox.meta.dur, seq: inbox.meta.seq, muteMs: inbox.meta.muteMs ?? null, unmuteMs: inbox.meta.unmuteMs ?? null, bytes: buf };
        this._emit('segment-received', { kind: 'inbound', from: segment.from, segment });
        if (this.sfu.hub === this.auth.pubkey && segment.from === peerPubkey) this._broadcastSegment(segment, peerPubkey);
      }
      return;
    }

    addSegmentPart(peer._dcInbox, frame.segId, frame.idx, frame.payload);
  }

  toggleDeafen() {
    this.deafened = !this.deafened;
    this._applyPlaybackMute();
    this._emit('deafen', { deafened: this.deafened });
  }

  _applyPlaybackMute() {
    for (const [pk, peer] of [...this.peers, ...this.relayed]) if (peer.audioEl) peer.audioEl.muted = this.peerSilenced(pk);
    this._emit('playback', {});
  }

  peerSilenced(pubkey) {
    return this.deafened || this.serverDeafened || !this.livePlaybackOpen || !!(this.serverId && this.bans?.voiceMod?.(this.serverId, pubkey)?.mute) || !this._may(pubkey, 'voice-speak');
  }

  _applyVoiceMod() {
    const mine = this.bans.voiceMod?.(this.serverId, this.auth.pubkey);
    const denied = !this._may(this.auth.pubkey, 'voice-speak');
    const muted = !!mine?.mute || denied, deaf = !!mine?.deaf;
    if (muted !== this.serverMuted || deaf !== this.serverDeafened) {
      if (muted) { this.setMuted(true); this.userMuted = true; this._scheduleMutePresence(); }
      this.serverMuted = muted; this.serverDeafened = deaf;
      this._emit('server-voice', { mute: muted, deaf, permission: denied });
    }
    this._applyPlaybackMute();
    if (mine?.moveTo && mine.moveAt >= this.joinTs && mine.moveAt > this._movedAt && mine.moveTo !== this.channelName) {
      this._movedAt = mine.moveAt;
      this._emit('moved', { channel: mine.moveTo });
    }
  }

  setLivePlayback(open) {
    const next = !!open;
    if (this.livePlaybackOpen === next) return;
    this.livePlaybackOpen = next;
    this._applyPlaybackMute();
    this._emit('live-playback', { open: next });
  }

  audioContext() { return this._ensureAudioCtx(); }

  playClip(buffer, gain) {
    const ready = this.clipReadiness();
    return ready.ok ? playClip(this, buffer, gain) : ready;
  }

  clipReadiness() { return this._may(this.auth.pubkey, 'voice-speak') ? clipReadiness(this) : { ok: false, reason: 'permission' }; }

  clipsPlaying() { return this._clipBus ? this._clipBus.playing : 0; }

  getRemoteStream(peerPubkey) { return this.peers.get(peerPubkey)?.remoteStream || this.relayed.get(peerPubkey)?.remoteStream || null; }

  remoteKeys() { return [...this.peers.keys(), ...this.relayed.keys()]; }

  getParticipants() {
    return Array.from(this.participants, ([key, p]) => {
      const pubkey = p.isLocal ? this.auth.pubkey : this.sfu.pubkeyByShortId.get(key) || null;
      return { ...p, key, pubkey, hasVideo: !!p.hasVideo && (this._may(pubkey, 'voice-video') || this._may(pubkey, 'screen-share')) };
    });
  }

  linkStats() { return readLinkStats(this); }

  async _publishPresence(action) {
    if (!this.auth.isLoggedIn() || !this.roomId) return;
    const address = 'zellous-voice:' + this.roomId;
    // Changes that come faster than one a second are carried by one later event, which says how things stand then.
    clearTimeout(this._leadTimer);
    const lead = replaceableLead(address);
    if (action !== 'join' && action !== 'leave' && lead > PRESENCE_LEAD_S) {
      this._leadTimer = setTimeout(() => { if (this.roomId) this._publishPresence(action).catch(() => {}); }, (lead - PRESENCE_LEAD_S) * 1000);
      return;
    }
    const isHb = action === 'heartbeat';
    const capScores = isHb ? this._capScores() : {};
    const uplinkKbps = this._estimateUplinkKbps();
    const uplinkClass = this._sfuUplinkClass();
    const signed = await this.auth.sign({
      kind: 30078, created_at: replaceableTs(address),
      tags: [['d', address], ['action', action], ['channel', this.channelName], ['server', this.serverId], ['s', this.serverId]],
      content: JSON.stringify({ action, name: this.displayName, channel: this.channelName, muted: !!this.userMuted, ts: Date.now(), since: this._joinTs, ...(this._stay ? { vk: this._stay.vk } : {}), capScores, uplinkKbps, uplinkClass, hub: this._sfuOwnClaim(), ...(this._isHub() ? { hubQuality: this._hubConfig() } : {}), ...(this.stableRelay ? { stableRelay: true } : {}), ...(this.bridge ? { bridge: true } : {}), ...(this.carry?.on ? { carry: true, carryEnd: this.carry.ends } : {}), ...(this._localSpeaking ? { speaking: true } : {}) })
    });
    this.pool.publish(signed);
  }

  _estimateUplinkKbps() {
    let best = 0;
    for (const [, peer] of this.peers) {
      if (!peer.pc || peer.pc.connectionState !== 'connected') continue;
      const v = peer._lastAvailOutKbps || 0;
      if (v > best) best = v;
    }
    return best;
  }

  _capScores() {
    const out = {};
    for (const [pk, peer] of this.peers) {
      if (peer._lastAvailOutKbps != null) out[pk] = peer._lastAvailOutKbps;
    }
    return out;
  }

  _reflexiveAddrs() {
    return this._lastReflexive && !this.forceRelay ? [this._lastReflexive] : [];
  }

  _noteLocalSpeaking() {
    const next = !!this._localVad && !this.muted;
    if (!!this._localSpeaking === next) return;
    this._localSpeaking = next;
    if (!this.roomId) return;
    const wait = Math.max(0, SPEAKING_PRESENCE_MS - (Date.now() - (this._speakingPublishedAt || 0)));
    clearTimeout(this._speakingTimer);
    this._speakingTimer = setTimeout(() => {
      this._speakingTimer = null;
      if (!this.roomId) return;
      this._speakingPublishedAt = Date.now();
      this._publishPresence('heartbeat').catch(() => {});
    }, wait);
  }

  _scheduleMutePresence() {
    if (!this.roomId) return;
    clearTimeout(this._mutePresenceTimer);
    this._mutePresenceTimer = setTimeout(() => { if (this.roomId) this._publishPresence('mute').catch(() => {}); }, 400);
  }

  _startHeartbeat() { this._stopHeartbeat(); this.heartbeat = setInterval(() => { if (this.actor?.getSnapshot().matches('connected')) this._publishPresence('heartbeat'); }, HEARTBEAT); }
  _stopHeartbeat() { if (this.heartbeat) { clearInterval(this.heartbeat); this.heartbeat = null; } }

  _subscribePresence() {
    this.pool.subscribe('voice-presence-' + this.roomId,
      [{ kinds: [30078], '#d': ['zellous-voice:' + this.roomId] }],
      (event) => this._onPresence(event));
  }

  _subscribeBanEnforcement() {
    if (!this.bans || this._banEnforceHandler) return;
    this._banEnforceHandler = () => this._enforceBans();
    this.bans.addEventListener('updated', this._banEnforceHandler);
    this.bans.policy?.addEventListener('updated', this._banEnforceHandler);
  }

  _unsubscribeBanEnforcement() {
    if (this._banEnforceHandler) { this.bans?.removeEventListener('updated', this._banEnforceHandler); this.bans?.policy?.removeEventListener('updated', this._banEnforceHandler); this._banEnforceHandler = null; }
  }

  _enforceBans() {
    if (!this.bans || !this.serverId) return;
    if (!this.roomId) return;
    const me = this.auth.pubkey;
    const reason = this.bans.isBanned(this.serverId, me) ? 'ban' : this.bans.isTimedOut(this.serverId, me) ? 'timeout' : this.bans.isKicked?.(this.serverId, me, this.joinTs) && this.bans.kickedAt(this.serverId, me) > this._kickSeen ? 'kick' : !this._may(me, 'voice-join') ? 'permission' : '';
    if (reason === 'kick') this._kickSeen = this.bans.kickedAt(this.serverId, me);
    if (reason) { this._emit('removed', { reason }); this.disconnect(); return; }
    this._applyVoiceMod();
    if (this.cameraStream && !this._may(me, this.screenSharing ? 'screen-share' : 'voice-video')) {
      this._emit('media-warning', { message: 'your video was stopped: you no longer have permission to share it here' });
      if (this.screenSharing) this.setScreen(false); else this.setCamera(false);
    }
    for (const pk of Array.from(this.peers.keys())) {
      if (this.bans.isBanned(this.serverId, pk) || this.bans.isTimedOut(this.serverId, pk) || this.bans.isKicked?.(this.serverId, pk) || !this._may(pk, 'voice-join')) this._closePeer(pk);
    }
  }

  _onPresence(event) {
    if (event.pubkey === this.auth.pubkey) return;
    let data; try { data = JSON.parse(event.content); } catch { return; }
    if (Date.now() - (data.ts || 0) > PRESENCE_LIVE_MS) return;
    const mark = presenceMark(event, data);
    if (outOfOrder(this._presenceOrder.get(event.pubkey), mark)) return;
    this._presenceOrder.set(event.pubkey, mark);
    const shortId = 'nostr-' + event.pubkey.slice(0, 12);
    const prev = this.sfu.seen.get(event.pubkey);
    if (data.action !== 'leave' && prev && (data.ts || 0) < prev.ts) return;
    // `since` names the sender's session, so a restart is seen even when its join announcement is lost.
    const since = typeof data.since === 'number' ? data.since : 0;
    const reborn = !!prev && data.action !== 'leave' && ((data.action === 'join' && (data.ts || 0) > prev.ts) || (!!since && !!prev.since && since > prev.since));
    if (data.action === 'leave') { this.sfu.seen.delete(event.pubkey); this.sfu.suspect.delete(event.pubkey); }
    else this.sfu.seen.set(event.pubkey, { at: Date.now() - Math.min(Math.max(0, Date.now() - (data.ts || 0)), PRESENCE_LIVE_MS), claim: data.hub || null, cls: typeof data.uplinkClass === 'number' ? data.uplinkClass : 0, stable: data.stableRelay === true, bridge: data.bridge === true, carry: data.carry === true, carryEnd: data.carry === true && data.carryEnd !== false, quality: data.hubQuality && typeof data.hubQuality.bitrateKbps === 'number' ? { bitrateKbps: data.hubQuality.bitrateKbps, stereo: data.hubQuality.stereo !== false, fec: data.hubQuality.fec !== false, source: data.hubQuality.source === 'admin' ? 'admin' : 'hub' } : null, ts: data.ts || 0, since: since || (prev ? prev.since : 0), joinTs: data.action === 'join' ? (data.ts || 0) : reborn ? since : (prev ? prev.joinTs : 0) });
    // The key of this stay, learnt before anything is sent because of this presence.
    if (reborn) this._stay?.forget(event.pubkey);
    if (data.action !== 'leave') this._stay?.learn(event.pubkey, data.vk);
    if (reborn) this._sfuReborn(event.pubkey, since);
    this._noteRoomQuality();
    if (data.capScores || data.uplinkKbps != null) {
      if (!this.sfu.capacityMatrix) this.sfu.capacityMatrix = new Map();
      this.sfu.capacityMatrix.set(event.pubkey, { ...(data.capScores || {}), _self: data.uplinkKbps || 0 });
    }
    if (data.reflexive && Array.isArray(data.reflexive) && data.reflexive.length) {
      if (!this.sfu.reflexiveByPeer) this.sfu.reflexiveByPeer = new Map();
      this.sfu.reflexiveByPeer.set(event.pubkey, data.reflexive);
    }
    if (data.action === 'leave') {
      this.participants.delete(shortId);
      this.sfu.pubkeyByShortId.delete(shortId);
      this._closePeer(event.pubkey);
      this.carry?.left(event.pubkey);
      this._dropRelayed(event.pubkey);
      this._stay?.forget(event.pubkey);
      this._early.forget(event.pubkey); this._orphans.forget(event.pubkey); this._offers.forget(event.pubkey);
      this._sfuMaybeElect();
    }
    else if (!this.participants.has(shortId)) {
      this.participants.set(shortId, { identity: data.name || event.pubkey.slice(0, 8), isSpeaking: false, isMuted: false, isLocal: false, hasVideo: false, connectionQuality: 'connecting' });
      this.sfu.pubkeyByShortId.set(shortId, event.pubkey);
      if (data.stableRelay === true) this._sfuElect(); else this._sfuMaybeElect();
      this._maybeConnect(event.pubkey);
    } else {
      if (!this.sfu.pubkeyByShortId.has(shortId)) this.sfu.pubkeyByShortId.set(shortId, event.pubkey);
      this._sfuMaybeElect();
      if (this._sfuShouldHaveConnectionTo(event.pubkey) && !this.peers.has(event.pubkey)) this._maybeConnect(event.pubkey);
    }
    const remote = this.participants.get(shortId);
    if (remote && typeof data.muted === 'boolean' && data.action !== 'leave') remote.isMuted = data.muted;
    this._emit('participants', { list: this.getParticipants() });
    if (data.action !== 'leave') {
      for (const h of this._stay?.take(event.pubkey) || []) this._handleSignal(h.event, h.at);
      for (const held of this._orphans.take(event.pubkey)) this._handleSignal(held);
    }
  }

  _sfuShouldHaveConnectionTo(peerPubkey) {
    if (this.carry?.keeps(peerPubkey)) return true;
    if (!this.sfu.hub) return false;
    if (this.sfu.hub === this.auth.pubkey) return true;
    return peerPubkey === this.sfu.hub;
  }

  _subscribeSignals() {
    this.pool.subscribe('voice-signals-' + this.roomId,
      [{ kinds: [30078], '#p': [this.auth.pubkey], '#r': [this.roomId] }],
      (event) => this._handleSignal(event));
  }

  _maybeConnect(peerPubkey, force = false) {
    if (!peerPubkey || peerPubkey === this.auth.pubkey || this.peers.has(peerPubkey)) return;
    if (this.bans && this.serverId && (this.bans.isBanned?.(this.serverId, peerPubkey) || this.bans.isTimedOut?.(this.serverId, peerPubkey) || this.bans.isKicked?.(this.serverId, peerPubkey))) return;
    if (!this._may(peerPubkey, 'voice-join')) return;
    if (this.forceRelay && !relayServers().length) return;

    if (!force && !this._sfuShouldHaveConnectionTo(peerPubkey)) return;
    this._cancelReconnect(peerPubkey);
    this.carry?.trying(peerPubkey);
    const fsmActor = this.xstate.createActor(this.fsm.peerMachine);
    fsmActor.subscribe((snap) => { const p = this.peers.get(peerPubkey); if (p) p.state = snap.value; });
    fsmActor.start();
    const peer = { pc: null, audioEl: null, pendingCandidates: [], bufferedCandidates: [], iceTimer: null, disconnectTimer: null, connectTimer: null, failCount: 0, state: 'new', fsm: fsmActor, _stallInterval: null, remoteDescSet: false, trackEndedRestart: false };
    this.peers.set(peerPubkey, peer);
    this._dbg('connect', { peer: peerPubkey.slice(0, 6), force, offerer: this.auth.pubkey > peerPubkey, hub: this.sfu.hub && this.sfu.hub.slice(0, 6) });

    peer.relayOnly = this.forceRelay;
    const pc =this.createPeerConnection({ iceServers: peer.relayOnly ? relayServers() : ICE_SERVERS, bundlePolicy: 'max-bundle', iceCandidatePoolSize: 4, iceTransportPolicy: peer.relayOnly ? 'relay' : 'all' });
    peer.pc = pc;
    if (!peer.relayOnly) predictPorts(pc, (n) => this._dbg('predict', { peer: peerPubkey.slice(0, 6), n }));
    peer.tally = this.outcomes.attempt(peerPubkey, pc);

    this._armConnectTimer(peer, peerPubkey, fsmActor, this.auth.pubkey > peerPubkey ? CONNECT_TIMEOUT : ANSWER_TIMEOUT);
    const isOfferer = this.auth.pubkey > peerPubkey;
    if (isOfferer) {
      const out = outStream(this);
      if (out) out.getTracks().forEach(t => pc.addTransceiver(t, { direction: 'sendrecv', streams: [out] }));
      else pc.addTransceiver('audio', { direction: 'recvonly' });
      if (this.cameraStream) pc.addTransceiver(this.cameraStream.getVideoTracks()[0], { direction: 'sendrecv', streams: [this.cameraStream] });
    }
    this._wirePeer(peer, peerPubkey, fsmActor, isOfferer);

    peer.bufferedCandidates.push(...reflexCandidates(this.sfu.reflexiveByPeer?.get(peerPubkey)));
  }

  _wirePeer(peer, peerPubkey, fsmActor, isOfferer) {
    const pc = peer.pc;
    pc.oniceconnectionstatechange = () => this._dbg('ice', { peer: peerPubkey.slice(0, 6), state: pc.iceConnectionState });
    pc.onsignalingstatechange = () => { if (pc.signalingState !== 'stable') return; applyPeerVideo(this, peer); if (peer._renegotiate) { peer._renegotiate = false; this._renegotiate(peerPubkey, peer); } };
    pc.ontrack = (ev) => {
      const stream = ev.streams[0] || new MediaStream([ev.track]);
      this._dbg('track', { peer: peerPubkey.slice(0, 6), kind: ev.track.kind, stream: stream.id.slice(0, 6), direct: !(ev.track.kind === 'audio' && peer.remoteStream && stream.id !== peer.remoteStream.id), mapped: peer.relayMap?.has(stream.id) || false });
      if (ev.track.kind === 'audio' && peer.remoteStream && stream.id !== peer.remoteStream.id) {
        const source = peer.relayMap?.get(stream.id);
        if (source) this._attachRelayed(peerPubkey, source, ev, stream);
        else (peer.pendingRelay ||= new Map()).set(stream.id, { ev, stream });
        return;
      }
      if (ev.track.kind === 'video') {
        const attachVideo = (source) => {
          ev.track.onunmute = () => this._setRemoteVideo(source, true);
          ev.track.onmute = () => this._setRemoteVideo(source, false);
          ev.track.onended = () => this._setRemoteVideo(source, false);
          this.onVideoTrack?.({ peerPubkey: source, track: ev.track, stream });
        };
        if (!peer.relayTxs?.has(ev.transceiver)) { peer.remoteVideoTrack = ev.track; this._sfuRelayAll(); }
        const via = peer.relayMap?.get(stream.id);
        if (via) attachVideo(via);
        else if (this.sfu.hub && this.sfu.hub !== this.auth.pubkey && this.sfu.hub === peerPubkey) {
          (peer.pendingRelay ||= new Map()).set(stream.id, { ev, stream, attachVideo });
          setTimeout(() => { const pending = peer.pendingRelay?.get(stream.id); if (pending) { peer.pendingRelay.delete(stream.id); attachVideo(peerPubkey); } }, 1500);
        } else attachVideo(peerPubkey);
        return;
      }
      peer.arrived = { ev, stream };
      // A retry toward someone who is being carried brings a track with nothing on it: it waits for the connection.
      if (this.carry?.carried(peerPubkey) && pc.connectionState !== 'connected') return;
      this._directAudio(peer, peerPubkey, fsmActor);
    };
    pc.onicecandidate = (ev) => {
      if (!ev.candidate) return;
      peer.candidatesOut = (peer.candidatesOut || 0) + 1;
      const cand = ev.candidate.toJSON();

      const cstr = cand.candidate || '';
      peer.tally?.local(cstr);
      if (peer.relayOnly && !cstr.includes(' typ relay')) return;
      // One signal for what is gathered together: relays count events per key, and a candidate each runs into the limit.
      peer.pendingCandidates.push(cand);
      if (!peer.iceTimer) peer.iceTimer = setTimeout(() => { peer.iceTimer = null; if (peer.pendingCandidates.length) this._publishSignal(peerPubkey, 'ice', peer.pendingCandidates.splice(0)); }, CANDIDATE_BATCH_MS);
    };
    pc.onicegatheringstatechange = () => { this._dbg('gather', { peer: peerPubkey.slice(0, 6), state: pc.iceGatheringState }); if (pc.iceGatheringState === 'complete') { if (peer.iceTimer) { clearTimeout(peer.iceTimer); peer.iceTimer = null; } if (peer.pendingCandidates.length) this._publishSignal(peerPubkey, 'ice', peer.pendingCandidates.splice(0)); } };
    pc.onconnectionstatechange = () => {
      peer.tally?.state();
      this._dbg('conn', { peer: peerPubkey.slice(0, 6), state: pc.connectionState });
      // A connection that was replaced still reports its own end (outside browsers, after close()); the new one is not its to close.
      if (this.peers.get(peerPubkey) !== peer) return;
      if (pc.connectionState === 'connected') {
        this.carry?.reached(peerPubkey);
        if (this.carry?.carried(peerPubkey)) this.carry.sync();
        if (!peer.remoteStream && peer.arrived) this._directAudio(peer, peerPubkey, fsmActor);
        peer.failCount = 0; this._cancelReconnect(peerPubkey);
        if (peer.hubTimer) { clearTimeout(peer.hubTimer); peer.hubTimer = null; }
        if (this.sfu.hub === peerPubkey && this.sfu.hub !== this.auth.pubkey) { this._publishPresence('hub').catch(() => {}); this._sfuApplyTopology(peerPubkey); }
        if (fsmActor.getSnapshot().can({ type: 'recv_answer' })) fsmActor.send({ type: 'recv_answer' });
        if (peer.disconnectTimer) { clearTimeout(peer.disconnectTimer); peer.disconnectTimer = null; }
        if (peer.connectTimer) { clearTimeout(peer.connectTimer); peer.connectTimer = null; }
        this._applyAudioHints(pc);
        this._setConnectionQuality(peerPubkey, 'good');
        this._sfuRelayAll();
      }

      if (pc.connectionState === 'disconnected' && this.sfu.hub === peerPubkey && !peer.hubTimer) peer.hubTimer = setTimeout(() => { peer.hubTimer = null; this._sfuHubDisconnectGrace(peerPubkey); }, HUB_DISCONNECT_MS);
      if (pc.connectionState === 'disconnected') { if (peer.connectTimer) { clearTimeout(peer.connectTimer); peer.connectTimer = null; } fsmActor.send({ type: 'disconnect' }); peer.disconnectTimer = setTimeout(() => this._doIceRestart(peer, peerPubkey, fsmActor), DISCONNECT_GRACE); this._setConnectionQuality(peerPubkey, 'poor'); }
      if (pc.connectionState === 'failed') this._doIceRestart(peer, peerPubkey, fsmActor);
      if (pc.connectionState === 'closed') { this._closePeer(peerPubkey); if (this.sfu.hub === peerPubkey) this._sfuOnHubLost(); }
      if (pc.connectionState === 'failed' && this.sfu.hub === peerPubkey) this._sfuOnHubLost();
    };
    this._ensureDataChannel(peer, peerPubkey, isOfferer);
    if (this.carry?.on) { try { this.carry.channel(peer, peerPubkey, pc.createDataChannel(CARRY_CHANNEL, CARRY_CHANNEL_OPTIONS)); } catch (e) { this._dbg('carry-fail', { err: String(e?.message).slice(0, 80) }); } }
    if (isOfferer) {
      fsmActor.send({ type: 'offer' });
      pc.createOffer().then(o => { o.sdp = this._mungeDtx(o.sdp); return pc.setLocalDescription(o).then(() => { this._dbg('offer', { peer: peerPubkey.slice(0, 6), n: 0 }); this._publishSignal(peerPubkey, 'offer', o); this._armOfferRetry(peer, peerPubkey, o, 1); this._armGatherWatch(peer, peerPubkey); }); }).catch((e) => this._dbg('offer-fail', { peer: peerPubkey.slice(0, 6), err: String(e && e.message).slice(0, 80) }));
    }
  }

  _directAudio(peer, peerPubkey, fsmActor) {
    const { ev, stream } = peer.arrived;
    this.onAudioTrack?.({ peerPubkey, track: ev.track, stream, peer });
    this._applyPlaybackMute();
    peer.remoteStream = stream;
    peer.remoteTrack = ev.track;
    this._attachAnalyzer(peerPubkey, stream);
    this._sfuRelayAll();
    this._emit('remote-stream', { peerPubkey, stream });
    this._applyPlayoutHints(ev.receiver);
    ev.track.onended = () => { if (peer.fsm.getSnapshot().matches('connected')) this._doIceRestart(peer, peerPubkey, fsmActor); };
    if (!peer._stallInterval) peer._stallInterval = setInterval(() => this._checkStall(peer, peerPubkey, fsmActor), STALL_CHECK);
  }

  // An offer nobody has answered yet is slow signalling, not a failed route: restarting would void the answer in flight.
  _armConnectTimer(peer, peerPubkey, fsmActor, wait, waited = wait) {
    peer.connectTimer = setTimeout(() => {
      peer.connectTimer = null;
      if (peer.pc.connectionState === 'connected') return;
      if (peer.pc.signalingState === 'have-local-offer' && !peer.remoteDescSet && waited < ANSWER_TIMEOUT) { this._armConnectTimer(peer, peerPubkey, fsmActor, ANSWER_TIMEOUT - waited, ANSWER_TIMEOUT); return; }
      this._doIceRestart(peer, peerPubkey, fsmActor);
    }, wait);
  }

  _armGatherWatch(peer, peerPubkey) {
    if (peer.relayOnly) return;
    if (peer.gatherTimer) clearTimeout(peer.gatherTimer);
    peer.gatherTimer = setTimeout(() => {
      peer.gatherTimer = null;
      if (this.peers.get(peerPubkey) !== peer || peer.candidatesOut || peer.pc.connectionState === 'connected') return;
      const now = Date.now();
      this._gatherRestartAt ||= new Map();
      if (now - (this._gatherRestartAt.get(peerPubkey) || 0) < GATHER_RESTART_GAP_MS) return;
      this._gatherRestartAt.set(peerPubkey, now);
      this._dbg('gather-stall', { peer: peerPubkey.slice(0, 6), gather: peer.pc.iceGatheringState });
      this._closePeer(peerPubkey, { replacing: true });
      if (this.sfu.hub) this._sfuApplyTopology(this.sfu.hub);
    }, GATHER_STALL_MS);
  }

  _armOfferRetry(peer, peerPubkey, offer, attempt) {
    if (peer.offerTimer) clearTimeout(peer.offerTimer);
    peer.offerTimer = setTimeout(() => {
      peer.offerTimer = null;
      if (this.peers.get(peerPubkey) !== peer || peer.pc.signalingState !== 'have-local-offer' || attempt > OFFER_RETRIES) return;
      this._dbg('offer', { peer: peerPubkey.slice(0, 6), n: attempt });
      this._publishSignal(peerPubkey, 'offer', offer);
      this._armOfferRetry(peer, peerPubkey, offer, attempt + 1);
    }, OFFER_RETRY_MS);
  }

  _mungeDtx(sdp) {
    if (!sdp) return sdp;
    const lines = sdp.split('\r\n').filter((line) => !/^a=ptime:/.test(line));
    const opusPts = new Set();
    for (const line of lines) {
      const m = /^a=rtpmap:(\d+)\s+opus\//i.exec(line);
      if (m) opusPts.add(m[1]);
    }
    if (!opusPts.size) return sdp;
    const want = opusFmtp(this.audioSettings);
    const out = [];
    for (const line of lines) {
      const m = /^a=fmtp:(\d+)\s+(.*)$/.exec(line);
      if (!m || !opusPts.has(m[1])) { out.push(line); continue; }
      const params = m[2].split(';').map(p => p.trim()).filter(p => p && !Object.keys(want).some((k) => p.toLowerCase().startsWith(k + '=')));
      for (const [k, v] of Object.entries(want)) params.push(k + '=' + v);
      out.push('a=fmtp:' + m[1] + ' ' + params.join(';'), 'a=ptime:' + this.audioSettings.frameMs);
    }
    return out.join('\r\n');
  }

  _applyAudioHints(pc) {
    try {
      pc.getSenders().forEach(s => {
        if (!s.track || s.track.kind !== 'audio') return;
        const p = s.getParameters(); if (!p.encodings?.length) return;
        p.encodings[0].networkPriority = 'high';

        p.encodings[0].maxBitrate = (this._isHub() && !this._isOwnSenderTrack(s.track)) ? this._hubConfig().bitrateKbps * 1000 : (this._targetBitrate || OPUS_BITRATE_LADDER[DEFAULT_AUDIO_QUALITY]);
        p.encodings[0].priority = 'high';
        s.setParameters(p).catch(() => {});
      });
      pc.getReceivers().forEach(r => { if (r.track?.kind !== 'audio') return; this._applyPlayoutHints(r); });

      pc.getTransceivers().forEach(t => {
        if (t.receiver?.track?.kind !== 'audio' && t.sender?.track?.kind !== 'audio') return;
        if (typeof RTCRtpSender === 'undefined' || !RTCRtpSender.getCapabilities) return;
        const caps = RTCRtpSender.getCapabilities('audio'); if (!caps?.codecs) return;
        const opus = caps.codecs.filter(c => /opus/i.test(c.mimeType));
        const others = caps.codecs.filter(c => !/opus/i.test(c.mimeType));
        try { t.setCodecPreferences([...opus, ...others]); } catch {}
      });
    } catch {}
  }

  _checkStall(peer, peerPubkey, fsmActor) {
    if (!peer.audioEl?.srcObject || !peer.fsm.getSnapshot().matches('connected') || peer.trackEndedRestart) return;
    const allEnded = peer.audioEl.srcObject.getTracks().every(t => t.readyState === 'ended');
    if (!allEnded) return;
    peer.trackEndedRestart = true;
    this._doIceRestart(peer, peerPubkey, fsmActor);
  }

  _doIceRestart(peer, peerPubkey, fsmActor) {
    if (this.peers.get(peerPubkey) !== peer) { this._dbg('stale-restart', { peer: peerPubkey.slice(0, 6), by: this._callers() }); return; }
    const pc = peer.pc;
    this._dbg('ice-restart', { peer: peerPubkey.slice(0, 6), conn: pc.connectionState, n: peer.failCount + 1, by: this._callers() });
    if (peer.disconnectTimer) { clearTimeout(peer.disconnectTimer); peer.disconnectTimer = null; }
    if (peer.connectTimer) { clearTimeout(peer.connectTimer); peer.connectTimer = null; }
    peer.failCount++;
    this._setConnectionQuality(peerPubkey, 'poor');
    if (peer.failCount <= 1 && this.auth.pubkey > peerPubkey && restartsIce(pc)) {
      fsmActor.send({ type: 'restart' });

      peer.connectTimer = setTimeout(() => {
        peer.connectTimer = null;
        if (pc.connectionState === 'connected') return;
        this._doIceRestart(peer, peerPubkey, fsmActor);
      }, CONNECT_TIMEOUT);
      pc.createOffer({ iceRestart: true }).then(o => { o.sdp = this._mungeDtx(o.sdp); return pc.setLocalDescription(o).then(() => this._publishSignal(peerPubkey, 'offer', o)); }).catch(() => this._closePeer(peerPubkey));
    } else { this._closePeer(peerPubkey); this._scheduleReconnect(peerPubkey, peer.failCount); }
  }

  _noteReflexive(pk, list) {
    const map = (this.sfu.reflexiveByPeer ||= new Map());
    if (JSON.stringify(map.get(pk)) === JSON.stringify(list)) return;
    map.set(pk, list);
    const peer = this.peers.get(pk); if (!peer) return;
    const found = reflexCandidates(list);
    if (peer.remoteDescSet) for (const c of found) peer.pc.addIceCandidate(new RTCIceCandidate(c)).catch((e) => this._dbg('ice-add-fail', { peer: pk.slice(0, 6), err: String(e && e.message).slice(0, 80) }));
    else peer.bufferedCandidates.push(...found);
  }

  _handleSignal(event, heldAt) {
    const from = event.pubkey; if (from === this.auth.pubkey) return;
    let data; try { data = JSON.parse(event.content); } catch { return; }
    if (data?.enc === SEALED_VOICE) {
      if (!this._stay) return;
      const opened = this._stay.open(from, data);
      if (!opened) { this._dbg('signal-held', { peer: from.slice(0, 6) }); this._stay.hold(from, event, heldAt); return; }
      data = opened;
      if (Array.isArray(data.reflexive)) this._noteReflexive(from, data.reflexive.slice(0, 4));
    } else if (this._stay?.seals(from)) { this._dbg('signal-drop', { peer: from.slice(0, 6), type: data?.type, why: 'plain-after-sealed' }); return; }
    if (!data?.type) return;
    const since = typeof data.since === 'number' ? data.since : 0;
    // Taken only from a box: a carry is between keys of this stay.
    if (data.type.startsWith('carry-')) { if (this._stay?.seals(from)) this.carry?.signal(from, data.type, data.data); return; }
    if (data.type === 'offer' && this._offers.stale(from, since, data.n)) { this._dbg('signal-drop', { peer: from.slice(0, 6), type: 'offer', why: 'stale-offer' }); return; }
    this._dbg('signal', { peer: from.slice(0, 6), type: data.type, known: this.peers.has(from), ageMs: Date.now() - event.created_at * 1000 });
    if (data.type === 'bye') {
      const held = this.peers.get(from);
      if (held && data.data?.fp && fingerprintOf(held.pc?.remoteDescription?.sdp) === data.data.fp) this._onPeerBye(from, held);
      return;
    }
    if (data.type === 'offer' && this.peers.has(from)) {
      const held = this.peers.get(from);
      const was = fingerprintOf(held.pc?.remoteDescription?.sdp);
      const now = fingerprintOf(data.data?.sdp);
      if (was && now && was !== now) {
        this._dbg('peer-replaced', { peer: from.slice(0, 6), hub: this.sfu.hub === from });
        this._closePeer(from, { quiet: true, replacing: true });
      }
    }
    if (!this.peers.has(from)) {
      if (!this.participants.has('nostr-' + from.slice(0, 12))) { this._dbg('signal-held', { peer: from.slice(0, 6), type: data.type, why: 'unknown-participant' }); this._orphans.add(from, event); return; }
      this._maybeConnect(from, data.type === 'offer');
    }
    const peer = this.peers.get(from); if (!peer) return;
    if (typeof data.since === 'number') peer.since = Math.max(peer.since || 0, data.since);
    const pc = peer.pc; const fsmActor = peer.fsm;
    const addCands = (cands) => cands.forEach(c => pc.addIceCandidate(new RTCIceCandidate(c)).catch((e) => this._dbg('ice-add-fail', { peer: from.slice(0, 6), err: String(e && e.message).slice(0, 80) })));
    const fits = (c) => candidateFits(c, pc.remoteDescription?.sdp);
    const drainBuf = () => { addCands(peer.bufferedCandidates.splice(0)); addCands(this._early.take(from, fits)); };
    const doAnswer = async () => {
      if (fsmActor.getSnapshot().can({ type: 'recv_offer' })) fsmActor.send({ type: 'recv_offer' });
      await pc.setRemoteDescription(new RTCSessionDescription(this._mungeRemote(data.data)));
      peer.remoteDescSet = true; drainBuf();
      const hasAudioTx = pc.getTransceivers().some(t => t.receiver.track?.kind === 'audio' && !peer.relayTxs?.has(t));
      if (!hasAudioTx) pc.addTransceiver('audio', { direction: outStream(this) ? 'sendrecv' : 'recvonly' });
      const outS = outStream(this);
      if (outS) { const hasSender = pc.getSenders().some(s => s.track?.kind === 'audio'); if (!hasSender) outS.getTracks().forEach(t => pc.addTrack(t, outS)); }
      if (this.cameraStream) { const vt = pc.getTransceivers().find(t => t.receiver.track.kind === 'video' && !t.stopped && !t.sender.track && !peer.relayTxs?.has(t)); if (vt) { vt.direction = 'sendrecv'; vt.sender.replaceTrack(this.cameraStream.getVideoTracks()[0]).catch(() => {}); } }
      const a = await pc.createAnswer(); a.sdp = this._mungeDtx(a.sdp); await pc.setLocalDescription(a); fsmActor.send({ type: 'sent_answer' }); this._publishSignal(from, 'answer', a, { re: ufragOf(data.data?.sdp) }); this._armGatherWatch(peer, from);
    };
    if (data.type === 'offer') {
      const polite = this.auth.pubkey < from; const collision = pc.signalingState !== 'stable';
      if (collision && !polite) { this._dbg('signal-drop', { peer: from.slice(0, 6), type: 'offer', why: 'collision-impolite' }); return; }
      if (collision && polite) { pc.setLocalDescription({ type: 'rollback' }).then(doAnswer).catch((e) => this._dbg('rollback-fail', { peer: from.slice(0, 6), err: String(e && e.message).slice(0, 80) })); return; }
      doAnswer().catch((e) => this._dbg('answer-fail', { peer: from.slice(0, 6), err: String(e && e.message).slice(0, 80) }));
    } else if (data.type === 'answer' && pc.signalingState === 'have-local-offer') {
      if (data.re && data.re !== ufragOf(pc.localDescription?.sdp)) { this._dbg('signal-drop', { peer: from.slice(0, 6), type: 'answer', why: 'stale-answer' }); return; }
      pc.setRemoteDescription(new RTCSessionDescription(this._mungeRemote(data.data))).then(() => { peer.remoteDescSet = true; drainBuf(); }).catch((e) => this._dbg('answer-apply-fail', { peer: from.slice(0, 6), err: String(e && e.message).slice(0, 80) }));
    } else if (data.type === 'relay') {
      this._noteRelay(peer, from, data.data.streamId, data.data.src);
    } else if (data.type === 'ice') {
      const cands = Array.isArray(data.data) ? data.data : [data.data];
      for (const c of cands) { if (peer.remoteDescSet && fits(c)) addCands([c]); else this._early.add(from, c); }
    }
  }

  _noteRelay(peer, from, streamId, src) {
    (peer.relayMap ||= new Map()).set(streamId, src);
    const pending = peer.pendingRelay?.get(streamId);
    if (!pending) return;
    peer.pendingRelay.delete(streamId);
    if (pending.attachVideo) pending.attachVideo(src); else this._attachRelayed(from, src, pending.ev, pending.stream);
  }

  _setConnectionQuality(peerPubkey, quality) {
    const shortId = 'nostr-' + peerPubkey.slice(0, 12);
    const p = this.participants.get(shortId);
    if (!p || p.connectionQuality === quality) return;
    p.connectionQuality = quality;
    this._emit('participants', { list: this.getParticipants() });
  }

  async _publishSignal(toPubkey, type, data, extra = type === 'offer' ? { n: Date.now() } : {}) {
    if (!this.auth.pubkey || !this.roomId) return;
    this._dbg('pub', { peer: toPubkey.slice(0, 6), type, n: Array.isArray(data) ? data.length : 1 });
    const room = this.roomId;
    const since = this._joinTs;
    const tail = type + ':' + (type === 'ice' ? Date.now() : type === 'relay' ? data.streamId : 'sdp');
    const reflexive = type === 'offer' || type === 'answer' ? this._reflexiveAddrs() : [];
    const sealed = this._stay?.seal(toPubkey, { type, data, since, ...extra, ...(reflexive.length ? { reflexive } : {}) }, tail);
    if (!sealed && this._stay?.seals(toPubkey)) return;
    const content = JSON.stringify(sealed ? sealed.content : { type, data, since, ...extra });
    const d = 'zellous-rtc:' + room + ':' + this.auth.pubkey + ':' + toPubkey + ':' + (sealed ? await sealed.slot : tail);
    const expiration = String(Math.floor(Date.now() / 1000) + VOICE_SIGNAL_TTL_S);
    const signed = await this.auth.sign({ kind: 30078, created_at: replaceableTs(d), tags: [['d', d], ['p', toPubkey], ['r', room], ['expiration', expiration]], content });
    this.pool.publish(signed);
  }

  _closePeer(peerPubkey, { quiet = false, replacing = false } = {}) {
    const peer = this.peers.get(peerPubkey); if (!peer) return;
    this._dbg('close-peer', { peer: peerPubkey.slice(0, 6), conn: peer.pc && peer.pc.connectionState, by: this._callers() });
    if (!quiet) { const fp = fingerprintOf(peer.pc?.localDescription?.sdp); if (fp) this._publishSignal(peerPubkey, 'bye', { fp }); }
    if (peer.iceTimer) clearTimeout(peer.iceTimer);
    if (peer.disconnectTimer) clearTimeout(peer.disconnectTimer);
    if (peer.connectTimer) clearTimeout(peer.connectTimer);
    if (peer._stallInterval) clearInterval(peer._stallInterval);
    try { peer.dc?.close(); } catch {}
    peer.tally?.closing();
    try { peer.pc?.close(); } catch {}
    this._releaseAudio(peerPubkey, peer, this.relayed.get(peerPubkey));
    try { peer.fsm?.stop?.(); } catch {}
    for (const [src, entry] of Array.from(this.relayed)) if (entry.via === peerPubkey) this._dropRelayed(src);
    if (peer.hubTimer) clearTimeout(peer.hubTimer);
    if (peer.offerTimer) clearTimeout(peer.offerTimer);
    if (peer.gatherTimer) clearTimeout(peer.gatherTimer);
    if (this.sfu.hub === this.auth.pubkey && !this.carry?.carried(peerPubkey)) {
      for (const [targetPk, target] of this.peers) {
        if (targetPk === peerPubkey || !target.relays) continue;
        let dropped = false;
        for (const key of [peerPubkey, peerPubkey + '#v']) {
          const relayed = target.relays.get(key);
          if (!relayed) continue;
          try { relayed.tx.direction = 'inactive'; } catch {}
          target.relayTxs?.delete(relayed.tx);
          target.relays.delete(key);
          dropped = true;
        }
        if (dropped) this._renegotiate(targetPk, target);
      }
    }
    this.peers.delete(peerPubkey);
    this._emit('peer-closed', { peerPubkey });
    if (!replacing && this.sfu.hub && this.sfu.hub !== this.auth.pubkey && this.sfu.hub === peerPubkey) this._sfuOnHubLost();
  }

  _onPeerBye(from, held) {
    this._dbg('bye', { peer: from.slice(0, 6), hub: this.sfu.hub === from });
    this._closePeer(from, { quiet: true, replacing: true });
    if (this.sfu.hub) this._sfuApplyTopology(this.sfu.hub);
  }

  _attachRelayed(hubPubkey, source, ev, stream) {
    this._dbg('relay-attach', { via: hubPubkey.slice(0, 6), src: source.slice(0, 6), stream: stream.id.slice(0, 6) });
    let entry = this.relayed.get(source);
    if (!entry) { entry = { audioEl: null, via: hubPubkey }; this.relayed.set(source, entry); }
    entry.via = hubPubkey;
    entry.remoteStream = stream;
    this.onAudioTrack?.({ peerPubkey: source, track: ev.track, stream, peer: entry });
    this._applyPlaybackMute();
    this._attachAnalyzer(source, stream);
    this._emit('remote-stream', { peerPubkey: source, stream });
  }

  _dropRelayed(source) {
    const entry = this.relayed.get(source); if (!entry) return;
    this.relayed.delete(source);
    this._releaseAudio(source, entry, this.peers.get(source));
  }

  _releaseAudio(pubkey, leaving, staying) {
    const el = leaving.audioEl;
    const shared = !!el && staying?.audioEl === el;
    if (el && !shared) { el.srcObject = null; el.remove(); }
    this._detachAnalyzer(pubkey);
    if (!staying?.remoteStream) return;
    if (shared && el.srcObject !== staying.remoteStream) el.srcObject = staying.remoteStream;
    this._attachAnalyzer(pubkey, staying.remoteStream);
  }

  _renegotiate(peerPubkey, peer) {
    const pc = peer.pc; if (!pc) return;
    if (pc.signalingState !== 'stable') { peer._renegotiate = true; return; }
    pc.createOffer().then((o) => { o.sdp = this._mungeDtx(o.sdp); return pc.setLocalDescription(o).then(() => { this._applyAudioHints(pc); this._publishSignal(peerPubkey, 'offer', o); }); }).catch((e) => this._dbg('renegotiate-fail', { peer: peerPubkey.slice(0, 6), err: String(e && e.message).slice(0, 80) }));
  }

  _sfuRelayAll() {
    if (this.sfu.hub !== this.auth.pubkey) return;
    for (const [sourcePk, source] of [...this.peers, ...(this.carry?.sources() || [])]) {
      const feeds = [[sourcePk, source.remoteTrack, true], [sourcePk + '#v', source.remoteVideoTrack, source.videoOn]];
      for (const [feedKey, track, wanted] of feeds) {
        if (!track || !wanted || track.readyState !== 'live') { if (feedKey.length <= 64) this._dbgOnce('relay-skip:' + sourcePk, { src: sourcePk.slice(0, 6), track: track ? track.readyState : 'none', conn: source.pc?.connectionState }); continue; }
        for (const [targetPk, target] of this.peers) {
          if (targetPk === sourcePk || targetPk === source.carrier || target.pc?.connectionState !== 'connected') continue;
          target.relays ||= new Map();
          target.relayTxs ||= new Set();
          const existing = target.relays.get(feedKey);
          if (existing) { if (existing.track !== track) { existing.tx.sender.replaceTrack(track).catch(() => {}); existing.track = track; } continue; }
          const stream = new MediaStream();
          const tx = target.pc.addTransceiver(track, { direction: 'sendonly', streams: [stream] });
          this._dbg('relay-add', { src: sourcePk.slice(0, 6), dst: targetPk.slice(0, 6), stream: stream.id.slice(0, 6), feed: feedKey.length > 64 ? 'v' : 'a' });
          target.relays.set(feedKey, { tx, track, streamId: stream.id, src: sourcePk });
          target.relayTxs.add(tx);
          this._publishSignal(targetPk, 'relay', { streamId: stream.id, src: sourcePk });
          this._renegotiate(targetPk, target);
        }
      }
    }
  }

  _cancelReconnect(pk) { const e = this.retrySchedule[pk]; if (e) { clearTimeout(e.timer); delete this.retrySchedule[pk]; } }
  _scheduleReconnect(pk, attempt) {
    const a = attempt || 0;
    if (a >= 6) {

      this._setConnectionQuality(pk, 'failed');
      this._emit('peer-connect-failed', { peerPubkey: pk, attempts: a });
      return;
    }
    this._cancelReconnect(pk);
    const timer = setTimeout(() => { delete this.retrySchedule[pk]; if (!this.peers.has(pk) && this.roomId) this._maybeConnect(pk); }, Math.min(2 ** a * 2000, 30000));
    this.retrySchedule[pk] = { attempt: a, timer };
  }

  _sfuStart() {
    this.sfu.actor = this.xstate.createActor(this.fsm.sfuMachine);
    this.sfu.actor.start();
    this.sfu.hub = null;
    this.sfu.myClass = undefined;
    this.sfu.capacityMatrix = new Map();
    this.sfu.reflexiveByPeer = new Map();
    this._sfuStopStats();
    this.sfu.statsInterval = setInterval(() => this._sfuPoll(), 2500);
    this.sfu.watchdog = setInterval(() => this._sfuWatchdog(), HUB_WATCH_MS);
    this._sfuMaybeElect();
  }

  _sfuWatchdog() {
    const now = Date.now();
    const gap = this.sfu.lastTick ? now - this.sfu.lastTick : 0;
    this.sfu.lastTick = now;
    if (gap > STALL_GAP_MS) this.sfu.calmAt = now + STALL_GRACE_MS;
    if (!this.sfu.hub) return;
    if (this.sfu.hub === this.auth.pubkey) {
      if (now - (this.sfu.pingedAt || 0) >= HUB_PING_MS - HUB_WATCH_MS / 2) {
        this.sfu.pingedAt = now;
        for (const [, peer] of this.peers) this._dcSendJSON(peer, { type: 'hb', relays: this._relayMapFor(peer) });
      }
      return;
    }
    const hubPeer = this.peers.get(this.sfu.hub);
    if (!hubPeer) return;
    this._sfuSampleLink(hubPeer);
    if (now < (this.sfu.calmAt || 0)) return;
    const link = linkOf(hubPeer);
    if (silenceMs(link, now) > thresholdMs(link, !!this.sfu.seen.get(this.sfu.hub)?.stable)) this._sfuOnHubLost(true);
  }
  _relayMapFor(peer) {
    const out = {};
    if (peer.relays) for (const [, r] of peer.relays) out[r.streamId] = r.src;
    return out;
  }
  async _sfuSampleLink(peer) {
    const link = linkOf(peer);
    if (link.sampling || peer.pc?.connectionState !== 'connected') return;
    link.sampling = true;
    try {
      const count = await transportBytes(peer.pc);
      const now = Date.now();
      noteTransport(link, count, now, now >= (this.sfu.calmAt || 0));
    } catch {} finally { link.sampling = false; }
  }
  _sfuStop() {
    this.carry?.stop();
    this.paths?.stop();
    this._sfuStopStats();
    if (this.sfu.routeTimer) { clearTimeout(this.sfu.routeTimer); this.sfu.routeTimer = null; }
    this.sfu.routeFor = null;
    this.sfu.actor?.send({ type: 'dissolve' });
    this.sfu.hub = null;
    this.sfu.capacityMatrix?.clear();
    this.sfu.reflexiveByPeer?.clear();
    this.sfu.seen.clear();
    this.sfu.suspect.clear();
    this.sfu.stableBan?.clear();
    this.sfu.pubkeyByShortId.clear();
    this._lastReflexive = null;
  }
  _sfuStopStats() { if (this.sfu.watchdog) { clearInterval(this.sfu.watchdog); this.sfu.watchdog = null; } if (this.sfu.statsInterval) { clearInterval(this.sfu.statsInterval); this.sfu.statsInterval = null; } if (this.sfu.electionTimer) { clearTimeout(this.sfu.electionTimer); this.sfu.electionTimer = null; } }
  async _sfuPoll() {
    const tasks = [];
    for (const [pk, peer] of this.peers) {
      if (!peer.pc || peer.pc.connectionState !== 'connected') continue;
      tasks.push(peer.pc.getStats().then(stats => {
        let pairRtt = null, availOut = null, lossFrac = 0, reflex = null;
        stats.forEach(r => {
          if (r.type === 'candidate-pair' && r.state === 'succeeded' && (r.nominated || r.selected)) {
            if (r.currentRoundTripTime != null) pairRtt = r.currentRoundTripTime;
            if (r.availableOutgoingBitrate != null) availOut = r.availableOutgoingBitrate;

            const localId = r.localCandidateId; if (localId) {
              const local = stats.get?.(localId); if (local && (local.candidateType === 'srflx' || local.candidateType === 'prflx' || local.candidateType === 'relay')) {
                reflex = { addr: local.address || local.ip, port: local.port, type: local.candidateType, protocol: local.protocol };
              }
            }
          }
          if (r.type === 'remote-inbound-rtp' && r.kind === 'audio' && r.fractionLost != null) {
            lossFrac = Math.max(lossFrac, r.fractionLost);
          }
        });

        let capKbps = null;
        if (availOut != null && availOut > 0) capKbps = Math.round(availOut / 1000);
        else if (pairRtt != null) {
          const rttMs = pairRtt * 1000;
          capKbps = Math.round(2000 * Math.max(0, 1 - rttMs / 400) * Math.max(0, 1 - lossFrac * 4));
        }
        if (capKbps != null) peer._lastAvailOutKbps = capKbps;
        if (reflex && reflex.addr && reflex.port) this._lastReflexive = reflex;
      }).catch(() => {}));
    }
    await Promise.all(tasks);
    this._sfuPruneStale();
    this.carry?.sync();
    this.paths?.check();
    this._sfuRelayAll();
    this._sfuMaybeElect();
  }

  _sfuPruneStale() {
    const now = Date.now();
    let changed = false;
    for (const shortId of Array.from(this.participants.keys())) {
      if (shortId === 'local') continue;
      const pk = this.sfu.pubkeyByShortId.get(shortId);
      if (!pk) continue;
      const seen = this.sfu.seen.get(pk);
      if (seen && now - seen.at <= PEER_STALE_MS) continue;
      if (pk === this.sfu.hub && linkAlive(this.peers.get(pk), now)) continue;
      if (seen && this.peers.get(pk)?.pc?.connectionState === 'connected' && now - seen.at <= PEER_STALE_MS * 2) continue;
      this.participants.delete(shortId);
      this.sfu.pubkeyByShortId.delete(shortId);
      this.sfu.seen.delete(pk);
      this._closePeer(pk);
      this._dropRelayed(pk);
      changed = true;
    }
    if (changed) this._emit('participants', { list: this.getParticipants() });
  }

  _sfuMaybeElect() {
    if (this.sfu.electionTimer) return;
    this.sfu.electionTimer = setTimeout(() => { this.sfu.electionTimer = null; this._sfuElect(); }, 600);
  }

  _sfuUplinkClass() {
    const raw = Math.round(Math.log2(this._estimateUplinkKbps() + 1));
    if (this.sfu.myClass === undefined || raw > this.sfu.myClass) this.sfu.myClass = raw;
    return this.sfu.myClass;
  }

  _sfuLiveSet() {
    return buildLiveSet({ now: Date.now(), selfPk: this.auth.pubkey, selfClaim: this._sfuOwnClaim(), selfClass: this.sfu.myClass, selfStable: this.stableRelay, selfJoinTs: this._joinTs, seen: this.sfu.seen, hub: this.sfu.hub, suspect: this.sfu.suspect, peerOf: (pk) => this.peers.get(pk) });
  }

  // Signals can arrive ahead of the presence that announces a restart: a connection already built with the
  // new session is the one to keep.
  _sfuReborn(pk, since = 0) {
    this.sfu.suspect.delete(pk);
    const stale = this.peers.get(pk);
    if (!stale || (since && stale.since >= since)) return;
    const wasHub = this.sfu.hub === pk;
    this._dbg('reborn', { peer: pk.slice(0, 6), wasHub });
    if (wasHub) {
      this.sfu.hub = null;
      this.sfu.routeFor = null;
      this._emit('hub-lost', { hub: pk, silent: true, why: 'reborn', hbAgeMs: null, netAgeMs: null });
    }
    this._closePeer(pk);
    this._dropRelayed(pk);
    if (wasHub) this._sfuElect();
  }

  _sfuOwnClaim() {
    const hub = this.sfu.hub;
    const { claim, confirmed } = ownClaim({ hub, selfPk: this.auth.pubkey, hubConnected: !!hub && this.peers.get(hub)?.pc?.connectionState === 'connected', confirmed: this._hubConfirmed });
    if (hub) this._hubConfirmed = confirmed;
    return claim;
  }

  _sfuPick(live) {
    return pickHub({ live, stableBan: this.sfu.stableBan, now: Date.now() });
  }

  _sfuHubContradicted(live) {
    const hub = this.sfu.hub;
    const hubPeer = hub && this.peers.get(hub);
    return hubContradicted({ live, hub, selfPk: this.auth.pubkey, hubConnected: hubPeer?.pc?.connectionState === 'connected', hubLink: hubPeer ? linkOf(hubPeer) : null, hubStable: this.sfu.seen.get(hub)?.stable, hubAt: this.sfu.hubAt, confirmed: this._hubConfirmed, now: Date.now(), seenAt: (pk) => this.sfu.seen.get(pk)?.at });
  }

  _sfuElect() {
    if (this.carry?.holding(this.sfu.hub)) return;
    const live = this._sfuLiveSet();
    if (this._sfuHubContradicted(live)) { this._sfuOnHubLost(true, 'contradicted'); return; }
    const winner = this._sfuPick(live);
    if (!winner) return;
    if (winner === this.sfu.hub) { this._sfuApplyTopology(winner); return; }
    const previous = this.sfu.hub;
    this.sfu.hub = winner;
    this.sfu.hubAt = Date.now();
    setTimeout(() => { if (this.sfu.hub === winner) this._sfuMaybeElect(); }, reelectDelayMs(live.get(winner)?.stable));
    this.sfu.routeFor = null;
    try { this.sfu.actor?.send({ type: 'elect' }); } catch {}
    this.sfu.actor?.send({ type: 'elected' });
    this._dbg('elect', { hub: winner.slice(0, 6), previous: previous && previous.slice(0, 6), live: [...live].map(([pk, v]) => pk.slice(0, 6) + ':' + (this.sfu.seen.get(pk) ? Date.now() - this.sfu.seen.get(pk).at : 0) + ':' + (v.claim ? v.claim.slice(0, 6) : '-')) });
    this._emit('hub-changed', { hub: winner, previous, uplink: live.get(winner).cls, voters: live.size });
    for (const [, peer] of this.peers) if (peer.pc) this._applyAudioHints(peer.pc);
    this._noteRoomQuality();
    this._publishPresence('hub').catch(() => {});
    this._sfuApplyTopology(winner);
  }

  _sfuApplyTopology(hubPk) {
    if (hubPk !== this.auth.pubkey) {
      if (this.peers.get(hubPk)?.pc?.connectionState === 'connected') for (const pk of Array.from(this.peers.keys())) if (pk !== hubPk && this.sfu.seen.get(pk)?.claim !== pk && !this.carry?.keeps(pk)) this._closePeer(pk);
      if (!this.peers.has(hubPk)) this._maybeConnect(hubPk);
      this._sfuWatchRoute(hubPk);
      return;
    }
    for (const pk of this._sfuLiveSet().keys()) if (pk !== this.auth.pubkey && !this.peers.has(pk)) this._maybeConnect(pk);
    this._sfuRelayAll();
  }

  _sfuWatchRoute(hubPk) {
    if (this.sfu.routeFor === hubPk) return;
    this.sfu.routeFor = hubPk;
    if (this.sfu.routeTimer) clearTimeout(this.sfu.routeTimer);
    this.sfu.routeTimer = setTimeout(() => {
      this.sfu.routeTimer = null;
      if (this.sfu.hub !== hubPk) return;
      if (this.peers.get(hubPk)?.pc?.connectionState === 'connected') return;
      this._dbg('route-timeout', { hub: hubPk.slice(0, 6), conn: this.peers.get(hubPk)?.pc?.connectionState || null });
      this.sfu.routeFor = null;
      this._sfuOnHubLost();
    }, HUB_ROUTE_TIMEOUT_MS);
  }

  _sfuHubDisconnectGrace(pk) {
    const peer = this.peers.get(pk);
    if (!peer || this.sfu.hub !== pk) return;
    if (holdsDisconnectedHub({ stable: this.sfu.seen.get(pk)?.stable, connectionState: peer.pc?.connectionState, link: linkOf(peer), now: Date.now() })) {
      peer.hubTimer = setTimeout(() => { peer.hubTimer = null; this._sfuHubDisconnectGrace(pk); }, HUB_WATCH_MS);
      return;
    }
    this._sfuOnHubLost();
  }

  _sfuOnHubLost(silent = false, why) {
    const lost = this.sfu.hub;
    if (!lost || lost === this.auth.pubkey) return;
    if (!silent && this.peers.get(lost)?.pc?.connectionState === 'connected') return;
    if (why !== 'no-carrier' && this.carry?.holds(lost)) return;
    const lostLink = this.peers.get(lost) && linkOf(this.peers.get(lost));
    if (this.sfu.seen.get(lost)?.stable && !(lostLink && (lostLink.hbAt || lostLink.netAt))) (this.sfu.stableBan ||= new Map()).set(lost, Date.now() + STABLE_HUB_BAN_MS);
    this.sfu.suspect.set(lost, Date.now());
    this.sfu.hub = null;
    this.sfu.routeFor = null;
    const link = this.peers.get(lost) && linkOf(this.peers.get(lost));
    const at = Date.now();
    this._emit('hub-lost', { hub: lost, silent, hbAgeMs: link && link.hbAt ? at - link.hbAt : null, netAgeMs: link && link.netAt ? at - link.netAt : null, why });
    if (silent) { this._closePeer(lost); this._dropRelayed(lost); }
    this._sfuElect();
  }

  debug() {
    const peers = [];
    for (const [pk, peer] of this.peers) peers.push({ pubkey: pk.slice(0, 12), fsmState: peer.fsm?.getSnapshot().value, iceState: peer.pc?.iceConnectionState, connState: peer.pc?.connectionState, candidates: peer.pendingCandidates.length, buffered: peer.bufferedCandidates.length });
    return { fsm: this.actor?.getSnapshot().value, peers, participants: this.getParticipants(), sfu: { mode: this.sfu.actor?.getSnapshot().value || 'mesh', hub: this.sfu.hub?.slice(0, 12) || null }, retrySchedule: this.retrySchedule, outcomes: this.outcomes.snapshot() };
  }

  heal() {
    if (!this.roomId) return;
    const bad = { disconnected: 1, failed: 1, closed: 1 };
    for (const [pk, peer] of this.peers) if (bad[peer.pc?.connectionState]) { this._closePeer(pk); this._scheduleReconnect(pk, 0); }
  }

  _emit(t, d) { this.dispatchEvent(new CustomEvent(t, { detail: d })); }

  _callers() { return (new Error().stack.split('\n').slice(3, 6)).map((l) => { const m = /at (?:VoiceSession\.)?(\S+).*:(\d+):\d+\)?$/.exec(l.trim()); return m ? m[1] + ':' + m[2] : l.trim().slice(0, 20); }).join('<'); }

  _dbgOnce(key, d) {
    const now = Date.now();
    this._dbgSeen ||= new Map();
    if (now - (this._dbgSeen.get(key) || 0) < 3000) return;
    this._dbgSeen.set(key, now);
    this._dbg(key.split(':')[0], d);
  }

  _dbg(k, d = {}) { this.dispatchEvent(new CustomEvent('dbg', { detail: { k, ...d } })); }
}

export const createVoiceSession = (opts) => new VoiceSession(opts);
