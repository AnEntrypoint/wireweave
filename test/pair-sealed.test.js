import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import * as nostrTools from 'nostr-tools'
import { createPairing, macInput, pairOpensFor, readPairAnswer } from '../src/capabilities/pairing.js'

const NOW = 1800000000000
const words = Array.from({ length: 2048 }, (_, i) => 'w' + i)
const person = () => { const secret = nostrTools.generateSecretKey(); return { secret, pubkey: nostrTools.getPublicKey(secret) } }
const key = (a, b) => nostrTools.nip44.v2.utils.getConversationKey(a.secret, b.pubkey)

async function answer({ sealedTo } = {}) {
  const user = person(); const host = person()
  const pairing = await createPairing({ user: user.pubkey, relays: ['wss://relay.example'], now: NOW, encodeBytes: () => 'zpair1x' })
  const offer = { host: host.pubkey, dht: '', session: 'c'.repeat(64), cap: 'terminal', label: 'secretshell', scopes: ['view', 'input'] }
  const sandbox = { active: true, kind: 'bwrap', witnessed: true, shell: true, dangerConfirmed: false }
  const mac = createHmac('sha256', Buffer.from(pairing.nonce)).update(macInput(offer, user.pubkey, pairing.expiry)).digest('hex')
  const { label, ...rest } = offer
  const content = { v: 1, ...rest, mac, sealed: nostrTools.nip44.v2.encrypt(JSON.stringify({ label, sandbox }), key(host, sealedTo || user)) }
  const event = nostrTools.finalizeEvent({ kind: 30078, created_at: NOW / 1000, tags: [['d', 'zellous-pair:' + pairing.id], ['p', user.pubkey], ['r', offer.session]], content: JSON.stringify(content) }, host.secret)
  const open = async (from, box) => nostrTools.nip44.v2.decrypt(box, nostrTools.nip44.v2.utils.getConversationKey(user.secret, from))
  return { pairing, event, open }
}
const read = (a, extra) => readPairAnswer(a.event, a.pairing, { now: NOW, verify: nostrTools.verifyEvent, words, ...extra })

test('pair-sealed: a sealed answer shows no program name on the relay and reads as a plain one for its user', async () => {
  const a = await answer()
  assert.ok(!JSON.stringify(a.event).includes('secretshell') && !JSON.stringify(a.event).includes('bwrap'))
  const got = await read(a, { open: a.open })
  assert.equal(got.reason, 'ok')
  assert.equal(got.answer.offer.label, 'secretshell')
  assert.equal(got.answer.sandbox.kind, 'bwrap')
  assert.equal(got.answer.fingerprint.length, 6)
})

test('pair-sealed-refused: without a way to open, or boxed to another person, a sealed answer is refused', async () => {
  const a = await answer()
  assert.equal((await read(a, {})).answer, null)
  const b = await answer({ sealedTo: person() })
  assert.equal((await read(b, { open: b.open })).answer, null)
  const record = pairOpensFor({ pairing: a.pairing, now: NOW })
  assert.equal(record.tags[0][1], 'zellous-pair-opens:' + a.pairing.id)
  assert.ok(!record.content.includes('secret'))
})
