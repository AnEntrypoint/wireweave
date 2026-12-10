import { replaceableTs } from './dtag.js';


export const REPORT_REASONS = ['spam', 'impersonation', 'illegal', 'nudity', 'profanity', 'malware', 'other'];

export class Mutes extends EventTarget {
  constructor({ relayPool, auth }) {
    super();
    if (!relayPool || !auth) throw new Error('Mutes: relayPool + auth required');
    this.pool = relayPool; this.auth = auth;
    this.muted = new Set();
    this._loaded = false;
    this._sub = null;
    if (typeof this.auth.addEventListener === 'function') {
      this.auth.addEventListener('logout', () => { this._loaded = false; this.muted = new Set(); if (this._sub) { this.pool.unsubscribe(this._sub); this._sub = null; } this._emit(); });
      this.auth.addEventListener('login', () => { if (!this._loaded) this.load(); });
    }
  }

  isMuted(pubkey) { return this.muted.has(pubkey); }

  async report(pubkey, reason, { eventId = '', serverId = '' } = {}) {
    if (!this.auth.isLoggedIn()) throw new Error('Not logged in');
    if (!REPORT_REASONS.includes(reason)) throw new Error('Unknown report reason: ' + reason);
    const tags = [eventId ? ['p', pubkey] : ['p', pubkey, reason], ...(eventId ? [['e', eventId, reason]] : []), ...(serverId ? [['s', serverId]] : [])];
    const signed = await this.auth.sign({ kind: 1984, created_at: Math.floor(Date.now() / 1000), tags, content: '' });
    this.pool.publish(signed);
    return signed.id;
  }
  list() { return Array.from(this.muted); }

  async mute(pubkey) {
    if (!this.auth.isLoggedIn()) throw new Error('Not logged in');
    if (this.muted.has(pubkey)) return;
    this.muted.add(pubkey);
    try { await this._publish(); } catch (e) { this.muted.delete(pubkey); throw e; }
    this._emit();
  }

  async unmute(pubkey) {
    if (!this.auth.isLoggedIn()) throw new Error('Not logged in');
    if (!this.muted.has(pubkey)) return;
    this.muted.delete(pubkey);
    try { await this._publish(); } catch (e) { this.muted.add(pubkey); throw e; }
    this._emit();
  }

  async _publish() {
    const tags = Array.from(this.muted).map((pk) => ['p', pk]);
    const signed = await this.auth.sign({ kind: 10000, created_at: replaceableTs(), tags, content: '' });
    this.pool.publish(signed);
  }

  load() {
    if (this._loaded) return;
    if (!this.auth.pubkey) {

      this.auth.addEventListener('login', () => this.load(), { once: true });
      return;
    }
    this._loaded = true;
    let latestTs = 0;
    this._sub = 'mutes-' + this.auth.pubkey;
    this.pool.subscribe(this._sub,
      [{ kinds: [10000], authors: [this.auth.pubkey] }],
      (event) => {
        if (event.pubkey !== this.auth.pubkey || event.kind !== 10000) return;
        if (event.created_at < latestTs) return;
        latestTs = event.created_at;
        this.muted = new Set((event.tags || []).filter((t) => t[0] === 'p').map((t) => t[1]));
        this._emit();
      });
  }

  _emit() { this.dispatchEvent(new CustomEvent('updated', { detail: { muted: this.list() } })); }
}

export const createMutes = (opts) => new Mutes(opts);
