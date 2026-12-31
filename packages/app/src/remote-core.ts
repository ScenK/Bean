import type { Readable, Writable } from "node:stream";
import { compareVersions, MAX_NOTE_IMAGE_BYTES } from "@bean/core";
import {
  checkHandshake, CONTRACT_RANGE, coreSupportsOp, encodeFrame, frameReader, MAX_IN_FLIGHT, MAX_REMOTE_SHELLS, PHONE_ONLY, PHONE_OPS, REMOTE_OPS,
  type DeviceKind, type Handshake, type HandshakeCheck, type MountPushKind, type RoomDeleted, type RoomKey, type RoomMeta, type RoomPush, type ShellFeature,
} from "@bean/host";
import { APP_CORE, IPC, type CoreStatus } from "./channels.js";
import { CHANNEL_CONTRACT, guardIpc, type IpcLike } from "./channel-contract.js";
import type { ShownNow } from "./device-attention.js";
import type { Push } from "./push.js";

// The shell side of a remote attach (#811): one `ssh <host> bean-core attach` child carries every window's
// calls and the core's pushes as length-prefixed JSON frames (@bean/host remote.ts). The core is the
// gate (default-deny REMOTE_OPS, generation checks); this side only keeps the connection: attach →
// resume past its acks → heartbeat every 10 s. A lost connection retries with backoff (the core keeps
// the chats for its 30-minute grace, and their work past it, and replays what was missed), and so does a full
// core (`shell_limit`); a contract version mismatch stops for good until the user acts. Several shells share a
// core (#1972). One from before that takes a single shell: every attach says `ifFree: true`, so this shell never
// pushes another off it, and its `busy` / `revoked` stop here like a mismatch.

/** Same beat the core's watchdog expects (HEARTBEAT_TIMEOUT_MS is 30 s). */
export const HEARTBEAT_MS = 10_000;
const RETRY_MS = [2_000, 5_000, 10_000, 30_000];

export interface SshChild {
  stdin: Writable;
  stdout: Readable;
  stderr: Readable;
  on(event: "error", fn: (err: Error) => void): unknown;
  /** `code` = ssh's exit code, which is the remote command's own; null = killed. */
  on(event: "close", fn: (code: number | null) => void): unknown;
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
  /** This machine's OS idle time (s), sent with each heartbeat: with `attention` it says whether someone is looking, and a core from
   * before #1972 decides by it whether another shell may take it. */
  idleSeconds?: () => number | undefined;
  /** What the person here looks at (#1975), sent with each heartbeat. */
  attention?: () => ShownNow;
  /** Reconnect backoff (tests shorten it). */
  retryMs?: readonly number[];
}

/** What this computer is, told on `attach`; nothing on a platform the core has no name for. */
const DEVICE = ({ darwin: "mac", win32: "windows" } as Partial<Record<NodeJS.Platform, DeviceKind>>)[process.platform];
export const SHELL_DEVICE: { device?: { kind: DeviceKind } } = DEVICE ? { device: { kind: DEVICE } } : {};
/** What this shell announces on `attach` (#1531): grows as the features it names land. */
export const SHELL_ATTACH_FEATURES: readonly ShellFeature[] = ["routineDrafts", "noteLink", "coordinationCards", "sproutRunOnce"];

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Stop/cancel controls: never stuck behind reads or uploads waiting for an in-flight slot (#1531). */
const STOP_OPS = new Set(["roomStop", "routineStop", "routinesCancelBuild", "chatopsStop"]);
export const isStopCall = (op: string, args: readonly unknown[]): boolean =>
  STOP_OPS.has(op)
  || (op === "roomLive" && isObj(args[0]) && (args[0].do === "end" || args[0].do === "interrupt"))
  || (op === "roomPlan" && isObj(args[0]) && (args[0].do === "stop" || args[0].do === "pause"))
  || (op === "roomRelay" && isObj(args[0]) && args[0].enabled === false);

/** JSON turns a trailing `undefined` into `null`, which an `opt(...)` guard refuses: drop them (an explicit `null` stays). */
export function trimTrailingUndefined(args: readonly unknown[]): unknown[] {
  let n = args.length;
  while (n > 0 && args[n - 1] === undefined) n--;
  return args.slice(0, n);
}

/** What the bridge on the core's machine exits with (attach-bridge.ts), and a shell that can't run it (126, 127). ssh worked, so
 * the setup command wouldn't help. */
const exitCopy = (code: number | null, host: string): string | undefined => {
  switch (code) {
    case 78: return `Device access is off on ${host}. Turn it on there in Settings → Other devices.`;
    case 79: return `Bean isn't available on ${host}. Open it there, and check that it's using its own core.`;
    case 77: return `Bean on ${host} can't take connections right now. Check Settings → Other devices there.`;
    case 126:
    case 127: return "Bean isn't where this device expects it. On that Mac, open Settings → Other devices and set this device up again.";
    default: return undefined;
  }
};

const lastLine = (s: string): string | undefined => s.trim().split("\n").filter(Boolean).pop()?.slice(0, 300);

export function createRemoteCore(deps: RemoteCoreDeps) {
  type State = Extract<CoreStatus, { kind: "remote" }>["state"];
  let state: State = "connecting";
  let message: string | undefined;
  /** The last try got as far as Bean's side of ssh (a full core, `exitCopy`): the setup command wouldn't help, and `message` is
   * only true of that try. */
  let reached = false;
  const FULL = `${MAX_REMOTE_SHELLS} devices are already connected to ${deps.label}. Disconnect one to continue.`;
  /** A mismatch where this shell is the older side: updating the core wouldn't help. */
  let shellOlder = false;
  /** The core is Bean's Mac app (#1977). */
  let app = false;
  let child: SshChild | undefined;
  /** Why the core refused the current connection, from its `error` frame. */
  let refused: string | undefined;
  let handshake: Handshake | undefined;
  let generation: number | undefined;
  let everAttached = false;
  let stopped = false;
  let failures = 0;
  let beat: ReturnType<typeof setInterval> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let nextId = 1;
  type Settle = { resolve: (v: unknown) => void; reject: (e: Error) => void };
  const pending = new Map<number, Settle>();
  /** Calls past the core's MAX_IN_FLIGHT wait here (a window opening fires dozens at once); sent as answers
   * free slots — stop/cancel controls first (`urgent`), each lane in order. The last slot is only for those, so a Stop
   * never waits for slow calls. */
  type Queued = { op: string; args: unknown[]; send: () => void; reject: (e: Error) => void };
  const urgent: Queued[] = [];
  const queued: Queued[] = [];
  const roomIn = (lane: Queued[]): boolean => pending.size < (lane === urgent ? MAX_IN_FLIGHT : MAX_IN_FLIGHT - 1);
  const pump = (): void => {
    for (;;) {
      const lane = urgent.length > 0 ? urgent : queued;
      if (lane.length === 0 || !roomIn(lane)) return;
      lane.shift()!.send();
    }
  };
  /** Last seq applied per chat: sent with each heartbeat and on resume, so the core replays only the rest. */
  const acks: Record<string, number> = {};

  const status = (): CoreStatus => ({
    kind: "remote", host: deps.label, state,
    ...(message ? { message } : {}),
    // The setup hint only while ssh has never attached: after that, a drop is the network, not the keys.
    ...(!everAttached && !reached && state === "reconnecting" ? { command: deps.setupCommand } : {}),
    // A mismatch: the box's own update needs no attach (and takes any contract) — the recovery,
    // unless this shell is the older side (#1883).
    ...(app && !(state === "mismatch" && shellOlder) ? { app: true as const } : {}),
    ...(state === "mismatch" && !shellOlder && !app && deps.cli ? { command: `${deps.cli} update --yes` } : {}),
    ...(deps.cli ? { cli: deps.cli } : {}),
    ...(deps.target ? { target: deps.target } : {}),
  });
  const setState = (next: State, msg?: string): void => {
    state = next;
    message = msg;
    deps.onStatus(status());
  };
  const write = (c: SshChild, m: unknown): boolean => {
    const frame = encodeFrame(m);
    if (!frame) return false;
    c.stdin.write(frame);
    return true;
  };
  const failPending = (why: string): void => {
    for (const p of pending.values()) p.reject(new Error(why));
    pending.clear();
    for (const q of [...urgent.splice(0), ...queued.splice(0)]) q.reject(new Error(why)); // never sent, so never run
  };
  const heartbeat = (c: SshChild): void => {
    let idleS: number | undefined;
    try { idleS = deps.idleSeconds?.(); } catch { idleS = undefined; }
    const known = typeof idleS === "number" && Number.isFinite(idleS) && idleS >= 0;
    write(c, { type: "heartbeat", acks, ...(known ? { idleS } : {}), ...deps.attention?.() });
  };
  /** Ends the current child: its late frames and exit are ignored from here on. */
  const drop = (): void => {
    clearInterval(beat);
    beat = undefined;
    generation = undefined;
    const c = child;
    child = undefined;
    if (c) { c.stdin.end(); c.kill(); }
    failPending(`Lost the connection to ${deps.label}.`);
  };
  const mismatch = (msg: string, older?: "core" | "shell"): void => {
    shellOlder = older === "shell";
    stopped = true;
    clearTimeout(retry);
    drop();
    setState("mismatch", msg);
  };
  /** The core's handshake is no good here. */
  const refuse = (check: Exclude<HandshakeCheck, { ok: true }>, msg = check.message): void => {
    if (check.reason !== "version") return mismatch(msg);
    app = check.app === true;
    mismatch(app && check.older === "core" ? `${msg} ${APP_CORE}` : msg, check.older);
  };
  const retryLater = (why: string | undefined, got = false): void => {
    if (stopped) return;
    const steps = deps.retryMs ?? RETRY_MS;
    const delay = steps[Math.min(failures, steps.length - 1)]!;
    failures++;
    const next = why ?? (reached ? undefined : message);
    reached = got;
    setState("reconnecting", next);
    retry = setTimeout(connect, delay);
  };
  const lost = (c: SshChild, stderr: string, code: number | null = null): void => {
    if (child !== c) return;
    drop();
    const copy = exitCopy(code, deps.label);
    // The bridge exits 79 whenever the core hangs up: if the core said why, that is the better reason.
    if (copy) retryLater(code === 79 ? refused ?? copy : copy, true);
    else retryLater(lastLine(stderr));
  };

  const onFrame = (c: SshChild, m: unknown): void => {
    if (child !== c || !isObj(m)) return;
    switch (m.type) {
      case "attached": {
        const check = checkHandshake(m.handshake);
        if (!check.ok) return refuse(check);
        if (typeof m.generation !== "number") return mismatch("The core sent a malformed attach reply.");
        handshake = check.handshake;
        app = handshake.app === true;
        generation = m.generation;
        everAttached = true;
        failures = 0;
        reached = false;
        write(c, { type: "resume", acks });
        beat = setInterval(() => { if (child === c) heartbeat(c); }, HEARTBEAT_MS);
        if (deps.attention) heartbeat(c); // a new connection knows nothing of what is on screen
        return setState("attached");
      }
      case "result": {
        const p = typeof m.id === "number" ? pending.get(m.id) : undefined;
        if (!p) return; // a late answer to a call already failed by a drop
        pending.delete(m.id as number);
        if (m.ok === true) p.resolve(m.value);
        else p.reject(new Error(typeof m.error === "string" ? m.error : "The core refused the call."));
        return pump();
      }
      case "push": {
        if (typeof m.mountId !== "string" || typeof m.seq !== "number" || typeof m.kind !== "string") return;
        acks[m.mountId] = m.seq;
        deps.onPush(m.mountId, m.kind as MountPushKind, m.payload);
        return;
      }
      case "event":
        if (typeof m.kind === "string") deps.onEvent?.(m.kind, m.payload);
        return;
      case "room":
      case "roomDeleted":
        if (typeof m.chatId === "string") deps.onRoom?.(m as unknown as RoomMessage); // the push's contract check drops a malformed one
        return;
      // Only a core from before #1972 sends these: it takes one shell at a time.
      case "busy":
      case "revoked":
        return mismatch(`Another machine is using ${deps.label}, and the core there is too old to share. Update it (that stops what's running there), then reopen Bean.`);
      case "error": {
        const why = typeof m.message === "string" ? m.message.slice(0, 300) : "The core closed the connection.";
        // A refused contract version comes with the core's handshake: blocking, no retry.
        if (m.handshake !== undefined) {
          const check = checkHandshake(m.handshake);
          if (check.ok) return mismatch(why);
          if (check.reason !== "version") return refuse(check);
          // A newer core's own words are kept; the advice is added when they aren't already ours.
          return refuse(check, check.older === "shell" && why !== check.message ? `${why} ${check.message}` : check.message);
        }
        if (m.code === "shell_limit") { // ended here, so nothing ssh prints as it closes replaces the reason
          drop();
          return retryLater(FULL, true);
        }
        message = refused = why; // shown once the close lands
        reached = false;
        return;
      }
    }
  };

  function connect(): void {
    clearTimeout(retry);
    if (stopped || child) return;
    if (state !== "connecting") setState(everAttached ? "reconnecting" : state, message);
    let c: SshChild;
    try { c = deps.spawn(); } catch (err) {
      return retryLater(lastLine(err instanceof Error ? err.message : "") ?? "Couldn't start ssh.");
    }
    child = c;
    refused = undefined;
    let stderr = "";
    c.stderr.on("data", (d: Buffer) => { stderr = (stderr + d.toString("utf8")).slice(-4000); });
    let ended = false;
    const read = frameReader((m) => onFrame(c, m), (why) => {
      if (child !== c) return;
      message = `The core sent a bad frame: ${why}`;
      if (!ended) lost(c, "");
    });
    c.stdout.on("data", read);
    // Cut off inside a frame: its close comes next, and ssh's own words or the bridge's exit code say more than this.
    c.stdout.on("end", () => { ended = true; read.end(); });
    c.stdin.on("error", () => {}); // EPIPE when ssh dies; its close handles the rest
    c.on("error", (err) => lost(c, `${stderr}\n${err.message}`));
    c.on("close", (code) => lost(c, stderr, code));
    write(c, { type: "attach", shellId: deps.shellId, contract: CONTRACT_RANGE.max, minContract: CONTRACT_RANGE.min, maxContract: CONTRACT_RANGE.max, ifFree: true, features: SHELL_ATTACH_FEATURES, ...SHELL_DEVICE });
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
        const why = state === "mismatch" ? message ?? `${deps.label} runs a different contract version.`
          : `Not connected to ${deps.label} — reconnecting.`;
        return Promise.reject(new Error(why));
      }
      // A Stop for a turn still waiting for a slot: that turn is dropped unsent, and the Stop has nothing to send.
      // Queued behind its turn, the Stop would arrive only after that turn had run.
      const stop = isObj(args[0]) ? args[0] : {};
      if (op === "roomStop" && typeof stop.turnId === "string") {
        const i = queued.findIndex((q) => q.op === "roomSend" && isObj(q.args[0]) && q.args[0].chatId === stop.chatId && q.args[0].clientMsgId === stop.turnId);
        if (i >= 0) {
          queued.splice(i, 1)[0]!.reject(new Error("Stopped before it was sent."));
          return Promise.resolve({ ok: true });
        }
      }
      // An End takes along the sessions' own starts (a message that opens one too) that still wait for a slot: sent later, they would open again what was ended.
      if (op === "roomLive" && stop.do === "end" && Array.isArray(stop.sessionIds)) {
        const ended = new Set<unknown>(stop.sessionIds);
        for (const q of [...queued]) {
          const ask = isObj(q.args[0]) ? q.args[0] : {};
          if (q.op === "roomAgentSend" && (ask.bean === true || (Array.isArray(ask.to) && ask.to.length > 1))) continue; // others get it too
          if (!ended.has(q.op === "roomAgentSend" || (q.op === "roomLive" && ask.do === "resume") ? ask.clientMsgId : undefined)) continue;
          queued.splice(queued.indexOf(q), 1);
          q.reject(new Error("Stopped before it was sent."));
        }
      }
      return new Promise((resolve, reject) => {
        const send = (): void => {
          const id = nextId++;
          pending.set(id, { resolve, reject });
          if (!write(c, { type: "call", id, op, args })) {
            pending.delete(id);
            reject(new Error("That request is too large to send to the core."));
          }
        };
        const lane = isStopCall(op, args) ? urgent : queued;
        // Never ahead of an earlier call in its own lane, nor a normal call ahead of a waiting stop.
        if (roomIn(lane) && urgent.length === 0 && lane.length === 0) send();
        else lane.push({ op, args, send, reject });
      });
    },
    /** What is on screen changed: said now, not at the next beat. Nothing while not attached. */
    heartbeat: (): void => { if (child && generation !== undefined) heartbeat(child); },
    /** Quit or switch: a deliberate detach — the core releases this shell's chats now. */
    detach: (): void => {
      if (child && generation !== undefined) write(child, { type: "detach" });
      stopped = true;
      clearTimeout(retry);
      drop();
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
  "chatAttach", "chatRelease", "chatThreadGet", "chatUnbind", "chatReconnect", "chatAdopt",
  "chatReact", "chatGatherContext", "chatPreviewFile", "deskContinueLink", "deskContinueRelink",
  "syncedChatList", "syncedChatGet", "syncedChatSend", "syncedChatResume",
  // #1539: the history sidebar (no mount).
  "chatThreadList", "chatThreadSearch", "chatThreadDelete", "chatThreadStar", "chatThreadRename", "chatThreadGroup", "chatThreadGroupRename",
  "roomSubscribe", "roomLoadOlder", "roomUnsubscribe", "roomIntent", "homeMarkSeen",
  "roomSend", "roomStop", "roomQueue", "roomDocument", "roomCard", "roomStageImage", "roomLive", "roomAgentSend", "roomRelay", "roomPlan",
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
  /** A chat this shell held was released (its work runs on there, but an off-the-record chat's). */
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
  // mount id → the chat it works in, from its first request that names one: a chat's row may change before the mount views it.
  const chats = new Map<string, string>();
  const learnChat = (args: unknown[]): void => {
    const [ref, second] = args;
    if (!isObj(ref) || typeof ref.chatId !== "string") return;
    const mountId = ref.mountId ?? second;
    if (typeof mountId === "string" && deps.mounts.has(mountId)) chats.set(mountId, ref.chatId);
  };
  // mount id → the core-owned chat it views (#1890): room messages name only the chat. `incarnation` = once the core answered.
  type View = Partial<RoomKey> & { chatId: string; turn?: RoomMeta["turn"]; notSaved?: boolean };
  const views = new Map<string, View>();
  const showTurn = (mountId: string, view: View, meta: Partial<RoomMeta>): void => {
    if (meta.notSaved !== undefined) view.notSaved = meta.notSaved;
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
    chats.set(opts.mountId, chatId);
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
    chats.delete(mountId);
    roomMounts.delete(mountId);
    deps.onRelease?.(mountId);
  };
  const call = (key: string, sender: number, args: unknown[]): Promise<unknown> => {
    if (CHAT_WINDOW_OPS.has(key) && !deps.isChatClient(sender)) return Promise.reject(new Error(`${key} is only for the chat window.`));
    if (PHONE_OPS.has(key)) return Promise.reject(new Error(PHONE_ONLY));
    // The live handshake (#1531): not attached = the call's own offline error wins (and a
    // chat's mount is still recorded for the reattach); attached to a core without the op = refused here.
    const h = deps.core.handshake();
    if (h !== undefined && !coreSupportsOp(h, key, SHELL_OPS)) {
      const behind = deps.shellVersion !== undefined && compareVersions(h.core, deps.shellVersion) < 0;
      return Promise.reject(new Error(behind ? `${key} needs a newer core — ${h.app ? "update Bean on that Mac" : "update the core in About"}.` : `${key} isn't available on remote cores yet.`));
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
    learnChat(args);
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
    /** Whether an off-the-record chat is open here. */
    hasPrivate: (): boolean => [...views.values()].some((v) => v.notSaved === true),
    /** Whether a chat window here has this chat. */
    holds: (chatId: string): boolean => [...chats.values()].includes(chatId),
    /** After every (re)attach: the core keeps a reconnecting shell's chats, but a chat opened while it was
     * away never reached it. A chat it already holds is refused there, harmlessly. */
    reattach: (): void => {
      for (const mountId of deps.mounts.keys()) {
        deps.core.call("chatAttach", [mountId]).catch(() => {});
      }
    },
    /** A chat window closed: release its chats on the core (their work runs on, but an off-the-record chat's), like a local window close. */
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
