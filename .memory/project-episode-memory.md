# Episode memory: Bean writes memory per conversation, in its own words

Owner decision (2026-11-18): **experience outranks code-level gating** for memory. The old
design saved one quoted sentence per fact, checked word-by-word against what the owner typed; the
store filled with fragments ("Done.", "OK", "60 minutes should be fine") and could not hold what
matters — a correction turned into a rule, or a plan agreed across two speakers. Don't bring the
quote/`backedBy` validation, `ABOUT_BEAN`, the rule-shaped reject, or per-turn capture back
without asking.

- **Unit = an episode.** `synthesizeEpisode()` (`core/src/memory/extract.ts`) makes one model call
  over a numbered conversation — every speaker, agent output included; lines above `--- new ---`
  were reviewed before and are context. The model writes each memory as one self-contained
  sentence (who proposed, who agreed, absolute dates). The bar is one question: would it change
  how Bean helps next week, in another conversation? Most episodes yield nothing.
- **Triggers.** Desktop: `EPISODE_IDLE_MS` (10 min) after the chat's last turn
  (`chat-sessions.ts` timer → `memory.rememberIdle`; silent since #1214 — the receipt is Persona's
  "Just remembered · Undo"), or sooner at a switch-away / close / quit (`rememberOnClose`, which waits for an idle
  episode in flight). Covered turn ids ride later as context, so nothing is written twice.
  Channels and group chats: `ambient-capture.ts`, 10 min idle / 60 min max / an addressed turn.
  `BEAN_EPISODE_IDLE_MS` overrides the desktop wait (e2e uses it).
  A core-owned room (off until #1891) has its own triggers and a saved cursor: [project-chat-rooms](project-chat-rooms.md).
- **Chatops DMs: silent lull episodes (#1213)** (`chatops/dm-episodes.ts`): one buffer per
  (DM, speaker), 10 min idle / 60 min max, or `/new` (both branches, owner main included). No
  receipt line any more — it was the only reason DMs ran per turn (Teams' turn context dies when
  `onMessage` returns), so `onMessage` never waits for capture. Buffered: the speaker's typed line
  + Bean's reply (DM live steering: the agent's last result + the steer); the last 10 lines of the
  previous hour ride as non-citable context; the shared `main` log is never re-read as citable.
  A turn that used `remember`/`forget_memory` rides as context, prefixed `[context only — …]` so
  the model doesn't cite it. A forget (the tool's `forget` dep or the legacy Forget button) calls
  `forgot()` *before* the delete, for the actor and each deleted row's `subjectId`: it drops their episodes already queued or in flight (a
  detached episode can't learn of it in time) and adds the texts to the buffered episode's
  already-known list (as desktop `w.forgotten`). Don't move it after the delete or after `converse()`
  — a queued episode writes the fact back while the reply is awaited. `autoMemory` is checked when a turn is
  buffered, before the model call and before the insert.
- **Seed/reminder exclusion (#1213):** a successful `set_reminder` / `plant_seed` adds a Bean line
  (`[reminder set for …: …]`, `[seed planted: …]`) to the episode; `EPISODE_INSTRUCTIONS` never
  saves reminders, todos, ticket/test follow-ups, same-day tasks or anything those lines track, and
  keeps `kind: "plan"` for standalone multi-day commitments nothing else tracks. A refused tool
  call adds no line. Desktop (#1214): `buildChatHandler` wraps `set_reminder` / `plant_seed` per turn
  and hands the same lines to `chat-sessions.ts`'s episode transcript (recognized by the tools'
  success strings — change those and the chat.test pin fails); the renderer's close transcript
  doesn't carry them (that catch-up relies on Bean's reply + the prompt rule).
- **What code still checks** (`validateCandidate`): non-empty, one line, ≤600 chars, a known
  project, a future `expires`; a recognizable credential prefix is redacted in place;
  override-shaped text (ignore previous…, bypass confirmation, system prompt) is refused. The real
  safeguards are elsewhere and invisible: recall is framed data with no authority
  ([safety-saved-text-never-system](safety-saved-text-never-system.md)), scope is filtered in SQL,
  incognito / `memory off` / `autoMemory` are re-checked right before the insert, every save has
  an Undo or a Forget.
- **The bar is a human assistant's notebook, not task utility** (owner decision 2026-11-22, after
  reading the first 54 rows): design decisions ("last time you decided…") and moments that
  mattered ("glad Bean closed its 100th ticket") are kept on purpose. Storing more costs little —
  recall injects only the top 30 plus the pinned `You` rows. Refined by #1230 (2026-12-01): the
  line is design vs. implementation — product/workflow/team decisions and cross-task preferences
  stay; temporary code/PR mechanics whose source of truth is code, git or repo docs (UI copy
  tweaks, timeout values, one ticket's breakdown, debugging checks, what an agent just changed)
  are left out unless explicitly asked for. One rule in `EPISODE_INSTRUCTIONS` for every surface
  (no steering-only fork). Dream applies the same bar to legacy rows (and may drop a misfiled
  `{moment}`, never a genuine decision for age); a rule edit bumps `DREAM_POLICY_VERSION` so old
  stores get one re-review (see project-bean-memory). The real costs are staleness and
  retrieval, handled by `kind` below.
- **`kind`** (nullable; `MEMORY_KINDS` = preference / decision / moment / plan; NULL = a plain
  fact and every older row): the model picks it. Recall labels a decision `[decision] …` and a moment
  `[moment] …` with no date of their own — the line's one date is the `(saved …)` suffix, the
  day Bean recorded it (no event date is stored; #1059: a second date made the model say
  "decided on <saved date>"). The header says to report "as of <saved date>", never "decided
  on" unless the text states the date; extract writes a stated earlier date into the text, and
  dream keeps it through rewrites. Dream merges within one kind only,
  drops an earlier decision a later one replaces, never drops a moment, and refuses a merge
  longer than `MEMORY_TEXT_MAX` (600) — a refused merge leaves its rows as they were. The prompt
  keeps a decision tied to what it was about ("For Bean triage, Scen chose…"); only a correction
  of how Bean worked is generalized into a rule. `category` is a topic label, never "fact".
- **`expires_at`** (nullable): the model sets it for a plan, appointment or deadline. Scoped
  reads filter it in SQL, desktop recall in `selectRelevantMemories`; recall shows
  `(relevant until …)`. `purgeExpiredMemories` deletes rows two weeks past it (called by
  `maybeDream`). Dream never merges a dated row — `memories_history` doesn't carry the column.
- **`evidence`** (nullable, ≤300 chars): a snapshot of the lines the model cited. Provenance for
  debugging a wrong memory; never a gate, never shown at recall, not in Persona yet.
- **Channel rows stay in their channel.** A row with `source_id` is recalled in that conversation
  (`loadMemories(file, subject, { source })`) and on the owner's own surfaces (`allSources`:
  desktop, owner DM, routines, dream) — not in another channel, a member's DM, or a chime-in
  elsewhere. An owner's "OK" to a colleague must not resurface in someone else's DM.
- **Not done yet:** addressed channel turns and Bean's own replies aren't part of a channel
  episode (only un-addressed lines are buffered); the channel buffer, the DM buffer and the
  desktop idle timer are in memory, so a restart inside the 10 minutes loses that episode
  (accepted; desktop close still catches up; bots exit on SIGTERM without flushing); `context`
  labels are no longer written (old rows keep theirs).
