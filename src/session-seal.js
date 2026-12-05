// Signals between two session keys, sealed with NIP-44. A peer that says it seals (in its signed presence, or by
// sending a sealed signal) is never sent a plain one and no plain one is taken from it for the rest of the session;
// a peer that has said neither is spoken to plain, as before.
const encoder = new TextEncoder();
const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

export const SEALED_SIGNAL = 'nip44';

// admits(peer) is asked before anything of that peer's is opened: strangers can write to a room, and each new sender
// costs a key agreement.
export const sessionSeal = ({ nostrTools, secretKey, admits }) => {
  if (!nostrTools?.nip44 || !secretKey || typeof admits !== 'function') throw new Error('sessionSeal: nostrTools, secretKey and admits required');
  const keys = new Map();
  const keyFor = (peer) => keys.get(peer) || keys.set(peer, nostrTools.nip44.v2.utils.getConversationKey(secretKey, peer)).get(peer);
  return {
    admits,
    seal: async (peer, text) => nostrTools.nip44.v2.encrypt(text, keyFor(peer)),
    open: async (peer, box) => nostrTools.nip44.v2.decrypt(box, keyFor(peer)),
    // The address of a sealed signal says nothing about its kind; the same slot of the same pair replaces itself.
    slot: async (peer, name) => hex(new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', encoder.encode(hex(keyFor(peer)) + ':' + name)))).slice(0, 16),
  };
};
