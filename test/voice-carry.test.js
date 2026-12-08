import { test } from 'node:test';
import assert from 'node:assert/strict';
import { carryKey, sealFrame, openFrame, readHead, createCarry } from '../src/voice-carry.js';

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
    auth: { pubkey: carrier }, sfu: { hub, seen: new Map([[x, {}], [hub, {}]]) }, peers: new Map([[x, peer], [hub, peer]]),
    _maybeConnect() {}, _publishSignal() {}, _dbg() {}
  };
  const saved = {};
  for (const name of ['AudioEncoder', 'AudioDecoder', 'MediaStreamTrackProcessor', 'MediaStreamTrackGenerator', 'EncodedAudioChunk']) { saved[name] = globalThis[name]; globalThis[name] = function stand() {}; }
  try {
    const carry = createCarry(session);
    carry.set(true);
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
  } finally { Object.assign(globalThis, saved); }
});
