# Messages typed while Bean answers queue outside the transcript's items (#1435)

In Bean mode, Enter/Send while Bean's turn runs posts the message as a "Not read yet" bubble (the
agent-mode `pending` look) and queues it in `TranscriptState.queue` (`bean` actions, #1880; `ChatSession` reads it as
`typedQueueRef`). The document it was sent with stays in the window (`queuedPdfsRef`, by message id). It replaced #493's
keep-the-draft rule; agent mode is unchanged.

- **Never in `items`.** Queued messages render as rows appended to ChatPanel's `items` prop only
  (`queuedRow`), so no save, model history, main-log delta or handoff holds one before it is sent.
  Don't move them into `items` "for simplicity" — every reader would then need a filter.
- **Order:** internal turns (`queuedSendsRef`, delegate results) drain first; typed ones go out one
  per settled turn, and only after a turn that succeeded (`lastTurnOkRef`). A failure, Stop or
  unreachable core (at settle or at drain) returns them all to the composer through `refill`
  (above the newer draft); one whose images/quote don't fit stays in the queue as `unsent` (a "Not
  sent" bubble, still renderer-only, never drained) and comes back after the next composer send
  (sent or queued). The drain reads the core status synchronously (`coreStatusNow()`, not a hook's
  lagging copy) and lets go of `finally`'s busy hold when the queue emptied before it ran. A
  Stop that loses the race to a finished reply counts as a Stop; toggling Off the record hands
  queued messages back (they were typed under the other setting); a sent one keeps its bubble's id.
- `/` commands and agent switches mid-turn are not queued: the draft stays with a hint keyed to the
  running turn's stop key (derived, no reset effect). Cmd+W hides the window while anything is queued
  (`shouldTuck` via `hasWork`, #1439) and its save never drops the queue; a reviewed close (core switch,
  remote quit) and an incognito leave ask (`ChatTasks.queued`). `stopTasks` and a real close
  (`closeOut(true)`) drop the queue before any await.
