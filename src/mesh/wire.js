export const T = { PING: 1, PONG: 2, SUMMARY: 3, DIRECT: 4, ROUTED: 5, FAN: 6, FANNED: 7, PLAN: 8 };
export const KIND = { DATA: 1, TEXT: 2, LOSSY: 3, LOSSY_TEXT: 4, ACK: 5, PROBE: 6, PROBEACK: 7, STREAMKEY: 8, VOICE: 9, VIDEO: 10, CONTROL: 11 };
const KEY_BYTES = 32;
const IV_BYTES = 12;
export const TAG_BYTES = 16;
const HEAD = 1 + KEY_BYTES * 2;

const text = new TextEncoder();
const read = new TextDecoder();
export const bytesOf = (hex) => Uint8Array.from(hex.match(/../g), (h) => parseInt(h, 16));
export const hexOf = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

export const join = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) { out.set(part, at); at += part.length; }
  return out;
};

export const control = (type, value) => join(Uint8Array.of(type), text.encode(JSON.stringify(value)));
export const parseControl = (frame) => { try { return JSON.parse(read.decode(frame.subarray(1))); } catch { return null; } };

const INNER = 13;
export const words = (...numbers) => {
  const out = new Uint8Array(numbers.length * 4);
  const view = new DataView(out.buffer);
  numbers.forEach((n, i) => view.setUint32(i * 4, n));
  return out;
};
export const wordAt = (bytes, i) => new DataView(bytes.buffer, bytes.byteOffset).getUint32(i * 4);
export const inner = ({ kind, stream, seq, base = 0, payload }) => join(Uint8Array.of(kind), words(stream, seq, base), payload);
export const parseInner = (bytes) => {
  if (bytes.length < INNER) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset);
  return { kind: bytes[0], stream: view.getUint32(1), seq: view.getUint32(5), base: view.getUint32(9), payload: bytes.subarray(INNER) };
};

export const directFrame = (body) => join(Uint8Array.of(T.DIRECT), body);

export const routedHead = (from, to) => join(Uint8Array.of(T.ROUTED), bytesOf(from), bytesOf(to));
export const readRouted = (frame) => (frame.length > HEAD + IV_BYTES + TAG_BYTES ? { from: hexOf(frame.subarray(1, 1 + KEY_BYTES)), to: hexOf(frame.subarray(1 + KEY_BYTES, HEAD)), head: frame.subarray(0, HEAD), iv: frame.subarray(HEAD, HEAD + IV_BYTES), box: frame.subarray(HEAD + IV_BYTES) } : null);

export const randomIv = () => globalThis.crypto.getRandomValues(new Uint8Array(IV_BYTES));

export const seal = async (key, iv, aad, plain) => new Uint8Array(await globalThis.crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, plain));
export const open = async (key, iv, aad, box) => {
  try { return new Uint8Array(await globalThis.crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, box)); } catch { return null; }
};

export const pairKeys = async (secret, room) => {
  const { subtle } = globalThis.crypto;
  const base = await subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey']);
  const derive = (info, type, usage) => subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: text.encode(room), info: text.encode(info) }, base, type, false, usage);
  return {
    box: await derive('wireweave-mesh-box', { name: 'AES-GCM', length: 256 }, ['encrypt', 'decrypt']),
    tag: await derive('wireweave-mesh-tag', { name: 'HMAC', hash: 'SHA-256', length: 256 }, ['sign', 'verify']),
  };
};

export const tagOf = async (key, bytes) => new Uint8Array(await globalThis.crypto.subtle.sign('HMAC', key, bytes)).slice(0, TAG_BYTES);
export const sameBytes = (a, b) => a.length === b.length && a.reduce((diff, x, i) => diff | (x ^ b[i]), 0) === 0;

export const newStreamKey = async () => {
  const raw = globalThis.crypto.getRandomValues(new Uint8Array(32));
  return { raw, key: await importStreamKey(raw) };
};
export const importStreamKey = (raw) => globalThis.crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);

const FAN_ENTRY = KEY_BYTES + TAG_BYTES;
export const fanFrame = (from, entries, iv, box) => {
  const count = new Uint8Array(2);
  new DataView(count.buffer).setUint16(0, entries.length);
  return join(Uint8Array.of(T.FAN), bytesOf(from), count, ...entries.flatMap(([to, tag]) => [bytesOf(to), tag]), iv, box);
};
export const readFan = (frame) => {
  if (frame.length < 1 + KEY_BYTES + 2) return null;
  const count = new DataView(frame.buffer, frame.byteOffset).getUint16(1 + KEY_BYTES);
  const start = 1 + KEY_BYTES + 2;
  const end = start + count * FAN_ENTRY;
  if (frame.length <= end + IV_BYTES + TAG_BYTES) return null;
  const entries = [];
  for (let at = start; at < end; at += FAN_ENTRY) entries.push({ to: hexOf(frame.subarray(at, at + KEY_BYTES)), tag: frame.subarray(at + KEY_BYTES, at + FAN_ENTRY) });
  return { from: hexOf(frame.subarray(1, 1 + KEY_BYTES)), entries, rest: frame.subarray(end) };
};
export const fannedFrame = (from, tag, rest) => join(Uint8Array.of(T.FANNED), bytesOf(from), tag, rest);
export const readFanned = (frame) => {
  const start = 1 + KEY_BYTES + TAG_BYTES;
  if (frame.length <= start + IV_BYTES + TAG_BYTES) return null;
  return { from: hexOf(frame.subarray(1, 1 + KEY_BYTES)), tag: frame.subarray(1 + KEY_BYTES, start), rest: frame.subarray(start), iv: frame.subarray(start, start + IV_BYTES), box: frame.subarray(start + IV_BYTES) };
};
