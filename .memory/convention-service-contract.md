# convention: every channel is in the service contract

`app/src/channel-contract.ts` (`CHANNEL_CONTRACT`, #807) classifies each `IPC` channel as:

- **core** — the host's own work (chats, memory, notes, routines, config, bots); runs on any host.
- **host-bound** — needs the host machine's desktop; names the capability it needs
  (`systemControls`, `terminalHandoff`, `pty`, `pathOpen` — `@bean/host` `CAPABILITIES`).
- **shell** — the shell's own windows, theme, updates and open-this-window stores.

A new channel needs an entry (`satisfies Record<keyof typeof IPC, …>` fails typecheck;
`channel-contract.test.ts` fails the tests). Core and host-bound entries list hand-written guards
(`@bean/host` `guard`) for the call's arguments — or, for a push, its one payload. The Electron
adapter runs them before a handler (`registerIpc` → `guardIpc`: an invoke rejects, a send drops)
and before a push is delivered (`createPush`). Object payloads use `shape({...})` — each required
field's type, optional ones in `opt(…)`, unlisted fields pass through — not a bare `obj` (a bare
`obj` let `saveConfig({})` blank the API key). The handlers still validate ids, paths and enums. A wrong guard breaks the feature silently (dropped send), so match the
preload's types exactly; optional trailing args are `opt(…)`. An optional arg skipped
before a given one goes as its empty value (`withRef` in the preload): over SSH, JSON makes `undefined` null, which `opt` refuses.

**Retiring an op (#1928):** remove it from `IPC`, `CHANNEL_CONTRACT`, `REMOTE_OPS`, the preload and `bean.d.ts`, and lower the op count in
`channel-contract.test.ts`. One that is in `LEGACY_V9_OPS` goes in `RETIRED_OPS` (`legacy-ops.ts`): the legacy list is what a v9 core really has and is never
edited. #1952 retired the agent-session, plan and move ops the room ops replaced (v9: `RETIRED_OPS`; later ones: deleted); the host's own `chat-sessions` `live*` methods stay, room ops call them. No fallback to a retired op: gate on `caps.support(op) === "yes"`. Then grep the renderer for `window.bean.<op>`: one call can do two jobs (`delegateRevoke` was also a `/skill` card's Dismiss).

Split a channel whose handler does both host and shell work rather than classifying it twice. The
chat-mount checks (`chats.key`) are authorization, not shell work.

The handshake (`IPC.handshake`, `@bean/host` `buildHandshake`/`checkHandshake`) carries
`CONTRACT_VERSION`, the core version, platform and capabilities; bump `CONTRACT_VERSION` on any
breaking argument/result/event change (v2 = #975's chat `summary`, see
[project-desktop-chat-compaction](project-desktop-chat-compaction.md); v3 = #976 dropped Home's `home.until`; v11 = #1891, core-owned chats, and v10 isn't served). `checkHandshake` reports a version mismatch as `reason:
"version"`, apart from a malformed reply, and drops capabilities it doesn't know (#838) — so a new
capability is additive and needs no `CONTRACT_VERSION` bump. The renderer reads it through `useCapabilities()` ([convention-capability-gated-ui](convention-capability-gated-ui.md)).

**Ranges (#1883):** a peer speaks `minContract..maxContract` (`CONTRACT_RANGE`; absent on the wire = `contract`
alone). `negotiateContract` picks the newest version both speak, or names the older peer; `attached` carries the
negotiated one in `handshake.contract`. Lower `MIN_CONTRACT_VERSION` below `CONTRACT_VERSION` only when the build
really serves both. When the *shell* is older, the mismatch never offers `bean-core update` — it can't help.
The `--version` line (`contract 11` / `contract 11..12`) has three parsers: `checkCorePreflight`,
`install.sh` and `core-store.ts`. Builds from before #1883 refuse a range line and any contract but their own.
