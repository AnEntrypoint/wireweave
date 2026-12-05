import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createState, roleMatrix } from '../src/policy/index.js'

const owner = 'a'.repeat(64)
const channels = [{ id: 'c1', name: 'general' }]
const base = () => createState(owner + ':s')

test('role matrix: a new server warns of nothing; the table is what the resolver answers', () => {
  const { rows, warnings } = roleMatrix(base(), channels)
  assert.deepEqual(warnings, [])
  const bits = (id) => rows.find((r) => r.id === id).bits
  assert.ok(bits('admin').includes('ban'))
  assert.ok(bits('everyone').includes('send') && !bits('everyone').includes('ban'))
})

test('role matrix: power given to everyone in one channel, and a role that edits roles, are warned of', () => {
  const state = base()
  state.overrides.set('c1:everyone', { allow: ['manage-messages'], deny: ['send'], at: 1 })
  state.roles.set('keeper', { id: 'keeper', name: 'Keeper', position: 50, allow: ['manage-roles', 'ban'] })
  state.rules = { ...state.rules, screening: { since: 1 } }
  const { rows, warnings } = roleMatrix(state, channels)
  assert.deepEqual(rows.find((r) => r.id === 'everyone').channels, [{ channel: 'c1', name: 'general', added: ['manage-messages'], removed: ['send'] }])
  assert.deepEqual(warnings.map((w) => [w.kind, w.role, w.channel]), [['everyone', 'everyone', 'general'], ['grants', 'keeper', null]])
  assert.deepEqual(warnings[1].bits, ['ban'])
})
