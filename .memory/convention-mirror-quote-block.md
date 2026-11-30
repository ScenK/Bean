# Mirrored chat text: `mirror` sends + `quoteBlock`

Text Bean posts into a chat on someone else's behalf (the desk echo; the Home ↔ owner-DM mirror
stories after #1185) uses core `quoteBlock(header, text)` / `quoteWithReply(...)`
(`chatops/quote-block.ts`): `> <emoji> **<label>**`, every line `> `-prefixed (never `>>>`, which
swallows the reply), text escaped (inline markdown, `<@id>`/`<at>` markup, line-start block
markers, `@everyone`/`@here` broken by U+200B; URLs untouched so links still work), front-kept to
1,500 chars + "…(full text on your Mac)", then a blank line and the reply unquoted. The header
names the speaker (shared channels see it), not "You".

An outbox message with `mirror: true` is delivered silently: Discord sends every chunk with
`SuppressNotifications` + `allowedMentions: { parse: [] }` (`outbox-dm.ts` `mirrorSend`); Teams
already posts plain text with no mention entities, so it needs nothing. Escaping and the send
flags are two separate layers — keep both.
