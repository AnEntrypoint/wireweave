import { BRIDGE, EVERYONE, MODERATION } from './bits.js';
import { resolve, rolesOf, positionOf, bitsOf, POLICY_KIND } from './resolve.js';
import { dtag } from '../dtag.js';

const MUTED_BITS = ['send', 'react', 'upload', 'thread', 'voice-speak', 'cap-host:terminal', 'cap-host:forward'];

const overrideLayers = (state, subject, channel) => {
  if (!channel || subject === state.owner) return [];
  const held = rolesOf(state, subject);
  const bridge = held.some((r) => r.id === BRIDGE);
  return [[EVERYONE], held.map((r) => r.id), [subject]]
    .map((layer) => layer.map((who) => state.overrides.get(channel + ':' + who)).filter(Boolean).map((o) => (bridge ? { ...o, allow: [] } : o)));
};

const channelBits = (state, subject, channel) => {
  const bits = bitsOf(state, subject);
  for (const found of overrideLayers(state, subject, channel)) {
    for (const o of found) for (const b of o.deny) bits.delete(b);
    for (const o of found) for (const b of o.allow) bits.add(b);
  }
  return bits;
};

export const deniedSince = ({ state, subject, permission, channel = null }) => {
  if (!subject || channelBits(state, subject, channel).has(permission)) return null;
  let since = bitsOf(state, subject).has(permission) ? null : state.rules.at || 0;
  for (const found of overrideLayers(state, subject, channel)) {
    const denying = found.filter((o) => o.deny.includes(permission));
    if (denying.length) since = Math.max(...denying.map((o) => o.at));
    if (found.some((o) => o.allow.includes(permission))) since = null;
  }
  return since ?? 0;
};

const no = (reason, until = null) => ({ allow: false, reason, until });
const yes = { allow: true, reason: 'ok', until: null };

export const decide = ({ state = null, events, server, now = Date.now(), verify, channel = null, subject, permission, target = null, joinedAt = null }) => {
  const s = state || resolve({ events, server, now, verify });
  if (!subject) return no('not-signed-in');
  if (subject !== s.owner) {
    if (s.banned.has(subject)) return no('banned');
    if (joinedAt !== null && (s.serverKickedAt.get(subject) || 0) >= joinedAt) return no('kicked');
    const until = s.timeouts.get(subject);
    if (until && until > Math.floor(now / 1000) && permission !== 'view') return no('timed-out', until);
    if (channel && s.muted.get(channel)?.has(subject) && MUTED_BITS.includes(permission)) return no('muted');
  }
  if (!channelBits(s, subject, channel).has(permission)) return no('missing-permission');
  if (target && subject !== s.owner && (target === s.owner || positionOf(s, subject) <= positionOf(s, target))) return no('outranked');
  return yes;
};

const publishes = (bit) => (state, pubkey) => pubkey === state.owner || (!state.banned.has(pubkey) && bitsOf(state, pubkey).has(bit));
export const mayPublishBridgeState = publishes('publish-bridge-state');
export const mayPublishBridgeChannels = publishes('bridge-channels');

export const filters = ({ server, state = null }) => {
  const owner = String(server).split(':')[0].toLowerCase();
  const staff = new Set([owner]);
  if (state) {
    const bits = ['manage-roles', ...new Set(Object.values(MODERATION))];
    for (const pubkey of state.members.keys()) if (bits.some((b) => bitsOf(state, pubkey).has(b))) staff.add(pubkey);
  }
  const authors = [...staff].sort();
  return [
    { kinds: [POLICY_KIND], authors, '#s': [server], limit: 500 },
    { kinds: [POLICY_KIND], authors, '#d': [dtag('roles', server)] }
  ];
};
