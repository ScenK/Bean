# convention — keep converse()'s leading system message byte-stable (prompt caching)

OpenAI prompt caching is exact-prefix: the cached prefix is `[system, history…]` plus the
tools array, and any byte that changes invalidates everything after it. `converse()`'s order:
leading system → linked-note user message → attached-documents user message → history → recall user message → trailing system →
latest user.

- **Leading system message** — persona + behavior instructions + skills/projects catalog + a
  fixed linked-note pointer (no title/body). Everything here must be deterministic for the life
  of a chat. **Never add per-turn content** (clocks, per-message memory ranking, random ids) to
  this message or to the tool specs (`propose_note`'s linked description is title-free for this
  reason) — doing so re-bills the whole conversation uncached on every turn.
- **Linked note** — its own framed user message right after the leading system message, so a
  save-in-place re-bills only what follows it (saved text never rides in system — see
  [safety-saved-text-never-system](safety-saved-text-never-system.md)).
- **Attached documents** (`ConverseInput.documents`, PDFs as `input_file` parts, text files as fenced text) — one framed
  user message after the linked note, before history. Chat-scoped, re-sent every turn (unlike
  latest-turn-only images), so the prefix breaks only when the attached set changes.
- **Recall** (`What you remember`, selection depends on `latestUserText`) — its own user
  message after history, before the trailing system message.
- **Gap marker** (#977) — when the shell's divider rule fires for a desktop message it sends
  `gap: true`; the host builds `gapMarkerLine` (core-local, locale-free) once, converse prefixes the
  latest user message with it, and it rides back as `gapMarker` so the shell stores it on the user
  item and `chatTurns` re-emits the exact same `marker\ntext`. Never rebuild it from a clock later.
  Optional on the wire both ways (no contract bump): an older peer just sends no marker.
- **Trailing context system message** — just before the latest user message: `Current date and
  time` and the chatops `roleNote`. New volatile *code-built* context belongs here.
  A desktop `roomSend`'s optional `coRecipients` (#1508, the live agents a mixed `@bean` fan-out also
  went to) becomes a fixed "also addressed" line here (host `alsoAddressedNote`) — never in the
  leading message, never spliced into `message` (memory, recall and the Home mirror read it raw).

**Cache-key buckets (#1212).** `makeOpenAIConverseWithClient` sends `prompt_cache_key` from the
optional `cacheKey: CacheKeyFamily` on the `chat` request — a closed union mapped to static
`bean-<family>` strings (`converse-desktop` / `converse-chatops` via `ConverseInput.cacheKey`, set
by host `chat.ts` and chatops `bot.ts`; `pulse`; `memory-extract`; `memory-dream`; `routine-step`;
`utility` for compaction, titles, briefs, chime-ins, away suggestions, intent, digests). Untagged
callers fall back to `bean-converse`. Never key on user-derived text. A new caller with its own
system prompt picks a family (or `utility`). Regression guard: the "leading system message is
byte-stable across turns" test in `packages/core/__test__/converse.test.ts`.

**Pulse ordering.** `runProactivePulse` sends `PULSE_SYSTEM` → memories (newest 40) → seeds →
schedule → sprout digests → recent turns → a trailing user status line (`Now:`, last check-in,
overview posted/not, posting eligibility, history-unavailable). Stable first; anything that changes
every pass (clock, flags) belongs only in the trailing line — not in a block header.

**Bounded extraction.** `synthesizeEpisode` shows at most 40 live rows (`existingForPrompt`: 10 newest
+ bm25-relevant to the new lines, ≤12k chars) and ≤40 categories (`memoryCategories`, most used);
exact-duplicate rejection still runs in code over the full `existing` array. Don't go back to
dumping the whole store — it was O(N) per extraction call.

Evaluated and deliberately left alone:

- **Routine chat steps** (`routine-runner.ts` `runChatStep`): one system message (role line,
  skill body, clock last), then recall and prior outputs as user messages, then the instruction.
- **Chatops compaction** (`chatops/compact.ts`) rewrites the history head (oldest 40 → 1
  summary) and necessarily busts the whole prefix — but only once per ~40 turns, and the
  alternative (unbounded history) costs more than the periodic bust. Inherent tradeoff.
- **Desktop compaction** (#975, `compactHistory` in the host `chat` handler) is the same tradeoff:
  history = the latest summary block + the turns after it, byte-identical between compaction
  events; a bust once per ~40 turns. Before it, a chat at the 500-item save cap dropped its oldest
  item every turn and missed the cache every turn — don't bound history by trimming its head per turn
  ([project-desktop-chat-compaction](project-desktop-chat-compaction.md)).
- **Ambient channel blocks** (`chatops/bot.ts`) are persisted into history as ordinary turns,
  so their time anchors freeze and the prefix stays append-only — keep it that way; injecting
  them per-request instead would churn the prefix.
