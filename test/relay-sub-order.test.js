import { test } from 'node:test'
import assert from 'node:assert/strict'
import { WebSocketServer, WebSocket } from 'ws'
import { EphemeralRelay } from '../src/ephemeral-relay.js'
import { createRelayPool } from '../src/relay-pool.js'

const pause = (ms) => new Promise((r) => setTimeout(r, ms))
const until = async (fn) => { for (let i = 0; i < 100; i++) { if (fn()) return true; await pause(30) } return false }

test('sub-order: on a relay at its limit the voice rooms are held and a browsing subscription waits', async () => {
  const port = 20000 + Math.floor(Math.random() * 20000)
  const server = new EphemeralRelay({ WebSocketServer, port })
  const pool = createRelayPool({ relays: ['ws://127.0.0.1:' + port], WebSocketImpl: WebSocket, autoRotate: false })
  try {
    pool.connect()
    assert.ok(await until(() => pool.connectedCount() === 1))
    const relay = [...pool.relays.values()][0]
    relay.maxReqs = 4
    for (const id of ['policy-a', 'events-server-a', 'pages-a', 'nicks-a', 'voice-rooms-a', 'edges-voice-rooms-a']) pool.subscribe(id, [{ kinds: [30078], '#d': [id] }], () => {})
    for (const id of ['policy-a', 'voice-rooms-a', 'edges-voice-rooms-a']) assert.ok(relay.subIds.has(id), id + ' is held')
    assert.equal(relay.queue.length, 2)
    assert.ok(relay.queue.every((id) => /^(events-server|pages|nicks)-/.test(id)), relay.queue.join(' '))
  } finally {
    pool.disconnect()
    try { server.close() } catch {}
  }
})
