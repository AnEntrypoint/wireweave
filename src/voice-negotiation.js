// Signals cross relays in any order, so each is matched to the negotiation it belongs to: a candidate by the ICE user
// name fragment it carries, an answer by the fragment of the offer it answers, an offer by the order it was made in.
// A peer that tags nothing is treated as before.
const HELD_PER_PEER = 64;
const HELD_PEERS = 32;
const HELD_MS = 30000;

export const ufragOf = (sdp) => /^a=ice-ufrag:([^\r\n]+)/m.exec(sdp || '')?.[1] || '';

export const candidateFits = (candidate, sdp) => !candidate.usernameFragment || String(sdp || '').split(/\r?\n/).includes('a=ice-ufrag:' + candidate.usernameFragment);

export const heldFor = ({ now = () => Date.now() } = {}) => {
  const peers = new Map();
  const live = (list) => list.filter((h) => now() - h.at < HELD_MS);
  return {
    add(peer, item) {
      let list = peers.get(peer);
      if (!list) {
        for (const [key, held] of peers) if (!live(held).length) peers.delete(key);
        if (peers.size >= HELD_PEERS) return;
        peers.set(peer, list = []);
      }
      list.push({ item, at: now() });
      if (list.length > HELD_PER_PEER) list.shift();
    },
    take(peer, wanted = () => true) {
      const list = live(peers.get(peer) || []);
      const kept = list.filter((h) => !wanted(h.item));
      if (kept.length) peers.set(peer, kept); else peers.delete(peer);
      return list.filter((h) => wanted(h.item)).map((h) => h.item);
    },
    forget(peer) { peers.delete(peer); },
    clear() { peers.clear(); },
  };
};

export const offerOrder = () => {
  const seen = new Map();
  return {
    stale(peer, since, n) {
      if (typeof n !== 'number') return false;
      const last = seen.get(peer);
      if (last && last.since === since && n < last.n) return true;
      seen.set(peer, { since, n });
      return false;
    },
    forget(peer) { seen.delete(peer); },
    clear() { seen.clear(); },
  };
};
