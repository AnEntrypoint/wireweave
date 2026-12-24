import { test } from 'node:test'
import assert from 'node:assert/strict'
import { VoiceSession } from '../src/voice.js'
import { SEALED_VOICE } from '../src/voice-seal.js'

globalThis.RTCIceCandidate = class { constructor(c) { Object.assign(this, c) } }
globalThis.RTCSessionDescription = class { constructor(d) { Object.assign(this, d) } }

const me = '1'.repeat(64)
const them = '9'.repeat(64)
const sdp = (u) => 'v=0\r\na=ice-ufrag:' + u + '\r\na=fingerprint:sha-256 AA\r\n'
const cand = (u, n) => ({ candidate: 'candidate:' + n + ' 1 udp 1 10.0.0.1 ' + n + ' typ host', usernameFragment: u })
const sealing = { stay: { open: (from, wrapper) => wrapper.body, hold() {}, take: () => [], seal: () => null, learn() {}, forget() {} }, mesh: null, routes: { admits: () => true, description: (pk, d) => d, iceServers: () => [] }, admit() {}, learn() {}, wire() {}, unwire() {}, forget() {}, takeOffer() {}, answerFailed: () => false, offerFlags: () => ({}), localCandidate() {}, stopResend() {}, connected() {} }
const sealed = (body) => JSON.stringify({ v: 1, enc: SEALED_VOICE, box: 'x', body })
const settle = () => new Promise((r) => setTimeout(r, 20))

const fakePc = () => {
  const pc = {
    signalingState: 'stable', remoteDescription: null, localDescription: null, added: [], refused: [], answers: [],
    async setRemoteDescription(d) { await null; pc.remoteDescription = d; pc.signalingState = d.type === 'offer' ? 'have-remote-offer' : 'stable' },
    async setLocalDescription(d) { pc.localDescription = d; pc.signalingState = d.type === 'offer' ? 'have-local-offer' : 'stable' },
    async createAnswer() { return { type: 'answer', sdp: sdp('mine') } },
    async addIceCandidate(c) {
      if (c.usernameFragment && !pc.remoteDescription?.sdp.includes('a=ice-ufrag:' + c.usernameFragment)) { pc.refused.push(c.usernameFragment); throw new Error('No media section matched the ICE usernameFragment') }
      pc.added.push(c.usernameFragment)
    },
    getTransceivers: () => [{ receiver: { track: { kind: 'audio' } } }], getSenders: () => [], addTransceiver() {}
  }
  return pc
}

const session = ({ known = true } = {}) => {
  const published = []
  const pc = fakePc()
  const fsm = { getSnapshot: () => ({ can: () => false, matches: () => false }), send() {} }
  const base = new VoiceSession({ auth: { pubkey: me }, relayPool: {}, xstate: {}, fsm: {}, mediaDevices: {} })
  Object.assign(base, {
    links: sealing,
    _publishSignal: (...a) => published.push(a), _mungeDtx: (s) => s, _armGatherWatch() {},
    _maybeConnect(pk) { if (!base.peers.has(pk)) base.peers.set(pk, { pc, fsm, bufferedCandidates: [], pendingCandidates: [], remoteDescSet: false }) },
    _closePeer(pk) { base.peers.delete(pk) }
  })
  if (known) base.participants.set('nostr-' + them.slice(0, 12), {})
  const signal = (type, data, extra = {}) => base._handleSignal({ pubkey: them, created_at: Math.floor(Date.now() / 1000), content: sealed({ type, data, since: 5, ...extra }) })
  return { base, pc, signal, published }
}
const offer = (u) => ({ type: 'offer', sdp: sdp(u) })

test('negotiation: candidates that arrive ahead of their offer are kept for it, none refused', async () => {
  const { pc, signal } = session()
  signal('offer', offer('first'), { n: 1 }); await settle()
  signal('ice', [cand('second', 1), cand('second', 2)])
  signal('offer', offer('second'), { n: 2 }); await settle()
  signal('ice', [cand('second', 3)]); await settle()
  assert.deepEqual(pc.refused, [])
  assert.deepEqual(pc.added, ['second', 'second', 'second'])
})

test('negotiation: an offer older than the one applied is dropped', async () => {
  const { pc, signal } = session()
  signal('offer', offer('new'), { n: 20 }); await settle()
  signal('offer', offer('old'), { n: 10 }); await settle()
  assert.ok(pc.remoteDescription.sdp.includes('a=ice-ufrag:new'))
})

test('negotiation: an answer to an earlier offer is not applied to this one', async () => {
  const { base, pc, signal } = session()
  base._maybeConnect(them)
  await pc.setLocalDescription({ type: 'offer', sdp: sdp('now') })
  signal('answer', { type: 'answer', sdp: sdp('x') }, { re: 'before' }); await settle()
  assert.equal(pc.remoteDescription, null)
  signal('answer', { type: 'answer', sdp: sdp('y') }, { re: 'now' }); await settle()
  assert.ok(pc.remoteDescription.sdp.includes('a=ice-ufrag:y'))
})

const connecting = (pubkey, other) => {
  const closed = []
  const published = []
  const pc = { connectionState: 'connecting', restartIce() {}, addTransceiver() {}, createDataChannel: () => ({}), createOffer: async () => ({ type: 'offer', sdp: sdp('a') }), setLocalDescription: async () => {} }
  const fsm = { getSnapshot: () => ({ can: () => false, matches: () => false, value: 'new' }), send() {}, subscribe() {}, start() {} }
  const base = new VoiceSession({ auth: { pubkey }, relayPool: {}, xstate: { createActor: () => fsm }, fsm: {}, mediaDevices: {}, createPeerConnection: () => pc })
  Object.assign(base, { links: sealing, _may: () => true, _publishSignal: (...a) => published.push(a), _closePeer: (pk) => { closed.push(pk); base.peers.delete(pk) }, _scheduleReconnect() {}, _setConnectionQuality() {}, _callers: () => '', _ensureDataChannel() {}, _armGatherWatch() {}, _armOfferRetry() {}, _mungeDtx: (s) => s })
  base._maybeConnect(other)
  return { base, pc, closed, published }
}

test('negotiation: the answering side does not close a connection that is still being set up', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { closed } = connecting(me, them)
  t.mock.timers.tick(15000)
  t.mock.timers.tick(29000)
  assert.deepEqual(closed, [])
  t.mock.timers.tick(2000)
  assert.deepEqual(closed, [them])
})

test('negotiation: candidates gathered together are one signal', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { pc, published } = connecting(me, them)
  for (let i = 1; i <= 8; i++) pc.onicecandidate({ candidate: { toJSON: () => cand('a', i) } })
  t.mock.timers.tick(200)
  assert.equal(published.filter(([, type]) => type === 'ice').length, 1)
})

test('negotiation: an offer that has no answer yet is not restarted after one round', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { pc, closed, base } = connecting(them, me)
  const restarted = []
  base._doIceRestart = () => restarted.push(1)
  pc.signalingState = 'have-local-offer'
  t.mock.timers.tick(15000)
  assert.equal(restarted.length, 0)
  t.mock.timers.tick(15000)
  assert.equal(restarted.length, 1)
  assert.deepEqual(closed, [])
})
