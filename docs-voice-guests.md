# Discord guests in a Zellous voice room (v1)

Display-only participants: the bridge peer's audio reaches Zellous as one mix, and these two events tell clients which Discord users are in the channel and which of them are speaking. They carry no audio. Source of truth is this file plus `src/voice-guests-schema.js` (pure functions and the client store). `roomId` is `deriveRoomId(serverId, channelName)` exactly as in docs-soundboard-schema.md (identifier rules section).

## Signer rule (both events)

Only the server creator or a rank-3 admin of `serverId` may sign them, the same rule as the radio config (`roles.getRole` is `owner` or `admin`; a client rechecks held events when the roles event arrives). The bridge identity must therefore be the server creator or an admin. An event signed by anyone else is ignored. The server id comes from the roster event's `s` tag, or for edges from the room the `r` tag names (a client only watches rooms of servers it has open).

## Roster: kind 30078, replaceable per pubkey and d

```
kind: 30078
tags: [["d","zellous-voice-guests:<roomId>"], ["s","<serverId>"]]
content: {"v":1,"ts":<ms epoch when signed>,"guests":[
  {"id":"<Discord user id, digits>","name":"<guild display name>","avatar":"<https url or empty>","selfMute":false,"selfDeaf":false,"since":<ms epoch the user joined the channel>}
]}
```

- Publish a new event whenever the channel membership or a self-mute or self-deaf state changes, and a heartbeat (same content, fresh `ts`) every `GUESTS_HEARTBEAT_MS = 45000`. A client treats a roster as expired when `now - max(ts, created_at*1000) >= GUESTS_STALE_MS = 120000` and shows no guests, so a dead bridge does not leave ghosts. An empty `guests` array clears the room. `created_at` must increase per publish (use the same `replaceableTs` rule: max(now, previous + 1)).
- Guest fields: `id` 1 to 25 digits (an entry that is not digits is dropped); `name` control characters stripped, whitespace collapsed, at most 64 characters, empty becomes `Discord user` (send the guild display name: server nickname, else global name, else username, never an npub); `avatar` only an `https://` image address, else empty (the guild avatar, else the user avatar); `selfMute`, `selfDeaf` booleans (true only when exactly true); `since` positive integer or 0. Duplicate ids keep the first. At most 99 guests (the rest are dropped). Order is kept.
- A room has one roster (the newest event by `created_at` from an accepted signer).

## Speaking edge: kind 20043, ephemeral

```
kind: 20043
tags: [["r","<roomId>"], ["u","<Discord user id>"], ["s","1"|"0"], ["ms","<ms epoch>"]]
content: ""
```

- `s` is `1` on speaking start and `0` on stop. `ms` is optional and orders edges inside one second (`created_at` has second resolution); a client uses it only when it is within 2000 ms of `created_at*1000`, otherwise it uses `created_at*1000`. Clients subscribe with `{"kinds":[20043],"#r":[<roomIds>]}`.
- Publisher limits: at most `EDGE_MAX_PER_SEC = 5` edges per user per second (debounce start and stop), and while a user keeps speaking repeat a start edge every `EDGE_REPEAT_MS = 3000`. On a roster change that removes a user no stop edge is needed.
- A ring is on while the newest accepted edge for the user is a start less than `EDGE_STALE_MS = 4000` old. An edge that arrives live counts from its arrival. A stored edge replayed before the relays send end-of-stored-events counts from its own time (`ms`/`created_at`), measured against the smallest arrival lag of the last 20 live edges, with `EDGE_LAG_TOLERANCE_MS = 1500` of slack; before any live edge has arrived that smallest lag is taken as zero, so a publisher whose clock is far off shows replayed speech wrongly until its next live start (3 s at most). A start repeated every 3 s keeps it lit and a lost stop turns it off within 4 s. A receiver drops an edge for a user not in the current roster, an edge whose `created_at` is more than 30 s old, an edge older than the one it already holds (by `ms`/`created_at`), and more than 5 accepted edges per user per rolling second. A guest whose roster entry has `selfMute` or `selfDeaf` true never shows a ring.

## What the client renders

A tile in the voice room and a row in the rail per guest: name (never an npub), the guild avatar (initial when empty), a `via Discord` badge, a muted icon for `selfMute` and a deafened icon for `selfDeaf`, a green ring while speaking. While at least one guest is shown, the bridge peer's own participant (presence `bridge:true`, or the roster signer) is hidden from the tiles and the rail so the mix is not shown as a person. Guests leave when the roster no longer lists them.
