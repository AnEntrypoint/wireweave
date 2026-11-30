# Soundboard and radio event schema (v1)

Source of truth is this file at wireweave HEAD plus `src/soundboard-schema.js` (pure functions, same behaviour on send and receive). Code verified against pin 9429dde. All events are kind 30078 (replaceable per pubkey and d tag). `serverId` is the server id used in `zellous-roles:<serverId>`; its first segment is the creator's pubkey. `roomId` is `deriveRoomId(serverId, channelName)`: the string `zellous` plus 16 hex characters, one per voice channel.

## Events

| d tag | signer | content |
|---|---|---|
| `zellous-soundboard:<serverId>` | any member, one event per member | `{v:1, clips:[{id, name, url, sha256, bytes, durMs, volume, order, allow}]}` |
| `zellous-soundboard-hide:<serverId>` | creator or an admin | `{v:1, hidden:["<authorPubkey>:<clipId>", ...]}` (at most 200) |
| `zellous-soundboard-mute:<serverId>` | moderator rank or above | `{v:1, muted:["<pubkey>", ...]}` (at most 200) |
| `zellous-sound:<roomId>` | the player, plus tag `["s","<serverId>"]` | `{v:1, id, author, sha}` (older `{id}` events have no author or sha and are refused) |
| `zellous-radio:<roomId>` | creator or an admin, plus tag `["s","<serverId>"]` | `{v:1, on, url, name, volume}` |

Roles: creator is rank 4, admin 3, moderator 2, editor 1, member 0 (`zellous-roles:<serverId>`, same acceptance rule as wireweave roles.js).

## Clips

`id` matches `[A-Za-z0-9_-]{1,40}`; `name` at most 32 characters, control characters stripped; `url` https to the blob (plain http only for loopback hosts, so a client never fetches an arbitrary http address); `sha256` the blob's lowercase hex SHA-256 (a receiver that fetches bytes not hashing to it must discard them); `bytes` at most 1048576; `durMs` at most 15000; `volume` 0.05..1, default 1 when absent (the sender applies it as gain); `order` ascending is the author's order (the array is re-sorted by it); at most 24 clips per member; ids unique per author. An entry failing any rule is dropped, the rest of the event is kept. `allow` is `"all"`, `"mods"` (rank 2 up), `"admins"` (rank 3 up) or an array of 64-hex pubkeys (an empty or all-invalid array becomes `"admins"`; rank 3 up may always play an array-allowed clip). The author may always play their own clip. Clip key is `<authorPubkey>:<id>`.

Built-in clips use author `builtin` and ids `airhorn`, `rimshot`, `applause`, `crickets`, `trombone`, `boom`; their bytes are generated in `src/soundboard-builtin.js` (no event, no blob), `allow` is `all`, and an admin can hide `builtin:<id>`.

Board: the merge of every member's event, each author's clips in author order. An event replaces the same author's previous one only if its created_at is newer. Hide list: union of the lists of signers with rank 3 up. Mute list: union of the lists of signers with rank 2 up, counting a target only when the target's rank is lower than the signer's.

## A play is valid when (receiver and sender use the same checks)

1. The clip `author:id` is on the merged board or built-in, and the event's `sha` equals the clip's sha256.
2. The clip is not in the hide list.
3. The player is not in the mute list.
4. The player passes the clip's allow rule using the viewer's view of `zellous-roles:<serverId>`.
5. The play passes the rate rules below.

## Rate rules (constants in `soundboard-schema.js`)

- `PLAY_COOLDOWN_MS = 2500`: one play per sender per room.
- `ROOM_WINDOW_MS = 10000` and `ROOM_MAX_PLAYS = 6`: at most 6 admitted plays per room inside any 10 s window.
- `COOLDOWN_TOLERANCE_MS = 1000`: receive-side slack for timestamp granularity.
- Time base is the play event's `created_at` times 1000 (seconds resolution), not arrival time. A receiver also ignores a play event first seen more than 6000 ms after its created_at, and ignores an event id it has already processed.
- State per room: the last admitted time per sender and the list of admitted times. Only admitted plays update it; refused plays count for nothing.
- Order of checks: prune admitted times with `at - t >= 10000`; then cooldown: refuse `cooldown` when the sender has an admitted play and `at - last < 2500 - tolerance`; then room cap: refuse `busy` when 6 or more admitted times remain. Tolerance is 0 on send and 1000 on receive, so a receiver refuses a gap under 1500 ms and a sender refuses a gap under 2500 ms. A sender's own event is admitted through the same limiter when it comes back from the relay, so the sender's state matches the receivers'.

### On send (client)

Order: rate gate (`playGate`, reason `cooldown` or `busy` with `waitMs`), then board checks (clip missing, hidden, not allowed, muted), then audio checks (not connected, user muted, audio suspended, three clips already playing), then the clip enters the mix, then the play event is published. A refusal at any step publishes nothing and starts no audio, and the user sees a message (a toast) and, for the rate gate, a visible countdown; the sound row is `aria-disabled` while `waitMs > 0`.

### On receive (client and bridge)

A play failing the rate rules raises `sound-dropped` with reason `cooldown` or `busy`: no toast, no sound-pop-up, not counted. A play failing rules 1 to 4 is logged as refused with the reason (`not allowed`, `muted by a moderator`) and not shown. Neither case can stop audio already travelling on the sender's own voice track: the clip is that track, so the zellous client silences that sender's audio element on every receiver for the clip's `durMs` plus 1500 ms (the clip's own length when the board knows it, 15 s when it does not) starting when the refused play is seen, and restores it afterwards. This works because a conforming sender publishes the play event first and starts the clip audio about 350 ms later; audio that a modified client starts before its event, or a clip with no event at all, is not covered. The sender's voice is silenced for the same window, including a legitimate clip of its own that overlaps. A bridge that enforces these rules must therefore decide per play event, and may drop that sender's audio for the clip's `durMs` plus a margin; it must not treat a refused play as an error of the room.

## Radio

`url` is the stream address (empty when unset, otherwise http or https), `volume` 0..1, `name` the station label (32 characters). `on:true` with an empty `url` is refused by the client that publishes it. A radio event whose signer is not the creator or a rank-3 admin of `serverId` is ignored (a client rechecks it when the roles event arrives). The decoder is the bridge operator's own ffmpeg; no binary ships with either repo. Radio audio reaches the voice mix only from the bridge; the client no longer synthesises any.

## Export file

`{format:"zellous-soundboard", v:1, clips:[{name,url,sha256,bytes,durMs,volume,allow}]}`. Import downloads every blob, checks hash, size (at most 1 MB) and duration (at most 15 s), gives each clip a new id, and skips and reports entries that fail or that repeat a clip already on the importer's board (same sha256 and name). Every blob fetch times out after 15 s.

## Listener side

A clip arrives as the sender's own audio, so a listener's own volume or mute for clips is applied to that sender's audio element for the clip's `durMs` plus 500 ms (their voice is affected for the same moment). This is client behaviour only and is not part of the wire format.

## Rules for an implementation that must match (bridge and clients)

Identifier: everything that is per channel, a radio config and a play, is keyed by `roomId = deriveRoomId(serverId, channelName)` (exactly `"zellous" + hex(SHA-256(utf8(serverId + ":voice:" + channelName))).slice(0, 16)`, lowercase hex, the channel name as stored with its case and spaces; see `src/voice-room-id.js` and `src/channel-hex.js`). The d tags are `zellous-radio:<roomId>` and `zellous-sound:<roomId>`; `serverId` goes in the `s` tag. The Radio pane lists the server's voice channels (the channel events are the source of truth for which rooms exist, because that is the only way a member can join one) and shows each card's `roomId`; a bridge that serves a room whose channel is not in the server's channel list must create that voice channel (owner or admin) before an admin can configure its radio from the pane. The bridge maps a Discord voice channel to the Zellous room by the channel name and uses the same `roomId`.

Play limiter (the same code runs in clients, `createPlayLimiter`). Constants: cooldown 2500 ms, window 10000 ms, cap 6, receive slack 1000 ms. Per room, in memory, per receiver:
- `lastBy[sender]`: `at` of the sender's last admitted play. `recent`: the `at` values of admitted plays. `at` is always the play event's `created_at` times 1000, never the arrival time.
- Input is processed in arrival order. Two receivers can therefore disagree about a play that lands within a boundary; that is accepted and not corrected. A play whose event is more than 6000 ms older than the receiver's clock when first seen is ignored and neither admitted nor counted (so a late joiner starts with empty state, and a relay replaying history does not fill it). An event id is processed once.
- To judge a play: delete every `recent` entry with `at - t >= 10000`. Then, if `lastBy[sender]` exists and `at - last < 2500 - slack` (slack 1000 when judging someone else's event, 0 when a sender judges its own next play), refuse `cooldown` with wait `2500 - (at - last)`. Otherwise, if `recent` has 6 or more entries, refuse `busy` with wait `10000 - (at - recent[0])`. Otherwise admit: set `lastBy[sender] = at` and push `at`.
- Refused plays change no state. The cooldown test comes before the cap test. The window test is on the entry's age, so a play exactly 10000 ms after an entry no longer counts it.
- Nobody is exempt: not the owner, admins, moderators or editors, and not the bridge's own identity. Every pubkey has its own cooldown, and every admitted play from any pubkey counts toward the room's 6. A bridge that plays clips on behalf of several Discord users under its own Zellous identity therefore shares one cooldown and its plays count as one sender. Mute exemption is different: the mute list cannot mute a member of equal or higher rank than the signer, so the owner is never mutable and an admin only by the owner.
- Enforcement on audio: when a play is refused for any reason (limiter, not allowed, hidden, muted, unknown clip) a receiver may drop the sender's audio from the moment it sees the event for the clip's `durMs` plus 1500 ms (15000 ms plus 1500 ms when the clip is unknown to it). A conforming sender publishes the event about 350 ms before the clip's audio starts.

Test vector (receiving side, one room, all senders unmuted, times are event `at` in ms; each line is one event in this order):

| event | verdict |
|---|---|
| A@0 | ok |
| A@1400 | cooldown (wait 1100) |
| A@1500 | ok (gap 1500 is not under 2500 - 1000) |
| B@1600 | ok |
| A@4000 | ok |
| B@4100 | ok |
| C@5000 | ok (6th admitted: 0, 1500, 1600, 4000, 4100, 5000) |
| A@6600 | busy (wait 3400) |
| B@6700 | busy (wait 3300) |
| C@7600 | busy (wait 2400) |
| D@8000 | busy (wait 2000) |
| A@9900 | busy (wait 100) |
| D@10000 | ok (the entry at 0 is exactly 10000 old and is dropped, 5 remain) |
| A@10001 | busy (cooldown passes, 6 entries remain, wait 1499) |
| B@10100 | busy (wait 1400) |

Sending side (slack 0): A@0 ok; A@2400 refused cooldown (wait 100); A@2500 ok.
