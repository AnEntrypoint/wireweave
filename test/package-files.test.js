import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

// What installs is read by whatever opens it: an instructions file under node_modules is obeyed by an agent harness
// in somebody else's project.
test('the installed package holds the source, its manifest, the readme and the licence, and nothing else', () => {
  const env = { ...process.env };
  delete env.NPM_CONFIG_PREFIX;
  const packedJson = JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: root, env, encoding: 'utf8', timeout: 60000 }));
  const [packed] = Array.isArray(packedJson) ? packedJson : Object.values(packedJson);
  const files = packed.files.map((f) => f.path);
  const stray = files.filter((f) => !['package.json', 'README.md', 'LICENSE'].includes(f) && !(f.startsWith('src/') && f.endsWith('.js')));
  assert.deepEqual(stray, []);
  const wanted = JSON.parse(readFileSync(root + 'package.json', 'utf8'));
  const entries = [...Object.values(wanted.exports), ...Object.values(wanted.bin)].map((p) => p.replace(/^\.\//, ''));
  assert.deepEqual(entries.filter((p) => !files.includes(p)), []);
});
