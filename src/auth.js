import { safeSetItem } from './safe-storage.js';

const b2hex = (bytes) => Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('');
const ENC_KEY = 'zn_sk_enc';
const IDENTITIES_KEY = 'zn_identities';
// Which kind of signer this person chose, never a key or a secret.
const SIGNER_KEY = 'zn_signer';
const MIN_PASSPHRASE = 8;
const SCRYPT_LOG_N = 16;
const yieldToUi = () => new Promise((resolve) => setTimeout(resolve, 0));

export class KeyLockedError extends Error {
  constructor() { super('Your key is locked. Unlock it with your passphrase first.'); this.name = 'KeyLockedError'; this.code = 'KEY_LOCKED'; }
}

const hex2b = (hex) => {
  const a = new Uint8Array(hex.length / 2);
  for (let i = 0; i < a.length; i++) a[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return a;
};

export class NostrAuth extends EventTarget {
  constructor({ nostrTools, storage = null, extension = null, nip49 = null } = {}) {
    super();
    if (!nostrTools) throw new Error('nostrTools required');
    this.NT = nostrTools;
    this.nip49 = nip49 || nostrTools.nip49 || null;
    this.locked = false;
    this.storage = storage;
    this.extension = extension;
    this.pubkey = '';
    this.privkey = null;
    this.profile = null;
  }

  loadFromStorage() {
    if (!this.storage) return false;
    const encrypted = this.storage.getItem(ENC_KEY);
    const pkHex = this.storage.getItem('zn_pk');
    if (encrypted && pkHex && /^[0-9a-f]{64}$/.test(pkHex)) {
      this.pubkey = pkHex;
      this.privkey = null;
      this.locked = true;
      this._emit('locked', { pubkey: pkHex });
      return true;
    }
    const skHex = this.storage.getItem('zn_sk');
    if (!skHex || !pkHex) return false;
    try {
      this.privkey = hex2b(skHex);
      this.pubkey = pkHex;
      this._emit('login', { pubkey: pkHex });
      return true;
    } catch { return false; }
  }

  generateKey() {
    const sk = this.NT.generateSecretKey();
    const pk = this.NT.getPublicKey(sk);
    this._persist(sk, pk);
    this._emit('login', { pubkey: pk });
    return { pubkey: pk, privkey: sk };
  }

  importKey(input) {
    const trimmed = (input || '').trim();
    if (!trimmed) throw new Error('Enter a key');
    const sk = trimmed.startsWith('nsec')
      ? (() => { const d = this.NT.nip19.decode(trimmed); if (d.type !== 'nsec') throw new Error('not nsec'); return d.data; })()
      : (() => {
          if (!/^[0-9a-fA-F]{64}$/.test(trimmed)) throw new Error('Expected an nsec1… key or a 64-character hex secret key');
          return hex2b(trimmed);
        })();
    const pk = this.NT.getPublicKey(sk);
    this._persist(sk, pk);
    this._emit('login', { pubkey: pk });
    return { pubkey: pk, privkey: sk };
  }

  getExtension() {
    if (this.extension) return this.extension;
    if (typeof window === 'undefined' || !window.nostr) return null;
    return window.nostr;
  }

  async loginWithExtension() {
    const ext = this.getExtension();
    if (!ext || typeof ext.getPublicKey !== 'function') throw new Error('No extension provided');
    const pk = await ext.getPublicKey();
    if (typeof pk !== 'string' || !/^[0-9a-f]{64}$/.test(pk)) throw new Error('Extension returned an invalid public key');
    this.extension = ext;
    this.pubkey = pk;
    this.privkey = null;
    this.locked = false;
    this.storage?.removeItem(ENC_KEY);

    this.storage?.removeItem('zn_sk');
    this.storage?.removeItem('zn_pk');
    this.chooseSigner('extension');
    this._emit('login', { pubkey: pk });
    return pk;
  }

  chooseSigner(kind) {
    if (this.storage) safeSetItem(this.storage, this, SIGNER_KEY, kind);
  }

  // Someone who chose a signer is never given a new key in its place: the host asks that signer again.
  signerChoice() { return this.storage?.getItem(SIGNER_KEY) || null; }

  async sign(eventTemplate) {
    // An event signed with our own key is not verified again. Schnorr verification costs about as much
    // as signing, both are synchronous main-thread work, and a profile of a page that signs at startup
    // shows secp256k1 as a blocking slice of its load. Verifying what we just produced proves nothing
    // the signing step did not. An event an extension signed is verified: that signature is not ours.
    if (this.privkey) return this._checkSigned(this.NT.finalizeEvent(eventTemplate, this.privkey), false);
    const ext = this.getExtension();
    if (ext) return this._checkSigned(await ext.signEvent(eventTemplate), true);
    if (this.locked) throw new KeyLockedError();
    throw new Error('No signing key available');
  }

  _checkSigned(signed, verify = true) {
    if (!signed || signed.pubkey !== this.pubkey) throw new Error('Signed event pubkey does not match the logged-in key');
    if (verify && !this.NT.verifyEvent(signed)) throw new Error('Signed event failed signature verification');
    return signed;
  }

  isLocked() { return this.locked; }

  hasPassphrase() { return !!this.storage?.getItem(ENC_KEY); }

  encryptedKey() { return this.storage?.getItem(ENC_KEY) || null; }

  _requireNip49() {
    if (!this.nip49) throw new Error('Passphrase protection is not available in this build');
    return this.nip49;
  }

  _decryptWith(encrypted, passphrase) {
    try { return this._requireNip49().decrypt(encrypted, passphrase); } catch (e) {
      if (/not available/.test(e.message)) throw e;
      throw new Error('Wrong passphrase');
    }
  }

  async unlock(passphrase) {
    const encrypted = this.encryptedKey();
    if (!encrypted) throw new Error('This key has no passphrase');
    await yieldToUi();
    const sk = this._decryptWith(encrypted, String(passphrase || ''));
    if (this.NT.getPublicKey(sk) !== this.pubkey) throw new Error('That passphrase unlocks a different key');
    this.privkey = sk;
    this.locked = false;
    this._emit('unlock', { pubkey: this.pubkey });
    this._emit('login', { pubkey: this.pubkey });
    return true;
  }

  lock() {
    if (!this.hasPassphrase()) throw new Error('Set a passphrase before locking the key');
    this.privkey = null;
    this.locked = true;
    this._emit('locked', { pubkey: this.pubkey });
  }

  async protect(passphrase) {
    const pass = String(passphrase || '');
    if (!this.privkey) throw this.locked ? new KeyLockedError() : new Error('Only a key held in this browser can be protected');
    if (pass.length < MIN_PASSPHRASE) throw new Error('Use a passphrase of at least ' + MIN_PASSPHRASE + ' characters');
    if (!this.storage) throw new Error('No storage to protect the key in');
    const nip49 = this._requireNip49();
    await yieldToUi();
    const encrypted = nip49.encrypt(this.privkey, pass, SCRYPT_LOG_N);
    if (b2hex(nip49.decrypt(encrypted, pass)) !== b2hex(this.privkey)) throw new Error('Could not verify the encrypted key, nothing was changed');
    const identities = await this._identitiesProtected(pass);
    if (!safeSetItem(this.storage, this, ENC_KEY, encrypted)) throw new Error('Could not save the encrypted key, nothing was changed');
    this.storage.removeItem('zn_sk');
    if (identities) this.storage.setItem(IDENTITIES_KEY, JSON.stringify(identities));
    this._emit('protected', { pubkey: this.pubkey });
    return true;
  }

  async unprotect(passphrase) {
    const encrypted = this.encryptedKey();
    if (!encrypted) throw new Error('This key has no passphrase');
    await yieldToUi();
    const sk = this._decryptWith(encrypted, String(passphrase || ''));
    if (this.NT.getPublicKey(sk) !== this.pubkey) throw new Error('That passphrase unlocks a different key');
    const identities = this._identitiesUnprotected(String(passphrase));
    if (!safeSetItem(this.storage, this, 'zn_sk', b2hex(sk))) throw new Error('Could not save the key, nothing was changed');
    this.storage.removeItem(ENC_KEY);
    if (identities) this.storage.setItem(IDENTITIES_KEY, JSON.stringify(identities));
    this.privkey = sk;
    this.locked = false;
    this._emit('unprotected', { pubkey: this.pubkey });
    return true;
  }

  _readIdentities() {
    try { const v = JSON.parse(this.storage?.getItem(IDENTITIES_KEY) || 'null'); return Array.isArray(v) ? v : null; } catch { return null; }
  }

  async _identitiesProtected(pass) {
    const list = this._readIdentities();
    if (!list || !list.some((x) => x && /^[0-9a-f]{64}$/.test(x.sk || ''))) return null;
    const nip49 = this._requireNip49();
    const out = [];
    for (const x of list) {
      if (x && /^[0-9a-f]{64}$/.test(x.sk || '')) {
        await yieldToUi();
        const { sk, ...rest } = x;
        out.push({ ...rest, enc: nip49.encrypt(hex2b(sk), pass, SCRYPT_LOG_N) });
      } else out.push(x);
    }
    return out;
  }

  _identitiesUnprotected(pass) {
    const list = this._readIdentities();
    if (!list || !list.some((x) => x && x.enc)) return null;
    return list.map((x) => {
      if (!x || !x.enc) return x;
      try { const { enc, ...rest } = x; return { ...rest, sk: b2hex(this.nip49.decrypt(enc, pass)) }; } catch { return x; }
    });
  }

  _persistEncrypted(encrypted, pk) {
    this.privkey = null;
    this.pubkey = pk;
    this.locked = true;
    if (!this.storage) return;
    this.storage.removeItem(SIGNER_KEY);
    this.storage.setItem(ENC_KEY, encrypted);
    this.storage.setItem('zn_pk', pk);
    this.storage.removeItem('zn_sk');
  }

  logout() {
    this.locked = false;
    this.storage?.removeItem(SIGNER_KEY);
    this.storage?.removeItem(ENC_KEY);
    this.storage?.removeItem('zn_sk');
    this.storage?.removeItem('zn_pk');
    this.pubkey = '';
    this.privkey = null;
    this.profile = null;
    this._emit('logout', {});
  }

  isLoggedIn() { return !!this.pubkey; }

  npubShort(pubkey = this.pubkey) {
    if (!pubkey) return '';
    this._npubShorts ||= new Map();
    let short = this._npubShorts.get(pubkey);
    if (!short) {
      const npub = this.NT.nip19.npubEncode(pubkey);
      short = npub.slice(0, 8) + '...' + npub.slice(-4);
      if (this._npubShorts.size >= 5000) this._npubShorts.clear();
      this._npubShorts.set(pubkey, short);
    }
    return short;
  }

  npubEncode(pubkey = this.pubkey) {
    return pubkey ? this.NT.nip19.npubEncode(pubkey) : '';
  }

  nsecEncode() {
    if (!this.privkey) return null;
    return this.NT.nip19.nsecEncode(this.privkey);
  }

  _persist(sk, pk) {
    this.privkey = sk;
    this.pubkey = pk;
    this.locked = false;
    if (!this.storage) return;
    this.storage.removeItem(SIGNER_KEY);
    this.storage.removeItem(ENC_KEY);
    const okSk = safeSetItem(this.storage, this, 'zn_sk', b2hex(sk));
    const okPk = safeSetItem(this.storage, this, 'zn_pk', pk);
    if (!okSk || !okPk) {
      try { this.storage.removeItem('zn_sk'); this.storage.removeItem('zn_pk'); } catch {}
      this._emit('persist-failed', { pubkey: pk });
    }
  }

  _emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }
}

export const createAuth = (opts) => new NostrAuth(opts);
