# Home's Open as task (#1329, epic #1326)

`↗ Open as task` on Home's composer quote strip (Home only, disabled offline) opens a fresh task chat
with the quote staged (`id: ""`, not sent) and gathers Home context via `chatGatherContext` **from
Home's mount** (#1328 refuses any other).

- **The brief is the task chat's rolling summary at index 0** (`withBootstrapSummary`), never appended:
  `sinceSummary` slices after the latest summary, so an appended one would hide turns sent while it
  gathered. A chat that already has a summary (compaction) drops the late brief. A gathered title
  names the thread only if it lands before the first send. Failure/timeout (`GATHER_TIMEOUT_MS`, an
  older core refusing the op) → "Couldn't gather context — your quote goes along."
- Agent mode: `handoffItems` hands a **leading** summary over as framed background (`TASK_BACKGROUND`).
- **`task-link`** is Home's pointer row, appended only on the task chat's first landed save (ChatWindow
  `spinsRef` → Home's `taskLinked`); dropped unsent → `taskDropped`, no row. Home counts pending spins
  as work, so it stays mounted (hidden) until then. Inert like `dm`: never history, memory, main log,
  handoff, sidebar touch or `continuedTo`. Normalized to known fields; a Home/non-UUID `threadId` is
  dropped (`HOME_THREAD_ID` has a renderer copy, kept in step by `chat-spin-off.test.ts`).
- Nothing with authority moves: no cards, grants, CLI sessions or live sessions.
