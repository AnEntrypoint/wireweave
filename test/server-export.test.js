import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocketServer, WebSocket } from 'ws';
import * as NostrTools from 'nostr-tools';
import { EphemeralRelay } from '../src/ephemeral-relay.js';
import { createWireweave } from '../src/wireweave.js';
import { parseTemplate, extraForEveryone } from '../src/server-export.js';

// The state machines belong to calls, which this does not make.
const XState = new Proxy(function stand() {}, { get: (_, key) => (key === 'then' ? undefined : XState), apply: () => XState, construct: () => XState });
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn) => { for (let i = 0; i < 300; i++) { if (await fn()) return true; await pause(30); } return false; };
const memory = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) }; };
const relayAt = () => { const port = 20000 + Math.floor(Math.random() * 20000); return { port, relay: new EphemeralRelay({ WebSocketServer, port }) }; };
const client = async (port, secret) => {
  const ww = createWireweave({ nostrTools: NostrTools, xstate: XState, storage: memory(), relays: ['ws://127.0.0.1:' + port], WebSocketImpl: WebSocket, mediaDevices: {} });
  if (secret) ww.auth.importKey(secret); else ww.auth.generateKey();
  ww.pool.autoRotate = false;
  ww.pool.connect();
  await until(() => ww.pool.connectedCount() === 1);
  return ww;
};
const done = (...clients) => { for (const c of clients) c.pool.disconnect(); };

test('a backup restores a server to empty relays, never over a newer record, and a template makes its shape again', async () => {
  const one = relayAt(); const two = relayAt();
  const owner = await client(one.port);
  const clients = [owner];
  try {
    await owner.servers.create('Garden');
    const sid = owner.servers.servers.at(-1).id;
    owner.channels.load(sid);
    assert.ok(await until(() => owner.channels.channels.length));
    const made = await owner.channels.create('seeds', 'text');
    await owner.channels.update(made.id, { topic: 'what to plant' });
    owner.roles.subscribe(sid);
    await owner.roles.saveRole(sid, { id: 'gardener', name: 'Gardener', position: 300, allow: ['manage-messages'] });
    await owner.roles.setOverride(sid, made.id, 'gardener', { allow: ['send'], deny: [] });
    await owner.invites.setSlowmode(sid, made.id, 30);
    const banned = NostrTools.getPublicKey(NostrTools.generateSecretKey());
    await owner.bans.ban(sid, banned);
    await pause(400);

    const file = await owner.serverExport.backup(sid);
    const secret = owner.auth.privkey;
    const hex = typeof secret === 'string' ? secret : Buffer.from(secret).toString('hex');
    assert.ok(!file.includes(hex) && !/"invite"|nsec1|webhook/i.test(file));
    const { events } = owner.serverExport.parseBackup(file, sid);
    assert.ok(events.length >= 5, String(events.length));

    assert.throws(() => owner.serverExport.parseBackup(file.replace('what to plant', 'what to plans'), sid), /signature/);
    assert.throws(() => owner.serverExport.parseBackup(file, sid + 'x'), /another server/);

    // To an empty relay, by the owner's key.
    const moved = await client(two.port, hex);
    clients.push(moved);
    const plan = await moved.serverExport.plan(sid, events);
    assert.ok(plan.skippedGrants >= 0 && plan.older.length === 0 && plan.publish.length > 0);
    const sent = await moved.serverExport.restore(plan.publish, { gapMs: 5 });
    assert.deepEqual([sent.refused, sent.stopped], [0, false]);
    const second = await client(two.port);
    clients.push(second);
    second.channels.load(sid);
    second.roles.subscribe(sid);
    second.bans.subscribe(sid);
    assert.ok(await until(() => second.channels.channels.some((c) => c.name === 'seeds' && c.topic === 'what to plant')), 'channels');
    assert.ok(await until(() => second.policy.state(sid).roles.get('gardener')?.allow.has?.('manage-messages') || [...(second.policy.state(sid).roles.get('gardener')?.allow || [])].includes('manage-messages')), 'role');
    assert.ok(await until(() => second.policy.state(sid).banned.has(banned)), 'ban');

    // The same file again publishes nothing; after a newer change its older record is held back.
    assert.equal((await moved.serverExport.plan(sid, events)).publish.length, 0);
    await pause(1100);
    await owner.channels.update(made.id, { topic: 'changed since' });
    await pause(400);
    const again = await owner.serverExport.plan(sid, events);
    assert.equal(again.older.length, 1);
    assert.equal(again.publish.length, 0);

    const template = owner.serverExport.template(sid, { name: 'Garden' });
    assert.ok(!template.includes(banned) && !template.includes(owner.auth.pubkey));
    const shape = parseTemplate(template);
    const maker = await client(one.port);
    clients.push(maker);
    const result = await maker.serverExport.applyTemplate({ ...shape, everyone: [...shape.everyone, 'ban'] }, { name: 'Second garden' });
    assert.deepEqual(result.leftOut, ['ban']);
    assert.ok(await until(() => maker.channels.channels.some((c) => c.name === 'seeds' && c.topic === 'changed since')), 'template channels');
    const state = maker.policy.state(result.serverId);
    assert.ok([...state.roles.get('gardener').allow].includes('manage-messages'));
    assert.ok(![...state.roles.get('everyone').allow].includes('ban'));
    const seeds = maker.channels.channels.find((c) => c.name === 'seeds');
    assert.equal(state.rules.slowmode.get(seeds.id).seconds, 30);
    assert.ok(state.overrides.has(seeds.id + ':gardener'));
    assert.equal(state.banned.size, 0);

    const raw = JSON.parse(template);
    assert.deepEqual(extraForEveryone(parseTemplate(JSON.stringify({ ...raw, everyone: [...raw.everyone, 'kick'] }))), ['kick']);
    assert.throws(() => parseTemplate(JSON.stringify({ ...raw, roles: [{ key: 'x', name: 'x', color: '', position: 5, allow: ['fly'] }] })), /does not exist/);
    assert.throws(() => parseTemplate(JSON.stringify({ ...raw, members: [] })), /unknown field/);
  } finally {
    done(...clients);
    for (const r of [one, two]) try { r.relay.close(); } catch {}
  }
});
