import { hexChannelId } from './channel-hex.js';
import { cleanPicture } from './image-metadata.js';
import { buildKeepTags } from './modules/voice-thread.js';

const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;

const mb = (bytes) => (bytes / (1024 * 1024)).toFixed(1);

const BLOSSOM_SERVERS = [
  'https://blossom.nostr.build',
  'https://files.sovbit.host',
  'https://nostrcheck.me'
];

const cancelled = () => Object.assign(new Error('upload cancelled'), { name: 'AbortError' });

const putWithProgress = (url, file, headers, onProgress, signal) => new Promise((resolve, reject) => {
  const xhr = new XMLHttpRequest();
  xhr.open('PUT', url);
  for (const [k, v] of Object.entries(headers)) xhr.setRequestHeader(k, v);
  const abort = () => xhr.abort();
  const done = (fn, value) => { if (signal) signal.removeEventListener('abort', abort); fn(value); };
  xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress({ sent: e.loaded, total: e.total }); };
  xhr.onload = () => done(resolve, { ok: xhr.status >= 200 && xhr.status < 300, status: xhr.status, json: async () => JSON.parse(xhr.responseText) });
  xhr.onerror = () => done(reject, new Error('network error'));
  xhr.onabort = () => done(reject, cancelled());
  if (signal) signal.addEventListener('abort', abort);
  xhr.send(file);
});

const hashFile = async (file) => {
  const buf = await file.arrayBuffer();
  const h = await crypto.subtle.digest('SHA-256', buf);
  return Array.from(new Uint8Array(h)).map(b => b.toString(16).padStart(2, '0')).join('');
};

export class Media {
  constructor({ relayPool, auth, servers = BLOSSOM_SERVERS }) {
    if (!relayPool || !auth) throw new Error('Media: deps required');
    this.pool = relayPool; this.auth = auth; this.servers = servers;
    this.gate = null;
    this.keepDetails = null;
  }

  // A file as it will leave this browser: pictures lose their place, device and author details unless the sender keeps them.
  async prepare(file) {
    if (this.keepDetails?.()) return file;
    try { return await cleanPicture(file); }
    catch (e) { throw new Error(e.message + '; to send it as it is, turn off removing picture details in your settings'); }
  }

  _signPost(serverId, channelId, template) { return this.signPost ? this.signPost(serverId, channelId, template) : this.auth.sign(template); }

  // encrypted: the caller encrypts the bytes itself and says nothing of them in the clear (the Files of a private channel).
  _assertMayPost(serverId, channelId, { encrypted = false } = {}) {
    if (!encrypted && this.sealed?.(serverId, channelId)) throw new Error('files cannot be attached to a message in a private channel yet; add them in its Files');
    if (this.gate?.(serverId, channelId)) throw new Error('you do not have permission to upload files in this channel');
    const slowed = this.pace?.(serverId, channelId) || 0;
    if (slowed > 0) throw new Error('slowmode: you can post again in ' + Math.ceil(slowed / 1000) + ' s');
  }

  async _genAuth(file) {
    if (!this.auth.pubkey) throw new Error('Not authenticated');
    const hash = await hashFile(file);
    const signed = await this.auth.sign({
      kind: 24242, created_at: Math.floor(Date.now() / 1000),
      tags: [['t', 'upload'], ['x', hash], ['expiration', String(Math.floor(Date.now() / 1000) + 600)]],
      content: 'Upload ' + file.name
    });
    const bytes = new TextEncoder().encode(JSON.stringify(signed));
    let bin = '';
    bytes.forEach((b) => { bin += String.fromCharCode(b); });
    return { header: 'Nostr ' + btoa(bin), hash };
  }

  async _uploadBlossom(file, serverUrl, { onProgress = null, signal = null } = {}) {
    const { header } = await this._genAuth(file);
    const headers = { Authorization: header, 'Content-Type': file.type || 'application/octet-stream' };
    const res = onProgress && typeof XMLHttpRequest === 'function'
      ? await putWithProgress(serverUrl + '/upload', file, headers, onProgress, signal)
      : await fetch(serverUrl + '/upload', { method: 'PUT', body: file, headers, signal });
    if (!res.ok) throw new Error('status ' + res.status);
    const data = await res.json();
    const url = data.url || (data.content && JSON.parse(data.content).url);
    if (!url) throw new Error('no url in response');
    return url;
  }

  async deleteBlob(url) {
    let parsed;
    try { parsed = new URL(url); } catch { throw new Error('not a blob address'); }
    const hash = (/^\/([0-9a-f]{64})(\.[A-Za-z0-9]+)?$/.exec(parsed.pathname) || [])[1];
    if (!hash) throw new Error('the address is not content addressed, so the host cannot be asked to delete it');
    if (!this.auth.pubkey) throw new Error('Not authenticated');
    const signed = await this.auth.sign({
      kind: 24242, created_at: Math.floor(Date.now() / 1000),
      tags: [['t', 'delete'], ['x', hash], ['expiration', String(Math.floor(Date.now() / 1000) + 600)]],
      content: 'Delete ' + hash
    });
    const bytes = new TextEncoder().encode(JSON.stringify(signed));
    let bin = '';
    bytes.forEach((b) => { bin += String.fromCharCode(b); });
    let res;
    try { res = await fetch(parsed.origin + '/' + hash, { method: 'DELETE', headers: { Authorization: 'Nostr ' + btoa(bin) } }); }
    catch (e) { throw new Error('the host did not answer the delete request (' + e.message + ')'); }
    if (res.ok || res.status === 404) return { status: res.status, host: parsed.host };
    throw new Error('the host ' + parsed.host + ' refused to delete the file (status ' + res.status + ')');
  }

  async upload(file, opts = {}) {
    if (!file || typeof file.size !== 'number') throw new Error('file required');
    if (file.size > MAX_UPLOAD_BYTES) throw new Error('file is ' + mb(file.size) + ' MB — the limit is ' + mb(MAX_UPLOAD_BYTES) + ' MB');
    const errors = [];
    for (const srv of this.servers) {
      if (opts.signal && opts.signal.aborted) throw cancelled();
      try { return { url: await this._uploadBlossom(file, srv, opts), type: file.type, name: file.name, size: file.size }; }
      catch (e) { if (opts.signal && opts.signal.aborted) throw cancelled(); errors.push(srv + ': ' + e.message); }
    }
    throw new Error('upload failed: ' + errors.join('; '));
  }

  async download(url, { onProgress = null, maxBytes = 0 } = {}) {
    const res = await fetch(url);
    if (!res.ok) throw new Error('download failed: ' + res.status);
    const total = Number(res.headers.get('content-length')) || 0;
    if (maxBytes && total > maxBytes) throw new Error('the file is ' + mb(total) + ' MB, over the ' + mb(maxBytes) + ' MB limit');
    if (!maxBytes && (!onProgress || !res.body?.getReader)) {
      const buf = await res.arrayBuffer();
      return { bytes: new Uint8Array(buf), type: res.headers.get('content-type') || '', size: buf.byteLength };
    }
    const reader = res.body.getReader();
    const chunks = [];
    let received = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      received += value.length;
      if (maxBytes && received > maxBytes) { reader.cancel(); throw new Error('the file is over the ' + mb(maxBytes) + ' MB limit'); }
      if (onProgress) onProgress({ received, total });
    }
    const out = new Uint8Array(received);
    let off = 0;
    for (const c of chunks) { out.set(c, off); off += c.length; }
    return { bytes: out, type: res.headers.get('content-type') || '', size: received };
  }

  async fetchBlob(hash) {
    if (!/^[0-9a-f]{64}$/i.test(hash || '')) throw new Error('fetchBlob: hash must be 64 hex characters');
    const errors = [];
    for (const srv of this.servers) {
      try {
        const url = srv.replace(/\/$/, '') + '/' + hash;
        const res = await fetch(url);
        if (!res.ok) { errors.push(srv + ': ' + res.status); continue; }
        const buf = await res.arrayBuffer();
        return { url, bytes: new Uint8Array(buf), type: res.headers.get('content-type') || '' };
      } catch (e) { errors.push(srv + ': ' + e.message); }
    }
    throw new Error('fetchBlob failed: ' + errors.join('; '));
  }

  isMedia(url) {
    if (typeof url !== 'string') return null;
    if (/\.(png|jpe?g|gif|webp|avif|heic|heif|tiff?|bmp)(\?|$)/i.test(url)) return 'image';
    if (/\.(mp4|webm|mov|ogg|ogv|mkv|m4v|avi)(\?|$)/i.test(url)) return 'video';
    if (/\.(mp3|wav|m4a|aac|opus|oga|flac)(\?|$)/i.test(url)) return 'audio';
    return null;
  }

  extractUrls(text) { return text ? (text.match(/https?:\/\/[^\s<>"]+/g) || []) : []; }

  async sendMedia(file, { channelId, serverId, onProgress = null, signal = null }) {
    if (file.size > MAX_UPLOAD_BYTES) throw new Error('file is ' + mb(file.size) + ' MB — the limit is ' + mb(MAX_UPLOAD_BYTES) + ' MB');
    this._assertMayPost(serverId, channelId);
    const chanHex = await hexChannelId(channelId, serverId);
    const result = await this.upload(await this.prepare(file), { onProgress, signal });
    if (signal && signal.aborted) throw cancelled();
    const imetaTag = ['imeta', 'url ' + result.url, 'm ' + result.type];
    if (result.size) imetaTag.push('size ' + result.size);
    const signed = await this._signPost(serverId, channelId, {
      kind: 42, created_at: Math.floor(Date.now() / 1000),
      tags: [['e', chanHex, '', 'root'], imetaTag], content: result.url
    });
    this.posted?.(serverId, channelId);
    this.pool.publish(signed);
    return { signed, result };
  }

  async sendAudioClip(file, { channelId, serverId, durationMs, speaker, seq }) {
    if (!String(file.type || '').startsWith('audio/')) throw new Error('sendAudioClip needs an audio file');
    if (file.size > MAX_UPLOAD_BYTES) throw new Error('clip is ' + mb(file.size) + ' MB — the limit is ' + mb(MAX_UPLOAD_BYTES) + ' MB');
    this._assertMayPost(serverId, channelId);
    const channelHex = await hexChannelId(channelId, serverId);
    const result = await this.upload(file);
    const signed = await this._signPost(serverId, channelId, {
      kind: 42, created_at: Math.floor(Date.now() / 1000),
      tags: buildKeepTags({ channelHex, url: result.url, mime: result.type, durationMs, speaker: speaker || this.auth.pubkey, seq }),
      content: result.url
    });
    this.pool.publish(signed);
    return { signed, result };
  }
}

export const createMedia = (opts) => new Media(opts);
