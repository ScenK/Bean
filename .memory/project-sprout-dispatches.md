# Sprout dispatches (persisted origin, #919)

A sprout run started from a conversation is a row in `bean.db`'s `sprout_dispatches`
(`core/src/dispatch-store.ts`): surface, conversation (chatops channel, NULL = owner DM; desktop =
chat thread id), actor, sprout, optional todo id, run ids, terminal status, brief, delivery state.

- **Written only by the scheduler-lease holder.** `answerRoutineTrigger` refuses a run with
  `standby` when `held()` is false: the holder's `routine-wiring.ts` `start()` closes every open
  row as `interrupted` first thing (before any await), so a standby's row would be falsely
  interrupted. Nothing is ever re-run. Exception: a todo-linked row inserted **in one transaction
  with its pending todo** (`queueTodoDispatch`) — start keeps those — so any process (a bot, a
  standby desktop) may write one.
- **Run-linked rows** (`todo_id` NULL) close at the trigger's `done` (`withDispatch`, which asks
  the scheduler for the run's brief); a brief is kept only when the trigger admitted exactly one
  run. **Todo-linked rows** close only in `updateTodoStatus`, in the same transaction as the todo,
  with that todo's own result, whichever run took it — `closeDispatch` skips them; at start they
  survive while their todo is still `pending`.
- **Delivery = holder-only sweep** (`deliverDispatches`): claim (`claimed_at`) → hand off → mark
  `delivered_at`; false/throw releases the claim. A crash mid-hand-off leaves the claim, which the
  next holder's start releases (so `deliver` must be idempotent per job id). Chatops hand-off is
  `enqueueDispatchNotice`: outbox message id = job id (a repeat rewrites the still-queued file; a
  `.sending` one is skipped); one already sent can repeat — the outbox's own at-least-once.
  Runs at start, after every run's digest, and at each dispatch's end.
- **Desktop chats (#921, run by the core since #1927).** A sprout or todo card's tap is `roomCard` (`confirm` / `queue` / `force`):
  the card is saved as `sending` + `actedBy` before the scheduler is asked, then `running` with its job id (`admit`). `conversation` = the chat's id.
  The old ops (`chatSproutRun`, `chatTodoDispatch`) go in #1928 and share `runSprout` / `handTodo` and `cardEnds`. No Stop on the card.
- **A result reaches its chat with no window open (#1927).** `deliverSprout` (`room-adapters.ts`) opens the chat's room, settles the card and
  owes Bean the outcome turn. It answers `true` only once that turn's row `outcome:<jobId>` is **saved**: the row says whether the chat was told,
  never the card, so a crash between the two still tells it once. Deleted or unreadable chat = logged and `true` (terminal); moved to Discord = stays
  owed and isn't opened; a tap on the same sprout with no answer yet = wait for it.
- **Never sweep again just because `deliverSprout` said `false`**: it would spin. `recheck` runs one `setImmediate` later (the claim is
  released by then), only for a chat in `owedJobs`, and only when something changed: its row was saved (so also after saves that failed), a turn's row went
  in, a card's work ended, it was linked back.
- **An off-the-record chat hands no task to a sprout**: the queue is saved. The host refuses, and the card says so (`OFF_RECORD_TODO`). Its sprout runs keep no brief.
- **A queued todo takes only `force`**, on a hold that can be forced, under the job id its card has; the host checks that id's chat, sprout and state.
- `keep_brief = 0` (incognito desktop chat) → `brief` stays NULL. Delivered rows are pruned after
  30 days at start.
- **The chatops notice is chat context (#920).** `enqueueDispatchNotice` posts the finish line +
  brief (`displayBody`) and saves `dispatchContext` — the brief fenced as run output — with
  `context: true`, like every sprout digest. The bot appends to the conversation key
  at delivery, so a `/new` mid-run lands it in the fresh history.
- **Sink skip.** A triggered run carries its chat origin (`RunOpts.origin`) to `deliverDigest`,
  which drops chat sinks that resolve to it (`sameChatTarget`: transport + resolved conversation;
  no channel on both = owner DM, except a Discord `user` sink). A run that took todos
  (`RoutineRunResult.todoIds`) instead skips only conversations every one of its todos was
  dispatched from (`todoDispatchOrigins`) — so a drain started from a card still reaches its sinks.
  The saved sprout is never changed.
- **Todo cards: Run now / Queue (#923).** Both actions queue via `queueTodoDispatch` (todo + its
  dispatch row; Run now at the front, lowest `ord`). Run now then asks the holder's
  `scheduler.runTodo(name, todoId)`: a free slot runs exactly that todo (`claimTodoById`, a
  `worker` with one claim and no post-run poll/drain) → `started`; every slot busy → `next` (it's at
  the front, so the running drain/worker claims it; an in-memory `waiting` list runs it on the next
  freed slot if the busy run was itself an exact one). Never interrupts. Bots send only the job id
  (`routine-trigger` action `todo`, `job`), never the task text; `answerTodoRun` reads the row.
  Run now is owner-only (`cardActionNeeds("run-todo")` = owner, re-checked before the claim).
  A member's DM queues **without** a row (no member-DM destination). Cancel/delete of a pending
  todo deletes its open row (else a restart would report it "interrupted"). Desktop: the todo card
  keeps `jobId` and settles like a sprout card.
- **`background_work` (#924).** Read-only action tool (core `background-work.ts`): live run slots
  (scheduler `runningNames`/`runningCount`, lease holder only — else `"unknown"`), open todo counts,
  this conversation's dispatch rows (`conversationDispatches`; unset conversation = the owner DM)
  with state/queue position/brief, each sprout's last run. A spawned bot gets the live counts over
  the IPC slot (`routine-running` → `routine-running-result`, request id only; no answer in 5s =
  unknown). Same gate as `list_todos`; a non-owner sees only `myTodos` + jobs they tapped or queued
  (never counts across people, last results or anyone else's text), and a member DM reads no rows.
  Desktop: owner view, rows of the chat's pinned thread + threads it dispatched from.
- **A failure gets one diagnosis turn (#1136).** `OutboxMessage.diagnose` is set at enqueue (dispatch
  notice with status failed/needs-attention; a chat sink's digest unless ok, stopped or a member-DM
  `user` sink — Home phone copies never). After delivering it (and saving it as context) the bot calls
  `bot.onSproutFailure` in the background: the owner as actor (no owner set = no turn), deduped by
  delivery id, `read_sprout` plus only that sprout's Run now / `propose_skill` / `propose_routine`
  (no delegate), one reply + at most one card. Discord sends both as replies to the notice; Teams posts
  into the notice's reply chain (`deliveredAppend`'s key). Never a rerun without a tap. Desktop: the
  sprout loopback asks `sproutFailureAsk` (core `prompt.ts`) instead of "briefly summarize".
