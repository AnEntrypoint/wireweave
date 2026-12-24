import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planRoutes, pathCost, rankHosts, flowKey, DETOUR_RATIO, DETOUR_MARGIN, UPLOAD_ENTER } from '../src/mesh/plan.js';

let state = 1;
const random = () => { state = (state * 16807) % 2147483647; return state / 2147483647; };

const topology = (size, { up = () => null } = {}) => {
  const ids = Array.from({ length: size }, (_, i) => 'n' + i);
  const nodes = Object.fromEntries(ids.map((id) => [id, { links: {}, up: up(), forward: true, demand: { voice: 64 }, age: 60000 }]));
  for (let a = 0; a < size; a += 1) for (let b = a + 1; b < size; b += 1) {
    if (random() < 0.35) continue;
    const link = [5 + random() * 300, random() * 20, random() < 0.7 ? 0 : random() * 0.2];
    nodes[ids[a]].links[ids[b]] = link;
    nodes[ids[b]].links[ids[a]] = link;
  }
  return { ids, nodes };
};

const bestOf = (ids, nodes, from, to) => [null, ...ids.filter((v) => v !== from && v !== to)]
  .map((via) => ({ via, cost: pathCost(nodes, from, to, via, 'voice') })).filter((o) => o.cost !== null).sort((a, b) => a.cost - b.cost);

test('plan: with upload to spare every flow takes the best path allowed, on 3000 topologies', () => {
  state = 11;
  for (let round = 0; round < 3000; round += 1) {
    const { ids, nodes } = topology(3 + (round % 6));
    const routes = planRoutes(nodes);
    for (const from of ids) for (const to of ids) {
      if (from === to) continue;
      const options = bestOf(ids, nodes, from, to);
      const via = routes.get(flowKey(from, to, 'voice')) ?? null;
      const chosen = pathCost(nodes, from, to, via, 'voice');
      if (!options.length) { assert.equal(via, null); continue; }
      const direct = options.find((o) => o.via === null);
      const hop = options.find((o) => o.via !== null);
      if (!direct) { assert.equal(chosen, hop.cost); continue; }
      const detour = hop && hop.cost < direct.cost * DETOUR_RATIO - DETOUR_MARGIN;
      assert.equal(chosen, detour ? hop.cost : direct.cost);
    }
  }
});

const uploadUsed = (ids, routes, flows) => {
  const used = Object.fromEntries(ids.map((id) => [id, 0]));
  const once = new Set();
  for (const [from, to] of flows) {
    const via = routes.get(flowKey(from, to, 'voice')) ?? null;
    if (via === null) { used[from] += 64; continue; }
    if (!once.has(from + via)) { once.add(from + via); used[from] += 64; }
    if (via !== to) used[via] += 64;
  }
  return used;
};

test('plan: a sender whose upload cannot carry its copies is brought within it wherever any assignment can', () => {
  state = 29;
  let solvable = 0;
  let solved = 0;
  for (let round = 0; round < 3000; round += 1) {
    const { ids, nodes } = topology(4);
    for (const id of ids) nodes[id].demand = {};
    const sender = 'n0';
    nodes[sender].demand = { voice: 64 };
    nodes[sender].up = 64 * (1 + Math.floor(random() * 3)) / UPLOAD_ENTER;
    const listeners = ids.filter((id) => id !== sender && bestOf(ids, nodes, sender, id).length);
    const flows = listeners.map((to) => [sender, to]);
    const assign = (i, routes) => {
      if (i === listeners.length) return uploadUsed(ids, routes, flows)[sender] <= nodes[sender].up;
      return bestOf(ids, nodes, sender, listeners[i]).some((o) => assign(i + 1, new Map(routes).set(flowKey(sender, listeners[i], 'voice'), o.via)));
    };
    if (!listeners.length || !assign(0, new Map())) continue;
    solvable += 1;
    if (uploadUsed(ids, planRoutes(nodes), flows)[sender] <= nodes[sender].up) solved += 1;
  }
  console.log('MEASURE plan_upload_solved ' + solved + '/' + solvable);
  assert.ok(solvable > 500);
  assert.ok(solved / solvable >= 0.99);
});

test('plan: the same table always gives the same plan, and a held route stays unless clearly beaten', () => {
  const link = (rtt) => [rtt, 0, 0];
  const nodes = {
    a: { links: { c: link(40), d: link(44) }, demand: { voice: 64 } },
    b: { links: { c: link(40), d: link(44) }, demand: {} },
    c: { links: { a: link(40), b: link(40) }, demand: {} },
    d: { links: { a: link(44), b: link(44) }, demand: {} },
  };
  assert.deepEqual([...planRoutes(nodes)], [...planRoutes(structuredClone(nodes))]);
  const held = new Map([[flowKey('a', 'b', 'voice'), 'd']]);
  assert.equal(planRoutes(nodes, held).get(flowKey('a', 'b', 'voice')), 'd');
  nodes.d.links = { a: link(200), b: link(200) };
  nodes.a.links.d = link(200);
  nodes.b.links.d = link(200);
  assert.equal(planRoutes(nodes, held).get(flowKey('a', 'b', 'voice')), 'c');
});

test('plan: the host ranked first is the one with the lowest worst delay to everyone', () => {
  const link = (rtt) => [rtt, 0, 0];
  const nodes = {
    edge: { links: { mid: link(20), far: link(300) } },
    mid: { links: { edge: link(20), far: link(60) } },
    far: { links: { edge: link(300), mid: link(60) } },
  };
  assert.equal(rankHosts(nodes)[0].peerPubkey, 'mid');
});
