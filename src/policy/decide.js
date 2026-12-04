import { BOT_TAG } from './bots.js';
import { BRIDGE, EVERYONE, MODERATION } from './bits.js';
import { resolve, rolesOf, positionOf, bitsOf, POLICY_KIND } from './resolve.js';
import { dtag } from '../dtag.js';

const AUTHORS_PER_FILTER = 500;
const MUTED_BITS = ['send', 'react', 'upload', 'thread', 'voice-speak', 'cap-host:terminal', 'cap-host:forward'];

export const admissionTag = (server) => 'zellous-admission:' + server;

export const lineOf = (state, channel) => {
  if (!channel) return [];
  const parent = state.parents?.get(channel);
  return parent ? [parent, channel] : [channel];
};

const overrideLayers = (state, subject, channel) => {
  // A bot's reach is its grant: no override widens it, and a channel closed to everyone does not close its grant.
  if (subject === state.owner || state.bots.has(subject)) return [];
  const held = rolesOf(state, subject);
  const bridge = held.some((r) => r.id === BRIDGE);
  return lineOf(state, channel).flatMap((id) => [[EVERYONE], held.map((r) => r.id), [subject]]
    .map((layer) => layer.map((who) => state.overrides.get(id + ':' + who)).filter(Boolean).map((o) => (bridge ? { ...o, allow: [] } : o))));
};

const channelBits = (state, subject, channel) => {
  const bits = bitsOf(state, subject);
  for (const found of overrideLayers(state, subject, channel)) {
    for (const o of found) for (const b of o.deny) bits.delete(b);
    for (const o of found) for (const b of o.allow) bits.add(b);
  }
  return bits;
};

const screened = (state, subject, permission) => !!state.rules.screening && permission !== 'view' && !state.admitted.has(subject) && !state.bots.has(subject);

export const deniedSince = ({ state, subject, permission, channel = null }) => {
  const bits = subject ? deniedByBits(state, subject, permission, channel) : null;
  if (!subject || !screened(state, subject, permission)) return bits;
  return bits === null ? state.rules.screening.since : Math.min(bits, state.rules.screening.since);
};

const deniedByBits = (state, subject, permission, channel) => {
  if (channelBits(state, subject, channel).has(permission)) return null;
  let since = bitsOf(state, subject).has(permission) ? null : state.rules.at || 0;
  for (const found of overrideLayers(state, subject, channel)) {
    const denying = found.filter((o) => o.deny.includes(permission));
    if (denying.length) since = Math.min(...denying.map((o) => o.at), ...(since === null ? [] : [since]));
    if (found.some((o) => o.allow.includes(permission))) since = null;
  }
  return since ?? 0;
};

const no = (reason, until = null) => ({ allow: false, reason, until });
const yes = { allow: true, reason: 'ok', until: null };

export const decide = ({ state = null, events, server, now = Date.now(), verify, channel = null, parents = null, subject, permission, target = null, joinedAt = null }) => {
  const resolved = state || resolve({ events, server, now, verify });
  const s = parents ? { ...resolved, parents } : resolved;
  if (!subject) return no('not-signed-in');
  if (subject !== s.owner) {
    if (s.banned.has(subject)) return no('banned');
    if (joinedAt !== null && (s.serverKickedAt.get(subject) || 0) >= joinedAt) return no('kicked');
    const until = s.timeouts.get(subject);
    if (until && until > Math.floor(now / 1000) && permission !== 'view') return no('timed-out', until);
    if (MUTED_BITS.includes(permission) && lineOf(s, channel).some((id) => s.muted.get(id)?.has(subject))) return no('muted');
  }
  if (screened(s, subject, permission)) return no('not-admitted');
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
    const bits = ['manage-roles', 'manage-server', 'admit', 'bridge-admit', 'cap-host:store', ...new Set(Object.values(MODERATION))];
    for (const pubkey of state.members.keys()) if (bits.some((b) => bitsOf(state, pubkey).has(b))) staff.add(pubkey);
  }
  const authors = [...staff].sort();
  const wanted = [
    { kinds: [POLICY_KIND], authors, '#s': [server], limit: 500 },
    { kinds: [POLICY_KIND], authors, '#d': [dtag('roles', server)] }
  ];
  if (state?.rules.screening) {
    // Only someone who may have signed an invite ticket or a decision is asked about; a key the bridge let in never does either.
    const signers = [...state.admitted].filter(([pubkey, { by }]) => staff.has(pubkey) || !state.members.get(by)?.includes(BRIDGE)).map(([pubkey]) => pubkey).sort();
    for (let i = 0; i < signers.length; i += AUTHORS_PER_FILTER) wanted.push({ kinds: [POLICY_KIND], authors: signers.slice(i, i + AUTHORS_PER_FILTER), '#t': [admissionTag(server)], limit: 500 });
  }
  // A bot's own word, and the grants of someone no longer staff, still say that a key is a bot.
  wanted.push({ kinds: [POLICY_KIND], '#s': [server], '#t': [BOT_TAG], limit: 500 });
  return wanted;
};
