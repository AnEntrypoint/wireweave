import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import { createLinkage } from '../src/linkage.js'
import { DataSession, PRESENCE_HELD_MAX } from '../src/data.js'

const key = (n) => n.toString(16).padStart(12, '0').padEnd(64, '0')
const guest = 'f'.repeat(64)

const session = ({ allow = () => true } = {}) => {
  const closed = []
  const held = Object.assign(Object.create(DataSession.prototype), {
    auth: { pubkey: '8' + '0'.repeat(63) }, participants: new Map(), peers: new Map(), presenceSeen: new Map(),
    links: createLinkage({ auth: { pubkey: '8' + '0'.repeat(63) }, servers: () => [], connections: () => [] }),
    sealers: new Set(), inbox: new Map(), retrySchedule: {}, seal: {}, _emit() {},
    _maybeConnect(pk) { if (allow(pk) && !this.peers.has(pk)) this.peers.set(pk, { pc: { connectionState: 'new' } }) },
    _closePeer(pk) { closed.push(pk); this.peers.delete(pk) }
  })
  const says = (pk, action = 'join', since = Date.now(), at = Math.floor(Date.now() / 1000)) =>
    held._onPresence({ pubkey: pk, created_at: at, content: JSON.stringify({ action, since, ts: Date.now(), seals: 1, name: 'n' }) })
  return { held, says, closed }
}
const flood = (says, from = 1, count = 20000) => { for (let i = from; i < from + count; i++) says(key(i)) }
const sizes = (held) => [held.presenceSeen.size, held.sealers.size, held.participants.size, held.peers.size]

test('presence-bound: after 20,000 strangers the tables hold no more than the limit, and a guest in the flood is kept', () => {
  const { held, says } = session({ allow: (pk) => pk === guest })
  flood(says, 1, 10000)
  says(guest)
  flood(says, 10001, 500)
  assert.ok(held.peers.has(guest), 'the guest is being connected to')
  held.peers.get(guest).pc.connectionState = 'connected'
  flood(says, 10501, 9500)
  for (const size of sizes(held)) assert.ok(size <= PRESENCE_HELD_MAX + 1, sizes(held).join(' '))
  assert.ok(held.presenceSeen.has(guest) && held.sealers.has(guest) && held.peers.has(guest))
})

test('presence-bound: where every stranger is connected to, peers are bounded too', () => {
  const { held, says } = session()
  flood(says)
  for (const size of sizes(held)) assert.ok(size <= PRESENCE_HELD_MAX + 1, sizes(held).join(' '))
})

test('presence-bound: keys not heard for five minutes are forgotten, a connected peer and the order of its presence are not', () => {
  mock.timers.enable({ apis: ['Date'], now: 1000000000000 })
  try {
    const { held, says, closed } = session({ allow: (pk) => pk === guest || pk === key(1) })
    const first = Date.now()
    says(guest, 'join', first)
    held.peers.get(guest).pc.connectionState = 'connected'
    flood(says, 1, 50)
    mock.timers.tick(1000)
    const again = Date.now()
    says(guest, 'join', again)
    mock.timers.tick(301000)
    says(key(900))
    assert.deepEqual(sizes(held), [2, 2, 2, 1])
    assert.deepEqual(closed, [key(1)], 'the peer that never connected is closed')
    says(guest, 'leave', first, Math.floor(first / 1000))
    assert.ok(held.peers.has(guest), 'an old goodbye after a new hello is dropped')
    says(guest, 'leave', again)
    assert.ok(!held.peers.has(guest))
  } finally { mock.timers.reset() }
})
