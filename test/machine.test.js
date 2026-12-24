import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMachine, createActor } from '../src/machine.js';
import { createFSM } from '../src/fsm.js';

const machine = createMachine({ initial: 'a', states: { a: { on: { go: 'b', again: 'a' } }, b: { on: { back: 'a' } } } });

test('events sent before start wait for it, and every processed event notifies', () => {
  const actor = createActor(machine);
  const seen = [];
  actor.subscribe((snap) => seen.push(snap.value));
  actor.send({ type: 'go' });
  assert.equal(actor.getSnapshot().value, 'a');
  actor.start();
  actor.send({ type: 'nothing' });
  actor.send({ type: 'toString' });
  actor.send({ type: 'back' });
  assert.deepEqual(seen, ['a', 'b', 'b', 'b', 'a']);
});

test('can and matches read the current state', () => {
  const actor = createActor(machine).start();
  const snap = actor.getSnapshot();
  assert.ok(snap.can({ type: 'go' }) && snap.can({ type: 'again' }) && !snap.can({ type: 'back' }) && !snap.can({ type: 'constructor' }));
  assert.ok(snap.matches('a') && !snap.matches('b'));
});

test('a subscriber that sends is answered after every subscriber has seen the first change', () => {
  const actor = createActor(machine);
  const seen = [];
  actor.subscribe((snap) => { seen.push('one ' + snap.value); if (snap.value === 'b') actor.send({ type: 'back' }); });
  actor.subscribe((snap) => seen.push('two ' + snap.value));
  actor.start();
  actor.send({ type: 'go' });
  assert.deepEqual(seen, ['one a', 'two a', 'one b', 'two b', 'one a', 'two a']);
});

test('stop completes subscribers once and ignores what follows', () => {
  const actor = createActor(machine).start();
  let done = 0; let next = 0;
  actor.subscribe({ next: () => next++, complete: () => done++ });
  actor.stop();
  actor.stop();
  actor.send({ type: 'go' });
  assert.deepEqual([done, next, actor.getSnapshot().status, actor.getSnapshot().value], [1, 0, 'stopped', 'a']);
});

test('a machine asking for more than flat transitions is refused', () => {
  assert.throws(() => createMachine({ initial: 'a', states: { a: { on: { go: 'missing' } } } }), /unknown state/);
  assert.throws(() => createMachine({ initial: 'a', states: { a: { entry: 'x' } } }), /unsupported state key/);
  assert.throws(() => createActor({}), /pass the matching xstate/);
});

test('every wireweave machine builds, and a caller library still overrides', () => {
  for (const built of Object.values(createFSM())) assert.ok(createActor(built).start().getSnapshot().value);
  const made = [];
  createFSM({ createMachine: (config) => { made.push(config); return createMachine(config); } });
  assert.equal(made.length, 5);
});
