import { resolve, newer, positionOf, bitsOf, rolesOf } from '../policy/resolve.js'
import { decide as permit, filters as policyFilters, lineOf } from '../policy/decide.js'
import { lineageFilters, parentOf } from './lineage.js'
import { CAPS, HEX64, KIND, MAX_GRANT_S, SKEW_S, contentOf, dTag, newestPer, required, tagOf, verified } from './records.js'

const GRANTEE = /^([0-9a-f]{64}|role\.[a-z0-9-]{1,32}|server|\*)$/
const MAX_AUDIT_READERS = 32

export const needsPrompt = (cap, scope) => !!scope && CAPS[cap]?.strong === scope

export function delegationState({ events, delegation, now, verify }) {
  required({ now, verify })
  const d = dTag.delegation(delegation.session)
  const mine = events.filter((e) => e.kind === KIND && e.pubkey === delegation.owner && tagOf(e, 'd') === d && verified(e, verify))
  const latest = newestPer(mine, () => d)[0]
  const c = latest && contentOf(latest)
  if (latest && (!c || c.revoked || c.host !== delegation.host)) return { live: false, reason: 'the share was ended by its owner' }
  if (delegation.exp <= Math.floor(now / 1000)) return { live: false, reason: 'the share expired' }
  if (endedByAdmin({ events, delegation, state: policyState({ events, delegation, now, verify }), now, verify })) return { live: false, reason: 'an admin ended the share' }
  return { live: true, reason: 'ok' }
}

// "End share" by an admin who is not the sharer is a block on everyone: until it is lifted there is no share,
// not merely a share nobody may watch.
export function endedByAdmin({ events, delegation, state, now, verify }) {
  return collect({ events, delegation, state, now, verify }).blocks.some((b) => b.admin && b.grantee === '*' && b.author !== delegation.owner)
}

export function policyState({ events, delegation, now, verify }) {
  required({ now, verify })
  return resolve({ events, server: delegation.server, now, verify: (e) => verified(e, verify) })
}

const isAdmin = (state, pubkey) => pubkey === state.owner || (!state.banned.has(pubkey) && rolesOf(state, pubkey).some((r) => r.id === 'admin'))

const granteeOf = (target) => {
  if (!target || typeof target !== 'object' || Object.keys(target).length !== 1) return null
  if (typeof target.user === 'string' && HEX64.test(target.user)) return target.user
  if (typeof target.role === 'string') return 'role.' + target.role
  return target.server === true ? 'server' : null
}

function readGrant(event, delegation, seconds) {
  const c = contentOf(event)
  if (!c || c.v !== 1) return null
  const grantee = granteeOf(c.target)
  if (!grantee || tagOf(event, 'd') !== dTag.grant(delegation.session, grantee)) return null
  if (c.session !== delegation.session || c.host !== delegation.host || c.cap !== delegation.cap || c.port !== delegation.port) return null
  if (c.revoked !== true) {
    if (!CAPS[delegation.cap].scopes.includes(c.scope) || !delegation.scopes.includes(c.scope)) return null
    if (!Number.isInteger(c.exp) || c.exp <= seconds) return null
    if (c.exp > event.created_at + MAX_GRANT_S + 60 || c.exp > seconds + MAX_GRANT_S + SKEW_S) return null
  }
  return { author: event.pubkey, grantee, scope: c.scope, exp: c.exp, revoked: c.revoked === true, event }
}

function readRevoke(event, delegation) {
  const c = contentOf(event)
  const d = tagOf(event, 'd') || ''
  const head = dTag.revoke(delegation.session, '')
  if (!c || !d.startsWith(head)) return null
  const grantee = d.slice(head.length)
  return GRANTEE.test(grantee) ? { admin: true, author: event.pubkey, grantee, revoked: c.revoked !== false, event } : null
}

function collect({ events, delegation, state, now, verify }) {
  const seconds = Math.floor(now / 1000)
  const mine = events.filter((e) => e.kind === KIND && tagOf(e, 'r') === delegation.session && tagOf(e, 's') === delegation.server && e.created_at <= seconds + SKEW_S && verified(e, verify))
  const latest = newestPer(mine, (e) => e.pubkey + ' ' + tagOf(e, 'd'))
  const grants = latest.map((e) => readGrant(e, delegation, seconds)).filter(Boolean)
  const revokes = latest.map((e) => readRevoke(e, delegation)).filter(Boolean)
  const staff = (pubkey) => isAdmin(state, pubkey)
  const lifted = (block) => revokes.some((r) => !r.revoked && r.grantee === block.grantee && staff(r.author) && positionOf(state, r.author) >= positionOf(state, block.author) && newer(r.event, block.event))
  const blocks = [
    ...revokes.filter((r) => r.revoked && (staff(r.author) || r.author === delegation.owner)),
    ...grants.filter((g) => g.revoked && (g.author === delegation.owner || (delegation.admins.includes(g.author) && staff(g.author))))
  ].filter((b) => !lifted(b))
  return { grants: grants.filter((g) => !g.revoked), blocks }
}

function mayGrant(grant, delegation, state) {
  if (grant.scope === CAPS[delegation.cap].strong) return grant.author === delegation.owner && HEX64.test(grant.grantee)
  if (grant.author === delegation.owner) return true
  return delegation.admins.includes(grant.author) && isAdmin(state, grant.author)
}

const covers = (grantee, subject, state) =>
  grantee === subject || grantee === 'server' || (grantee.startsWith('role.') && (state.members.get(subject) || []).includes(grantee.slice(5)))

function defeats(block, grant, subject, state, delegation) {
  if (block.grantee !== subject && block.grantee !== '*' && block.grantee !== grant.grantee) return false
  if (block.admin || block.author === delegation.owner) return true
  return positionOf(state, grant.author) <= positionOf(state, block.author)
}

export function decide({ events, delegation, subject, scope = null, guest = null, parents = null, now, verify }) {
  const refuse = (reason) => ({ allow: false, scope: null, reason, until: null, grant: null, needsPrompt: false })
  const cap = CAPS[delegation?.cap]
  if (!cap) return refuse('unknown capability')
  if (scope !== null && !cap.scopes.includes(scope)) return refuse('unknown scope')
  const alive = delegationState({ events, delegation, now, verify })
  if (!alive.live) return refuse(alive.reason)
  const line = parentOf({ events, server: delegation.server, channel: delegation.channel, parents, verify })
  if (!line.known) return refuse('the parent of this thread is not known yet')
  const resolved = policyState({ events, delegation, now, verify })
  const state = line.parent ? { ...resolved, parents: new Map([[delegation.channel, line.parent]]) } : resolved
  const ask = (who, permission) => permit({ state, server: delegation.server, channel: delegation.channel, now, subject: who, permission })
  if (!ask(delegation.owner, 'cap-host:' + delegation.cap).allow) return refuse('the sharer may no longer share here')
  const member = ask(subject, 'cap-view:' + delegation.cap)
  if (!member.allow) return refuse(member.reason)
  if (guest && state.serverKickedAt.get(subject) >= guest.createdAt) return refuse('kicked from the server')
  const { grants, blocks } = collect({ events, delegation, state, now, verify })
  const mine = grants.filter((g) => covers(g.grantee, subject, state) && mayGrant(g, delegation, state))
  const open = mine.filter((g) => !blocks.some((b) => defeats(b, g, subject, state, delegation)))
  if (!open.length) return refuse(mine.length ? 'access was revoked' : 'no grant')
  const muted = lineOf(state, delegation.channel).some((id) => state.muted.get(id)?.has(subject))
  const usable = open.filter((g) => !(muted && g.scope === cap.strong))
  const enough = usable.filter((g) => scope !== cap.strong || g.scope === cap.strong)
  if (!enough.length) return refuse(muted && open.some((g) => g.scope === cap.strong) ? 'muted' : 'no grant')
  const strongFirst = (g) => (scope === cap.weak ? 0 : Number(g.scope === cap.strong))
  const best = enough.sort((a, b) => strongFirst(b) - strongFirst(a) || b.exp - a.exp)[0]
  const given = scope ?? best.scope
  const until = Math.min(best.exp, delegation.exp, guest?.exp ?? delegation.exp)
  return { allow: true, scope: given, reason: 'ok', until, grant: best, needsPrompt: needsPrompt(delegation.cap, given) }
}

export function auditReaders({ events, delegation, now, verify }) {
  const state = policyState({ events, delegation, now, verify })
  const readers = new Set([state.owner, delegation.owner])
  for (const pubkey of state.members.keys()) if (bitsOf(state, pubkey).has('view-audit') && !state.banned.has(pubkey)) readers.add(pubkey)
  return [...readers].slice(0, MAX_AUDIT_READERS)
}

export function filters({ events, delegation, guests = [], now, verify }) {
  const state = policyState({ events, delegation, now, verify })
  const admins = [...state.members.keys()].filter((p) => isAdmin(state, p))
  const granters = [...new Set([delegation.owner, state.owner, ...delegation.admins, ...admins])].sort()
  return [
    ...policyFilters({ server: delegation.server, state }),
    ...lineageFilters({ events, server: delegation.server, channel: delegation.channel, verify }),
    { kinds: [KIND], authors: granters, '#r': [delegation.session], limit: 500 },
    ...(guests.length ? [{ kinds: [KIND], authors: [...new Set(guests.map((g) => g.subject))].sort(), '#d': guests.map((g) => dTag.guest(delegation.session, g.key)).sort(), limit: 100 }] : [])
  ]
}
