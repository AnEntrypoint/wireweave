export const CLASSES = ['game', 'voice', 'bulk'];
export const DEFAULT_KBPS = { game: 32, voice: 64, bulk: 1000 };
export const WEIGHTS = { game: { latency: 1, jitter: 1, loss: 1500 }, voice: { latency: 1, jitter: 3, loss: 1000 }, bulk: { latency: 0.1, jitter: 0, loss: 3000 } };
export const HOP_PENALTY = 10;
export const DETOUR_RATIO = 0.6;
export const DETOUR_MARGIN = 20;
export const SWITCH_RATIO = 0.75;
export const SWITCH_MARGIN = 10;
export const UPLOAD_ENTER = 0.85;
export const UPLOAD_LEAVE = 0.6;
const YOUNG_MS = 10000;

export const flowKey = (from, to, cls) => from + ':' + to + ':' + cls;

const hopCost = (link, weight) => (link[0] / 2) * weight.latency + link[1] * weight.jitter + link[2] * weight.loss;

export const linkBetween = (nodes, a, b) => nodes[a]?.links?.[b] && nodes[b] ? nodes[a].links[b] : null;

export const pathCost = (nodes, from, to, via, cls) => {
  const weight = WEIGHTS[cls];
  if (via === null) {
    const link = linkBetween(nodes, from, to);
    return link ? hopCost(link, weight) : null;
  }
  const near = linkBetween(nodes, from, via);
  const far = linkBetween(nodes, via, to);
  const node = nodes[via];
  if (!near || !far || node.forward === false) return null;
  return hopCost(near, weight) + hopCost(far, weight) + HOP_PENALTY + (node.metered ? 150 : 0) + (node.lowBattery ? 100 : 0) + ((node.age ?? YOUNG_MS) < YOUNG_MS ? 25 : 0);
};

const limitOf = (node, share) => (node.up === null || node.up === undefined ? Infinity : node.up * share);

export const planRoutes = (nodes, previous = new Map()) => {
  const ids = Object.keys(nodes).sort();
  const used = Object.fromEntries(ids.map((id) => [id, 0]));
  const sent = new Set();
  const routes = new Map();
  const charge = (flow, via) => {
    const { from, to, cls, kbps } = flow;
    if (via === null) { used[from] += kbps; return; }
    const once = from + ':' + via + ':' + cls;
    if (!sent.has(once)) { sent.add(once); used[from] += kbps; }
    if (via !== to) used[via] += kbps;
  };
  const fits = (flow, via) => {
    const { from, to, cls, kbps } = flow;
    if (via === null) return used[from] + kbps <= limitOf(nodes[from], 1);
    const sender = sent.has(from + ':' + via + ':' + cls) ? 0 : kbps;
    return used[from] + sender <= limitOf(nodes[from], 1) && (via === to || used[via] + kbps <= limitOf(nodes[via], 1));
  };

  const flows = [];
  for (const from of ids) for (const cls of CLASSES) {
    const kbps = nodes[from].demand?.[cls];
    if (!kbps) continue;
    for (const to of ids) {
      if (to === from) continue;
      const options = [null, ...ids.filter((v) => v !== from && v !== to)].map((via) => ({ via, cost: pathCost(nodes, from, to, via, cls) })).filter((o) => o.cost !== null);
      flows.push({ key: flowKey(from, to, cls), from, to, cls, kbps, options });
    }
  }
  const demandOf = (id) => flows.reduce((n, f) => n + (f.from === id ? f.kbps : 0), 0);
  const holds = (id) => [...previous.keys()].some((key) => key.startsWith(id + ':'));
  const hubOf = new Map();
  for (const id of ids) {
    if (demandOf(id) <= limitOf(nodes[id], holds(id) ? UPLOAD_LEAVE : UPLOAD_ENTER)) continue;
    const own = flows.filter((f) => f.from === id);
    const ranked = ids.filter((hub) => hub !== id && linkBetween(nodes, id, hub) && nodes[hub].forward !== false).map((hub) => {
      const reached = own.map((f) => (f.to === hub ? pathCost(nodes, id, hub, null, f.cls) : pathCost(nodes, id, f.to, hub, f.cls))).filter((c) => c !== null);
      const held = [...previous].some(([key, via]) => via === hub && key.startsWith(id + ':'));
      return { hub, held, reached: reached.length, mean: reached.reduce((a, b) => a + b, 0) / (reached.length || 1) };
    }).sort((a, b) => b.reached - a.reached || b.held - a.held || a.mean - b.mean || (a.hub < b.hub ? -1 : 1));
    if (ranked.length && ranked[0].reached > 1) hubOf.set(id, ranked[0].hub);
  }

  flows.sort((a, b) => a.options.length - b.options.length || (a.key < b.key ? -1 : 1));
  for (const flow of flows) {
    const direct = flow.options.find((o) => o.via === null);
    const hops = flow.options.filter((o) => o.via !== null).sort((a, b) => a.cost - b.cost || (a.via < b.via ? -1 : 1));
    const held = previous.get(flow.key);
    const hub = hubOf.get(flow.from);
    const shared = hub === flow.to && direct ? { via: hub, cost: direct.cost } : hops.find((o) => o.via === hub);
    let pick;
    if (hub && shared && fits(flow, hub)) pick = shared;
    else if (direct && fits(flow, null)) {
      const better = hops.find((o) => fits(flow, o.via));
      pick = better && better.cost < direct.cost * DETOUR_RATIO - DETOUR_MARGIN ? better : direct;
    } else pick = hops.find((o) => fits(flow, o.via)) || direct || hops[0];
    const before = !hub && held && held !== flow.to && hops.find((o) => o.via === held);
    if (before && pick && pick.via !== held && fits(flow, held) && !(pick.cost < before.cost * SWITCH_RATIO - SWITCH_MARGIN) && !(pick.via === null && pick.cost <= before.cost)) pick = before;
    if (!pick) continue;
    charge(flow, pick.via);
    if (pick.via !== null) routes.set(flow.key, pick.via);
  }
  return routes;
};

export const electCoordinator = (nodes) => {
  const degree = (id) => Object.keys(nodes[id].links || {}).filter((other) => nodes[other]).length;
  const steadiness = (id) => Math.floor(Math.log2(1 + (nodes[id].uptime || 0) / 60000));
  return Object.keys(nodes).sort((a, b) => degree(b) - degree(a) || steadiness(b) - steadiness(a) || (a > b ? -1 : 1))[0] ?? null;
};

export const rankHosts = (nodes) => {
  const ids = Object.keys(nodes).sort();
  return ids.map((host) => {
    const delays = ids.filter((id) => id !== host).map((id) => {
      const options = [null, ...ids.filter((v) => v !== host && v !== id)].map((via) => pathCost(nodes, host, id, via, 'game')).filter((c) => c !== null);
      return options.length ? Math.min(...options) : null;
    });
    const reached = delays.filter((d) => d !== null);
    return { peerPubkey: host, unreachable: delays.length - reached.length, worst: reached.length ? Math.max(...reached) : 0, mean: reached.length ? reached.reduce((a, b) => a + b, 0) / reached.length : 0 };
  }).sort((a, b) => a.unreachable - b.unreachable || a.worst - b.worst || a.mean - b.mean || (a.peerPubkey > b.peerPubkey ? -1 : 1));
};
