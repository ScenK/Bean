#!/usr/bin/env node
// bean-core (#806): the host with no Electron and no required chat bot — the sprout scheduler and
// reminders under the bean.db lease, plus the Discord / Teams bots whose config files exist.
// Native (launchd / systemd) and in the container; setup in docs/headless.md.
// `bean-core attach` (#809) instead pipes stdio to a running bean-core's socket, for a shell over SSH.
// With `--key-id <uuid> --device <kind>` (an SSH key's forced command, #1976) the connection is that key's device, and
// the client may only ask for `attach` or `--version`.
// `bean-core --version` (#835) prints the core and contract versions and touches nothing (no ~/.bean,
// TZ or config): it is the installer's preflight.
// `bean-core update [--yes]` (#837) asks the running core to update itself (it does the busy check);
// with none listening, and no Bean holding the scheduler lease, it updates in-process and restarts the service.
// `bean-core audit [...]` (#1146) prints the chatops run audit log, read-only (no TZ or config needed).
import { beanDir, configFile, contractText, coreSocketFile, dbFile, ensurePrivateBeanDir, liveRuns, loadRoutines, projectBeanDir, routinesDir, schedulerLeaseHolder, type ContractRange } from "@bean/core";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { homedir, userInfo } from "node:os";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import { buildHandshake, CONTRACT_RANGE } from "./contract.js";
import { askRunningCore, busyWork, coreUpdateStatus, heldByOther, installRoot, isInstalledCore, updateCore, type BusyItem, type CoreUpdateResult } from "./core-update.js";
import { createHost } from "./host.js";
import { auditCommand, botLogger, CHATOPS_BOTS, cliAuthPresent, jobLogger, ownerNotices, seedChatopsEnabled, tzProblem } from "./headless.js";
import { attachStdio, pairedBridge, sshCommand } from "./attach-stdio.js";
import { createRemoteListener, listenRemote, NOT_HELD, REMOTE_OPS, requestUpdate } from "./remote.js";

// Set by the esbuild bundle (the app's version, so a shell and a core from one release match).
const version = process.env.BEAN_CORE_VERSION ?? "dev";

const versionLine = `bean-core ${version} contract ${contractText(CONTRACT_RANGE)}`;

if (process.argv[2] === "--version") {
  console.log(versionLine);
  process.exit(0);
}

if (process.argv[2] === "attach") {
  const path = coreSocketFile(beanDir());
  try {
    const { values } = parseArgs({ args: process.argv.slice(3), options: { "key-id": { type: "string" }, device: { type: "string" } } });
    const keyBound = Object.keys(values).length > 0;
    const preface = keyBound ? pairedBridge(values["key-id"], values.device, "headless") : undefined;
    if (keyBound && !preface) throw new Error("--key-id takes a UUID and --device one of mac, windows, ios, ipad");
    // Unset when the forced command is `docker exec`: the environment stays outside the container.
    const asked = process.env.SSH_ORIGINAL_COMMAND;
    if (keyBound && asked !== undefined) {
      const command = sshCommand(asked);
      if (!command) throw new Error("this key only runs `bean-core attach` and `bean-core --version`");
      if (command === "--version") {
        console.log(versionLine);
        process.exit(0);
      }
    }
    await attachStdio(path, process.stdin, process.stdout, preface);
    process.exit(0);
  } catch (err) {
    const { code, message } = err as NodeJS.ErrnoException;
    console.error(`bean-core attach: ${code === "ENOENT" || code === "ECONNREFUSED" ? `no bean-core is listening on ${path} (it may be standing by for another Bean)` : message}`);
    process.exit(1);
  }
}

if (process.argv[2] === "audit") process.exit(auditCommand(beanDir(), process.argv.slice(3)));

if (process.argv[2] === "update") process.exit(await updateCommand(process.argv.includes("--yes")));

/** `bean-core update`: 0 when up to date or updated, 1 otherwise. */
async function updateCommand(yes: boolean): Promise<number> {
  const dir = beanDir();
  const attempt = async (force: boolean): Promise<{ r: CoreUpdateResult; inProcess: boolean }> => {
    const holder = (): string | undefined => schedulerLeaseHolder(dbFile(dir))?.label;
    const r = await askRunningCore({ ask: () => requestUpdate(coreSocketFile(dir), force), holder });
    if (r) return { r, inProcess: false };
    // Nothing of the core is running, only a bot's orphaned run could be. Asked again before the switch: one may start meanwhile.
    const busy = (): BusyItem[] => {
      const by = holder();
      if (by) throw new Error(heldByOther(by));
      return busyWork([], liveRuns(dir));
    };
    return { r: await updateCore(force, { root: installRoot(), currentVersion: version, latch: { close: () => {}, open: () => {}, busy } }), inProcess: true };
  };
  let { r, inProcess } = await attempt(yes);
  if (r.status === "busy") {
    console.log(`bean-core ${r.version} is available, but the core is busy:`);
    for (const b of r.busy) console.log(`  - ${b.kind}: ${b.name}`);
    if (!process.stdin.isTTY) {
      console.log("Re-run with --yes to stop them and update.");
      return 1;
    }
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const ok = /^y(es)?$/i.test((await rl.question("Stop them and update? [y/N] ")).trim());
    rl.close();
    if (!ok) return 1;
    ({ r, inProcess } = await attempt(true));
  }
  if (r.status === "up-to-date") console.log(`bean-core is up to date (${version}; latest release ${r.version}).`);
  else if (r.status === "error") console.error(`bean-core update: ${r.message}`);
  else if (r.status === "busy") console.error("bean-core update: the core is still busy.");
  else {
    console.log(`Updated bean-core ${r.from} → ${r.version}${r.stopped.length ? ` (stopped ${r.stopped.length} running job(s))` : ""}. \`bean-core rollback\` returns to ${r.from}.`);
    if (!inProcess) {
      console.log("The core is restarting on the new version.");
      return 0;
    }
    // No running core exited, so start the service on the new version (the new installer knows how).
    return spawnSync("/bin/sh", [`${installRoot()}/current/install.sh`, "--restart"], { stdio: "inherit" }).status ?? 1;
  }
  return r.status === "up-to-date" ? 0 : 1;
}

const tz = tzProblem(process.env);
if (tz) {
  console.error(tz);
  process.exit(1);
}
const dir = beanDir();
ensurePrivateBeanDir(dir);
// createHost would bootstrap an empty one; a service should say what's missing instead.
if (!existsSync(configFile(dir))) {
  console.error(`bean-core: no config — create ${configFile(dir)} with { "openaiApiKey": "sk-..." }.`);
  process.exit(1);
}
// A service gets a minimal environment: the login-shell PATH probe (the desktop's CLI detection,
// safety-packaged-app-path-detection) needs the account's real shell, not the zsh default.
process.env.SHELL ||= userInfo().shell || "/bin/sh";
const builtinDir = process.env.BEAN_BUILTIN_DIR || projectBeanDir();

const quit: (() => void)[] = [];
let stopping = false;
let rememberOnQuit: (() => Promise<void>) | undefined;
const shutdown = (code: number): void => {
  if (stopping) return;
  stopping = true;
  for (const fn of quit) {
    try { fn(); } catch (err) { console.error("bean-core: shutdown step failed", err); }
  }
  if (rememberOnQuit) void rememberOnQuit().finally(() => process.exit(code));
  else process.exit(code);
};
process.on("SIGTERM", () => shutdown(0));
process.on("SIGINT", () => shutdown(0));

// The host replays chatops-enabled.json; seeded here once so a Stop isn't undone by the next boot.
await seedChatopsEnabled(dir);

let remote: ReturnType<typeof createRemoteListener> | undefined;
quit.push(() => remote?.close()); // before the host's own steps, which release the lease

const host = await createHost({
  dir,
  builtinDir,
  push: () => {}, // no chat window attached
  onJobs: jobLogger(),
  notification: ownerNotices(dir),
  isChatClient: () => false,
  onQuit: (fn) => { quit.push(fn); },
  bots: {
    // The bundles sit beside this one: packages/{discord,teams}/dist in the checkout and the image.
    root: dirname(projectBeanDir()),
    onEvent: botLogger(),
    onSynced: () => {},
  },
  onLease: (held) => { if (held) void remote?.open(); else remote?.close(); },
  // Exit non-zero: the service manager restarts it, and the new process stands by for the lease.
  headless: { onLeaseLost: () => shutdown(1), installed: isInstalledCore(import.meta.filename) },
});
rememberOnQuit = host.rememberOnQuit;

// The self-update (#837): one at a time; "updated" leaves the latch closed and the process exits
// once the answer is out (or after a 5 s backstop, if the requester vanished).
let updateRunning = false;
// A shell's update (#838) passes its contract range: the new core's must overlap it, or the shell can't reattach.
const update = async (force: boolean, contract?: ContractRange): Promise<CoreUpdateResult> => {
  if (updateRunning) return { status: "error", message: "An update is already running." };
  updateRunning = true;
  // Asked right before the switch: the lease may have gone while the release downloaded (#1972).
  const busy = (): BusyItem[] => {
    if (!host.schedulerLease.held()) throw new Error(NOT_HELD);
    return host.coreUpdate.busy();
  };
  const r = await updateCore(force, { root: installRoot(), currentVersion: version, latch: { ...host.coreUpdate, busy }, ...(contract !== undefined ? { contract } : {}) })
    .catch((err: unknown): CoreUpdateResult => ({ status: "error", message: err instanceof Error ? err.message : String(err) }));
  if (r.status === "updated") {
    console.log(`bean-core: updated to ${r.version}${r.stopped.length ? `, stopping ${r.stopped.length} running job(s)` : ""}; restarting.`);
    setTimeout(() => shutdown(0), 5_000);
  } else {
    updateRunning = false;
  }
  return r;
};

// The remote attach socket (#809), open while this process holds the scheduler lease: a Bean standing by has none (#1972).
// No socket = no remote shells; the scheduler and bots still run.
const { held } = host.schedulerLease;
remote = createRemoteListener({
  held,
  onError: (err) => console.error(`bean-core: remote attach is off — ${err.message}`),
  listen: () => listenRemote(dir, {
    // No host capabilities headless (no Terminal.app, pty or path opens).
    // `ops` (#1531): what this core runs, so a newer shell hides what it doesn't. `Intl` already honors
    // `TZ`, POSIX strings like EST5EDT included.
    handshake: buildHandshake(version, process.platform, [], {
      ops: Object.keys(REMOTE_OPS), tz: Intl.DateTimeFormat().resolvedOptions().timeZone, desktopNotify: false, textDocuments: true, handoffCheck: true, workRows: true,
    }),
    attachments: host.attachments,
    handlers: host.handlers,
    held,
    update,
    updateStatus: () => coreUpdateStatus({ currentVersion: version, latch: host.coreUpdate }),
    onUpdated: () => shutdown(0),
  }),
});
if (held()) await remote.open(); // won before there was a listener to tell

const status = host.bots.status();
const bots = CHATOPS_BOTS.filter((b) => status[b].enabled);

const clis = host.enabledClis();
const authWord = (v: boolean | undefined): string => (v === undefined ? "unknown" : v ? "yes" : "no");
const auth = clis.map((c) => `${c}=${authWord(cliAuthPresent(c, process.env, homedir()))}`).join(" ");
const routines = await loadRoutines(routinesDir(dir));
console.log(
  `bean-core on: TZ=${process.env.TZ}, data ${dir}, clis: ${clis.join(", ") || "none"} (auth ${auth || "n/a"}), ` +
    `${routines.length} sprout(s) (${routines.filter((r) => r.enabled).length} enabled), bots: ${bots.join(", ") || "none"}, ` +
    `scheduler ${host.schedulerLease.held() ? "on" : "standing by (another Bean holds the lease)"}`,
);
if (!host.runtime.getApiKey()) console.error(`bean-core: openaiApiKey is empty in ${configFile(dir)} — chat and model steps will fail.`);
