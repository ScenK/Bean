# Messages typed while Bean answers wait in the core (#1435, #1923)

Enter/Send while Bean's turn runs posts the message as a "Not read yet" bubble. The core holds the queue (`room-turns.ts`, in
memory; `RoomMeta.queue`), so every window shows it and a reload or a closed window doesn't lose it. The window's side is
`bean-sends.ts` (`useBeanSends`). Agent mode is unchanged.

- **Never in `items`.** Queued messages render as rows appended to ChatPanel's `items` prop only (`queuedRow`), so no save, model
  history or handoff holds one before it is sent. The saved chat never has one either.
- **Order and stops are the core's** ([project-chat-rooms](project-chat-rooms.md)): one per settled turn, only after one that went well; after a
  failure, Stop or a 🕶 switch the rest are `unsent`.
- **Only the page that sent a message pulls it back**, and only once `roomQueue … cancel` answered `ok`: it alone has the pictures, and words both in
  the composer and in the queue would be sent twice. Whatever doesn't fit beside the draft (images, a second quote) waits as "Not sent" and comes
  back after the next send. What is on its way back counts as taken (`fitting`), or two quotes land in one draft.
- **Any other page** (reloaded, another device) shows `Not sent · Send again · Edit · Remove`; no Edit when the pictures aren't there.
- **A send whose answer the connection took is "Checking…"** until the room is viewed again: there = the core has it, absent = back to the composer.
  The same goes for a lost answer to Edit or a pull-back. Never resend by itself. Sent again by the user it is a new message with a new id (`crypto.randomUUID()`; the wire refuses `newId()`'s).
- **A Stop before the core was asked** (a document or note link still on its way) takes the message back here; the core knows no such turn yet.
- `/` commands and agent switches mid-turn are not queued: the draft stays with a hint keyed to the running turn (derived, no reset effect).
- **Closing never drops a shared chat's queue.** Only a private chat's goes with it (and is asked about, `ChatTasks.queued`), and a confirmed
  "Stop & switch" out of a chat cancels it. Cmd+W still hides the window while anything waits (`hasWork`, #1439).
