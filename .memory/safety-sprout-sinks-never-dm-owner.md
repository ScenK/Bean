# Sprout sinks never DM the owner directly (#1221)

Owner-directed sprout delivery goes **only** through `feedBrain` (Pulse → Home + reachable owner
DMs). Chat sinks post to others: a non-DM `channel`/`alias`, or a Discord household member's `user`.
Every old backdoor is closed in four layers — keep all four:

1. **Policy** — core `sinkPolicyProblems`/`chatSinkProblem` (`routine-store.ts`, injected
   `ownerIds`/`recipients`/`destinations`) flag `sinks.home`, a targetless `{ transport }`,
   `user` = an owner id (or a non-member when `recipients` is given), an `alias` naming a `kind: "dm"`
   row (`resolveSinkAlias` refuses those too — `propose_send` doesn't use it and keeps DMs), and a raw
   `channel` matching a known DM row. `describeRoutineError` stays **shape-only** and nothing folds
   (`foldOwnerDmSinks` is deleted): a legacy file still loads, untouched.
2. **Save** — chat drafts (`chatRoutineProblem`, bots pass `ownerIds`) and user-facing desktop saves
   (`sinkSaveProblem` in host `saveKnownSinks`: refused until repaired — the one exception is
   switching an on legacy sprout off with only the problems it already had). Internal lifecycle writes (scheduler endings/expiry,
   `nameRaw`, enable-watch seeding) call `saveRoutine` directly and must stay unblocked.
3. **Delivery** — `deliverDigest` skips refused sinks; `sinkProblems` records why (run goes
   needs-attention) and feeds `RoutineStateView.sinkProblems` → **Needs fixing** with removable rows in
   the editor (`cleanChatSinks` no longer strips `home`). Valid chat-sink enqueues carry
   `sproutSink: true`.
4. **Drain** — Discord/Teams refuse a `sproutSink` message to no target, the owner, a non-member, or
   a DM (`ChannelType.DM` / `isDirect`) — logged and dropped, never retried. Unmarked messages
   (`propose_send`, Pulse copies, dispatch/system notices) are never refused there.

Bot `recipients` exclude the owner (Discord `sinkMembers`; Teams `[]`). Headless `bean-core` passes
no `notify` to the routine host: a `sinks.notify` is a phone push (#1979), or `NOTIFY_SKIPPED` is recorded, instead
of riding `ownerNotices` (reminders, alarms and missed notices still use it).
