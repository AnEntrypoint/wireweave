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
