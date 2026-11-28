import assert from 'node:assert';
import { Servers, validIcon } from './src/servers.js';

const OWNER = 'a'.repeat(64);
const SID = OWNER + ':disc';
const ICON = 'https://cdn.discordapp.com/icons/1/abc.png';
let passed = 0;
const check = (label, cond) => { assert.ok(cond, label); passed++; console.log('  ok:', label); };

const ev = (id, created_at, name, icon) => ({ id, created_at, kind: 34550, pubkey: OWNER, content: '', tags: [['d', 'disc'], ['name', name], ['color', '#112233'], ...(icon === undefined ? [] : [['icon', icon]])] });
const make = () => {
  const store = new Map();
  const published = [];
  const pool = { subscribe() {}, publish: (e) => { published.push(e); return true; } };
  const auth = { pubkey: OWNER, sign: async (e) => ({ ...e, pubkey: OWNER, id: 'f'.repeat(60) + String(published.length).padStart(4, '0') }) };
  const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) };
  return { servers: new Servers({ relayPool: pool, auth, storage }), published, store };
};
const find = (s) => s.servers.find((x) => x.id === SID);

console.log('[1] arrival order: newest wins either way');
for (const order of [[0, 1], [1, 0]]) {
  const { servers } = make();
  const events = [ev('1'.repeat(64), 100, 'Discord Bridge'), ev('2'.repeat(64), 200, '247420', ICON)];
  order.forEach((i) => servers._handleEvent(events[i]));
  check('order ' + order + ' name 247420', find(servers).name === '247420');
  check('order ' + order + ' icon carried', find(servers).icon === ICON);
}

console.log('[2] equal created_at: lowest id wins either way');
for (const order of [[0, 1], [1, 0]]) {
  const { servers } = make();
  const events = [ev('b'.repeat(64), 300, 'High'), ev('1'.repeat(64), 300, 'Low')];
  order.forEach((i) => servers._handleEvent(events[i]));
  check('order ' + order + ' lowest id', find(servers).name === 'Low');
}

console.log('[3] same event redelivered does not re-emit');
{
  const { servers } = make();
  let updates = 0;
  servers.addEventListener('updated', () => updates++);
  const e = ev('3'.repeat(64), 400, 'Once', ICON);
  servers._handleEvent(e); servers._handleEvent(e);
  check('one update for duplicate', updates === 1);
}

console.log('[4] newer event without icon clears it');
{
  const { servers } = make();
  servers._handleEvent(ev('1'.repeat(64), 100, 'N', ICON));
  servers._handleEvent(ev('2'.repeat(64), 200, 'N'));
  check('icon null', find(servers).icon === null);
}

console.log('[5] icon validation');
for (const bad of ['javascript:alert(1)', 'http://x.test/a.png', 'https://x.test/a"b', 'https://x.test/a b', 'https://x.test/' + 'a'.repeat(500), 'https://', '', 42, null, undefined]) check('rejects ' + String(bad).slice(0, 30), validIcon(bad) === null);
check('accepts https', validIcon(ICON) === ICON);

console.log('[6] persisted entry without nameAt accepts first event');
{
  const { servers, store } = make();
  store.set('zn_servers', JSON.stringify([{ id: SID, name: 'old', iconColor: '#5865F2' }]));
  servers.load();
  servers._handleEvent(ev('1'.repeat(64), 50, 'fresh', ICON));
  check('stamped', find(servers).name === 'fresh' && find(servers).nameAt === 50);
}

console.log('[7] rename re-sends icon and stamps locally; echo of own event is ignored');
{
  const { servers, published } = make();
  servers._handleEvent(ev('1'.repeat(64), 100, 'N', ICON));
  await servers.rename(SID, 'Renamed');
  const tags = Object.fromEntries(published[0].tags);
  check('rename published icon', tags.icon === ICON && tags.name === 'Renamed');
  servers._handleEvent(ev('0'.repeat(64), 100, 'N', ICON));
  check('older relay copy cannot undo rename', find(servers).name === 'Renamed');
  servers._handleEvent(published[0]);
  check('own echo keeps rename', find(servers).name === 'Renamed' && find(servers).icon === ICON);
}

console.log('[8] create carries icon, drops invalid icon');
{
  const { servers, published } = make();
  await servers.create('With', '#5865F2', ICON);
  check('create published icon tag', published[0].tags.some((t) => t[0] === 'icon' && t[1] === ICON));
  check('create entry has icon', servers.servers[0].icon === ICON);
  await servers.create('Bad', '#5865F2', 'javascript:x');
  check('invalid icon not published', !published[1].tags.some((t) => t[0] === 'icon'));
}

console.log('\n' + passed + ' checks passed');
