# Desktop chat quote replies

A user turn may carry `quote` (`ChatQuote`: the replied-to item's id, author, text snapshot capped at
`QUOTE_MAX`) — set by the hover Reply on a user/reply bubble, staged in ChatPanel's "Replying to"
strip, renderer-only (`components/chat/quote.ts`, no IPC/host change).

**Look (owner-picked, 2026-12-06):** Teams-style — reactions + Reply are one hover card on the
bubble's top-right corner (opacity only at rest, still tabbable); kept picks are bordered neutral pills
*under* the bubble (`.bean-reaction-pick`, no accent fill or underline — bare emoji and the accent
underline were both rejected). The sent quote is a one-line caption *above* the bubble, outside it —
nothing nests inside the bubble. The composer strip sits outside the input box, full width, one line.

**Home ↔ DMs:** the quote block lands in the main log (DM-side Bean reads it); the owner-DM mirror heads
the exchange with a ↩️ block (#1306, see convention-mirror-quote-block). DM-native replies don't show
as quotes on the desktop yet.

- **Reply with text selected (#1865)** quotes only that text, as displayed (`selectedIn`), capped after selecting;
  a selection that shows any text outside the bubble's own (`.bean-md` / `.bean-bubble-text`) quotes the whole message.
- **Context, never the typed text.** `message` stays the user's own words (the host's typed-intent
  checks read it). The current turn sends `quoteBlock()` (core `chatQuoteBlock`) as its own user-role turn right before it
  (Home: a `<turnId>:quote` delta key); once history, `chatTurns` folds the block into that turn.
  Same framing as chatops' `formatRepliedBlock` (information only, every line `> `-prefixed).
- **Never memory evidence:** the `memory: true` transcript leaves the block out.
- Live agents get plain Markdown (`agentQuoted`), no Bean framing.
- **Restore remaps `quote.id`** with the item ids (`restoreItems`); a quote whose message is gone keeps
  its snapshot with `id: ""` (no jump) — a stale id could collide with a new `item-N`.
- **Seeds quote too (#1327):** clicking a Seed in Home stages `from: "seed"` (`seedQuote`: `id: ""`,
  text + evidence `excerpt` together ≤ `QUOTE_MAX`) — never text prefilled into the composer. Shown as
  `🌱 About a seed`, no jump; DM mirror `↩️ About a seed`.
- A staged quote counts as a draft (`ChatPanel` writes `quoteRef` each render → `hasDraft()`/`draftPreview()`),
  so switching away keeps the chat mounted instead of evicting it.
