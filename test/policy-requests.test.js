import { test } from 'node:test'
import assert from 'node:assert/strict'
import { WebSocketServer, WebSocket } from 'ws'
import { generateSecretKey, getPublicKey, finalizeEvent, verifyEvent } from 'nostr-tools'
import { EphemeralRelay } from '../src/ephemeral-relay.js'
import { createRelayPool } from '../src/relay-pool.js'
import { createPolicyStore } from '../src/policy/store.js'
import { dtag } from '../src/dtag.js'

const pause = (ms) => new Promise((r) => setTimeout(r, ms))
const until = async (fn) => { for (let i = 0; i < 150; i++) { if (fn()) return true; await pause(30) } return false }

// A relay that answers each filter of a request by itself, so a record two filters match is sent twice.
class PerFilterRelay extends EphemeralRelay {
  _query(wanted) { return wanted.flatMap((f) => super._query([f])) }
}

const person = () => { const key = generateSecretKey(); return { key, pubkey: getPublicKey(key) } }
const owner = person()
const mod = person()
const target = person()
const former = person()
const server = owner.pubkey + ':requests'
let clock = Math.floor(Date.now() / 1000) - 5000
const record = (who, tags, content, at = ++clock) => finalizeEvent({ kind: 30078, created_at: at, tags, content: JSON.stringify(content) }, who.key)
const scoped = (who, d, content, at) => record(who, [['d', d], ['s', server]], content, at)

const run = async (events, body) => {
  const port = 20000 + Math.floor(Math.random() * 20000)
  const relay = new PerFilterRelay({ WebSocketServer, port })
  relay.events.push(...events)
  const sent = []
  class Heard extends WebSocket {
    constructor(...args) { super(...args); this.on('message', (raw) => { const m = JSON.parse(String(raw)); if (m[0] === 'EVENT') sent.push({ sub: m[1], event: m[2] }) }) }
  }
  const pool = createRelayPool({ relays: ['ws://127.0.0.1:' + port], WebSocketImpl: Heard, autoRotate: false, verifyEvent })
  const policy = createPolicyStore({ relayPool: pool })
  try {
    pool.connect()
    assert.ok(await until(() => pool.connectedCount() === 1))
    policy.subscribe(server, 'test')
    await body({ policy, sent, relay, pool })
  } finally {
    policy.unsubscribe(server, 'test')
    pool.disconnect()
    try { relay.close() } catch {}
  }
}

const member = scoped(owner, dtag('member', server, mod.pubkey), { roles: ['moderator'] })
// As older clients wrote it: no 's' tag, so only the question about everything the owner wrote can return it.
const untagged = record(owner, [['d', dtag('ban', server, target.pubkey)]], { action: 'ban', pubkey: target.pubkey })
const byMod = scoped(mod, dtag('timeout', server, former.pubkey), { action: 'timeout', pubkey: former.pubkey, until: Date.now() + 3600000 })

test('policy-wide: a record only the question about all the owner wrote returns still arrives', async () => {
  await run([member, untagged], async ({ policy }) => {
    assert.ok(await until(() => policy.events(server).some((e) => e.id === untagged.id)))
    assert.ok(policy.state(server).banned.has(target.pubkey))
  })
})

test('policy-resend: learning of staff asks about them without asking about the owner again', async () => {
  await run([member, untagged, byMod], async ({ policy, sent }) => {
    assert.ok(await until(() => policy.events(server).some((e) => e.id === byMod.id)), 'the record of the staff member arrives')
    await pause(300)
    const live = sent.filter((m) => !m.sub.startsWith('policy-page'))
    for (const event of [member, untagged]) assert.equal(new Set(live.filter((m) => m.event.id === event.id).map((m) => m.sub)).size, 1)
    // The untagged record matches one filter and the tagged one two: once per matching filter, never once more per change.
    assert.equal(live.filter((m) => m.event.id === untagged.id).length, 1)
    assert.equal(live.filter((m) => m.event.id === member.id).length, 2)
    assert.equal(live.filter((m) => m.event.id === byMod.id).length, 1)
  })
})

test('policy-requests: no question about staff repeats a question about the owner, and a change leaves the owner request as it was', async () => {
  const { requests } = await import('../src/policy/store.js')
  const { resolve } = await import('../src/policy/resolve.js')
  const before = requests(server, null)
  const after = requests(server, resolve({ events: [member, scoped(owner, dtag('rules', server), { screening: true })], server, verify: () => true }))
  assert.deepEqual(after.owner, before.owner)
  assert.equal(before.others.length, 0)
  assert.ok(after.others.length > 0)
  for (const filter of after.others) assert.ok(!filter.authors.includes(owner.pubkey))
})
