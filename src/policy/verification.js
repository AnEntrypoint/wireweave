import { bitsOf } from './resolve.js';
import { decide } from './decide.js';

// Nostr has no accounts to check, so the only verification every reader can test for itself is work spent on the message (NIP-13).
export const LEVEL_BITS = Object.freeze([0, 10, 14, 17]);

export const workBits = (state) => LEVEL_BITS[Math.min(LEVEL_BITS.length - 1, state.rules.verification || 0)];

export const workOwed = (state, subject, channel = null) => {
  const bits = workBits(state);
  if (!bits || subject === state.owner || state.bots.has(subject) || (state.members.get(subject) || []).length) return 0;
  return decide({ state, subject, permission: 'manage-messages', channel }).allow || bitsOf(state, subject).has('manage-roles') ? 0 : bits;
};

export const workDone = (id, bits) => {
  let left = bits;
  for (let i = 0; left > 0; i++) {
    const nibble = parseInt(id[i], 16);
    if (Number.isNaN(nibble)) return false;
    if (left >= 4) { if (nibble !== 0) return false; left -= 4; continue; }
    return nibble < (1 << (4 - left));
  }
  return true;
};

export const workMissing = (state, subject, channel, id, atSec) => {
  if (atSec < (state.rules.verificationSince || 0)) return false;
  const bits = workOwed(state, subject, channel);
  return !!bits && !workDone(String(id || ''), bits);
};
