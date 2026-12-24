import { KIND } from './linkage.js';
import { fragment, Reassembler } from './frame.js';
import { browserVideoCodec } from './voice-video-codec.js';
import { videoSenderPlan } from './voice-video.js';
import { DEFAULT_KBPS } from './mesh/plan.js';
import { inboundPackets, FORWARD_TICK_MS, FORWARD_OVERLAP_MS } from './voice-forward.js';

export const VIDEO_MTU = 12000;
const KEY_ASK_MS = 1000;
const GROWING_TICKS = 2;
const HEAD = 9;
const KEY = 1;
const SCREEN = 2;
const CAMERA = { kbps: 800, longest: 640 };
const SHARED_SCREEN = { kbps: 1500, longest: 1600 };
const LOW_SCALE = 3;

export const createVideoForward = (session, { codec: given, now = () => Date.now() } = {}) => {
  let injected = given;
  const codec = () => (injected !== undefined ? injected : browserVideoCodec());
  const listeners = new Set();
  const heard = new Map();
  const counts = { sent: 0, received: 0, refused: 0, keysAsked: 0 };
  let encoder = null;
  let timer = null;
  let stopped = false;
  let messageId = 0;
  let demanded = false;

  const pathOf = (pk) => session.links.mesh?.pathOf(pk).path || 'none';
  const connected = (pk) => session.peers.get(pk)?.pc?.connectionState === 'connected';
  const ownTrack = () => session.cameraStream?.getVideoTracks()[0] || null;
  const mayShow = (pk) => session._admits(pk) && (session._may(pk, 'voice-video') || session._may(pk, 'screen-share'));

  const send = (data, key, timestamp) => {
    if (!listeners.size) return;
    const payload = new Uint8Array(HEAD + data.length);
    payload[0] = (key ? KEY : 0) | (session.screenSharing ? SCREEN : 0);
    new DataView(payload.buffer).setFloat64(1, timestamp);
    payload.set(data, HEAD);
    messageId = (messageId + 1) & 0xffff;
    for (const part of fragment(payload, { messageId, mtu: VIDEO_MTU })) session.links.mesh?.multicast([...listeners], KIND.VIDEO, new Uint8Array(part));
    counts.sent += 1;
  };

  const plan = () => {
    const screen = !!session.screenSharing;
    const base = screen ? SHARED_SCREEN : CAMERA;
    const low = [...listeners].some((pk) => session.peers.get(pk)?.videoWant === 'low');
    const capped = videoSenderPlan(session.audioSettings, { screen, want: low ? 'low' : 'auto' }).maxBitrate;
    return {
      kbps: capped ? Math.min(capped / 1000, base.kbps) : base.kbps,
      fps: (screen ? session.audioSettings.screenFps : session.audioSettings.cameraFps) || 15,
      longest: low ? Math.round(base.longest / LOW_SCALE) : base.longest,
    };
  };

  const stopEncoder = () => { encoder?.handle.stop(); encoder = null; };

  const feed = () => {
    const track = listeners.size ? ownTrack() : null;
    const made = track ? codec() : null;
    if (!made) return stopEncoder();
    const wanted = plan();
    const name = JSON.stringify(wanted);
    if (encoder?.track === track && encoder.name === name) return;
    stopEncoder();
    try { encoder = { track, name, handle: made.encode(track, send, wanted) }; } catch (e) { session._dbg('video-encode-fail', { err: String(e?.message).slice(0, 80) }); }
  };

  const demand = () => {
    const sending = listeners.size > 0;
    if (sending === demanded) return;
    demanded = sending;
    session.links.setDemand?.({ voice: DEFAULT_KBPS.voice, ...(sending ? { bulk: DEFAULT_KBPS.bulk } : {}) });
  };

  const keyframe = () => encoder?.handle.keyframe();

  const askKey = (pk, entry) => {
    if (now() - entry.asked < KEY_ASK_MS) return;
    entry.asked = now();
    counts.keysAsked += 1;
    session._sendJSON(pk, { type: 'video-key' });
  };

  const drop = (pk) => {
    const entry = heard.get(pk);
    if (!entry) return;
    heard.delete(pk);
    try { entry.player?.stop(); } catch {}
    if (entry.player) session._hideCarriedVideo(pk);
  };

  const receive = (from, part) => {
    if (stopped || !mayShow(from) || !codec()) { counts.refused += 1; return; }
    let entry = heard.get(from);
    if (!entry) heard.set(from, entry = { parts: new Reassembler({ staleMs: 2000, maxInFlight: 8 }), player: null, next: null, asked: -Infinity, packets: null, growing: 0, until: null });
    let payload;
    try { payload = entry.parts.feed(part.slice().buffer); } catch { return; }
    if (!payload || payload.length <= HEAD) return;
    const id = new DataView(part.buffer, part.byteOffset, part.byteLength).getUint16(1, true);
    const key = !!(payload[0] & KEY);
    if (!key && id !== entry.next) { entry.next = null; askKey(from, entry); return; }
    entry.next = (id + 1) & 0xffff;
    const screen = !!(payload[0] & SCREEN);
    if (!entry.player) {
      try { entry.player = codec().decode(); } catch (e) { session._dbg('video-decode-fail', { err: String(e?.message).slice(0, 80) }); return; }
      session._showCarriedVideo(from, entry.player, screen);
    }
    counts.received += 1;
    entry.player.push(payload.slice(HEAD), key, new DataView(payload.buffer, payload.byteOffset + 1, 8).getFloat64(0));
  };

  const sync = () => {
    if (stopped) return;
    const wanted = new Set();
    if (ownTrack() && codec()) for (const pk of session.pubkeyByShortId.values()) if (pathOf(pk) === 'forwarded' && session._admits(pk)) wanted.add(pk);
    let joined = false;
    for (const pk of wanted) if (!listeners.has(pk)) { listeners.add(pk); joined = true; }
    for (const pk of listeners) if (!wanted.has(pk)) listeners.delete(pk);
    demand();
    feed();
    if (joined) keyframe();
  };

  const check = async () => {
    for (const [pk, entry] of heard) {
      const path = pathOf(pk);
      if (path === 'none') { drop(pk); continue; }
      const peer = session.peers.get(pk);
      if (path === 'forwarded' || !connected(pk)) { entry.until = null; entry.growing = 0; entry.packets = null; continue; }
      let packets;
      try { packets = await inboundPackets(peer.pc, 'video'); } catch { continue; }
      if (heard.get(pk) !== entry) continue;
      entry.growing = packets !== null && entry.packets !== null && packets > entry.packets ? entry.growing + 1 : 0;
      entry.packets = packets;
      entry.until ??= now() + FORWARD_OVERLAP_MS * 4;
      if ((packets === null || entry.growing >= GROWING_TICKS) || now() >= entry.until) drop(pk);
    }
  };

  return {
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
      listeners.clear();
      demanded = false;
      stopEncoder();
      for (const pk of [...heard.keys()]) drop(pk);
    },
    useCodec(next) {
      stopEncoder();
      for (const pk of [...heard.keys()]) drop(pk);
      injected = next;
      sync();
    },
    forget(pk) {
      listeners.delete(pk);
      drop(pk);
      feed();
    },
    hears: (pk) => !!heard.get(pk)?.player,
    drop,
    keyframe,
    sync,
    check,
    receive,
    status: () => ({ capable: !!codec(), sending: [...listeners].map((pk) => pk.slice(0, 6)), hearing: [...heard.keys()].map((pk) => pk.slice(0, 6)), ...counts }),
  };
};
