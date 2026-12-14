# safety: plan (read-only) delegates are locked down by argv, not by prompt

`DelegateRequest.mode: "plan"` (#908) must stay enforced by the CLI, never by instruction text.
`delegateCommand()` builds a separate argv with no bypass flag; ordinary mode is unchanged.

- **claude:** `--permission-mode plan --settings '{"disableAllHooks":true}' --tools
  Read,Glob,Grep --strict-mcp-config --mcp-config '{"mcpServers":{}}' --no-chrome` (`browser`
  is ignored). Plan mode alone still exposes Write, Task, RemoteTrigger, Cron*, user/plugin MCP
  — the `--tools` allowlist is the lock; the model's own "plan mode forbids it" refusal is not
  evidence. Hooks (user, project `.claude/settings.json`, plugins) run shell commands outside
  the tool allowlist before any model turn — `disableAllHooks` is what stops them. Resume keeps
  every flag.
- **codex:** `--sandbox read-only --ignore-user-config --ignore-rules -c web_search="disabled"` plus
  `--disable plugins/apps/browser_use/computer_use/in_app_browser`. A `-c mcp_servers={}`
  override **merges** — user MCP servers (e.g. `node_repl`, which runs outside the sandbox) stay
  callable; only `--ignore-user-config` drops them (and leaves the project untrusted, so its
  `.codex/config.toml` servers don't load). `--ignore-user-config` still loads `~/.codex/rules/`:
  a saved `prefix_rule(..., decision="allow")` runs the command outside the sandbox (a `curl`
  rule got HTTP 200) — `--ignore-rules` is required. `exec resume` rejects `--sandbox`, so plan runs are
  fresh only and `runDelegate` drops `resume` up front (no fresh-retry notice).
- **opencode, agy:** refused in `runDelegate()` before spawn (`planRefusal(cli)`);
  `delegateCommand()` throws rather than fall back. Any new CLI is refused until probed.

Re-probe after a CLI upgrade before trusting it: ask the run to write a file, fetch a URL, call
an MCP tool and write under `.git`; plant a project hook that touches a file (claude) and a saved
allow rule for `curl` in a temp `CODEX_HOME` (codex); then check the filesystem and the init/tool events — not the
model's report. Verified 2026-11 on claude 2.1.325 and codex-cli 0.169.0.

Sprout delegate steps reach this via `RoutineStep.mode: "plan"` (#1386): the validator requires `cli`
pinned to claude/codex, `continues` can't cross the read-only boundary or resume a codex plan
step, and `routine-brief.ts`'s `cleanStep` must keep `mode` (dropping it silently unlocks the
step). Its sibling `freshContext: true` is prompt/session isolation only (no prior outputs,
memories, Seeds, gate feedback, answers or lane resume) — not a filesystem sandbox.
The Sprouts editor's read-only toggle pins "auto"/opencode/agy to claude (if enabled) else codex and
locks those rows; fresh context clears `continues`. Both fields are why the contract is v7 (#1388): a
v6 core drops them on save.
The describe-it Builder (#1396) drafts both: `cleanStep` re-pins a plan step off claude/codex like the
toggle (neither enabled = no pin + a `steps.<n>.cli` question, so the save refuses it). `carryLocks`
re-applies `mode`/`freshContext` a refine reply (`parseBrief(…, previous)`) or the build agent dropped,
or throws — never a silent loss or a move: both match **only by an id exactly one step carries** (a
guessed position or a duplicated id could restrict the wrong step and free the right one; the Builder
gives every brief step an id); turning one off is the editor's toggle.
A command/chat step carrying one keeps it (a `steps.<n>.kind` question, refused at save and at build;
switching it to a delegate in the editor carries it over). `finalStepDigest` carries through a refine;
`chatopsVerbatim` only when the reply omits the key on unchanged destinations.
