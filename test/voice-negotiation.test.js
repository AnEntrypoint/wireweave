import { test } from 'node:test'
import assert from 'node:assert/strict'
import { VoiceSession } from '../src/voice.js'

globalThis.RTCIceCandidate = class { constructor(c) { Object.assign(this, c) } }
globalThis.RTCSessionDescription = class { constructor(d) { Object.assign(this, d) } }

const me = '1'.repeat(64)
const them = '9'.repeat(64)
const sdp = (u) => 'v=0\r\na=ice-ufrag:' + u + '\r\na=fingerprint:sha-256 AA\r\n'
const cand = (u, n) => ({ candidate: 'candidate:' + n + ' 1 udp 1 10.0.0.1 ' + n + ' typ host', usernameFragment: u })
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
    _publishSignal: (...a) => published.push(a), _mungeDtx: (s) => s, _mungeRemote: (d) => d, _armGatherWatch() {},
    _maybeConnect(pk) { if (!base.peers.has(pk)) base.peers.set(pk, { pc, fsm, bufferedCandidates: [], pendingCandidates: [], remoteDescSet: false }) },
    _closePeer(pk) { base.peers.delete(pk) }
  })
  if (known) base.participants.set('nostr-' + them.slice(0, 12), {})
  const signal = (type, data, extra = {}) => base._handleSignal({ pubkey: them, created_at: Math.floor(Date.now() / 1000), content: JSON.stringify({ type, data, since: 5, ...extra }) })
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

test('negotiation: an offer from someone whose presence has not arrived is answered once it does', async () => {
  const { base, pc, signal, published } = session({ known: false })
  Object.assign(base, { _sfuMaybeElect() {}, _sfuElect() {}, _noteRoomQuality() {}, _emit() {}, getParticipants: () => [], _sfuShouldHaveConnectionTo: () => false })
  signal('offer', offer('early'), { n: 1 }); await settle()
  assert.equal(pc.remoteDescription, null)
  base._maybeConnect = ((connect) => (pk, force) => { if (force) connect(pk) })(base._maybeConnect)
  base._onPresence({ pubkey: them, created_at: Math.floor(Date.now() / 1000), content: JSON.stringify({ action: 'join', ts: Date.now(), since: 5 }) }); await settle()
  assert.ok(published.some(([, type]) => type === 'answer'))
})

const connecting = (pubkey, other) => {
  const closed = []
  const published = []
  const pc = { connectionState: 'connecting', restartIce() {}, addTransceiver() {}, createDataChannel: () => ({}), createOffer: async () => ({ type: 'offer', sdp: sdp('a') }), setLocalDescription: async () => {} }
  const fsm = { getSnapshot: () => ({ can: () => false, matches: () => false, value: 'new' }), send() {}, subscribe() {}, start() {} }
  const base = new VoiceSession({ auth: { pubkey }, relayPool: {}, xstate: { createActor: () => fsm }, fsm: {}, mediaDevices: {}, createPeerConnection: () => pc })
  Object.assign(base, { _may: () => true, _publishSignal: (...a) => published.push(a), _closePeer: (pk) => { closed.push(pk); base.peers.delete(pk) }, _scheduleReconnect() {}, _setConnectionQuality() {}, _callers: () => '', _ensureDataChannel() {}, _armGatherWatch() {}, _armOfferRetry() {}, _mungeDtx: (s) => s })
  base._maybeConnect(other, true)
  return { base, pc, closed, published }
}

test('negotiation: the answering side does not close a connection that is still being set up after 8 s', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { closed } = connecting(me, them)
  t.mock.timers.tick(20000)
  assert.deepEqual(closed, [])
  t.mock.timers.tick(11000)
  assert.deepEqual(closed, [them])
})

test('negotiation: candidates gathered together are one signal', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { pc, published } = connecting(me, them)
  for (let i = 1; i <= 8; i++) pc.onicecandidate({ candidate: { toJSON: () => cand('a', i) } })
  t.mock.timers.tick(200)
  assert.equal(published.filter(([, type]) => type === 'ice').length, 1)
})

test('negotiation: an offer that has no answer yet is not restarted after 8 s', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { pc, closed, base } = connecting(them, me)
  const restarted = []
  base._doIceRestart = () => restarted.push(1)
  pc.signalingState = 'have-local-offer'
  t.mock.timers.tick(8000)
  t.mock.timers.tick(12000)
  assert.equal(restarted.length, 0)
  t.mock.timers.tick(11000)
  assert.equal(restarted.length, 1)
  assert.deepEqual(closed, [])
})
