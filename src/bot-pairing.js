import { KIND, HEX64, contentOf, dTag, required, tagOf, verified } from './capabilities/records.js';
import { botNameRefusal } from './policy/bots.js';

// Pairing a bot program: the browser's code, the program's answer, six words compared by the admin. The answer has
// exactly these fields. A webhook token is the program's own: an answer carrying anything else is refused unread.
const FIELDS = ['v', 'cap', 'host', 'name', 'mac'];
const WORDS = 6;
const encoder = new TextEncoder();
const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
const fromHex = (text) => Uint8Array.from(text.match(/../g), (pair) => parseInt(pair, 16));

export const botMacInput = ({ host, name }, user, expiry) => JSON.stringify(['zellous-bot-pair', 1, host, name, user, expiry]);

const hmac = async (nonce, usage) => globalThis.crypto.subtle.importKey('raw', nonce, { name: 'HMAC', hash: 'SHA-256' }, false, [usage]);

export async function botFingerprint(offer, user, expiry, words) {
  const bytes = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', encoder.encode(botMacInput(offer, user, expiry))));
  const bits = BigInt('0x' + hex(bytes));
  return Array.from({ length: WORDS }, (_, i) => words[Number((bits >> BigInt(256 - 11 * (i + 1))) & 2047n)]);
}

// The program's side: what it signs with the bot key after reading the code.
export async function botPairAnswer({ host, name, nonce, user, expiry, id, now }) {
  const mac = hex(new Uint8Array(await globalThis.crypto.subtle.sign('HMAC', await hmac(nonce, 'sign'), encoder.encode(botMacInput({ host, name }, user, expiry)))));
  return { kind: KIND, created_at: Math.floor(now / 1000), tags: [['d', dTag.pair(id)], ['p', user]], content: JSON.stringify({ v: 1, cap: 'bot', host, name, mac }) };
}

export async function readBotAnswer(event, pairing, { now, verify, words }) {
  required({ now, verify });
  const refuse = (reason) => ({ answer: null, reason });
  if (event?.kind !== KIND || !verified(event, verify)) return refuse('not a signed answer');
  if (Math.floor(now / 1000) >= pairing.expiry) return refuse('the code has expired');
  if (tagOf(event, 'd') !== dTag.pair(pairing.id) || tagOf(event, 'p') !== pairing.user) return refuse('answers another pairing');
  const c = contentOf(event);
  if (!c || c.v !== 1 || c.cap !== 'bot') return refuse('is not a bot program');
  if (Object.keys(c).some((k) => !FIELDS.includes(k)) || event.tags.length !== 2) return refuse('carries something a pairing answer may not');
  if (c.host !== event.pubkey || c.host === pairing.user) return refuse('names no key of its own');
  if (botNameRefusal(c.name)) return refuse('asks for a name a bot may not have');
  const offer = { host: c.host, name: c.name };
  if (typeof c.mac !== 'string' || !HEX64.test(c.mac) || !(await globalThis.crypto.subtle.verify('HMAC', await hmac(pairing.nonce, 'verify'), fromHex(c.mac), encoder.encode(botMacInput(offer, pairing.user, pairing.expiry))))) return refuse('does not come from a program that read your code');
  return { reason: 'ok', answer: { offer, fingerprint: await botFingerprint(offer, pairing.user, pairing.expiry, words) } };
}
