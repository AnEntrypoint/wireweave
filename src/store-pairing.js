import { KIND, HEX64, contentOf, dTag, required, tagOf, verified } from './capabilities/records.js';
import { storeNameRefusal } from './policy/stores.js';

// Pairing a file store: the browser's code, the program's answer, six words compared by the admin.
const FIELDS = ['v', 'cap', 'host', 'name', 'mac'];
const TAGS = ['d', 'p', 'r', 'expiration'];
const WORDS = 6;
const encoder = new TextEncoder();
const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
const fromHex = (text) => Uint8Array.from(text.match(/../g), (pair) => parseInt(pair, 16));

export const storeMacInput = ({ host, name }, user, expiry) => JSON.stringify(['zellous-store-pair', 1, host, name, user, expiry]);

const hmac = async (nonce, usage) => globalThis.crypto.subtle.importKey('raw', nonce, { name: 'HMAC', hash: 'SHA-256' }, false, [usage]);

export async function storeFingerprint(offer, user, expiry, words) {
  const bytes = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', encoder.encode(storeMacInput(offer, user, expiry))));
  const bits = BigInt('0x' + hex(bytes));
  return Array.from({ length: WORDS }, (_, i) => words[Number((bits >> BigInt(256 - 11 * (i + 1))) & 2047n)]);
}

export async function storePairAnswer({ host, name, nonce, user, expiry, id, now }) {
  const mac = hex(new Uint8Array(await globalThis.crypto.subtle.sign('HMAC', await hmac(nonce, 'sign'), encoder.encode(storeMacInput({ host, name }, user, expiry)))));
  return { kind: KIND, created_at: Math.floor(now / 1000), tags: [['d', dTag.pair(id)], ['p', user], ['r', host], ['expiration', String(expiry)]], content: JSON.stringify({ v: 1, cap: 'store', host, name, mac }) };
}

export async function readStoreAnswer(event, pairing, { now, verify, words }) {
  required({ now, verify });
  const refuse = (reason) => ({ answer: null, reason });
  if (event?.kind !== KIND || !verified(event, verify)) return refuse('not a signed answer');
  if (Math.floor(now / 1000) >= pairing.expiry) return refuse('the code has expired');
  if (tagOf(event, 'd') !== dTag.pair(pairing.id) || tagOf(event, 'p') !== pairing.user) return refuse('answers another pairing');
  const c = contentOf(event);
  if (!c || c.v !== 1 || c.cap !== 'store') return refuse('is not a file store');
  const names = event.tags.map((t) => t[0]);
  if (Object.keys(c).some((k) => !FIELDS.includes(k)) || names.some((n) => !TAGS.includes(n)) || new Set(names).size !== names.length) return refuse('carries something a pairing answer may not');
  if (c.host !== event.pubkey || c.host === pairing.user) return refuse('names no key of its own');
  if ((tagOf(event, 'r') ?? c.host) !== c.host || (tagOf(event, 'expiration') ?? String(pairing.expiry)) !== String(pairing.expiry)) return refuse('carries something a pairing answer may not');
  if (storeNameRefusal(c.name)) return refuse('asks for a name a store may not have');
  const offer = { host: c.host, name: c.name };
  if (typeof c.mac !== 'string' || !HEX64.test(c.mac) || !(await globalThis.crypto.subtle.verify('HMAC', await hmac(pairing.nonce, 'verify'), fromHex(c.mac), encoder.encode(storeMacInput(offer, pairing.user, pairing.expiry))))) return refuse('does not come from a program that read your code');
  return { reason: 'ok', answer: { offer, fingerprint: await storeFingerprint(offer, pairing.user, pairing.expiry, words) } };
}
