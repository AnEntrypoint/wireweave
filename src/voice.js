import { replaceableTs, replaceableLead } from './dtag.js';
import { readLinkStats } from './voice-stats.js';
import { qualityDtag, normalizeQuality, buildQualityContent, mayChangeQuality, mungeRemoteOpus } from './voice-quality.js';
import { BY_KEY, voiceDefaults, clampSetting, opusFmtp, RENEGOTIATE_KEYS, VIDEO_WANTS } from './voice-settings.js';
import { CAMERA_KEYS, SCREEN_KEYS, VIDEO_SENDER_KEYS, cameraConstraints, screenConstraints, applyPeerVideo, applyAllVideo, constrainLiveVideo, replaceCamera } from './voice-video.js';
import { buildClipBus, disposeClipBus, outStream, playClip, clipReadiness, replaceMic } from './voice-clips.js';
import * as machine from './machine.js';
import { actorFor } from './machine.js';
import { createStreamTap } from './vad/stream-tap.js';
import { deriveRoomId } from './voice-room-id.js';
import { SEALED_VOICE, VOICE_SIGNAL_TTL_S } from './voice-seal.js';
import { STUN_SERVERS, ROUND_MS } from './direct.js';
import { createLinkage, KIND } from './linkage.js';
import { DEFAULT_KBPS } from './mesh/plan.js';
import { restartsIce } from './restart-ice.js';
import { createLinkOutcomes, allLinkOutcomes } from './link-outcomes.js';
import { createVoiceForward } from './voice-forward.js';
import { createVideoForward } from './voice-video-forward.js';
import { createPaths } from './voice-paths.js';
import { predictPorts } from './port-predict.js';
import { ufragOf, candidateFits, heldFor, offerOrder } from './voice-negotiation.js';
import { SPEAKER_ACTIVE_RMS, frameRms, isActive, stepSpeaking, meterLevel } from './voice-activity.js';
import { DC_CHUNK_MAX, encodeJson, encodeBytes, decodeFrame, beginSegment, addSegmentPart, finishSegment } from './voice-segment-frames.js';
import { presenceMark, outOfOrder } from './presence-order.js';
import { NO_WEBRTC, webrtcMissing } from './webrtc-available.js';

let ICE_SERVERS = STUN_SERVERS;
export const setIceServers = (list) => { if (Array.isArray(list) && list.length) ICE_SERVERS = list; };
export const getIceServers = () => ICE_SERVERS.slice();

const PRESENCE_LIVE_MS = 30000;
const HUB_DISCONNECT_MS = 3000;
const SPEAKING_PRESENCE_MS = 1500;
const PRESENCE_LEAD_S = 2;
const OFFER_RETRY_MS = 2500;
const GATHER_STALL_MS = 3000;
const GATHER_RESTART_GAP_MS = 30000;
const reflexCandidates = (list) => (list || []).filter((r) => r?.addr && r?.port).map((r) => ({ candidate: `candidate:0 1 ${(r.protocol || 'udp').toLowerCase()} 1685987071 ${r.addr} ${r.port} typ ${r.type === 'relay' ? 'relay' : 'srflx'}`, sdpMid: '0', sdpMLineIndex: 0 }));
const fingerprintOf = (sdp) => (/a=fingerprint:(\S+ \S+)/.exec(sdp || '') || [])[1] || null;
const OFFER_RETRIES = 3;
const HEARTBEAT = 5000;
const STALL_CHECK = 5000;
const DISCONNECT_GRACE = 8000;

const CONNECT_TIMEOUT = ROUND_MS;
const PEER_STALE_MS = 15000;
const STATS_POLL_MS = 2500;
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

export class VoiceSession extends EventTarget {
  constructor({
    fsm, xstate = machine, relayPool, auth, mediaDevices, bans = null, channelIdOf = (name) => name, serverId = '',
    onAudioTrack = null, onVideoTrack = null, createPeerConnection = defaultCreatePeerConnection,
    pttMode = true, micSensitivity = SPEAKER_ACTIVE_RMS, noiseSuppression = true,
    echoCancellation = true, autoGainControl = true, audioQuality = DEFAULT_AUDIO_QUALITY, dtx = false, fec = true, audioSettings = null,
    createClipVad = null, bridge = false, forward = true, portMapper, capacity
  }) {
    super();
    if (!fsm || !relayPool || !auth || !mediaDevices) throw new Error('VoiceSession: missing deps');
    this.fsm = fsm; this.xstate = xstate; this.pool = relayPool; this.auth = auth; this.md = mediaDevices; this.bans = bans; this.channelIdOf = channelIdOf;
    this.serverId = serverId;
    this.outcomes = createLinkOutcomes({ also: allLinkOutcomes });
    this.forward = createVoiceForward(this);
    this.videoForward = createVideoForward(this);
    this.paths = createPaths(this);
    this.links = createLinkage({
      auth, forward, portMapper, capacity, demand: { voice: DEFAULT_KBPS.voice },
      servers: () => ICE_SERVERS,
      connections: () => [...this.peers],
      onMessage: (from, kind, payload) => this._onMeshMessage(from, kind, payload),
      onPath: (path) => this._onPath(path),
      onNetworkChange: () => this.networkChanged(),
      onRestartDue: (pk) => this._restartDirect(pk)
    });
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
    this._offers = offerOrder();
    this.seen = new Map(); this.pubkeyByShortId = new Map(); this._reflexiveByPeer = new Map(); this._inboxes = new Map();
    this.pollTimer = null;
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

    this.bridge = !!bridge;

    this.roles = null; this._roomPolicy = null; this._qualityAt = 0;
    this.createClipVad = createClipVad;
    this.clipVad = null;
    this._clipTap = null;
    this._clipSeq = 0;
    this.livePlaybackOpen = true;
  }

  linkOutcomes() { return this.outcomes.snapshot(); }

  _outTrack() { return outStream(this)?.getAudioTracks()[0] || null; }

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
    if (!changed.size) return [];
    if (changed.has('bitrateKbps') || changed.has('jitterBufferMs')) for (const [, peer] of this.peers) if (peer.pc) this._applyAudioHints(peer.pc);
    if (changed.has('jitterBufferMs')) this._applyPlayoutAll();
    if (changed.has('echoCancellation') || changed.has('noiseSuppression') || changed.has('autoGain')) this._applyLiveConstraints();
    if (changed.has('inputGain') && this._clipBus) this._clipBus.setMicGain(next.inputGain);
    if (changed.has('inputLimiter') && this._clipBus) this._clipBus.setMicLimiter(next.inputLimiter);
    if ((this.screenSharing ? SCREEN_KEYS : CAMERA_KEYS).some((k) => changed.has(k))) constrainLiveVideo(this);
    if (VIDEO_SENDER_KEYS.some((k) => changed.has(k))) { this._codecWarned = null; applyAllVideo(this); }
    if (changed.has('incomingVideo')) for (const pk of this.peers.keys()) this._sendVideoWant(pk);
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

  _sendVideoWant(pk) { this._sendJSON(pk, { type: 'video-want', q: this.audioSettings.incomingVideo }); }

  _remoteDescription(from, desc) {
    const allowed = this.links.routes.description(from, desc);
    if (!this._roomPolicy || !allowed?.sdp) return allowed;
    return { type: allowed.type, sdp: mungeRemoteOpus(allowed.sdp, this._roomPolicy) };
  }

  roomQuality() {
    const own = this.audioSettings.bitrateKbps;
    const policy = this._roomPolicy || null;
    return { ownKbps: own, effectiveKbps: policy ? Math.min(own, policy.bitrateKbps) : own, policy };
  }

  _noteRoomQuality() {
    const q = JSON.stringify(this.roomQuality());
    if (q === this._lastRoomQuality) return;
    this._lastRoomQuality = q;
    this._emit('room-quality', this.roomQuality());
  }

  _qualityChanged() {
    for (const [pk, peer] of this.peers) if (peer.pc) { this._applyAudioHints(peer.pc); this._renegotiate(pk, peer); }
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
    this._qualityChanged();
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
    this.actor = actorFor(this.xstate, this.fsm.voiceMachine);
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
      this.links.open(roomId);
      if (!this.links.stay) throw new Error('signals cannot be encrypted here, so no connection can be set up');
      this.seen.clear(); this.pubkeyByShortId.clear(); this._reflexiveByPeer.clear(); this._inboxes.clear();
      this._presenceOrder.clear();
      this._early.clear(); this._offers.clear();
      this._subscribeSignals();
      this._subscribePresence();
      this._subscribeQuality();
      this._joinTs = Date.now();
      await this._publishPresence('join');
      if (epoch !== this._epoch) return;
      this._startHeartbeat();
      this.forward.start();
      this.videoForward.start();
      this.pollTimer = setInterval(() => { this._poll().catch(() => {}); }, STATS_POLL_MS);
      this.pollTimer?.unref?.();
      this._subscribeBanEnforcement();
      this._emit('connected', { roomId: this.roomId, channelName });
      this._enforceBans();
    } catch (e) {
      if (epoch !== this._epoch) return;
      this._releaseLocalMedia();
      this.links.close();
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
    if (this.pollTimer) { clearInterval(this.pollTimer); this.pollTimer = null; }
    this.forward.stop();
    this.videoForward.stop();
    this.paths.stop();
    for (const pk of Array.from(this.peers.keys())) this._closePeer(pk);
    this.peers.clear();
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
    this.links.close();
    this.seen.clear(); this.pubkeyByShortId.clear(); this._reflexiveByPeer.clear(); this._inboxes.clear();
    this._lastReflexive = null;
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
    for (const pk of this._reachable()) this._sendJSON(pk, { type: 'video', on: !!on, screen });
    this.videoForward.sync();
    this._emit('local-video', { stream: on ? this.cameraStream : null });
    this._emit('participants', { list: this.getParticipants() });
  }

  _detachCamera(peer, peerPubkey) {
    const tr = peer.pc?.getTransceivers().find(t => t.receiver.track.kind === 'video' && t.sender.track);
    if (!tr) return;
    tr.sender.replaceTrack(null).catch(() => {});
    tr.direction = 'recvonly';
    this._renegotiate(peerPubkey, peer);
  }

  _attachCamera(peer, peerPubkey) {
    const pc = peer.pc; if (!pc || !this.cameraStream) return;
    const track = this.cameraStream.getVideoTracks()[0];
    const tr = pc.getTransceivers().find(t => t.receiver.track.kind === 'video' && !t.stopped);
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
    for (const [k, a] of this._activeAnalyzers) if (k !== 'local' && a.speaking && !this.seen.get(k)?.bridge) return true;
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
    dc.onmessage = (e) => this._dcOnMessage(e.data, peerPubkey);
    dc.onopen = () => { if (this.audioSettings.incomingVideo !== 'auto') this._sendVideoWant(peerPubkey); this._sendVideoState(peerPubkey); this._emit('dc-open', { peerPubkey }); };
    dc.onclose = () => this._emit('dc-close', { peerPubkey });
  }

  _sendVideoState(pk) {
    if (!this.cameraStream) return;
    const peer = this.peers.get(pk);
    const track = this.cameraStream.getVideoTracks()[0];
    if (peer?.pc && !this._forwarded(pk) && !peer.pc.getSenders().some((s) => s.track === track)) this._attachCamera(peer, pk);
    this._sendJSON(pk, { type: 'video', on: true, screen: this.screenSharing });
  }

  _forwarded(pk) { return this.links.mesh?.pathOf(pk).path === 'forwarded'; }

  _reachable() {
    const keys = new Set(this.peers.keys());
    for (const pk of this.pubkeyByShortId.values()) if (this._forwarded(pk)) keys.add(pk);
    return keys;
  }

  _sendFrame(pk, frame) {
    if (this._forwarded(pk)) return !!this.links.mesh.send(pk, KIND.CONTROL, typeof frame === 'string' ? new TextEncoder().encode(frame) : new Uint8Array(frame));
    const dc = this.peers.get(pk)?.dc;
    if (!dc || dc.readyState !== 'open') return false;
    try { dc.send(frame); return true; } catch { return false; }
  }

  _sendJSON(pk, obj) { return this._sendFrame(pk, encodeJson(obj)); }

  async _broadcastSegment(seg) {
    const open = [...this._reachable()].filter((pk) => this._forwarded(pk) || this.peers.get(pk)?.dc?.readyState === 'open');
    if (!open.length) return;
    const meta = { type: 'seg-meta', segId: seg.id, from: seg.from, name: seg.name, mime: seg.mime, ts: seg.ts, dur: seg.dur, seq: seg.seq, muteMs: seg.muteMs, unmuteMs: seg.unmuteMs, total: Math.ceil(seg.bytes.length / DC_CHUNK_MAX), bytes: seg.bytes.length };
    for (const pk of open) this._sendJSON(pk, meta);
    let idx = 0;
    for (let off = 0; off < seg.bytes.length; off += DC_CHUNK_MAX, idx++) {
      const frame = encodeBytes(seg.id, idx, meta.total, seg.bytes.subarray(off, Math.min(off + DC_CHUNK_MAX, seg.bytes.length)));
      for (const pk of open) this._sendFrame(pk, frame);
    }
    for (const pk of open) this._sendJSON(pk, { type: 'seg-end', segId: seg.id });
  }

  _dcOnMessage(data, peerPubkey, forwarded = false) {
    const frame = decodeFrame(data);
    if (!frame) return;
    let inbox = this._inboxes.get(peerPubkey);
    if (!inbox) this._inboxes.set(peerPubkey, inbox = new Map());
    if (frame.kind !== 'json') { addSegmentPart(inbox, frame.segId, frame.idx, frame.payload); return; }
    const obj = frame.obj;
    const peer = this.peers.get(peerPubkey);
    if (obj.type === 'video-want') { if (peer && VIDEO_WANTS.includes(obj.q)) { peer.videoWant = obj.q; applyPeerVideo(this, peer); } }
    else if (obj.type === 'video-key') this.videoForward.keyframe();
    else if (obj.type === 'video') {
      if (!obj.on) this.videoForward.drop(peerPubkey);
      const on = !!obj.on && (!forwarded || this.videoForward.hears(peerPubkey));
      if (peer) { peer.videoOn = on; peer.videoScreen = !!obj.screen; }
      this._setRemoteVideo(peerPubkey, on, !!obj.screen);
    } else if (obj.type === 'seg-meta') {
      beginSegment(inbox, obj);
    } else if (obj.type === 'seg-end') {
      const done = finishSegment(inbox, obj.segId); if (!done) return;
      const segment = { id: done.meta.segId, from: peerPubkey, name: done.meta.name, mime: done.meta.mime, ts: done.meta.ts, dur: done.meta.dur, seq: done.meta.seq, muteMs: done.meta.muteMs ?? null, unmuteMs: done.meta.unmuteMs ?? null, bytes: done.bytes };
      this._emit('segment-received', { kind: 'inbound', from: segment.from, segment });
    }
  }

  _onMeshMessage(from, kind, payload) {
    if (kind === KIND.VOICE) this.forward.receive(from, payload);
    else if (kind === KIND.VIDEO) this.videoForward.receive(from, payload);
    else if (kind === KIND.CONTROL && this._admits(from)) this._dcOnMessage(payload[3] === 0x4a ? new TextDecoder().decode(payload) : payload.slice().buffer, from, true);
  }

  _onPath(path) {
    this._emit('peer-path', path);
    const pk = path.peerPubkey;
    if (path.path === 'forwarded') { if (!this.videoForward.hears(pk)) this._setRemoteVideo(pk, false); this._setConnectionQuality(pk, 'fair'); }
    else if (path.path === 'none' && this.peers.get(pk)?.pc?.connectionState !== 'connected') this._setConnectionQuality(pk, 'poor');
    else if (path.path === 'direct' && this.peers.get(pk)?.dc?.readyState === 'open') this._sendVideoState(pk);
    this.forward.sync();
    this.videoForward.sync();
  }

  _showCarriedVideo(peerPubkey, player, screen) {
    const stream = player.stream || new MediaStream([player.track]);
    this.onVideoTrack?.({ peerPubkey, track: player.track, stream });
    this._setRemoteVideo(peerPubkey, true, screen);
  }

  _hideCarriedVideo(peerPubkey) {
    const direct = this.peers.get(peerPubkey)?.videoArrived;
    if (direct && this.links.mesh?.pathOf(peerPubkey).path === 'direct') {
      this.onVideoTrack?.({ peerPubkey, ...direct });
      this._setRemoteVideo(peerPubkey, !!this.peers.get(peerPubkey).videoOn);
    } else this._setRemoteVideo(peerPubkey, false);
  }

  peerPath(peerPubkey) { return this.links.pathOf(peerPubkey); }
  peerPaths() { return this.links.paths(); }
  hosts() { return this.links.hosts(); }

  setForwarding(on) { return this.links.setForwarding(on); }

  setCarryCodec(codec) {
    this.forward.useCodec(codec);
    if (this.roomId) this._publishPresence('heartbeat').catch(() => {});
  }

  noPath() { return this.paths.list(); }

  networkChanged() {
    for (const pk of [...this.peers.keys()]) { this.links.routes.connected(pk); this._restartDirect(pk); }
  }

  toggleDeafen() {
    this.deafened = !this.deafened;
    this._applyPlaybackMute();
    this._emit('deafen', { deafened: this.deafened });
  }

  _applyPlaybackMute() {
    for (const [pk, entry] of this.relayed) if (entry.audioEl) entry.audioEl.muted = this.peerSilenced(pk);
    for (const [pk, peer] of this.peers) if (peer.audioEl && peer.audioEl !== this.relayed.get(pk)?.audioEl) peer.audioEl.muted = this.peerSilenced(pk) || this.relayed.has(pk);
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

  getRemoteStream(peerPubkey) { return this.relayed.get(peerPubkey)?.remoteStream || this.peers.get(peerPubkey)?.remoteStream || null; }

  remoteKeys() { return [...new Set([...this.peers.keys(), ...this.relayed.keys()])]; }

  getParticipants() {
    return Array.from(this.participants, ([key, p]) => {
      const pubkey = p.isLocal ? this.auth.pubkey : this.pubkeyByShortId.get(key) || null;
      return { ...p, key, pubkey, hasVideo: !!p.hasVideo && (this._may(pubkey, 'voice-video') || this._may(pubkey, 'screen-share')) };
    });
  }

  linkStats() { return readLinkStats(this); }

  async _publishPresence(action) {
    if (!this.auth.isLoggedIn() || !this.roomId) return;
    const address = 'zellous-voice:' + this.roomId;
    clearTimeout(this._leadTimer);
    const lead = replaceableLead(address);
    if (action !== 'join' && action !== 'leave' && lead > PRESENCE_LEAD_S) {
      this._leadTimer = setTimeout(() => { if (this.roomId) this._publishPresence(action).catch(() => {}); }, (lead - PRESENCE_LEAD_S) * 1000);
      return;
    }
    const signed = await this.auth.sign({
      kind: 30078, created_at: replaceableTs(address),
      tags: [['d', address], ['action', action], ['channel', this.channelName], ['server', this.serverId], ['s', this.serverId]],
      content: JSON.stringify({ action, name: this.displayName, channel: this.channelName, muted: !!this.userMuted, ts: Date.now(), since: this._joinTs, ...this.links.presence(), ...(this.forward.capable ? { voiceFrames: 1 } : {}), ...(this.bridge ? { bridge: true } : {}), ...(this._localSpeaking ? { speaking: true } : {}) })
    });
    this.pool.publish(signed);
  }

  _reflexiveAddrs() {
    return this._lastReflexive ? [this._lastReflexive] : [];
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
    for (const pk of new Set([...this.peers.keys(), ...this.pubkeyByShortId.values()])) {
      if (this._admits(pk)) continue;
      this._closePeer(pk);
      this.forward.forget(pk);
      this.videoForward.forget(pk);
      this.links.forget(pk);
    }
  }

  _onPresence(event) {
    if (event.pubkey === this.auth.pubkey) return;
    let data; try { data = JSON.parse(event.content); } catch { return; }
    if (Date.now() - (data.ts || 0) > PRESENCE_LIVE_MS) return;
    const pk = event.pubkey;
    const mark = presenceMark(event, data);
    if (outOfOrder(this._presenceOrder.get(pk), mark)) return;
    this._presenceOrder.set(pk, mark);
    const shortId = 'nostr-' + pk.slice(0, 12);
    const prev = this.seen.get(pk);
    if (data.action !== 'leave' && prev && (data.ts || 0) < prev.ts) return;
    if (data.action === 'leave') {
      this._forget(pk);
      this._emit('participants', { list: this.getParticipants() });
      return;
    }
    const since = typeof data.since === 'number' ? data.since : 0;
    const reborn = !!prev && ((data.action === 'join' && (data.ts || 0) > prev.ts) || (!!since && !!prev.since && since > prev.since));
    if (reborn) this._reborn(pk, since);
    this.seen.set(pk, { at: Date.now() - Math.min(Math.max(0, Date.now() - (data.ts || 0)), PRESENCE_LIVE_MS), ts: data.ts || 0, since: since || (prev ? prev.since : 0), bridge: data.bridge === true, voiceFrames: data.voiceFrames === 1 });
    this.links.learn(pk, data);
    if (!this.participants.has(shortId)) this.participants.set(shortId, { identity: data.name || pk.slice(0, 8), isSpeaking: false, isMuted: false, isLocal: false, hasVideo: false, connectionQuality: 'connecting' });
    this.pubkeyByShortId.set(shortId, pk);
    if (this._admits(pk)) this.links.admit(pk);
    if (!this.peers.has(pk) && !this.retrySchedule[pk]) this._maybeConnect(pk);
    const remote = this.participants.get(shortId);
    if (typeof data.muted === 'boolean') remote.isMuted = data.muted;
    this._emit('participants', { list: this.getParticipants() });
    for (const held of this.links.stay?.take(pk) || []) this._handleSignal(held.event, held.at);
  }

  _reborn(pk, since) {
    const stale = this.peers.get(pk);
    if (stale && since && stale.since >= since) return;
    this._dbg('reborn', { peer: pk.slice(0, 6) });
    if (stale) this._closePeer(pk, { quiet: true, replacing: true });
    this.forward.forget(pk);
    this.videoForward.forget(pk);
    this.links.forget(pk);
    this._cancelReconnect(pk);
  }

  _forget(pk) {
    const shortId = 'nostr-' + pk.slice(0, 12);
    this.participants.delete(shortId);
    this.pubkeyByShortId.delete(shortId);
    this.seen.delete(pk);
    this._inboxes.delete(pk);
    this._early.forget(pk); this._offers.forget(pk);
    this._cancelReconnect(pk);
    this._closePeer(pk);
    this.forward.forget(pk);
    this.videoForward.forget(pk);
    this.links.forget(pk);
  }

  _linked(pk) {
    return this.peers.get(pk)?.pc?.connectionState === 'connected' || this._forwarded(pk);
  }

  _prune(now = Date.now()) {
    let changed = false;
    for (const pk of Array.from(this.pubkeyByShortId.values())) {
      const seen = this.seen.get(pk);
      if (seen && now - seen.at <= PEER_STALE_MS) continue;
      if (seen && this._linked(pk) && now - seen.at <= PEER_STALE_MS * 2) continue;
      this._forget(pk);
      changed = true;
    }
    if (changed) this._emit('participants', { list: this.getParticipants() });
  }

  async _poll() {
    const tasks = [];
    for (const [, peer] of this.peers) {
      if (!peer.pc || peer.pc.connectionState !== 'connected') continue;
      tasks.push(peer.pc.getStats().then((stats) => {
        stats.forEach((r) => {
          if (r.type !== 'candidate-pair' || r.state !== 'succeeded' || !(r.nominated || r.selected) || !r.localCandidateId) return;
          const local = stats.get?.(r.localCandidateId);
          if (local && (local.candidateType === 'srflx' || local.candidateType === 'prflx') && (local.address || local.ip) && local.port) this._lastReflexive = { addr: local.address || local.ip, port: local.port, type: local.candidateType, protocol: local.protocol };
        });
      }).catch(() => {}));
    }
    await Promise.all(tasks);
    this._prune();
    this.paths.check();
  }

  _admits(pk) {
    if (this.bans && this.serverId && (this.bans.isBanned?.(this.serverId, pk) || this.bans.isTimedOut?.(this.serverId, pk) || this.bans.isKicked?.(this.serverId, pk))) return false;
    return this._may(pk, 'voice-join');
  }

  _subscribeSignals() {
    this.pool.subscribe('voice-signals-' + this.roomId,
      [{ kinds: [30078], '#p': [this.auth.pubkey], '#r': [this.roomId] }],
      (event) => this._handleSignal(event));
  }

  _maybeConnect(peerPubkey) {
    if (!peerPubkey || peerPubkey === this.auth.pubkey || this.peers.has(peerPubkey) || !this._admits(peerPubkey)) return;
    this.links.admit(peerPubkey);
    this._cancelReconnect(peerPubkey);
    const fsmActor = actorFor(this.xstate, this.fsm.peerMachine);
    fsmActor.subscribe((snap) => { const p = this.peers.get(peerPubkey); if (p) p.state = snap.value; });
    fsmActor.start();
    const peer = { pc: null, audioEl: null, pendingCandidates: [], bufferedCandidates: [], iceTimer: null, disconnectTimer: null, roundTimer: null, giveUpTimer: null, failCount: 0, state: 'new', fsm: fsmActor, _stallInterval: null, remoteDescSet: false, trackEndedRestart: false, muzzled: false };
    this.peers.set(peerPubkey, peer);
    const isOfferer = this.auth.pubkey > peerPubkey;
    this._dbg('connect', { peer: peerPubkey.slice(0, 6), offerer: isOfferer });

    const pc = this.createPeerConnection({ iceServers: this.links.routes.iceServers(peerPubkey), bundlePolicy: 'max-bundle', iceCandidatePoolSize: 4, iceTransportPolicy: 'all' });
    peer.pc = pc;
    predictPorts(pc, (n) => this._dbg('predict', { peer: peerPubkey.slice(0, 6), n }));
    peer.tally = this.outcomes.attempt(peerPubkey, pc);

    this._armRound(peer, peerPubkey, fsmActor);
    if (isOfferer) {
      const out = outStream(this);
      if (out) out.getTracks().forEach(t => pc.addTransceiver(t, { direction: 'sendrecv', streams: [out] }));
      else pc.addTransceiver('audio', { direction: 'recvonly' });
      if (this.cameraStream) pc.addTransceiver(this.cameraStream.getVideoTracks()[0], { direction: 'sendrecv', streams: [this.cameraStream] });
    }
    this._wirePeer(peer, peerPubkey, fsmActor, isOfferer);

    peer.bufferedCandidates.push(...this._reflexFor(peerPubkey));
  }

  _reflexFor(pk) {
    return reflexCandidates(this._reflexiveByPeer.get(pk)).filter((c) => this.links.routes.admits(pk, c.candidate));
  }

  _wirePeer(peer, peerPubkey, fsmActor, isOfferer) {
    const pc = peer.pc;
    this.links.wire(peerPubkey, peer);
    pc.oniceconnectionstatechange = () => this._dbg('ice', { peer: peerPubkey.slice(0, 6), state: pc.iceConnectionState });
    pc.onsignalingstatechange = () => { if (pc.signalingState !== 'stable') return; applyPeerVideo(this, peer); if (peer._renegotiate) { peer._renegotiate = false; this._renegotiate(peerPubkey, peer); } };
    pc.ontrack = (ev) => {
      const stream = ev.streams[0] || new MediaStream([ev.track]);
      this._dbg('track', { peer: peerPubkey.slice(0, 6), kind: ev.track.kind, stream: stream.id.slice(0, 6) });
      if (ev.track.kind === 'video') {
        ev.track.onunmute = () => this._setRemoteVideo(peerPubkey, true);
        ev.track.onmute = () => this._setRemoteVideo(peerPubkey, false);
        ev.track.onended = () => this._setRemoteVideo(peerPubkey, false);
        peer.videoArrived = { track: ev.track, stream };
        this.onVideoTrack?.({ peerPubkey, track: ev.track, stream });
        return;
      }
      peer.arrived = { ev, stream };
      if (this.forward.hears(peerPubkey)) return;
      this._directAudio(peer, peerPubkey, fsmActor);
    };
    pc.onicecandidate = (ev) => {
      if (!ev.candidate) return;
      peer.candidatesOut = (peer.candidatesOut || 0) + 1;
      const cand = ev.candidate.toJSON();
      peer.tally?.local(cand.candidate || '');
      this.links.localCandidate(peerPubkey, peer, cand, (list) => this._publishSignal(peerPubkey, 'ice', list));
      peer.pendingCandidates.push(cand);
      if (!peer.iceTimer) peer.iceTimer = setTimeout(() => { peer.iceTimer = null; if (peer.pendingCandidates.length) this._publishSignal(peerPubkey, 'ice', peer.pendingCandidates.splice(0)); }, CANDIDATE_BATCH_MS);
    };
    pc.onicegatheringstatechange = () => { this._dbg('gather', { peer: peerPubkey.slice(0, 6), state: pc.iceGatheringState }); if (pc.iceGatheringState === 'complete') { if (peer.iceTimer) { clearTimeout(peer.iceTimer); peer.iceTimer = null; } if (peer.pendingCandidates.length) this._publishSignal(peerPubkey, 'ice', peer.pendingCandidates.splice(0)); } };
    pc.onconnectionstatechange = () => {
      peer.tally?.state();
      this._dbg('conn', { peer: peerPubkey.slice(0, 6), state: pc.connectionState });
      if (this.peers.get(peerPubkey) !== peer) return;
      if (pc.connectionState === 'connected') {
        if (!peer.remoteStream && peer.arrived && !this.forward.hears(peerPubkey)) this._directAudio(peer, peerPubkey, fsmActor);
        peer.failCount = 0; this._cancelReconnect(peerPubkey);
        if (fsmActor.getSnapshot().can({ type: 'recv_answer' })) fsmActor.send({ type: 'recv_answer' });
        for (const name of ['disconnectTimer', 'roundTimer', 'giveUpTimer']) { if (peer[name]) clearTimeout(peer[name]); peer[name] = null; }
        this.links.connected(peerPubkey, peer);
        this._applyAudioHints(pc);
        if (!this.forward.hears(peerPubkey)) this._setConnectionQuality(peerPubkey, 'good');
        this.forward.sync();
      }
      if (pc.connectionState === 'disconnected') {
        if (peer.roundTimer) { clearTimeout(peer.roundTimer); peer.roundTimer = null; }
        fsmActor.send({ type: 'disconnect' });
        peer.disconnectTimer = setTimeout(() => this._doIceRestart(peer, peerPubkey, fsmActor), DISCONNECT_GRACE);
        this._setConnectionQuality(peerPubkey, 'poor');
      }
      if (pc.connectionState === 'failed') this._doIceRestart(peer, peerPubkey, fsmActor);
      if (pc.connectionState === 'closed') this._closePeer(peerPubkey);
    };
    this._ensureDataChannel(peer, peerPubkey, isOfferer);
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
    this._attachAnalyzer(peerPubkey, stream);
    this._emit('remote-stream', { peerPubkey, stream });
    this._applyPlayoutHints(ev.receiver);
    ev.track.onended = () => { if (peer.fsm.getSnapshot().matches('connected')) this._doIceRestart(peer, peerPubkey, fsmActor); };
    if (!peer._stallInterval) peer._stallInterval = setInterval(() => this._checkStall(peer, peerPubkey, fsmActor), STALL_CHECK);
  }

  _armRound(peer, peerPubkey, fsmActor, waited = CONNECT_TIMEOUT) {
    if (peer.roundTimer) clearTimeout(peer.roundTimer);
    peer.roundTimer = setTimeout(() => {
      peer.roundTimer = null;
      const pc = peer.pc;
      if (this.peers.get(peerPubkey) !== peer || pc.connectionState === 'connected') return;
      if (pc.signalingState === 'have-local-offer' && !peer.remoteDescSet && waited < ANSWER_TIMEOUT) return this._armRound(peer, peerPubkey, fsmActor, waited + CONNECT_TIMEOUT);
      this._doIceRestart(peer, peerPubkey, fsmActor);
    }, CONNECT_TIMEOUT);
    peer.roundTimer?.unref?.();
  }

  _armGatherWatch(peer, peerPubkey) {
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
      this._maybeConnect(peerPubkey);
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

        const own = this._targetBitrate || OPUS_BITRATE_LADDER[DEFAULT_AUDIO_QUALITY];
        p.encodings[0].maxBitrate = this._roomPolicy ? Math.min(own, this._roomPolicy.bitrateKbps * 1000) : own;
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
    if (!this._forwarded(peerPubkey)) this._setConnectionQuality(peerPubkey, 'poor');
    if (this.auth.pubkey < peerPubkey) {
      if (!peer.giveUpTimer) peer.giveUpTimer = setTimeout(() => {
        peer.giveUpTimer = null;
        if (this.peers.get(peerPubkey) !== peer || pc.connectionState === 'connected' || this._forwarded(peerPubkey)) return;
        this._closePeer(peerPubkey); this._scheduleReconnect(peerPubkey, ++peer.failCount);
      }, ANSWER_TIMEOUT);
      this._answerFailed(peer, peerPubkey);
      return;
    }
    peer.failCount++;
    this.links.escalate(peerPubkey, peer, {
      restart: () => this._restart(peer, peerPubkey, fsmActor),
      reconnect: () => { this._closePeer(peerPubkey); this._scheduleReconnect(peerPubkey, peer.failCount); },
      fail: (why) => this._emit('peer-error', { peerPubkey, stage: 'route', message: 'no direct connection could be made and nothing could carry the traffic: ' + why })
    });
  }

  _answerFailed(peer, peerPubkey) {
    if (!this.links.answerFailed(peerPubkey, peer)) return;
    this._publishSignal(peerPubkey, 'restart', null);
    if (!peer.rebuild) return;
    this._closePeer(peerPubkey);
    this._maybeConnect(peerPubkey);
  }

  _restart(peer, peerPubkey, fsmActor) {
    const pc = peer.pc;
    if (!restartsIce(pc)) {
      if (pc.connectionState === 'connected') return;
      this._closePeer(peerPubkey);
      this._scheduleReconnect(peerPubkey, peer.failCount);
      return;
    }
    fsmActor.send({ type: 'restart' });
    this._armRound(peer, peerPubkey, fsmActor);
    pc.createOffer({ iceRestart: true })
      .then(o => { o.sdp = this._mungeDtx(o.sdp); return pc.setLocalDescription(o).then(() => this._publishSignal(peerPubkey, 'offer', o)); })
      .catch(() => this._closePeer(peerPubkey));
  }

  _restartDirect(peerPubkey) {
    const peer = this.peers.get(peerPubkey);
    if (!peer) return this._maybeConnect(peerPubkey);
    if (this.auth.pubkey < peerPubkey) return this._publishSignal(peerPubkey, 'restart', null);
    return this._restart(peer, peerPubkey, peer.fsm);
  }

  _noteReflexive(pk, list) {
    if (JSON.stringify(this._reflexiveByPeer.get(pk)) === JSON.stringify(list)) return;
    this._reflexiveByPeer.set(pk, list);
    const peer = this.peers.get(pk); if (!peer) return;
    const found = this._reflexFor(pk);
    if (peer.remoteDescSet) for (const c of found) peer.pc.addIceCandidate(new RTCIceCandidate(c)).catch((e) => this._dbg('ice-add-fail', { peer: pk.slice(0, 6), err: String(e && e.message).slice(0, 80) }));
    else peer.bufferedCandidates.push(...found);
  }

  _handleSignal(event, heldAt) {
    const from = event.pubkey; if (from === this.auth.pubkey) return;
    let data; try { data = JSON.parse(event.content); } catch { return; }
    if (data?.enc !== SEALED_VOICE) { if (data?.type) this._emit('signal-refused', { peerPubkey: from }); return; }
    const opened = this.links.stay?.open(from, data);
    if (!opened) { this._dbg('signal-held', { peer: from.slice(0, 6) }); this.links.stay?.hold(from, event, heldAt); return; }
    data = opened;
    if (!data?.type) return;
    const since = typeof data.since === 'number' ? data.since : 0;
    if (data.peerSince && data.peerSince !== this._joinTs) return;
    if (since && since < (this.seen.get(from)?.since || 0)) return;
    if (Array.isArray(data.reflexive)) this._noteReflexive(from, data.reflexive.slice(0, 4));
    if (data.type === 'offer' && this._offers.stale(from, since, data.n)) { this._dbg('signal-drop', { peer: from.slice(0, 6), type: 'offer', why: 'stale-offer' }); return; }
    this._dbg('signal', { peer: from.slice(0, 6), type: data.type, known: this.peers.has(from), ageMs: Date.now() - event.created_at * 1000 });
    if (data.type === 'bye') {
      const held = this.peers.get(from);
      if (held && data.data?.fp && fingerprintOf(held.pc?.remoteDescription?.sdp) === data.data.fp) this._onPeerBye(from);
      return;
    }
    if (data.type === 'offer' && this.peers.has(from)) {
      const held = this.peers.get(from);
      const was = fingerprintOf(held.pc?.remoteDescription?.sdp);
      const now = fingerprintOf(data.data?.sdp);
      if (was && now && was !== now) {
        this._dbg('peer-replaced', { peer: from.slice(0, 6) });
        this._closePeer(from, { quiet: true, replacing: true });
      }
    }
    if (!this.peers.has(from)) {
      this._maybeConnect(from);
      if (data.type === 'restart') return;
    }
    const peer = this.peers.get(from); if (!peer) return;
    if (since) peer.since = Math.max(peer.since || 0, since);
    const pc = peer.pc; const fsmActor = peer.fsm;
    if (data.type === 'restart') { this.links.takeOffer(from, peer, data); if (this.auth.pubkey > from) this._restart(peer, from, fsmActor); return; }
    const addCands = (cands) => cands.filter((c) => this.links.routes.admits(from, c.candidate)).forEach(c => pc.addIceCandidate(new RTCIceCandidate(c)).catch((e) => this._dbg('ice-add-fail', { peer: from.slice(0, 6), err: String(e && e.message).slice(0, 80) })));
    const fits = (c) => candidateFits(c, pc.remoteDescription?.sdp);
    const drainBuf = () => { addCands(peer.bufferedCandidates.splice(0)); addCands(this._early.take(from, fits)); };
    const doAnswer = async () => {
      if (fsmActor.getSnapshot().can({ type: 'recv_offer' })) fsmActor.send({ type: 'recv_offer' });
      this.links.takeOffer(from, peer, data);
      await pc.setRemoteDescription(new RTCSessionDescription(this._remoteDescription(from, data.data)));
      peer.remoteDescSet = true; drainBuf();
      const hasAudioTx = pc.getTransceivers().some(t => t.receiver.track?.kind === 'audio');
      if (!hasAudioTx) pc.addTransceiver('audio', { direction: outStream(this) ? 'sendrecv' : 'recvonly' });
      const outS = outStream(this);
      if (outS) { const hasSender = pc.getTransceivers().some(t => t.receiver.track?.kind === 'audio' && (t.sender?.track || (peer.muzzled && t.direction === 'sendrecv'))); if (!hasSender) outS.getTracks().forEach(t => pc.addTrack(t, outS)); }
      if (this.cameraStream) { const vt = pc.getTransceivers().find(t => t.receiver.track.kind === 'video' && !t.stopped && !t.sender.track); if (vt) { vt.direction = 'sendrecv'; vt.sender.replaceTrack(this.cameraStream.getVideoTracks()[0]).catch(() => {}); } }
      const a = await pc.createAnswer(); a.sdp = this._mungeDtx(a.sdp); await pc.setLocalDescription(a); fsmActor.send({ type: 'sent_answer' }); this._publishSignal(from, 'answer', a, { re: ufragOf(data.data?.sdp) }); this._armGatherWatch(peer, from); this.forward?.sync();
    };
    if (data.type === 'offer') {
      if (peer.giveUpTimer) { clearTimeout(peer.giveUpTimer); peer.giveUpTimer = null; }
      const polite = this.auth.pubkey < from; const collision = pc.signalingState !== 'stable';
      if (collision && !polite) { this._dbg('signal-drop', { peer: from.slice(0, 6), type: 'offer', why: 'collision-impolite' }); return; }
      if (collision && polite) { pc.setLocalDescription({ type: 'rollback' }).then(doAnswer).catch((e) => this._dbg('rollback-fail', { peer: from.slice(0, 6), err: String(e && e.message).slice(0, 80) })); return; }
      doAnswer().catch((e) => this._dbg('answer-fail', { peer: from.slice(0, 6), err: String(e && e.message).slice(0, 80) }));
    } else if (data.type === 'answer' && pc.signalingState === 'have-local-offer') {
      if (data.re && data.re !== ufragOf(pc.localDescription?.sdp)) { this._dbg('signal-drop', { peer: from.slice(0, 6), type: 'answer', why: 'stale-answer' }); return; }
      pc.setRemoteDescription(new RTCSessionDescription(this._remoteDescription(from, data.data))).then(() => { peer.remoteDescSet = true; drainBuf(); }).catch((e) => this._dbg('answer-apply-fail', { peer: from.slice(0, 6), err: String(e && e.message).slice(0, 80) }));
    } else if (data.type === 'ice') {
      const cands = Array.isArray(data.data) ? data.data : [data.data];
      for (const c of cands) { if (peer.remoteDescSet && fits(c)) addCands([c]); else this._early.add(from, c); }
    }
  }

  _setConnectionQuality(peerPubkey, quality) {
    const shortId = 'nostr-' + peerPubkey.slice(0, 12);
    const p = this.participants.get(shortId);
    if (!p || p.connectionQuality === quality) return;
    p.connectionQuality = quality;
    this._emit('participants', { list: this.getParticipants() });
  }

  async _publishSignal(toPubkey, type, data, extra = type === 'offer' ? { n: Date.now(), ...this.links.offerFlags(toPubkey) } : type === 'restart' ? this.links.offerFlags(toPubkey) : {}) {
    if (!this.auth.pubkey || !this.roomId) return;
    this._dbg('pub', { peer: toPubkey.slice(0, 6), type, n: Array.isArray(data) ? data.length : 1 });
    const room = this.roomId;
    const tail = type + ':' + (type === 'ice' || type === 'restart' ? Date.now() : 'sdp');
    const reflexive = type === 'offer' || type === 'answer' ? this._reflexiveAddrs() : [];
    const sealed = this.links.stay?.seal(toPubkey, { type, data, since: this._joinTs, peerSince: this.seen.get(toPubkey)?.since || undefined, ...extra, ...(reflexive.length ? { reflexive } : {}) }, tail);
    if (!sealed) {
      if (type !== 'bye') this._emit('peer-error', { peerPubkey: toPubkey, stage: 'seal', message: 'nothing was sent: this signal could not be encrypted to the peer' });
      return;
    }
    const d = 'zellous-rtc:' + room + ':' + this.auth.pubkey + ':' + toPubkey + ':' + await sealed.slot;
    const expiration = String(Math.floor(Date.now() / 1000) + VOICE_SIGNAL_TTL_S);
    const signed = await this.auth.sign({ kind: 30078, created_at: replaceableTs(d), tags: [['d', d], ['p', toPubkey], ['r', room], ['expiration', expiration]], content: JSON.stringify(sealed.content) });
    this.pool.publish(signed);
  }

  _closePeer(peerPubkey, { quiet = false, replacing = false } = {}) {
    const peer = this.peers.get(peerPubkey); if (!peer) return;
    this._dbg('close-peer', { peer: peerPubkey.slice(0, 6), conn: peer.pc && peer.pc.connectionState, by: this._callers() });
    if (!quiet) { const fp = fingerprintOf(peer.pc?.localDescription?.sdp); if (fp) this._publishSignal(peerPubkey, 'bye', { fp }); }
    for (const name of ['iceTimer', 'disconnectTimer', 'roundTimer', 'giveUpTimer', 'offerTimer', 'gatherTimer']) if (peer[name]) clearTimeout(peer[name]);
    if (peer._stallInterval) clearInterval(peer._stallInterval);
    this.links.stopResend(peer);
    this.peers.delete(peerPubkey);
    this.links.unwire(peerPubkey, peer);
    try { peer.dc?.close(); } catch {}
    peer.tally?.closing();
    try { peer.pc?.close(); } catch {}
    this._releaseAudio(peerPubkey, peer, this.relayed.get(peerPubkey));
    try { peer.fsm?.stop?.(); } catch {}
    this._emit('peer-closed', { peerPubkey });
  }

  _onPeerBye(from) {
    this._dbg('bye', { peer: from.slice(0, 6) });
    this._closePeer(from, { quiet: true, replacing: true });
    if (this.auth.pubkey > from && this.pubkeyByShortId.has('nostr-' + from.slice(0, 12))) this._maybeConnect(from);
  }

  _attachRelayed(source, player) {
    const stream = player.stream || new MediaStream([player.track]);
    let entry = this.relayed.get(source);
    if (!entry) { entry = { audioEl: null }; this.relayed.set(source, entry); }
    entry.remoteStream = stream;
    this.onAudioTrack?.({ peerPubkey: source, track: player.track, stream, peer: entry });
    this._detachAnalyzer(source);
    this._attachAnalyzer(source, stream);
    this._applyPlaybackMute();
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

  debug() {
    const peers = [];
    for (const [pk, peer] of this.peers) peers.push({ pubkey: pk.slice(0, 12), fsmState: peer.fsm?.getSnapshot().value, iceState: peer.pc?.iceConnectionState, connState: peer.pc?.connectionState, candidates: peer.pendingCandidates.length, buffered: peer.bufferedCandidates.length });
    return { fsm: this.actor?.getSnapshot().value, peers, participants: this.getParticipants(), paths: this.links.paths(), mesh: this.links.mesh?.status() || null, forward: this.forward.status(), videoForward: this.videoForward.status(), retrySchedule: this.retrySchedule, outcomes: this.outcomes.snapshot() };
  }

  heal() {
    if (!this.roomId) return;
    const bad = { disconnected: 1, failed: 1, closed: 1 };
    for (const [pk, peer] of this.peers) if (bad[peer.pc?.connectionState]) { this._closePeer(pk); this._scheduleReconnect(pk, 0); }
  }

  _emit(t, d) { this.dispatchEvent(new CustomEvent(t, { detail: d })); }

  _callers() { return (new Error().stack.split('\n').slice(3, 6)).map((l) => { const m = /at (?:VoiceSession\.)?(\S+).*:(\d+):\d+\)?$/.exec(l.trim()); return m ? m[1] + ':' + m[2] : l.trim().slice(0, 20); }).join('<'); }

  _dbg(k, d = {}) { this.dispatchEvent(new CustomEvent('dbg', { detail: { k, ...d } })); }
}

export const createVoiceSession = (opts) => new VoiceSession(opts);
