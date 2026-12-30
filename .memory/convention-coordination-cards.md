# Owner cards for signals, group pauses and runs past a hold (#1673)

`propose_signal` / `propose_group_pause` → `createCoordinationCards` (core `coordination-cards.ts`) → one tap.

- **Who is offered them:** the desktop chat and the owner's own DM. Never a shared channel, a desk chat linked to
  a thread, a member, a sprout step, or a remote shell that didn't announce `coordinationCards`. The specs are
  static: no live key or group in them (prompt cache, and it would leak).
- **The store decides, not the card.** A proposal is bound to its chat (mount, or conversation + person), the row's
  `version` and the effects the card listed. The tap re-reads both; if either moved, nothing is written and a new
  card comes back ("This changed — here's the new version"). Confirm and Cancel each use it up; Cancel travels as
  `{ cancel: id }` on the same op. In memory only: a card from before a restart can't be answered.
- **`force` is frozen when the card is made** from the hold it showed. A sprout that becomes held later is refused;
  the desktop card goes back to waiting with *Run anyway*, a bot says it's on hold and the owner asks again. A
  forced tap on a queued todo sends its job id as `force`: that job runs or it's refused, never a match by text.
  `force` always means one task, also when the hold cleared before the tap: the button said "1 task".
- **Shared chats:** cards and replies say only "Blocked — I'll give details in our DM"; `bot.ts` sends the key to
  the owner's DM itself when that sentence is used. Keep the sentence (`BLOCKED_IN_DM`) word for word.
- **Desktop:** a connection lost after the tap is "unknown — check Signals", never offered again. Move a card's
  state with the reducer's `card` steps (`claimCard` is true for one tap only); a bare `setItems` lets a double click through twice.
- Pulse reads blocks over 24 h on its normal pass; a board write must never wake it.

Related: [[convention-signals]], [[convention-sprout-coordination-ui]], [[convention-card-records-in-history]], [[convention-remote-attach]].
