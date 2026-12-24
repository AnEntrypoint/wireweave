import { KIND } from './linkage.js';
import { browserCarryCodec } from './voice-carry-codec.js';

export const FORWARD_TICK_MS = 500;
export const FORWARD_OVERLAP_MS = 2000;
const GROWING_TICKS = 2;
const STAMP = 8;

const audioSenders = (pc) => (pc?.getTransceivers?.() || []).filter((t) => t.receiver?.track?.kind === 'audio').map((t) => t.sender).filter(Boolean);

export const inboundPackets = async (pc, kind) => {
  if (typeof pc.getStats !== 'function') return null;
  const report = await pc.getStats();
  let packets = 0;
  report.forEach((r) => { if (r.type === 'inbound-rtp' && r.kind === kind) packets += r.packetsReceived || 0; });
  return packets;
};

export const createVoiceForward = (session, { codec: given, now = () => Date.now() } = {}) => {
  let injected = given;
  const codec = () => (injected !== undefined ? injected : browserCarryCodec());
  const sending = new Map();
  const heard = new Map();
  const quiet = new Map();
  const counts = { sent: 0, received: 0, refused: 0 };
  let encoder = null;
  let timer = null;
  let stopped = false;

  const connected = (pk) => session.peers.get(pk)?.pc?.connectionState === 'connected';
  const pathOf = (pk) => session.links.mesh?.pathOf(pk).path || 'none';

  const silence = (pk) => {
    const peer = session.peers.get(pk);
    if (!peer) return;
    peer.muzzled = true;
    for (const sender of audioSenders(peer.pc)) if (sender.track) sender.replaceTrack(null)?.catch?.(() => {});
  };

  const restore = (pk) => {
    const peer = session.peers.get(pk);
    if (!peer?.muzzled) return;
    peer.muzzled = false;
    const track = session._outTrack();
    const sender = audioSenders(peer.pc)[0];
    if (track && sender) sender.replaceTrack(track)?.catch?.(() => {});
  };

  const stopEncoder = () => { encoder?.handle.stop(); encoder = null; };

  const send = (data, at) => {
    if (!sending.size || (session.muted && !session.clipsPlaying())) return;
    const payload = new Uint8Array(STAMP + data.length);
    new DataView(payload.buffer).setFloat64(0, at);
    payload.set(data, STAMP);
    session.links.mesh?.multicast([...sending.keys()], KIND.VOICE, payload);
    counts.sent += 1;
  };

  const feed = () => {
    const track = sending.size ? session._outTrack() : null;
    const made = track ? codec() : null;
    if (!made) return stopEncoder();
    if (encoder?.track === track) return;
    stopEncoder();
    try { encoder = { track, handle: made.encode(track, send) }; } catch (e) { session._dbg('forward-encode-fail', { err: String(e?.message).slice(0, 80) }); }
  };

  const sync = () => {
    if (stopped) return;
    const wanted = new Set();
    if (codec()) for (const pk of session.pubkeyByShortId.values()) if (pathOf(pk) === 'forwarded' && session._admits(pk)) wanted.add(pk);
    for (const pk of wanted) { sending.set(pk, { until: null }); silence(pk); }
    for (const [pk, entry] of sending) {
      if (wanted.has(pk)) continue;
      if (pathOf(pk) === 'none' || !codec()) { sending.delete(pk); restore(pk); continue; }
      if (!connected(pk)) continue;
      restore(pk);
      entry.until ??= now() + FORWARD_OVERLAP_MS;
      if (now() >= entry.until) sending.delete(pk);
    }
    feed();
  };

  const drop = (pk) => {
    const entry = heard.get(pk);
    if (!entry) return;
    heard.delete(pk);
    try { entry.player.stop(); } catch {}
    session._dropRelayed(pk);
  };

  const check = async () => {
    for (const [pk, entry] of heard) {
      const peer = session.peers.get(pk);
      if (!peer?.arrived || !connected(pk)) { entry.packets = null; entry.growing = 0; continue; }
      let packets;
      try { packets = await inboundPackets(peer.pc, 'audio'); } catch { continue; }
      if (heard.get(pk) !== entry || session.peers.get(pk) !== peer) continue;
      entry.growing = packets !== null && entry.packets !== null && packets > entry.packets ? entry.growing + 1 : 0;
      entry.packets = packets;
      if (packets !== null && entry.growing < GROWING_TICKS) continue;
      quiet.set(pk, now() + FORWARD_OVERLAP_MS);
      session._directAudio(peer, pk, peer.fsm);
      drop(pk);
      session._applyPlaybackMute();
      session._setConnectionQuality(pk, 'good');
    }
  };

  const receive = (from, payload) => {
    if (stopped || payload.length <= STAMP || !session._admits(from)) { counts.refused += 1; return; }
    if (quiet.get(from) > now() && connected(from)) return;
    let entry = heard.get(from);
    if (!entry) {
      const made = codec();
      if (!made) return;
      let player;
      try { player = made.decode(); } catch (e) { session._dbg('forward-decode-fail', { err: String(e?.message).slice(0, 80) }); return; }
      heard.set(from, entry = { player, packets: null, growing: 0 });
      session._attachRelayed(from, player);
      session._setConnectionQuality(from, 'fair');
    }
    counts.received += 1;
    entry.player.push(payload.slice(STAMP), new DataView(payload.buffer, payload.byteOffset, STAMP).getFloat64(0));
  };

  return {
    get capable() { return !!codec(); },
    useCodec(next) {
      stopEncoder();
      for (const pk of [...heard.keys()]) drop(pk);
      injected = next;
      sync();
    },
    start() {
      this.stop();
      stopped = false;
      timer = setInterval(() => { sync(); check(); }, FORWARD_TICK_MS);
      timer?.unref?.();
    },
    stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      timer = null;
      sending.clear();
      stopEncoder();
      for (const pk of [...heard.keys()]) drop(pk);
      quiet.clear();
    },
    forget(pk) {
      sending.delete(pk);
      quiet.delete(pk);
      drop(pk);
      feed();
    },
    hears: (pk) => heard.has(pk),
    sync,
    check,
    receive,
    status: () => ({ capable: !!codec(), sending: [...sending.keys()].map((pk) => pk.slice(0, 6)), hearing: [...heard.keys()].map((pk) => pk.slice(0, 6)), ...counts }),
  };
};
