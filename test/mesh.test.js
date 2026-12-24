import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KIND } from '../src/mesh/wire.js';
import { createSim, key, send, valuesFrom, longestGap } from './helpers/mesh-sim.js';

const range = (n) => Array.from({ length: n }, (_, i) => String(i));
const pathTo = (sim, a, b) => sim.node(a).mesh.pathOf(key(b));
const measured = (name, value) => console.log('MEASURE ' + name + ' ' + value);

const talk = (sim, from, to) => {
  let n = 0;
  let last = 0;
  return (now) => {
    if (now - last < 20) return;
    last = now;
    n += 1;
    sim.node(from)?.mesh.sendLossy(key(to), KIND.VOICE, new TextEncoder().encode(String(n)));
  };
};

const split = (extra = []) => {
  const sim = createSim();
  for (const n of [1, 2, 3, ...extra]) sim.add(n);
  for (const via of [3, ...extra]) { sim.connect(1, via); sim.connect(2, via); }
  return sim;
};

test('mesh: two that cannot connect talk through the third that reaches both, in order, once, unreadable to it', async () => {
  const sim = split();
  try {
    const took = await sim.until(15000, () => pathTo(sim, 1, 2).path === 'forwarded' && pathTo(sim, 2, 1).path === 'forwarded');
    measured('converge_ms', took);
    assert.ok(took !== null && took <= 5000);
    assert.equal(pathTo(sim, 1, 2).via, key(3));
    for (const v of range(50)) assert.ok(send(sim, 1, 2, 'secret-' + v));
    await sim.run(2000);
    assert.deepEqual(valuesFrom(sim.node(2), 1), range(50).map((v) => 'secret-' + v));
    assert.equal(sim.node(3).got.length, 0);
    assert.ok(!sim.wire.some((w) => new TextDecoder().decode(w.bytes).includes('secret-')  && w.from === key(3)));
  } finally { sim.close(); }
});

test('mesh: the forwarder leaving loses and repeats nothing and the voice gap is bounded', async () => {
  const sim = split([4]);
  try {
    await sim.until(15000, () => pathTo(sim, 1, 2).path === 'forwarded');
    await sim.run(12000);
    const via = pathTo(sim, 1, 2).via;
    const gone = via === key(3) ? 3 : 4;
    const voice = talk(sim, 1, 2);
    await sim.run(1000, voice);
    const since = sim.now();
    let n = 0;
    await sim.run(500, (now) => { voice(now); send(sim, 1, 2, String(n++)); });
    sim.leave(gone);
    await sim.run(4000, (now) => { voice(now); if (n < 100) send(sim, 1, 2, String(n++)); });
    await sim.run(3000);
    assert.deepEqual(valuesFrom(sim.node(2), 1), range(n));
    const gap = longestGap(sim.node(2), 1, KIND.VOICE, since - 500);
    measured('forwarder_leaves_voice_gap_ms', gap);
    assert.ok(gap <= 2500);
    assert.equal(pathTo(sim, 1, 2).via, key(gone === 3 ? 4 : 3));
  } finally { sim.close(); }
});

test('mesh: a direct link coming up takes over with no gap, loss or repeat', async () => {
  const sim = split();
  try {
    await sim.until(15000, () => pathTo(sim, 1, 2).path === 'forwarded');
    const voice = talk(sim, 1, 2);
    await sim.run(1000, voice);
    const since = sim.now();
    let n = 0;
    await sim.run(500, (now) => { voice(now); send(sim, 1, 2, String(n++)); });
    sim.connect(1, 2, { delay: 15 });
    await sim.run(3000, (now) => { voice(now); if (n < 100) send(sim, 1, 2, String(n++)); });
    await sim.run(2000);
    assert.equal(pathTo(sim, 1, 2).path, 'direct');
    assert.deepEqual(valuesFrom(sim.node(2), 1), range(n));
    const gap = longestGap(sim.node(2), 1, KIND.VOICE, since);
    measured('direct_return_voice_gap_ms', gap);
    assert.ok(gap <= 100);
  } finally { sim.close(); }
});

test('mesh: the worse forwarder is not chosen', async () => {
  for (const [slow, fast] of [[3, 4], [4, 3]]) {
    const sim = createSim();
    try {
      for (const n of [1, 2, 3, 4]) sim.add(n);
      for (const [via, delay] of [[slow, 150], [fast, 10]]) { sim.connect(1, via, { delay }); sim.connect(2, via, { delay }); }
      await sim.run(15000);
      assert.equal(pathTo(sim, 1, 2).via, key(fast));
      assert.equal(pathTo(sim, 2, 1).via, key(fast));
    } finally { sim.close(); }
  }
});

test('mesh: forwarders that trade places by a little do not make the route flap', async () => {
  const sim = split([4]);
  try {
    await sim.run(15000);
    const before = sim.node(1).paths.length;
    for (let round = 0; round < 12; round += 1) {
      const delay = round % 2 ? 30 : 36;
      sim.connect(1, 3, { delay }); sim.connect(1, 4, { delay: 66 - delay });
      await sim.run(2000);
    }
    const flaps = sim.node(1).paths.length - before;
    measured('flaps_in_24s', flaps);
    assert.ok(flaps <= 1);
  } finally { sim.close(); }
});

test('mesh: a sender short of upload sends one copy that is copied on, and returns to direct with headroom', async () => {
  const sim = createSim();
  try {
    for (const n of [1, 2, 3, 4, 5]) sim.add(n);
    for (let a = 1; a <= 5; a += 1) for (let b = a + 1; b <= 5; b += 1) sim.connect(a, b);
    await sim.run(6000);
    sim.node(1).up = 150;
    await sim.run(6000);
    const listeners = [2, 3, 4, 5].map(key);
    const say = (value) => sim.node(1).mesh.multicast(listeners, KIND.VOICE, new TextEncoder().encode(value));
    const from = sim.wire.length;
    let forwarded = [];
    for (let i = 0; i < 40; i += 1) { forwarded = say('v' + i); await sim.run(20); }
    await sim.run(1000);
    assert.ok(forwarded.length >= 2);
    const uploads = sim.wire.slice(from).filter((w) => w.from === key(1) && w.bytes[0] === 6).length;
    assert.equal(uploads, 40);
    for (const n of [2, 3, 4, 5]) assert.equal(new Set(valuesFrom(sim.node(n), 1, KIND.VOICE).filter((v) => v.startsWith('v'))).size, 40);
    sim.node(1).up = 10000;
    await sim.run(15000);
    assert.deepEqual(say('back'), []);
  } finally { sim.close(); }
});

test('mesh: one coordinator, the same at every node, and another when it leaves', async () => {
  const sim = split([4]);
  try {
    await sim.run(10000);
    const seen = new Set([1, 2, 3, 4].map((n) => sim.node(n).mesh.coordinator()));
    assert.equal(seen.size, 1);
    const gone = [1, 2, 3, 4].find((n) => key(n) === [...seen][0]);
    sim.leave(gone);
    await sim.run(10000);
    const after = new Set([1, 2, 3, 4].filter((n) => n !== gone).map((n) => sim.node(n).mesh.coordinator()));
    assert.equal(after.size, 1);
    assert.ok(![...after].includes(key(gone)));
  } finally { sim.close(); }
});
