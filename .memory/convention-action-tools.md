# Action tools vs propose_run

`converse()` (core) now takes an optional `actions: ActionTool[]` — tools Bean executes
itself in the host (first ones: `set_reminder`/`list_reminders` over
`~/.bean/reminders.json`, built in `host/src/action-tools.ts`). They differ from `propose_run`:

- **propose_run** is confirm-first: it short-circuits out of `converse()` as a
  `proposedRun` and renders as a ProposalCard; the user confirms before anything runs.
- **Action tools** run immediately inside `converse()`'s tool loop (max 3 rounds); the
  result string is fed back to the model, which confirms in text. No IPC/preload change
  needed — they ride the existing `bean:chat` flow. If all 3 rounds go to tool calls (a
  refused `remember` retried each round did this), one closing call with `tools: []` forces
  the text reply — don't drop it, or the turn ends in silence until the user says "continue"

**Chat-target skills** build on this: a skill with `target: chat` frontmatter runs in Bean's
own chat instead of the terminal. `Skill.target` → copied onto `RouteSuggestion.target` by
`converse()` → ChatSession's `confirmProposal` sends the prompt into the same conversation
(the only confirm site; a restored card without `target: chat` stays inert, #1179). The transcript
shows a collapsed `▶ <skill>` label (`ChatItem.display`) while the model gets the full
prompt. `fetch_url` (host `action-tools.ts`, backed by core's pure `extractPageText()`) is the action tool
that lets chat-target skills actually read dropped URLs. Built-in content skills
(`bean`, `generate-skill` in repo `.bean/skills/`) are chat-target;
`builtin-skills.test.ts` enumerates them, so adding a built-in means updating that test.

Tool results use the OpenAI `tool_call_id` protocol: `converse()` preserves the assistant
tool-call turn, appends one `role: "tool"` result per executed action, and
`openai-chat.ts` translates Bean's camelCase internal shape to OpenAI's snake_case API
shape. Reminders fire from a 30s poll (`fireDueReminders`, core `routine-wiring.ts`'s
`startReminderLoop`, started by `createHost` under the scheduler lease). **Desktop Home and every
owner DM are one channel:** an untargeted reminder (set in the desktop chat or the owner's own DM)
fires via core `deliverUntargeted` as the desktop notification plus a DM on each reachable owner DM
(`sinkRecipients`, not gated by the Home-DM check-in toggles); headless, `notification` is already an
owner DM, so it's only the fallback when no DM copy goes out.

**Chatops reminders (#282, Teams #344).** Discord and Teams members+ get `set_reminder`/`list_reminders`/
`cancel_reminder` (`chatops/reminder-tools.ts`); the receipt's Cancel button carries the id.
`Reminder.target` (owner's DM → none, the main channel above; a member's DM → `userId`; channel →
`channelId`) and `setBy` are stamped from the
ingress, never model args; non-owners list/cancel only their own. Targeted reminders go out
via the outbox; a malformed target fails loudly (never the owner's DM). Teams targets are
always `{ transport: "teams", channelId: <full ingress conversation id> }` — its outbox
ignores `userId` (#343). Outside a DM, `list_reminders` shows only this conversation's
reminders (same transport + bare id, `id.split(";")[0]`, so Teams sibling threads match),
and cancel (tool or card) echoes the text only into its own conversation — the owner's
authority is global, its visibility isn't. **Every write goes through `updateReminders`** (in-process chain +
`reminders.json.lock` O_EXCL lock, since the desktop loop and its spawned bot share the file);
`claimDueReminders` marks fired *before* delivery — never go back to bare load/save. New helper capabilities (notes, routines) should follow this
ActionTool shape, keeping IO pure/DI in core.

**Sprout chat steps get only `fetch_url`** (+ the routine host's `save_note`) via host
`routineTools()` (#1237): unattended steps read untrusted pages/feeds/mail, so reminders,
`retrieve_note` and system control stay desktop-chat only. No per-sprout opt-in until a real sprout needs one.

**Desktop `cancel_reminder` (#1233)** is deliberately *not* in `buildActionTools`: that list is shared
with routine chat steps, which read untrusted pages. `chat.ts` builds it from `deps.remindersFile` on
`source === "typed"` turns only (like `plant_seed`), and tracks `[reminder cancelled: <text>]`. A
destructive or owner-only desktop tool goes the same way, never into the shared list.

**`search_chats` (#1629, core `chat-search.ts`)** reads the owner's saved desktop chats and goes the same way:
typed desktop turns (remote shells too) and the owner's own Discord/Teams DM only — not in the shared list, not in
the bot's `converseBase` (the chat-skill follow-up reuses that), and not in a desktop chat linked to a Discord
thread, whose replies are public there. It reads what sidebar search reads (`SHOWN_ITEMS` in `desktop-chats.ts`,
one filter for both), applies the 90-day cutoff itself (expired rows are deleted only when the list loads), and
leaves out the current chat (Home, for a DM on the main conversation). A forgotten fact can resurface from its
chat: accepted by the owner, so the owner's `forget_memory` result asks Bean to say the chat may still be saved.

**`search_memories` (#1650, core `memory/search.ts`)** is gated like `search_chats`, and also off when a desktop chat is
off the record. It searches only the facts already loaded for the turn (no store read), so every id it returns works in
`forget_memory`, whose intent check still decides. Tool results aren't kept in history: after "which one?" Bean searches
again, so its order must stay the same for the same query and facts.

**`list_notes` (#1659, core `note-store.ts`)** is gated like `search_chats`: typed desktop turns outside a linked chat, and
the owner's own DM. Its rows aren't kept in history either, so the description tells Bean to repeat exact titles and dates in
its reply; "open the second one" then goes through `retrieve_note({ title })`.

**Web search is not an ActionTool.** It's the provider's built-in tool, passed as
`webSearch: true` on `ConverseDeps["chat"]` (not in `tools: ToolSpec[]`) and appended as
`{ type: "web_search" }` by `openai-chat.ts`. OpenAI runs it inside the same response, so
there's no round in `converse()`'s tool loop; the adapter drops `web_search_call` output
items like reasoning items. Gated by config `webSearch` on desktop/Discord/Teams (bots read
config at startup — restart to apply) and by the per-routine `webSearch` flag for routine
chat steps (never the digest call).

**Stopping a turn (#739):** `ConverseInput.signal` aborts a turn — `converse()` races every
`deps.chat` and action `run` against it (`untilAbort`) and returns `{ reply: "", stopped: true, actionsRan }`,
never an error or a tool result. Actions get it as `run(args, { signal })`: forward it to IO
(`safeFetch` `signal`, adapter request options) and re-check `signal.aborted` before any write —
a tool that ignores it still stops the turn, but its side effect may land.
