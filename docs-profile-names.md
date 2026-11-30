# Display names: what a Zellous client publishes and shows (v1)

Single source for the Discord bridge and any other reader. Verified against the deployed page by `scripts/ship/name-e2e.mjs` in the zellous repo (fresh identity, real relays). Code: `src/account.js` (`setPublic`, `setServerProfile`, `nickFor`, `accountNameOf`), `src/chat.js` (`resolveProfile`, `_fetchProfile`), `src/auth.js` (`npubShort`).

## Events that carry a name

| Event | Signer | Content | Notes |
|---|---|---|---|
| kind 0 (replaceable, no tags) | the user | JSON object; name fields below, plus optional `about`, `pronouns`, `location`, `website`, `picture`, `accent`, `nip05`, `links`, `banner`, `zbanner`, `birthday`, `moved_to` | the account profile, the same on every server |
| kind 30078, d `zellous-nick:<serverId>` (replaceable per pubkey and d, no other tags) | the user | `{"nick":"<=32 chars","avatar":"<https url or empty>"}` | the per-server nickname and picture; `<serverId>` is the server the nickname applies to |
| kind 42 chat message | the user | the text | carries no name, no name tag and no profile; the reader must resolve the name from the two events above using `event.pubkey`. Only messages from a bridge identity carry `zdb-name`, `zdb-avatar` tags (see docs/notes/voice.md in zellous) |

Name fields in kind 0 (all three are written by one save, `validatePublic`):
- `name`: the display name, 1 to 32 characters after control characters are stripped and the text is trimmed. This is the field clients show.
- `display_name`: always a copy of `name`, written for other Nostr clients. Zellous never reads it.
- `username`: optional, lowercase, 2 to 24 characters of letters, digits, dot, dash, underscore. A handle shown as `@username` on the profile card. Zellous does not use it as the name in chat, voice lists or mentions, and does not enforce that it is unique.

## What the client shows, first match wins (`chat.resolveProfile(pubkey)`)

1. The server nickname: `nick` of the viewer's current-server nick event for that pubkey (non-empty after cleaning). The client looks the nick up for the server the viewer is looking at, so a bridge that mirrors one server should use that server's `serverId`.
2. Kind 0 `name` (not `display_name`, not `username`).
3. The fallback: `npubShort(pubkey)` = the first 8 characters of the npub, `...`, the last 4 (example `npub1nz9...cz42`). This is exactly what shows until the user has published a kind 0 with a name, and while the profile fetch is still in flight (the client shows the fallback at once and replaces it when kind 0 arrives).

A reader that wants to match the client uses: nick (per server) then `name` then `npubShort`. If it wants a friendlier last resort than the fallback it may use `display_name` then `username` before the fallback, which is a deliberate difference from the client.

## When each is published

- A new identity publishes **nothing**: no kind 0 and no nick event, until the user saves. A message from a new identity therefore resolves to the `npubShort` fallback on every reader. Measured on the deployed page: zero kind 0 and zero nick events on four relays six seconds after first load.
- Settings > My account > Display Name or Username, and every other field there (picture, accent, about, links, banner, birthday, NIP-05): one kind 0 is signed and published to every relay in the pool immediately. It always contains the full merged profile, never a single field, with `created_at = max(now, previous kind 0 created_at + 1)`. Measured: visible on all four default relays 1.5 s after the save.
- The older name dialog (`auth.setDisplayName`) now calls the same `setPublic({name})`. Before zellous 5847bc6 it signed a kind 0 containing only `name` and dropped `username`, `display_name` and `picture`; a profile republished that way by an old client has only `name`.
- Settings > server profile (nickname or server picture): one nick event for that server, `created_at` strictly increasing per client, published immediately; an empty nick and avatar clears it (the event stays, with empty values, and readers treat that as no nickname).
- Key migration publishes the old key's kind 0 with `moved_to` added.
- Nothing is stored only in localStorage that readers need: the name lives in the kind 0 and the nick event. (The account's private backup holds the same nickname for sync, it is not a name source for readers.)

## Reader rules

- Take the newest kind 0 per pubkey by `created_at` (relays keep one, but a reader that merges several relays must compare). Ignore a kind 0 whose content is not a JSON object.
- Query kind 0 with `{"kinds":[0],"authors":[...]}` and nicks with `{"kinds":[30078],"#d":["zellous-nick:<serverId>"]}`.
- Escape names before rendering. Names are plain text, up to 32 characters, with no markup.
- Cache the fallback only briefly: a user can save a name at any time and it replaces the fallback.


## Picture (avatar)

- Field: kind 0 `picture` (a string, the same key every Nostr client uses). Zellous reads no other key for the avatar (`banner` and `zbanner` are the profile banner, not the avatar).
- Accepted values (`safeImageUrl`, same on write and read): an `https://` address of at most 1900 characters with no whitespace, quotes, angle brackets, parentheses or backslash; or a `data:image/(png|jpeg|webp|gif|svg+xml);(base64|utf8),...` URL of at most 60000 characters. `http://`, `javascript:` and anything else is dropped and the client shows the initial letter on a coloured circle.
- What the client publishes: choosing a file in Settings > My account > Upload resizes it to 256 by 256 pixels (centre crop, JPEG, at most 200 KB), uploads it to Blossom, reads it back and checks its SHA-256, and only then publishes kind 0 with `picture` set to the hosted `https://` address (about 80 to 90 characters, extension `.jpg` not guaranteed: the host decides). Pasting an `https://` address in the same pane publishes it as typed. "Generate" publishes a generated SVG `data:image/svg+xml` URL (not usable on Discord). A reader that needs a raster image for Discord should use the `picture` only when it starts with `https://` and otherwise use its own default avatar.
- Measured on the deployed page (ledger 329): the kind 0 carrying the hosted picture reached all four default relays.

## Bridged messages (per message, not per key)

A Discord-origin kind 42 carries `["t","zdb-bridge"]`, `["zdb-name","<name, max 64>"]` and optionally `["zdb-avatar","<https image address>"]`. The client takes the name and picture from the tags of each message (`msg.bridgeUser`), so several Discord users signed by one bridge key show under their own names and avatars, and consecutive messages from different Discord users are not merged into one run. A `zdb-avatar` that is not an `https://` image address is ignored (initial letter). The image is preloaded: the initial letter on a coloured circle shows while it loads and stays if it fails to load; there is no empty circle and no npub at any point. The bridge must send the tags on every message.
