import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as NT from 'nostr-tools';
import { VoiceSession, setIceServers, getIceServers } from '../src/voice.js';
import { createVoiceForward, FORWARD_OVERLAP_MS } from '../src/voice-forward.js';
import { createVideoForward, VIDEO_MTU } from '../src/voice-video-forward.js';
import { createFSM } from '../src/fsm.js';
import { KIND } from '../src/linkage.js';
import { STUN_SERVERS } from '../src/direct.js';
import { VOICE_SETTINGS } from '../src/voice-settings.js';

const person = () => NT.getPublicKey(NT.generateSecretKey());

test('there is no hub: no hub methods, machine, settings or relay-only choice', () => {
  const names = Object.getOwnPropertyNames(VoiceSession.prototype);
  assert.deepEqual(names.filter((n) => /sfu|hub|relayAll|forceRelay|setCarry$/i.test(n)), []);
  assert.equal(createFSM().sfuMachine, undefined);
  assert.deepEqual(VOICE_SETTINGS.filter((s) => /^hub/.test(s.key)), []);
});

test('the default servers are STUN only, and no TURN server is in the first configuration even when one is set', () => {
  assert.deepEqual(getIceServers(), STUN_SERVERS);
  setIceServers([...STUN_SERVERS, { urls: 'turn:turn.example:3478', username: 'u', credential: 'c' }]);
  const configs = [];
  const pc = { connectionState: 'new', addTransceiver() {}, createDataChannel: () => ({}), createOffer: () => new Promise(() => {}) };
  const me = 'f'.repeat(64);
  const session = new VoiceSession({ auth: { pubkey: me }, relayPool: {}, fsm: createFSM(), mediaDevices: {}, portMapper: null, createPeerConnection: (config) => { configs.push(config); return pc; } });
  try {
    session._maybeConnect('1'.repeat(64));
    assert.equal(configs.length, 1);
    assert.equal(configs[0].iceTransportPolicy, 'all');
    assert.ok(!JSON.stringify(configs[0].iceServers).includes('turn:'));
  } finally {
    session._closePeer('1'.repeat(64), { quiet: true });
    setIceServers(STUN_SERVERS);
  }
});

const sender = (track) => ({ track, replaced: [], replaceTrack(next) { this.track = next; this.replaced.push(next); return Promise.resolve(); } });

const world = () => {
  const them = person();
  const mic = { kind: 'audio', id: 'mic' };
  const out = sender(mic);
  const frames = [];
  const encoders = [];
  const decoded = [];
  const attached = [];
  const dropped = [];
  let path = 'direct';
  let at = 1000;
  let packets = 0;
  const pc = {
    connectionState: 'connected',
    getTransceivers: () => [{ receiver: { track: { kind: 'audio' } }, sender: out }],
    getStats: async () => new Map([['in', { type: 'inbound-rtp', kind: 'audio', packetsReceived: packets }]]),
  };
  const peer = { pc, arrived: {}, fsm: {}, muzzled: false };
  const session = {
    peers: new Map([[them, peer]]), pubkeyByShortId: new Map([['nostr-' + them.slice(0, 12), them]]), muted: false,
    links: { mesh: { pathOf: () => ({ path }), multicast: (listeners, kind, payload) => frames.push({ listeners, kind, payload }) } },
    clipsPlaying: () => 0, _outTrack: () => mic, _admits: () => true, _dbg() {}, _setConnectionQuality() {}, _applyPlaybackMute() {},
    _attachRelayed: (pk) => attached.push(pk), _dropRelayed: (pk) => dropped.push(pk), _directAudio: () => {},
  };
  const codec = {
    encode: (track, onPacket) => { const e = { track, onPacket, stopped: false, stop() { this.stopped = true; } }; encoders.push(e); return e; },
    decode: () => ({ track: {}, push: (data, stamp) => decoded.push({ data: [...data], stamp }), stop() {} }),
  };
  const forward = createVoiceForward(session, { codec, now: () => at });
  return { them, mic, out, frames, encoders, decoded, attached, dropped, session, peer, forward, setPath: (p) => { path = p; }, pass: (ms) => { at += ms; }, arrive: () => { packets += 50; } };
};

test('a forwarded peer is sent mesh voice frames and an empty RTP sender, until the pair is direct again', () => {
  const w = world();
  w.forward.sync();
  assert.equal(w.encoders.length, 0);
  assert.equal(w.out.track, w.mic);

  w.setPath('forwarded');
  w.forward.sync();
  assert.equal(w.out.track, null);
  w.encoders[0].onPacket(Uint8Array.of(7, 8), 123);
  assert.equal(w.frames.length, 1);
  assert.equal(w.frames[0].kind, KIND.VOICE);
  assert.deepEqual(w.frames[0].listeners, [w.them]);
  assert.equal(new DataView(w.frames[0].payload.buffer).getFloat64(0), 123);
  assert.deepEqual([...w.frames[0].payload.slice(8)], [7, 8]);

  w.setPath('direct');
  w.forward.sync();
  assert.equal(w.out.track, w.mic);
  w.encoders[0].onPacket(Uint8Array.of(9), 124);
  assert.equal(w.frames.length, 2, 'frames overlap the returning RTP');
  w.pass(FORWARD_OVERLAP_MS);
  w.forward.sync();
  assert.equal(w.encoders[0].stopped, true);
  w.encoders[0].onPacket(Uint8Array.of(9), 125);
  assert.equal(w.frames.length, 2);
});

test('received frames play until the direct audio delivers, and late frames do not bring them back', async () => {
  const w = world();
  w.setPath('forwarded');
  w.forward.sync();
  const payload = new Uint8Array(10);
  new DataView(payload.buffer).setFloat64(0, 55);
  payload.set([1, 2], 8);
  w.forward.receive(w.them, payload);
  assert.deepEqual(w.attached, [w.them]);
  assert.deepEqual(w.decoded, [{ data: [1, 2], stamp: 55 }]);

  w.setPath('direct');
  await w.forward.check();
  await w.forward.check();
  assert.deepEqual(w.dropped, [], 'silent RTP does not end the forwarded source');
  w.arrive();
  await w.forward.check();
  w.arrive();
  await w.forward.check();
  assert.deepEqual(w.dropped, [w.them]);
  w.forward.receive(w.them, payload);
  assert.equal(w.forward.hears(w.them), false);
});

test('a forwarded peer is sent the camera over the mesh, and a lost frame is answered by asking for a key frame', () => {
  const them = person();
  const camera = { kind: 'video' };
  const frames = [];
  const asked = [];
  const shown = [];
  const hidden = [];
  const decoded = [];
  const demands = [];
  let onChunk = null;
  let keys = 0;
  let path = 'direct';
  const session = {
    peers: new Map(), pubkeyByShortId: new Map([['nostr-' + them.slice(0, 12), them]]), screenSharing: false,
    audioSettings: new VoiceSession({ auth: { pubkey: 'f'.repeat(64) }, relayPool: {}, fsm: createFSM(), mediaDevices: {}, portMapper: null }).audioSettings,
    cameraStream: { getVideoTracks: () => [camera] },
    links: { mesh: { pathOf: () => ({ path }), multicast: (listeners, kind, payload) => frames.push({ listeners, kind, payload }) }, setDemand: (d) => demands.push(d) },
    _admits: () => true, _may: () => true, _dbg() {}, _sendJSON: (pk, obj) => asked.push(obj.type),
    _showCarriedVideo: (pk) => shown.push(pk), _hideCarriedVideo: (pk) => hidden.push(pk),
  };
  const codec = {
    encode: (track, chunk) => { onChunk = chunk; return { keyframe: () => { keys += 1; }, stop() {} }; },
    decode: () => ({ track: {}, push: (data, key, stamp) => decoded.push({ length: data.length, key, stamp }), stop() {} }),
  };
  const video = createVideoForward(session, { codec });
  video.sync();
  assert.equal(onChunk, null, 'nothing is encoded for a direct pair');
  path = 'forwarded';
  video.sync();
  assert.equal(keys, 1);
  assert.ok(demands.at(-1).bulk > 0, 'the planner is told video is being sent');
  onChunk(new Uint8Array(30000).fill(7), true, 5);
  assert.equal(frames.length, 3, 'a large frame is cut into datagrams');
  assert.ok(frames.every((f) => f.kind === KIND.VIDEO && f.payload.length <= VIDEO_MTU));
  onChunk(Uint8Array.of(1), false, 6);
  onChunk(Uint8Array.of(2), false, 7);
  onChunk(Uint8Array.of(3), false, 8);
  const sent = frames.map((f) => f.payload);
  for (const part of [...sent.slice(0, 4), sent[5]]) video.receive(them, part);
  assert.deepEqual(shown, [them]);
  assert.deepEqual(decoded, [{ length: 30000, key: true, stamp: 5 }, { length: 1, key: false, stamp: 6 }], 'the frame after a gap is not decoded');
  assert.deepEqual(asked, ['video-key']);
  video.drop(them);
  assert.deepEqual(hidden, [them]);
});
