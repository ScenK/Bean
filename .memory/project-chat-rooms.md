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
