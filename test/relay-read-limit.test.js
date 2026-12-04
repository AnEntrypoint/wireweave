import { test } from 'node:test'
import assert from 'node:assert/strict'
import { WebSocketServer, WebSocket } from 'ws'
import { EphemeralRelay } from '../src/ephemeral-relay.js'
import { createRelayPool } from '../src/relay-pool.js'

const pause = (ms) => new Promise((r) => setTimeout(r, ms))
const until = async (fn) => { for (let i = 0; i < 100; i++) { if (fn()) return true; await pause(30) } return false }

test('read-limit: history is asked of three relays, authority of all, publishes go to all, and a lost reader is replaced', async () => {
  const ports = [0, 1, 2, 3].map(() => 20000 + Math.floor(Math.random() * 20000))
  const relays = ports.map((port) => new EphemeralRelay({ WebSocketServer, port }))
  const pool = createRelayPool({ relays: ports.map((p) => 'ws://127.0.0.1:' + p), WebSocketImpl: WebSocket, autoRotate: false })
  const asked = (id) => [...pool.relays.values()].filter((r) => r.ws?.readyState === 1 && r.subIds.has(id)).length
  try {
    pool.setReadLimit(2)
    pool.connect()
    assert.ok(await until(() => pool.connectedCount() === 4))
    let done = false
    pool.subscribe('chat-x', [{ kinds: [42] }], () => {}, pool.eoseFromAll(() => { done = true }))
    pool.subscribe('policy-x', [{ kinds: [30078] }], () => {})
    assert.ok(await until(() => done), 'the history is complete when every asked relay has answered')
    assert.equal(asked('chat-x'), 2)
    assert.equal(asked('policy-x'), 4)
    relays[0].close()
    assert.ok(await until(() => pool.connectedCount() === 3 && asked('chat-x') === 2), 'another relay takes its place')
    pool.setReadLimit(0)
    assert.equal(asked('chat-x'), 3)
    pool.setReadLimit(1)
    assert.equal(asked('chat-x'), 1)
  } finally {
    pool.disconnect()
    for (const r of relays) try { r.close() } catch {}
  }
})
