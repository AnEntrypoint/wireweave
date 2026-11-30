# Soundboard and radio event schema (v1)

All events are kind 30078 (replaceable per pubkey and d). `serverId` is the server id as used in `zellous-roles:<serverId>`; `roomId` is `deriveRoomId(serverId, channelName)` (the string `zellous` plus 16 hex characters, one per voice channel, so a radio event is per channel).

| d tag | signer | content |
|---|---|---|
| `zellous-soundboard:<serverId>` | any member, one event per member | `{v:1, clips:[{id, name, url, sha256, bytes, durMs, order, allow}]}` |
| `zellous-soundboard-hide:<serverId>` | server owner or an admin (the creator is the first segment of serverId; admins from `zellous-roles:<serverId>`) | `{v:1, hidden:["<authorPubkey>:<clipId>", ...]}` |
| `zellous-sound:<roomId>` | the player | `{v:1, id, author, sha}` (older `{id}` events have no author or sha and are ignored by new clients) |
| `zellous-radio:<roomId>` | server owner or an admin | `{v:1, on, url, name, volume}` plus tag `["s", "<serverId>"]` |

Clip rules: `id` matches `[A-Za-z0-9_-]{1,40}`, `name` at most 32 characters, `url` http(s) to a Blossom blob, `sha256` is the blob's hex SHA-256 and receivers reject bytes that do not hash to it, `bytes` at most 1048576, `durMs` at most 15000, at most 24 clips per member, `order` ascending is the author's order. `allow` is `"all"`, `"mods"` (moderator and above), `"admins"` (admin and owner) or an array of 64-hex pubkeys; the author may always play their own clip, an admin may always play an array-allowed clip.

Built-in clips use author `builtin`, id `airhorn`, `rimshot`, `applause`, `crickets`, `trombone`, `boom`; their bytes are generated deterministically by `src/soundboard-builtin.js`, so no event or blob exists for them and `allow` is always `all` (an admin can still hide `builtin:<id>`).

A play is valid for a receiver when the clip `author:id` exists on the merged board (or is built-in), its sha matches the play event's `sha`, it is not hidden by an owner/admin hide list, and `player` passes the clip's allow rule using the receiver's view of `zellous-roles:<serverId>`. The sender runs the same check before publishing.

Radio: `url` is the stream address (empty when unset), `volume` is 0..1, `name` is the station label. A radio event whose signer is not the owner or an admin of `serverId` is ignored. Play audio reaches the voice mix as the player's own outgoing audio track.

## Additions (v1, backward compatible)

- Clip field `volume` (0.05..1, default 1 when absent): the sender applies it as gain when the clip enters the voice mix. Reason: per-clip level without re-uploading.
- Mute list: kind 30078, d=`zellous-soundboard-mute:<serverId>`, content `{v:1, muted:["<pubkey>", ...]}`. Signers with moderator rank or above count, and only for targets of lower rank than the signer. A muted member's plays are refused on send and ignored on receive (the bridge should ignore them too). Reason: moderators need to stop one member's plays without removing their clips.
- Rate limits (constants in `soundboard-schema.js`, same on send and receive): one play per sender per 2500 ms (receivers allow 1000 ms of timestamp slack, so a gap under 1500 ms is refused) and at most 6 accepted plays per room in any 10 s window. Reason: anti-spam. A play that fails either rule is not shown and not honoured; the audio still travels on the sender's track, so the bridge should drop that sender's clip audio if it enforces the rule.
- Export file: `{format:"zellous-soundboard", v:1, clips:[{name,url,sha256,bytes,durMs,volume,allow}]}`; an import re-downloads every blob, checks the hash, size and duration, and gives every clip a new id.
