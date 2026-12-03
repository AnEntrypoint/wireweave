import { BRIDGE, EVERYONE, MODERATION } from './bits.js';
import { resolve, rolesOf, positionOf, bitsOf, POLICY_KIND } from './resolve.js';
import { dtag } from '../dtag.js';

const MUTED_BITS = ['send', 'react', 'upload', 'thread', 'voice-speak', 'cap-host:terminal', 'cap-host:forward'];

const channelBits = (state, subject, channel) => {
  const bits = bitsOf(state, subject);
  const held = rolesOf(state, subject);
  if (!channel || subject === state.owner || held.some((r) => r.id === BRIDGE)) return bits;
  const layers = [[EVERYONE], held.map((r) => r.id), [subject]];
  for (const layer of layers) {
    const found = layer.map((who) => state.overrides.get(channel + ':' + who)).filter(Boolean);
    for (const o of found) for (const b of o.deny) bits.delete(b);
    for (const o of found) for (const b of o.allow) bits.add(b);
  }
  return bits;
};

const no = (reason, until = null) => ({ allow: false, reason, until });
const yes = { allow: true, reason: 'ok', until: null };

export const decide = ({ state = null, events, server, now = Date.now(), verify, channel = null, subject, permission, target = null }) => {
  const s = state || resolve({ events, server, now, verify });
  if (!subject) return no('not-signed-in');
  if (subject !== s.owner) {
    if (s.banned.has(subject)) return no('banned');
    const until = s.timeouts.get(subject);
    if (until && until > Math.floor(now / 1000) && permission !== 'view') return no('timed-out', until);
    if (channel && s.muted.get(channel)?.has(subject) && MUTED_BITS.includes(permission)) return no('muted');
  }
  if (!channelBits(s, subject, channel).has(permission)) return no('missing-permission');
  if (target && subject !== s.owner && (target === s.owner || positionOf(s, subject) <= positionOf(s, target))) return no('outranked');
  return yes;
};

export const mayPublishBridgeState = (state, pubkey) => pubkey === state.owner || (!state.banned.has(pubkey) && bitsOf(state, pubkey).has('publish-bridge-state'));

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
