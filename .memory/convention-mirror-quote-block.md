# Mirrored chat text: `mirror` sends + `quoteBlock`

Text Bean posts into a chat on someone else's behalf (the desk echo; the Home ↔ owner-DM mirror
stories after #1185) uses core `quoteBlock(header, text)` / `quoteWithReply(...)`
(`chatops/quote-block.ts`): `> <emoji> **<label>**`, every line `> `-prefixed (never `>>>`, which
swallows the reply), text escaped (inline markdown, `<@id>`/`<at>` markup, line-start block
markers, `@everyone`/`@here` broken by U+200B; URLs untouched so links still work), front-kept to
1,500 chars + "…(full text in Bean)", then a blank line and the reply unquoted. The header
names the speaker (shared channels see it), not "You".

An outbox message with `mirror: true` is delivered silently: Discord sends every chunk with
`SuppressNotifications` + `allowedMentions: { parse: [] }` (`outbox-dm.ts` `mirrorSend`); Teams
already posts plain text with no mention entities, so it needs nothing. Escaping and the send
flags are two separate layers — keep both.

Home → owner DMs (#1186): the host chat handler mirrors a Home turn only when its main-log
`append` returned `true` (a re-sent turn key stores and mirrors nothing): one `mirror: true`
outbox message per transport `sinkRecipients` reaches, header `deskHeader(device)` ("📱 You, on iPhone", "🖥 You, on Mac", "🖥 You, in Bean" when unknown) on typed
turns only (other sources: the reply alone), raw `req.message`, never the log text. No `context`
and no `channel` — the owner DM's history *is* the main log, so `context` would double the row.
Incognito and non-Home chats never mirror; enqueue failures are logged, never fail the turn.

Card outcomes and live finals (#1187) ride the shell's keyed delta / save as `KeyedTurn.display`:
the DM text (a live final in full under `**<agent>**`, a card's record line; none while a card is
`pending`, none on typed turns or Bean's replies — those mirror above). `checkKeyedTurns` keeps it
only as a string ≤ `MAX_DISPLAY_CHARS` (else drops it; the turn still lands); it never reaches the
log. `appendDelta` returns the displays of newly stored turns, so a re-sent key mirrors nothing.

Owner DM → the other owner DM (#1188): header "📱 You, on Discord|Teams", same `mirror: true`, no
`context` / `channel` rule — details in [project-main-conversation-log](project-main-conversation-log.md).

Quotes (#1306): a quoted Home turn's `<turnId>:quote` delta carries `display` = the renderer's
`mirrorQuote` (`↩️ **Replying to <author>**`, platform `quoteBlock` from the node-free
`@bean/core/quote-block`, capped at 300). The host holds that display out of the pre-`converse()`
delta mirror and puts it at the head of the exchange message (`homeMirrorBody`'s `quote`) — never
alone, never on an `error` / `stopped` result. A DM reply-to-message passes `msg.repliedTo` (not
when `unavailable`) to `onOwnerExchange`, which heads the cross-DM mirror with the same block.

Desk → bound Discord thread (#1578): a chat bound to a thread ([project-conversation-bindings](project-conversation-bindings.md))
mirrors what newly lands on the thread's log — the typed exchange under `deskHeader(device, owner)` ("📱 <owner> · from iPhone", also the desk
echo's label, "🖥 <owner> · in Bean" when unknown) and each delta/save `display` — as `{ channel: <thread>, mirror: true, bindingGeneration }`, no `context`. Same
Home rules (keyed = once, quote never alone, failed turns nothing, incognito nothing). Its displays come from the renderer's
`boundDisplay` (`keyedTurns(items, true)`): card lines only — "🖥 Waiting on the desk: <kind "name">" while pending, then
"✅/✖ … (in Bean)"; the title is the card record's catalog name, never card text. The bot (`outbox-channel.ts`) sends it
only while that generation is the thread's active binding (else dropped silently) and reports id-only `mirror-failed`
(10003/50001 on the first try, or give-up — which skips the owner-DM notice) / `mirror-ok` over IPC; the host keeps
`unreachable` per conversation **in memory** (a restart forgets it until the next failure) and pushes `main` to the bound chats.
