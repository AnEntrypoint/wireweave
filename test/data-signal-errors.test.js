import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DataSession } from '../src/data.js'

const session = () => {
  const emitted = []
  const held = Object.assign(Object.create(DataSession.prototype), { _emit(name, detail) { emitted.push([name, detail]) } })
  return { held, emitted }
}

test('data-signal-errors: a failed offer is reported as a peer-error with its stage and message', async () => {
  const { held, emitted } = session()
  await Promise.reject(new Error('createOffer exploded')).catch(held._signalFailed('peer-a', 'offer'))
  assert.deepEqual(emitted, [['peer-error', { peerPubkey: 'peer-a', stage: 'offer', message: 'createOffer exploded' }]])
})

test('data-signal-errors: a non-Error rejection is reported as text', async () => {
  const { held, emitted } = session()
  await Promise.reject('plain').catch(held._signalFailed('peer-b', 'candidate'))
  assert.equal(emitted[0][1].message, 'plain')
  assert.equal(emitted[0][1].stage, 'candidate')
})
