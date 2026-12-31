import { randomInt, randomUUID } from "node:crypto";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import type { DeviceKind, RoomDeleted, RoomPush, ShellFeature } from "./contract.js";
import { LOCAL_SHELL, type ClientId, type HostPush, type MountPushKind } from "./shell-ops.js";

// The attachment lifecycle of a remote shell (#808). One shell is attached per core; a second attach
// revokes the first before it is acknowledged — unless it asked only if the core is free (#1378): then
// a shell with running work, or not idle for IDLE_TAKEOVER_S, keeps the core and the contender gets
// `busy` (with the generation a confirmed takeover must name). A reconnect from the same install
// replaces its old connection quietly. A shell that stops heartbeating is disconnected (not
// released): its chats' work goes on, past DISCONNECT_GRACE_MS too (an off-the-record chat's ends then), their pushes
// are numbered and buffered, and a reconnect from the same install replays what it missed. Explicit
// detach releases at once, like a closed local chat window. The in-process Electron shell never
// attaches — local behavior is untouched. Nothing here is persisted (incognito content included).

/** How long a lost shell keeps its chats: then they are let go, and its off-the-record ones end (same length as LIVE_SESSION_IDLE_MS, on
 * purpose a separate constant: one is a network drop, the other an idle agent). */
export const DISCONNECT_GRACE_MS = 30 * 60_000;
/** No heartbeat for this long = the shell is gone (it beats every 10 s). */
export const HEARTBEAT_TIMEOUT_MS = 30_000;
/** Events kept per chat for a replay. Only output lines count against it and are evicted; every
 * other event (results, turns, prose, receipts, ends) is kept until acknowledged. */
export const REPLAY_LIMIT = 256;
/** An `ifFree` attach takes over a shell with no running work whose last heartbeat reported the
 * machine idle (OS input) at least this long. */
export const IDLE_TAKEOVER_S = 15 * 60;

/** A core-wide event's kind: `chatops` = a bot's state, `synced` = a synced chat's sidebar row,
 * `threads` = a desktop chat's (`RoomListChange`, #1885). */
export type AttachmentEventKind = "chatops" | "synced" | "threads";

/** A host → shell message on the attachment. `seq` counts per chat (mount) from 1. */
export type AttachmentMessage =
  | { type: "push"; mountId: string; seq: number; kind: MountPushKind; payload: unknown }
  // A core-wide state change (#1330: a bot started/stopped; #1331: a synced chat's row changed): not
  // per chat, so no seq or replay — the shell re-reads the state on every attach.
  | { type: "event"; kind: AttachmentEventKind; payload: unknown }
  // A core-owned chat room's change (#1885): it has its own rev, so no seq or replay — the shell subscribes again on attach.
  | RoomPush
  // That chat is gone for this shell (#1889). One it misses shows when it subscribes again.
  | RoomGone
  // Another attach took this core over; the shell shows "Take back" and doesn't reconnect on its own.
  | { type: "revoked" };

type RoomGone = { type: "roomDeleted" } & RoomDeleted;

/** Last seq the shell has applied, per chat. */
export type Acks = Record<string, number>;

export class StaleAttachmentError extends Error {
  constructor() { super("This shell is no longer attached to the core."); }
}

/** How a shell attaches: legacy (both omitted) takes over; `ifFree` only when the attached shell may
 * be displaced; `takeoverGeneration` = the user confirmed taking over that `busy` generation. */
export interface AttachOptions {
  ifFree?: boolean;
  takeoverGeneration?: number;
  /** Closes this connection's socket when the same install replaces it (no `revoked`). */
  close?: () => void;
  /** The features this connection's shell announced (#1531); none when omitted. */
  features?: ReadonlySet<ShellFeature>;
  /** What the shell runs on; an older one doesn't say. */
  device?: { kind: DeviceKind };
}

/** The core is held by another shell: who, and why it wasn't taken over. */
export interface AttachBusy { generation: number; working: boolean; idleS?: number }

export type AttachResult = { ok: true; generation: number; clientId: ClientId } | { ok: false; busy: AttachBusy };

export interface AttachmentsDeps {
  /** The client a chat is attached to now (never a released chat). */
  holder: (mountId: string) => ClientId | undefined;
  /** The same, or the client that held it last. */
  clientOf: (mountId: string) => ClientId | undefined;
  ofClient: (clientId: ClientId) => string[];
  /** Grace ran out: release every chat of the client (ends its off-the-record ones). */
  expire: (clientId: ClientId) => void;
  /** Explicit detach: release every chat of the client now. */
  release: (clientId: ClientId) => void;
  /** The client has work running: a Bean turn, a delegate (or one starting), a busy live session. */
  working: (clientId: ClientId) => boolean;
}

interface Shell {
  clientId: ClientId;
  /** From its last attach; kept while it is disconnected. */
  device?: DeviceKind;
  /** The attached connection; undefined while disconnected (in grace) or revoked. */
  conn?: {
    generation: number; send: (m: AttachmentMessage) => void; close?: () => void; resumed: boolean; beat: ReturnType<typeof setTimeout>;
    /** What the shell announced on this attach: replaced on every attach, so an upgraded or downgraded
     * shell never keeps its previous build's features. */
    features: ReadonlySet<ShellFeature>;
    /** OS idle seconds from the last heartbeat; undefined = unknown (active). Never extrapolated. */
    idleS?: number;
  };
  grace?: ReturnType<typeof setTimeout>;
}

interface Buffer { seq: number; events: Extract<AttachmentMessage, { type: "push" }>[] }

// Output lines are a tail the shell can lose; anything else (a delegate result, a live turn's answer,
// its prose, a receipt, an end) must replay.
const isOutputLine = (payload: unknown): boolean => (payload as { type?: unknown } | null)?.type === "output";

const SHELL_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function createAttachments(deps: AttachmentsDeps) {
  const shells = new Map<string, Shell>(); // per-install shell id → its client
  const buffers = new Map<string, Buffer>(); // per chat (mount id)
  let current: Shell | undefined;
  // Random start: a restarted core can't match a stale takeover confirmation by reusing generation 1.
  let generation = randomInt(1, 1_000_000_000);
  // Negative: never a webContents id, so an attached shell can't collide with a local window.
  let nextClientId = -1;

  const shellOf = (clientId: ClientId): Shell | undefined => [...shells.values()].find((s) => s.clientId === clientId);
  /** The install a client is: LOCAL_SHELL for this computer's own windows. */
  const installOf = (clientId: ClientId): string => [...shells].find(([, s]) => s.clientId === clientId)?.[0] ?? LOCAL_SHELL;
  /** A remote shell's chat it has let go of: what still comes for it is nobody's, never this computer's (#1971). */
  const left = (mountId: string): boolean => {
    const last = deps.holder(mountId) === undefined ? deps.clientOf(mountId) : undefined;
    return last !== undefined && shellOf(last) !== undefined;
  };
  const live = (gen: unknown): Shell => {
    if (current?.conn === undefined || current.conn.generation !== gen) throw new StaleAttachmentError();
    return current;
  };
  const watchdog = (shell: Shell): ReturnType<typeof setTimeout> => setTimeout(() => disconnect(shell), HEARTBEAT_TIMEOUT_MS);
  const trim = (shell: Shell, acks: unknown): void => {
    if (typeof acks !== "object" || acks === null) return;
    for (const id of deps.ofClient(shell.clientId)) {
      const ack = (acks as Acks)[id];
      const b = buffers.get(id);
      if (b && typeof ack === "number") b.events = b.events.filter((e) => e.seq > ack);
    }
  };
  // A released chat's buffer goes too.
  const sweep = (): void => { for (const id of buffers.keys()) if (deps.holder(id) === undefined) buffers.delete(id); };
  /** The connection is gone (heartbeat lost, or displaced): the chats keep their work for the grace. */
  const disconnect = (shell: Shell): void => {
    if (!shell.conn) return;
    clearTimeout(shell.conn.beat);
    shell.conn = undefined;
    if (current === shell) current = undefined;
    clearTimeout(shell.grace);
    shell.grace = setTimeout(() => {
      shell.grace = undefined;
      deps.expire(shell.clientId);
      sweep();
    }, DISCONNECT_GRACE_MS);
  };

  return {
    /** Attach a shell (its persistent per-install id). Another attached shell is revoked first — for
     * an `ifFree` attach only when it has no running work and reported IDLE_TAKEOVER_S idle, for a
     * `takeoverGeneration` only when that is still its generation; otherwise `busy`, nothing touched.
     * A reconnect from the same install keeps its client and chats; the shell then calls `resume`. */
    attach: (shellId: unknown, send: (m: AttachmentMessage) => void, opts: AttachOptions = {}): AttachResult => {
      if (typeof shellId !== "string" || !SHELL_ID.test(shellId)) throw new Error("malformed shell id");
      const prev = current?.conn ? current : undefined;
      if (prev && prev === shells.get(shellId)) {
        // The same install again (its old socket lingered): close it quietly — no revoked, no grace.
        const old = prev.conn!;
        clearTimeout(old.beat);
        prev.conn = undefined;
        old.close?.();
      } else if (prev) {
        const conn = prev.conn!;
        const working = deps.working(prev.clientId);
        const free = opts.takeoverGeneration !== undefined ? opts.takeoverGeneration === conn.generation
          : opts.ifFree !== true || (!working && conn.idleS !== undefined && conn.idleS >= IDLE_TAKEOVER_S);
        if (!free) return { ok: false, busy: { generation: conn.generation, working, ...(conn.idleS !== undefined ? { idleS: conn.idleS } : {}) } };
        conn.send({ type: "revoked" });
        disconnect(prev); // not adopted: its chats keep their own grace
      }
      let shell = shells.get(shellId);
      if (!shell) shells.set(shellId, shell = { clientId: nextClientId-- });
      shell.device = opts.device?.kind;
      clearTimeout(shell.grace);
      shell.grace = undefined;
      generation += 1;
      shell.conn = {
        generation, send, ...(opts.close ? { close: opts.close } : {}), resumed: false, beat: watchdog(shell),
        features: new Set(opts.features ?? []),
      };
      current = shell;
      return { ok: true, generation, clientId: shell.clientId };
    },
    /** Throws unless `gen` is the attached generation — before a request, and again after its async work. */
    check: (gen: unknown): void => { live(gen); },
    /** Runs a request for generation `gen`; a displaced shell's request (or its late result) is rejected. */
    run: async <T>(gen: unknown, fn: () => T | Promise<T>): Promise<T> => {
      live(gen);
      const result = await fn();
      live(gen);
      return result;
    },
    /** The shell's heartbeat; `acks` (last applied seq per chat) trims the replay buffers; `idleS` =
     * the machine's OS idle seconds (missing or invalid = unknown, i.e. active). */
    heartbeat: (gen: unknown, acks?: unknown, idleS?: unknown): void => {
      const shell = live(gen);
      clearTimeout(shell.conn!.beat);
      shell.conn!.beat = watchdog(shell);
      shell.conn!.idleS = typeof idleS === "number" && Number.isFinite(idleS) && idleS >= 0 ? idleS : undefined;
      trim(shell, acks);
      sweep();
    },
    /** After attach: replays each chat's events past the shell's acks, once, then delivers live. */
    resume: (gen: unknown, acks: unknown): void => {
      const shell = live(gen);
      const conn = shell.conn!;
      if (conn.resumed) return; // once per connection: a repeat would re-deliver the replay
      trim(shell, acks);
      for (const id of deps.ofClient(shell.clientId)) for (const e of buffers.get(id)?.events ?? []) conn.send(e);
      conn.resumed = true;
    },
    /** A deliberate detach (the shell quits): its chats are released now, no grace. */
    detach: (gen: unknown): void => {
      const shell = live(gen);
      clearTimeout(shell.conn!.beat);
      shell.conn = undefined;
      current = undefined;
      deps.release(shell.clientId);
      sweep();
    },
    /** Whether a client's current connection announced `feature`; false while it isn't connected. */
    hasFeature: (clientId: ClientId, feature: ShellFeature): boolean => shellOf(clientId)?.conn?.features.has(feature) === true,
    /** Whether a client is an attached (or disconnected, in-grace) remote shell. */
    isClient: (clientId: ClientId): boolean => shellOf(clientId) !== undefined,
    /** A core-wide event to the attached shell, if any (dropped while none is: it re-reads on attach). */
    event: (kind: AttachmentEventKind, payload: unknown): void => { current?.conn?.send({ type: "event", kind, payload }); },
    /** A chat room's push to the shell holding `mountId`: false = it isn't connected now, or let the chat go; undefined = no remote shell's chat. */
    room: (mountId: string, m: RoomPush | RoomGone): boolean | undefined => {
      const clientId = deps.holder(mountId);
      const shell = clientId === undefined ? undefined : shellOf(clientId);
      if (!shell) return left(mountId) ? false : undefined;
      shell.conn?.send(m);
      return shell.conn !== undefined;
    },
    /** The install a chat (mount) belongs to: LOCAL_SHELL for this computer's own windows; "" = no client has it. */
    shellOf: (mountId: string): string => {
      const clientId = deps.holder(mountId);
      return clientId === undefined ? "" : installOf(clientId);
    },
    installOf,
    /** Whether a chat's (mount's) client is there now: false for a remote shell's in its grace. */
    connected: (mountId: string): boolean => {
      const clientId = deps.holder(mountId);
      const shell = clientId === undefined ? undefined : shellOf(clientId);
      return clientId !== undefined && (!shell || shell.conn !== undefined);
    },
    /** What an install runs on; undefined = it didn't say. Only the Mac app has windows of its own. */
    deviceOf: (install: string): DeviceKind | undefined => (install === LOCAL_SHELL ? "mac" : shells.get(install)?.device),
    /** Its chat went off the record on another shell: what waits for a replay to `mountId` goes. The count runs on. */
    dropReplay: (mountId: string): void => {
      const b = buffers.get(mountId);
      if (b) b.events = [];
    },
    /** Wraps the host's push: a remote shell's chats get numbered, buffered events, and one it let go of none; everything
     * else goes to `local` unchanged. */
    push: (local: HostPush): HostPush => (mountId, kind, payload) => {
      const clientId = deps.holder(mountId);
      const shell = clientId === undefined ? undefined : shellOf(clientId);
      if (!shell) {
        if (!left(mountId)) local(mountId, kind, payload);
        return;
      }
      const b = buffers.get(mountId) ?? { seq: 0, events: [] };
      buffers.set(mountId, b);
      const e = { type: "push" as const, mountId, seq: ++b.seq, kind, payload };
      b.events.push(e);
      // Bounded: drop the oldest output lines; everything else waits for an ack.
      for (let i = 0; b.events.length > REPLAY_LIMIT && i < b.events.length;) {
        const old = b.events[i]!;
        if (!isOutputLine(old.payload)) i++;
        else b.events.splice(i, 1);
      }
      if (shell.conn?.resumed) shell.conn.send(e);
    },
  };
}

export type Attachments = ReturnType<typeof createAttachments>;

/** The shell's persistent per-install id: read from `file`, or created (0600) on first use. */
export function shellClientId(file: string): string {
  try {
    const id = readFileSync(file, "utf8").trim();
    if (SHELL_ID.test(id)) return id;
  } catch { /* first run */ }
  const id = randomUUID();
  writeFileSync(file, `${id}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
  return id;
}
