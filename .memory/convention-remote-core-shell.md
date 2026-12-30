# The shell on a remote core (#811)

`userData/cores.json` lists remote cores (`user@host`, optional Docker container — regex-checked, never a
key); selecting one boots `remote-core.ts` instead of the local core.

- **One ssh child, fixed argv** (`core-store.ts` `sshArgs`): `BatchMode=yes`, `StrictHostKeyChecking=yes`,
  `ServerAliveInterval`, `--` before the host. The remote command is joined by the remote shell, so host
  and container must stay regex-checked (no spaces, `;`, `$`, leading `-`). Never-attached failures show
  ssh's last stderr line + `ssh-copy-id <host>` (the one-time setup).
- **Add core probes first** (`probeCore`): `bean-core --version` over the same argv (never `attach` — that
  would take over another shell). Only a core that answers is saved; the refusal carries ssh's last line,
  plus the one-time setup on exit 255. The no-core e2e adds `me@box.invalid` and expects the refusal.
- **Adapter** (`registerRemoteIpc`): `REMOTE_OPS` channels go over the wire (both `handle` and `on` are
  registered — the preload decides which fires); other core channels reject (host-bound controls are hidden by `useCapabilities`, #812);
  `handshake` answers from the attach reply. Mounts → window ids are tracked here for push routing; every
  (re)attach re-sends `chatAttach` (a chat opened while reconnecting never reached the core).
- **A lost `liveStart` reply** (the drop came after the core started it): the call isn't failed — it
  waits for the core's `started` (live, or in the resume replay) for the same chat and
  `requestId` (that id only — never agent/project, which a newer start shares, #1451; one without it just fails), and
  resolves with that id; never re-sent. No `started` within `ORPHAN_START_MS` of the reattach =
  it never ran → reject. Every other in-flight call fails at once on a drop, `roomCard` included: the chat's room says what became of it (#1926, #1927).
- **An End drops what would open its sessions and still waits for a slot** (#1944, #1945): `liveStart` by `requestId`, `roomLive`'s `resume` and
  `roomAgentSend` by `clientMsgId`. Since #1947 the window names only sessions the room lists, so nothing unsent is named any more. A new op that opens a session joins that set.
- **A lost `roomAgentSend` reply** fails like any call: the chat's room says whether the message is there, the window gives the draft back with
  "Delivery unknown", and nobody sends it again.
- On attach main broadcasts `cliAvailabilityChanged`, so a window that fetched the catalog too early refetches.
- **States** (`CoreStatus`, pushed on `coreStatusChanged`): reconnecting retries with backoff and leaves the
  composer read-only; `revoked` (takeover), `busy` and `mismatch` never retry on their own — Take back / switch.
- **Safe attach (#1379):** every attach the shell makes on its own (boot, relaunch, retries) and Take back /
  Check again send `ifFree: true`; heartbeats carry `idleS` (`powerMonitor.getSystemIdleTime()`, omitted if
  it throws). A `busy` reply → state `busy` (`working`, `activeAt` = now − idleS, `staleTakeover`); its
  `generation` stays in main. Take over is the only `ifFree: false` + `takeoverGeneration`, one-shot — a retry
  after an ssh drop is safe again. A malformed `busy` is a bad frame (retried safely), never a takeover. The
  busy/revoked copy is `otherMachineText` (CoreBar + Cores panel share it); the avatar only dims its host
  dot and adds a tooltip note — no popup.
- **Switch and quit go through the chat's Keep/Stop card** (`closeChatThen`; "Keep working" sends
  `chatCloseKept` to call it off; `coreSwitch` resolves `kept` so the Cores panel re-enables), then
  relaunch / detach. A remote quit is a deliberate `detach`: the card counts only what ends with it (terminals, private
  chats' work) — a saved chat's agents, plans, delegates and Bean's turns are neither counted nor stopped, and `closeCard` says they continue on the host (#1926, #1951).
- Keep-awake follows the remote job list (`remoteWorking`): a running delegate or a live session in a
  turn holds it, one idle at "Waiting for you" doesn't; whatever clears a bubble (sweep, release,
  takeover) releases it — no second running set to drift.
- **Avatar bubbles (#1440, `remote-jobs.ts`):** the core sends a shell no job feed, so main projects the
  chats' own `delegate`/`live` pushes (shape- and `mountId`-checked) and Bean's turn in each room it shows
  (`RoomMeta.turn`, whichever device asked, #1923; a failure = the error row naming that turn) onto a shell-side `TaskStatus`; lines are the fixed status labels only (no instruction, path,
  raw output or error broadcast, Bean-turn errors included — those stay in the chat). Home is kept apart (a poll can't touch work
  jobs). `dismissTask` is local, no REMOTE_OPS. A released chat's running bubbles go (the core sends no
  `ended` for a mount it dropped) and pushes for unheld mounts are ignored. `revoked`/`busy`/`mismatch`
  clear the work bubbles silently; `reconnecting` past `DISCONNECT_GRACE_MS` sweeps them.
  A chat no window here `holds` gets no pushes: one generic `room:<chatId>` bubble while its `roomListChanged` row says
  `activity.working` (#1926), seeded on every attach from `chatThreadList` (only if the core `supports` it: every call main makes itself needs that gate; rows carry `activity`; an older core's don't, and seed nothing). So does a chat switched away from (#1951: shared work no longer keeps it mounted); an idle agent there shows only in the sidebar.
  Chat-window ops (`CHAT_WINDOW_OPS`) are refused from any other window (`isChatClient`).
- A remote quit waits on the chat's Keep/Stop card only while it's up (`chatClose.reviewing()`, ended the
  moment Stop & close is clicked — `chatCloseStopping`, before the stop that can hang); otherwise it goes ahead `QUIT_MEMORY_WAIT_MS` after the card was last up (a hung
  renderer, or a Stop & close stuck on a disconnected core).
- Renderer windows re-run their mount-time pulls (sidebar lists, Home restore + DM pull, `/` catalogs, Skills) on every
  transition to `attached` (#1095): a window opened while connecting had them refused. Local cores never see `attached`.
- The tray menu is built synchronously on a click, so a remote core's rows (Chat Bots, `n Skill Proposals Waiting`) read
  `remote-tray.ts`'s cache (#1542): seeded on `attached`, bots fenced by generation + per-bot event seq, proposals polled
  60 s and hidden past 2 min, cleared on any non-attached status. Away rows are local-DB only — never on a remote core.
- e2e `remote-core.e2e.ts` puts a fake `ssh` on PATH that speaks the wire — use it for new remote UI.
