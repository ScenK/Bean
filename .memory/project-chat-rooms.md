# Core-owned chat rooms (epic #1871)

`ChatRoomStore` (`packages/host/src/chat-rooms.ts`, #1884) holds one live transcript per open chat and is the only writer
of its `desktop_chats` row. **Off in production** until the cutover (#1891): no shell sets `HostDeps.chatRooms`, so the
renderer's `chatThreadSave` stays the single writer. Never run both on one chat.

- **Saves never insert twice.** `createDesktopChat` for a new chat's first save, then `updateDesktopChat` only: 0 rows = the
  chat was deleted or went off the record, so the room closes. Don't use the `saveDesktopChat` upsert here.
- **Opening isn't a change.** `hydrateTranscript` recovers cards like `restoreItems` (both run `normalizeForSave`) but keeps
  ids and `source`; the recovered form is the save baseline. A corrupt row opens `unreadable` and is never written.
- **The lease check ignores expiry** (`withSchedulerLease`, unlike coordination-store's `holdsLease`): it runs in the write's
  own transaction, and a Mac waking from sleep has a lapsed lease that is still its own. Checking expiry
  would turn its rooms read-only for good. So the row alone can't show a loss after failed renewals: `leaseLost()` latches the
  whole store read-only (open and new rooms) until relaunch.
- **Quit order:** the host's `schedulerLease.stop()` closes the rooms first; their last saves need the lease.
- A failed save isn't retried on a timer: the next change, `flush` or eviction tries again (`saveError` says why).
- `apply` is synchronous and host-internal: never give it an IPC channel or a remote op.

**Clients read a room (#1885)** through `buildRoomHandlers` (`subscribe` / `loadOlder` / `unsubscribe`); wire types and guards are in
`contract.ts`, rows / diffs / pages in `room-wire.ts`. No IPC channel or remote op until #1890.

- **A rev is what clients were told**, not one `apply`: `publish()` diffs the rows and meta against the last told state, so streamed output
  shares one rev per `ROOM_PUSH_MS`. Any new room state a client can see must end in `publish()` (or `flush()`).
- **Rows go out by an allowlist per kind** (`WIRE_FIELDS`): a new `ChatItem` field is invisible until listed there. Never list bytes.
- **The ring** holds 256 revs and at most a frame's worth of bytes: what it lost is a snapshot (subscribe) or `reset: true` (push).
  Room pushes aren't in the attachment's replay buffer; a client that sees a gap subscribes again.
- **`rowChanges` puts before it removes**: a reply goes after the working line it replaces, or a client holding only the tail would drop it.
- A `summary` row is on the wire (the renderer still builds model history until #1873) but uncounted, never drawn, no `fallbackText`.
- A room lets go only at its last viewer's leave (`evict` refuses while work, a pending card, a viewer or unsaved text holds it): one whose
  work ends with no viewer stays open in memory until it is next viewed and left.
