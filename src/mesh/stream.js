export const UNACKED_MAX = 2048;
export const UNACKED_BYTES_MAX = 4 * 1024 * 1024;
export const RESEND_MS = 1000;
const HELD_MAX = 2048;
const SEEN_MAX = 2048;

export const sendStream = () => {
  let seq = 0;
  let bytes = 0;
  const unacked = new Map();
  return {
    push(kind, payload, now) {
      if (unacked.size >= UNACKED_MAX || bytes + payload.length > UNACKED_BYTES_MAX) return null;
      seq += 1;
      const item = { kind, seq, payload, at: now };
      unacked.set(seq, item);
      bytes += payload.length;
      return item;
    },
    ack(upTo) {
      for (const [n, item] of unacked) {
        if (n > upTo) break;
        unacked.delete(n);
        bytes -= item.payload.length;
      }
    },
    due(now, all = false) {
      const out = [];
      for (const item of unacked.values()) {
        if (!all && now - item.at < RESEND_MS) break;
        item.at = now;
        out.push(item);
      }
      return out;
    },
    get base() { return unacked.size ? unacked.keys().next().value : seq + 1; },
    get pending() { return unacked.size; },
    get bytes() { return bytes; },
  };
};

export const receiveStream = () => {
  let next = 1;
  const held = new Map();
  return {
    take(item) {
      if (item.base > next) {
        next = item.base;
        for (const n of held.keys()) if (n < next) held.delete(n);
      }
      if (item.seq < next || held.has(item.seq)) return [];
      if (item.seq - next >= HELD_MAX) return [];
      held.set(item.seq, item);
      const out = [];
      while (held.has(next)) { out.push(held.get(next)); held.delete(next); next += 1; }
      return out;
    },
    get upTo() { return next - 1; },
  };
};

export const onceOnly = () => {
  const seen = new Set();
  let newest = 0;
  return (seq) => {
    if (seen.has(seq) || seq <= newest - SEEN_MAX) return false;
    seen.add(seq);
    if (seq > newest) newest = seq;
    if (seen.size > SEEN_MAX * 2) for (const n of seen) if (n <= newest - SEEN_MAX) seen.delete(n);
    return true;
  };
};
