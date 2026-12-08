import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createState } from '../src/policy/resolve.js';
import { appealQueue, actionInForce, answerOf, appealReaders, appealTag } from '../src/appeals.js';

const key = (c) => c.repeat(64);
const [owner, person, stranger, mod] = ['a', 'b', 'c', 'd'].map(key);
const server = owner + ':s';
const state = (over = {}) => Object.assign(createState(server), {
  banned: new Set([person]), actions: [{ type: 'ban', target: person, by: owner, at: 100, id: key('1') }], ...over
});
let n = 0;
const event = (pubkey, head, content, at = 200) => ({ id: String(++n).padStart(64, '0'), pubkey, kind: 30078, created_at: at, tags: [['d', head + ':' + server + ':' + key('1')], ['s', server], ['t', appealTag(server)]], content: JSON.stringify(content) });
const appeal = (by, at) => event(by, 'zellous-appeal', { v: 1, boxes: {} }, at);
const answer = (by, said) => event(by, 'zellous-appeal-answer', { v: 1, answer: said, upTo: 200 }, 300);

test('only the person acted on can put an appeal in the queue, once', () => {
  const s = state();
  assert.equal(appealQueue({ events: [appeal(stranger)], serverId: server, state: s }).length, 0);
  const queue = appealQueue({ events: [appeal(person, 200), appeal(person, 250)], serverId: server, state: s });
  assert.deepEqual(queue.map((i) => i.appeal.at), [250]);
});

test('an answered appeal stays answered, and an answer without the power is ignored', () => {
  const s = state();
  const events = [appeal(person), answer(stranger, 'declined'), answer(person, 'accepted')];
  assert.equal(appealQueue({ events, serverId: server, state: s }).length, 1);
  const after = [...events, answer(owner, 'declined'), appeal(person, 400)];
  assert.equal(appealQueue({ events: after, serverId: server, state: s }).length, 0);
  assert.equal(answerOf({ events: after, serverId: server, state: s, action: s.actions[0] }).by, owner);
});

test('nothing to appeal once the action no longer holds; readers never include the person', () => {
  assert.equal(actionInForce(state({ banned: new Set() }), person), null);
  assert.equal(appealQueue({ events: [appeal(person)], serverId: server, state: state({ banned: new Set() }) }).length, 0);
  const s = state({ members: new Map([[mod, []], [person, []]]) });
  assert.deepEqual(appealReaders(s, s.actions[0]), [owner]);
});
