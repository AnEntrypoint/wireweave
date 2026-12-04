import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as nostrTools from 'nostr-tools'
import { createAuth } from '../src/auth.js'

const memory = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), keys: () => [...m.keys()] } }

test('signer-choice: choosing an extension remembers the choice and nothing else; a local key or signing out forgets it', async () => {
  const storage = memory()
  const pk = nostrTools.getPublicKey(nostrTools.generateSecretKey())
  const auth = createAuth({ nostrTools, storage, extension: { getPublicKey: async () => pk } })
  auth.generateKey()
  assert.equal(auth.signerChoice(), null)
  await auth.loginWithExtension()
  assert.deepEqual(storage.keys(), ['zn_signer'])
  assert.equal(storage.getItem('zn_signer'), 'extension')
  const again = createAuth({ nostrTools, storage })
  assert.equal(again.loadFromStorage(), false)
  assert.equal(again.signerChoice(), 'extension')
  again.generateKey()
  assert.equal(again.signerChoice(), null)
  await auth.loginWithExtension()
  auth.logout()
  assert.equal(auth.signerChoice(), null)
})
