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
  const sent = []; const met = []; const events = [];
  const self = new VoiceSession({ auth: { pubkey: me, sign: async (t) => ({ ...t, pubkey: me }) }, relayPool: { publish: (e) => sent.push(e) }, xstate: {}, fsm: {}, mediaDevices: {}, portMapper: null });
  Object.assign(self, {
    links: { stay, mesh: null, offerFlags: () => ({}), routes: { admits: () => true } }, roomId: 'zellousroom', _joinTs: 5,
    _dbg: () => {}, _reflexiveAddrs: () => [{ addr: '203.0.113.7', port: 4000 }], _maybeConnect: (pk) => met.push(pk),
    _emit: (type, detail) => events.push([type, detail]),
  });
  return { self, sent, met, events };
};

test('a signal is sealed to the peer or not sent at all', async () => {
  const { a, B } = pair();
  const { self, sent, events } = session(person(), a);
  await self._publishSignal(B, 'offer', { sdp: 'a=ice-pwd:secret candidate 10.1.2.3' });
  await self._publishSignal(person(), 'offer', { sdp: 'v=0' });
  assert.equal(sent.length, 1);
  const [shut] = sent;
  assert.ok(!/secret|10\.1\.2\.3|203\.0\.113\.7|offer/.test(shut.content + shut.tags.find((t) => t[0] === 'd')[1]));
  assert.ok(Number(shut.tags.find((t) => t[0] === 'expiration')[1]) > Date.now() / 1000 + 86000);
  assert.deepEqual(events.map(([type, d]) => [type, d.stage]), [['peer-error', 'seal']]);
});

test('a plain signal is refused, from a stranger and from a known peer; the sealed one is taken, address included', () => {
  const { a, b, A, B } = pair();
  const { self, met, events } = session(B, b);
  const plain = (pubkey) => ({ pubkey, created_at: 0, content: JSON.stringify({ type: 'ice', data: [], since: 1 }) });
  self._handleSignal(plain(A));
  self._handleSignal(plain(person()));
  assert.equal(met.length, 0);
  assert.deepEqual(events.map(([type]) => type), ['signal-refused', 'signal-refused']);
  self._handleSignal({ pubkey: A, created_at: 0, content: JSON.stringify(a.seal(B, { type: 'ice', data: [], since: 1, reflexive: [{ addr: '198.51.100.2', port: 9 }] }, 'ice:1').content) });
  assert.deepEqual(met, [A]);
  assert.equal(self._reflexiveByPeer.get(A)[0].addr, '198.51.100.2');
});
