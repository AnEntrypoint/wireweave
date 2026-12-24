// Voice signals between two keys that live for one stay in a room. The public half travels in the person's signed
// presence, so nothing more is asked of their signer, and nothing is encrypted with their own key. A peer that showed
// such a key is never spoken to plain, and nothing plain is taken from it, until it leaves; one that showed none is
// spoken to as before.
export const SEALED_VOICE = 'nip44-stay';
export const VOICE_SIGNAL_TTL_S = 86400;
const HELD_PER_PEER = 32;
const HELD_PEERS = 16;
const HELD_MS = 15000;
const KEY = /^[0-9a-f]{64}$/;
const encoder = new TextEncoder();
const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

const STAY_SIGNED_KIND = 21059;

export const voiceStay = (nostrTools) => {
  if (!nostrTools?.nip44 || !nostrTools.generateSecretKey) return null;
  let secret = nostrTools.generateSecretKey();
  const vk = nostrTools.getPublicKey(secret);
  const peers = new Map();
  const held = new Map();
  const keyFor = (entry) => entry.key || (entry.key = nostrTools.nip44.v2.utils.getConversationKey(secret, entry.vk));
  return {
    vk,
    learn(peer, key) {
      if (typeof key !== 'string' || !KEY.test(key) || peers.get(peer)?.vk === key) return;
      peers.set(peer, { vk: key, key: null });
    },
    forget(peer) { peers.delete(peer); },
    seals: (peer) => peers.has(peer),
    pairSecret: (peer) => (peers.has(peer) ? Uint8Array.from(keyFor(peers.get(peer))) : null),
    sign: (body) => nostrTools.finalizeEvent({ kind: STAY_SIGNED_KIND, created_at: Math.floor(Date.now() / 1000), tags: [], content: JSON.stringify(body) }, secret),
    signedBy(peer, event) {
      if (!peers.has(peer) || event?.pubkey !== peers.get(peer).vk || !nostrTools.verifyEvent(structuredClone(event))) return null;
      try { return JSON.parse(event.content); } catch { return null; }
    },
    // The box, and the end of the signal's address, which says nothing about its kind: the same slot of the same pair
    // replaces itself.
    seal(peer, message, name) {
      const entry = peers.get(peer);
      if (!entry) return null;
      try {
        const key = keyFor(entry);
        const box = nostrTools.nip44.v2.encrypt(JSON.stringify(message), key);
        const slot = globalThis.crypto.subtle.digest('SHA-256', encoder.encode(hex(key) + ':' + name)).then((d) => hex(new Uint8Array(d)).slice(0, 16));
        return { content: { v: 1, enc: SEALED_VOICE, box }, slot };
      } catch { return null; }
    },
    open(peer, content) {
      const entry = peers.get(peer);
      if (!entry || content?.v !== 1 || typeof content.box !== 'string') return null;
      try { return JSON.parse(nostrTools.nip44.v2.decrypt(content.box, keyFor(entry))); } catch { return null; }
    },
    // A box can arrive ahead of the presence that carries the key it was made with.
    hold(peer, event, at = Date.now()) {
      for (const [p, list] of held) if (!list.some((h) => Date.now() - h.at < HELD_MS)) held.delete(p);
      let list = held.get(peer);
      if (!list) { if (held.size >= HELD_PEERS) return; held.set(peer, list = []); }
      if (list.length < HELD_PER_PEER) list.push({ event, at });
    },
    take(peer) {
      const list = held.get(peer) || [];
      held.delete(peer);
      return list.filter((h) => Date.now() - h.at < HELD_MS);
    },
    close() { secret?.fill?.(0); secret = null; peers.clear(); held.clear(); },
  };
};
