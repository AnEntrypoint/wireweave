import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLinkOutcomes } from '../src/link-outcomes.js';

const HOST = 'candidate:1 1 udp 2122260223 192.0.2.7 50000 typ host';
const SRFLX = 'candidate:2 1 udp 1686052607 198.51.100.9 50001 typ srflx';
const fake = () => ({
  connectionState: 'new', localDescription: null, remoteDescription: null,
  addIceCandidate: () => Promise.resolve(),
  getStats: () => Promise.resolve(new Map([
    ['t', { id: 't', type: 'transport', selectedCandidatePairId: 'p' }],
    ['p', { id: 'p', type: 'candidate-pair', localCandidateId: 'l', remoteCandidateId: 'r' }],
    ['l', { id: 'l', type: 'local-candidate', candidateType: 'host' }],
    ['r', { id: 'r', type: 'remote-candidate', candidateType: 'srflx' }]
  ]))
});

test('a connected pair is counted by the more indirect kind, a failed one by what each end offered, and no address is read out', async () => {
  let at = 0;
  const outcomes = createLinkOutcomes({ now: () => at });
  const good = fake();
  const one = outcomes.attempt('aa', good);
  good.connectionState = 'connected';
  one.state();
  const bad = fake();
  const two = outcomes.attempt('bb', bad);
  two.local(HOST);
  two.local(SRFLX);
  bad.addIceCandidate({ candidate: HOST });
  at = 9000;
  two.closing();
  const early = outcomes.attempt('cc', fake());
  early.closing();
  await new Promise((r) => setImmediate(r));
  const seen = outcomes.snapshot();
  assert.deepEqual(seen.pairs, { tried: 3, direct: 1, none: 1 });
  assert.deepEqual(seen.attempts, { started: 3, direct: { srflx: 1 }, none: 1, abandoned: 1 });
  assert.deepEqual(seen.noPath, { 'here host+srflx, there host': 1 });
  assert.doesNotMatch(JSON.stringify(seen), /192\.0\.2|198\.51|aa|bb/);
});

test('an attempt that fails and then gets through after a restart is not left counted as having no path', async () => {
  const total = createLinkOutcomes();
  const outcomes = createLinkOutcomes({ also: total });
  const pc = fake();
  const one = outcomes.attempt('aa', pc);
  pc.connectionState = 'failed';
  one.state();
  pc.connectionState = 'connected';
  one.state();
  await new Promise((r) => setImmediate(r));
  for (const seen of [outcomes.snapshot(), total.snapshot()]) {
    assert.deepEqual(seen.pairs, { tried: 1, direct: 1, none: 0 });
    assert.equal(seen.attempts.none, 0);
    assert.deepEqual(seen.noPath, {});
  }
});
