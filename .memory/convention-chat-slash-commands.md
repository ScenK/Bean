# Desktop chat `/` commands (#494)

`renderer/components/chat/slash-commands.ts` is the one registry (pure, DOM-free). Rules that
are easy to break:

- **Parse only in `ChatWindow.onComposerSend`.** Loopbacks, pushed chat prompts, skill prompts
  and Save to notes call `sendBean` directly — a `/skill` in their text must never run.
- **`/` is skills-only (#1450).** Agents are addressed by `@claude`/`@codex`/`@opencode`/`@agy`/`@bean` anywhere
  outside code and quotes (#1512, `mentions.ts` `routeOf` over `parseMentions`): one mention switches the
  addressee (what's left may be a `/skill`), two or more fan the message out once and only take over from Bean (see
  `project-live-sessions.md`; a multi-`@` `/skill` resolves once against every target, #1513). A leading `/claude` etc. that no skill owns
  is a non-executing `Use @claude` hint that keeps the draft (`legacyAgentSlash`, checked in ChatPanel's
  `submit` before the composer clears).
- **Match by slug** (`slugify`, letters/digits of any script — a CJK name keeps its slug): skill names are file basenames with spaces. Bare `/name`
  and `/skill:name` both pick a skill. **No sprouts** (#635) — ask Bean to run one
  (`propose_sprout_run` card); `/sprout:x` is plain text. Two entries of one
  kind sharing a slug are an error row, never a silent pick — a menu pick runs the row's
  `command` text, so it hits the same check.
- Unknown bare `/foo` is plain text to Bean; unknown `/skill:` / ambiguous are error rows and no
  model work runs.
- **Agent mode (#597)** resolves skills (unknown `/foo` goes to the CLI as text, so a Bean skill shadows a same-slug CLI command). Any skill, chat or
  terminal target, is composed in the renderer and sent into the live session (`sendToAgent` with
  a `▶` `display` label, which the host's `live-tasks.ts` records as the run's instruction) — no card. Images and a
  `browser: true` skill on opencode are refused inline.
- A chat skill run keeps `source: "skill"` (no memory tools, host `chat.ts`).
- A terminal skill (#495, #585) opens a **pending** delegate card on Enter; its Start takes focus
  (`autoFocus`, only the card a `/` send created — Bean-proposed/restored cards never do) so a
  second Enter runs it, and a key-repeat Enter is ignored so a held key can't. The card's project
  picker (assigned first, plus scratch `""`) and model (seeded once from model memory) can be
  changed first; `confirmDelegate` saves the picked model per skill.
  Its menu caption `<CLI> · <project>` comes from `terminalDestination()`, which must mirror
  the host's `resolveDelegateSelection` (a test pins the parity). No project → `""`, which
  `delegate-tasks.ts` maps to the real scratch path. Browser access stays the host's re-derivation
  from `skillName`; never send a flag from the renderer.
- **The menu keys on the `/word` before the caret** (`slashToken`), not the whole composer, so a
  `/` typed in front of a draft opens it; a pick keeps the draft as the instruction (`slashPick`).
  `slashText` is state and the caret moves without input events — every pick path must re-check
  it against the live caret (`live` in the keydown handler), or a stale menu runs a skill.
- **Mid-text `/word` (after whitespace) only completes a skill name** (`slashInsert`) — skills
  only, nothing sent, and a submission is still resolved from the composer's start alone. A held
  Enter's repeats never send, and arrows/Esc pass through when the menu has no rows.
- **The menu leaves out sprout-step skills** (`skillSection` = `sprout-steps`) — display only;
  `resolveSlash` still runs one typed in full. Captions share one shape: `→ <where>`.
- **Avatar petal drops and the Skills panel's Open in new chat (#1178)** don't run anything: they
  send `openComponent("chat", { kind: "skill", skill, param? })` and the chat's `takeDrop` puts
  `/skill:<slug> <param> ` in a task chat's composer (`skillPrefill`) — always the qualified form,
  so a same-named legacy agent alias can never shadow it. On a remote core only a
  local-path `param` is left out (`isLocalPath`, with `localPathHint`); the command stays.
