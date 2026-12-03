import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = fileURLToPath(new URL('..', import.meta.url))
const zellous = path.resolve(process.env.ZELLOUS_DIR || path.join(here, '..', 'zellous'))

for (const name of ['policy-vectors', 'limiter-vectors', 'guests-vectors']) {
  const script = path.join(zellous, 'scripts', 'ship', name + '.mjs')
  test('zellous ' + name + ' hold on this checkout', { skip: !existsSync(script) && 'no zellous checkout at ' + zellous, timeout: 200000 }, () => {
    const run = spawnSync(process.execPath, [script], { cwd: zellous, env: { ...process.env, WIREWEAVE_DIR: here }, encoding: 'utf8', timeout: 180000 })
    assert.equal(run.status, 0, (run.stdout + run.stderr).slice(-4000))
  })
}
