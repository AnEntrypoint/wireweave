import { CAPS, HEX64, KIND, MAX_GRANT_S, contentOf, dTag } from './records.js'

export const MAX_GUEST_S = 12 * 3600
export const CHALLENGE_KIND = 22242
export const STORE_FRAME = 10
export const TERMINAL_FRAME = Object.freeze({ STDIN: 0, STDOUT: 1, STDERR: 2, EXIT: 3, RESIZE: 4, AUTH: 5, ROLE: 6, NOTICE: 7, WATCHERS: 8, CHALLENGE: 9 })
const MAX_WATCHERS = 200
const encoder = new TextEncoder()

const words = (value, length) => (typeof value === 'string' ? value : '').replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, '').slice(0, length)
const seconds = (now) => {
  if (!Number.isFinite(now)) throw new Error('capabilities: now required, in milliseconds')
  return Math.floor(now / 1000)
}
const event = (now, d, delegation, expiry, content, kind = KIND) => ({ kind, created_at: seconds(now), tags: [['d', d], ['r', delegation.session], ['s', delegation.server], ['expiration', String(expiry)]], content: JSON.stringify(content) })

export const granteeOf = (target) => {
  if (typeof target?.user === 'string' && HEX64.test(target.user)) return target.user
  if (typeof target?.role === 'string' && /^[a-z0-9-]{1,32}$/.test(target.role)) return 'role.' + target.role
  return target?.server === true ? 'server' : null
}

export function grantFor({ delegation, target, scope, now, nonce = Array.from(globalThis.crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, '0')).join(''), revoked = false }) {
  const grantee = granteeOf(target)
  if (!grantee) throw new Error('Choose who gets access')
  const cap = CAPS[delegation.cap]
  if (!revoked && !(cap.scopes.includes(scope) && delegation.scopes.includes(scope))) throw new Error('This share does not offer that access')
  if (!revoked && scope === cap.strong && !HEX64.test(grantee)) throw new Error('Typing can only be given to one named person')
  const exp = revoked ? delegation.exp : Math.min(delegation.exp, seconds(now) + MAX_GRANT_S)
  if (exp <= seconds(now)) throw new Error('This share has expired')
  const content = { v: 1, cap: delegation.cap, scope, target, host: delegation.host, session: delegation.session, exp, nonce, revoked, ...(delegation.port ? { port: delegation.port } : {}) }
  return event(now, dTag.grant(delegation.session, grantee), delegation, delegation.exp, content)
}

export function adminBlockFor({ delegation, grantee, action = 'kick', revoked = true, now }) {
  if (!(grantee === '*' || grantee === 'server' || HEX64.test(grantee) || /^role\.[a-z0-9-]{1,32}$/.test(grantee))) throw new Error('Choose who to remove')
  return event(now, dTag.revoke(delegation.session, grantee), delegation, delegation.exp, { kind: action, revoked })
}

export function guestPassFor({ delegation, key, now }) {
  if (!HEX64.test(key || '')) throw new Error('a guest pass names a session key')
  const exp = Math.min(delegation.exp, seconds(now) + MAX_GUEST_S)
  return event(now, dTag.guest(delegation.session, key), delegation, exp, { exp, revoked: false })
}

export function challengeAnswerFor({ challenge, delegation, peerKey, now }) {
  if (challenge?.session !== delegation.session || typeof challenge.nonce !== 'string' || !/^[0-9a-f]{16,128}$/.test(challenge.nonce)) throw new Error('the host asked about another session')
  return { kind: CHALLENGE_KIND, created_at: seconds(now), tags: [['challenge', challenge.nonce], ['p', delegation.host], ['r', delegation.session]], content: peerKey }
}

export async function roomForHost(host) {
  const bytes = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', encoder.encode('sharesies-room-v2:' + host)))
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('').slice(0, 32)
}

export function readWatchers(text, cap) {
  const view = contentOf({ content: text })
  const scopes = CAPS[cap]?.scopes || []
  if (!view || !Array.isArray(view.watchers) || !scopes.includes(view.you?.scope)) return null
  return {
    watchers: view.watchers.slice(0, MAX_WATCHERS).filter((w) => typeof w?.pubkey === 'string' && HEX64.test(w.pubkey) && scopes.includes(w.scope)).map((w) => ({ pubkey: w.pubkey, scope: w.scope })),
    you: { scope: view.you.scope, until: Number.isFinite(view.you.until) ? view.you.until : 0 },
    state: view.state === 'full' ? 'full' : 'reduced',
    reason: words(view.reason, 200),
    sandbox: view.sandbox && typeof view.sandbox === 'object' ? { active: view.sandbox.active === true, kind: typeof view.sandbox.kind === 'string' ? view.sandbox.kind.slice(0, 20) : null, witnessed: view.sandbox.witnessed === true, shell: view.sandbox.shell === true, dangerConfirmed: view.sandbox.dangerConfirmed === true } : null
  }
}
