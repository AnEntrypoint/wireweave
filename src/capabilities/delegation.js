import { resolve, bitsOf } from '../policy/resolve.js'
import { decide as permit, filters as policyFilters } from '../policy/decide.js'
import { EVERYONE } from '../policy/bits.js'
import { endedByAdmin } from './decide.js'
import { CAPS, HEX64, KIND, MAX_DELEGATION_S, SKEW_S, contentOf, dTag, newestPer, required, tagOf, verified } from './records.js'

export const MIN_RELAYS = 3
export const MAX_RELAYS = 8
const MAX_ADMINS = 32
const HEAD = dTag.delegation('')
const HOST_BITS = Object.keys(CAPS).map((cap) => 'cap-host:' + cap)

export function allowedRelay(url) {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'wss:' || (parsed.protocol === 'ws:' && ['127.0.0.1', '[::1]'].includes(parsed.hostname))
  } catch {
    return false
  }
}

const words = (value) => (typeof value === 'string' ? value : '').replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, '').trim().slice(0, 80)
const portFits = (cap, port) => (cap === 'forward' ? Number.isInteger(port) && port > 0 && port < 65536 : port === undefined || port === null)

export function readDelegation(event, { now, verify }) {
  required({ now, verify })
  const refuse = (reason) => ({ delegation: null, reason })
  const seconds = Math.floor(now / 1000)
  if (event?.kind !== KIND || !verified(event, verify)) return refuse('not a signed delegation')
  if (event.created_at > seconds + SKEW_S) return refuse('dated in the future')
  const d = tagOf(event, 'd') || ''
  const session = d.startsWith(HEAD) ? d.slice(HEAD.length) : ''
  if (!HEX64.test(session) || tagOf(event, 'r') !== session) return refuse('not a delegation for a session')
  const c = contentOf(event)
  if (!c || c.v !== 1) return refuse('unreadable')
  if (c.revoked) return refuse('ended by its owner')
  if (c.session !== session || typeof c.host !== 'string' || !HEX64.test(c.host)) return refuse('names no host for this session')
  const cap = typeof c.cap === 'string' && Object.hasOwn(CAPS, c.cap) ? CAPS[c.cap] : null
  if (!cap || !portFits(c.cap, c.port)) return refuse('names no known capability')
  if (!Array.isArray(c.scopes) || !c.scopes.length || !c.scopes.every((s) => cap.scopes.includes(s))) return refuse('names no usable scope')
  if (!Number.isInteger(c.exp) || c.exp <= seconds) return refuse('expired')
  if (c.exp > event.created_at + MAX_DELEGATION_S + 60) return refuse('lasts more than 24 hours')
  const server = typeof c.server === 'string' ? c.server : ''
  if (!HEX64.test(server.split(':')[0]) || tagOf(event, 's') !== server || typeof c.channel !== 'string' || !c.channel) return refuse('names no server and channel')
  const relays = Array.isArray(c.relays) ? [...new Set(c.relays.filter(allowedRelay))] : []
  if (relays.length < MIN_RELAYS || relays.length > MAX_RELAYS) return refuse('needs 3 to 8 relays')
  const admins = Array.isArray(c.admins) ? c.admins.filter((a) => typeof a === 'string' && HEX64.test(a)).slice(0, MAX_ADMINS) : []
  return {
    reason: 'ok',
    delegation: {
      owner: event.pubkey, host: c.host, dht: typeof c.dht === 'string' ? c.dht : '', session, cap: c.cap, port: c.port ?? undefined,
      server, channel: c.channel, scopes: [...new Set(c.scopes)], admins, relays, label: words(c.label), exp: c.exp, createdAt: event.created_at
    }
  }
}

export function shares({ events, server, channel = null, parents = null, now, verify }) {
  required({ now, verify })
  const check = (event) => verified(event, verify)
  const mine = events.filter((e) => e.kind === KIND && tagOf(e, 's') === server && (tagOf(e, 'd') || '').startsWith(HEAD) && e.created_at <= Math.floor(now / 1000) + SKEW_S && check(e))
  const state = resolve({ events, server, now, verify: check })
  const mayHost = (delegation) => permit({ state, parents, server, channel: delegation.channel, now, subject: delegation.owner, permission: 'cap-host:' + delegation.cap }).allow
  return newestPer(mine, (e) => e.pubkey + ' ' + tagOf(e, 'd'))
    .map((event) => ({ event, delegation: readDelegation(event, { now, verify }).delegation }))
    .filter(({ delegation }) => delegation && (channel === null || delegation.channel === channel) && mayHost(delegation) && !endedByAdmin({ events, delegation, state, now, verify }))
    .sort((a, b) => b.delegation.createdAt - a.delegation.createdAt || (a.delegation.session < b.delegation.session ? -1 : 1))
}

export function shareFilters({ server, state }) {
  const granting = [...state.overrides.values()].filter((o) => o.allow.some((bit) => HOST_BITS.includes(bit))).map((o) => o.who)
  const holds = (pubkey) => HOST_BITS.some((bit) => bitsOf(state, pubkey).has(bit)) || granting.includes(pubkey) || (state.members.get(pubkey) || []).some((role) => granting.includes(role))
  const anyone = granting.includes(EVERYONE) || HOST_BITS.some((bit) => state.roles.get(EVERYONE).allow.includes(bit))
  const authors = [...new Set([state.owner, ...[...state.members.keys(), ...granting.filter((who) => HEX64.test(who))].filter(holds)])].sort()
  return [
    ...policyFilters({ server, state }),
    { kinds: [KIND], ...(anyone ? {} : { authors }), '#s': [server], limit: 500 }
  ]
}
