import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as nostrTools from 'nostr-tools'
import { WebSocketServer, WebSocket } from 'ws'
import { EphemeralRelay } from '../src/ephemeral-relay.js'
import { createRelayPool } from '../src/relay-pool.js'
import { createAuth } from '../src/auth.js'
import { createDataSession } from '../src/data.js'
import { sessionSeal } from '../src/session-seal.js'

const ADDRESS = '203.0.113.77'
const pause = (ms) => new Promise((r) => setTimeout(r, ms))
const until = async (fn) => { for (let i = 0; i < 150; i++) { if (fn()) return true; await pause(30) } return false }

globalThis.RTCSessionDescription = class { constructor(v) { Object.assign(this, v) } }
globalThis.RTCIceCandidate = class { constructor(v) { Object.assign(this, v) } }
class FakePeer {
  constructor(log) { this.log = log; this.signalingState = 'stable'; log.made += 1 }
  createDataChannel() { return { close() {} } }
  async createOffer() { return { type: 'offer', sdp: 'o=- 1 IN IP4 ' + ADDRESS + ' a=ice-pwd:secretpassword' } }
  async createAnswer() { return { type: 'answer', sdp: 'a=ice-pwd:secretanswer' } }
  async setLocalDescription(d) {
    this.signalingState = d.type === 'offer' ? 'have-local-offer' : 'stable'
    setTimeout(() => this.onicecandidate?.({ candidate: { toJSON: () => ({ candidate: 'candidate:1 1 udp 1 ' + ADDRESS + ' 5000 typ host' }) } }), 20)
  }
  async setRemoteDescription(d) { this.log.remote.push(d.type); this.signalingState = d.type === 'offer' ? 'have-remote-offer' : 'stable' }
  async addIceCandidate(c) { this.log.candidates.push(c.candidate) }
  restartIce() {}
  close() {}
}
const actor = () => ({ subscribe() {}, start() {}, send() {}, getSnapshot: () => ({ can: () => true, value: 'x', matches: () => true }) })
const xstate = { createActor: actor }
const fsm = { dataMachine: {}, peerMachine: {} }

async function world() {
  const port = 20000 + Math.floor(Math.random() * 20000)
  const server = new EphemeralRelay({ WebSocketServer, port })
  const sessions = []
  const side = async ({ seals, admits = () => true, room = 'r' } = {}) => {
    const auth = createAuth({ nostrTools })
    auth.generateKey()
    const pool = createRelayPool({ relays: ['ws://127.0.0.1:' + port], WebSocketImpl: WebSocket, autoRotate: false, verifyEvent: nostrTools.verifyEvent })
    pool.connect()
    await until(() => pool.connectedCount() === 1)
    const log = { made: 0, remote: [], candidates: [], refused: 0, published: [] }
    const send = pool.publish.bind(pool)
    pool.publish = (event) => { log.published.push(event); return send(event) }
    const data = createDataSession({ fsm, xstate, relayPool: pool, auth, namespace: 't', createPeerConnection: () => new FakePeer(log), seal: seals ? sessionSeal({ nostrTools, secretKey: auth.privkey, admits }) : null })
    data.addEventListener('signal-refused', () => { log.refused += 1 })
    const it = { auth, pool, data, log, join: () => data.connect(room, { displayName: 'p' }) }
    sessions.push(it)
    return it
  }
  const close = async () => { for (const s of sessions) { await s.data.disconnect().catch(() => {}); s.data._stopHeartbeat(); s.pool.disconnect() } try { server.close() } catch {} }
  return { server, side, close }
}
const connected = (a, b) => until(() => a.log.remote.length && b.log.remote.length && a.log.candidates.length && b.log.candidates.length)
const signalsOf = (side) => side.log.published.filter((e) => e.tags.some((t) => t[0] === 'p'))

test('seal-clear: between two sealing sessions a relay holds no address, no password and no kind of signal', async () => {
  const w = await world()
  try {
    const a = await w.side({ seals: true }); const b = await w.side({ seals: true })
    await a.join(); await b.join()
    assert.ok(await connected(a, b), 'offer, answer and candidates arrive')
    const held = JSON.stringify(w.server.events)
    assert.ok(!held.includes(ADDRESS) && !held.includes('secretpassword') && !held.includes('secretanswer') && !held.includes('candidate'))
    for (const e of [...signalsOf(a), ...signalsOf(b)]) assert.ok(!/:(offer|answer|ice):/.test(e.tags.find((t) => t[0] === 'd')[1]))
  } finally { await w.close() }
})

test('seal-mixed: a session made with a seal and one made without connect, and no relay holds an address in the clear', async () => {
  for (const first of [true, false]) {
    const w = await world()
    try {
      const a = await w.side({ seals: first }); const b = await w.side({ seals: !first })
      await a.join(); await b.join()
      assert.ok(await connected(a, b))
      const held = JSON.stringify(w.server.events)
      assert.ok(!held.includes(ADDRESS) && !held.includes('secretpassword') && !held.includes('secretanswer'))
    } finally { await w.close() }
  }
})

test('seal-downgrade: after a peer said it seals, no plain signal of its key is taken and none is sent to it', async () => {
  const w = await world()
  try {
    const a = await w.side({ seals: true }); const b = await w.side({ seals: true })
    await a.join(); await b.join()
    assert.ok(await connected(a, b))
    const before = a.log.remote.length + a.log.candidates.length
    const plain = await b.auth.sign({ kind: 30078, created_at: Math.floor(Date.now() / 1000) + 1, tags: [['d', 'x'], ['p', a.auth.pubkey], ['r', a.data.roomId]], content: JSON.stringify({ type: 'ice', data: [{ candidate: 'planted' }] }) })
    b.pool.publish(plain)
    assert.ok(await until(() => a.log.refused === 1), 'refused')
    assert.equal(a.log.remote.length + a.log.candidates.length, before)
    await a.data._publishSignal(b.auth.pubkey, 'ice', [{ candidate: ADDRESS }])
    assert.ok(!signalsOf(a).at(-1).content.includes(ADDRESS))
  } finally { await w.close() }
})

test('seal-stranger: what a peer that is not admitted sends, or a box made for another key, creates nothing', async () => {
  const w = await world()
  try {
    const a = await w.side({ seals: true, admits: () => false }); const s = await w.side({ seals: true })
    await a.data.connect('r', { displayName: 'p' })
    const send = async (box) => a.data._handleSignal(await s.auth.sign({ kind: 30078, created_at: 1, tags: [], content: JSON.stringify({ v: 1, enc: 'nip44', box }) }))
    const real = sessionSeal({ nostrTools, secretKey: s.auth.privkey, admits: () => true })
    await send(await real.seal(a.auth.pubkey, JSON.stringify({ type: 'offer', data: {} })))
    await pause(100)
    assert.equal(a.log.made, 0)
    a.data.seal.admits = () => true
    const other = await w.side({ seals: false })
    await send(await real.seal(other.auth.pubkey, JSON.stringify({ type: 'offer', data: {} })))
    await send('nonsense')
    await pause(100)
    assert.equal(a.log.made, 0)
    await send(await real.seal(a.auth.pubkey, JSON.stringify({ type: 'offer', data: { type: 'offer', sdp: 'x' } })))
    assert.ok(await until(() => a.log.made === 1 && a.log.remote.length === 1))
  } finally { await w.close() }
})
