import { test } from 'node:test';
import assert from 'node:assert/strict';
import { carryKey, sealFrame, openFrame, readHead, createCarry } from '../src/voice-carry.js';
import { createPaths } from '../src/voice-paths.js';

const [x, carrier, hub] = ['a', 'b', 'c'].map((c) => c.repeat(64));
const secret = new Uint8Array(32).fill(7);
const data = new TextEncoder().encode('spoken words');

test('the carrier can route a frame but neither read it nor change it', async () => {
  const key = await carryKey(secret, 'room');
  const frame = await sealFrame(key, x, hub, x, 1, 0, data);
  assert.deepEqual(readHead(frame), { from: x, to: hub });
  assert.doesNotMatch(new TextDecoder('latin1').decode(frame), /spoken words/);
  assert.equal(new TextDecoder().decode((await openFrame(key, frame)).data), 'spoken words');
  for (const at of [3, 40, 70, frame.length - 1]) {
    const bent = frame.slice();
    bent[at] ^= 1;
    assert.equal(await openFrame(key, bent), null);
  }
  const turned = frame.slice();
  turned.set(frame.subarray(34, 66), 2);
  turned.set(frame.subarray(2, 34), 34);
  assert.equal(await openFrame(key, turned), null);
  assert.equal(await openFrame(await carryKey(secret, 'another room'), frame), null);
});

test('a carrier forwards only the pair that asked, from the one that sent it', async () => {
  const sent = [];
  const peer = { pc: { connectionState: 'connected' }, carryDc: { readyState: 'open', bufferedAmount: 0, send: (f) => sent.push(f) } };
  const session = {
    auth: { pubkey: carrier }, sfu: { hub, seen: new Map([[x, { carryEnd: true }], [hub, { carryEnd: true }]]) }, peers: new Map([[x, peer], [hub, peer]]),
    _maybeConnect() {}, _publishSignal() {}, _dbg() {}
  };
  // A program with no codec of its own still forwards.
  const carry = createCarry(session, { codec: null });
  const key = await carryKey(secret, 'room');
  const frame = await sealFrame(key, x, hub, x, 1, 0, data);
  await carry.frame(x, frame);
  assert.equal(sent.length, 0);
  carry.signal(x, 'carry-ask', { hub });
  await carry.frame(x, frame);
  assert.equal(sent.length, 1);
  await carry.frame(hub, frame);
  await carry.frame(x, await sealFrame(key, x, 'd'.repeat(64), x, 2, 0, data));
  assert.equal(sent.length, 1);
  carry.set(false);
  await carry.frame(x, frame);
  assert.equal(sent.length, 1);
});

test('a hub that was never reached is held and asked about only after the wait, and an injected codec counts', (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const asked = [];
  const session = {
    auth: { pubkey: x }, sfu: { hub, seen: new Map([[hub, { carryEnd: true }], [carrier, { carry: true, cls: 1 }]]) }, peers: new Map(), _stay: {},
    _maybeConnect() {}, _publishSignal: (to, type) => asked.push([to, type]), _dbg() {}, _sfuOnHubLost() {}
  };
  assert.equal(createCarry(session, { codec: null }).holds(hub), false);
  const late = createCarry(session);
  assert.equal(late.ends, false);
  const saved = {};
  const names = ['AudioEncoder', 'AudioDecoder', 'MediaStreamTrackProcessor', 'MediaStreamTrackGenerator', 'EncodedAudioChunk'];
  for (const name of names) { saved[name] = globalThis[name]; globalThis[name] = function stand() {}; }
  try { assert.equal(late.ends, true); } finally { for (const name of names) globalThis[name] = saved[name]; }
  const carry = createCarry(session, { codec: { encode() {}, decode() {} } });
  assert.equal(carry.on, true);
  assert.equal(carry.holding(null), false);
  carry.trying(hub);
  t.mock.timers.tick(10000);
  assert.equal(carry.holds(hub), true);
  assert.equal(carry.holding(hub), true);
  carry.sync();
  assert.deepEqual(asked, []);
  t.mock.timers.tick(5000);
  carry.sync();
  assert.deepEqual(asked, [[carrier, 'carry-ask']]);
});

test('who cannot be heard is named with why, after a wait, and not when a connected hub forwards them', () => {
  let at = 0;
  const peers = new Map();
  const session = { auth: { pubkey: x }, sfu: { hub, seen: new Map([[hub, {}]]) }, peers, carry: { on: true, ends: true, carried: () => false }, _emit() {} };
  const paths = createPaths(session, { now: () => at });
  paths.check();
  at = 20000;
  paths.check();
  assert.deepEqual(paths.list(), []);
  at = 25000;
  paths.check();
  assert.deepEqual(paths.list(), [{ pubkey: hub, why: 'alone' }]);
  session.sfu.seen.set(carrier, {});
  paths.check();
  assert.equal(paths.list().find((e) => e.pubkey === hub).why, 'no-carrier');
  peers.set(hub, { pc: { connectionState: 'connected' } });
  paths.check();
  assert.deepEqual(paths.list(), []);
});
