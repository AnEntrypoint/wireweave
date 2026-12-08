import test from 'node:test';
import assert from 'node:assert/strict';
import * as NT from 'nostr-tools';
import { SEALED_VOICE, voiceStay } from '../src/voice-seal.js';
import { VoiceSession } from '../src/voice.js';

const person = () => NT.getPublicKey(NT.generateSecretKey());
const pair = () => { const a = voiceStay(NT), b = voiceStay(NT), A = person(), B = person(); a.learn(B, b.vk); b.learn(A, a.vk); return { a, b, A, B }; };

test('a box made between two stay keys opens at the other end only, and its address names no kind', async () => {
  const { a, b, A, B } = pair();
  const sealed = a.seal(B, { type: 'offer', data: { sdp: 'a=ice-pwd:secret' } }, 'offer:sdp');
  assert.equal(sealed.content.enc, SEALED_VOICE);
  assert.ok(!JSON.stringify(sealed.content).includes('secret'));
  assert.match(await sealed.slot, /^[0-9a-f]{16}$/);
  assert.equal(await sealed.slot, await a.seal(B, {}, 'offer:sdp').slot);
  assert.notEqual(await sealed.slot, await a.seal(B, {}, 'answer:sdp').slot);
  assert.equal(b.open(A, sealed.content).data.sdp, 'a=ice-pwd:secret');
  const other = voiceStay(NT); other.learn(A, a.vk);
  assert.equal(other.open(A, sealed.content), null);
  assert.equal(a.seal(person(), {}, 'offer:sdp'), null);
});

test('a box that arrives before its key is held, within bounds', () => {
  const stay = voiceStay(NT);
  const early = person();
  for (let i = 0; i < 40; i += 1) stay.hold(early, { id: i });
  assert.equal(stay.take(early).length, 32);
  assert.equal(stay.take(early).length, 0);
  stay.hold(early, { id: 'old' }, Date.now() - 16000);
  assert.equal(stay.take(early).length, 0);
  const strangers = Array.from({ length: 20 }, person);
  for (const s of strangers) stay.hold(s, {});
  assert.equal(strangers.filter((s) => stay.take(s).length).length, 16);
});

const session = (me, stay) => {
  const sent = []; const met = [];
  const self = Object.assign(Object.create(VoiceSession.prototype), {
    auth: { pubkey: me, sign: async (t) => ({ ...t, pubkey: me }) }, pool: { publish: (e) => sent.push(e) }, roomId: 'zellousroom', _joinTs: 5, _stay: stay,
    sfu: {}, peers: new Map(), participants: new Map(), _dbg: () => {}, _reflexiveAddrs: () => [{ addr: '203.0.113.7', port: 4000 }], _maybeConnect: (pk) => met.push(pk),
  });
  return { self, sent, met };
};

test('to a peer that showed a stay key nothing readable is sent; to one that showed none, as before and without an address added', async () => {
  const { a, B } = pair();
  const me = person();
  const { self, sent } = session(me, a);
  await self._publishSignal(B, 'offer', { sdp: 'a=ice-pwd:secret candidate 10.1.2.3' });
  const old = person();
  await self._publishSignal(old, 'offer', { sdp: 'v=0' });
  const [shut, open] = sent;
  assert.ok(!/secret|10\.1\.2\.3|203\.0\.113\.7|offer/.test(shut.content + shut.tags.find((t) => t[0] === 'd')[1]));
  const { n, ...plain } = JSON.parse(open.content);
  assert.deepEqual(plain, { type: 'offer', data: { sdp: 'v=0' }, since: 5 });
  assert.ok(n > 0);
  assert.ok(open.tags.find((t) => t[0] === 'd')[1].endsWith(':offer:sdp'));
  for (const e of sent) assert.ok(Number(e.tags.find((t) => t[0] === 'expiration')[1]) > Date.now() / 1000 + 86000);
});

test('after a stay key was seen a plain signal under that person is ignored; the sealed one is taken, address included', () => {
  const { a, b, A, B } = pair();
  const { self, met } = session(B, b);
  self.participants.set('nostr-' + A.slice(0, 12), {});
  const plain = { pubkey: A, created_at: 0, content: JSON.stringify({ type: 'ice', data: [], since: 1 }) };
  self._handleSignal(plain);
  assert.equal(met.length, 0);
  self._handleSignal({ pubkey: A, created_at: 0, content: JSON.stringify(a.seal(B, { type: 'ice', data: [], since: 1, reflexive: [{ addr: '198.51.100.2', port: 9 }] }, 'ice:1').content) });
  assert.deepEqual(met, [A]);
  assert.equal(self.sfu.reflexiveByPeer.get(A)[0].addr, '198.51.100.2');
  b.forget(A);
  self._handleSignal(plain);
  assert.deepEqual(met, [A, A]);
});
