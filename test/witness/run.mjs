import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, readFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { connect as tcpConnect } from 'node:net';
import { join, extname, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { INTERNET, SECOND, createInternet, createHost, blockUdp, unblockUdp, blockBetween, degrade, heal } from './net.mjs';
import { DIRECT_ROUNDS } from '../../src/direct.js';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '../..');
const ORIGIN = 'http://localhost:4173';
const PUBLIC_RELAYS = ['wss://relay.primal.net', 'wss://relay.snort.social', 'wss://relay.nostr.net', 'wss://nostr.sathoarder.com', 'wss://purplerelay.com'];
const TURN_USER = 'witness';
const TURN_PASSWORD = 'witness';
const ICE = [
  { urls: 'stun:' + INTERNET + ':3478' },
  { urls: 'stun:' + SECOND + ':3478' },
  { urls: ['turn:' + INTERNET + ':3478?transport=udp', 'turn:' + INTERNET + ':3478?transport=tcp'], username: TURN_USER, credential: TURN_PASSWORD }
];

const cleanups = [];
const clients = [];
let turnLog = '';
let scenario = '';

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const measure = (values) => console.log('MEASURE scenario=' + scenario + ' ' + Object.entries(values).map(([k, v]) => k + '=' + (typeof v === 'object' ? JSON.stringify(v) : v)).join(' '));
const check = (condition, message) => { if (!condition) throw new Error('assertion failed: ' + message); console.log('ok: ' + message); };

const bounded = (promise, ms, label) => {
  let timer;
  const limit = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timed out after ' + ms + ' ms: ' + label)), ms); });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
};

const until = async (label, ms, condition) => {
  const began = Date.now();
  for (;;) {
    if (await condition()) return Date.now() - began;
    if (Date.now() - began > ms) throw new Error('timed out after ' + ms + ' ms: ' + label);
    await sleep(500);
  }
};

const startTurn = async () => {
  const child = spawn('turnserver', [
    '-n', '--listening-ip', INTERNET, '--listening-ip', SECOND, '--relay-ip', INTERNET, '--listening-port', '3478',
    '--lt-cred-mech', '--user', TURN_USER + ':' + TURN_PASSWORD, '--realm', 'witness', '--allowed-peer-ip', '10.90.0.0-10.90.0.255',
    '--no-tls', '--no-dtls', '--no-cli', '--verbose', '--simple-log', '--log-file', 'stdout', '--pidfile', join(tmpdir(), 'ww-turn.pid')
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { turnLog += chunk; });
  cleanups.push(() => child.kill('SIGKILL'));
  await until('coturn listening', 20000, () => new Promise((done) => {
    const socket = tcpConnect(3478, INTERNET, () => { socket.destroy(); done(true); });
    socket.on('error', () => done(false));
  }));
};

const allocations = () => (turnLog.match(/ALLOCATE processed, success/g) || []).length;

const startRelay = async () => {
  const [{ EphemeralRelay }, { WebSocketServer }, { verifyEvent }] = await Promise.all([import('../../src/ephemeral-relay.js'), import('ws'), import('nostr-tools')]);
  const relay = new EphemeralRelay({ WebSocketServer, verifyEvent });
  await until('ephemeral relay listening', 10000, () => !!relay.port);
  cleanups.push(() => relay.close());
  return 'ws://' + INTERNET + ':' + relay.port;
};

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript' };
const serve = async (route) => {
  const path = new URL(route.request().url()).pathname;
  const file = path === '/' ? join(here, 'page.html') : path.startsWith('/src/') ? join(repo, path) : path.startsWith('/nm/') ? join(repo, 'node_modules', path.slice(4)) : null;
  try { await route.fulfill({ status: 200, contentType: TYPES[extname(file)] || 'text/javascript', body: await readFile(file) }); }
  catch { await route.fulfill({ status: 404, body: 'not found' }); }
};

const openClient = async (name, host = null) => {
  const { chromium } = await import('playwright');
  const options = { headless: true, args: ['--no-sandbox', '--disable-features=LocalNetworkAccessChecks', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'], timeout: 60000 };
  if (host) {
    const directory = await mkdtemp(join(tmpdir(), 'ww-chrome-'));
    const wrapper = join(directory, 'chrome.sh');
    await writeFile(wrapper, '#!/bin/sh\nexec ip netns exec ' + host.ns + ' "' + chromium.executablePath() + '" "$@"\n');
    await chmod(wrapper, 0o755);
    options.executablePath = wrapper;
  }
  const browser = await chromium.launch(options);
  cleanups.push(() => browser.close());
  const page = await browser.newPage();
  page.on('console', (message) => { if (message.type() === 'error') console.log('[' + name + ' console] ' + message.text()); });
  page.on('pageerror', (error) => console.log('[' + name + ' page error] ' + error.message));
  await page.route(ORIGIN + '/**', serve);
  await page.goto(ORIGIN + '/', { timeout: 30000 });
  await page.waitForFunction(() => !!window.witness, null, { timeout: 30000 });
  const call = (method, ...args) => bounded(page.evaluate(([m, a]) => window.witness[m](...a), [method, args]), 60000, name + '.' + method);
  const client = { name, host, browser, page, call, pubkey: '', gone: false };
  clients.push(client);
  return client;
};

const enterRoom = async (list, relays, iceServers) => {
  const room = 'witness-' + scenario + '-' + Date.now();
  const began = Date.now();
  await Promise.all(list.map(async (client) => { client.pubkey = await client.call('start', { relays, room, iceServers }); }));
  return began;
};

const nameOf = (pubkey) => clients.find((c) => c.pubkey === pubkey)?.name || (pubkey ? pubkey.slice(0, 8) : '-');
const pathOf = (from, to) => from.call('path', to.pubkey);
const logOf = (client) => client.call('log');
const warningsOf = async (client) => (await logOf(client)).filter((e) => e.type === 'warn' && /TURN/.test(e.text));
const relayCandidates = async (client) => (await logOf(client)).filter((e) => e.type === 'candidate' && e.kind === 'relay');
const pathIs = (from, to, ...wanted) => async () => wanted.includes((await pathOf(from, to)).path);
const both = (a, b, ...wanted) => async () => (await pathIs(a, b, ...wanted)()) && (await pathIs(b, a, ...wanted)());

const noTurnAtAll = async (list) => {
  for (const client of list) {
    check((await warningsOf(client)).length === 0, client.name + ' showed no TURN warning');
    check((await relayCandidates(client)).length === 0, client.name + ' gathered no relay candidate');
  }
  check(allocations() === 0, 'coturn granted no allocation (saw ' + allocations() + ')');
};

const delivered = async (from, to, label) => {
  const sent = await from.call('stopStream', to.pubkey);
  const arrived = async () => (await to.call('received', from.pubkey)).reliable;
  await until(label + ': all reliable messages arrive', 60000, async () => (await arrived()).length >= sent.accepted);
  await sleep(2000);
  const numbers = (await arrived()).map((m) => m.n);
  check(sent.accepted > 0 && numbers.length === sent.accepted && numbers.every((n, i) => n === i), label + ': ' + sent.accepted + ' reliable messages from ' + from.name + ' to ' + to.name + ', none lost, duplicated or reordered (received ' + numbers.length + ')');
  return sent;
};

const gapOf = async (to, from, since, till = Date.now()) => {
  const times = (await to.call('received', from.pubkey)).lossy.map((m) => m.t).filter((t) => t >= since && t <= till);
  return Math.max(0, ...[since, ...times, till].slice(1).map((t, i) => t - [since, ...times, till][i]));
};

const sayHello = async (a, b) => {
  await a.call('stream', b.pubkey);
  await b.call('stream', a.pubkey);
  await sleep(5000);
  await delivered(a, b, scenario);
  await delivered(b, a, scenario);
};

const pair = async (natA, natB) => {
  createInternet();
  await startTurn();
  const relay = await startRelay();
  const hosts = [createHost('a', 1, natA), createHost('b', 2, natB)];
  return { hosts, relay };
};

const openAll = (hosts) => Promise.all(hosts.map((host) => openClient(host.name.toUpperCase(), host)));

const cone = async () => {
  const { hosts, relay } = await pair('cone', 'cone');
  const [a, b] = await openAll(hosts);
  const began = await enterRoom([a, b], [relay], ICE);
  await until('cone pair direct', 90000, both(a, b, 'direct'));
  measure({ directMs: Date.now() - began });
  await sayHello(a, b);
  await sleep(15000);
  check(await both(a, b, 'direct')(), 'both sides report path direct');
  await noTurnAtAll([a, b]);
  measure({ outcome: 'direct', selectedA: await a.call('selected'), allocations: allocations() });
};

const symmetric = async () => {
  const { hosts, relay } = await pair('symmetric', 'cone');
  const [a, b] = await openAll(hosts);
  const began = await enterRoom([a, b], [relay], ICE);
  await until('symmetric/cone pair connected', 240000, both(a, b, 'direct', 'turn'));
  await sleep(15000);
  await until('symmetric/cone pair still connected', 60000, both(a, b, 'direct', 'turn'));
  const path = (await pathOf(a, b)).path;
  check((await pathOf(b, a)).path === path, 'both sides agree on path ' + path);
  measure({ outcome: path, connectedMs: Date.now() - began - 15000, selectedA: await a.call('selected'), allocations: allocations() });
  if (path === 'turn') {
    for (const client of [a, b]) check((await warningsOf(client)).length > 0, client.name + ' showed the TURN warning');
  } else {
    for (const client of [a, b]) check((await warningsOf(client)).length === 0, client.name + ' showed no TURN warning');
  }
  await sayHello(a, b);
};

const udpBlocked = async () => {
  const { hosts, relay } = await pair('cone', 'cone');
  blockUdp(hosts[0]);
  const [a, b] = await openAll(hosts);
  const began = await enterRoom([a, b], [relay], ICE);
  await until('udp-blocked pair on TURN', 240000, both(a, b, 'turn'));
  measure({ turnMs: Date.now() - began, selectedA: await a.call('selected'), selectedB: await b.call('selected') });
  for (const client of [a, b]) check((await warningsOf(client)).length > 0, client.name + ' showed the TURN warning');
  check(allocations() > 0, 'coturn granted an allocation (' + allocations() + ')');
  check((await a.call('selected')).some((p) => p.local === 'relay' && p.relayProtocol === 'tcp'), 'the UDP-blocked side reaches TURN over TCP');

  const offerer = a.pubkey > b.pubkey ? a : b;
  const offererLog = await logOf(offerer);
  const enabled = offererLog.findIndex((e) => (e.type === 'config' || e.type === 'pc') && e.turn);
  check(enabled >= 0, 'the offering side ' + offerer.name + ' enabled TURN at some point');
  const restarts = offererLog.slice(0, enabled).filter((e) => e.type === 'offer' && e.restart).length;
  check(restarts >= DIRECT_ROUNDS - 1, 'TURN was offered only after ' + DIRECT_ROUNDS + ' direct rounds (' + restarts + ' direct ICE restarts before it)');
  const warned = offererLog.find((e) => e.type === 'warn' && /every direct attempt/.test(e.text));
  check(!!warned, 'the offering side warned that every direct attempt failed');
  const early = [...await relayCandidates(a), ...await relayCandidates(b)].filter((e) => e.t < warned.t);
  check(early.length === 0, 'no relay candidate existed before every direct round had failed');
  measure({ directRestartsBeforeTurn: restarts, firstOfferToTurnMs: warned.t - offererLog.find((e) => e.type === 'offer').t });

  await a.call('stream', b.pubkey);
  await b.call('stream', a.pubkey);
  await sleep(8000);
  const onTurn = Date.now();
  unblockUdp(hosts[0]);
  await until('pair moves back to direct', 420000, both(a, b, 'direct'));
  const movedBack = Date.now();
  await sleep(10000);
  check(await both(a, b, 'direct')(), 'both sides stay on direct after moving back');
  measure({ backToDirectMs: movedBack - onTurn, gapAtoBms: await gapOf(b, a, onTurn), gapBtoAms: await gapOf(a, b, onTurn) });
  await delivered(a, b, 'TURN to direct');
  await delivered(b, a, 'TURN to direct');
  for (const client of [a, b]) {
    const closes = (await logOf(client)).filter((e) => e.t >= onTurn && (e.type === 'peer-close' || e.type === 'peer-closed'));
    check(closes.length === 0, client.name + ' kept the session while moving back to direct');
  }
};

const forwarded = async () => {
  createInternet();
  await startTurn();
  const relay = await startRelay();
  const hosts = [createHost('a', 1, 'cone'), createHost('b', 2, 'cone'), createHost('c', 3, 'none')];
  blockBetween(hosts[0], hosts[1]);
  const [a, b, c] = await openAll(hosts);
  const began = await enterRoom([a, b, c], [relay], ICE);
  const via = (from, to) => async () => { const p = await pathOf(from, to); return p.path === 'forwarded' && p.via === c.pubkey; };
  await until('A and B forwarded through C', 150000, async () => (await via(a, b)()) && (await via(b, a)()));
  measure({ forwardedMs: Date.now() - began });
  await a.call('stream', b.pubkey);
  await b.call('stream', a.pubkey);
  await sleep(70000);
  check((await via(a, b)()) && (await via(b, a)()), 'A and B still go through C after 70 s of direct attempts');
  check((await pathOf(a, c)).path === 'direct' && (await pathOf(b, c)).path === 'direct', 'A and B reach C directly');
  await noTurnAtAll([a, b, c]);

  const left = Date.now();
  await c.call('leave');
  await c.browser.close();
  c.gone = true;
  await until('A and B communicate after C left', 420000, both(a, b, 'turn'));
  const onTurn = Date.now();
  await sleep(10000);
  const gapAB = await gapOf(b, a, left);
  const gapBA = await gapOf(a, b, left);
  measure({ turnAfterDepartureMs: onTurn - left, gapAtoBms: gapAB, gapBtoAms: gapBA, allocations: allocations() });
  for (const client of [a, b]) check((await warningsOf(client)).length > 0, client.name + ' showed the TURN warning after C left');
  await delivered(a, b, 'forwarder departure');
  await delivered(b, a, 'forwarder departure');
};

const mesh = async () => {
  createInternet();
  await startTurn();
  const relay = await startRelay();
  const hosts = ['a', 'b', 'c', 'd', 'e'].map((name, i) => createHost(name, i + 1, 'cone'));
  blockBetween(hosts[0], hosts[1]);
  const bad = 'delay 150ms 10ms loss 3%';
  degrade(hosts[3], bad);
  const list = await openAll(hosts);
  const [a, b, c, d, e] = list;
  const began = await enterRoom(list, [relay], ICE);
  const live = () => list.filter((x) => !x.gone);
  const blocked = (x, y) => (x === a && y === b) || (x === b && y === a);

  const complete = async () => {
    for (const x of live()) for (const y of live()) {
      if (x === y) continue;
      const p = await pathOf(x, y);
      const viaLive = p.path === 'forwarded' && live().some((z) => z.pubkey === p.via);
      if (blocked(x, y) ? !viaLive : x === d || y === d ? !viaLive && p.path !== 'direct' : p.path !== 'direct') return false;
    }
    return true;
  };
  const changes = async (since, x, y) => (await logOf(x)).filter((ev) => ev.type === 'path' && ev.t >= since && ev.peer === y.pubkey);
  const allChanges = async (since) => {
    let n = 0;
    for (const x of live()) n += x === d ? 0 : (await logOf(x)).filter((ev) => ev.type === 'path' && ev.t >= since && ev.peer !== d.pubkey).length;
    return n;
  };
  const viaNow = async (x, y) => (await pathOf(x, y)).via;

  const steady = async (label, seconds) => {
    const since = Date.now();
    const seen = new Set();
    for (let i = 0; i < seconds; i += 1) {
      for (const [x, y] of [[a, b], [b, a]]) seen.add(nameOf(await viaNow(x, y)));
      await sleep(1000);
    }
    const flaps = (await changes(since, a, b)).length + (await changes(since, b, a)).length;
    measure({ phase: label, via: [...seen], flapsAB: flaps, pathChangesAwayFromD: await allChanges(since) });
    check(!seen.has('D'), label + ': the clearly worse forwarder D was not chosen (chosen: ' + [...seen].join(',') + ')');
    check(flaps <= 2, label + ': A-B path does not flap (' + flaps + ' changes in ' + seconds + ' s)');
  };

  const movesOff = async (label, worse, act) => {
    const since = Date.now();
    await act();
    await until(label + ': A-B leaves ' + worse.name, 90000, async () => {
      for (const [x, y] of [[a, b], [b, a]]) {
        const p = await pathOf(x, y);
        if (p.path !== 'forwarded' || p.via === worse.pubkey || p.via === d.pubkey) return false;
      }
      return true;
    });
    const switchedMs = Date.now() - since;
    await sleep(5000);
    measure({ phase: label, switchedMs, gapAtoBms: await gapOf(b, a, since), gapBtoAms: await gapOf(a, b, since), nowVia: nameOf(await viaNow(a, b)) });
  };

  await until('mesh converges', 180000, complete);
  await until('mesh stays converged for 10 s', 120000, async () => { const since = Date.now(); await sleep(10000); return (await allChanges(since)) === 0 && complete(); });
  measure({ convergedMs: Date.now() - began - 10000 });
  await a.call('stream', b.pubkey);
  await b.call('stream', a.pubkey);
  await sleep(5000);
  await steady('baseline', 30);

  const forwarderOf = async () => { const via = await viaNow(a, b); return list.find((x) => x.pubkey === via); };
  const first = await forwarderOf();
  check(first === c || first === e, 'the first forwarder is a good one (' + first?.name + ')');
  await movesOff('forwarder-degraded', first, () => degrade(first.host, 'delay 250ms 30ms loss 10%'));
  await steady('after-degrade', 20);

  heal(first.host);
  await sleep(20000);
  await steady('after-heal', 20);

  const second = await forwarderOf();
  await movesOff('forwarder-left', second, async () => {
    await second.call('leave');
    await second.browser.close();
    second.gone = true;
  });
  await steady('after-departure', 20);

  const third = await forwarderOf();
  const narrowed = Date.now();
  degrade(third.host, 'delay 20ms rate 400kbit');
  await sleep(45000);
  measure({ phase: 'narrow-bandwidth', narrowed: third.name, nowVia: nameOf(await viaNow(a, b)), gapAtoBms: await gapOf(b, a, narrowed), pathChangesAB: (await changes(narrowed, a, b)).length });
  heal(third.host);

  await delivered(a, b, 'mesh with departures');
  await delivered(b, a, 'mesh with departures');
  for (const client of live()) check((await warningsOf(client)).length === 0, client.name + ' showed no TURN warning');
  check(allocations() === 0, 'coturn granted no allocation (saw ' + allocations() + ')');
};

const voiceForwarded = async () => {
  createInternet();
  await startTurn();
  const relay = await startRelay();
  const hosts = [createHost('a', 1, 'cone'), createHost('b', 2, 'cone'), createHost('c', 3, 'none')];
  blockBetween(hosts[0], hosts[1]);
  const [a, b, c] = await openAll(hosts);
  const room = 'witness-voice-' + Date.now();
  const began = Date.now();
  for (const client of [a, b, c]) client.pubkey = await client.call('startVoice', { relays: [relay], room, iceServers: ICE });
  await Promise.all([a, b].map((client) => client.call('camera', true)));
  const via = (from, to) => async () => { const p = await pathOf(from, to); return p.path === 'forwarded' && p.via === c.pubkey; };
  await until('A and B forwarded through C', 180000, async () => (await via(a, b)()) && (await via(b, a)()));
  measure({ forwardedMs: Date.now() - began });
  const state = (at, of) => at.call('voiceState', of.pubkey);
  const flows = async (label) => {
    for (const [at, of] of [[a, b], [b, a]]) {
      const before = await state(at, of);
      await until(label + ': ' + at.name + ' keeps showing video from ' + of.name, 90000, async () => (await state(at, of)).framesShown >= before.framesShown + 50);
      check(true, label + ': ' + at.name + ' is shown video from ' + of.name);
    }
  };
  await flows('forwarded');
  for (const [at, of] of [[a, b], [b, a]]) {
    const seen = await state(at, of);
    check(seen.audio.received > 100, at.name + ' received forwarded voice (' + seen.audio.received + ' frames)');
    check(seen.video.received > 50, at.name + ' received forwarded video (' + seen.video.received + ' frames, ' + seen.video.keysAsked + ' key frames asked)');
    check(seen.participant?.hasVideo === true, at.name + ' lists ' + of.name + ' as showing video');
  }
  await noTurnAtAll([a, b, c]);
  await c.call('leave');
  await c.browser.close();
  c.gone = true;
  await until('A and B communicate after C left', 420000, both(a, b, 'turn'));
  await flows('over TURN after C left');
  for (const client of [a, b]) check((await warningsOf(client)).length > 0, client.name + ' showed the TURN warning after C left');
};

const turnToForwarded = async () => {
  createInternet();
  await startTurn();
  const relay = await startRelay();
  const hosts = [createHost('a', 1, 'cone'), createHost('b', 2, 'cone'), createHost('c', 3, 'none')];
  blockBetween(hosts[0], hosts[1]);
  const [a, b, c] = await openAll(hosts);
  const room = 'witness-' + scenario + '-' + Date.now();
  const join = async (client) => { client.pubkey = await client.call('start', { relays: [relay], room, iceServers: ICE }); };
  await Promise.all([join(a), join(b)]);
  await until('A and B on TURN while nobody can forward', 240000, both(a, b, 'turn'));
  await a.call('stream', b.pubkey);
  await b.call('stream', a.pubkey);
  await sleep(5000);
  const joined = Date.now();
  await join(c);
  const via = (from, to) => async () => { const p = await pathOf(from, to); return p.path === 'forwarded' && p.via === c.pubkey; };
  await until('A and B leave TURN for C', 150000, async () => (await via(a, b)()) && (await via(b, a)()));
  measure({ offTurnMs: Date.now() - joined });
  await sleep(30000);
  check((await via(a, b)()) && (await via(b, a)()), 'A and B stay on C and off TURN');
  measure({ gapAtoBms: await gapOf(b, a, joined), gapBtoAms: await gapOf(a, b, joined) });
  await delivered(a, b, 'TURN to forwarded');
  await delivered(b, a, 'TURN to forwarded');
};

const publicRelays = async () => {
  const [a, b] = await Promise.all([openClient('A'), openClient('B')]);
  const began = await enterRoom([a, b], PUBLIC_RELAYS, null);
  await until('two browsers direct over public relays', 150000, both(a, b, 'direct'));
  measure({ directMs: Date.now() - began, selectedA: await a.call('selected'), selectedB: await b.call('selected') });
  await sayHello(a, b);
  check(await both(a, b, 'direct')(), 'both browsers report path direct over public relays');
  for (const client of [a, b]) check((await warningsOf(client)).length === 0, client.name + ' showed no TURN warning');
};

const SCENARIOS = { cone, symmetric, 'udp-blocked': udpBlocked, forwarded, 'voice-forwarded': voiceForwarded, 'turn-to-forwarded': turnToForwarded, mesh, public: publicRelays };

const dump = async () => {
  for (const client of clients.filter((c) => !c.gone)) {
    try {
      const events = (await logOf(client)).filter((e) => e.type !== 'candidate');
      console.log('--- ' + client.name + ' ' + client.pubkey.slice(0, 8));
      for (const event of events.slice(-80)) console.log(JSON.stringify(event));
    } catch (error) { console.log('could not read ' + client.name + ': ' + error.message); }
  }
  console.log('--- coturn (tail)\n' + turnLog.slice(-4000));
};

const main = async () => {
  setTimeout(() => { console.error('witness: overall deadline passed'); process.exit(2); }, 22 * 60000).unref();
  let code = 0;
  try {
    await SCENARIOS[scenario]();
    console.log('PASS ' + scenario);
  } catch (error) {
    code = 1;
    console.error('FAIL ' + scenario + ': ' + error.stack);
    await dump();
  }
  for (const cleanup of cleanups.reverse()) await bounded(Promise.resolve().then(cleanup), 10000, 'cleanup').catch(() => {});
  process.exit(code);
};

scenario = process.argv[2] || '';
if (scenario) {
  if (!SCENARIOS[scenario]) throw new Error('unknown scenario ' + scenario + '; one of ' + Object.keys(SCENARIOS).join(', '));
  main();
}
