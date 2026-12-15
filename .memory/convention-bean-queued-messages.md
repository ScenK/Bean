# Messages typed while Bean answers queue renderer-only (#1435)

In Bean mode, Enter/Send while Bean's turn runs posts the message as a "Not read yet" bubble (the
agent-mode `pending` look) and queues it in `ChatSession`'s `typedQueueRef`. It replaced #493's
keep-the-draft rule; agent mode is unchanged.

- **Never in `items`.** Queued messages render as rows appended to ChatPanel's `items` prop only
  (`queuedRow`), so no save, model history, main-log delta or handoff holds one before it is sent.
  Don't move them into `items` "for simplicity" — every reader would then need a filter.
- **Order:** internal turns (`queuedSendsRef`, delegate results) drain first; typed ones go out one
  per settled turn, and only after a turn that succeeded (`lastTurnOkRef`). A failure, Stop or
  unreachable core returns them all to the composer through `refill` (above the newer draft); one
  whose images/quote don't fit stays as a plain bubble with a "Not sent" error row.
- `/` commands and agent switches mid-turn are not queued: the draft stays with a hint keyed to the
  running turn's stop key (derived, no reset effect). Window close asks while anything is queued
  (`ChatTasks.queued`).
