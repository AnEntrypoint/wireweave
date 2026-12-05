import { test } from 'node:test'
import assert from 'node:assert/strict'
import { WebSocketServer, WebSocket } from 'ws'
import { generateSecretKey, getPublicKey, finalizeEvent, verifyEvent } from 'nostr-tools'
import { EphemeralRelay } from '../src/ephemeral-relay.js'
import { createRelayPool } from '../src/relay-pool.js'
import { readAll } from '../src/policy/paging.js'

const pause = (ms) => new Promise((r) => setTimeout(r, ms))
const until = async (fn) => { for (let i = 0; i < 150; i++) { if (fn()) return true; await pause(30) } return false }
const key = generateSecretKey()
const author = getPublicKey(key)
const record = (at, name) => finalizeEvent({ kind: 30078, created_at: at, tags: [['d', 'zellous-x:' + name]], content: '' }, key)

test('paging-relays: a relay with a long list is read to its end while another answers with older records', async () => {
  const now = Math.floor(Date.now() / 1000)
  const long = Array.from({ length: 450 }, (_, i) => record(now - 1000 - i, 'long' + i))
  const old = [record(now - 900000, 'old')]
  const ports = [0, 1].map(() => 20000 + Math.floor(Math.random() * 20000))
  const relays = ports.map((port) => new EphemeralRelay({ WebSocketServer, port }))
  relays[0].events.push(...long)
  relays[1].events.push(...old)
  const pool = createRelayPool({ relays: ports.map((p) => 'ws://127.0.0.1:' + p), WebSocketImpl: WebSocket, autoRotate: false, verifyEvent })
  try {
    pool.connect()
    assert.ok(await until(() => pool.connectedCount() === 2))
    const got = await readAll(pool, { kinds: [30078], authors: [author], limit: 100 })
    assert.equal(got.length, 451)
  } finally {
    pool.disconnect()
    for (const relay of relays) try { relay.close() } catch {}
  }
})
