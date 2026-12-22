# AGENTS.md

Non-obvious caveats for agents working in this repo.

## Main-only, no branches

Always work directly on `main`. Never create or leave work on a feature
branch. If a non-main work branch is ever found, merge its content into
`main` then delete the branch (`gh-pages` is the sole exception -- it is a
deploy artifact branch, not a work branch, and stays). If the default branch
is ever named `master`, rename it to `main`. This repo is consumed as a git
submodule by spoint (`client/vendor/wireweave`) and edited in place from
there -- commit and push directly to `main` in both repos, same as any other
change here.

## createWireweave requires explicit storage in non-browser envs

`createWireweave({ storage })` MUST receive a storage instance in Node/test
environments. If storage is missing, the failure surfaces deep in the Servers
constructor as a cryptic `Servers: deps required` error, not at the
createWireweave call site. An upfront guard in `src/wireweave.js` now throws
`wireweave: storage required ...` early — keep it there.

## Live checks must use multiple relays, not a single hardcoded one

Live checks use a `RELAYS` array (primal + snort.social + nostr.net + sathoarder + purplerelay, the defaults; damus.io is down and nos.lol blocks some hosts) so
`RelayPool`'s multi-relay fallback masks the inevitable flake of any one public
relay. Do not collapse this back to a single relay — the
auth/data/dm/round-trip phases will go red intermittently.

## ws close on CONNECTING socket emits post-close error

Calling `ws.close()` while readyState is CONNECTING (0) makes the Node `ws`
package emit an EventEmitter `'error'` event AFTER close with message
"WebSocket was closed before the connection was established". Unhandled, this
crashes the process. DOM-style handlers (`ws.onerror = null` etc.) are a
separate channel and do NOT remove EventEmitter listeners. Before closing a
connecting socket: clear DOM handlers, call `ws.removeAllListeners()`, then
attach a noop `ws.on('error', () => {})` to absorb the trailing error. See
`src/relay-pool.js` disconnect() (commit 18d45b2). Only reproduces with a
multi-relay pool where some sockets are still connecting at disconnect time.

## RelayPool reconnect lifecycle must not resurrect after disconnect

`RelayPool` tracks a `_closed` flag and a `_reconnectTimers` Map. `disconnect()`
sets `_closed = true` and clears every tracked reconnect timer; `_open()` and the
`onclose` handler early-return when `_closed`. This is load-bearing: `onclose`
schedules `setTimeout(_open, ...)`, so without the flag a teardown leaves an
in-flight timer that resurrects the relay. `connect()` resets `_closed = false`
(`heal()` only re-opens dead sockets and is a no-op while `_closed`). Reconnect
backoff is jittered +-25% via `jitter(ms)` to avoid lockstep thundering-herd
reconnects. The offline publish queue (`this.pending`) stores `{event, ts}`,
caps at `PENDING_MAX` (500, drop-oldest), and drops entries older than
`PENDING_TTL_MS` (120s) on drain — never let it grow unbounded or replay stale
events. Covered by `testRelayReconnectCancel` + `testRelayPendingCapTtl` (fake-WS).

## RelayPool publish-ack and pending dedupe

`publish(event)` is still fire-and-forget (returns a `sent` boolean). For
delivery confidence use `publishAndWait(event, { timeoutMs = 8000 })`: it sends
then resolves `true` on the first relay `OK <id> true`, `false` on a relay
reject (`OK <id> false`), and `false` on timeout. It keys pending ack records
by `event.id` in `this._acks` (a `{resolve, timer}` Map); `_settleAck` resolves
and `disconnect()` flushes every outstanding ack to `false` so no promise hangs.
The `_handle` OK branch now emits both an `ok` and a `reject` event (previously
only `reject`) and settles the ack. An event with no `id` cannot be acked, so
`publishAndWait` falls back to resolving the `sent` boolean.

The offline queue is deduped by `event.id` via `this._pendingIds` (a Set kept in
lockstep with `this.pending`): `_queuePending` skips an id already queued, the
cap-drop path removes the dropped id from the Set, and `_drainPending` clears the
Set before re-publishing. This prevents a reconnect drain from double-publishing
the same event. Covered by `testRelayPendingDedupe` + `testRelayPublishAck`
(fake-WS, offline).

## MTU-aware unreliable/unordered data channel (src/frame.js + src/data.js)

`DataSession` opens TWO parallel `RTCDataChannel`s per peer, not one:
`DC_LABEL` (`{ordered:true}`, the pre-existing reliable/ordered default) and
`DC_LABEL_UNRELIABLE` (`{ordered:false, maxRetransmits:0}`, real WebRTC
UDP-like semantics — no retransmit, no ordering guarantee). Large binary
payloads (game snapshots etc) belong on the unreliable channel via
`sendUnreliable`/`broadcastUnreliable`, not the reliable one — a lost snapshot
should be superseded by the next one, not retransmitted/head-of-line-blocked.

A real RTCDataChannel message has a practical ~16KB limit before
cross-browser internal fragmentation gets inconsistent, so `src/frame.js`
fragments any payload into MTU-sized pieces (`MTU_DEFAULT = 16000`,
configurable via `DataSession`'s `mtu` option) each carrying an 11-byte
header (magic, messageId uint16, fragmentIndex uint16, fragmentCount uint16,
totalPayloadLength uint32). `fragmentCount` is a hard uint16 wire-format
ceiling (65535) — `fragment()` throws rather than silently overflowing that
field on an oversized payload; use `maxPayloadBytes(mtu)` to check first.

Both data channels MUST be created before `createOffer()` on the offerer
side (`_wirePeer` in `src/data.js`) — a channel created after the offer is
negotiated never makes it into that offer's SDP, so the answerer never sees
it. The answerer's `ondatachannel` routes by `ev.channel.label` to either
`peer.dc` or `peer.dcUnreliable`.

Each peer gets its own `Reassembler` (keyed by messageId, since fragments
can arrive in ANY order on an unordered channel). A fragment that's
permanently dropped (real risk with `maxRetransmits:0`) leaves an
incomplete, buffered set — `Reassembler.sweep()` (run lazily on every
`feed()`, or externally on an interval) evicts any incomplete set older than
`staleMs` (`DataSession`'s `fragmentStaleMs`, default 10s), and a
`maxInFlight` cap (default 256) evicts the oldest set if a misbehaving
sender never completes enough messages to trigger the staleMs path. Neither
mechanism is optional — an unreliable channel without both would leak a
buffer per dropped fragment forever. Verified via a real standalone script,
a live scratch script (not kept in the repo — xstate isn't
installed in this environment so a full `DataSession` can't be instantiated
here; the script drives the real `frame.js` primitives directly, the exact
functions `sendUnreliable`/the unreliable `onmessage` handler call).

## Voice peer connect-timeout watchdog (src/voice.js)

A peer whose `RTCPeerConnection` never leaves `connectionState` `'new'`/`'connecting'`
(offer sent but the answer or the answerer's ICE candidates never arrive back over
the Nostr relay) fires zero `onconnectionstatechange` events, so `_doIceRestart`/
`_checkStall`/`_scheduleReconnect` — every one of them gated on that event firing —
never engage and the peer hangs forever; `heal()` doesn't cover it either (it only
handles `disconnected`/`failed`/`closed`). `peer.connectTimer` (`CONNECT_TIMEOUT`,
8000ms, matches `DISCONNECT_GRACE`) is armed in `_maybeConnect` right after `pc`
creation and calls `_doIceRestart` if still not connected when it fires. It MUST be
cleared on both the `'connected'` AND `'disconnected'` branches of
`onconnectionstatechange` — clearing only on `'connected'` (as a naive version once
did) leaves a `pc` that goes straight `new` -> `disconnected` with both `connectTimer`
and the `DISCONNECT_GRACE` `disconnectTimer` independently calling `_doIceRestart`,
double-incrementing `failCount` and double-sending ICE-restart offers. It re-arms only
inside `_doIceRestart`'s offerer-retry branch (`peer.failCount <= 1 && isOfferer`) —
the answerer branch closes the peer immediately via `_closePeer` (which clears every
per-peer timer including `connectTimer`), so there is no live peer left to re-arm
against. Verified live via a scratch script (not kept in the repo; real `VoiceSession`
+ real xstate actor, controllable fake `RTCPeerConnection` driving the actual
production `onconnectionstatechange`/`_doIceRestart`/`_closePeer` code).

## RelayPool publish budget (rate/abuse backstop)

`RelayPool.publish()` is gated by a shared token bucket (`publishBudget`
constructor option, default burstCap=30/refillPerSec=3 — pass `false` for
the old unbounded behavior). This is the single choke point every module's
writes go through (chat, dm, bans, roles, settings, servers, data-channel
signaling all call `pool.publish()`), so one bucket per `RelayPool` instance
budgets abuse across ALL of them at once — `chat.js`'s own 5-per-10s limiter
stays as-is, that's an app-level UX throttle for a chat input box, this is
the lower-level protocol-wide backstop underneath it. A budget-rejected
`publish()` is queued exactly like a disconnected-relay event (same
`this.pending` array/TTL/cap), not dropped — a self-scheduling timer
(`_scheduleBudgetDrain`, only runs while a real backlog exists, never a
standing interval) retries the drain once tokens should have refilled, so a
caller publishing faster than the budget allows still gets eventual
delivery. `pool.budgetStatus()` exposes live tokens/retryAfterMs for a
caller that wants to back off proactively instead of eating the queue path.

## Portable identity: profiles (src/profile.js) vs chat.js's own cache

`chat.js` already has a read-only, per-`Chat`-instance kind:0 profile cache
(`_fetchProfile`/`resolveProfile`) purely for showing names in a chat UI.
`src/profile.js`'s `Profile` class is the general-purpose, `relayPool`-level
primitive: publish-your-own (`publish(fields)`, shallow-merges onto your own
cached profile so updating one field never clobbers the rest — kind:0 is a
NIP-01 replaceable event, the relay keeps only the newest per-pubkey copy),
`fetchOnce(pubkey)` (one-shot, EOSE-driven, TTL-cached), a standing
`subscribe(pubkey, onUpdate)`, and real NIP-05 verification
(`verifyNip05(identifier, expectedPubkey)` — a genuine HTTPS round-trip to
`https://<domain>/.well-known/nostr.json`, since a profile's `nip05` field
is just a claimed string; per spec this HTTP fetch is the ONLY real trust
anchor, never derivable from the nostr event alone). This is what makes an
identity portable across ANY wireweave-based app, not just the app that
created it — any relay-connected client already knows how to read kind:0.

## Moderation depth (src/bans.js: unban, channel mute, audit log)

`ban()` had no reverse — `unban()` publishes a SEPARATE 'unban' d-tag
namespace event (not a delete of the ban event; nostr relays aren't
guaranteed to honor NIP-09 deletion, and a ban is itself an
addressable/replaceable event with no built-in revocation). Because ban and
unban are two different d-tag namespaces for the same (server, pubkey), a
relay won't naturally collapse them into "one latest wins" the way a single
namespace's replaceable event does — `subscribe()`'s handler tracks a
per-pubkey `_banTs` (newest-seen `created_at`) explicitly, so an
out-of-order-delivered OLDER ban event can never resurrect a NEWER unban
(checked live: a stale ban replayed after
a newer unban stays reversed). `mute(serverId, channelId,
pubkey)`/`unmute(...)` add channel-scoped silencing (mod-level permission,
distinct from a server-wide ban/timeout which needs admin). `getAuditLog
(serverId?)` returns every moderation action seen via `subscribe()`,
most-recent-first, capped at 200 — derived purely from the same real
relay-published events the ban/timeout/kick/unban/mute state already comes
from, so the log can never drift from the actually-enforced state (no
separate write path). A relay-delivered event without a valid `created_at`
(malformed, or a hand-built test fixture) defaults to "now" rather than
silently failing the `0 <= undefined` comparison — 0 <= undefined is false
in JS, which would otherwise drop a legitimate action.

## Offline-first message store (src/message.js)

`MessageBus` was purely in-memory (an array, gone on reload). `storage`
(any localStorage/IndexedDB-shaped sync getItem/setItem/removeItem — same
duck-typed contract `safe-storage.js`/`RelayPool`'s health persistence
already use) plus `roomKey` makes the message list survive a reload,
debounced-persisted (`PERSIST_DEBOUNCE_MS=500`) so a burst of adds doesn't
thrash storage. `sendFn` + `isOnline()` add a real outbox: `add()` calls
`sendFn` immediately when online, but queues (persisted) into
`this.outbox` when offline or when `sendFn` returns `false`/throws — the
message still appears locally immediately either way (`msg.pending: true`
while queued), never blocked on network state. `flushOutbox()` retries
every queued message through `sendFn` in original order once connectivity
is restored (call it from a `RelayPool` `'relay-status':'connected'`
handler); a message that still fails stays queued for the next flush.

## Ephemeral in-process relay for deterministic tests (src/ephemeral-relay.js)

`EphemeralRelay` is a real (not mocked) minimal NIP-01 relay on `port:0`,
used by `testEphemeralRelay()`/`testRelayPublishBudget()` for a
deterministic, CI-uptime-independent witness that stays real-services-only.
Detail: recall memory (drain fired this session; if not yet landed, re-fire
via `memorize-fire` and check `.gm/memories/`).

## Relay health scoring, auto-rotation, persistence (src/relay-pool.js)

`RelayHealth` tracks a 0-100 EWMA-blended `rank` per relay URL and drives
`_maybeRotate()` auto-rotation away from unhealthy relays, persisted via
storage-injection (key `ww_relay_health`) and exposed through `debug.js`'s
registry. Two real bugs fixed 2026-07-19 here (rank not recomputed on a
never-connecting relay's `recordConnectAttempt`; rotation only evaluated on
the `sustained`-disconnect branch, never the never-connected branch) are the
non-obvious load-bearing detail. Full mechanism + rotation thresholds +
test coverage: recall memory (drain fired this session; if not yet landed,
re-fire via `memorize-fire` and check `.gm/memories/`).

## No npm publishing — GitHub-only distribution

There is no npm-publish workflow in this repo (removed 2026-08-25 — was
`.github/workflows/publish.yml`, auto version-bumping and `npm publish`ing
on every push to `main`). wireweave is installed directly from GitHub
(`npm i github:AnEntrypoint/wireweave`), matching how spoint already
consumes it as a git submodule. Do not re-add npm-publish CI, an
`NPM_TOKEN` secret reference, or restore `publishConfig`/`files` to
`package.json` — those were deliberately removed, not an oversight.

## CI

`.github/workflows/ci.yml` runs `npm ci` + `npm run check` (syntax, package import, and every `scratch-verify-*.mjs`) on pushes and pull requests to `main`. There is no deployment workflow. Public relay integration is verified live (no test file is kept); the deterministic production relay primitive is `EphemeralRelay`.

## HiddenSpawn malware was committed to history (removed, but scan periodically)

A HiddenSpawn-class malware dropper (obfuscated `_0x`-hex payload appended
after a file's real content) was found in `flatspace.config.mjs` on
2026-08-25 — NOT sitting untracked, it was smuggled directly into commit
`087de8d` (2026-08-11) alongside a genuine, small `channels.js` fix, plus a
full-file `.gitignore` rewrite that silently dropped `.env`/`.env.*` from
the ignore list (a credential-exfiltration setup). A normal `git log`/PR
skim shows a plausible commit message and file list; only reading the full
diff content (or `scan_deps`) surfaces the payload. Removed via `git rebase
-i` (edit stop at the bad commit, clean replacement content, legitimate
changes preserved) + `git push --force-with-lease`, after a local backup
branch and full test-suite re-run. Full incident detail: recall memory. Run
`scan_deps` (gm skill Section 1a) periodically on this repo, not only on a
fresh `npm install` — and never trust a commit's stated subject as evidence
of its actual full diff.

## Contracts retained from the comment sweep

The on-relay d-tag prefix is `zellous-` in `src/dtag.js`, and voice signaling also uses `zellous-rtc:`. These published identifiers survive the wireweave rename; changing them needs a migration. The framing header in `src/frame.js` is little-endian with magic byte 0xF7.

Nostr identity has no password-reset backend. Back up locally held identities with `auth.nsecEncode()`; it returns null for extension-owned keys. Extension login clears the old `zn_sk`/`zn_pk` storage pair to prevent reload from restoring a different identity. DM uses kind:14 rumors wrapped as kind:1059 for both the recipient and the sender's self-copy; the current implementation requires a local private key. Outer gift-wrap p-tags disclose the recipient, so do not claim that recipient identity is hidden.

Voice and DataSession default to STUN only, and hosted applications needing reliable NAT traversal must provide their own ICE servers with each module's `setIceServers()`. Voice force-relay without configured TURN emits a warning and falls back to direct ICE. Input-device constraints apply on the next join; DTX/FEC apply on the next SDP exchange through Opus fmtp parameters `usedtx`/`useinbandfec`, while bitrate changes reach current audio senders. Voice currently creates audio senders only; `cameraStream` has no producer, so video simulcast is not implemented.

Voice's cloned local analysis track must stay enabled independently of the transmit track; `connect()` and `setMuted()` explicitly enable it because cloning inherits the source's current enabled state. Keep the epoch checks after asynchronous join work so superseded joins cannot resurrect state. Participants use shortened nostr IDs while peer connections and hub-election matrices use full public keys; bridge these through `pubkeyByShortId`.

Chat deletions use kind:5 events referencing event IDs rather than channels, requiring local filtering and remembered deleted IDs. PoW mining is opt-in and bounded; exhaustion returns the unmined template. Forum roots use kind:11 and replies kind:1111; reply counts derive from received events. EphemeralRelay is an in-memory development relay, without persistence or NIP-11 metadata, and is not a production relay.

Site `.panel.ww-panel` needs greater specificity than the design SDK's panel rule because the SDK inserts styles after the site's inline CSS. Accent surfaces must use `--panel-accent-fg`, including dark mode where the accent background becomes light.

@.gm/next-step.md

## Own-signed events are not re-verified (src/auth.js)

`sign()` runs `_checkSigned(..., false)` for events signed with our own private key and verifies only extension-signed events. Schnorr verification costs about as much as signing, both are synchronous main-thread work, and a profile of a page that signs at startup shows secp256k1 as a blocking slice of its load; verifying what signing just produced proves nothing the signing step did not. An extension signature is not ours, so it is verified.

## Public page feedback

`site/theme.mjs` prepares GitHub issues with page context and validated custom JSON metadata; it never posts before the visitor reviews on GitHub. GitHub Issues is enabled on the repository. SDK consumers can instead use `ensureFeedback({serverId})`, `mountFeedbackForm`, and `createFeedbackTools`/the `wireweave-feedback` JSON CLI. Feedback content, names, contact and metadata are public. Preserve the signing identity and the thread reference (including unconfirmed delivery references) for followup. Role authority comes from verified owner-signed role history; revoked developers no longer contribute actions when a thread is replayed. `fetchOnce` defaults to available-relay history; requireAllRelays enables strict hydration and historyStatus discloses its scope. The EOSE callback now receives the relay URL so consumers can count unique relays. Event-cap overflow raises FEEDBACK_HISTORY_INCOMPLETE.

## Unread storage writes are best-effort

`src/unread.js` `trySetItem` swallows storage write failures on purpose: storage can be full or blocked, and the unread counts keep working for the session without persistence.

## State machines (src/machine.js, src/fsm.js)

`machine.js` replaces xstate for the flat machines in `fsm.js`: `createMachine({ initial, states: { name: { on: { EVENT: 'target' } } } })` and `createActor` with `start`, `stop`, `send`, `subscribe`, `getSnapshot`, and snapshots with `status`, `value`, `context`, `matches`, `can`. It follows xstate 5.33.5 observably, including the odd corners: events sent before `start` are queued, an unhandled event still notifies subscribers, a stopped actor that is started again takes events but notifies no one, and `stop` on a never-advanced queue keeps its first event. Anything else (guards, actions, context, nesting) throws at `createMachine`; add it there when a machine needs it. A machine and the actor that runs it must come from the same library: a caller overriding with `{ xstate }` passes it to `createFSM` too.

## Retained from source comments

- `voice.js`: relay-only calls are given only relay servers, because a STUN server in the list would still be shown the caller's address. The side that only answers cannot restart; it waits out the offerer's restart instead of closing under it (same in `data.js`). `noPath()` returns `[{ pubkey, why: 'alone' | 'no-carrier' | 'unsupported' | 'off' }]` and the `paths` event says when it changes. Changes faster than one a second are carried by one later event. Presence `since` names the sender's session, so a restart is seen even when its join announcement is lost. The key of a stay is learnt before anything is sent because of that presence. A retry toward someone being carried brings an empty track, so it waits for the connection. Gathered candidates go out as one signal, because relays count events per key. A replaced connection still reports its own end (outside browsers, after `close()`); the new one is not its to close (same in `data.js`). An unanswered offer is slow signalling, not a failed route; restarting would void the answer in flight. `carry-*` signals are taken only from a box, between keys of the current stay. Signals can arrive ahead of the presence announcing a restart; a connection already built with the new session is kept.
- `data.js`: no TURN server is bundled (the shared public ones granted nothing when measured, 2026-12-04). Presence held for announcing keys is bounded by expiry and number, since a key costs a stranger nothing. `presenceSeen` stays in last-heard order; a connected peer is never forgotten, and past the limit keys nothing was started with go first. One peer's signals are opened in arrival order and what does not open creates nothing. A relay hands a restarted session the previous session's signals, which name the session they were for.
- `wireweave.js`: events and votes follow the rules messages do (zellous `docs/notes/polls-and-events.md`). A channel whose entry has not arrived is treated as private if its id is shaped like one, so nothing leaves in the clear by being early. Unread marks and pings of a private channel come from what its room opened. Private channels of other joined servers are opened too so their marks show early, and every private channel one is let into is opened for its name and key duty. A vote counts from someone who could post in the poll's channel when voting; a poll with no message saying where it is counts as where the reader is.
- `server-export.js`: a backup holds the signed records, and restoring publishes them again for the policy engine to judge as before. A template holds the shape only, with no key, event or person, and its maker signs every record. Neither holds messages, files, private channels or keys, secret keys or invite codes (zellous `docs/notes/server-export.md`). A restore leaves role grants out unless asked, since a grant withdrawn after the save, whose withdrawal every relay lost, would return. Admission records made by invite carry the code. Events are copied before verification so no earlier mark is taken for a signature. A restore publishes only records no relay holds a newer or equal one of. `extraForEveryone` is what a template lets everyone do beyond a new server's default; each needs the person's yes.
- `bans.js`: `botRefuses` is separate from `refuses` because a bot's post is held and shown once its grant is read, never dropped. `goodAsOf` is null while most relays answer, otherwise when that stopped, and nothing a bot said since is shown because the missing relays may hold its revocation. Moderation actions are judged by the same engine every reader runs, so a role of any name works.
- `bot-pairing.js`, `store-pairing.js` (shared MAC in `pairing-mac.js`): the browser's code, the program's answer, six words compared by the admin. An answer has exactly the fields `v, cap, host, name, mac`; a webhook token stays the program's own, so anything else is refused unread.
