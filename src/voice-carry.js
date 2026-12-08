// Voice between two people with no direct path, carried by a third who reaches both. The ends encode and seal each
// frame with a key made from their keys of this stay; the carrier forwards bytes it can neither open nor make.
// Behind a switch. The person with no path to the room's hub asks (carry-ask); the carrier, once it reaches both,
// tells each end (carry-open); frames then travel on a second, lossy data channel of the two connections it holds.
const MAGIC = 0xc4;
const VERSION = 1;
const HEAD = 66;
const IV = 12;
const SOURCE = 32;
const META = SOURCE + 4 + 8;
const ASK_MS = 20000;
const OPEN_EVERY_MS = 10000;
const CARRIED_PAIRS = 2;
const BYTES_PER_S = 200000;
const BUFFERED_MAX = 65536;
export const CARRY_CHANNEL = 'zellous-carry';
export const CARRY_CHANNEL_OPTIONS = { negotiated: true, id: 9, ordered: false, maxRetransmits: 0 };

const bytesOf = (hex) => Uint8Array.from(hex.match(/../g), (h) => parseInt(h, 16));
const hexOf = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

export const carrySupported = () => ['AudioEncoder', 'AudioDecoder', 'MediaStreamTrackProcessor', 'MediaStreamTrackGenerator', 'EncodedAudioChunk'].every((n) => typeof globalThis[n] === 'function') && !!globalThis.crypto?.subtle;

export const carryKey = async (secret, room) => {
  const subtle = globalThis.crypto.subtle;
  const base = await subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey']);
  const text = new TextEncoder();
  return subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: text.encode(room), info: text.encode(CARRY_CHANNEL) }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
};

const headOf = (from, to) => {
  const head = new Uint8Array(HEAD);
  head[0] = MAGIC; head[1] = VERSION;
  head.set(bytesOf(from), 2);
  head.set(bytesOf(to), 34);
  return head;
};

export const readHead = (frame) => (frame.length > HEAD + IV && frame[0] === MAGIC && frame[1] === VERSION ? { from: hexOf(frame.subarray(2, 34)), to: hexOf(frame.subarray(34, HEAD)) } : null);

// The head is in the clear for the carrier to route by, and authenticated so it cannot turn a frame round.
export const sealFrame = async (key, from, to, source, seq, at, data) => {
  const plain = new Uint8Array(META + data.length);
  plain.set(bytesOf(source), 0);
  const view = new DataView(plain.buffer);
  view.setUint32(SOURCE, seq);
  view.setFloat64(SOURCE + 4, at);
  plain.set(data, META);
  const head = headOf(from, to);
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(IV));
  const box = new Uint8Array(await globalThis.crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: head }, key, plain));
  const frame = new Uint8Array(HEAD + IV + box.length);
  frame.set(head, 0);
  frame.set(iv, HEAD);
  frame.set(box, HEAD + IV);
  return frame;
};

export const openFrame = async (key, frame) => {
  try {
    const plain = new Uint8Array(await globalThis.crypto.subtle.decrypt({ name: 'AES-GCM', iv: frame.subarray(HEAD, HEAD + IV), additionalData: frame.subarray(0, HEAD) }, key, frame.subarray(HEAD + IV)));
    const view = new DataView(plain.buffer);
    return { source: hexOf(plain.subarray(0, SOURCE)), seq: view.getUint32(SOURCE), at: view.getFloat64(SOURCE + 4), data: plain.subarray(META) };
  } catch { return null; }
};

const encodeTrack = (track, onChunk) => {
  const clone = track.clone();
  const reader = new MediaStreamTrackProcessor({ track: clone }).readable.getReader();
  let encoder = null;
  let stopped = false;
  (async () => {
    for (;;) {
      const { value, done } = await reader.read();
      if (done || stopped) { value?.close(); return; }
      if (!encoder) {
        encoder = new AudioEncoder({ output: (chunk) => { const data = new Uint8Array(chunk.byteLength); chunk.copyTo(data); onChunk(data, chunk.timestamp); }, error: () => {} });
        encoder.configure({ codec: 'opus', sampleRate: value.sampleRate, numberOfChannels: value.numberOfChannels, bitrate: 24000 });
      }
      if (encoder.state === 'configured') encoder.encode(value);
      value.close();
    }
  })().catch(() => {});
  return { track, stop() { stopped = true; reader.cancel().catch(() => {}); clone.stop(); try { encoder?.close(); } catch {} } };
};

const playTrack = () => {
  const track = new MediaStreamTrackGenerator({ kind: 'audio' });
  const writer = track.writable.getWriter();
  const decoder = new AudioDecoder({ output: (data) => { writer.write(data).catch(() => data.close()); }, error: () => {} });
  decoder.configure({ codec: 'opus', sampleRate: 48000, numberOfChannels: 1 });
  return {
    track,
    push(data, at) { if (decoder.state === 'configured') decoder.decode(new EncodedAudioChunk({ type: 'key', timestamp: at, data })); },
    stop() { try { decoder.close(); } catch {} writer.close().catch(() => {}); track.stop(); },
  };
};

export const createCarry = (session) => {
  let on = false;
  const reached = new Set();
  const carrying = new Map();
  const links = new Map();
  let asked = null;
  const tried = new Set();
  const counts = { forwarded: 0, sent: 0, received: 0, refused: 0 };
  const connected = (pk) => session.peers.get(pk)?.pc?.connectionState === 'connected';
  const open = (pk) => connected(pk) && session.peers.get(pk).carryDc?.readyState === 'open';
  const me = () => session.auth.pubkey;

  const candidates = (hub) => [...session.sfu.seen].filter(([pk, s]) => pk !== hub && s.carry && !tried.has(pk)).sort((a, b) => b[1].cls - a[1].cls || (a[0] > b[0] ? -1 : 1)).map(([pk]) => pk);

  const ask = (hub) => {
    const carrier = candidates(hub)[0];
    if (!carrier) return false;
    tried.add(carrier);
    asked = { hub, carrier, at: Date.now() };
    session._dbg('carry-ask', { carrier: carrier.slice(0, 6), hub: hub.slice(0, 6) });
    session._maybeConnect(carrier, true);
    session._publishSignal(carrier, 'carry-ask', { hub });
    return true;
  };

  const drop = (other, why) => {
    const link = links.get(other);
    if (!link) return;
    links.delete(other);
    session._dbg('carry-drop', { peer: other.slice(0, 6), why });
    for (const e of link.out.values()) e.stop();
    for (const [source, p] of link.in) { p.stop(); if (session.relayed.get(source)?.carried) session._dropRelayed(source); }
  };

  const begin = async (other, via) => {
    const secret = session._stay?.pairSecret(other);
    if (!secret || links.has(other)) return;
    const link = { via, key: null, out: new Map(), in: new Map(), seqs: new Map() };
    links.set(other, link);
    link.key = await carryKey(secret, session.roomId);
    session._dbg('carry-begin', { peer: other.slice(0, 6), via: via.slice(0, 6) });
    sync();
  };

  // What an end hands over: its own voice, and from the hub also everyone it forwards.
  const sourcesFor = (other, link) => {
    const out = new Map();
    const own = session._outTrack();
    if (own) out.set(me(), own);
    if (session.sfu.hub === me()) for (const [pk, peer] of session.peers) if (pk !== other && pk !== link.via && peer.remoteTrack?.readyState === 'live') out.set(pk, peer.remoteTrack);
    return out;
  };

  const feed = (other, link) => {
    if (!link.key) return;
    const wanted = sourcesFor(other, link);
    for (const [source, e] of link.out) if (wanted.get(source) !== e.track) { e.stop(); link.out.delete(source); }
    for (const [source, track] of wanted) {
      if (link.out.has(source)) continue;
      let seq = 0;
      link.out.set(source, encodeTrack(track, (data, at) => {
        const dc = session.peers.get(link.via)?.carryDc;
        if (dc?.readyState !== 'open' || dc.bufferedAmount > BUFFERED_MAX) return;
        seq += 1;
        sealFrame(link.key, me(), other, source, seq, at, data).then((frame) => { if (dc.readyState === 'open') { dc.send(frame); counts.sent += 1; } }).catch(() => {});
      }));
    }
  };

  const sync = () => {
    if (!on) return;
    for (const [asker, entry] of carrying) {
      if (session.sfu.hub !== entry.hub || !session.sfu.seen.has(asker)) { carrying.delete(asker); continue; }
      if (!open(asker) || !open(entry.hub) || Date.now() - entry.toldAt < OPEN_EVERY_MS) continue;
      entry.toldAt = Date.now();
      session._publishSignal(asker, 'carry-open', { peer: entry.hub });
      session._publishSignal(entry.hub, 'carry-open', { peer: asker });
    }
    for (const [other, link] of links) {
      if (connected(other)) drop(other, 'direct');
      else if (!session.sfu.seen.has(other)) drop(other, 'left');
      else if (!session.peers.has(link.via)) drop(other, 'carrier-gone');
      else if (session.sfu.hub !== me() && session.sfu.hub !== other) drop(other, 'hub-changed');
      else feed(other, link);
    }
    if (asked && !links.has(asked.hub) && Date.now() - asked.at > ASK_MS) {
      const { hub } = asked;
      asked = null;
      if (session.sfu.hub === hub && !connected(hub) && !ask(hub)) session._sfuOnHubLost(true, 'no-carrier');
    }
  };

  return {
    get on() { return on; },
    set(value) {
      on = !!value && carrySupported();
      if (!on) this.stop();
      return on;
    },
    reached(pk) { reached.add(pk); },
    // Whether the hub is to be kept though no connection to it can be made.
    holds(hub) {
      if (!on || !hub || hub === me()) return false;
      if (links.has(hub)) return true;
      if (reached.has(hub) || !session._stay) return false;
      if (asked?.hub === hub) return true;
      return ask(hub);
    },
    holding(hub) { return links.has(hub) || asked?.hub === hub; },
    keeps(pk) { return carrying.has(pk) || asked?.carrier === pk || [...links.values()].some((l) => l.via === pk); },
    carried(pk) { return links.has(pk); },
    signal(from, type, data) {
      if (!on || !data) return;
      if (type === 'carry-ask') {
        const hub = data.hub;
        if (hub !== session.sfu.hub || hub === me() || hub === from || !connected(hub) || !session.sfu.seen.has(from)) return;
        if (!carrying.has(from) && carrying.size >= CARRIED_PAIRS) return;
        carrying.set(from, { hub, toldAt: 0, bucket: 0, second: 0 });
        session._maybeConnect(from, true);
      } else if (type === 'carry-open') {
        const other = data.peer;
        const wanted = (asked?.carrier === from && asked.hub === other) || (session.sfu.hub === me() && connected(from) && session.sfu.seen.has(other) && !connected(other));
        if (wanted) begin(other, from).catch((e) => session._dbg('carry-fail', { err: String(e?.message).slice(0, 80) }));
      }
    },
    channel(peer, from, dc) {
      peer.carryDc = dc;
      dc.binaryType = 'arraybuffer';
      dc.onmessage = (event) => { this.frame(from, new Uint8Array(event.data)).catch(() => {}); };
    },
    async frame(from, frame) {
      const head = on && readHead(frame);
      if (!head) return;
      if (head.to !== me()) {
        const entry = [[head.from, head.to], [head.to, head.from]].map(([asker, hub]) => (carrying.get(asker)?.hub === hub ? carrying.get(asker) : null)).find(Boolean);
        const dc = session.peers.get(head.to)?.carryDc;
        if (!entry || from !== head.from || dc?.readyState !== 'open' || dc.bufferedAmount > BUFFERED_MAX) { counts.refused += 1; return; }
        const second = Math.floor(Date.now() / 1000);
        if (entry.second !== second) { entry.second = second; entry.bucket = 0; }
        entry.bucket += frame.length;
        if (entry.bucket > BYTES_PER_S) { counts.refused += 1; return; }
        counts.forwarded += 1;
        dc.send(frame);
        return;
      }
      const link = links.get(head.from);
      const got = link?.key && link.via === from ? await openFrame(link.key, frame) : null;
      // Only the hub speaks for others, and a frame played once is not played again.
      if (!got || (got.source !== head.from && head.from !== session.sfu.hub) || got.source === me() || got.seq <= (link.seqs.get(got.source) || 0)) { counts.refused += 1; return; }
      if (links.get(head.from) !== link) return;
      link.seqs.set(got.source, got.seq);
      counts.received += 1;
      let player = link.in.get(got.source);
      if (!player) {
        link.in.set(got.source, player = playTrack());
        const stream = new MediaStream([player.track]);
        const direct = session.peers.get(got.source);
        if (direct && direct.pc?.connectionState !== 'connected') { direct.remoteStream = null; direct.remoteTrack = null; }
        session._attachRelayed(from, got.source, { track: player.track }, stream);
        const entry = session.relayed.get(got.source);
        entry.carried = true;
        session._setConnectionQuality(got.source, 'fair');
        session._sfuRelayAll();
      }
      player.push(got.data, got.at);
    },
    // Voices that came by a carrier, for the hub to forward like any other; the carrier is not sent its own copy.
    sources() {
      return [...links].filter(([pk, l]) => l.in.has(pk)).map(([pk, l]) => [pk, { remoteTrack: l.in.get(pk).track, videoOn: false, carrier: l.via }]);
    },
    left(pk) {
      drop(pk, 'left');
      carrying.delete(pk);
      reached.delete(pk);
      tried.delete(pk);
      if (asked?.carrier === pk || asked?.hub === pk) asked = null;
    },
    sync,
    status: () => ({ on, asked: asked ? { hub: asked.hub.slice(0, 6), carrier: asked.carrier.slice(0, 6) } : null, links: [...links].map(([pk, l]) => ({ peer: pk.slice(0, 6), via: l.via.slice(0, 6) })), carrying: [...carrying].map(([pk, e]) => ({ peer: pk.slice(0, 6), hub: e.hub.slice(0, 6) })), ...counts }),
    stop() {
      for (const other of [...links.keys()]) drop(other, 'stop');
      carrying.clear(); reached.clear(); tried.clear();
      asked = null;
    },
  };
};
