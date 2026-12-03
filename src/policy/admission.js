import { bitsOf, positionOf, newer } from './resolve.js';

export const INVITE_CODE = /^[0-9a-f]{16}$/;
export const KEEP_MAX = 1000;
const HEX64 = /^[0-9a-f]{64}$/;
const num = (v) => (Number.isFinite(Number(v)) ? Math.max(0, Math.floor(Number(v))) : 0);

const holds = (state, pubkey, bit) => pubkey === state.owner || (!state.banned.has(pubkey) && bitsOf(state, pubkey).has(bit));

const staffSays = (state, target, authors) => {
  let said = null;
  for (const [author, entry] of authors) {
    if (entry.body.invite !== undefined) continue;
    const staff = holds(state, author, 'admit') && (positionOf(state, target) === 0 || author === state.owner || positionOf(state, author) > positionOf(state, target));
    const bridge = !staff && entry.body.admitted !== false && holds(state, author, 'bridge-admit');
    if ((staff || bridge) && (!said || newer(entry.event, said.event))) said = entry;
  }
  return said;
};

// A joiner's own record of using an invite is never read: only what someone with authority signed about them.
export const admissionOf = (state, byNs) => {
  const admitted = new Map([[state.owner, { by: state.owner }]]);
  for (const [pubkey, roles] of state.members) if (roles.length) admitted.set(pubkey, { by: state.owner });
  const refused = new Set();
  const tickets = new Map();
  for (const [target, authors] of byNs.get('admit') || []) {
    if (!HEX64.test(target)) continue;
    const said = staffSays(state, target, authors);
    if (said?.body.admitted === false) refused.add(target);
    else if (said) admitted.set(target, { by: said.event.pubkey });
    for (const [author, entry] of authors) {
      const code = entry.body.invite;
      if (typeof code !== 'string' || !INVITE_CODE.test(code)) continue;
      const key = author + '.' + code;
      (tickets.get(key) || tickets.set(key, []).get(key)).push({ target, author, code, body: entry.body, event: entry.event });
    }
  }
  const usable = [];
  for (const [key, list] of tickets) {
    const revocations = [...(byNs.get('invite-revoke')?.get(key) || [])].filter(([author]) => author === list[0].author || holds(state, author, 'manage-server'));
    const kept = new Set(revocations.flatMap(([, entry]) => (Array.isArray(entry.body.keep) ? entry.body.keep.slice(0, KEEP_MAX) : [])));
    const places = list.filter((t) => !num(t.body.expires) || t.event.created_at <= num(t.body.expires))
      .sort((a, b) => a.event.created_at - b.event.created_at || (a.event.id < b.event.id ? -1 : 1));
    const most = Math.min(...places.map((t) => num(t.body.maxUses) || Infinity));
    for (const ticket of places.slice(0, most)) if (!revocations.length || kept.has(ticket.target)) usable.push(ticket);
  }
  for (let grew = true; grew;) {
    grew = false;
    for (const t of usable) {
      if (admitted.has(t.target) || refused.has(t.target) || !admitted.has(t.author) || !holds(state, t.author, 'invite')) continue;
      admitted.set(t.target, { by: t.author, code: t.code });
      grew = true;
    }
  }
  return admitted;
};
