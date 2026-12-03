import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent } from 'nostr-tools'
import { EVERYONE } from '../policy/bits.js'
import { CLOSED_AFTER_MS, REDUCED_AFTER_MS, auditReaders, decide, delegationState, dTag, filters, health, needsPrompt, quorum } from './index.js'

const NOW = 1800000000000
const SECONDS = NOW / 1000

const person = () => {
  const secret = generateSecretKey()
  return { secret, pubkey: getPublicKey(secret) }
}

function world({ cap = 'terminal', port, scopes = cap === 'terminal' ? ['view', 'input'] : ['read', 'full'] } = {}) {
  const [owner, admin, guest, other, host] = Array.from({ length: 5 }, person)
  const server = owner.pubkey + ':srv'
  const session = 'a'.repeat(64)
  const event = (who, d, content, { at = 0 } = {}) =>
    finalizeEvent({ kind: 30078, created_at: SECONDS + at, tags: [['d', d], ['s', server], ['r', session]], content: JSON.stringify(content) }, who.secret)
  const delegation = { owner: owner.pubkey, host: host.pubkey, session, cap, port, server, channel: 'general', scopes, admins: [admin.pubkey], exp: SECONDS + 3600 }
  const w = {
    owner, admin, guest, other, host, server, session, delegation, event,
    roles: (admins = [admin.pubkey], at = -100) => event(owner, 'zellous-roles:' + server, { admins, mods: [] }, { at }),
    grant(author, target, scope, { at = 0, exp = SECONDS + 600, revoked = false, ...extra } = {}) {
      const grantee = target.user ?? (target.role ? 'role.' + target.role : 'server')
      return event(author, dTag.grant(session, grantee), { v: 1, cap, scope, target, host: host.pubkey, session, exp, nonce: grantee + at, revoked, ...(port ? { port } : {}), ...extra }, { at })
    },
    revoke: (author, grantee, { at = 0, revoked = true } = {}) => event(author, dTag.revoke(session, grantee), { kind: 'kick', revoked }, { at }),
    ban: (author, subject) => event(author, 'zellous-ban:' + server + ':' + subject, { banned: true }),
    mute: (author, subject) => event(author, 'zellous-mute:' + server + ':general:' + subject, { action: 'mute', channelId: 'general' }),
    serverKick: (author, subject, at) => event(author, 'zellous-srvkick:' + server + ':' + subject, {}, { at }),
    ask: (events, subject = guest.pubkey, more = {}) => decide({ events, delegation, subject, now: NOW, verify: verifyEvent, ...more })
  }
  return w
}

test('cap-view: the sharer or a named admin may grant view to a person, a role or the server', () => {
  const w = world()
  const base = [w.roles()]
  assert.equal(w.ask(base).scope, null)
  assert.equal(w.ask([...base, w.grant(w.owner, { user: w.guest.pubkey }, 'view')]).scope, 'view')
  assert.equal(w.ask([...base, w.grant(w.admin, { server: true }, 'view')]).scope, 'view')
  assert.equal(w.ask([...base, w.grant(w.owner, { role: 'admin' }, 'view')], w.admin.pubkey).scope, 'view')
  assert.equal(w.ask([...base, w.grant(w.owner, { role: 'admin' }, 'view')]).scope, null)
})

test('cap-chain: a grant signed by someone without the right gives nothing', () => {
  const w = world()
  const forged = w.grant(w.other, { user: w.guest.pubkey }, 'view')
  const tampered = { ...w.grant(w.owner, { user: w.other.pubkey }, 'view'), sig: '0'.repeat(128) }
  assert.equal(w.ask([w.roles(), forged]).scope, null)
  assert.equal(w.ask([w.roles(), tampered], w.other.pubkey).scope, null)
})

test('cap-replay: a grant for another session, host, capability or port gives nothing', () => {
  const w = world()
  for (const wrong of [{ session: 'c'.repeat(64) }, { host: w.other.pubkey }, { cap: 'forward' }, { port: 22 }]) {
    assert.equal(w.ask([w.roles(), w.grant(w.owner, { user: w.guest.pubkey }, 'view', wrong)]).scope, null, JSON.stringify(wrong))
  }
  const f = world({ cap: 'forward', port: 3000 })
  assert.equal(f.ask([f.roles(), f.grant(f.owner, { user: f.guest.pubkey }, 'read')]).scope, 'read')
  assert.equal(f.ask([f.roles(), f.grant(f.owner, { user: f.guest.pubkey }, 'read', { port: 3001 })]).scope, null)
})

test('cap-expiry: a grant longer than 15 minutes or past its end gives nothing', () => {
  const w = world()
  assert.equal(w.ask([w.roles(), w.grant(w.owner, { user: w.guest.pubkey }, 'view', { exp: SECONDS + 3600 })]).scope, null)
  assert.equal(w.ask([w.roles(), w.grant(w.owner, { user: w.guest.pubkey }, 'view', { exp: SECONDS - 1 })]).scope, null)
})

test('cap-shape: a malformed grant target gives nothing and does not throw', () => {
  const w = world()
  for (const [target, grantee] of [[{ user: [w.guest.pubkey] }, w.guest.pubkey], [{ role: ['admin'] }, 'role.admin'], [{ role: {} }, 'role.[object Object]'], [{ user: { toString: 'x' } }, 'x'], [{ server: 'yes' }, 'server'], ['server', 'server'], [5, 'server']]) {
    const event = w.event(w.admin, dTag.grant(w.session, grantee), { v: 1, cap: 'terminal', scope: 'view', target, host: w.host.pubkey, session: w.session, exp: SECONDS + 600, revoked: false })
    assert.equal(w.ask([w.roles(), event]).scope, null, JSON.stringify(target))
  }
})

test('cap-input-target: input comes only from the sharer, to a named person', () => {
  const w = world()
  const roles = w.roles()
  assert.equal(w.ask([roles, w.grant(w.admin, { user: w.guest.pubkey }, 'input')]).scope, null)
  assert.equal(w.ask([roles, w.grant(w.owner, { server: true }, 'input')]).scope, null)
  assert.equal(w.ask([roles, w.grant(w.owner, { user: w.guest.pubkey }, 'input')]).scope, 'input')
})

test('cap-demoted: an admin named in the delegation loses the right when demoted', () => {
  const w = world()
  const g = w.grant(w.admin, { user: w.guest.pubkey }, 'view')
  assert.equal(w.ask([w.roles(), g]).scope, 'view')
  assert.equal(w.ask([w.roles([], -50), g]).scope, null)
})

test('cap-block: a kicked guest is not let back by a newer grant from a lower rank', () => {
  const w = world()
  const kick = w.revoke(w.owner, w.guest.pubkey, { at: -20 })
  const again = w.grant(w.admin, { user: w.guest.pubkey }, 'view')
  assert.equal(w.ask([w.roles(), kick, again]).reason, 'access was revoked')
  assert.equal(w.ask([w.roles(), kick, w.revoke(w.owner, w.guest.pubkey, { revoked: false, at: -5 }), again]).scope, 'view')
})

test('cap-admin-kick: any admin can end access the server owner granted, and the owner can lift it', () => {
  const w = world()
  const events = [w.roles(), w.grant(w.owner, { user: w.guest.pubkey }, 'view'), w.revoke(w.admin, w.guest.pubkey, { at: -20 })]
  assert.equal(w.ask(events).scope, null)
  assert.equal(w.ask([...events, w.revoke(w.other, w.guest.pubkey, { revoked: false })]).scope, null)
  assert.equal(w.ask([...events, w.revoke(w.owner, w.guest.pubkey, { revoked: false })]).scope, 'view')
})

test('cap-block-sharer: no grant from anyone else overrides the sharer revoking', () => {
  const w = world()
  const sharer = person()
  w.delegation.owner = sharer.pubkey
  w.delegation.admins = [w.owner.pubkey]
  const roles = w.roles([sharer.pubkey, w.admin.pubkey])
  assert.equal(w.ask([roles, w.grant(w.owner, { server: true }, 'view')]).scope, 'view')
  const stop = w.grant(sharer, { user: w.guest.pubkey }, 'view', { revoked: true, at: -20 })
  assert.equal(w.ask([roles, stop, w.grant(w.owner, { server: true }, 'view')]).scope, null)
})

test('cap-banned: a banned member gets nothing even with a live grant', () => {
  const w = world()
  assert.equal(w.ask([w.roles(), w.grant(w.owner, { user: w.guest.pubkey }, 'view'), w.ban(w.admin, w.guest.pubkey)]).reason, 'banned')
})

test('cap-muted: a muted member loses input and keeps a separate view grant', () => {
  const w = world()
  const input = w.grant(w.owner, { user: w.guest.pubkey }, 'input')
  const muted = [w.roles(), input, w.mute(w.admin, w.guest.pubkey)]
  assert.equal(w.ask(muted).reason, 'muted')
  const both = [...muted, w.grant(w.owner, { server: true }, 'view')]
  assert.equal(w.ask(both).scope, 'view')
  assert.equal(w.ask(both, w.guest.pubkey, { scope: 'input' }).reason, 'muted')
})

test('cap-server-kick: a guest session older than a server kick gets nothing', () => {
  const w = world()
  const events = [w.roles(), w.grant(w.owner, { user: w.guest.pubkey }, 'view'), w.serverKick(w.admin, w.guest.pubkey, -30)]
  const guest = (createdAt) => ({ guest: { createdAt, exp: SECONDS + 60 } })
  assert.equal(w.ask(events, w.guest.pubkey, guest(SECONDS - 60)).reason, 'kicked from the server')
  assert.equal(w.ask(events, w.guest.pubkey, guest(SECONDS - 10)).scope, 'view')
})

test('cap-scope: a requested scope is given only when a grant covers it', () => {
  const w = world()
  const view = [w.roles(), w.grant(w.owner, { user: w.guest.pubkey }, 'view')]
  assert.equal(w.ask(view, w.guest.pubkey, { scope: 'view' }).allow, true)
  assert.equal(w.ask(view, w.guest.pubkey, { scope: 'input' }).allow, false)
  assert.equal(w.ask(view, w.guest.pubkey, { scope: 'full' }).reason, 'unknown scope')
  const input = [w.roles(), w.grant(w.owner, { user: w.guest.pubkey }, 'input', { exp: SECONDS + 100 })]
  const weak = w.ask(input, w.guest.pubkey, { scope: 'view' })
  assert.deepEqual([weak.allow, weak.scope, weak.needsPrompt], [true, 'view', false])
  const longer = w.ask([...input, w.grant(w.owner, { server: true }, 'view', { exp: SECONDS + 500 })], w.guest.pubkey, { scope: 'view' })
  assert.equal(longer.until, SECONDS + 500)
})

test('cap-prompt: only the strong scope needs a prompt at the host', () => {
  const w = world()
  assert.equal(w.ask([w.roles(), w.grant(w.owner, { user: w.guest.pubkey }, 'input')]).needsPrompt, true)
  assert.equal(w.ask([w.roles(), w.grant(w.owner, { user: w.guest.pubkey }, 'view')]).needsPrompt, false)
  assert.deepEqual([needsPrompt('forward', 'full'), needsPrompt('forward', 'read'), needsPrompt('terminal', null)], [true, false, false])
})

test('cap-until: access ends with whichever of grant, delegation and guest session ends first', () => {
  const w = world()
  const events = [w.roles(), w.grant(w.owner, { user: w.guest.pubkey }, 'view', { exp: SECONDS + 600 })]
  assert.equal(w.ask(events).until, SECONDS + 600)
  assert.equal(w.ask(events, w.guest.pubkey, { guest: { createdAt: SECONDS, exp: SECONDS + 30 } }).until, SECONDS + 30)
  w.delegation.exp = SECONDS + 20
  assert.equal(w.ask(events).until, SECONDS + 20)
})

test('cap-delegation: a revoked, replaced or expired delegation ends everything', () => {
  const w = world()
  const events = [w.roles(), w.grant(w.owner, { user: w.guest.pubkey }, 'view')]
  const d = dTag.delegation(w.session)
  assert.equal(w.ask([...events, w.event(w.owner, d, { host: w.host.pubkey, revoked: true })]).reason, 'the share was ended by its owner')
  assert.equal(w.ask([...events, w.event(w.owner, d, { host: w.other.pubkey })]).reason, 'the share was ended by its owner')
  assert.equal(w.ask([...events, w.event(w.other, d, { host: w.host.pubkey, revoked: true })]).scope, 'view')
  assert.equal(delegationState({ events, delegation: { ...w.delegation, exp: SECONDS }, now: NOW, verify: verifyEvent }).reason, 'the share expired')
})

test('cap-host: a sharer who may no longer share here gives nothing', () => {
  const w = world()
  w.delegation.owner = w.admin.pubkey
  const grant = w.grant(w.admin, { user: w.guest.pubkey }, 'view')
  assert.equal(w.ask([w.roles(), grant]).scope, 'view')
  assert.equal(w.ask([w.roles([], -50), grant]).reason, 'the sharer may no longer share here')
})

test('cap-audit-readers: the owner, the sharer and view-audit holders read the audit', () => {
  const w = world()
  const staff = w.event(w.owner, 'zellous-roles:' + w.server, { admins: [w.admin.pubkey], mods: [w.other.pubkey] })
  const readers = auditReaders({ events: [staff], delegation: w.delegation, now: NOW, verify: verifyEvent })
  assert.deepEqual(readers.sort(), [w.owner.pubkey, w.admin.pubkey].sort())
})

test('cap-filters: policy, grants from granters and each guest session key', () => {
  const w = world()
  const key = 'c'.repeat(64)
  const list = filters({ events: [w.roles()], delegation: w.delegation, guests: [{ subject: w.guest.pubkey, key }], now: NOW, verify: verifyEvent })
  assert.ok(list.some((f) => f['#s']?.[0] === w.server))
  assert.deepEqual(list.find((f) => f['#r']).authors, [w.owner.pubkey, w.admin.pubkey].sort())
  assert.deepEqual(list.at(-1)['#d'], ['zellous-guest:' + w.session + ':' + key])
})

function threaded() {
  const w = world()
  const channel = 'th-' + w.other.pubkey.slice(0, 16) + '-abc123'
  w.delegation.channel = channel
  const deny = (on) => w.event(w.owner, 'zellous-override:' + w.server + ':' + on + ':' + EVERYONE, { allow: [], deny: ['cap-view:terminal'] })
  const thread = (author, parent, at = 0) => w.event(author, 'zellous-thread:' + w.server + ':' + channel, { id: channel, parentChannelId: parent, name: 't' }, { at })
  const base = [w.roles(), w.grant(w.owner, { user: w.guest.pubkey }, 'view'), w.grant(w.owner, { user: w.other.pubkey }, 'view')]
  return { w, channel, deny, thread, base }
}

test('cap-thread: a share in a member thread inherits what the parent channel denies', () => {
  const { w, deny, thread, base } = threaded()
  assert.equal(w.ask([...base, thread(w.other, 'quiet'), deny('elsewhere')]).scope, 'view')
  assert.equal(w.ask([...base, thread(w.other, 'quiet'), deny('quiet')]).scope, null)
  assert.equal(w.ask([...base, thread(w.other, 'open', -50), thread(w.other, 'quiet'), deny('quiet')]).scope, null)
})

test('cap-thread-unknown: a thread whose parent was not read gives nothing', () => {
  const { w, channel, thread, base } = threaded()
  assert.match(w.ask(base).reason, /parent of this thread/)
  assert.equal(w.ask([...base, thread(w.admin, 'open')]).scope, null)
  assert.equal(w.ask(base, w.guest.pubkey, { parents: new Map([[channel, 'open']]) }).scope, 'view')
})

test('cap-thread-author: only the member who started a thread says where it hangs', () => {
  const { w, deny, thread, base } = threaded()
  assert.equal(w.ask([...base, thread(w.other, 'quiet', -50), thread(w.admin, 'open'), deny('quiet')]).scope, null)
})

test('cap-thread-listed: a sub channel listed by the server owner inherits too', () => {
  const w = world()
  w.delegation.channel = 'sub'
  const list = (author) => w.event(author, 'zellous-channels:' + w.server, { categories: [], channels: [{ id: 'quiet' }, { id: 'sub', parentChannelId: 'quiet' }] })
  const deny = w.event(w.owner, 'zellous-override:' + w.server + ':quiet:' + EVERYONE, { allow: [], deny: ['cap-view:terminal'] })
  const base = [w.roles(), w.grant(w.owner, { user: w.guest.pubkey }, 'view'), deny]
  assert.equal(w.ask([...base, list(w.other)]).scope, 'view')
  assert.equal(w.ask([...base, list(w.owner)]).scope, null)
})

test('cap-thread-mute: a mute in the parent channel takes input in its threads', () => {
  const { w, thread, base } = threaded()
  const events = [...base, thread(w.other, 'general'), w.grant(w.owner, { user: w.guest.pubkey }, 'input', { at: 1 })]
  assert.equal(w.ask(events, w.guest.pubkey, { scope: 'input' }).scope, 'input')
  assert.equal(w.ask([...events, w.mute(w.owner, w.guest.pubkey)], w.guest.pubkey, { scope: 'input' }).reason, 'muted')
})

test('cap-thread-filters: the channel list and the thread are asked for, the thread by its author once seen', () => {
  const { w, channel, thread } = threaded()
  const ask = (events) => filters({ events, delegation: w.delegation, now: NOW, verify: verifyEvent })
  const d = 'zellous-thread:' + w.server + ':' + channel
  assert.ok(ask([]).some((f) => f['#d']?.[0] === 'zellous-channels:' + w.server && f.authors[0] === w.owner.pubkey))
  assert.equal(ask([]).find((f) => f['#d']?.[0] === d).authors, undefined)
  assert.deepEqual(ask([thread(w.other, 'quiet')]).find((f) => f['#d']?.[0] === d).authors, [w.other.pubkey])
})

test('cap-health: reads go stale after 60 s and close after 120 s, on a quorum of relays', () => {
  assert.deepEqual([quorum(3), quorum(4), quorum(8)], [2, 3, 5])
  assert.equal(health({ lastGoodRead: null, now: NOW }), 'closed')
  assert.equal(health({ lastGoodRead: NOW - REDUCED_AFTER_MS + 1, now: NOW }), 'full')
  assert.equal(health({ lastGoodRead: NOW - REDUCED_AFTER_MS, now: NOW }), 'reduced')
  assert.equal(health({ lastGoodRead: NOW - CLOSED_AFTER_MS, now: NOW }), 'closed')
})

test('cap-pure: time and signature checking come from the caller, and nothing reaches outside', async () => {
  const w = world()
  assert.throws(() => decide({ events: [], delegation: w.delegation, subject: w.guest.pubkey, verify: verifyEvent }), /now required/)
  assert.throws(() => decide({ events: [], delegation: w.delegation, subject: w.guest.pubkey, now: NOW }), /verify required/)
  assert.throws(() => health({ lastGoodRead: 0 }), /now required/)
  for (const name of ['index.js', 'records.js', 'decide.js', 'health.js', 'lineage.js']) {
    const source = await readFile(new URL(name, import.meta.url), 'utf8')
    assert.doesNotMatch(source, /Date\.now|new Date|fetch\(|WebSocket|localStorage|node:|from '[^.]/, name)
  }
})
