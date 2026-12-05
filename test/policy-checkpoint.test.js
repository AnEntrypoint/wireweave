import { test } from 'node:test'
import assert from 'node:assert/strict'
import { WebSocketServer, WebSocket } from 'ws'
import { generateSecretKey, getPublicKey, finalizeEvent, verifyEvent } from 'nostr-tools'
import { EphemeralRelay } from '../src/ephemeral-relay.js'
import { createRelayPool } from '../src/relay-pool.js'
import { createPolicyStore } from '../src/policy/store.js'
import { dtag } from '../src/dtag.js'

const pause = (ms) => new Promise((r) => setTimeout(r, ms))
const until = async (fn) => { for (let i = 0; i < 300; i++) { if (fn()) return true; await pause(30) } return false }
const person = () => { const key = generateSecretKey(); return { key, pubkey: getPublicKey(key) } }
const owner = person()
const early = person()
const late = person()
const server = owner.pubkey + ':checkpoint'
const now = Math.floor(Date.now() / 1000)
const record = (tags, content, at) => finalizeEvent({ kind: 30078, created_at: at, tags, content: JSON.stringify(content) }, owner.key)
// As older clients wrote it, without 's', and buried under hundreds of the owner's other records.
const untaggedBan = (who, at) => record([['d', dtag('ban', server, who.pubkey)]], { action: 'ban', pubkey: who.pubkey }, at)
const noise = () => Array.from({ length: 420 }, (_, i) => record([['d', 'zellous-rtc:room:' + i]], {}, now - 10 * 86400 - i))
const buried = untaggedBan(early, now - 40 * 86400)
const filler = noise()

const memory = () => { const kept = new Map(); return { kept, getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => kept.set(k, String(v)), removeItem: (k) => kept.delete(k) } }

const start = async (relayEvents) => {
  const relays = relayEvents.map((events) => { const port = 20000 + Math.floor(Math.random() * 20000); const relay = new EphemeralRelay({ WebSocketServer, port }); relay.events.push(...events); return { relay, url: 'ws://127.0.0.1:' + port } })
  return relays
}

const join = async (relays, storage, body) => {
  let received = 0
  const asked = []
  class Heard extends WebSocket {
    constructor(...args) {
      super(...args)
      this.on('message', (raw) => { if (JSON.parse(String(raw))[0] === 'EVENT') received++ })
      const send = this.send.bind(this)
      this.send = (text) => { const m = JSON.parse(text); if (m[0] === 'REQ') asked.push(m); return send(text) }
    }
  }
  const pool = createRelayPool({ relays: relays.map((r) => r.url), WebSocketImpl: Heard, autoRotate: false, verifyEvent })
  const policy = createPolicyStore({ relayPool: pool, storage })
  try {
    pool.connect()
    assert.ok(await until(() => pool.connectedCount() === relays.length))
    policy.subscribe(server, 'test')
    await body({ policy, asked, received: () => received })
  } finally {
    policy.unsubscribe(server, 'test')
    pool.disconnect()
  }
}

const readThrough = (storage, relays) => () => { const kept = JSON.parse([...storage.kept.values()][0] || '{}'); return relays.every((r) => kept.relays?.[r.url]) }

test('checkpoint-later: a second join reads little and still knows a ban only the first full read could return', async () => {
  const relays = await start([[buried, ...filler]])
  const storage = memory()
  try {
    let first = 0
    await join(relays, storage, async ({ policy, received }) => {
      assert.ok(await until(() => policy.state(server).banned.has(early.pubkey)), 'the first join reads down to the buried ban')
      assert.ok(await until(readThrough(storage, relays)), 'the read is kept')
      first = received()
    })
    const newer = untaggedBan(late, now)
    relays[0].relay.events.push(newer)
    await join(relays, storage, async ({ policy, received }) => {
      assert.ok(policy.state(server) && await until(() => policy.state(server).banned.has(late.pubkey)), 'a ban written since arrives')
      assert.ok(policy.state(server).banned.has(early.pubkey), 'the buried ban is known')
      await pause(1500)
      assert.ok(first > 400 && received() < 20, 'first ' + first + ', later ' + received())
    })
  } finally { for (const r of relays) try { r.relay.close() } catch {} }
})

test('checkpoint-relay: a relay not read through yet is read from the beginning, and no request carries a start date then', async () => {
  const relays = await start([filler, [buried, ...filler.slice(0, 150)]])
  const storage = memory()
  try {
    await join([relays[0]], storage, async () => { assert.ok(await until(readThrough(storage, [relays[0]]))) })
    await join(relays, storage, async ({ policy, asked }) => {
      assert.ok(await until(() => policy.state(server).banned.has(early.pubkey)), 'the ban only the new relay holds arrives')
      assert.ok(asked.filter((m) => m[1].startsWith('policy-') && !m[1].startsWith('policy-page')).every((m) => m.slice(2).every((f) => !f.since)))
      assert.ok(await until(readThrough(storage, relays)))
    })
  } finally { for (const r of relays) try { r.relay.close() } catch {} }
})

test('checkpoint-forged: a kept copy with a record that no longer verifies is not used', async () => {
  const relays = await start([[buried, ...filler]])
  const storage = memory()
  try {
    await join(relays, storage, async () => { assert.ok(await until(readThrough(storage, relays))) })
    const [key, text] = [...storage.kept][0]
    const kept = JSON.parse(text)
    kept.events = [{ ...kept.events[0], content: '{}' }]
    storage.kept.set(key, JSON.stringify(kept))
    await join(relays, storage, async ({ policy, received }) => {
      assert.ok(await until(() => policy.state(server).banned.has(early.pubkey)))
      assert.ok(await until(() => received() > 400), 'read again in full')
    })
  } finally { for (const r of relays) try { r.relay.close() } catch {} }
})
