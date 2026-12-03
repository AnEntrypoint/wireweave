import { resolve, POLICY_KIND } from './resolve.js';

const flags = (v) => (v && (v.mute || v.deaf) ? { mute: !!v.mute, deaf: !!v.deaf } : null);
const nickOf = (v) => v?.nick || '';
const keys = (a, b) => new Set([...a.keys(), ...b.keys()]);

export const lapsing = ({ events, server, change, now = Date.now() }) => {
  const replaced = (e) => e.pubkey === change.pubkey && e.tags.find((t) => t[0] === 'd')?.[1] === change.tags.find((t) => t[0] === 'd')?.[1];
  const nowSec = Math.floor(now / 1000);
  const latest = events.reduce((top, e) => (replaced(e) ? Math.max(top, e.created_at) : top), nowSec);
  const preview = { ...change, id: 'preview', kind: POLICY_KIND, created_at: latest + 1 };
  const read = (list) => resolve({ events: list, server, now, verify: () => true });
  const before = read(events);
  const after = read([...events.filter((e) => !replaced(e)), preview]);
  const out = [];
  for (const pubkey of before.banned) if (!after.banned.has(pubkey)) out.push({ ns: 'ban', pubkey });
  for (const pubkey of after.banned) if (!before.banned.has(pubkey)) out.push({ ns: 'unban', pubkey });
  for (const pubkey of keys(before.timeouts, after.timeouts)) {
    const was = before.timeouts.get(pubkey) || 0;
    if (was !== (after.timeouts.get(pubkey) || 0)) out.push({ ns: 'timeout', pubkey, expiry: was || nowSec - 1 });
  }
  for (const channel of keys(before.muted, after.muted)) {
    const a = before.muted.get(channel) || new Map();
    const b = after.muted.get(channel) || new Map();
    for (const pubkey of keys(a, b)) if (a.has(pubkey) !== b.has(pubkey)) out.push({ ns: 'mute', pubkey, channel, since: a.get(pubkey) || 0 });
  }
  for (const pubkey of keys(before.voiceMods, after.voiceMods)) {
    const was = flags(before.voiceMods.get(pubkey));
    if (JSON.stringify(was) !== JSON.stringify(flags(after.voiceMods.get(pubkey)))) out.push({ ns: 'vmod', pubkey, ...(was || { mute: false, deaf: false }) });
  }
  for (const pubkey of keys(before.nicks, after.nicks)) {
    const was = nickOf(before.nicks.get(pubkey));
    if (was !== nickOf(after.nicks.get(pubkey))) out.push({ ns: 'modnick', pubkey, nick: was });
  }
  if (after.rules.screening) for (const pubkey of before.admitted.keys()) if (!after.admitted.has(pubkey)) out.push({ ns: 'admit', pubkey });
  return out;
};
