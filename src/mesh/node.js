import { T, KIND, control, parseControl, inner, parseInner, directFrame, routedHead, readRouted, randomIv, seal, open, pairKeys, tagOf, sameBytes, newStreamKey, importStreamKey, fanFrame, readFan, fannedFrame, readFanned, join, words, wordAt, bytesOf } from './wire.js';
import { planRoutes, electCoordinator, rankHosts, pathCost, flowKey, DEFAULT_KBPS } from './plan.js';
import { sendStream, receiveStream, onceOnly } from './stream.js';

const TICK_MS = 100;
const PING_MS = 1000;
const SUMMARY_MS = 2000;
const SUMMARY_FRESH_MS = 7000;
const PLAN_MS = 500;
const PLAN_REPEAT_MS = 3000;
const PROBE_MS = 500;
const DEAD_ROUTE_MS = 1800;
const STALLED_LINK_MS = 3500;
const BAD_MS = 10000;
const OVERLAP_MS = 800;
const PINGS_KEPT = 20;
const FLOOD_HOPS = 3;
const LOSSY_BUFFER_MAX = 256 * 1024;
const RELIABLE = new Set([KIND.DATA, KIND.TEXT, KIND.STREAMKEY, KIND.CONTROL]);
const CLASS_OF = { [KIND.VOICE]: 'voice', [KIND.VIDEO]: 'bulk' };
const classOf = (kind) => CLASS_OF[kind] || 'game';
const EMPTY = new Uint8Array(0);
const HEX_KEY = /^[0-9a-f]{64}$/;

export const systemClock = {
  now: () => Date.now(),
  every(ms, fn) {
    const id = setInterval(fn, ms);
    id?.unref?.();
    return () => clearInterval(id);
  },
};

const randomWord = () => globalThis.crypto.getRandomValues(new Uint32Array(1))[0];
const number = (v, fallback) => (Number.isFinite(v) && v >= 0 ? v : fallback);

export const createMesh = ({ self, room, pairSecret, sign, verify, clock = systemClock, capacity = () => ({ kbps: null }), forward = true, demand = { game: DEFAULT_KBPS.game }, onMessage = () => {}, onPath = () => {}, onError = () => {} }) => {
  const peers = new Map();
  const stream = randomWord() || 1;
  const counts = { forwarded: 0, refused: 0, switches: 0, fanned: 0 };
  let lossySeq = 0;
  let forwarding = forward;
  let closed = false;
  let forwardedBytes = [];
  let myStream = null;
  let pinged = 0;
  let summarised = 0;
  let planned = 0;
  let sentPlan = 0;
  let probed = 0;
  let wanted = { ...demand };
  let coordinator = null;
  let plan = { by: null, n: 0, routes: new Map() };
  let summaryNumber = 0;
  const table = new Map();
  const fanning = new Set();
  const started = clock.now();

  const peer = (pk) => peers.get(pk);
  const decides = (pk) => self > pk;
  const directOk = (p, now = clock.now()) => !!p?.nb && !p.nb.turn && now - p.nb.pongAt < STALLED_LINK_MS;

  const freshPeer = () => ({ nb: null, via: null, since: 0, bad: new Map(), out: sendStream(), in: null, inStream: null, once: null, keys: null, keyFor: null, tx: Promise.resolve(), rx: Promise.resolve(), heard: 0, overlap: null, theirStream: null, keyed: false, reported: 'none:' });

  const keysOf = (pk) => {
    const p = peer(pk);
    const secret = p && pairSecret(pk);
    if (!secret) return null;
    const name = secret.join(',');
    if (p.keyFor !== name) { p.keyFor = name; p.keys = pairKeys(secret, room); }
    return p.keys;
  };

  const loadKbps = () => {
    const since = clock.now() - 1000;
    forwardedBytes = forwardedBytes.filter((f) => f.at >= since);
    return forwardedBytes.reduce((n, f) => n + f.bytes, 0) * 8 / 1000;
  };

  const put = (channel, frame, lossy) => {
    if (!channel || (channel.readyState && channel.readyState !== 'open')) return false;
    if (lossy && channel.bufferedAmount > LOSSY_BUFFER_MAX) return false;
    try { channel.send(frame); return true; } catch (error) { onError(error); return false; }
  };
  const toNeighbour = (pk, frame, lossy) => put(lossy ? peer(pk)?.nb?.lossy : peer(pk)?.nb?.reliable, frame, lossy);

  const ownSummary = () => {
    const now = clock.now();
    const links = {};
    for (const [pk, p] of peers) {
      if (!directOk(p, now) || p.nb.rtt === null) continue;
      const sent = p.nb.history.length + p.nb.pings.size;
      links[pk] = [Math.round(p.nb.rtt), Math.round(p.nb.jitter), sent ? Math.max(0, p.nb.pings.size - 1) / sent : 0];
    }
    const { kbps = null, metered = false, lowBattery = false } = capacity();
    return { links, up: kbps, forward: forwarding, metered, lowBattery, demand: wanted, uptime: now - started };
  };

  const nodesNow = () => {
    const now = clock.now();
    const nodes = { [self]: ownSummary() };
    for (const [pk, entry] of table) if (peers.has(pk) && now - entry.at <= SUMMARY_FRESH_MS) nodes[pk] = entry.summary;
    return nodes;
  };

  const usable = (pk, via, nodes) => {
    if (via === null) return directOk(peer(pk));
    return !(peer(pk).bad.get(via) > clock.now()) && directOk(peer(via)) && !!nodes[via]?.links?.[pk] && nodes[via].forward !== false;
  };

  const localChoice = (pk, cls, nodes) => {
    if (directOk(peer(pk))) return null;
    let best = null;
    for (const via of Object.keys(nodes)) {
      if (via === self || via === pk || !usable(pk, via, nodes)) continue;
      const cost = pathCost(nodes, self, pk, via, cls);
      if (cost !== null && (!best || cost < best.cost)) best = { via, cost };
    }
    return best ? best.via : null;
  };

  const routeOf = (pk, cls = 'game', nodes = nodesNow()) => {
    const planned = plan.routes.get(flowKey(self, pk, cls));
    if (planned && planned !== pk && usable(pk, planned, nodes)) return planned;
    return localChoice(pk, cls, nodes);
  };

  const pathOf = (pk, cls = 'game', nodes) => {
    const p = peer(pk);
    if (!p) return { path: 'none', via: null };
    const via = routeOf(pk, cls, nodes);
    if (via) return { path: 'forwarded', via };
    if (!p.nb) return { path: 'none', via: null };
    return { path: p.nb.turn ? 'turn' : 'direct', via: null };
  };

  const steer = (pk, nodes = nodesNow()) => {
    const p = peer(pk);
    if (!p) return;
    const now = clock.now();
    const path = pathOf(pk, 'game', nodes);
    if (path.via !== p.via) {
      const old = p.via;
      p.via = path.via;
      p.since = now;
      p.heard = now;
      p.overlap = { via: old, until: now + OVERLAP_MS };
      counts.switches += 1;
      for (const item of p.out.due(now, true)) transmit(pk, item, false, path.via);
    }
    const name = path.path + ':' + (path.via || '');
    if (name === p.reported) return;
    p.reported = name;
    onPath(pk, path);
  };

  const transmit = (pk, item, lossy, via = routeOf(pk, classOf(item.kind))) => {
    const p = peer(pk);
    if (!p) return;
    const body = inner({ ...item, stream, base: p.out.base });
    p.tx = p.tx.then(async () => {
      if (via === null) { toNeighbour(pk, directFrame(body), lossy); return; }
      const keys = await keysOf(pk);
      if (!keys) return;
      const head = routedHead(self, pk);
      const iv = randomIv();
      toNeighbour(via, join(head, iv, await seal(keys.box, iv, head, body)), lossy);
    }).catch(onError);
  };

  const signal = (pk, kind, payload, via) => transmit(pk, { kind, seq: 0, payload }, true, via);

  const flood = (type, blob, hops, except) => {
    const frame = control(type, { ...blob, hops });
    for (const [pk, p] of peers) if (p.nb && pk !== except) toNeighbour(pk, frame, false);
  };

  const relayFlood = (from, type, blob) => {
    if (blob.hops > 1) flood(type, blob, Math.min(blob.hops, FLOOD_HOPS) - 1, from);
  };

  const takeSummary = (from, blob) => {
    const body = blob && typeof blob.by === 'string' && peers.has(blob.by) && verify(blob.by, blob.signed);
    if (!body || typeof body.links !== 'object' || body.links === null || !Number.isInteger(body.n)) return;
    const held = table.get(blob.by);
    if (held && held.stream === body.stream && body.n <= held.n) return;
    const links = {};
    for (const [pk, link] of Object.entries(body.links)) if (HEX_KEY.test(pk) && Array.isArray(link)) links[pk] = [number(link[0], 1000), number(link[1], 0), Math.min(1, number(link[2], 0))];
    const demand = {};
    for (const cls of Object.keys(DEFAULT_KBPS)) if (Number.isFinite(body.demand?.[cls])) demand[cls] = number(body.demand[cls], 0);
    table.set(blob.by, { n: body.n, stream: body.stream, at: clock.now(), summary: { links, demand, up: Number.isFinite(body.up) ? body.up : null, forward: body.forward !== false, metered: body.metered === true, lowBattery: body.lowBattery === true, uptime: number(body.uptime, 0) } });
    relayFlood(from, T.SUMMARY, blob);
  };

  const takePlan = (from, blob) => {
    const body = blob && typeof blob.by === 'string' && peers.has(blob.by) && verify(blob.by, blob.signed);
    if (!body || !Array.isArray(body.routes) || !Number.isInteger(body.n)) return;
    if (blob.by !== coordinator || (plan.by === blob.by && plan.stream === body.stream && body.n <= plan.n)) return;
    plan = { by: blob.by, stream: body.stream, n: body.n, routes: new Map(body.routes.filter((r) => Array.isArray(r) && typeof r[0] === 'string' && HEX_KEY.test(r[1]))) };
    relayFlood(from, T.PLAN, blob);
    for (const pk of peers.keys()) steer(pk);
  };

  const announce = () => {
    const signed = sign({ ...ownSummary(), n: (summaryNumber += 1), stream });
    if (signed) flood(T.SUMMARY, { by: self, signed }, FLOOD_HOPS);
  };

  const coordinate = () => {
    const nodes = nodesNow();
    coordinator = electCoordinator(nodes);
    if (coordinator !== self) return;
    const routes = planRoutes(nodes, plan.routes);
    const changed = routes.size !== plan.routes.size || [...routes].some(([k, v]) => plan.routes.get(k) !== v);
    if (!changed && plan.by === self && clock.now() - sentPlan < PLAN_REPEAT_MS) return;
    sentPlan = clock.now();
    const n = plan.by === self ? plan.n + 1 : 1;
    plan = { by: self, stream, n, routes };
    const signed = sign({ n, stream, routes: [...routes] });
    if (signed) flood(T.PLAN, { by: self, signed }, FLOOD_HOPS);
  };

  const deliver = async (from, item, arrivedVia) => {
    const p = peer(from);
    if (!p || !item) return;
    p.heard = clock.now();
    if (p.inStream !== item.stream) {
      p.inStream = item.stream;
      p.in = receiveStream();
      p.once = onceOnly();
      p.theirStream = null;
    }
    if (item.kind === KIND.PROBE) {
      signal(from, KIND.PROBEACK, item.payload, arrivedVia);
      return;
    }
    if (item.kind === KIND.PROBEACK) return;
    if (item.kind === KIND.ACK) {
      if (item.payload.length >= 8 && wordAt(item.payload, 0) === stream) p.out.ack(wordAt(item.payload, 1));
      return;
    }
    if (!RELIABLE.has(item.kind)) {
      if (p.once(item.seq)) onMessage(from, item.kind, item.payload);
      return;
    }
    for (const released of p.in.take(item)) {
      if (released.kind === KIND.STREAMKEY) p.theirStream = await importStreamKey(released.payload.slice());
      else onMessage(from, released.kind, released.payload);
    }
    p.ackDue = true;
  };

  const forwardRouted = (fromNeighbour, frame, routed, lossy) => {
    const load = loadKbps();
    const head = capacity().kbps;
    if (!forwarding || routed.from !== fromNeighbour || !directOk(peer(routed.to)) || (head !== null && head !== undefined && load > head)) { counts.refused += 1; return; }
    if (toNeighbour(routed.to, frame, lossy)) {
      counts.forwarded += 1;
      forwardedBytes.push({ at: clock.now(), bytes: frame.length });
    }
  };

  const takeFanned = async (from, tag, iv, box, rest, via) => {
    const p = peer(from);
    const keys = await keysOf(from);
    if (!p || !keys || !p.theirStream || !sameBytes(tag, await tagOf(keys.tag, rest))) { counts.refused += 1; return; }
    const plain = await open(p.theirStream, iv, bytesOf(from), box);
    if (plain) await deliver(from, parseInner(plain), via);
  };

  const fanOut = (fromNeighbour, frame) => {
    const parsed = readFan(frame);
    if (!parsed || parsed.from !== fromNeighbour) { counts.refused += 1; return; }
    for (const { to, tag } of parsed.entries) {
      if (to === self) { takeFanned(parsed.from, tag, parsed.rest.subarray(0, 12), parsed.rest.subarray(12), parsed.rest, null).catch(onError); continue; }
      const copy = fannedFrame(parsed.from, tag, parsed.rest);
      const head = capacity().kbps;
      if (!forwarding || !directOk(peer(to)) || (head !== null && head !== undefined && loadKbps() > head)) { counts.refused += 1; continue; }
      if (toNeighbour(to, copy, true)) {
        counts.fanned += 1;
        forwardedBytes.push({ at: clock.now(), bytes: copy.length });
      }
    }
  };

  const measured = (p, n) => {
    const at = p.nb.pings.get(n);
    if (at === undefined) return;
    p.nb.pings.delete(n);
    const now = clock.now();
    const rtt = now - at;
    p.nb.pongAt = now;
    if (p.nb.rtt === null) p.nb.rtt = rtt;
    else {
      p.nb.jitter += (Math.abs(rtt - p.nb.rtt) - p.nb.jitter) / 8;
      p.nb.rtt += (rtt - p.nb.rtt) / 8;
    }
    p.nb.history.push(true);
  };

  const receive = (fromNeighbour, data, lossy = false) => {
    const p = peer(fromNeighbour);
    if (closed || !p?.nb) return;
    const frame = data instanceof Uint8Array ? data : new Uint8Array(data);
    const type = frame[0];
    if (type === T.PING) return void toNeighbour(fromNeighbour, control(T.PONG, parseControl(frame)), true);
    if (type === T.PONG) return void measured(p, parseControl(frame)?.n);
    if (type === T.SUMMARY) return void takeSummary(fromNeighbour, parseControl(frame));
    if (type === T.PLAN) return void takePlan(fromNeighbour, parseControl(frame));
    if (type === T.FAN) return void fanOut(fromNeighbour, frame);
    const routed = type === T.ROUTED ? readRouted(frame) : null;
    if (routed && routed.to !== self) return void forwardRouted(fromNeighbour, frame, routed, lossy);
    const fanned = type === T.FANNED ? readFanned(frame) : null;
    const source = routed ? routed.from : fanned ? fanned.from : fromNeighbour;
    const q = peer(source);
    if (!q) return;
    q.rx = q.rx.then(async () => {
      if (type === T.DIRECT) await deliver(source, parseInner(frame.subarray(1)), null);
      else if (routed) {
        const keys = await keysOf(source);
        const plain = keys && await open(keys.box, routed.iv, routed.head, routed.box);
        if (!plain) { counts.refused += 1; return; }
        await deliver(source, parseInner(plain), fromNeighbour);
      } else if (fanned) await takeFanned(source, fanned.tag, fanned.iv, fanned.box, fanned.rest, fromNeighbour);
    }).catch(onError);
  };

  const ping = (pk) => {
    const p = peer(pk);
    p.nb.n += 1;
    p.nb.pings.set(p.nb.n, clock.now());
    while (p.nb.pings.size + p.nb.history.length > PINGS_KEPT) {
      if (p.nb.history.length) p.nb.history.shift();
      else p.nb.pings.delete(p.nb.pings.keys().next().value);
    }
    toNeighbour(pk, control(T.PING, { n: p.nb.n }), true);
  };

  const tick = () => {
    const now = clock.now();
    if (now - pinged >= PING_MS) { pinged = now; for (const [pk, p] of peers) if (p.nb) ping(pk); }
    if (now - summarised >= SUMMARY_MS) { summarised = now; announce(); }
    if (now - planned >= PLAN_MS) { planned = now; coordinate(); }
    const nodes = nodesNow();
    const probing = now - probed >= PROBE_MS;
    if (probing) probed = now;
    for (const [pk, p] of peers) {
      if (p.via && now - Math.max(p.heard, p.since) > DEAD_ROUTE_MS) p.bad.set(p.via, now + BAD_MS);
      steer(pk, nodes);
      if (probing && p.via) signal(pk, KIND.PROBE, EMPTY, p.via);
      for (const item of p.out.due(now).slice(0, 200)) transmit(pk, item, false);
      if (p.ackDue && p.in) { p.ackDue = false; signal(pk, KIND.ACK, words(p.inStream, p.in.upTo)); }
    }
  };
  const stop = clock.every(TICK_MS, tick);

  const sendLossy = (pk, kind, payload, seq = (lossySeq += 1), nodes = nodesNow()) => {
    const p = peer(pk);
    if (!p || pathOf(pk, classOf(kind), nodes).path === 'none') return false;
    const item = { kind, seq, payload };
    const via = routeOf(pk, classOf(kind), nodes);
    transmit(pk, item, true, via);
    const over = p.overlap;
    if (over && over.until > clock.now() && over.via !== via && (over.via === null ? p.nb : peer(over.via)?.nb)) transmit(pk, item, true, over.via);
    return true;
  };

  const fanSend = async (via, listeners, item) => {
    const own = await (myStream ||= newStreamKey());
    const ready = [];
    for (const pk of listeners) {
      const p = peer(pk);
      const keys = await keysOf(pk);
      if (!p || !keys) continue;
      if (!p.keyed) { p.keyed = true; api.send(pk, KIND.STREAMKEY, own.raw); }
      ready.push([pk, keys]);
    }
    const iv = randomIv();
    const box = await seal(own.key, iv, bytesOf(self), inner({ ...item, stream }));
    const sealed = join(iv, box);
    const entries = await Promise.all(ready.map(async ([pk, keys]) => [pk, await tagOf(keys.tag, sealed)]));
    if (entries.length) toNeighbour(via, fanFrame(self, entries, iv, box), true);
  };

  const api = {
    addPeer(pk) {
      if (pk !== self && HEX_KEY.test(pk) && !peers.has(pk)) peers.set(pk, freshPeer());
    },
    removePeer(pk) {
      const p = peer(pk);
      if (!p) return;
      peers.delete(pk);
      table.delete(pk);
      if (p.reported !== 'none:') onPath(pk, { path: 'none', via: null });
      if (coordinator === pk) coordinator = null;
      for (const other of peers.keys()) steer(other);
    },
    attach(pk, { reliable, lossy, turn = false }) {
      api.addPeer(pk);
      const p = peer(pk);
      if (!p) return;
      const now = clock.now();
      p.nb = { reliable, lossy, turn, since: now, pongAt: now, rtt: null, jitter: 0, n: 0, pings: new Map(), history: [] };
      ping(pk);
      announce();
      steer(pk);
      for (const item of p.out.due(now, true)) transmit(pk, item, false);
    },
    detach(pk) {
      const p = peer(pk);
      if (!p?.nb) return;
      p.nb = null;
      announce();
      for (const other of peers.keys()) steer(other);
    },
    setTurn(pk, turn) {
      const p = peer(pk);
      if (p?.nb && p.nb.turn !== turn) { p.nb.turn = turn; announce(); steer(pk); }
    },
    setForwarding(on) { forwarding = !!on; announce(); },
    setDemand(next) { wanted = { ...next }; announce(); },
    receive,
    send(pk, kind, payload) {
      const p = peer(pk);
      const item = p && p.out.push(kind, payload.slice(), clock.now());
      if (!item) return false;
      transmit(pk, item, false);
      return true;
    },
    sendLossy,
    multicast(listeners, kind, payload) {
      const nodes = nodesNow();
      const seq = (lossySeq += 1);
      const groups = new Map();
      for (const pk of listeners) {
        const shared = plan.routes.get(flowKey(self, pk, classOf(kind)));
        const via = !peer(pk) ? null : shared === pk && directOk(peer(pk)) ? pk : routeOf(pk, classOf(kind), nodes);
        if (via) groups.set(via, [...(groups.get(via) || []), pk]);
        else sendLossy(pk, kind, payload, seq, nodes);
      }
      const forwarded = [];
      for (const [via, group] of groups) {
        if (group.length < 2) { sendLossy(group[0], kind, payload, seq, nodes); continue; }
        const sending = fanSend(via, group, { kind, seq, payload: payload.slice() }).catch(onError).finally(() => fanning.delete(sending));
        fanning.add(sending);
        forwarded.push(...group);
      }
      return forwarded;
    },
    pathOf,
    routeOf: (pk, cls) => (peer(pk) ? routeOf(pk, cls) : null),
    shared: (pk, cls) => { const via = plan.routes.get(flowKey(self, pk, cls)); return !!via && (via === pk ? directOk(peer(pk)) : via === routeOf(pk, cls)); },
    paths: () => [...peers.keys()].map((pk) => ({ peerPubkey: pk, ...pathOf(pk) })),
    canForwardTo: (pk) => { const nodes = nodesNow(); return Object.keys(nodes).some((via) => via !== self && via !== pk && !!peer(pk) && usable(pk, via, nodes)); },
    hosts: () => rankHosts(nodesNow()),
    coordinator: () => coordinator,
    settled: () => Promise.all([...peers.values()].flatMap((p) => [p.tx, p.rx]).concat([...fanning])),
    pendingBytes: (pk) => peer(pk)?.out.bytes || 0,
    status: () => ({ ...counts, loadKbps: Math.round(loadKbps()), coordinator: coordinator?.slice(0, 8) || null, plan: plan.n, peers: [...peers].map(([pk, p]) => ({ peer: pk.slice(0, 8), ...pathOf(pk), rtt: !p.nb || p.nb.rtt === null ? null : Math.round(p.nb.rtt) })) }),
    close() {
      closed = true;
      stop();
      peers.clear();
    },
  };
  return api;
};
