# convention — confirm cards leave a record line in the model's history (#941)

Every confirm-first card (run, delegate, note, note archive, skill, todo, sprout, send, sprout draft,
live session, signal, group pause) is in the model's history as one code-built assistant line,
`[card: <kind> "<name>" — <state>]` (core `card-record.ts`, node-free subpath
`@bean/core/card-record`). Without it a follow-up after a card ("tell me when it's done") re-proposed
the same action, because a tool-only turn leaves no reply text.

- **Desktop:** `chatTurns()` (core `chat-transcript-history.ts`) maps each card item to its line from the item's
  *current* state — not emitted with `memory: true`, and `handoffItems()` never carries them. A
  sprout/todo `done` splits by its settled outcome line (finished / needs attention / failed /
  interrupted / checked / didn't start / unknown) — keep `runEndState` in step with
  `sproutResultLine`/`sproutFinishText` wording.
- **An offer (#1946)** is `starting` from its tap, claimed by the core; a start that fails puts it back to `pending`, so its line does too.
- **`scheduled` (#1762):** a sprout card set for a time. Neither pending nor running, so asking again proposes a new card; the
  run's end is a Home post or a dispatch notice, never this card's.
- **Chatops (`bot.ts` `recordCard`):** one append after each card post and one per authorized
  outcome, before the card edit is awaited; nothing for a tap refused before the claim;
  desk-moved live sessions (`p.id === "desk"`) have no card, so no line. `failed` means the action
  itself failed — once the save/queue/send committed, a failed card edit or receipt post never
  records `failed` (a flag set right after the action). The card follows the
  same flag (#1723): a failed action posts its error, then settles the card as `failed` — no buttons,
  draft text kept, raw error only in the post. `pending` and `expired` come
  only from the open-cards tracker below — a replayed, forged or other-conversation tap records nothing. A refusal before a picked skill
  resolves records no name. A delegate's
  finish record stays the existing `[delegate result]` line; a sprout/todo run's is the dispatch
  notice context (#920).
- **Never in a line:** a signal's key or value, a group's name, note title/body, todo text, send body/destination, instructions, paths,
  result/error text, who tapped — only kind, state and a clipped catalog name.
- Lines are assistant-role (never system, never tool specs — the `propose_sprout_run` sentence that
  explains them is static) and not citable for memory. The synced view shows them as status rows.
- **Expiry (chatops, #1720):** `open-cards.ts` tracks every confirm card, one tracker per bot, memory
  only. Post one with `postConfirmCard`, in the same synchronous step as the store's `add`; its timer
  records `expired` and edits the card in place after 10 minutes, posting nothing. Every successful claim
  (Cancel too) calls `confirmCards.answer` in the same step; an empty claim, or a card that isn't `open`,
  goes to `lateTap` — after the role and conversation checks, before any check that needs the live
  proposal. A redraw asks `rendered` after its last await. A line that's only true while the card is
  open goes where `expiredCard` drops it: Discord's footer or "How it works", an `open-only-…` id on Teams.
- **Late edits on Teams (#1729):** a late Run/Start carries the prompt typed on the card. `lateTap` puts an edited
  one on the expired card in every chat (owner decision, an exception to "late text goes back privately"), or posts it
  when the card can't take it: the edit failed, it already settled, or it shows someone else's late text.
  Cancel, unedited text and a tap from another conversation give nothing back.
- **Deadline (#1722):** the tracker sets it once in `open`; `withDeadline` draws it on the post and every redraw
  (`postConfirmCard`, the draft toggle, Discord's `redrawCard` via `bot.cardDeadline`), never in a builder, so result and
  reminder cards can't show one. A Discord builder must leave ~50 of the embed's 6,000 characters for the field.
- After a bot restart an untapped card stays `pending` with its buttons (known limit): the tracker is
  gone. On Teams a tap gets the restart line and the card isn't touched — the bot can't read what it showed.
- **Discord settles late taps itself (#1721):** `discord/src/late-tap.ts` checks `cardState` for every control
  in `CONFIRM_CONTROLS` before a window opens, a tap is acknowledged or a pick is stored, and rebuilds the
  expired card from the tapped message (so it works after a restart). A new confirm-card control goes on that
  list (a test compares it with the builders); a new on-card redraw goes through `redrawCard`. An edit submit
  that comes too late gives its text back privately.
- **Lead-in (#978):** every card arrives under one sentence of speech. `converse()`'s behavior
  instructions ask for it (not `AGENT_RULES` — that reaches routine steps and briefs too; with no
  chatops, propose_run is excluded since chat skills run in-line there; keyed on `liveSessionHost`
  — the desktop shows a card for it); its proposal returns
  (`card()`) fill `CARD_LEAD` (node-free `@bean/core/card-record`) when the model said nothing.
  Card paths that skip `converse()` add it themselves: desktop `/skill` (`runTerminalSkill`, a
  reply row), chatops `/live-session` and Continue live (`fx.post`). Chatops drops the lead for a
  chat-target run (no card follows) and for an ignored nested card's second hop. A new
  converse-free card path needs the same.
