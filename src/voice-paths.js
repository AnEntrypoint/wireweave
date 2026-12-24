export const UNHEARD_MS = 25000;

export const createPaths = (session, { unheardMs = UNHEARD_MS, now = () => Date.now() } = {}) => {
  const since = new Map();
  let list = [];
  const direct = (pk) => session.peers.get(pk)?.pc?.connectionState === 'connected';
  const forwarded = (pk) => session.links.mesh?.pathOf(pk).path === 'forwarded' && session.forward.capable && !!session.seen.get(pk)?.voiceFrames;
  const why = (pk) => {
    if (!session.links.mesh || !session.links.speaksMesh(pk)) return 'off';
    if (!session.forward.capable || !session.seen.get(pk)?.voiceFrames) return 'unsupported';
    return session.seen.size < 2 ? 'alone' : 'no-carrier';
  };
  const publish = (next) => {
    if (JSON.stringify(next) === JSON.stringify(list)) return;
    list = next;
    session._emit('paths', { list });
  };
  return {
    list: () => list,
    check() {
      for (const pk of [...since.keys()]) if (!session.seen.has(pk)) since.delete(pk);
      const next = [];
      for (const pk of session.seen.keys()) {
        if (direct(pk) || forwarded(pk)) { since.delete(pk); continue; }
        if (!since.has(pk)) since.set(pk, now());
        else if (now() - since.get(pk) >= unheardMs) next.push({ pubkey: pk, why: why(pk) });
      }
      publish(next);
    },
    stop() { since.clear(); publish([]); },
  };
};
