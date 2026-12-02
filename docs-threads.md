# Member threads (v1)

Single source for Zellous, the Discord bridge and any other reader. Code: `src/channel-threads.js`, used by `src/channels.js`.

A channel list (kind 30078, d `zellous-channels:<serverId>`) is signed by the server owner only. The owner's own threads stay in that list, now with `createdBy` and `createdAt`. A thread started by anyone else is its own event.

## Thread record

- kind 30078, tags `["d", "zellous-thread:<serverId>:<threadId>"]` and `["t", "zellous-thread:<serverId>"]`.
- content `{"id", "name", "parentChannelId", "createdAt"}`.
- `threadId` is `th-<first 16 hex of the author pubkey>-<4 to 16 of a-z0-9>`. A reader drops a record whose id does not carry its signer's prefix, so nobody can claim another channel's or another author's id.

## Change record

- kind 30078, tags `["d", "zellous-thread-mod:<serverId>:<threadId>"]` and the same `t` tag.
- content `{"id", "removed", "name"}`; `name` empty means no rename.
- Honoured only from the thread's author, the server owner or an admin. `removed: true` from any of them hides the thread; among renames the newest wins.
- The owner renaming or editing a member thread copies it into the channel list; the list entry then wins, and a removal record still hides it.

## Reader rules

Show a member thread only when its parent is in the owner's channel list, is not itself a thread and is of type `text` or `threaded` (the owner and admins may thread any channel), and the author is not banned. At most 25 per author and 200 per server, newest first. Messages use the ordinary channel scheme: kind 42 with the `e` tag `sha256(serverId + ":" + threadId)`.

One subscription: `{"kinds":[30078], "#t":["zellous-thread:<serverId>"]}`.
