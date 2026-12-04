import { registerProtocol } from './registry.js';
import { dtag, replaceableTs } from '../dtag.js';
import { deriveRoomId } from '../voice-room-id.js';
import { parseGuestsContent, parseEdge, createGuestStore, GUEST_EDGE_KIND, guestsDtag } from '../voice-guests-schema.js';
import { parseBridgeLimits, bridgeLimitsFresh } from '../voice-bridge-limits-schema.js';
import { mayPublishBridgeState } from '../policy/decide.js';
import { ownerOf } from '../policy/resolve.js';
import { parsePlayEvent, buildPlayContent, normalizeRadio, buildRadioContent, roleRank, createPlayLimiter } from '../soundboard-schema.js';

export const VOICE_ROOMS_KIND = 30078;
export const OCCUPANT_FRESH_MS = 20000;
export const SOUND_FRESH_MS = 6000;
export const SPEAKING_FRESH_MS = 6000;
const SWEEP_MS = 5000;
const EDGE_SUB = 'edges-';
const EDGE_CATCH_UP_MS = 4000;
const PRESENCE_PREFIX = 'zellous-voice:';
const SOUND_PREFIX = dtag('sound', '');
const RADIO_PREFIX = dtag('radio', '');
const GUESTS_PREFIX = dtag('voice-guests', '');
const LIMITS_PREFIX = dtag('voice-bridge-limits', '');

const PARKED_MAX = 8;

export const createVoiceRooms = ({ relayPool, auth, roles = null, policy = roles?.policy || null, now = () => Date.now() }) => {
  const listeners = new Set();
  const watches = new Map();
  const rooms = new Map();
  const seen = new Set();
  let sweeper = null;
  const counts = new Map();
  const COUNT_SUB = 'voice-counts';
  let countKey = '';

  const notify = (type, detail) => listeners.forEach((fn) => fn(type, detail));
  const roomOf = (roomId) => rooms.get(roomId) || null;
  const stateOf = (room) => { if (!room.occupants) { room.occupants = new Map(); room.radio = { on: false, url: '', name: '', volume: 1, by: null, at: 0 }; room.limiter = createPlayLimiter(); room.guests = createGuestStore(); room.guestTimer = null; room.parked = new Map(); room.limits = null; } return room; };

  const fresh = (o) => !o.left && now() - o.ts < OCCUPANT_FRESH_MS;

  const ingestPresence = (room, event, data) => {
    const prev = room.occupants.get(event.pubkey);
    if (prev && prev.created > event.created_at) return;
    room.occupants.set(event.pubkey, { bridge: data.bridge === true, name: String(data.name || event.pubkey.slice(0, 8)), muted: !!data.muted, speaking: data.speaking === true, ts: Number(data.ts) || event.created_at * 1000, created: event.created_at, left: data.action === 'leave' });
    notify('occupants', { serverId: room.serverId, channelName: room.channelName });
  };

  const ingestSound = (room, event, data) => {
    if (seen.has(event.id)) return;
    seen.add(event.id);
    if (seen.size > 500) seen.delete(seen.values().next().value);
    if (now() - event.created_at * 1000 > SOUND_FRESH_MS) return;
    const play = parsePlayEvent(event);
    if (!play) return;
    const verdict = room.limiter.admit(event.pubkey, play.at);
    if (!verdict.ok) { notify('sound-dropped', { eventId: event.id, serverId: room.serverId, channelName: room.channelName, play, by: event.pubkey, reason: verdict.reason, self: event.pubkey === auth.pubkey }); return; }
    notify('sound', { eventId: event.id, serverId: room.serverId, channelName: room.channelName, soundId: play.id, author: play.author, sha: play.sha, play, by: event.pubkey, at: play.at, self: event.pubkey === auth.pubkey });
  };

  const mayConfigureRadio = (serverId, pubkey) => !!roles && roleRank(roles.getRole(serverId, pubkey)) >= 3;

  const ingestRadio = (room, event, data) => {
    if (room.radio.at > event.created_at) return;
    if (!mayConfigureRadio(room.serverId, event.pubkey)) { room.radioPending = event; return; }
    room.radioPending = null;
    const next = normalizeRadio(data);
    if (!next) return;
    const prev = room.radio;
    room.radio = { ...next, by: event.pubkey, at: event.created_at };
    if (prev.on !== next.on || prev.url !== next.url || prev.name !== next.name || prev.volume !== next.volume) notify('radio', { serverId: room.serverId, channelName: room.channelName, on: next.on });
  };

  const clearGuestTimer = (room) => { if (room.guestTimer) { clearTimeout(room.guestTimer); room.guestTimer = null; } };
  const scheduleGuests = (room) => {
    clearGuestTimer(room);
    const wait = room.guests.nextExpiry(now());
    if (!wait) return;
    room.guestTimer = setTimeout(() => { room.guestTimer = null; notify('occupants', { serverId: room.serverId, channelName: room.channelName }); scheduleGuests(room); }, wait + 20);
  };

  const mayPublishBridge = (serverId, pubkey) => (policy ? mayPublishBridgeState(policy.state(serverId), pubkey) : pubkey === ownerOf(serverId));

  const park = (room, event, ingest) => {
    const key = ingest.name + '|' + event.pubkey;
    const prev = room.parked.get(key);
    if (prev && prev.event.created_at > event.created_at) return;
    room.parked.delete(key);
    room.parked.set(key, { event, ingest });
    if (room.parked.size > PARKED_MAX) room.parked.delete(room.parked.keys().next().value);
  };

  const ingestGuests = (room, event) => {
    if (!mayPublishBridge(room.serverId, event.pubkey)) { park(room, event, ingestGuests); return; }
    const parsed = parseGuestsContent(event.content);
    if (!parsed) return;
    if (!room.guests.setRoster(event, parsed, now())) return;
    notify('occupants', { serverId: room.serverId, channelName: room.channelName });
    scheduleGuests(room);
  };

  const ingestLimits = (room, event) => {
    if (!mayPublishBridge(room.serverId, event.pubkey)) { park(room, event, ingestLimits); return; }
    if (room.limits && room.limits.created >= event.created_at) return;
    const parsed = parseBridgeLimits(event.content);
    if (!parsed) return;
    room.limits = { created: event.created_at, by: event.pubkey, parsed };
    notify('occupants', { serverId: room.serverId, channelName: room.channelName });
  };

  const ingestEdge = (event, live) => {
    const edge = parseEdge(event);
    if (!edge) return;
    const room = roomOf(edge.roomId);
    if (!room || !room.guests) return;
    if (!mayPublishBridge(room.serverId, event.pubkey) || room.guests.signer() !== event.pubkey) return;
    const changed = room.guests.applyEdge(edge, now(), { live });
    if (changed) notify('occupants', { serverId: room.serverId, channelName: room.channelName });
    scheduleGuests(room);
  };

  if (roles) roles.addEventListener('updated', () => {
    for (const room of rooms.values()) {
      const pending = room.radioPending;
      if (!pending) continue;
      let data; try { data = JSON.parse(pending.content); } catch { room.radioPending = null; continue; }
      ingestRadio(room, pending, data);
    }
  });

  const reconsider = (room) => {
    let changed = false;
    if (room.guests.signer() && !mayPublishBridge(room.serverId, room.guests.signer())) { room.guests.reset(); clearGuestTimer(room); changed = true; }
    if (room.limits && !mayPublishBridge(room.serverId, room.limits.by)) { room.limits = null; changed = true; }
    const waiting = [...room.parked].filter(([, p]) => mayPublishBridge(room.serverId, p.event.pubkey));
    for (const [key, { event, ingest }] of waiting) { room.parked.delete(key); ingest(room, event); }
    if (changed) notify('occupants', { serverId: room.serverId, channelName: room.channelName });
  };

  policy?.addEventListener('updated', (e) => {
    for (const room of rooms.values()) if (room.serverId === e.detail.serverId && room.occupants) reconsider(room);
  });

  const onEvent = (event) => {
    const d = ((event.tags || []).find((t) => t[0] === 'd') || [])[1] || '';
    let roomId = null;
    let handler = null;
    if (d.startsWith(PRESENCE_PREFIX)) { roomId = d.slice(PRESENCE_PREFIX.length); handler = ingestPresence; }
    else if (d.startsWith(SOUND_PREFIX)) { roomId = d.slice(SOUND_PREFIX.length); handler = ingestSound; }
    else if (d.startsWith(RADIO_PREFIX)) { roomId = d.slice(RADIO_PREFIX.length); handler = ingestRadio; }
    else if (d.startsWith(GUESTS_PREFIX)) { const gr = roomOf(d.slice(GUESTS_PREFIX.length)); if (gr) ingestGuests(stateOf(gr), event); return; }
    else if (d.startsWith(LIMITS_PREFIX)) { const lr = roomOf(d.slice(LIMITS_PREFIX.length)); if (lr) ingestLimits(stateOf(lr), event); return; }
    const room = roomId && roomOf(roomId);
    if (!room) return;
    let data;
    try { data = JSON.parse(event.content); } catch { return; }
    if (!data || typeof data !== 'object') return;
    handler(stateOf(room), event, data);
  };

  const sweep = () => {
    for (const w of watches.values()) notify('occupants', { serverId: w.serverId, channelName: null });
  };
  const ensureSweeper = () => { if (!sweeper && watches.size) sweeper = setInterval(sweep, SWEEP_MS); };
  const stopSweeperIfIdle = () => { if (sweeper && !watches.size) { clearInterval(sweeper); sweeper = null; } };

  const roomIdFor = (serverId, channelName) => deriveRoomId(serverId, channelName);

  const findRoom = (serverId, channelName) => {
    for (const room of rooms.values()) if (room.serverId === serverId && room.channelName === channelName) return stateOf(room);
    return null;
  };

  const publish = async (d, content, extraTags = []) => {
    if (!auth.isLoggedIn()) throw new Error('Sign in first');
    const signed = await auth.sign({ kind: VOICE_ROOMS_KIND, created_at: replaceableTs(d), tags: [['d', d], ...extraTags], content: typeof content === 'string' ? content : JSON.stringify(content) });
    relayPool.publish(signed);
    onEvent(signed);
    return signed;
  };

  return {
    async watch(serverId, channelNames) {
      const names = [...new Set(channelNames)].sort();
      const key = names.join('\n');
      const existing = watches.get(serverId);
      if (existing && existing.key === key) return;
      const ids = await Promise.all(names.map((name) => roomIdFor(serverId, name)));
      const current = watches.get(serverId);
      if (current && current.key === key) return;
      if (current) for (const id of current.roomIds) if (!ids.includes(id)) { const gone = rooms.get(id); if (gone) clearGuestTimer(gone); rooms.delete(id); }
      const subId = 'voice-rooms-' + String(serverId).slice(0, 40);
      const watching = { serverId, key, roomIds: ids, subId, caughtUp: false };
      watches.set(serverId, watching);
      ids.forEach((id, i) => { const kept = rooms.get(id); if (kept) kept.channelName = names[i]; else rooms.set(id, stateOf({ serverId, channelName: names[i], roomId: id })); });
      if (!ids.length) { relayPool.unsubscribe(subId); relayPool.unsubscribe(EDGE_SUB + subId); watches.delete(serverId); stopSweeperIfIdle(); return; }
      const d = ids.flatMap((id) => [PRESENCE_PREFIX + id, dtag('sound', id), dtag('radio', id), guestsDtag(id), dtag('voice-bridge-limits', id)]);
      relayPool.subscribe(subId, [{ kinds: [VOICE_ROOMS_KIND], '#d': d, limit: 200 }], onEvent);
      relayPool.subscribe(EDGE_SUB + subId, [{ kinds: [GUEST_EDGE_KIND], '#r': ids }], (event) => ingestEdge(event, watching.caughtUp), relayPool.eoseFromAll(() => { watching.caughtUp = true; }, EDGE_CATCH_UP_MS));
      ensureSweeper();
      notify('occupants', { serverId, channelName: null });
    },
    unwatch(serverId) {
      const w = watches.get(serverId);
      if (!w) return;
      relayPool.unsubscribe(w.subId);
      relayPool.unsubscribe(EDGE_SUB + w.subId);
      for (const id of w.roomIds) { const gone = rooms.get(id); if (gone) clearGuestTimer(gone); rooms.delete(id); }
      watches.delete(serverId);
      stopSweeperIfIdle();
    },
    occupants(serverId, channelName) {
      const room = findRoom(serverId, channelName);
      if (!room) return [];
      return [...room.occupants].filter(([, o]) => fresh(o)).map(([pubkey, o]) => ({ pubkey, bridge: !!o.bridge, name: o.name, muted: o.muted, speaking: !!o.speaking && !o.muted && now() - o.ts < SPEAKING_FRESH_MS, self: pubkey === auth.pubkey })).sort((a, b) => a.pubkey < b.pubkey ? -1 : 1);
    },
    guests(serverId, channelName) {
      const room = findRoom(serverId, channelName);
      return room ? room.guests.view(now()) : [];
    },
    bridgeLimits(serverId, channelName) {
      const room = findRoom(serverId, channelName);
      return room && room.limits && bridgeLimitsFresh(room.limits.created, now()) ? room.limits.parsed : null;
    },
    bridgeKeys(serverId, channelName) {
      const room = findRoom(serverId, channelName);
      if (!room || !room.guests.view(now()).length) return [];
      const keys = new Set([...room.occupants].filter(([, o]) => o.bridge && fresh(o)).map(([pk]) => pk));
      if (room.guests.signer()) keys.add(room.guests.signer());
      return [...keys];
    },
    radioOn(serverId, channelName) {
      const room = findRoom(serverId, channelName);
      if (!room || !room.radio.on) return false;
      return [...room.occupants.values()].some(fresh);
    },
    playGate(serverId, channelName) {
      const room = findRoom(serverId, channelName);
      if (!room) return { ok: true, waitMs: 0 };
      return room.limiter.check(auth.pubkey, now());
    },
    async playSound(serverId, channelName, { id, author, sha }) {
      const gate = this.playGate(serverId, channelName);
      if (!gate.ok) return gate;
      await publish(dtag('sound', await roomIdFor(serverId, channelName)), buildPlayContent({ id, author, sha }), [['s', serverId]]);
      return { ok: true, waitMs: 0 };
    },
    radioConfig(serverId, channelName) {
      const room = findRoom(serverId, channelName);
      return room ? { roomId: room.roomId || null, on: room.radio.on, url: room.radio.url, name: room.radio.name, volume: room.radio.volume, by: room.radio.by } : { roomId: null, on: false, url: '', name: '', volume: 1, by: null };
    },
    async setRadio(serverId, channelName, config) {
      if (!mayConfigureRadio(serverId, auth.pubkey)) throw new Error('Only an admin can change the radio');
      const current = this.radioConfig(serverId, channelName);
      const next = normalizeRadio({ ...current, ...(typeof config === 'boolean' ? { on: config } : config) });
      if (!next) throw new Error('the station address is not a valid http(s) URL');
      if (next.on && !next.url) throw new Error('set a station address before turning the radio on');
      await publish(dtag('radio', await roomIdFor(serverId, channelName)), buildRadioContent(next), [['s', serverId]]);
    },
    async watchCounts(serverIds) {
      const ids = [...new Set(serverIds)].sort();
      const key = ids.join('\n');
      if (key === countKey) return;
      countKey = key;
      for (const sid of [...counts.keys()]) if (!ids.includes(sid)) counts.delete(sid);
      if (!ids.length) { relayPool.unsubscribe(COUNT_SUB); return; }
      relayPool.subscribe(COUNT_SUB, [{ kinds: [VOICE_ROOMS_KIND], '#s': ids, limit: 500 }], (event) => {
        const d = ((event.tags || []).find((t) => t[0] === 'd') || [])[1] || '';
        const sid = ((event.tags || []).find((t) => t[0] === 's') || [])[1];
        if (!d.startsWith(PRESENCE_PREFIX) || !sid || !ids.includes(sid)) return;
        let data; try { data = JSON.parse(event.content); } catch { return; }
        if (!data || typeof data !== 'object') return;
        const room = counts.get(sid) || counts.set(sid, new Map()).get(sid);
        const key2 = event.pubkey + ':' + d;
        const prev = room.get(key2);
        if (prev && prev.created > event.created_at) return;
        room.set(key2, { pubkey: event.pubkey, created: event.created_at, ts: Number(data.ts) || event.created_at * 1000, left: data.action === 'leave' });
        notify('counts', { serverId: sid });
      });
    },
    voiceCount(serverId) {
      const room = counts.get(serverId);
      if (!room) return 0;
      const live = new Set();
      for (const o of room.values()) if (!o.left && now() - o.ts < OCCUPANT_FRESH_MS) live.add(o.pubkey);
      return live.size;
    },
    onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); }
  };
};

registerProtocol({ id: 'voice-rooms', channelTypes: [], eventKinds: [VOICE_ROOMS_KIND], createVoiceRooms });
