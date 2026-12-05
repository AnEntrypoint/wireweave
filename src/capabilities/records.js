import { newer } from '../policy/resolve.js'

export const KIND = 30078
export const CAPS = Object.freeze({
  terminal: Object.freeze({ scopes: Object.freeze(['view', 'input']), strong: 'input', weak: 'view' }),
  forward: Object.freeze({ scopes: Object.freeze(['read', 'full']), strong: 'full', weak: 'read' })
})
export const MAX_DELEGATION_S = 24 * 3600
export const MAX_GRANT_S = 15 * 60
export const SKEW_S = 120
export const HEX64 = /^[0-9a-f]{64}$/

export const dTag = Object.freeze({
  pair: (pairId) => 'zellous-pair:' + pairId,
  pairOpens: (pairId) => 'zellous-pair-opens:' + pairId,
  delegation: (session) => 'zellous-delegation:' + session,
  grant: (session, grantee) => 'zellous-grant:' + session + ':' + grantee,
  revoke: (session, grantee) => 'zellous-revoke:' + session + ':' + grantee,
  guest: (session, key) => 'zellous-guest:' + session + ':' + key
})

export const tagOf = (event, name) => (event?.tags || []).find((t) => t[0] === name)?.[1]

export function contentOf(event) {
  try {
    const value = JSON.parse(event.content)
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null
  } catch {
    return null
  }
}

export function verified(event, verify) {
  if (!event || !HEX64.test(event.pubkey || '') || !Number.isFinite(event.created_at)) return false
  try {
    return verify(structuredClone(event))
  } catch {
    return false
  }
}

export function newestPer(events, key) {
  const out = new Map()
  for (const event of events) {
    const k = key(event)
    if (!out.has(k) || newer(event, out.get(k))) out.set(k, event)
  }
  return [...out.values()]
}

export function required({ now, verify }) {
  if (!Number.isFinite(now)) throw new Error('capabilities: now required, in milliseconds')
  if (typeof verify !== 'function') throw new Error('capabilities: verify required')
}
