import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Account } from '../src/account.js';

const HEX = 'a'.repeat(64);
const account = () => new Account({ relayPool: {}, auth: { addEventListener() {}, pubkey: '' }, nostrTools: {} });

test('the joined list in the private sync keeps only server ids', () => {
  const acct = account();
  const merged = acct._mergePrivate(acct.priv, { joined: [HEX + ':one', 'nope', 7, HEX + ':two'] });
  assert.deepEqual(merged.joined, [HEX + ':one', HEX + ':two']);
});

test('a server left on this device is not carried back in from the relays', () => {
  const acct = account();
  const left = HEX + ':left';
  const kept = HEX + ':kept';
  acct.leftJoined.add(left);
  assert.deepEqual(acct._joinedUnion([left, kept], [kept]), [kept]);
  assert.deepEqual(acct._joinedUnion([kept], [left]), [kept]);
});

const PK = 'e'.repeat(64);
const syncedAccount = (remote) => {
  const published = [];
  const pool = {
    subscribe: (id, filters, onEvent, onEose) => { setTimeout(() => { if (remote) onEvent(remote); onEose && onEose(); }, 5); },
    unsubscribe() {},
    eoseFromAll: (f) => f,
    publishAndWait: async (e) => { published.push(e); return true; },
  };
  const auth = { addEventListener() {}, pubkey: PK, isLoggedIn: () => true, sign: async (e) => ({ ...e, id: 'f'.repeat(64), pubkey: PK }) };
  const acct = new Account({ relayPool: pool, auth, nostrTools: {} });
  acct._encrypt = async (s) => s;
  acct._decrypt = async (s) => s;
  return { acct, published };
};
const record = (data, at) => ({ id: 'd'.repeat(64), pubkey: PK, kind: 30078, created_at: at, tags: [['d', 'x']], content: JSON.stringify(data) });

test('a join right after boot keeps the synced settings a slow relay still holds', async () => {
  const { acct, published } = syncedAccount(record({ customStatus: { text: 'kept', emoji: '', expiresAt: 0 }, joined: [] }, 1000));
  acct.joinedSource = () => [HEX + ':new'];
  await acct._pushMembership();
  assert.equal(published.length, 1);
  const sent = JSON.parse(published[0].content);
  assert.equal(sent.customStatus.text, 'kept');
  assert.deepEqual(sent.joined, [HEX + ':new']);
});

test('nothing is pushed when the synced list already holds the servers', async () => {
  const { acct, published } = syncedAccount(record({ joined: [HEX + ':one'] }, 1000));
  acct.joinedSource = () => [HEX + ':one'];
  await acct._pushMembership();
  assert.equal(published.length, 0);
});
