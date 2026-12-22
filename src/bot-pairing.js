import { KIND, HEX64, contentOf, dTag, required, tagOf, verified } from './capabilities/records.js';
import { PAIRING_FIELDS, pairingMac } from './pairing-mac.js';
import { botNameRefusal } from './policy/bots.js';

const mac = pairingMac('zellous-bot-pair');

export const botMacInput = mac.input;
export const botFingerprint = mac.fingerprint;

export async function botPairAnswer({ host, name, nonce, user, expiry, id, now }) {
  const proof = await mac.sign(nonce, { host, name }, user, expiry);
  return { kind: KIND, created_at: Math.floor(now / 1000), tags: [['d', dTag.pair(id)], ['p', user]], content: JSON.stringify({ v: 1, cap: 'bot', host, name, mac: proof }) };
}

export async function readBotAnswer(event, pairing, { now, verify, words }) {
  required({ now, verify });
  const refuse = (reason) => ({ answer: null, reason });
  if (event?.kind !== KIND || !verified(event, verify)) return refuse('not a signed answer');
  if (Math.floor(now / 1000) >= pairing.expiry) return refuse('the code has expired');
  if (tagOf(event, 'd') !== dTag.pair(pairing.id) || tagOf(event, 'p') !== pairing.user) return refuse('answers another pairing');
  const c = contentOf(event);
  if (!c || c.v !== 1 || c.cap !== 'bot') return refuse('is not a bot program');
  if (Object.keys(c).some((k) => !PAIRING_FIELDS.includes(k)) || event.tags.length !== 2) return refuse('carries something a pairing answer may not');
  if (c.host !== event.pubkey || c.host === pairing.user) return refuse('names no key of its own');
  if (botNameRefusal(c.name)) return refuse('asks for a name a bot may not have');
  const offer = { host: c.host, name: c.name };
  if (typeof c.mac !== 'string' || !HEX64.test(c.mac) || !(await mac.verifies(pairing.nonce, c.mac, offer, pairing.user, pairing.expiry))) return refuse('does not come from a program that read your code');
  return { reason: 'ok', answer: { offer, fingerprint: await botFingerprint(offer, pairing.user, pairing.expiry, words) } };
}
