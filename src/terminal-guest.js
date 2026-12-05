import { NostrAuth } from './auth.js'
import { RelayPool } from './relay-pool.js'
import { createTerminalFilter } from './terminal-filter.js'
import { createDataSession } from './data.js'
import { presenceClaim } from './presence-claim.js'
import { sessionSeal } from './session-seal.js'
import { TERMINAL_FRAME as FRAME, challengeAnswerFor, guestPassFor, readWatchers, roomForHost } from './capabilities/guest.js'
import { contentOf } from './capabilities/records.js'
import { mayType } from './capabilities/pairing.js'

const NAMESPACE = 'sharesies'
const JOIN_MS = 30000
const MAX_INPUT = 8192
const MAX_CHALLENGES = 3
const SLICE_MS = 12
const OUTPUT_BACKLOG = 1024 * 1024
const STAGES = Object.freeze({ finding: 'looking for it on the relays', linking: 'opening a direct connection to it', admission: 'waiting to be let in' })
const encoder = new TextEncoder()
const decoder = new TextDecoder()
const plain = (bytes) => decoder.decode(bytes).replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, '').slice(0, 200)

const framed = (type, bytes) => {
  const out = new Uint8Array(1 + bytes.length)
  out[0] = type
  out.set(bytes, 1)
  return out
}

export class TerminalGuest extends EventTarget {
  constructor({ delegation, nostrTools, xstate, fsm, sign, now = () => Date.now(), createPeerConnection, joinMs = JOIN_MS }) {
    super()
    if (typeof sign !== 'function') throw new Error('TerminalGuest: a signer for the guest pass is required')
    Object.assign(this, { delegation, nostrTools, xstate, fsm, signIdentity: sign, filter: createTerminalFilter(), now, createPeerConnection, joinMs })
    this.state = 'idle'
    this.reason = ''
    this.view = null
    this.challenges = 0
    this.pool = null
    this.data = null
    this.queue = []
    this.queued = 0
    this.spent = 0
    this.slice = null
  }

  async join() {
    if (this.state !== 'idle') throw new Error('this share was already joined')
    this._set('signing')
    const { delegation, nostrTools } = this
    this.auth = new NostrAuth({ nostrTools })
    this.auth.generateKey()
    try {
      this.pass = await this.signIdentity(guestPassFor({ delegation, key: this.auth.pubkey, now: this.now() }))
      if (this.state !== 'signing') return
      this._set('connecting')
      this.pool = new RelayPool({ relays: delegation.relays, verifyEvent: nostrTools.verifyEvent, autoRotate: false, fallbackRelays: [] })
      this.pool.connect()
      this.data = createDataSession({ fsm: this.fsm, xstate: this.xstate, relayPool: this.pool, auth: this.auth, namespace: NAMESPACE, maxReassemblyBytes: 0, seal: sessionSeal({ nostrTools, secretKey: this.auth.privkey, admits: (peer) => peer === delegation.host }), presenceFrom: [delegation.host], claim: presenceClaim({ nostrTools, secretKey: this.auth.privkey, host: delegation.host, pass: this.pass }), ...(this.createPeerConnection ? { createPeerConnection: this.createPeerConnection } : {}) })
      const connect = this.data._maybeConnect.bind(this.data)
      this.data._maybeConnect = (peer) => { if (peer !== delegation.host || this.state === 'ended') return; if (this.stage === STAGES.finding) this.stage = STAGES.linking; connect(peer) }
      this.data.addEventListener('peer-open', (e) => { if (e.detail.peerPubkey === delegation.host) this.stage = STAGES.admission })
      this.data.addEventListener('data', (e) => this._frame(e.detail))
      this.data.addEventListener('peer-close', (e) => { if (e.detail.peerPubkey === delegation.host && !e.detail.unreliable) this._end('the connection to the host closed') })
      this.stage = STAGES.finding
      this.timer = setTimeout(() => this._end('the host did not answer: it may be offline (stopped while ' + this.stage + ')'), this.joinMs)
      await this.data.connect(await roomForHost(delegation.host), { displayName: 'guest' })
    } catch (error) {
      this._end(error?.message || 'could not join')
      throw error
    }
  }

  get canType() { return this.state === 'live' && this.view?.you.scope === 'input' && this.view.state === 'full' && mayType(this.view.sandbox) }

  input(text) {
    if (!this.canType) return false
    const bytes = encoder.encode(text)
    for (let at = 0; at < bytes.length; at += MAX_INPUT) this._send(FRAME.STDIN, bytes.subarray(at, at + MAX_INPUT))
    return true
  }

  resize(cols, rows) {
    if (!this.canType) return false
    const bytes = new Uint8Array(8)
    const view = new DataView(bytes.buffer)
    view.setUint32(0, Math.max(1, Math.floor(cols)))
    view.setUint32(4, Math.max(1, Math.floor(rows)))
    return this._send(FRAME.RESIZE, bytes)
  }

  leave() { this._end('you left') }
  // The host closes a removed viewer; a viewer that reads the removal on the relays itself does not wait for a slow host.
  drop(reason) { this._end(reason) }

  _send(type, bytes) { return !!this.data && this.data.send(this.delegation.host, framed(type, bytes)) }

  async _frame({ peerPubkey, data, unreliable }) {
    if (unreliable || peerPubkey !== this.delegation.host || this.state === 'ended') return
    if (!(data instanceof ArrayBuffer) && !ArrayBuffer.isView(data)) return
    const bytes = ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data)
    if (!bytes.length) return
    const type = bytes[0]
    const body = bytes.subarray(1)
    if (type === FRAME.CHALLENGE) {
      if (++this.challenges > MAX_CHALLENGES) return
      try {
        const answer = await this.auth.sign(challengeAnswerFor({ challenge: contentOf({ content: decoder.decode(body) }), delegation: this.delegation, peerKey: this.auth.pubkey, now: this.now() }))
        this._send(FRAME.AUTH, encoder.encode(JSON.stringify({ delegation: this.pass, answer })))
      } catch (error) { this._end(error.message) }
    } else if (type === FRAME.WATCHERS) {
      const view = readWatchers(decoder.decode(body), this.delegation.cap)
      if (!view) return
      this.view = view
      clearTimeout(this.timer)
      this._set('live')
      this._emit('view', view)
    } else if (type === FRAME.STDOUT || type === FRAME.STDERR) {
      this._output(body)
    } else if (type === FRAME.RESIZE && body.length === 8) {
      const size = new DataView(body.buffer, body.byteOffset, 8)
      this._emit('size', { cols: Math.min(500, size.getUint32(0) || 80), rows: Math.min(200, size.getUint32(4) || 24) })
    } else if (type === FRAME.NOTICE) {
      this._draw(true)
      this._end(plain(body) || 'the host closed the session')
    } else if (type === FRAME.EXIT) {
      this._draw(true)
      this._end('the program on the other machine exited')
    }
  }

  _output(body) {
    this.queue.push(body)
    this.queued += body.length
    if (this.queued > OUTPUT_BACKLOG) {
      this.queue = [body]
      this.queued = body.length
      this.filter = createTerminalFilter()
      this._emit('skipped', {})
    }
    this._draw()
  }

  // Filtering a flood in the message handlers alone freezes the page until the flood ends, so each turn gets a slice.
  _draw(all = false) {
    while (this.queue.length && (all || this.spent < SLICE_MS)) {
      const body = this.queue.shift()
      this.queued -= body.length
      const from = performance.now()
      this._emit('output', { bytes: this.filter(body) })
      this.spent += performance.now() - from
    }
    if (this.slice || (!this.spent && !this.queue.length)) return
    this.slice = setTimeout(() => {
      this.slice = null
      this.spent = 0
      this._draw()
    }, 0)
  }

  _end(reason) {
    if (this.state === 'ended') return
    this.reason = reason
    clearTimeout(this.timer)
    clearTimeout(this.slice)
    this.queue = []
    this._set('ended')
    const { data, pool } = this
    this.data = null
    this.pool = null
    Promise.resolve(data?.disconnect()).catch((error) => this._emit('fault', { message: error.message })).finally(() => pool?.disconnect())
  }

  _set(state) {
    if (this.state === state) return
    this.state = state
    this._emit('state', { state, reason: this.reason })
  }

  _emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })) }
}

export const createTerminalGuest = (options) => new TerminalGuest(options)
