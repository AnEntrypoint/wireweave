import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Files, sha256Hex } from '../src/files.js'

test('files-copy: only the listed bytes are taken out of a copy someone still has', async () => {
  const bytes = new TextEncoder().encode('the listed bytes')
  const file = { size: bytes.length, sha256: await sha256Hex(bytes) }
  const copy = await Files.prototype.listedCopy.call(null, file, new Blob([bytes]))
  assert.equal(await copy.text(), 'the listed bytes')
  await assert.rejects(Files.prototype.listedCopy.call(null, file, new Blob(['the Listed bytes'])), /not the same file/)
  await assert.rejects(Files.prototype.listedCopy.call(null, file, new Blob(['shorter'])), /not the same file/)
})
