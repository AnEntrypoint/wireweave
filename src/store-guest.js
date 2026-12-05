import { NostrAuth } from './auth.js'
import { RelayPool } from './relay-pool.js'
import { createDataSession } from './data.js'
import { presenceClaim } from './presence-claim.js'
import { sessionSeal } from './session-seal.js'
import { STORE_FRAME, TERMINAL_FRAME as FRAME, challengeAnswerFor, guestPassFor, roomForHost } from './capabilities/guest.js'
import { HEX64, contentOf } from './capabilities/records.js'

// The browser's side of a file store (zellous docs/notes/file-store.md): the same room, pass and challenge as a
// terminal share with the store key as session and host, then deposits and fetches in frames of their own.
const NAMESPACE = 'sharesies'
const CHUNK = 16 * 1024
const MAX_HEADER = 48 * 1024
const JOIN_MS = 30000
const SILENCE_MS = 60000
const BACKLOG = 1024 * 1024
const MAX_CHALLENGES = 3
const MAX_CHANNELS = 20
const encoder = new TextEncoder()
const decoder = new TextDecoder()
const plain = (value) => (typeof value === 'string' ? value : '').replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, '').slice(0, 200)
const hex = (bytes) => Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('')

export const encodeStoreMessage = (header, bytes = null) => {
  const head = encoder.encode(JSON.stringify(header))
  const out = new Uint8Array(5 + head.length + (bytes ? bytes.length : 0))
  out[0] = STORE_FRAME
  new DataView(out.buffer).setUint32(1, head.length)
  out.set(head, 5)
  if (bytes) out.set(bytes, 5 + head.length)
  return out
}

// body: the frame without its type byte.
export const readStoreMessage = (body) => {
  if (body.length < 4) return null
  const length = new DataView(body.buffer, body.byteOffset, 4).getUint32(0)
  if (length > MAX_HEADER || 4 + length > body.length) return null
  const header = contentOf({ content: decoder.decode(body.subarray(4, 4 + length)) })
  return header && typeof header.t === 'string' && Number.isSafeInteger(header.id) ? { header, bytes: body.subarray(4 + length) } : null
}

const channelsOf = (value) => (Array.isArray(value) ? value.filter((c) => typeof c === 'string' && c && c.length <= 200).slice(0, MAX_CHANNELS) : [])

export class StoreGuest extends EventTarget {
  constructor({ store, server, relays, exp, nostrTools, xstate, fsm, sign, now = () => Date.now(), createPeerConnection, joinMs = JOIN_MS, silenceMs = SILENCE_MS }) {
    super()
    if (!HEX64.test(store || '') || !server || typeof sign !== 'function') throw new Error('StoreGuest: a store key, a server and a signer are required')
    Object.assign(this, { delegation: { session: store, host: store, server, exp, relays }, nostrTools, xstate, fsm, signIdentity: sign, now, createPeerConnection, joinMs, silenceMs })
    this.store = store
    this.state = 'idle'
    this.reason = ''
    this.welcome = null
    this.challenges = 0
    this.next = 0
    this.requests = new Map()
    this.fetching = Promise.resolve()
  }

  join() {
    if (this.state !== 'idle') return Promise.reject(new Error('this store was already joined'))
    return new Promise((resolve, reject) => {
      const settled = () => {
        if (this.state === 'live') resolve(this.welcome)
        else if (this.state === 'ended') reject(new Error(this.reason))
        else return
        this.removeEventListener('state', settled)
      }
      this.addEventListener('state', settled)
      this._connect().catch((error) => this._end(error?.message || 'could not join'))
    })
  }

  async _connect() {
    this._set('signing')
    const { delegation, nostrTools } = this
    this.auth = new NostrAuth({ nostrTools })
    this.auth.generateKey()
    this.pass = await this.signIdentity(guestPassFor({ delegation, key: this.auth.pubkey, now: this.now() }))
    if (this.state !== 'signing') return
    this._set('connecting')
    this.pool = new RelayPool({ relays: delegation.relays, verifyEvent: nostrTools.verifyEvent, autoRotate: false, fallbackRelays: [] })
    this.pool.connect()
    this.data = createDataSession({ fsm: this.fsm, xstate: this.xstate, relayPool: this.pool, auth: this.auth, namespace: NAMESPACE, maxReassemblyBytes: 0, seal: sessionSeal({ nostrTools, secretKey: this.auth.privkey, admits: (peer) => peer === this.store }), presenceFrom: [this.store], claim: presenceClaim({ nostrTools, secretKey: this.auth.privkey, host: this.store, pass: this.pass }), ...(this.createPeerConnection ? { createPeerConnection: this.createPeerConnection } : {}) })
    const connect = this.data._maybeConnect.bind(this.data)
    this.data._maybeConnect = (peer) => { if (peer === this.store && this.state !== 'ended') connect(peer) }
    this.data.addEventListener('data', (e) => this._frame(e.detail))
    this.data.addEventListener('peer-close', (e) => { if (e.detail.peerPubkey === this.store && !e.detail.unreliable) this._end('the connection to the store closed') })
    this.timer = setTimeout(() => this._end('the store did not answer: it may be switched off, or you may have no access to it'), this.joinMs)
    await this.data.connect(await roomForHost(this.store), { displayName: 'guest' })
  }

  leave() { this._end('you left') }

  _send(frame) { return !!this.data && this.data.send(this.store, frame) }

  async _frame({ peerPubkey, data, unreliable }) {
    if (unreliable || peerPubkey !== this.store || this.state === 'ended') return
    if (!(data instanceof ArrayBuffer) && !ArrayBuffer.isView(data)) return
    const bytes = ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data)
    if (!bytes.length) return
    const body = bytes.subarray(1)
    if (bytes[0] === FRAME.CHALLENGE) {
      if (++this.challenges > MAX_CHALLENGES) return
      try {
        const answer = await this.auth.sign(challengeAnswerFor({ challenge: contentOf({ content: decoder.decode(body) }), delegation: this.delegation, peerKey: this.auth.pubkey, now: this.now() }))
        const out = encoder.encode(JSON.stringify({ delegation: this.pass, answer }))
        const framed = new Uint8Array(1 + out.length)
        framed[0] = FRAME.AUTH
        framed.set(out, 1)
        this._send(framed)
      } catch (error) { this._end(error.message) }
    } else if (bytes[0] === FRAME.NOTICE) {
      this._end(plain(decoder.decode(body)) || 'the store closed the connection')
    } else if (bytes[0] === STORE_FRAME) {
      const message = readStoreMessage(body)
      if (message) this._message(message)
    }
  }

  _message({ header, bytes }) {
    if (header.t === 'welcome' && header.id === 0) {
      this.welcome = { channels: channelsOf(header.channels), deposit: channelsOf(header.deposit), perFile: Number.isInteger(header.perFile) ? header.perFile : 0 }
      clearTimeout(this.timer)
      this._set('live')
      return
    }
    const request = this.requests.get(header.id)
    if (!request) return
    request.heard()
    if (header.t === 'refused') request.fail(new Error(plain(header.reason) || 'the store refused'))
    else request.take(header, bytes)
  }

  // One request and the answers to it. Silence from the store ends it, and so does the caller's signal.
  _request(signal, start) {
    if (this.state !== 'live') return Promise.reject(new Error(this.reason || 'not connected to the store'))
    const id = ++this.next
    return new Promise((resolve, reject) => {
      let timer = null
      let over = false
      const finish = (done, value) => {
        if (over) return
        over = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', stop)
        this.requests.delete(id)
        done(value)
      }
      const fail = (error) => finish(reject, error)
      const abort = (error) => { this._send(encodeStoreMessage({ t: 'abort', id })); fail(error) }
      const stop = () => abort(new Error('stopped'))
      const heard = () => { clearTimeout(timer); timer = setTimeout(() => abort(new Error('the store stopped answering')), this.silenceMs) }
      if (signal?.aborted) return fail(new Error('stopped'))
      signal?.addEventListener('abort', stop)
      const request = { heard, fail, done: (value) => finish(resolve, value), live: () => !over, take: () => {} }
      this.requests.set(id, request)
      heard()
      start(id, request)
    })
  }

  deposit({ channel, file, sha256, bytes, signal = null, onProgress = null }) {
    return this._request(signal, (id, request) => {
      let sending = false
      const stream = async () => {
        for (let at = 0; at < bytes.length && request.live(); at += CHUNK) {
          while (request.live() && (this.data?.peers.get(this.store)?.dc?.bufferedAmount || 0) > BACKLOG) await new Promise((r) => setTimeout(r, 20))
          if (!request.live()) return
          if (!this._send(encodeStoreMessage({ t: 'body', id }, bytes.subarray(at, at + CHUNK)))) return request.fail(new Error('the connection to the store closed'))
          request.heard()
          onProgress?.(Math.min(1, (at + CHUNK) / bytes.length))
        }
        if (request.live()) this._send(encodeStoreMessage({ t: 'end', id }))
      }
      request.take = (header) => {
        if (header.t === 'accept' && !sending) { sending = true; stream().catch((e) => request.fail(e)) }
        else if (header.t === 'done' && sending) request.done({ held: header.held === true })
      }
      if (!this._send(encodeStoreMessage({ t: 'deposit', id, channel, file, sha256, size: bytes.length }))) request.fail(new Error('the connection to the store closed'))
    })
  }

  // A store sends one file at a time to a person, so fetches wait their turn. Nothing is returned unless size and hash match the record.
  fetch(wanted) {
    const run = () => this._fetch(wanted)
    const next = this.fetching.then(run, run)
    this.fetching = next.catch(() => {})
    return next
  }

  async _fetch({ channel, sha256, size, signal = null, onProgress = null }) {
    const bytes = await this._request(signal, (id, request) => {
      let buffer = null
      let got = 0
      request.take = (header, chunk) => {
        if (header.t === 'file' && !buffer) {
          if (header.size !== size) return request.fail(new Error('the store holds a different file than the one listed'))
          buffer = new Uint8Array(size)
        } else if (header.t === 'body' && buffer) {
          if (got + chunk.length > size) return request.fail(new Error('the store sent more than the file holds'))
          buffer.set(chunk, got)
          got += chunk.length
          onProgress?.(size ? got / size : 1)
        } else if (header.t === 'end' && buffer) {
          if (got !== size) request.fail(new Error('the store sent less than the file holds'))
          else request.done(buffer)
        }
      }
      if (!this._send(encodeStoreMessage({ t: 'fetch', id, channel, sha256 }))) request.fail(new Error('the connection to the store closed'))
    })
    if (hex(await globalThis.crypto.subtle.digest('SHA-256', bytes)) !== sha256) {
      const error = new Error('The store returned different bytes than were shared, so nothing was opened')
      error.code = 'different'
      throw error
    }
    return bytes
  }

  _end(reason) {
    if (this.state === 'ended') return
    this.reason = reason
    clearTimeout(this.timer)
    for (const request of [...this.requests.values()]) request.fail(new Error(reason))
    const { data, pool } = this
    this.data = null
    this.pool = null
    this._set('ended')
    Promise.resolve(data?.disconnect()).catch((error) => this.dispatchEvent(new CustomEvent('fault', { detail: { message: error.message } }))).finally(() => pool?.disconnect())
  }

  _set(state) {
    if (this.state === state) return
    this.state = state
    this.dispatchEvent(new CustomEvent('state', { detail: { state, reason: this.reason } }))
  }
}

export const createStoreGuest = (options) => new StoreGuest(options)
