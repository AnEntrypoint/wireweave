import { HEX64, KIND, SKEW_S, contentOf, newestPer, required, tagOf, verified } from './records.js'

export const ASK_TTL_S = 5 * 60
export const ASKS_PER_WINDOW = 3
export const ASK_WINDOW_MS = 60 * 60 * 1000
const ASK_TAG = 'zellous-ask'
const askD = (session) => ASK_TAG + ':' + session

export function askFor({ delegation, now }) {
  if (!Number.isFinite(now)) throw new Error('capabilities: now required, in milliseconds')
  const at = Math.floor(now / 1000)
  const exp = Math.min(delegation.exp, at + ASK_TTL_S)
  if (exp <= at) throw new Error('This share has expired')
  return { kind: KIND, created_at: at, tags: [['d', askD(delegation.session)], ['t', ASK_TAG], ['r', delegation.session], ['p', delegation.owner], ['expiration', String(exp)]], content: JSON.stringify({ exp }) }
}

export const askFilters = ({ delegation }) => [{ kinds: [KIND], '#r': [delegation.session], '#t': [ASK_TAG], limit: 100 }]

export function readAsks({ events, delegation, now, verify }) {
  required({ now, verify })
  const at = Math.floor(now / 1000)
  const mine = events.filter((e) => e.kind === KIND && tagOf(e, 'd') === askD(delegation.session) && tagOf(e, 'r') === delegation.session && tagOf(e, 'p') === delegation.owner && e.pubkey !== delegation.owner && verified(e, verify))
  return newestPer(mine, (e) => e.pubkey).flatMap((e) => {
    const exp = contentOf(e)?.exp
    const live = Number.isFinite(exp) && exp > at && exp <= e.created_at + ASK_TTL_S && e.created_at <= at + SKEW_S
    return live && HEX64.test(e.pubkey) ? [{ subject: e.pubkey, id: e.id, at: e.created_at, exp }] : []
  })
}

export function createAskBook({ limit = ASKS_PER_WINDOW, windowMs = ASK_WINDOW_MS } = {}) {
  const people = new Map()
  const of = (key) => people.get(key) || people.set(key, { shown: new Map(), refused: new Set(), done: new Set(), muted: false }).get(key)
  return {
    pending(session, asks, now) {
      return asks.filter((ask) => {
        const held = of(session + ' ' + ask.subject)
        if (held.muted || held.done.has(ask.id) || held.refused.has(ask.id)) return false
        if (held.shown.has(ask.id)) return true
        for (const [id, since] of held.shown) if (now - since >= windowMs) held.shown.delete(id)
        if (held.shown.size >= limit) { held.refused.add(ask.id); return false }
        held.shown.set(ask.id, now)
        return true
      })
    },
    answer(session, subject, id) { of(session + ' ' + subject).done.add(id) },
    mute(session, subject) { of(session + ' ' + subject).muted = true }
  }
}
