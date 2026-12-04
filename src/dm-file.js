export const DM_FILE_KIND = 15;
export const MAX_DM_FILE_BYTES = 20 * 1024 * 1024;
export const DM_FILE_ALGO = 'aes-gcm';
const IMAGE_MIME = /^image\/(png|jpeg|gif|webp|avif|bmp)$/;

const toHex = (u8) => Array.from(u8, (b) => b.toString(16).padStart(2, '0')).join('');
const fromHex = (s) => { const out = new Uint8Array(s.length / 2); for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16); return out; };
const sha256Hex = async (u8) => toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', u8)));

export class DmFileError extends Error {
  constructor(code, message) { super(message); this.name = 'DmFileError'; this.code = code; }
}

export const safeFileMime = (type) => (IMAGE_MIME.test(type || '') ? type : 'application/octet-stream');
export const isPreviewImage = (type) => IMAGE_MIME.test(type || '');

// With a key and nonce already given, the same bytes come out again: that is how a lost copy is put back.
export async function encryptFile(bytes, kept = null) {
  const key = kept ? fromHex(kept.key) : crypto.getRandomValues(new Uint8Array(32));
  const nonce = kept ? fromHex(kept.nonce) : crypto.getRandomValues(new Uint8Array(12));
  const k = await crypto.subtle.importKey('raw', key, 'AES-GCM', false, ['encrypt']);
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, k, bytes));
  return { cipher, key: toHex(key), nonce: toHex(nonce), x: await sha256Hex(cipher) };
}

export async function decryptFile(cipher, { key, nonce, x }) {
  if (x && (await sha256Hex(cipher)) !== x) throw new DmFileError('integrity', 'the downloaded file does not match the hash the sender gave, so it was changed or is damaged');
  try {
    const k = await crypto.subtle.importKey('raw', fromHex(key), 'AES-GCM', false, ['decrypt']);
    return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromHex(nonce) }, k, cipher));
  } catch {
    throw new DmFileError('cannot-decrypt', 'this file could not be decrypted with the key in the message, so it was not encrypted for you or is damaged');
  }
}

export function buildFileRumorTags({ type, name, size, key, nonce, x }) {
  return [['file-type', type || 'application/octet-stream'], ['encryption-algorithm', DM_FILE_ALGO], ['decryption-key', key], ['decryption-nonce', nonce], ['x', x], ['size', String(size)], ['name', String(name || 'file').slice(0, 200)]];
}

export function parseFileRumor(rumor) {
  if (!rumor || rumor.kind !== DM_FILE_KIND) return null;
  const t = (k) => ((rumor.tags || []).find((x) => x[0] === k) || [])[1] || '';
  const url = String(rumor.content || '').trim();
  const algo = t('encryption-algorithm');
  const key = t('decryption-key'); const nonce = t('decryption-nonce');
  const base = { url, type: t('file-type') || 'application/octet-stream', name: t('name') || decodeURIComponent((url.split('?')[0].split('/').pop()) || 'file'), size: Number(t('size')) || 0, x: t('x') };
  if (!/^https:\/\/\S+$/.test(url)) return { ...base, error: 'the message does not carry a secure (https) file address' };
  if (algo !== DM_FILE_ALGO) return { ...base, error: 'this file uses an encryption (' + (algo || 'none') + ') this client cannot open' };
  if (!/^[0-9a-f]{64}$/.test(key) || !/^[0-9a-f]{24}$/.test(nonce)) return { ...base, error: 'the message has no valid decryption key' };
  return { ...base, key, nonce };
}
