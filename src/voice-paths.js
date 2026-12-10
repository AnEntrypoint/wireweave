// Who in the room cannot be heard by any route, and why, so that the page can say it instead of staying silent.
export const UNHEARD_MS = 25000;

export const createPaths = (session, { unheardMs = UNHEARD_MS, now = () => Date.now() } = {}) => {
  const since = new Map();
  let list = [];
  const linked = (pk) => session.peers.get(pk)?.pc?.connectionState === 'connected' || !!session.carry?.carried(pk);
  const why = () => (!session.carry?.on ? 'off' : !session.carry.ends ? 'unsupported' : session.sfu.seen.size < 2 ? 'alone' : 'no-carrier');
  const publish = (next) => {
    if (JSON.stringify(next) === JSON.stringify(list)) return;
    list = next;
    session._emit('paths', { list });
  };
  return {
    list: () => list,
    check() {
      const { hub, seen } = session.sfu;
      const throughHub = !!hub && hub !== session.auth.pubkey && linked(hub);
      for (const pk of [...since.keys()]) if (!seen.has(pk)) since.delete(pk);
      const next = [];
      for (const pk of seen.keys()) {
        if (linked(pk) || (throughHub && pk !== hub)) { since.delete(pk); continue; }
        if (!since.has(pk)) since.set(pk, now());
        else if (now() - since.get(pk) >= unheardMs) next.push({ pubkey: pk, why: why() });
      }
      publish(next);
    },
    stop() { since.clear(); publish([]); },
  };
};
