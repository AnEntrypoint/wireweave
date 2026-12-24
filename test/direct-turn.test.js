import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRoutes, DIRECT_ROUNDS } from '../src/direct.js';
import { createLinkage } from '../src/linkage.js';

const frozen = Object.freeze([Object.freeze({ urls: 'stun:a:1' }), Object.freeze({ urls: Object.freeze(['turn:b:2']), username: 'u', credential: 'c' })]);

test('a library that rewrites the server objects it is given is handed copies', () => {
  const routes = createRoutes({ servers: () => frozen });
  const rewrite = (config) => { for (const s of config.iceServers) { s.urls = [].concat(s.urls); s.urls.push('x'); } };
  const pc = { setConfiguration: rewrite, getConfiguration: () => ({}) };
  routes.allowTurn('k', pc);
  routes.dropTurn('k', pc);
  rewrite({ iceServers: routes.iceServers('k') });
  assert.deepEqual(frozen[1].urls, ['turn:b:2']);
});

test('the side that only answers turns to its own TURN server after every direct round failed, and not before', () => {
  const warnings = [];
  const links = createLinkage({ auth: { pubkey: 'a' }, servers: () => frozen, connections: () => [], warn: (text) => warnings.push(text) });
  const set = [];
  const peer = { pc: { setConfiguration: (c) => set.push(c), getConfiguration: () => ({}) } };
  for (let round = 1; round < DIRECT_ROUNDS; round += 1) assert.equal(links.answerFailed('b', peer), false);
  assert.equal(set.length, 0);
  assert.equal(links.answerFailed('b', peer), true);
  assert.ok(JSON.stringify(set[0].iceServers).includes('turn:'));
  assert.deepEqual(links.offerFlags('b'), { turn: true });
  assert.equal(warnings.length, 1);
  assert.equal(links.answerFailed('b', peer), false);
});
