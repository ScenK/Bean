# chatops memory

Teams/Discord bots remember on an explicit ask anywhere, automatically in DMs (#462, private),
and from un-addressed channel/thread chatter (#463, household-shared).

- **Channel capture** (`chatops/ambient-capture.ts`, fed by `bot.onAmbient`'s `AmbientLine` at both
  surfaces' ambient call sites — independent of `chatty`): buffers per conversation and writes one
  episode after 10 min of silence / 60 min max (an addressed turn ends it at once) — see
  [project-episode-memory](project-episode-memory.md). Every line is shown to the model with its
  speaker (`(owner)` / `(bot)` marked); a bots-only batch makes no model call. The conversation's
  last 10 lines from earlier batches (≤1 h before) ride along as context. Text is Bean's own
  sentence naming who said what — no `Name:` prefix, no role gate on whose line counts. Saved
  shared (`subject_id` NULL) and recalled only in that conversation and on the owner's surfaces.
  `memory on|off|status` (`chatops_chatty.memory_off`, missing row = on; on/off = `channelMemory`,
  admin; channel scope) and `autoMemory` are re-checked right before the insert. Receipt: 🧠 on the
  first cited line (best-effort; Teams via the preview `reactions.add(…, "1f9e0_brain")` on the
  ingress-captured service URL, 5 s bound, no retry, fail-open — `brainReactor` in `teams-transport.ts`); the first save per scope posts
  `MEMORY_NOTICE` once. Daily cap 200 calls / 60 saves per scope is in-process.
  Each row records its source (#649): `source_id` = `<chatter.surface>:<scopeId>`, `source_title`
  = the adapter's `AmbientLine.place.title` (its catalog `placeOf`; Teams' `capturePlace` adds a
  short id to an unnamed chat), one line ≤80 chars. Never from the model's tool args.
  The stored title is a capture-time snapshot; Persona's list (`buildMemoryHandlers().list`)
  shows the destination's current name instead (Settings alias, else platform name) when one exists.

- **DM auto-capture** (`makeDmEpisodes` in `chatops/dm-episodes.ts`, #1213): each DM turn joins a
  per-(conversation, speaker) episode written after a 10-min lull (60 min max) or at `/new` — see
  [project-episode-memory](project-episode-memory.md). Only the speaker's `typedText` is citable
  (never the audio transcript). Gated by `can(role, "memory")` (so guests, even with
  `allowGuestDms`, never capture), a non-failed turn and `autoMemory`. A `remember` /
  `forget_memory` turn rides as context only, and what it forgot is passed as already known (a
  "forget that I live in X" turn must not re-save X). Rows are saved with `subjectId` = speaker
  (always private) and **no receipt at all** (the old "Got it, <name> — I'll remember that…" line
  is gone; explicit remember/forget replies stay). Episodes run on one serialized chain;
  `onMessage` never awaits them.
- **Live steering capture (#861):** the owner's typed text steered into a live session is scoped
  by the adapter's `direct` flag: a DM joins the owner's DM episode (private to the owner,
  categorized; the agent's last result rides as context); a channel/thread goes through `AmbientCapture.steer` (shared, no category, shared-row
  dedupe, `source_id` = `<surface>:<scopeId>` — the parent channel for a thread — and `source_title`
  from `msg.channelName`), under that scope's `memory off` (re-checked before the insert) and the
  same daily caps as channel capture, on the same chain. No `scopeId` (Teams' targeted personal
  chat) or no chatter = no capture. **No receipt card or notice either way** — it would interrupt
  the agent's thread; the row shows up in the daily digest. Explicit `remember` keeps its receipt.
  A co-driver's steering is never captured. The session's previous steer (anyone's) and the agent's last turn
  result (its last 2000 chars) ride before it as non-citable turns (#857, `liveTurns` in `bot.ts`),
  so an answer to the agent's question gets a `context`. Tagged with the session's run id and
  dropped on end — an earlier session's turns never reach a new session's capture.
- Config `autoMemory` gates DM capture only (explicit tools stay on): `deps.autoMemoryEnabled`,
  which core `sharedBotDeps` (`chatops/bot-deps.ts`) wires to a per-turn `loadConfig` re-read (unreadable = off), so a Settings
  toggle applies without restarting the bot.

- `bot.ts` builds `makeMemoryTools()` (core `memory/tools.ts`) per converse turn with
  `latestUserText: msg.text` — the addressed person's own typed text is the only citable source.
  The chat-skill follow-up hop reuses `converseBase` *without* these tools (its latest text is a
  composed prompt, not the user's words).
- Both tools are intent-gated in code (`makeMemoryTools`, #570): always offered (byte-stable tool
  list), but `run()` refuses before any mutation unless a classifier call — fixed prompt + the
  typed text only, strict `{remember, forget}` booleans, one memoized call per turn — says yes.
  So injected page/delegate/history text can't save or delete, in any language. Don't bring
  back regex gates (they missed "忘掉这个", "forget it").
- Scope (#281, [safety-per-speaker-memory](safety-per-speaker-memory.md)): a DM saves private to
  the speaker, a channel to the household.
- `remember` saves directly with no card at all: the model's reply is the receipt; forgetting
  goes through `forget_memory` in chat. The retired `rememberedCard` had a **Forget** button;
  its handler stays so cards already in chat history still work. The button carries the memory id in the generic `proposalId` slot
  (`bean:forget-memory:<uuid>` on Discord, ~55 of 100 custom_id chars); delete is idempotent, so
  no proposal store — a second tap says "Already forgotten."
- The retired card's **private** variant also had **Share with everyone** (`bean:share-memory:<uuid>` / Teams
  `beanAction: "share-memory"`), gated `needs("memory")` before the store is touched. Author-only
  (SQL `AND subject_id = actor`, owner included), same no-proposal-store shape: 0 rows changed →
  "Nothing changed — already shared or forgotten." with no fact text; the success reply quotes the
  stored row, never the card payload. The model gets no share tool — a private `remember` result
  just tells it to point at the button when the fact updates a household one.
- `forget_memory(ids)` is the text-command equivalent; ids come from the `[id]`-tagged recall
  block in `converse()`. `deleteMemories` returns the ids SQL actually deleted (`RETURNING id`),
  so `forgotten` and the tool result name only those rows, never the requested ones.
- `ConversationStore` (`chatops/conversation.ts`) is `bean.db`-backed (`chatops_turns`); `bot.ts`
  fires `maybeCompact()` after every reply — above 60 raw turns the oldest 40 become one
  `role: "system"` summary. Silent/automatic (pure efficiency, not a memory decision).
- `IncomingMessage.typedText`: Discord appends audio transcripts to `text`; a clip may be a third
  party's recording, so the adapter passes the typed part separately and only it feeds the tools.
- No chatops consolidation card anymore (deleted in #177) — see project-bean-memory.md.
