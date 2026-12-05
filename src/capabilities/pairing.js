import { CAPS, HEX64, KIND, MAX_DELEGATION_S, contentOf, dTag, required, tagOf, verified } from './records.js'
import { MAX_RELAYS, MIN_RELAYS, allowedRelay } from './delegation.js'

export const PAIR_PREFIX = 'zpair'
export const PAIR_TTL_S = 5 * 60
export const PAIR_SETTLE_MS = 3000
const CODE_VERSION = 1
const NONCE_BYTES = 16
const CODE_RELAYS = 3
const WORDS = 6
const encoder = new TextEncoder()

const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
const fromHex = (text) => Uint8Array.from(text.match(/../g), (pair) => parseInt(pair, 16))
const digest = async (bytes) => new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes))

function codeBody({ nonce, user, expiry, relays }) {
  const parts = [[CODE_VERSION], nonce, fromHex(user), [expiry >>> 24, (expiry >>> 16) & 255, (expiry >>> 8) & 255, expiry & 255], [relays.length]]
  for (const url of relays) { const bytes = encoder.encode(url); parts.push([bytes.length], bytes) }
  return Uint8Array.from(parts.flatMap((part) => [...part]))
}

export async function createPairing({ user, relays, now, encodeBytes, nonce = globalThis.crypto.getRandomValues(new Uint8Array(NONCE_BYTES)) }) {
  if (!HEX64.test(user || '')) throw new Error('pairing needs your public key')
  if (!Number.isFinite(now)) throw new Error('capabilities: now required, in milliseconds')
  const usable = [...new Set(relays.filter((url) => allowedRelay(url) && encoder.encode(url).length < 256))].slice(0, CODE_RELAYS)
  if (!usable.length) throw new Error('pairing needs a relay the other machine can reach')
  const expiry = Math.floor(now / 1000) + PAIR_TTL_S
  return { nonce, user, expiry, relays: usable, id: hex(await digest(nonce)), code: encodeBytes(PAIR_PREFIX, codeBody({ nonce, user, expiry, relays: usable })) }
}

export const pairFilters = (pairing) => [{ kinds: [KIND], '#p': [pairing.user], '#d': [dTag.pair(pairing.id)], limit: 20 }]

// Published by the user under the pair id before the program answers: this page can open a sealed program name and
// sandbox report. A program cannot learn that from the code, which released programs refuse to read when changed.
export const pairOpensFor = ({ pairing, now }) => ({
  kind: KIND, created_at: Math.floor(now / 1000),
  tags: [['d', dTag.pairOpens(pairing.id)], ['expiration', String(pairing.expiry)]],
  content: JSON.stringify({ v: 1, opens: 'nip44' })
})

export const macInput = (offer, user, expiry) => JSON.stringify(['zellous-pair', 1, offer.host, offer.dht, offer.session, offer.cap, offer.label, offer.scopes, offer.port ?? null, user, expiry])

export async function fingerprint(offer, user, expiry, words) {
  const bytes = await digest(encoder.encode(macInput(offer, user, expiry)))
  const bits = BigInt('0x' + hex(bytes))
  return Array.from({ length: WORDS }, (_, i) => words[Number((bits >> BigInt(256 - 11 * (i + 1))) & 2047n)])
}

async function macHolds(nonce, offer, user, expiry, mac) {
  if (typeof mac !== 'string' || !HEX64.test(mac)) return false
  const key = await globalThis.crypto.subtle.importKey('raw', nonce, { name: 'HMAC', hash: 'SHA-256' }, false, ['verify'])
  return globalThis.crypto.subtle.verify('HMAC', key, fromHex(mac), encoder.encode(macInput(offer, user, expiry)))
}

export const SHELL_SANDBOXES = Object.freeze(['bwrap', 'docker'])
// A report carries no version. Only sharesies 2.0.13 and later call bwrap or docker witnessed, and only on Linux; everything
// else (firejail, which let a guest out up to 2.0.12, included) is not contained.
export const isContained = (sandbox) => !!sandbox && sandbox.active === true && sandbox.witnessed === true && SHELL_SANDBOXES.includes(sandbox.kind)

// A host says dangerConfirmed only when it runs no sandbox and its sharer accepted that at that computer; whoever types
// there acts as that sharer, and is told so.
export const isDangerConfirmed = (sandbox) => !!sandbox && sandbox.active === false && sandbox.dangerConfirmed === true
export const mayType = (sandbox) => isContained(sandbox) || isDangerConfirmed(sandbox)

const sandboxOf = (value) => (value && typeof value === 'object'
  ? { active: value.active === true, kind: typeof value.kind === 'string' ? value.kind.slice(0, 20) : null, witnessed: value.witnessed === true, shell: value.shell === true, dangerConfirmed: value.dangerConfirmed === true }
  : null)

export async function readPairAnswer(event, pairing, { now, verify, words, open = null }) {
  required({ now, verify })
  const refuse = (reason) => ({ answer: null, reason })
  if (event?.kind !== KIND || !verified(event, verify)) return refuse('not a signed answer')
  if (Math.floor(now / 1000) >= pairing.expiry) return refuse('the code has expired')
  if (tagOf(event, 'd') !== dTag.pair(pairing.id) || tagOf(event, 'p') !== pairing.user) return refuse('answers another pairing')
  let c = contentOf(event)
  if (!c || c.v !== 1) return refuse('unreadable')
  // A sealed answer carries the program name and sandbox report boxed from the answering key to the user.
  if (c.sealed !== undefined) {
    if (typeof c.sealed !== 'string' || typeof open !== 'function') return refuse('is sealed and cannot be opened here')
    let inner
    try { inner = JSON.parse(await open(event.pubkey, c.sealed)) } catch { return refuse('is sealed and does not open') }
    c = { ...c, label: inner?.label, sandbox: inner?.sandbox }
  }
  if (c.host !== event.pubkey || typeof c.session !== 'string' || !HEX64.test(c.session) || tagOf(event, 'r') !== c.session) return refuse('names no session of its own key')
  const cap = typeof c.cap === 'string' && Object.hasOwn(CAPS, c.cap) ? CAPS[c.cap] : null
  if (!cap || (c.cap === 'forward' ? !(Number.isInteger(c.port) && c.port > 0 && c.port < 65536) : c.port !== undefined)) return refuse('names no known capability')
  if (!Array.isArray(c.scopes) || !c.scopes.length || !c.scopes.every((s) => cap.scopes.includes(s))) return refuse('names no usable scope')
  if (typeof c.label !== 'string' || c.label.length > 200 || typeof c.dht !== 'string' || c.dht.length > 200) return refuse('unreadable')
  const offer = { host: c.host, dht: c.dht, session: c.session, cap: c.cap, label: c.label, scopes: c.scopes, ...(c.port ? { port: c.port } : {}) }
  if (!(await macHolds(pairing.nonce, offer, pairing.user, pairing.expiry, c.mac))) return refuse('does not come from a program that read your code')
  return { reason: 'ok', answer: { offer, sandbox: sandboxOf(c.sandbox), fingerprint: await fingerprint(offer, pairing.user, pairing.expiry, words) } }
}

export function delegationFor({ answer, pairing, server, channel, scopes, admins, relays, exp, now }) {
  const { offer } = answer
  const seconds = Math.floor(now / 1000)
  const reach = [...new Set(relays.filter(allowedRelay))].slice(0, MAX_RELAYS)
  if (reach.length < MIN_RELAYS) throw new Error('A share needs at least ' + MIN_RELAYS + ' relays; add relays in your account settings')
  if (!scopes.length || !scopes.every((s) => offer.scopes.includes(s))) throw new Error('That access was not offered')
  if (!(exp > seconds) || exp > seconds + MAX_DELEGATION_S) throw new Error('A share lasts at most 24 hours')
  const content = { v: 1, host: offer.host, dht: offer.dht, session: offer.session, cap: offer.cap, ...(offer.port ? { port: offer.port } : {}), server, channel, scopes, admins: admins.filter((a) => HEX64.test(a)).slice(0, 32), relays: reach, label: offer.label, pair: pairing.id, exp, revoked: false }
  return { kind: KIND, created_at: seconds, tags: [['d', dTag.delegation(offer.session)], ['r', offer.session], ['s', server], ['expiration', String(exp)]], content: JSON.stringify(content) }
}
