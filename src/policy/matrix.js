import { BITS, BRIDGE, BRIDGE_BITS, EVERYONE } from './bits.js';
import { decide } from './decide.js';

const PROBE = 'f'.repeat(63) + 'e';
// Powers over other people or over the server: unsafe in the hands of anyone who walks in.
export const POWERS = Object.freeze(['mention-everyone', 'manage-messages', 'manage-channels', 'manage-roles', 'manage-server', 'timeout', 'mute', 'voice-moderate', 'nicknames', 'kick', 'ban', 'view-audit', 'automod', 'revoke-shares', 'manage-channel-keys', 'cap-host:terminal', 'cap-host:forward', 'cap-host:bot', 'cap-host:store', 'admit', ...BRIDGE_BITS]);
const BUILT_IN_STAFF = ['admin', 'moderator', BRIDGE];

// What someone holding just this role can do, asked of the same resolver everything else uses. Screening is left out:
// the question is what the role gives once its holder is in.
const holder = (state, roleId) => {
  const members = new Map(state.members);
  members.set(PROBE, roleId === EVERYONE ? [] : [roleId]);
  return { ...state, members, rules: { ...state.rules, screening: null } };
};
const can = (state, channel) => new Set(BITS.filter((permission) => decide({ state, subject: PROBE, permission, channel }).allow));

export const roleMatrix = (state, channels = []) => {
  const rows = [...state.roles.values()].sort((a, b) => b.position - a.position || (a.name < b.name ? -1 : 1)).map((role) => {
    const probe = holder(state, role.id);
    const server = can(probe, null);
    const differs = channels.map((c) => {
      const here = can(probe, c.id);
      return { channel: c.id, name: c.name, added: [...here].filter((b) => !server.has(b)), removed: [...server].filter((b) => !here.has(b)) };
    }).filter((d) => d.added.length || d.removed.length);
    const people = role.id === EVERYONE ? null : [...state.members.values()].filter((ids) => ids.includes(role.id)).length;
    return { id: role.id, name: role.name, position: role.position, people, bits: [...server], channels: differs };
  });
  const warnings = [];
  const everyone = rows.find((r) => r.id === EVERYONE);
  if (everyone) {
    const held = everyone.bits.filter((b) => POWERS.includes(b));
    if (held.length) warnings.push({ kind: 'everyone', role: EVERYONE, bits: held, channel: null });
    for (const d of everyone.channels) {
      const added = d.added.filter((b) => POWERS.includes(b));
      if (added.length) warnings.push({ kind: 'everyone', role: EVERYONE, bits: added, channel: d.name });
    }
  }
  for (const row of rows) {
    if (row.id === EVERYONE || BUILT_IN_STAFF.includes(row.id)) continue;
    if (row.bits.includes('manage-roles')) warnings.push({ kind: 'grants', role: row.id, name: row.name, bits: row.bits.filter((b) => POWERS.includes(b) && b !== 'manage-roles'), channel: null });
  }
  return { rows, warnings };
};
