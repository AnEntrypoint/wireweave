import * as machine from './machine.js';
import { actorFor } from './machine.js';
import { replaceableTs } from './dtag.js';
import { fragment, Reassembler, MTU_DEFAULT } from './frame.js';
import { presenceMark, outOfOrder } from './presence-order.js';
import { SEALED_SIGNAL, sessionSeal } from './session-seal.js';
import { SEALED_VOICE } from './voice-seal.js';
import { STUN_SERVERS, ROUND_MS } from './direct.js';
import { createLinkage, KIND } from './linkage.js';
import { restartsIce } from './restart-ice.js';
import { createLinkOutcomes, allLinkOutcomes } from './link-outcomes.js';
import { predictPorts } from './port-predict.js';
import { ufragOf, candidateFits, heldFor, offerOrder } from './voice-negotiation.js';

let ICE_SERVERS = STUN_SERVERS;
export const setIceServers = (list) => { if (Array.isArray(list) && list.length) ICE_SERVERS = list; };
export const getIceServers = () => ICE_SERVERS.slice();

const PRESENCE_EXPIRY = 300000;
const HEARTBEAT = 30000;
export const PRESENCE_HELD_MAX = 1000;
const DISCONNECT_GRACE = 8000;
const ANSWER_TIMEOUT = 30000;
const CANDIDATE_BATCH_MS = 150;
const OFFER_RETRY_MS = 4000;
const OFFER_RETRIES = 5;
const ANSWER_WAIT_MS = 30000;
const DC_LABEL = 'wireweave-data';

const DC_LABEL_UNRELIABLE = 'wireweave-data-unreliable';
const UNRELIABLE_DC_OPTIONS = { ordered: false, maxRetransmits: 0 };

const deriveRoomId = async (namespace, room) => {
  const h = await crypto.subtle.digest('SHA-256', new TextEncoder().encode((namespace || 'default') + ':data:' + room));
  return 'wwdata' + Array.from(new Uint8Array(h)).map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 16);
};

const defaultCreatePeerConnection = (config) => new RTCPeerConnection(config);

export class DataSession extends EventTarget {
  constructor({ fsm, xstate = machine, relayPool, auth, namespace = '', dataChannelOptions = { ordered: true }, iceServers = null, createPeerConnection = defaultCreatePeerConnection, mtu = MTU_DEFAULT, fragmentStaleMs = 10000, maxReassemblyBytes, seal = null, claim = null, presenceFrom = null, forward = true, demand = { game: 32 }, portMapper, capacity }) {
    super();
    if (!fsm || !relayPool || !auth) throw new Error('DataSession: missing deps');
    this.fsm = fsm; this.xstate = xstate; this.pool = relayPool; this.auth = auth;
    this.namespace = namespace;
    this.outcomes = createLinkOutcomes({ also: allLinkOutcomes });
    this.dcOptions = dataChannelOptions;
    this.iceServers = iceServers || ICE_SERVERS;
    this.createPeerConnection = createPeerConnection;
    this.actor = null;
    this.room = ''; this.roomId = '';
    this.peers = new Map(); this.participants = new Map();
    this.heartbeat = null; this.joinTs = 0;
    this.sessionStart = 0; this.presenceSeen = new Map();
    this._early = heldFor(); this._offers = offerOrder();
    this.retrySchedule = {};
    this.displayName = '';
    this.seal = seal; this.sealers = new Set(); this.inbox = new Map(); this.claim = claim; this.presenceFrom = presenceFrom;

    this.mtu = mtu;
    this.fragmentStaleMs = fragmentStaleMs;
    this.maxReassemblyBytes = maxReassemblyBytes;
    this._nextMessageId = 0;
    this.identity = auth.privkey && auth.NT?.nip44 ? sessionSeal({ nostrTools: auth.NT, secretKey: auth.privkey, admits: () => true }) : null;
    this.opened = new Set(); this.reassemblers = new Map();
    this.links = createLinkage({
      auth, forward, demand, portMapper, capacity,
      servers: () => this.iceServers,
      connections: () => [...this.peers],
      onMessage: (from, kind, payload) => this._onMeshMessage(from, kind, payload),
      onPath: (path) => this._onPath(path),
      onNetworkChange: () => this.networkChanged(),
      onRestartDue: (pk) => this._restartDirect(pk)
    });
  }

  _initActor() {
    const machine = this.fsm.dataMachine;
    if (!machine) throw new Error('DataSession: fsm.dataMachine missing');
    this.actor = actorFor(this.xstate, machine);
    this.actor.subscribe((snap) => this.dispatchEvent(new CustomEvent('state', { detail: { value: snap.value } })));
    this.actor.start();
  }

  async connect(room, { displayName = 'Guest' } = {}) {
    if (!this.actor) this._initActor();
    if (!this.actor.getSnapshot().can({ type: 'connect' })) await this.disconnect();
    this.actor.send({ type: 'connect' });
    this.room = room;
    this.displayName = displayName;
    this.joinTs = Math.floor(Date.now() / 1000);
    this.sessionStart = Date.now();
    this.presenceSeen.clear(); this.sealers.clear(); this.inbox.clear();
    this._early?.clear(); this._offers?.clear();
    try {
      this.roomId = await deriveRoomId(this.namespace, room);
      this.participants.clear();
      this.participants.set('local', { identity: displayName, isLocal: true, connectionQuality: 'good' });
      this.actor.send({ type: 'connected' });
      this.links.open(this.roomId, { meshed: !this.seal && !this.claim && !this.presenceFrom && this._maybeConnect === DataSession.prototype._maybeConnect });
      this._subscribeSignals();
      this._subscribePresence();
      await this._publishPresence('join');
      this._startHeartbeat();
      this._emit('connected', { roomId: this.roomId, room });
    } catch (e) {
      this.actor.send({ type: 'fail' });
      this._emit('error', { message: 'connect failed: ' + e.message });
      throw e;
    }
  }

  async disconnect() {
    if (!this.actor || this.actor.getSnapshot().matches('idle')) return;
    if (!this.actor.getSnapshot().can({ type: 'disconnect' })) return;
    this.actor.send({ type: 'disconnect' });
    await this._publishPresence('leave');
    this._stopHeartbeat();
    for (const pk of Array.from(this.peers.keys())) this._closePeer(pk);
    this.peers.clear();
    for (const pk of Object.keys(this.retrySchedule)) this._cancelReconnect(pk);
    if (this.roomId) {
      this.pool.unsubscribe('data-presence-' + this.roomId);
      this.pool.unsubscribe('data-signals-' + this.roomId);
    }
    this.links.close();
    this.opened.clear(); this.reassemblers.clear();
    this.participants.clear();
    this.roomId = ''; this.room = '';
    this.actor.send({ type: 'done' });
    this._emit('disconnected', {});
  }

  send(peerPubkey, payload) {
    if (this.links.speaksMesh(peerPubkey)) {
      if (this.links.pathOf(peerPubkey).path === 'none') return false;
      const text = typeof payload === 'string';
      const bytes = text ? new TextEncoder().encode(payload) : ArrayBuffer.isView(payload) ? new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength) : new Uint8Array(payload);
      return this.links.mesh.send(peerPubkey, text ? KIND.TEXT : KIND.DATA, bytes);
    }
    const peer = this.peers.get(peerPubkey);
    if (!peer?.dc || peer.dc.readyState !== 'open') return false;
    try { peer.dc.send(payload); return true; } catch { return false; }
  }

  _reachable() {
    const keys = new Set(this.peers.keys());
    for (const pk of this.presenceSeen.keys()) if (this.links.speaksMesh(pk) && this.links.pathOf(pk).path !== 'none') keys.add(pk);
    return keys;
  }

  broadcast(payload) {
    let n = 0;
    for (const pk of this._reachable()) if (this.send(pk, payload)) n++;
    return n;
  }

  sendUnreliable(peerPubkey, payload) {
    const meshed = this.links.speaksMesh(peerPubkey);
    const peer = this.peers.get(peerPubkey);
    if (meshed ? this.links.pathOf(peerPubkey).path === 'none' : !peer?.dcUnreliable || peer.dcUnreliable.readyState !== 'open') return false;
    let frames;
    try { frames = fragment(payload, { messageId: this._nextMessageIdFor(), mtu: this.mtu }); }
    catch (e) { this._emit('error', { message: 'sendUnreliable fragment failed: ' + e.message }); return false; }
    if (meshed) return frames.map((f) => this.links.mesh.sendLossy(peerPubkey, KIND.LOSSY, new Uint8Array(f))).every(Boolean);
    try { for (const f of frames) peer.dcUnreliable.send(f); return true; }
    catch { return false; }
  }

  broadcastUnreliable(payload) {
    let frames;
    try { frames = fragment(payload, { messageId: this._nextMessageIdFor(), mtu: this.mtu }); }
    catch (e) { this._emit('error', { message: 'broadcastUnreliable fragment failed: ' + e.message }); return 0; }
    let n = 0;
    const meshed = [];
    for (const pk of this._reachable()) {
      if (this.links.speaksMesh(pk)) { meshed.push(pk); continue; }
      const channel = this.peers.get(pk)?.dcUnreliable;
      if (channel?.readyState !== 'open') continue;
      try { for (const f of frames) channel.send(f); n++; } catch {}
    }
    if (meshed.length) for (const f of frames) this.links.mesh.multicast(meshed, KIND.LOSSY, new Uint8Array(f));
    return n + meshed.length;
  }

  bufferedAmount(peerPubkey) {
    const peer = this.peers.get(peerPubkey);
    return this.links.speaksMesh(peerPubkey) ? (this.links.mesh?.pendingBytes(peerPubkey) || 0) : (peer?.dc?.bufferedAmount || 0);
  }

  peerPath(peerPubkey) { return this.links.pathOf(peerPubkey); }
  peerPaths() { return this.links.paths(); }
  hosts() { return this.links.hosts(); }
  setForwarding(on) { return this.links.setForwarding(on); }

  _opened(peerPubkey) {
    if (this.opened.has(peerPubkey)) return false;
    this.opened.add(peerPubkey);
    return true;
  }

  _onPath(path) {
    this._emit('peer-path', path);
    const pk = path.peerPubkey;
    if (!this.links.speaksMesh(pk)) return;
    if (path.path !== 'none' && this._opened(pk)) {
      for (const unreliable of [false, true]) this._emit('peer-open', { peerPubkey: pk, unreliable });
    } else if (path.path === 'none' && this.opened.delete(pk)) {
      for (const unreliable of [false, true]) this._emit('peer-close', { peerPubkey: pk, unreliable });
    }
  }

  _onMeshMessage(from, kind, payload) {
    if (kind === KIND.DATA) this._emit('data', { peerPubkey: from, data: payload.slice().buffer, unreliable: false });
    else if (kind === KIND.TEXT) this._emit('data', { peerPubkey: from, data: new TextDecoder().decode(payload), unreliable: false });
    else if (kind === KIND.LOSSY) {
      let reassembler = this.reassemblers.get(from);
      if (!reassembler) this.reassemblers.set(from, reassembler = new Reassembler({ staleMs: this.fragmentStaleMs, maxBytes: this.maxReassemblyBytes }));
      let out;
      try { out = reassembler.feed(payload.slice().buffer); } catch { return; }
      if (out) this._emit('data', { peerPubkey: from, data: out.buffer.byteLength === out.byteLength ? out.buffer : out.slice().buffer, unreliable: true });
    }
  }

  _nextMessageIdFor() {
    const id = this._nextMessageId;
    this._nextMessageId = (this._nextMessageId + 1) & 0xffff;
    return id;
  }

  getParticipants() { return Array.from(this.participants.values()); }
  linkOutcomes() { return this.outcomes.snapshot(); }
  getPeers() { return Array.from(this.peers.keys()); }

  async _publishPresence(action) {
    if (!this.auth.isLoggedIn() || !this.roomId) return;
    const signed = await this.auth.sign({
      kind: 30078, created_at: replaceableTs('wireweave-data:' + this.roomId),
      tags: [['d', 'wireweave-data:' + this.roomId], ['action', action], ['room', this.room], ['ns', this.namespace]],
      content: JSON.stringify({ action, name: this.displayName, room: this.room, ts: Date.now(), since: this.sessionStart, ...(this.seal ? { seals: 1 } : {}), ...this.links.presence(), ...(this.claim ? { claim: this.claim } : {}) })
    });
    this.pool.publish(signed);
  }

  _startHeartbeat() {
    this._stopHeartbeat();
    this.heartbeat = setInterval(() => {
      if (!this.actor?.getSnapshot().matches('connected')) return;
      if (this._prune()) this._emit('participants', { list: this.getParticipants() });
      this._publishPresence('heartbeat');
    }, HEARTBEAT);
  }
  _stopHeartbeat() { if (this.heartbeat) { clearInterval(this.heartbeat); this.heartbeat = null; } }

  _subscribePresence() {
    this.pool.subscribe('data-presence-' + this.roomId,
      [{ kinds: [30078], '#d': ['wireweave-data:' + this.roomId], ...(this.presenceFrom ? { authors: this.presenceFrom } : {}) }],
      (event) => this._onPresence(event));
  }

  _subscribeSignals() {
    this.pool.subscribe('data-signals-' + this.roomId,
      [{ kinds: [30078], '#p': [this.auth.pubkey], '#r': [this.roomId] }],
      (event) => this._handleSignal(event));
  }

  _onPresence(event) {
    if (event.pubkey === this.auth.pubkey) return;
    let data; try { data = JSON.parse(event.content); } catch { return; }
    if (Date.now() - (data.ts || 0) > PRESENCE_EXPIRY) return;
    if (this.seal && data.seals === 1) this.sealers.add(event.pubkey);
    const mark = presenceMark(event, data);
    const before = this.presenceSeen.get(event.pubkey);
    if (outOfOrder(before, mark)) return;
    if (this.links.mesh && before?.since && mark.since && mark.since !== before.since) { this.links.forget(event.pubkey); this._closePeer(event.pubkey); }
    if (data.action !== 'leave') this.links.learn(event.pubkey, data);
    this.presenceSeen.delete(event.pubkey);
    this.presenceSeen.set(event.pubkey, { ...mark, heard: Date.now() });
    const shortId = 'nostr-' + event.pubkey.slice(0, 12);
    if (data.action === 'leave') { this.participants.delete(shortId); this.links.forget(event.pubkey); this._closePeer(event.pubkey); }
    else if (!this.participants.has(shortId)) {
      this.participants.set(shortId, { identity: data.name || event.pubkey.slice(0, 8), isLocal: false, connectionQuality: 'connecting' });
      this._maybeConnect(event.pubkey);
    } else if (!this.peers.has(event.pubkey)) this._maybeConnect(event.pubkey);
    this._prune();
    this._emit('participants', { list: this.getParticipants() });
    for (const held of this.links.stay?.take(event.pubkey) || []) this._handleSignal(held.event);
  }

  _linked(pk) {
    const peer = this.peers.get(pk);
    return (!!peer && (peer.pc?.connectionState === 'connected' || peer.dc?.readyState === 'open')) || this.links.pathOf(pk).path !== 'none';
  }

  _forget(pk) {
    this.presenceSeen.delete(pk); this.sealers?.delete(pk); this.links.forget(pk);
    this._early?.forget(pk); this._offers?.forget(pk);
    if (this.retrySchedule) this._cancelReconnect(pk);
    if (this.peers.has(pk)) this._closePeer(pk);
    return this.participants.delete('nostr-' + pk.slice(0, 12));
  }

  _prune(now = Date.now()) {
    let left = false;
    for (const [pk, seen] of this.presenceSeen) {
      if (now - seen.heard <= PRESENCE_EXPIRY) break;
      if (!this._linked(pk)) left = this._forget(pk) || left;
    }
    for (const spare of [(pk) => !this.peers.has(pk), (pk) => !this._linked(pk)]) {
      if (this.presenceSeen.size <= PRESENCE_HELD_MAX) break;
      for (const pk of this.presenceSeen.keys()) {
        if (spare(pk)) left = this._forget(pk) || left;
        if (this.presenceSeen.size <= PRESENCE_HELD_MAX) break;
      }
    }
    return left;
  }

  _signalFailed(peerPubkey, stage) {
    return (error) => this._emit('peer-error', { peerPubkey, stage, message: String(error && error.message ? error.message : error) });
  }

  _maybeConnect(peerPubkey) {
    if (!peerPubkey || peerPubkey === this.auth.pubkey || this.peers.has(peerPubkey)) return;
    this.links.admit(peerPubkey);
    this._cancelReconnect(peerPubkey);
    const fsmActor = actorFor(this.xstate, this.fsm.peerMachine);
    fsmActor.subscribe((snap) => { const p = this.peers.get(peerPubkey); if (p) p.state = snap.value; });
    fsmActor.start();
    const peer = { pc: null, dc: null, dcUnreliable: null, reassembler: new Reassembler({ staleMs: this.fragmentStaleMs, maxBytes: this.maxReassemblyBytes }), pendingCandidates: [], iceTimer: null, disconnectTimer: null, giveUpTimer: null, failCount: 0, state: 'new', fsm: fsmActor, remoteDescSet: false };
    this.peers.set(peerPubkey, peer);
    const pc = this.createPeerConnection({ iceServers: this.links.routes.iceServers(peerPubkey), bundlePolicy: 'max-bundle', iceCandidatePoolSize: 4, iceTransportPolicy: 'all' });
    peer.pc = pc;
    predictPorts(pc);
    peer.tally = this.outcomes.attempt(peerPubkey, pc);
    const isOfferer = this.auth.pubkey > peerPubkey;
    this._wirePeer(peer, peerPubkey, fsmActor, isOfferer);
  }

  _wirePeer(peer, peerPubkey, fsmActor, isOfferer) {
    const pc = peer.pc;
    this.links.wire(peerPubkey, peer);
    this._armRound(peer, peerPubkey, fsmActor);
    pc.onicecandidate = (ev) => {
      if (!ev.candidate) return;
      peer.tally?.local(ev.candidate.candidate);
      const candidate = ev.candidate.toJSON();
      this.links.localCandidate(peerPubkey, peer, candidate, (list) => this._publishSignal(peerPubkey, 'ice', list));
      peer.pendingCandidates.push(candidate);
      if (!peer.iceTimer) peer.iceTimer = setTimeout(() => { peer.iceTimer = null; if (peer.pendingCandidates.length) this._publishSignal(peerPubkey, 'ice', peer.pendingCandidates.splice(0)); }, CANDIDATE_BATCH_MS);
    };
    pc.onicegatheringstatechange = () => {
      if (pc.iceGatheringState === 'complete') {
        if (peer.iceTimer) { clearTimeout(peer.iceTimer); peer.iceTimer = null; }
        if (peer.pendingCandidates.length) this._publishSignal(peerPubkey, 'ice', peer.pendingCandidates.splice(0));
      }
    };
    pc.onconnectionstatechange = () => {
      peer.tally?.state();
      if (this.peers.get(peerPubkey) !== peer) return;
      if (pc.connectionState === 'connected') {
        peer.failCount = 0; this._cancelReconnect(peerPubkey);
        if (fsmActor.getSnapshot().can({ type: 'recv_answer' })) fsmActor.send({ type: 'recv_answer' });
        if (peer.disconnectTimer) { clearTimeout(peer.disconnectTimer); peer.disconnectTimer = null; }
        if (peer.giveUpTimer) { clearTimeout(peer.giveUpTimer); peer.giveUpTimer = null; }
        if (peer.roundTimer) { clearTimeout(peer.roundTimer); peer.roundTimer = null; }
        this.links.connected(peerPubkey, peer);
      }
      if (pc.connectionState === 'disconnected') {
        fsmActor.send({ type: 'disconnect' });
        peer.disconnectTimer = setTimeout(() => this._doIceRestart(peer, peerPubkey, fsmActor), DISCONNECT_GRACE);
      }
      if (pc.connectionState === 'failed') this._doIceRestart(peer, peerPubkey, fsmActor);
      if (pc.connectionState === 'closed' && this.links.pathOf(peerPubkey).path !== 'forwarded') this._closePeer(peerPubkey);
    };
    if (isOfferer) {

      try {
        const dc = pc.createDataChannel(DC_LABEL, this.dcOptions);
        peer.dc = dc; this._wireDataChannel(dc, peer, peerPubkey, false);
      } catch {}
      try {
        const dcU = pc.createDataChannel(DC_LABEL_UNRELIABLE, UNRELIABLE_DC_OPTIONS);
        peer.dcUnreliable = dcU; this._wireDataChannel(dcU, peer, peerPubkey, true);
      } catch {}
    } else {
      pc.ondatachannel = (ev) => {
        if (ev.channel.label === DC_LABEL) { peer.dc = ev.channel; this._wireDataChannel(peer.dc, peer, peerPubkey, false); }
        else if (ev.channel.label === DC_LABEL_UNRELIABLE) { peer.dcUnreliable = ev.channel; this._wireDataChannel(peer.dcUnreliable, peer, peerPubkey, true); }
      };
    }
    if (isOfferer) {
      fsmActor.send({ type: 'offer' });
      const sendOffer = () => pc.createOffer().then(o => pc.setLocalDescription(o).then(() => this._publishSignal(peerPubkey, 'offer', pc.localDescription?.sdp ? { type: 'offer', sdp: pc.localDescription.sdp } : o))).catch(this._signalFailed(peerPubkey, 'offer'));
      sendOffer();
      let offerRetries = 0;
      const retryOffer = () => {
        peer.offerTimer = setTimeout(() => {
          if (this.peers.get(peerPubkey) !== peer || pc.signalingState !== 'have-local-offer' || offerRetries >= OFFER_RETRIES) return;
          offerRetries += 1;
          sendOffer();
          retryOffer();
        }, OFFER_RETRY_MS);
      };
      retryOffer();
    }
  }

  _wireDataChannel(dc, peer, peerPubkey, unreliable) {
    dc.binaryType = 'arraybuffer';
    dc.onopen = () => { if (!this.links.speaksMesh(peerPubkey)) this._emit('peer-open', { peerPubkey, unreliable }); };
    dc.onclose = () => { if (!this.links.speaksMesh(peerPubkey)) this._emit('peer-close', { peerPubkey, unreliable }); };
    dc.onerror = (e) => this._emit('peer-error', { peerPubkey, unreliable, error: e });
    if (!unreliable) {
      dc.onmessage = (e) => this._emit('data', { peerPubkey, data: e.data, unreliable: false });
      return;
    }

    dc.onmessage = (e) => {
      let payload;
      try { payload = e.data instanceof ArrayBuffer ? e.data : (e.data?.buffer ?? e.data); } catch { return; }
      let out;
      try { out = peer.reassembler.feed(payload); } catch { return; }
      if (out) this._emit('data', { peerPubkey, data: out.buffer.byteLength === out.byteLength ? out.buffer : out.slice().buffer, unreliable: true });
    };
  }

  _armRound(peer, peerPubkey, fsmActor, waited = ROUND_MS) {
    if (peer.roundTimer) clearTimeout(peer.roundTimer);
    peer.roundTimer = setTimeout(() => {
      peer.roundTimer = null;
      const pc = peer.pc;
      if (this.peers.get(peerPubkey) !== peer || pc.connectionState === 'connected') return;
      if (pc.signalingState === 'have-local-offer' && !peer.remoteDescSet && waited < ANSWER_WAIT_MS) return this._armRound(peer, peerPubkey, fsmActor, waited + ROUND_MS);
      this._doIceRestart(peer, peerPubkey, fsmActor);
    }, ROUND_MS);
    peer.roundTimer?.unref?.();
  }

  _doIceRestart(peer, peerPubkey, fsmActor) {
    const pc = peer.pc;
    if (peer.disconnectTimer) { clearTimeout(peer.disconnectTimer); peer.disconnectTimer = null; }
    if (this.auth.pubkey < peerPubkey) {
      if (!peer.giveUpTimer) peer.giveUpTimer = setTimeout(() => {
        peer.giveUpTimer = null;
        if (this.peers.get(peerPubkey) !== peer || pc.connectionState === 'connected' || this.links.pathOf(peerPubkey).path === 'forwarded') return;
        this._closePeer(peerPubkey); this._scheduleReconnect(peerPubkey, ++peer.failCount);
      }, ANSWER_WAIT_MS);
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
      .then(o => pc.setLocalDescription(o).then(() => this._publishSignal(peerPubkey, 'offer', o)))
      .catch(() => this._closePeer(peerPubkey));
  }

  _restartDirect(peerPubkey) {
    const peer = this.peers.get(peerPubkey);
    if (!peer) return this._maybeConnect(peerPubkey);
    if (this.auth.pubkey < peerPubkey) return this._publishSignal(peerPubkey, 'restart', null);
    return this._restart(peer, peerPubkey, peer.fsm);
  }

  networkChanged() {
    for (const peerPubkey of [...this.peers.keys()]) { this.links.routes.connected(peerPubkey); this._restartDirect(peerPubkey); }
  }

  _handleSignal(event) {
    const from = event.pubkey; if (from === this.auth.pubkey) return;
    let data; try { data = JSON.parse(event.content); } catch { return; }
    if (data?.enc === SEALED_SIGNAL || data?.enc === SEALED_VOICE) { this._openSignal(from, data, event); return; }
    if (data?.type) this._emit('signal-refused', { peerPubkey: from });
  }

  _openSignal(from, wrapper, event) {
    if (typeof wrapper.box !== 'string' || (this.seal && !this.seal.admits(from))) return;
    const session = this.sessionStart;
    const next = (this.inbox.get(from) || Promise.resolve()).then(async () => {
      let data;
      if (wrapper.enc === SEALED_VOICE) {
        data = this.links.stay?.open(from, wrapper);
        if (!data) { this.links.stay?.hold(from, event); return; }
      } else {
        const opener = this.seal || this.identity;
        if (!opener) return;
        data = JSON.parse(await opener.open(from, wrapper.box));
        this.sealers.add(from);
      }
      if (this.sessionStart !== session || !data?.type) return;
      this._applySignal(from, data);
    }).catch(() => {}).finally(() => { if (this.inbox.get(from) === next) this.inbox.delete(from); });
    this.inbox.set(from, next);
  }

  _applySignal(from, data) {
    if (data.peerSince && data.peerSince !== this.sessionStart) return;
    if (data.since && data.since < (this.presenceSeen.get(from)?.since || 0)) return;
    if (data.type === 'offer' && (this._offers ||= offerOrder()).stale(from, data.since || 0, data.n)) return;
    if (!this.peers.has(from)) this._maybeConnect(from);
    const peer = this.peers.get(from); if (!peer) return;
    const pc = peer.pc; const fsmActor = peer.fsm;
    if (data.type === 'restart') { this.links.takeOffer(from, peer, data); if (this.auth.pubkey > from) this._restart(peer, from, fsmActor); return; }
    const addCands = (cands) => cands.filter(c => this.links.routes.admits(from, c.candidate)).forEach(c => pc.addIceCandidate(new RTCIceCandidate(c)).catch(this._signalFailed(from, 'candidate')));
    const early = (this._early ||= heldFor());
    const fits = (c) => candidateFits(c, pc.remoteDescription?.sdp);
    const drainBuf = () => { addCands(early.take(from, fits)); };
    const doAnswer = async () => {
      if (fsmActor.getSnapshot().can({ type: 'recv_offer' })) fsmActor.send({ type: 'recv_offer' });
      this.links.takeOffer(from, peer, data);
      await pc.setRemoteDescription(new RTCSessionDescription(this.links.routes.description(from, data.data)));
      peer.remoteDescSet = true; drainBuf();
      const a = await pc.createAnswer(); await pc.setLocalDescription(a);
      fsmActor.send({ type: 'sent_answer' });
      this._publishSignal(from, 'answer', a, { re: ufragOf(data.data?.sdp) });
    };
    if (data.type === 'offer') {
      if (peer.giveUpTimer) { clearTimeout(peer.giveUpTimer); peer.giveUpTimer = null; }
      const polite = this.auth.pubkey < from; const collision = pc.signalingState !== 'stable';
      if (collision && !polite) return;
      if (collision && polite) { pc.setLocalDescription({ type: 'rollback' }).then(doAnswer).catch(this._signalFailed(from, 'rollback')); return; }
      doAnswer().catch(this._signalFailed(from, 'answer'));
    } else if (data.type === 'answer' && pc.signalingState === 'have-local-offer') {
      if (data.re && data.re !== ufragOf(pc.localDescription?.sdp)) return;
      pc.setRemoteDescription(new RTCSessionDescription(this.links.routes.description(from, data.data))).then(() => { peer.remoteDescSet = true; drainBuf(); }).catch(this._signalFailed(from, 'remote-answer'));
    } else if (data.type === 'ice') {
      const cands = Array.isArray(data.data) ? data.data : [data.data];
      for (const c of cands) { if (peer.remoteDescSet && fits(c)) addCands([c]); else early.add(from, c); }
    }
  }

  async _publishSignal(toPubkey, type, data, extra = type === 'offer' ? { n: Date.now(), ...this.links.offerFlags(toPubkey) } : type === 'restart' ? this.links.offerFlags(toPubkey) : {}) {
    if (!this.auth.pubkey || !this.roomId) return;
    const roomId = this.roomId;
    const body = { type, data, since: this.sessionStart, peerSince: this.presenceSeen.get(toPubkey)?.since || undefined, ...extra };
    const stamp = type === 'ice' || type === 'restart' ? Date.now() : 'sdp';
    const stay = this.links.stay;
    const identity = this.seal && (this.sealers.has(toPubkey) || !stay?.seals(toPubkey)) ? this.seal : stay?.seals(toPubkey) ? null : this.identity;
    let box;
    let slot;
    if (identity) {
      box = { v: 1, enc: SEALED_SIGNAL, box: await identity.seal(toPubkey, JSON.stringify(body)) };
      slot = await identity.slot(toPubkey, type + ':' + stamp);
    } else {
      const sealed = stay?.seal(toPubkey, body, type + ':' + stamp);
      if (!sealed) return this._emit('peer-error', { peerPubkey: toPubkey, stage: 'seal', message: 'nothing was sent: this signal could not be encrypted to the peer' });
      box = sealed.content;
      slot = await sealed.slot;
    }
    const d = 'wireweave-data-rtc:' + roomId + ':' + this.auth.pubkey + ':' + toPubkey + ':' + slot;
    const signed = await this.auth.sign({ kind: 30078, created_at: replaceableTs(d), tags: [['d', d], ['p', toPubkey], ['r', roomId]], content: JSON.stringify(box) });
    this.pool.publish(signed);
  }

  _closePeer(peerPubkey) {
    const peer = this.peers.get(peerPubkey); if (!peer) return;
    if (peer.iceTimer) clearTimeout(peer.iceTimer);
    if (peer.disconnectTimer) clearTimeout(peer.disconnectTimer);
    if (peer.giveUpTimer) clearTimeout(peer.giveUpTimer);
    if (peer.offerTimer) clearTimeout(peer.offerTimer);
    if (peer.roundTimer) clearTimeout(peer.roundTimer);
    this.links.stopResend(peer);
    this.links.unwire(peerPubkey, peer);
    try { peer.dc?.close(); } catch {}
    try { peer.dcUnreliable?.close(); } catch {}
    peer.tally?.closing();
    try { peer.pc?.close(); } catch {}
    this.peers.delete(peerPubkey);
    this._emit('peer-closed', { peerPubkey });
  }

  _cancelReconnect(pk) { const e = this.retrySchedule[pk]; if (e) { clearTimeout(e.timer); delete this.retrySchedule[pk]; } }

  _scheduleReconnect(pk, attempt) {
    const a = attempt || 0; if (a >= 6) return;
    this._cancelReconnect(pk);
    const timer = setTimeout(() => {
      delete this.retrySchedule[pk];
      if (!this.peers.has(pk) && this.roomId) this._maybeConnect(pk);
    }, Math.min(2 ** a * 2000, 30000));
    this.retrySchedule[pk] = { attempt: a, timer };
  }

  debug() {
    const peers = [];
    for (const [pk, peer] of this.peers) {
      peers.push({
        pubkey: pk.slice(0, 12),
        fsmState: peer.fsm?.getSnapshot().value,
        connState: peer.pc?.connectionState,
        dcState: peer.dc?.readyState || null,
        dcUnreliableState: peer.dcUnreliable?.readyState || null,
        pendingFragmentSets: peer.reassembler?.pendingCount() ?? 0,
        candidates: peer.pendingCandidates.length
      });
    }
    return { paths: this.links.paths(), mesh: this.links.mesh?.status() || null, fsm: this.actor?.getSnapshot().value, room: this.room, roomId: this.roomId, peers, participants: this.getParticipants(), retrySchedule: Object.keys(this.retrySchedule), outcomes: this.outcomes.snapshot() };
  }

  _emit(t, d) { this.dispatchEvent(new CustomEvent(t, { detail: d })); }
}

export const createDataSession = (opts) => new DataSession(opts);
