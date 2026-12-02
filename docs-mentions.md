# Mentions in channel messages (v1)

Single source for Zellous, the Discord bridge and any other reader or writer. Code: `src/mentions.js` (exported as `mentions`), `src/chat.js` (`send` and `editMessage` take `mentions`, messages carry `mentions`).

## What a writer puts in the kind 42 event

- The text contains `@` followed by the full display name, spaces and punctuation included, for example `@long dong, hello`. No brackets, no quoting, no `nostr:` form.
- One tag per mentioned person: `["p", <hex pubkey>, "", "mention", <name exactly as written after the @>]`. At most 20. The fifth element is required: several Discord users share one bridge pubkey, so the name tells them apart.
- A `p` tag without the `mention` marker is not a mention.

## What a reader does

1. Collect candidate names: the names in the event's mention tags, then the names it knows (server nickname, kind 0 name, fallback, bridged `zdb-name`).
2. At every `@` that starts the text or follows white space, a bracket, a quote or a markdown marker, take the longest candidate that matches case-insensitively and ends at a name boundary: end of text, or a character that is not a letter, digit or underscore, where `-` and `.` followed by a letter or digit do not end a name.
3. A matched name that came from a tag refers to the tagged pubkey only. Otherwise it refers to every pubkey known under that name.

`findMentions(text, people, tagged)`, `mentionsPubkey(text, pubkey, people, tagged)`, `resolveMentions(text, people, picked)`, `buildMentionTags(mentions)` and `mentionTagsOf(tags)` implement this.

## For the Discord bridge

- Zellous to Discord: for every mention tag, replace `@<name>` in the text (longest name first, same boundary rule) with `<@discordId>` when the pair (pubkey, name) belongs to a Discord user: a tag naming the bridge pubkey with a bridged user's name is that Discord user. Put only those ids in `allowed_mentions.users`. A one word alias regex cannot match names with spaces.
- Discord to Zellous: write `@<Discord display name>` in the text, and add the mention tag when the Discord user is linked to a Zellous pubkey (or, for another bridged Discord user, the bridge pubkey with that display name).
