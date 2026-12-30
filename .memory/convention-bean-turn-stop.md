# Stopping Bean's own chat turn (desktop, #740)

- **Per-mount controller in the host.** `createChatSessions` (`host/src/chat-sessions.ts`) keeps `beanTurns: Map<mountKey, { turnId, ctl }>`,
  set **synchronously** in its `chat()` before any await (a Stop during the loaders still
  lands) and deleted in a `finally` only if it is still that turn. The signal rides
  `buildChatHandler` → `converse({ signal })` (core side: `convention-action-tools.md`).
- **The desktop stops with `roomStop({ chatId, turnId })`** (#1923), from any window that views the chat; `turnId` = `RoomMeta.turn.id`, so a late Stop
  never kills the next turn. `chatStop` is the old RPC, unused by the window, until #1928.
- **Only a Stop ends a shared chat's turn.** A closed or crashed window, a dropped shell and an expired grace leave it running: its answer goes to the room.
  A private chat has nobody else to read it, so its end aborts the turn (`endPrivate`).
- **A `stopped` result skips `captureTurn`** and ends the task bubble with no error. The renderer
  renders it on its own path: receipts, then a `Stopped by you.` status; an attaching PDF is
  unpinned (it may be what hung), an earlier-read PDF stays pinned.
- **Edit & resend after Stop (#1866)** is offered only for words typed to Bean alone, never Try again. Every
  `stopped` result states `actionsRan` true or false; the row warns unless it is exactly `false`, because an
  older remote core leaves it out. Home's log still keeps the stopped message.
- **Esc Esc target order:** the live turn first (banner), else Bean's turn (working row) —
  `ChatSession` computes `StopTarget { key, kind, stopping }`. The arm stores the target's `key`
  and is *derived* (`escArmedKey === stopTarget.key`), not reset by a `useEffect`: Preact runs
  effects after paint, so an effect-based disarm raced the next keypress and wiped a fresh arm.
