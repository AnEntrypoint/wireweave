import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Unread } from '../src/unread.js';

const SID = 'b'.repeat(64) + ':srv';
const now = () => Math.floor(Date.now() / 1000);
const memory = (init = {}) => { const m = new Map(Object.entries(init)); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v), removeItem: (k) => m.delete(k) }; };
const make = (storage) => {
  const subs = [];
  const pool = { subscribe: (id, filters, onEvent) => subs.push({ id, filters, onEvent }), unsubscribe() {}, eoseFromAll: (f) => f };
  const u = new Unread({ relayPool: pool, auth: { pubkey: 'c'.repeat(64) }, storage });
  return { u, subs };
};
const unreadSub = (subs) => subs.filter((s) => s.id === 'unread-' + SID).pop();

test('a server this device has never seen asks only from now, not a week back', async () => {
  const { u, subs } = make(memory());
  await u.start(SID, [{ id: 'general' }, { id: 'quiet' }]);
  assert.ok(unreadSub(subs).filters[0].since >= now() - 2);
});

test('a server this device already read keeps the week for its unread channels', async () => {
  const storage = memory({ ['wireweave.unread.' + 'c'.repeat(64)]: JSON.stringify({ [SID + '|general']: now() - 60 }) });
  const { u, subs } = make(storage);
  await u.start(SID, [{ id: 'general' }, { id: 'quiet' }]);
  assert.ok(unreadSub(subs).filters[0].since <= now() - 7 * 24 * 3600 + 2);
});

test('only messages after the first sight count on a new device', async () => {
  const { u, subs } = make(memory());
  await u.start(SID, [{ id: 'general' }]);
  const sub = unreadSub(subs);
  const hex = sub.filters[0]['#e'][0];
  const msg = (id, at) => ({ id, pubkey: 'd'.repeat(64), created_at: at, kind: 42, tags: [['e', hex, '', 'root']], content: 'x' });
  sub.onEvent(msg('1'.repeat(64), now() - 3600));
  sub.onEvent(msg('2'.repeat(64), now() + 5));
  assert.equal(u.countFor('general'), 1);
});

test('opening a channel of a new server first does not make its other channels a week old', async () => {
  const { u, subs } = make(memory());
  u.serverId = SID;
  u.setActive('general');
  u.serverId = null;
  await u.start(SID, [{ id: 'general' }, { id: 'quiet' }]);
  assert.ok(unreadSub(subs).filters[0].since >= now() - 2);
});
