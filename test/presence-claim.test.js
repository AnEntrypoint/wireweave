import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as nostrTools from 'nostr-tools'
import { WebSocketServer } from 'ws'
import { EphemeralRelay } from '../src/ephemeral-relay.js'
import { TerminalGuest } from '../src/terminal-guest.js'
import { readPresenceClaim } from '../src/presence-claim.js'

const pause = (ms) => new Promise((r) => setTimeout(r, ms))
const until = async (fn) => { for (let i = 0; i < 150; i++) { if (fn()) return true; await pause(30) } return false }
const NEXT = { connect: 'connecting', connected: 'connected', fail: 'idle', disconnect: 'disconnecting', done: 'idle' }
const actor = () => { let state = 'idle'; return { subscribe() {}, start() {}, send: (e) => { state = NEXT[e.type] || state }, getSnapshot: () => ({ can: () => true, value: state, matches: (s) => s === state }) } }
const pair = () => { const secret = nostrTools.generateSecretKey(); return { secret, key: nostrTools.getPublicKey(secret) } }

test('presence-claim: a guest says in presence, to the host alone, that it holds a pass', async () => {
  const port = 20000 + Math.floor(Math.random() * 20000)
  const relay = new EphemeralRelay({ WebSocketServer, port })
  const host = pair()
  const user = pair()
  const delegation = { host: host.key, session: 'ab'.repeat(32), server: user.key + ':s', cap: 'terminal', exp: Math.floor(Date.now() / 1000) + 3600, relays: ['ws://127.0.0.1:' + port] }
  const guest = new TerminalGuest({ delegation, nostrTools, xstate: { createActor: actor }, fsm: { dataMachine: {}, peerMachine: {} }, sign: async (template) => nostrTools.finalizeEvent(template, user.secret) })
  try {
    await guest.join()
    assert.ok(await until(() => guest.pool.connectedCount() === 1 && guest.data.roomId))
    for (let i = 0; i < 40; i++) guest.pool.publish(nostrTools.finalizeEvent({ kind: 30078, created_at: Math.floor(Date.now() / 1000), tags: [['d', 'wireweave-data:' + guest.data.roomId]], content: JSON.stringify({ action: 'join', name: 'x', ts: Date.now() }) }, pair().secret))
    await pause(1200)
    assert.ok(relay.events.length >= 40, 'the relay holds what strangers sent')
    assert.deepEqual([...guest.data.participants.keys()].filter((k) => k.startsWith('nostr-')), [], 'what strangers left in the room is not taken in')
    const room = 'wireweave-data:'
    const said = () => relay.events.find((e) => e.tags.some((t) => t[0] === 'd' && t[1].startsWith(room)) && e.pubkey === guest.auth.pubkey)
    assert.ok(await until(said), 'the guest announced itself')
    const presence = said()
    const content = JSON.parse(presence.content)
    assert.ok(content.claim, 'presence carries a claim')
    assert.ok(!presence.content.includes(user.key), 'relays do not learn whose pass it is')
    const asked = { nostrTools, secretKey: host.secret, from: presence.pubkey, claim: content.claim, session: delegation.session }
    const pass = readPresenceClaim(asked)
    assert.equal(pass?.pubkey, user.key)
    assert.equal(readPresenceClaim({ ...asked, from: pair().key }), null, 'moved to another key')
    assert.equal(readPresenceClaim({ ...asked, secretKey: pair().secret }), null, 'read by another host')
    assert.equal(readPresenceClaim({ ...asked, session: 'cd'.repeat(32) }), null, 'shown to another share')
    assert.equal(readPresenceClaim({ ...asked, now: Date.now() + 13 * 3600 * 1000 }), null, 'after the pass ran out')
    console.log('presence content with a claim: ' + presence.content.length + ' bytes, claim ' + JSON.stringify(content.claim).length)
  } finally {
    guest.leave()
    await pause(100)
    try { relay.close() } catch {}
  }
})
