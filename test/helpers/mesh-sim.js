import { createMesh } from '../../src/mesh/node.js';
import { KIND } from '../../src/mesh/wire.js';

export const STEP_MS = 10;
export const key = (n) => n.toString(16).padStart(2, '0').repeat(32);
const pairName = (a, b) => (a < b ? a + b : b + a);
const secretOf = (a, b) => new TextEncoder().encode(pairName(a, b)).slice(-32);

export const createSim = ({ seed = 7 } = {}) => {
  let now = 1000000;
  let state = seed;
  const random = () => { state = (state * 16807) % 2147483647; return state / 2147483647; };
  const timers = new Set();
  const queue = [];
  const nodes = new Map();
  const links = new Map();
  const wire = [];
  const clock = {
    now: () => now,
    every(ms, fn) {
      const timer = { ms, fn, next: now + ms };
      timers.add(timer);
      return () => timers.delete(timer);
    },
  };

  const channel = (from, to, lossy) => ({
    readyState: 'open',
    bufferedAmount: 0,
    send(data) {
      const link = links.get(pairName(from, to));
      if (!link) return;
      const bytes = data.slice();
      wire.push({ from, to, bytes });
      if (lossy && random() < link.loss) return;
      queue.push({ at: now + link.delay, from, to, bytes, lossy, link });
    },
  });

  const add = (name, { up = null, forward = true } = {}) => {
    const self = key(name);
    const node = { self, got: [], paths: [], up };
    node.mesh = createMesh({
      self, room: 'sim', clock, forward,
      capacity: () => ({ kbps: node.up }),
      pairSecret: (other) => secretOf(self, other),
      sign: (body) => ({ by: self, body }),
      verify: (by, signed) => (signed?.by === by ? signed.body : null),
      demand: { game: 32, voice: 64 },
      onMessage: (from, kind, payload) => node.got.push({ from, kind, at: now, value: new TextDecoder().decode(payload) }),
      onPath: (pk, path) => node.paths.push({ pk, at: now, ...path }),
    });
    for (const other of nodes.values()) { other.mesh.addPeer(self); node.mesh.addPeer(other.self); }
    nodes.set(name, node);
    return node;
  };

  const connect = (a, b, { delay = 20, loss = 0, turn = false } = {}) => {
    const x = key(a); const y = key(b);
    const held = links.get(pairName(x, y));
    if (held) { Object.assign(held, { delay, loss }); return; }
    links.set(pairName(x, y), { delay, loss });
    nodes.get(a).mesh.attach(y, { reliable: channel(x, y, false), lossy: channel(x, y, true), turn });
    nodes.get(b).mesh.attach(x, { reliable: channel(y, x, false), lossy: channel(y, x, true), turn });
  };

  const disconnect = (a, b) => {
    const x = key(a); const y = key(b);
    links.delete(pairName(x, y));
    nodes.get(a)?.mesh.detach(y);
    nodes.get(b)?.mesh.detach(x);
  };

  const leave = (name) => {
    const gone = nodes.get(name);
    nodes.delete(name);
    gone.mesh.close();
    for (const id of [...links.keys()]) if (id.includes(gone.self)) links.delete(id);
    for (const other of nodes.values()) other.mesh.removePeer(gone.self);
  };

  const settle = async () => { for (let i = 0; i < 3; i += 1) await Promise.all([...nodes.values()].map((n) => n.mesh.settled())); };
  const byKey = (self) => [...nodes.values()].find((n) => n.self === self);

  const run = async (ms, each = () => {}) => {
    for (let t = 0; t < ms; t += STEP_MS) {
      now += STEP_MS;
      for (const timer of timers) if (now >= timer.next) { timer.next = now + timer.ms; timer.fn(); }
      each(now);
      await settle();
      const due = queue.filter((m) => m.at <= now);
      for (const message of due) queue.splice(queue.indexOf(message), 1);
      for (const m of due) {
        const link = links.get(pairName(m.from, m.to));
        if (link === m.link) byKey(m.to)?.mesh.receive(m.from, m.bytes, m.lossy);
      }
      await settle();
    }
  };

  const until = async (ms, done) => {
    const from = now;
    while (now - from < ms) {
      if (done()) return now - from;
      await run(STEP_MS * 5);
    }
    return null;
  };

  const close = () => { for (const node of nodes.values()) node.mesh.close(); };
  return { add, connect, disconnect, leave, run, until, close, node: (n) => nodes.get(n), wire, now: () => now };
};

export const send = (sim, from, to, value) => sim.node(from).mesh.send(key(to), KIND.DATA, new TextEncoder().encode(value));
export const valuesFrom = (node, from, kind = KIND.DATA) => node.got.filter((g) => g.from === key(from) && g.kind === kind).map((g) => g.value);
export const longestGap = (node, from, kind, since) => {
  const at = node.got.filter((g) => g.from === key(from) && g.kind === kind && g.at >= since).map((g) => g.at);
  return at.slice(1).reduce((worst, t, i) => Math.max(worst, t - at[i]), 0);
};
