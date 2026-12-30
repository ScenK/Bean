import type { Readable, Writable } from "node:stream";
import { compareVersions, MAX_NOTE_IMAGE_BYTES } from "@bean/core";
import {
  checkHandshake, CONTRACT_RANGE, coreSupportsOp, encodeFrame, frameReader, MAX_IN_FLIGHT, REMOTE_OPS,
  type DeviceKind, type Handshake, type MountPushKind, type RoomDeleted, type RoomKey, type RoomMeta, type RoomPush, type ShellFeature,
} from "@bean/host";
import { IPC, type CoreStatus } from "./channels.js";
import { CHANNEL_CONTRACT, guardIpc, type IpcLike } from "./channel-contract.js";
import type { Push } from "./push.js";

// The shell side of a remote attach (#811): one `ssh <host> bean-core attach` child carries every window's
// calls and the core's pushes as length-prefixed JSON frames (@bean/host remote.ts). The core is the
// gate (default-deny REMOTE_OPS, generation checks); this side only keeps the connection: attach →
// resume past its acks → heartbeat every 10 s. A lost connection retries with backoff (the core keeps
// the chats' work for its 30-minute grace and replays what was missed); a takeover, a `busy` core
// (another machine is using it) or a contract version mismatch stops for good until the user acts.
// Every attach is a safe one (`ifFree: true`: the core refuses if the other machine is in use) except
// the one right after Take over, which names the `busy` generation the user saw — once, so a retry
// after a drop is safe again.

/** Same beat the core's watchdog expects (HEARTBEAT_TIMEOUT_MS is 30 s). */
export const HEARTBEAT_MS = 10_000;
const RETRY_MS = [2_000, 5_000, 10_000, 30_000];
/** How long after a reattach a delegate or sprout start whose reply was lost waits for the core's `started`. */
export const ORPHAN_START_MS = 30_000;

export interface SshChild {
  stdin: Writable;
  stdout: Readable;
  stderr: Readable;
  on(event: "error", fn: (err: Error) => void): unknown;
  on(event: "close", fn: () => void): unknown;
  kill(): unknown;
}

/** What the core says about one core-owned chat. */
export type RoomMessage = RoomPush | ({ type: "roomDeleted" } & RoomDeleted);

export interface RemoteCoreDeps {
  /** `user@host` (+ container) for the badge and messages. */
  label: string;
  /** Spawns the ssh child (fixed argv: core-store.ts `sshArgs`). */
  spawn: () => SshChild;
  /** This install's persistent shell id (`@bean/host` shellClientId). */
  shellId: string;
  /** Shown while ssh can't attach unattended (core-store.ts `oneTimeCommand`). */
  setupCommand: string;
  /** Runs `bean-core` on the core's machine from a terminal here (core-store.ts `coreCli`): a contract
   * mismatch offers `<cli> update --yes`, About its rollback. */
  cli?: string;
  /** The core's ssh host and container, for the renderer's copyable ssh commands (#1534). */
  target?: { host: string; container?: string };
  onPush: (mountId: string, kind: MountPushKind, payload: unknown) => void;
  /** A core-wide event (#1330: a bot started/stopped) — not per chat, never replayed. */
  onEvent?: (kind: string, payload: unknown) => void;
  /** A core-owned chat changed, or is gone (#1890): never replayed, the chat subscribes again on attach. */
  onRoom?: (m: RoomMessage) => void;
  onStatus: (status: CoreStatus) => void;
  /** This machine's OS idle time (s), sent with each heartbeat for the core's safe attach. */
  idleSeconds?: () => number | undefined;
  /** Reconnect backoff (tests shorten it). */
  retryMs?: readonly number[];
}

/** What this computer is, told on `attach`; nothing on a platform the core has no name for. */
const DEVICE = ({ darwin: "mac", win32: "windows" } as Partial<Record<NodeJS.Platform, DeviceKind>>)[process.platform];
export const SHELL_DEVICE: { device?: { kind: DeviceKind } } = DEVICE ? { device: { kind: DEVICE } } : {};
/** What this shell announces on `attach` (#1531): grows as the features it names land. */
export const SHELL_ATTACH_FEATURES: readonly ShellFeature[] = ["routineDrafts", "noteLink", "coordinationCards", "sproutRunOnce"];

/** Stop/cancel controls: never stuck behind reads or uploads waiting for an in-flight slot (#1531). */
const STOP_OPS = new Set(["chatStop", "roomStop", "routineStop", "delegateCancel", "liveStop", "liveInterrupt", "routinesCancelBuild", "chatopsStop"]);
export const isStopCall = (op: string, args: readonly unknown[]): boolean =>
  STOP_OPS.has(op) || (op === "planControl" && (args[1] === "cancel" || args[1] === "stop"));

/** JSON turns a trailing `undefined` into `null`, which an `opt(...)` guard refuses: drop them (an explicit `null` stays). */
export function trimTrailingUndefined(args: readonly unknown[]): unknown[] {
  let n = args.length;
  while (n > 0 && args[n - 1] === undefined) n--;
  return args.slice(0, n);
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const lastLine = (s: string): string | undefined => s.trim().split("\n").filter(Boolean).pop()?.slice(0, 300);

export function createRemoteCore(deps: RemoteCoreDeps) {
  type State = Extract<CoreStatus, { kind: "remote" }>["state"];
  let state: State = "connecting";
  let message: string | undefined;
  /** A mismatch where this shell is the older side: updating the core wouldn't help. */
  let shellOlder = false;
  let child: SshChild | undefined;
  let handshake: Handshake | undefined;
  let generation: number | undefined;
  let everAttached = false;
  let stopped = false;
  let failures = 0;
  let beat: ReturnType<typeof setInterval> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let nextId = 1;
  // A `busy` core: the generation a Take over must name (main-only), what the renderer shows.
  let busyGeneration: number | undefined;
  let busyInfo: { working: boolean; activeAt?: number; staleTakeover?: boolean } | undefined;
  /** Take over's one-shot: the next attach names this generation. */
  let takeover: number | undefined;
  /** The current connection was a Take over (its `busy` = the other machine changed meanwhile). */
  let tookOver = false;
  // A delegate, chat sprout or live session start, as its `started` push will name it. A live start
  // is paired only by its own requestId (#1451) — never by agent or project, which a newer start of
  // the same agent in that chat would share; one without a requestId isn't recovered.
  type Start = { kind: "delegate"; mountId: string; projectPath: string; instruction: string }
    | { kind: "sprout"; mountId: string; name: string }
    | { kind: "live"; mountId: string; requestId: string; handedOver?: number };
  type Settle = { resolve: (v: unknown) => void; reject: (e: Error) => void };
  const pending = new Map<number, Settle & { start?: Start }>();
  /** Calls past the core's MAX_IN_FLIGHT wait here (a window opening fires dozens at once); sent as answers
   * free slots — stop/cancel controls first (`urgent`), each lane in order. */
  type Queued = { op: string; args: unknown[]; send: () => void; reject: (e: Error) => void };
  const urgent: Queued[] = [];
  const queued: Queued[] = [];
  const pump = (): void => {
    while (pending.size < MAX_IN_FLIGHT && (urgent.length > 0 || queued.length > 0)) (urgent.shift() ?? queued.shift())!.send();
  };
  // The renderer learns a delegate's task id (a sprout run's job id) only from its start's reply. A drop
  // can lose that reply after the core started it, so an in-flight start isn't failed: it waits
  // ("orphan") for the core's `started` push for the same chat and request — live before the drop, or
  // in the resume replay — and resolves as the reply would have. Never re-sent: starts aren't.
  const orphans: Array<Start & Settle> = [];
  /** `started` pushes whose start reply hasn't arrived (yet): what an orphan matches against. */
  const unclaimed: Array<Start & { id: string }> = [];
  let orphanTimer: ReturnType<typeof setTimeout> | undefined;
  /** Last seq applied per chat: sent with each heartbeat and on resume, so the core replays only the rest. */
  const acks: Record<string, number> = {};

  const status = (): CoreStatus => ({
    kind: "remote", host: deps.label, state,
    ...(message ? { message } : {}),
    // The setup hint only while ssh has never attached: after that, a drop is the network, not the keys.
    ...(!everAttached && state === "reconnecting" ? { command: deps.setupCommand } : {}),
    // A mismatch: the box's own update needs no attach (and takes any contract) — the recovery,
    // unless this shell is the older side (#1883).
    ...(state === "mismatch" && !shellOlder && deps.cli ? { command: `${deps.cli} update --yes` } : {}),
    ...(deps.cli ? { cli: deps.cli } : {}),
    ...(deps.target ? { target: deps.target } : {}),
    ...(state === "busy" ? busyInfo : {}),
  });
  const setState = (next: State, msg?: string): void => {
    state = next;
    message = msg;
    if (next !== "busy") { busyGeneration = undefined; busyInfo = undefined; }
    deps.onStatus(status());
  };
  const write = (c: SshChild, m: unknown): boolean => {
    const frame = encodeFrame(m);
    if (!frame) return false;
    c.stdin.write(frame);
    return true;
  };
  /** `asked` = the request, `seen` = a `started` event. The core keeps mount and instruction as sent but
   * resolves an empty project ("no project") to its own scratch workspace, which this side can't know. */
  const sameStart = (seen: Start, asked: Start): boolean => {
    if (seen.mountId !== asked.mountId) return false;
    if (seen.kind === "sprout" || asked.kind === "sprout") return seen.kind === "sprout" && asked.kind === "sprout" && seen.name === asked.name;
    if (seen.kind === "live" || asked.kind === "live") return seen.kind === "live" && asked.kind === "live" && seen.requestId === asked.requestId;
    return seen.instruction === asked.instruction && (asked.projectPath === "" || seen.projectPath === asked.projectPath);
  };
  const startOf = (op: string, args: unknown[]): Start | undefined => {
    if (op === "chatSproutRun") {
      const [name, , mountId] = args;
      return typeof name === "string" && typeof mountId === "string" ? { kind: "sprout", mountId, name } : undefined;
    }
    const [req, mountId] = args;
    if (op === "liveStart") {
      return isObj(req) && typeof req.requestId === "string" && typeof mountId === "string" ? { kind: "live", mountId, requestId: req.requestId } : undefined;
    }
    if (op !== "delegateStart" || !isObj(req) || typeof mountId !== "string") return undefined;
    const { projectPath, instruction } = req;
    return typeof projectPath === "string" && typeof instruction === "string" ? { kind: "delegate", mountId, projectPath, instruction } : undefined;
  };
  /** The id a start's reply carries: a delegate's task id, a sprout run's `{ jobId }`, a live session's `{ sessionId }`. */
  const replyId = (v: unknown): unknown => (isObj(v) ? v.jobId ?? v.sessionId : v);
  /** Pairs orphans with `started` events seen for them, oldest first. */
  const matchOrphans = (): void => {
    for (let i = 0; i < orphans.length;) {
      const o = orphans[i]!;
      const j = unclaimed.findIndex((u) => sameStart(u, o));
      if (j < 0) { i++; continue; }
      const [u] = unclaimed.splice(j, 1);
      orphans.splice(i, 1);
      o.resolve(u!.kind === "sprout" ? { jobId: u!.id } : u!.kind === "live" ? { sessionId: u!.id, handedOver: u!.handedOver ?? 0 } : u!.id);
    }
  };
  const failOrphans = (why: string): void => {
    clearTimeout(orphanTimer);
    for (const o of orphans.splice(0)) o.reject(new Error(why));
  };
  const failPending = (why: string): void => {
    for (const p of pending.values()) {
      if (p.start) orphans.push({ ...p.start, resolve: p.resolve, reject: p.reject });
      else p.reject(new Error(why));
    }
    pending.clear();
    for (const q of [...urgent.splice(0), ...queued.splice(0)]) q.reject(new Error(why)); // never sent, so never run
    matchOrphans();
  };
  /** Ends the current child: its late frames and exit are ignored from here on. */
  const drop = (): void => {
    clearInterval(beat);
    beat = undefined;
    generation = undefined;
    clearTimeout(orphanTimer);
    const c = child;
    child = undefined;
    if (c) { c.stdin.end(); c.kill(); }
    failPending(`Lost the connection to ${deps.label}.`);
  };
  const stopFor = (next: State, msg?: string): void => {
    stopped = true;
    clearTimeout(retry);
    drop();
    failOrphans(`Lost the connection to ${deps.label} before the core confirmed the start.`);
    setState(next, msg);
  };
  const mismatch = (msg: string, older?: "core" | "shell"): void => {
    shellOlder = older === "shell";
    stopFor("mismatch", msg);
  };
  const retryLater = (why: string | undefined): void => {
    if (stopped) return;
    const steps = deps.retryMs ?? RETRY_MS;
    const delay = steps[Math.min(failures, steps.length - 1)]!;
    failures++;
    setState("reconnecting", why ?? message);
    retry = setTimeout(connect, delay);
  };
  const lost = (c: SshChild, stderr: string): void => {
    if (child !== c) return;
    drop();
    retryLater(lastLine(stderr));
  };

  const onFrame = (c: SshChild, m: unknown): void => {
    if (child !== c || !isObj(m)) return;
    switch (m.type) {
      case "attached": {
        const check = checkHandshake(m.handshake);
        if (!check.ok) return mismatch(check.message, check.reason === "version" ? check.older : undefined);
        if (typeof m.generation !== "number") return mismatch("The core sent a malformed attach reply.");
        handshake = check.handshake;
        generation = m.generation;
        everAttached = true;
        failures = 0;
        write(c, { type: "resume", acks });
        // The replay above carries any `started` an orphan waits for; one that never comes was never run.
        if (orphans.length > 0) {
          orphanTimer = setTimeout(() => failOrphans(`${deps.label} never confirmed that start — it didn't run.`), ORPHAN_START_MS);
        }
        beat = setInterval(() => {
          if (child !== c) return;
          let idleS: number | undefined;
          try { idleS = deps.idleSeconds?.(); } catch { idleS = undefined; }
          const known = typeof idleS === "number" && Number.isFinite(idleS) && idleS >= 0;
          write(c, { type: "heartbeat", acks, ...(known ? { idleS } : {}) });
        }, HEARTBEAT_MS);
        return setState("attached");
      }
      case "result": {
        const p = typeof m.id === "number" ? pending.get(m.id) : undefined;
        if (!p) return; // a late answer to a call already failed by a drop
        pending.delete(m.id as number);
        if (p.start && m.ok === true) {
          const id = replyId(m.value);
          const i = unclaimed.findIndex((u) => u.id === id);
          if (i >= 0) unclaimed.splice(i, 1);
        }
        if (m.ok === true) p.resolve(m.value);
        else p.reject(new Error(typeof m.error === "string" ? m.error : "The core refused the call."));
        return pump();
      }
      case "push": {
        if (typeof m.mountId !== "string" || typeof m.seq !== "number" || typeof m.kind !== "string") return;
        acks[m.mountId] = m.seq;
        const p = m.payload as Record<string, unknown> | null;
        deps.onPush(m.mountId, m.kind as MountPushKind, m.payload);
        const seen: (Start & { id: string }) | undefined = !isObj(p) ? undefined
          : m.kind === "delegate" && p.type === "started" && typeof p.taskId === "string"
            && typeof p.projectPath === "string" && typeof p.instruction === "string"
            ? { kind: "delegate", mountId: m.mountId, id: p.taskId, projectPath: p.projectPath, instruction: p.instruction }
          : m.kind === "sprout" && p.status === undefined && typeof p.jobId === "string" && typeof p.name === "string"
            ? { kind: "sprout", mountId: m.mountId, id: p.jobId, name: p.name }
          : m.kind === "live" && p.type === "started" && typeof p.sessionId === "string" && typeof p.requestId === "string"
            ? { kind: "live", mountId: m.mountId, id: p.sessionId, requestId: p.requestId, ...(typeof p.handedOver === "number" ? { handedOver: p.handedOver } : {}) }
          : undefined;
        if (seen) {
          unclaimed.push(seen);
          if (unclaimed.length > 32) unclaimed.shift();
          matchOrphans();
        }
        return;
      }
      case "event":
        if (typeof m.kind === "string") deps.onEvent?.(m.kind, m.payload);
        return;
      case "room":
      case "roomDeleted":
        if (typeof m.chatId === "string") deps.onRoom?.(m as unknown as RoomMessage); // the push's contract check drops a malformed one
        return;
      case "revoked":
        return stopFor("revoked");
      case "busy": {
        // Malformed = a bad frame (retried with a safe attach), never a generation to take over with.
        if (!(Number.isSafeInteger(m.generation) && (m.generation as number) > 0 && typeof m.working === "boolean")) {
          message = "The core sent a malformed busy reply.";
          return lost(c, "");
        }
        const idleS = m.idleS;
        const activeAt = typeof idleS === "number" && Number.isFinite(idleS) && idleS >= 0 ? Date.now() - idleS * 1000 : undefined;
        busyGeneration = m.generation as number;
        busyInfo = { working: m.working, ...(activeAt !== undefined ? { activeAt } : {}), ...(tookOver ? { staleTakeover: true } : {}) };
        return stopFor("busy");
      }
      case "error": {
        const why = typeof m.message === "string" ? m.message.slice(0, 300) : "The core closed the connection.";
        // A refused contract version comes with the core's handshake: blocking, no retry.
        if (m.handshake !== undefined) {
          const check = checkHandshake(m.handshake);
          if (check.ok) return mismatch(why);
          if (check.reason !== "version") return mismatch(check.message);
          // A newer core's own words are kept; the advice is added when they aren't already ours.
          return mismatch(check.older === "shell" && why !== check.message ? `${why} ${check.message}` : check.message, check.older);
        }
        message = why; // shown once the close lands
        return;
      }
    }
  };

  function connect(): void {
    clearTimeout(retry);
    if (stopped || child) return;
    if (state !== "connecting") setState(everAttached ? "reconnecting" : state, message);
    // Consumed before the spawn: a failed one retries safely, like a drop.
    tookOver = takeover !== undefined;
    const how = tookOver ? { ifFree: false, takeoverGeneration: takeover } : { ifFree: true };
    takeover = undefined; // one shot: a retry after a drop attaches safely again
    let c: SshChild;
    try { c = deps.spawn(); } catch (err) {
      return retryLater(lastLine(err instanceof Error ? err.message : "") ?? "Couldn't start ssh.");
    }
    child = c;
    let stderr = "";
    c.stderr.on("data", (d: Buffer) => { stderr = (stderr + d.toString("utf8")).slice(-4000); });
    c.stdout.on("data", frameReader((m) => onFrame(c, m), (why) => { message = `The core sent a bad frame: ${why}`; lost(c, ""); }));
    c.stdin.on("error", () => {}); // EPIPE when ssh dies; its close handles the rest
    c.on("error", (err) => lost(c, `${stderr}\n${err.message}`));
    c.on("close", () => lost(c, stderr));
    write(c, { type: "attach", shellId: deps.shellId, contract: CONTRACT_RANGE.max, minContract: CONTRACT_RANGE.min, maxContract: CONTRACT_RANGE.max, ...how, features: SHELL_ATTACH_FEATURES, ...SHELL_DEVICE });
  }

  return {
    connect,
    status,
    handshake: (): Handshake | undefined => (generation === undefined ? undefined : handshake),
    /** One remote-safe operation; rejects at once while not attached (the composer is read-only then). */
    call: (op: string, rawArgs: unknown[]): Promise<unknown> => {
      const args = trimTrailingUndefined(rawArgs);
      const c = child;
      if (!c || generation === undefined) {
        const why = state === "busy" ? `Another machine is using ${deps.label}.`
          : state === "revoked" ? `${deps.label} was taken over by another machine.`
          : state === "mismatch" ? message ?? `${deps.label} runs a different contract version.`
          : `Not connected to ${deps.label} — reconnecting.`;
        return Promise.reject(new Error(why));
      }
      // A Stop for a turn still waiting for a slot: that turn is dropped unsent and fails like any unsent
      // call (so its history stays unacknowledged for the next turn), and the Stop has nothing to send.
      // Queued behind its turn, the Stop would arrive only after that turn had run.
      const stop = isObj(args[0]) ? args[0] : {};
      if (op === "chatStop" || (op === "roomStop" && typeof stop.turnId === "string")) {
        const i = queued.findIndex((q) => isObj(q.args[0]) && (op === "chatStop" ? q.op === "chat" && q.args[1] === args[0] && q.args[0].turnId === args[1]
          : q.op === "roomSend" && q.args[0].chatId === stop.chatId && q.args[0].clientMsgId === stop.turnId));
        if (i >= 0) {
          queued.splice(i, 1)[0]!.reject(new Error("Stopped before it was sent."));
          return Promise.resolve(op === "roomStop" ? { ok: true } : undefined);
        }
      }
      const start = startOf(op, args);
      return new Promise((resolve, reject) => {
        const send = (): void => {
          const id = nextId++;
          pending.set(id, { resolve, reject, ...(start ? { start } : {}) });
          if (!write(c, { type: "call", id, op, args })) {
            pending.delete(id);
            reject(new Error("That request is too large to send to the core."));
          }
        };
        const lane = isStopCall(op, args) ? urgent : queued;
        // Never ahead of an earlier call in its own lane, nor a normal call ahead of a waiting stop.
        if (pending.size < MAX_IN_FLIGHT && urgent.length === 0 && lane.length === 0) send();
        else lane.push({ op, args, send, reject });
      });
    },
    /** "Take back" after a takeover, "Check again" while busy: a safe attach — the core gives it the
     * core only if the other machine is free, else answers `busy`. */
    takeBack: (): void => {
      if (state !== "revoked" && state !== "busy") return;
      stopped = false;
      failures = 0;
      setState("connecting");
      connect();
    },
    /** "Take over" while busy: one attach naming the generation the user saw. */
    takeOver: (): void => {
      if (state !== "busy" || busyGeneration === undefined) return;
      takeover = busyGeneration;
      stopped = false;
      failures = 0;
      setState("connecting");
      connect();
    },
    /** Quit or switch: a deliberate detach — the core releases this shell's chats now. Busy or revoked
     * there's no connection, so nothing is sent (the other machine's chats aren't this shell's). */
    detach: (): void => {
      if (child && generation !== undefined) write(child, { type: "detach" });
      stopped = true;
      clearTimeout(retry);
      drop();
      failOrphans(`Detached from ${deps.label}.`);
    },
  };
}

export type RemoteCore = ReturnType<typeof createRemoteCore>;

/** How often an attached remote shell re-reads the core's pending Home posts (#961). */
export const HOME_POLL_MS = 60_000;

/** A remote shell's Home count (#961): the core sends it no job feed, so the shell asks `homePending`
 * on every attach, on a bounded poll while attached, and after a transcript save (it may have
 * drained). Only the latest read's reply counts: one from an earlier connection or overtaken by a
 * newer read is discarded. */
export function createRemoteHomePoll(deps: {
  call: (op: string, args: unknown[]) => Promise<unknown>;
  onCount: (n: number) => void;
  pollMs?: number;
}) {
  let latest = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  const check = (): void => {
    if (timer === undefined) return; // not attached
    const mine = ++latest;
    deps.call("homePending", []).then((n) => {
      if (mine === latest && typeof n === "number" && Number.isInteger(n) && n >= 0) deps.onCount(n);
    }, () => {});
  };
  return {
    attached: (): void => {
      clearInterval(timer);
      timer = setInterval(check, deps.pollMs ?? HOME_POLL_MS);
      check();
    },
    detached: (): void => {
      latest++;
      clearInterval(timer);
      timer = undefined;
    },
    check,
  };
}

const SHELL_OPS: ReadonlySet<string> = new Set(Object.keys(REMOTE_OPS));

/** Ops only the chat window makes (all mount-scoped): another window's call is refused here, as the
 * local host refuses one for a mount it doesn't hold — the core can't tell this shell's windows apart. */
const CHAT_WINDOW_OPS = new Set([
  "chatAttach", "chatRelease", "chat", "chatStop", "chatThreadGet", "chatUnbind", "chatReconnect", "chatAdopt",
  "chatReact", "chatGatherContext", "delegateStart", "chatSproutRun", "chatTodoDispatch", "delegateCancel",
  "delegateRevoke", "liveStart", "liveSend", "liveStop", "liveInterrupt", "liveBotSteer", "liveResume", "liveBoundAttach", "liveBoundSelect", "chatPreviewFile", "deskContinue", "deskContinueLink", "deskContinueRelink", "planStart", "planControl", "planReassign",
  "syncedChatList", "syncedChatGet", "syncedChatSend", "syncedChatResume",
  // #1539: the history sidebar (no mount) and the mount-owned cards and staging.
  "chatThreadList", "chatThreadSearch", "chatThreadDelete", "chatThreadStar", "chatThreadRename", "chatThreadGroup", "chatThreadGroupRename",
  "sendToDestination", "routineDraftSave", "planGraduate", "chatStageImage", "chatBoardConfirm", "chatGroupPauseConfirm",
  "roomSubscribe", "roomLoadOlder", "roomUnsubscribe", "roomIntent", "homeMarkSeen",
  "roomSend", "roomStop", "roomQueue", "roomDocument", "roomCard",
]);

/** The IPC adapter for a remote core: the remote-safe core channels go over the wire, with the chat
 * mounts' windows tracked here so the core's pushes reach the window that holds each chat. Every other
 * core or host-bound channel rejects; the renderer hides host-bound controls (`useCapabilities`, #812). Each call passes the contract
 * first, as the local adapter's do. Both an invoke handler and a send listener are registered per
 * remote op (whichever the preload uses is the one that fires); a send's failure is only logged. */
export function registerRemoteIpc(electronIpc: IpcLike, deps: {
  core: Pick<RemoteCore, "call" | "handshake">;
  /** This shell's version: a refusal suggests updating the core only when the core is older. */
  shellVersion?: string;
  /** mount id → the webContents id that attached it. */
  mounts: Map<string, number>;
  /** A Settings save went through on the core. */
  onConfigSaved?: () => void;
  /** A chat was opened on the core, or Home seen: bubbles may now name their chat, and Home's count may have changed (#961). */
  onChatSeen?: () => void;
  /** A persona save went through (#1541): the saved name, for the windows' `personaChanged` and the Home bubble. */
  onPersonaSaved?: (name: string) => void;
  /** Whether a client is the chat window: the only one that may make chat ops. */
  isChatClient: (clientId: number) => boolean;
  /** Bean's turn in the chat a mount views (#1923), whichever window asked: `turn` = the one that runs, none = it is over. `failed` =
   * the last one's failure is in the chat now. */
  onBeanTurn?: (mountId: string, turn: { id: string } | undefined, failed?: boolean) => void;
  /** A bubble's dismiss: local only — the core has no job list for this shell. */
  dismissTask?: (id: unknown) => void;
  /** A chat this shell held was released (its work stops on the core). */
  onRelease?: (mountId: string) => void;
}) {
  const ipc = guardIpc(electronIpc, []);
  // mount id → the thread it writes, read off the chat calls passing through (#1887) and kept after the release, for a late
  // click; never an off-the-record chat's.
  const threads = new Map<string, string>();
  const learnThread = (key: string, args: unknown[], result: unknown): void => {
    const mountId = args[1];
    if (typeof mountId !== "string" || !isObj(result) || typeof result.id !== "string") return;
    if (key === "chatThreadGet" || key === "chatAdopt") threads.set(mountId, result.id);
  };
  // mount id → the core-owned chat it views (#1890): room messages name only the chat. `incarnation` = once the core answered.
  type View = Partial<RoomKey> & { chatId: string; turn?: RoomMeta["turn"] };
  const views = new Map<string, View>();
  const showTurn = (mountId: string, view: View, meta: Partial<RoomMeta>): void => {
    if (meta.turn) view.turn = meta.turn; // kept once it is over: its failure is told after it
    deps.onBeanTurn?.(mountId, meta.turn);
  };
  /** Mounts whose chat is a saved room: they outlive their view, however often the page reloads before it views the chat again. */
  const roomMounts = new Set<string>();
  /** Subscribes: noted before the call, since the chat's changes may beat its answer. */
  const subscribe = (args: unknown[]): Promise<unknown> => {
    const [chatId, opts] = args as [string, { mountId: string }];
    const view: View = { chatId };
    views.set(opts.mountId, view);
    return deps.core.call("roomSubscribe", args).then((r) => {
      if (!isObj(r)) return r;
      if (typeof r.incarnation === "string") view.incarnation = r.incarnation;
      if (isObj(r.meta)) { // an off-the-record chat is never one to click back to
        if (r.meta.notSaved === true) threads.delete(opts.mountId); else threads.set(opts.mountId, chatId);
        if (r.meta.notSaved !== true && deps.mounts.has(opts.mountId)) roomMounts.add(opts.mountId); else roomMounts.delete(opts.mountId);
        deps.onChatSeen?.();
        if (deps.mounts.has(opts.mountId)) showTurn(opts.mountId, view, r.meta as Partial<RoomMeta>);
      }
      return r;
    }, (err: unknown) => {
      if (views.get(opts.mountId) === view) views.delete(opts.mountId);
      throw err;
    });
  };
  const forget = (mountId: string): void => {
    deps.mounts.delete(mountId);
    views.delete(mountId);
    roomMounts.delete(mountId);
    deps.onRelease?.(mountId);
  };
  const call = (key: string, sender: number, args: unknown[]): Promise<unknown> => {
    if (CHAT_WINDOW_OPS.has(key) && !deps.isChatClient(sender)) return Promise.reject(new Error(`${key} is only for the chat window.`));
    // The live handshake (#1531): not attached = the call's own offline/busy/revoked error wins (and a
    // chat's mount is still recorded for the reattach); attached to a core without the op = refused here.
    const h = deps.core.handshake();
    if (h !== undefined && !coreSupportsOp(h, key, SHELL_OPS)) {
      const behind = deps.shellVersion !== undefined && compareVersions(h.core, deps.shellVersion) < 0;
      return Promise.reject(new Error(behind ? `${key} needs a newer core — update the core in About.` : `${key} isn't available on remote cores yet.`));
    }
    const mountId = args[0];
    // Recorded before the call: a chat opened while reconnecting is attached again once the core is back.
    if (key === "chatAttach" && typeof mountId === "string") deps.mounts.set(mountId, sender);
    if (key === "chatRelease" && typeof mountId === "string" && deps.mounts.get(mountId) === sender) {
      forget(mountId);
    }
    if (key === "roomSubscribe") return subscribe(args);
    if (key === "roomUnsubscribe" && typeof args[1] === "string") views.delete(args[1]);
    // saveNoteImage (#1541): the channel's bytes can't ride JSON, so they go as canonical base64 (the core decodes and re-checks).
    if (key === "saveNoteImage") {
      const bytes = args[0];
      if (!(bytes instanceof Uint8Array) || bytes.byteLength > MAX_NOTE_IMAGE_BYTES) return Promise.reject(new Error("image is larger than 10 MB"));
      return deps.core.call(key, [Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64")]);
    }
    const done = deps.core.call(key, args).then((v) => { learnThread(key, args, v); return v; });
    if (key === "savePersona") {
      const name = isObj(args[0]) && typeof args[0].name === "string" ? args[0].name.trim() : "";
      return done.then((v) => { deps.onPersonaSaved?.(name || "Bean"); return v; });
    }
    const after = key === "saveConfig" ? deps.onConfigSaved : key === "homeMarkSeen" ? deps.onChatSeen : undefined;
    return after ? done.then((v) => { after(); return v; }) : done;
  };
  for (const [key, c] of Object.entries(CHANNEL_CONTRACT)) {
    if (c.owner === "shell") continue;
    const channel = IPC[key as keyof typeof IPC];
    if (key === "handshake") {
      ipc.handle(channel, () => {
        const h = deps.core.handshake();
        if (!h) throw new Error("Not connected to the core — reconnecting.");
        return h;
      });
    } else if (key === "dismissTask") {
      ipc.on(channel, (_e, id: unknown) => deps.dismissTask?.(id));
    } else if (Object.hasOwn(REMOTE_OPS, key)) {
      ipc.handle(channel, (e, ...args: unknown[]) => call(key, e.sender.id, args));
      ipc.on(channel, (e, ...args: unknown[]) => {
        call(key, e.sender.id, args).catch((err: unknown) => console.warn(`bean: ${key} on the remote core failed —`, err instanceof Error ? err.message : err));
      });
    } else {
      ipc.handle(channel, () => { throw new Error(`${key} isn't available on remote cores yet.`); });
      // A send-style call would otherwise vanish without a trace.
      ipc.on(channel, () => { console.warn(`bean: ${key} isn't available on remote cores yet — dropped.`); });
    }
  }
  const release = (mountId: string): void => {
    forget(mountId);
    deps.core.call("chatRelease", [mountId]).catch(() => {});
  };
  return {
    /** The thread a chat (mount) writes, or wrote, once a load or save told this shell. */
    threadOf: (mountId: string): string | undefined => threads.get(mountId),
    /** After every (re)attach: the core keeps a reconnecting shell's chats, but a chat opened while it was
     * away never reached it. A chat it already holds is refused there, harmlessly. */
    reattach: (): void => {
      for (const mountId of deps.mounts.keys()) {
        deps.core.call("chatAttach", [mountId]).catch(() => {});
      }
    },
    /** A chat window closed: release its chats on the core (their work stops), like a local window close. */
    releaseClient: (sender: number): void => {
      for (const [mountId, s] of deps.mounts) {
        if (s !== sender) continue;
        release(mountId);
      }
    },
    /** Its page reloaded (#1890): a chat it views in a room only loses the view, and the core keeps its work and cards for the
     * new page, which asks for the same mount. Any other chat is released. */
    reloadClient: (sender: number): void => {
      for (const [mountId, s] of deps.mounts) {
        if (s !== sender) continue;
        if (!roomMounts.has(mountId)) { release(mountId); continue; } // a private chat's too: the new page can't ask for it
        const view = views.get(mountId);
        if (!view) continue;
        views.delete(mountId);
        if (view.incarnation) deps.core.call("roomUnsubscribe", [{ chatId: view.chatId, incarnation: view.incarnation }, mountId]).catch(() => {});
      }
    },
    /** A room message goes to the chat that views it. */
    onRoom: (m: RoomMessage, push: Pick<Push, "send">): void => {
      for (const [mountId, view] of [...views]) {
        if (view.chatId !== m.chatId) continue;
        if ("ops" in m && m.ops.some((op) => op.op === "meta" && op.meta.notSaved)) roomMounts.delete(mountId); // went off the record
        for (const op of "ops" in m && deps.mounts.has(mountId) ? m.ops : []) {
          if (op.op === "meta") showTurn(mountId, view, op.meta);
          else if (op.op === "put" && op.row.kind === "status" && op.row.tone === "error" && isObj(op.row.retry) && op.row.retry.turn === view.turn?.rowId) deps.onBeanTurn?.(mountId, undefined, true);
        }
        if (m.type === "room") { push.send(mountId, IPC.roomChanged, m); continue; }
        views.delete(mountId);
        roomMounts.delete(mountId);
        const { type: _t, ...gone } = m;
        push.send(mountId, IPC.roomDeleted, gone);
      }
    },
  };
}
