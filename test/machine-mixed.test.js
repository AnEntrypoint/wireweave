import test from 'node:test';
import assert from 'node:assert/strict';
import * as builtin from '../src/machine.js';

const config = { id: 'm', initial: 'a', states: { a: { on: { go: 'b' } }, b: {} } };

test('a built-in machine runs even when the caller passes another xstate', () => {
  const foreign = { createActor: () => assert.fail('foreign createActor used on a built-in machine') };
  const actor = builtin.actorFor(foreign, builtin.createMachine(config)).start();
  actor.send({ type: 'go' });
  assert.equal(actor.getSnapshot().value, 'b');
});

test('a foreign machine goes to the foreign createActor', () => {
  const chart = {};
  assert.equal(builtin.actorFor({ createActor: (given) => given }, chart), chart);
});
