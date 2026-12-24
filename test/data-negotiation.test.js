import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createLinkage } from '../src/linkage.js'
import { DataSession } from '../src/data.js'

const low = '1'.repeat(64)
const high = '9'.repeat(64)

const session = (me) => {
  const closed = []
  const held = Object.assign(Object.create(DataSession.prototype), {
    links: createLinkage({ auth: { pubkey: me }, servers: () => [], connections: () => [] }),
    auth: { pubkey: me }, peers: new Map(), _publishSignal() {},
    _closePeer(pk) { closed.push(pk); this.peers.delete(pk) }, _scheduleReconnect() {}
  })
  const meet = (other, pc) => {
    const peer = { pc, failCount: 0, disconnectTimer: null, giveUpTimer: null }
    held.peers.set(other, peer)
    held._doIceRestart(peer, other, { send() {} })
  }
  return { held, meet, closed }
}

test('data-negotiation: where restartIce throws the offerer closes and reconnects instead of crashing', () => {
  const { meet, closed } = session(high)
  meet(low, { connectionState: 'failed', restartIce() { throw new Error('Not implemented') } })
  assert.deepEqual(closed, [low])
})

test('data-negotiation: the answering side waits for the offerer before it closes', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { meet, closed } = session(low)
  meet(high, { connectionState: 'failed', restartIce() {} })
  t.mock.timers.tick(29000)
  assert.deepEqual(closed, [])
  t.mock.timers.tick(2000)
  assert.deepEqual(closed, [high])
})
