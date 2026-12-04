import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as nostrTools from 'nostr-tools'
import { TerminalGuest } from './terminal-guest.js'
import { readDelegation, shares } from './capabilities/delegation.js'
import { readWatchers } from './capabilities/guest.js'
import { readPairAnswer } from './capabilities/pairing.js'
import { parentOf } from './capabilities/lineage.js'
import { HEADER_BYTES, Reassembler, encodeHeader } from './frame.js'
import { plainText } from './terminal-filter.js'
import { resolve } from './policy/resolve.js'
import { dtag } from './dtag.js'

const NOW = 1800000000000
const SECONDS = NOW / 1000
const HOST = 'a'.repeat(64)
const person = () => {
  const secret = nostrTools.generateSecretKey()
  return { secret, pubkey: nostrTools.getPublicKey(secret) }
}

function rng(seed) {
  let state = seed >>> 0 || 1
  return (below) => {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    return (state >>> 0) % Math.max(1, below)
  }
}

function guest() {
  const g = new TerminalGuest({ delegation: { host: HOST, cap: 'terminal', session: 'b'.repeat(64) }, nostrTools, sign: async (e) => e })
  const seen = { output: [], views: [], sizes: [] }
  g.addEventListener('output', (e) => seen.output.push(Buffer.from(e.detail.bytes).toString()))
  g.addEventListener('view', (e) => seen.views.push(e.detail))
  g.addEventListener('size', (e) => seen.sizes.push(e.detail))
  g.state = 'connecting'
  const frame = (data) => g._frame({ peerPubkey: HOST, data })
  const send = (type, body = '') => frame(new Uint8Array(Buffer.concat([Buffer.from([type]), Buffer.from(body)])).buffer)
  return { g, seen, frame, send }
}

test('atk-guest-text: a text message from the host is not read as a number of bytes to allocate', async () => {
  const t = guest()
  const before = process.memoryUsage().arrayBuffers
  for (const text of ['1000000000', '7', 'x', '']) await t.frame(text)
  assert.ok(process.memoryUsage().arrayBuffers - before < 1e8, String(process.memoryUsage().arrayBuffers - before))
  assert.deepEqual([t.seen.output, t.seen.views], [[], []])
})

test('atk-guest-contain: a person given typing types only into a contained program or one whose sharer confirmed the danger', async () => {
  const held = { active: true, kind: 'bwrap', witnessed: true, shell: true, dangerConfirmed: false }
  const cases = [[held, true], [{ ...held, kind: 'docker' }, true], [{ ...held, kind: 'firejail' }, false], [{ ...held, witnessed: false }, false], [{ ...held, active: false, kind: null, witnessed: false, dangerConfirmed: true }, true], [{ active: false, kind: null, witnessed: false, shell: false, dangerConfirmed: true }, true], [{ active: false, kind: null, witnessed: false, shell: false, dangerConfirmed: false }, false], [{ ...held, kind: 'firejail', witnessed: false, dangerConfirmed: true }, false], [undefined, false]]
  for (const [sandbox, may] of cases) {
    const t = guest()
    await t.send(8, JSON.stringify({ watchers: [], you: { scope: 'input', until: SECONDS + 60 }, state: 'full', reason: '', ...(sandbox ? { sandbox } : {}) }))
    assert.equal(t.g.canType, may, JSON.stringify(sandbox))
    if (!may) assert.equal(t.g.input('x'), false)
  }
})

test('atk-guest-watchers: a watcher list built to break the reader is read or refused without throwing', async () => {
  const t = guest()
  const trap = { toString: 1, valueOf: 1 }
  const view = { watchers: [{ pubkey: [HOST], scope: 'view' }, { pubkey: trap, scope: 'view' }, null, 7, { pubkey: HOST, scope: 'view' }], you: { scope: 'view', until: trap }, reason: trap, state: trap, sandbox: [] }
  await t.send(8, JSON.stringify(view))
  assert.equal(t.seen.views.length, 1)
  assert.deepEqual(t.seen.views[0].watchers, [{ pubkey: HOST, scope: 'view' }])
  assert.equal(t.seen.views[0].reason, '')
})

test('atk-guest-frames: random frames from a hostile host never throw or reach the screen unfiltered', async () => {
  const random = rng(41)
  const t = guest()
  const pieces = ['{', '}', '[', ']', '"', ':', ',', 'watchers', 'you', 'scope', 'view', 'input', 'reason', '\u001b]52;c;eA==\u0007', '\u001b[6n', 'nonce', 'session', 'null', '1e999', '{"toString":1}']
  for (let i = 0; i < 3000; i++) {
    const body = Array.from({ length: random(12) }, () => pieces[random(pieces.length)]).join('')
    const type = random(10) === 7 ? 0 : random(12)
    await t.send(type === 7 || type === 3 ? 8 : type, body)
    if (random(4) === 0) await t.send(4, Buffer.alloc(random(12), 255))
  }
  assert.doesNotMatch(t.seen.output.join(''), /\x1b\]52|\x1b\[6n/)
  for (const size of t.seen.sizes) assert.ok(size.cols >= 1 && size.cols <= 500 && size.rows >= 1 && size.rows <= 200)
})

test('atk-guest-challenges: a host cannot keep a guest signing', async () => {
  const t = guest()
  let signed = 0
  t.g.auth = { pubkey: 'e'.repeat(64), sign: async (event) => { signed += 1; return event } }
  for (let i = 0; i < 500; i++) await t.send(9, JSON.stringify({ session: 'b'.repeat(64), nonce: 'f'.repeat(32) }))
  assert.ok(signed >= 1 && signed <= 3, String(signed))
})

test('atk-delegation: delegation, pairing answer and thread events built to break the readers are refused', async () => {
  const owner = person()
  const server = owner.pubkey + ':srv'
  const session = 'c'.repeat(64)
  const sign = (d, content, tags = []) => nostrTools.finalizeEvent({ kind: 30078, created_at: SECONDS, tags: [['d', d], ['r', session], ['s', server], ...tags], content: typeof content === 'string' ? content : JSON.stringify(content) }, owner.secret)
  const good = { v: 1, host: HOST, dht: '', session, cap: 'terminal', server, channel: 'general', scopes: ['view'], admins: [], relays: ['wss://a.example', 'wss://b.example', 'wss://c.example'], label: 'x', exp: SECONDS + 600 }
  const verify = nostrTools.verifyEvent
  assert.ok(readDelegation(sign('zellous-delegation:' + session, good), { now: NOW, verify }).delegation)
  const random = rng(43)
  const trap = { toString: 1, valueOf: 1 }
  const values = [null, 0, -1, 1e308, '', 'x', true, [], {}, trap, [trap], { length: 5 }, 'terminal', '__proto__', 'constructor', [HOST], ['view'], 'x'.repeat(5000)]
  const events = []
  for (const name of Object.keys(good)) for (const value of values) events.push(sign('zellous-delegation:' + session, { ...good, [name]: value }))
  for (let i = 0; i < 100; i++) events.push(sign('zellous-delegation:' + session, Object.fromEntries(Object.keys(good).map((name) => [name, random(3) ? good[name] : values[random(values.length)]]))))
  for (const content of ['null', '5', '[]', 'x', '{"__proto__":{"v":1}}']) events.push(sign('zellous-delegation:' + session, content))
  for (const event of events) {
    const read = readDelegation(event, { now: NOW, verify })
    if (read.delegation) assert.equal(typeof read.delegation.label, 'string')
  }
  shares({ events, server, now: NOW, verify })
  const pairing = { user: owner.pubkey, id: 'd'.repeat(64), expiry: SECONDS + 100, nonce: new Uint8Array(16) }
  for (const value of values) await readPairAnswer(sign('zellous-pair:' + pairing.id, { v: 1, host: owner.pubkey, session, cap: value }, [['p', owner.pubkey]]), pairing, { now: NOW, verify, words: [] })
  for (const value of values) await readPairAnswer(sign('zellous-pair:' + pairing.id, { v: 1, host: owner.pubkey, session: value, cap: 'terminal', scopes: value, label: value, dht: value, mac: value, port: value, sandbox: value }, [['p', owner.pubkey]]), pairing, { now: NOW, verify, words: [] })
  for (const value of values) {
    const list = sign('zellous-channels:' + server, { categories: value, channels: [{ id: 'sub', parentChannelId: value }, value] })
    const line = parentOf({ events: [list], server, channel: 'sub', verify })
    assert.ok(line.parent === null || typeof line.parent === 'string', JSON.stringify(value))
  }
  for (const value of values) readWatchers(JSON.stringify({ watchers: value, you: value, reason: value, sandbox: value }), 'terminal')
})

test('atk-policy: a moderator or admin cannot stop the policy being read with a malformed record', async () => {
  const owner = person()
  const admin = person()
  const moderator = person()
  const server = owner.pubkey + ':srv'
  let raw = 'null'
  const sign = (by, d, content) => nostrTools.finalizeEvent({ kind: 30078, created_at: SECONDS, tags: [['d', d], ['s', server]], content: JSON.stringify(content).replaceAll('"BAD"', raw) }, by.secret)
  const base = [
    sign(owner, dtag('member', server, admin.pubkey), { roles: ['admin'] }),
    sign(owner, dtag('member', server, moderator.pubkey), { roles: ['moderator'] })
  ]
  const target = person().pubkey
  const trap = '{"toString":1,"valueOf":1}'
  for (const text of [trap, '[' + trap + ']', '['.repeat(20000) + ']'.repeat(20000)]) {
    raw = text
    const bad = 'BAD'
    const records = [
      sign(admin, dtag('role', server, 'r1'), { name: bad, position: 5, allow: [] }),
      sign(admin, dtag('role', server, 'r2'), { name: 'x', position: bad, color: bad, allow: bad }),
      sign(admin, dtag('role', server, 'r3'), { name: 'x', position: 5, color: bad, allow: [bad] }),
      sign(admin, dtag('member', server, target), { roles: [bad] }),
      sign(moderator, dtag('mute', server, 'general', target), { channelId: bad, since: bad }),
      sign(moderator, dtag('timeout', server, target), { expiry: bad }),
      sign(moderator, dtag('modnick', server, target), { nick: bad }),
      sign(owner, dtag('rules', server), { verification: bad, relays: [bad] }),
      sign(owner, dtag('roles', server), { admins: [bad], mods: bad })
    ]
    for (const record of records) {
      const events = [...base, record]
      const read = resolve({ events, server, now: NOW, verify: nostrTools.verifyEvent })
      assert.equal(read.owner, owner.pubkey, record.tags[0][1])
    }
  }
})

test('atk-guest-reassembly: a joined guest keeps nothing from the channel it never reads', async () => {
  const peer = { createDataChannel: () => ({}), createOffer: async () => ({}), setLocalDescription: async () => {}, close() {} }
  const actor = () => ({ subscribe: () => ({ unsubscribe() {} }), on() {}, start() {}, stop() {}, send() {}, getSnapshot: () => ({ can: () => false, matches: () => false, value: 'idle' }) })
  const g = new TerminalGuest({ delegation: { host: HOST, cap: 'terminal', session: 'b'.repeat(64), server: HOST + ':srv', relays: [], exp: Math.floor(Date.now() / 1000) + 600 }, nostrTools, xstate: { createActor: actor }, fsm: { dataMachine: {}, peerMachine: {} }, sign: async (e) => e, createPeerConnection: () => ({ ...peer }) })
  try {
    await g.join()
    g.data._maybeConnect(HOST)
    assert.equal(g.data.peers.get(HOST).reassembler.maxBytes, 0)
  } finally {
    g.leave()
  }
})

const fragmentOf = (messageId, fragmentIndex, fragmentCount, totalPayloadLength, bytes) => {
  const out = new Uint8Array(HEADER_BYTES + bytes)
  out.set(new Uint8Array(encodeHeader({ messageId, fragmentIndex, fragmentCount, totalPayloadLength })))
  return out
}

test('atk-reassembly: fragments never held beyond the byte limit, and no size is taken on trust', () => {
  const r = new Reassembler({ maxBytes: 1 << 20 })
  const before = process.memoryUsage().arrayBuffers
  assert.equal(r.feed(fragmentOf(1, 0, 1, 0xffffffff, 10)), null)
  assert.ok(process.memoryUsage().arrayBuffers - before < 1e8)
  for (let id = 0; id < 200; id++) for (let i = 0; i < 20; i++) r.feed(fragmentOf(id, i, 21, 100000, 4000))
  assert.ok(r.pendingBytes() <= 1 << 20, String(r.pendingBytes()))
  assert.equal(r.feed(fragmentOf(500, 0, 1, 10, 20)), null)
  assert.equal(r.feed(fragmentOf(501, 0, 1, 30, 20)), null)
  assert.equal(r.feed(fragmentOf(502, 0, 1, 20, 20)).length, 20)
  const none = new Reassembler({ maxBytes: 0 })
  assert.equal(none.feed(fragmentOf(1, 0, 2, 100, 50)), null)
  assert.equal(none.pendingCount(), 0)
})

test('atk-plain-text: text from a host cannot reorder or hide what is shown around it', () => {
  assert.equal(plainText('a\u202eb\u2066c\u200bd\u2028e\x1bf'), 'abcdef')
})
