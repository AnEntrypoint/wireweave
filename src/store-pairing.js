import { KIND, HEX64, contentOf, dTag, required, tagOf, verified } from './capabilities/records.js';
import { PAIRING_FIELDS, pairingMac } from './pairing-mac.js';
import { storeNameRefusal } from './policy/stores.js';

const TAGS = ['d', 'p', 'r', 'expiration'];
const mac = pairingMac('zellous-store-pair');

export const storeMacInput = mac.input;
export const storeFingerprint = mac.fingerprint;

export async function storePairAnswer({ host, name, nonce, user, expiry, id, now }) {
  const proof = await mac.sign(nonce, { host, name }, user, expiry);
  return { kind: KIND, created_at: Math.floor(now / 1000), tags: [['d', dTag.pair(id)], ['p', user], ['r', host], ['expiration', String(expiry)]], content: JSON.stringify({ v: 1, cap: 'store', host, name, mac: proof }) };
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
  if (Object.keys(c).some((k) => !PAIRING_FIELDS.includes(k)) || names.some((n) => !TAGS.includes(n)) || new Set(names).size !== names.length) return refuse('carries something a pairing answer may not');
  if (c.host !== event.pubkey || c.host === pairing.user) return refuse('names no key of its own');
  if ((tagOf(event, 'r') ?? c.host) !== c.host || (tagOf(event, 'expiration') ?? String(pairing.expiry)) !== String(pairing.expiry)) return refuse('carries something a pairing answer may not');
  if (storeNameRefusal(c.name)) return refuse('asks for a name a store may not have');
  const offer = { host: c.host, name: c.name };
  if (typeof c.mac !== 'string' || !HEX64.test(c.mac) || !(await mac.verifies(pairing.nonce, c.mac, offer, pairing.user, pairing.expiry))) return refuse('does not come from a program that read your code');
  return { reason: 'ok', answer: { offer, fingerprint: await storeFingerprint(offer, pairing.user, pairing.expiry, words) } };
}
