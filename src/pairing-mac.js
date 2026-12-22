export const PAIRING_FIELDS = ['v', 'cap', 'host', 'name', 'mac'];
const WORDS = 6;
const encoder = new TextEncoder();
const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
const fromHex = (text) => Uint8Array.from(text.match(/../g), (pair) => parseInt(pair, 16));
const hmacKey = (nonce, usage) => globalThis.crypto.subtle.importKey('raw', nonce, { name: 'HMAC', hash: 'SHA-256' }, false, [usage]);

export const pairingMac = (label) => {
  const input = ({ host, name }, user, expiry) => JSON.stringify([label, 1, host, name, user, expiry]);
  const bytesOf = (offer, user, expiry) => encoder.encode(input(offer, user, expiry));
  return {
    input,
    async fingerprint(offer, user, expiry, words) {
      const bytes = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytesOf(offer, user, expiry)));
      const bits = BigInt('0x' + hex(bytes));
      return Array.from({ length: WORDS }, (_, i) => words[Number((bits >> BigInt(256 - 11 * (i + 1))) & 2047n)]);
    },
    async sign(nonce, offer, user, expiry) {
      return hex(new Uint8Array(await globalThis.crypto.subtle.sign('HMAC', await hmacKey(nonce, 'sign'), bytesOf(offer, user, expiry))));
    },
    async verifies(nonce, mac, offer, user, expiry) {
      return globalThis.crypto.subtle.verify('HMAC', await hmacKey(nonce, 'verify'), fromHex(mac), bytesOf(offer, user, expiry));
    }
  };
};
