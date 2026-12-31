import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { HOME_THREAD_ID } from "@bean/core";
import { isLooking, parseAttention, type AttentionSnapshot } from "./attention.js";
import { SHELL_FEATURES, type DeviceKind, type RoomDeleted, type RoomPush, type ShellFeature } from "./contract.js";
import { LOCAL_SHELL, UNKNOWN_SHELL, type ClientId, type HostPush, type MountPushKind, type TurnOrigin } from "./shell-ops.js";

// The attachment lifecycle of remote shells (#808). Up to MAX_REMOTE_SHELLS are attached at once (#1972), beside this
// computer's own windows, and none displaces another. A reconnect from the same install replaces its old connection
// quietly. A shell whose socket closes, or that stops heartbeating, is disconnected (not released): its chats' work goes
// on, past DISCONNECT_GRACE_MS too (an off-the-record chat's ends then), their pushes are numbered and buffered, and a
// reconnect from the same install replays what it missed. Explicit detach releases at once, like a closed local chat
// window. The in-process Electron shell never attaches — local behavior is untouched. Nothing here is persisted
// (incognito content included).

/** Remote shells connected at once. This computer's own windows don't count. */
export const MAX_REMOTE_SHELLS = 10;
/** Shells kept in their grace at once: one more lets go of the one that left first. */
export const MAX_RETAINED_SHELLS = 32;
/** How long a lost shell keeps its chats: then they are let go, and its off-the-record ones end (same length as LIVE_SESSION_IDLE_MS, on
 * purpose a separate constant: one is a network drop, the other an idle agent). */
export const DISCONNECT_GRACE_MS = 30 * 60_000;
/** No heartbeat for this long = the shell is gone (it beats every 10 s). */
export const HEARTBEAT_TIMEOUT_MS = 30_000;
/** Events kept per chat for a replay. Only output lines count against it and are evicted; every
 * other event (results, turns, prose, receipts, ends) is kept until acknowledged, up to REPLAY_MAX_BYTES. */
export const REPLAY_LIMIT = 256;
/** JSON bytes of those other events kept per chat; past it the oldest go. The shell loses no words by it: the transcript is
 * the room's, and a shell that attaches views its rooms afresh (a snapshot when it is too far behind). */
export const REPLAY_MAX_BYTES = 2 * 1024 * 1024;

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
  | RoomGone;

type RoomGone = { type: "roomDeleted" } & RoomDeleted;

/** Last seq the shell has applied, per chat. */
export type Acks = Record<string, number>;

export class StaleAttachmentError extends Error {
  constructor() { super("This shell is no longer attached to the core."); }
}

export interface AttachOptions {
  /** Destroys this connection's socket: the same install replaced it, or it stopped heartbeating. */
  close?: () => void;
  /** The features this connection's shell announced (#1531); none when omitted. */
  features?: ReadonlySet<ShellFeature>;
  /** What the shell runs on; an older one doesn't say. */
  device?: { kind: DeviceKind };
  /** The SSH key a paired device came in with (#1976): it is the install, whatever `shellId` the device sends. */
  keyId?: string;
}

export type AttachResult = { ok: true; generation: number; clientId: ClientId } | { ok: false; code: "shell_limit"; message: string };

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
  /** Whether an install may see a chat: an off-the-record one is its own shell's only. */
  mayView: (shellId: string, chatId: string) => boolean;
}

interface Shell {
  id: string;
  clientId: ClientId;
  /** From its last attach; kept while it is disconnected. */
  device?: DeviceKind;
  /** The attached connection; undefined while disconnected (in grace). */
  conn?: {
    generation: number; send: (m: AttachmentMessage) => void; close?: () => void; resumed: boolean; beat: ReturnType<typeof setTimeout>;
    /** What the shell announced on this attach: replaced on every attach, so an upgraded or downgraded
     * shell never keeps its previous build's features. */
    features: ReadonlySet<ShellFeature>;
    /** What its last heartbeat said its person looks at (#1975); goes with the connection. */
    attention?: AttentionSnapshot;
  };
  grace?: ReturnType<typeof setTimeout>;
}

type Push = Extract<AttachmentMessage, { type: "push" }>;
/** `bytes` = 0 for an output line: those are bounded by number. */
interface Replay { seq: number; events: { push: Push; bytes: number }[] }

// Output lines are a tail the shell can lose; anything else (a delegate result, a live turn's answer,
// its prose, a receipt, an end) must replay.
const isOutputLine = (payload: unknown): boolean => (payload as { type?: unknown } | null)?.type === "output";

const SHELL_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** What a turn's window can show: as it was when its message was admitted, else (a run's outcome, which nobody sent) as its client is now. */
export const shellAt = (attachments: Pick<Attachments, "isClient" | "hasFeature">, origin: TurnOrigin | undefined): Pick<Attachments, "isClient" | "hasFeature"> =>
  (origin ? { isClient: () => true, hasFeature: (_c, f) => origin.features.has(f) } : attachments);

export function createAttachments(deps: AttachmentsDeps) {
  const shells = new Map<string, Shell>(); // per-install shell id → its client; the disconnected ones in the order they left
  /** Every install that was here, the last MAX_RETAINED_SHELLS of them, and when it left. For the Mac app's list of devices; gone with the process. */
  const seen = new Map<string, { device?: DeviceKind; leftAt?: number }>();
  const buffers = new Map<string, Replay>(); // per chat (mount id)
  let generation = 0;
  // Negative: never a webContents id, so an attached shell can't collide with a local window.
  let nextClientId = -1;
  /** The same for this computer's own windows. */
  let localAttention: AttentionSnapshot | undefined;
  /** Monotonic: a clock set back must not keep a snapshot fresh. */
  const clock = (): number => performance.now();
  /** Anything malformed, or a chat that isn't this shell's to see, leaves nothing. */
  const attend = (shellId: string, raw: unknown): AttentionSnapshot | undefined => {
    const a = parseAttention(raw);
    if (!a || (a.activeChatId !== undefined && !deps.mayView(shellId, a.activeChatId))) return undefined;
    return { ...a, at: clock() };
  };
  const attentionOf = (shellId: string): AttentionSnapshot | undefined => (shellId === LOCAL_SHELL ? localAttention : shells.get(shellId)?.conn?.attention);
  const shellLooksAt = (shellId: string, now: number, at: (a: AttentionSnapshot) => boolean): boolean => {
    const a = attentionOf(shellId);
    return isLooking(a, now) && at(a);
  };
  /** The generation whose request is running (`run`), across its awaits. */
  const calling = new AsyncLocalStorage<unknown>();

  const shellOf = (clientId: ClientId): Shell | undefined => [...shells.values()].find((s) => s.clientId === clientId);
  /** A client of a remote shell, one that is gone for good included. */
  const isRemote = (clientId: ClientId): boolean => clientId < 0 && clientId > nextClientId;
  /** The install a client is: LOCAL_SHELL for this computer's own windows, UNKNOWN_SHELL for a client nobody is.
   * A positive id is Electron's for one of its windows, chat or not (Notes and the Dashboard call too); no remote shell can have one. */
  const installOf = (clientId: ClientId): string => shellOf(clientId)?.id ?? (clientId > 0 ? LOCAL_SHELL : UNKNOWN_SHELL);
  /** A remote shell's chat it has let go of: what still comes for it is nobody's, never this computer's (#1971). */
  const left = (mountId: string): boolean => {
    const last = deps.clientOf(mountId);
    return last !== undefined && isRemote(last);
  };
  const connected = (): Shell[] => [...shells.values()].filter((s) => s.conn);
  const find = (gen: unknown): Shell | undefined => connected().find((s) => s.conn!.generation === gen);
  const live = (gen: unknown): Shell => {
    const shell = find(gen);
    if (!shell) throw new StaleAttachmentError();
    return shell;
  };
  const watchdog = (shell: Shell): ReturnType<typeof setTimeout> => setTimeout(() => {
    const close = shell.conn?.close;
    disconnect(shell);
    close?.();
  }, HEARTBEAT_TIMEOUT_MS);
  const trim = (shell: Shell, acks: unknown): void => {
    if (typeof acks !== "object" || acks === null) return;
    for (const id of deps.ofClient(shell.clientId)) {
      const ack = (acks as Acks)[id];
      const b = buffers.get(id);
      if (b && typeof ack === "number") b.events = b.events.filter((e) => e.push.seq > ack);
    }
  };
  // A released chat's buffer goes too.
  const sweep = (): void => { for (const id of buffers.keys()) if (deps.holder(id) === undefined) buffers.delete(id); };
  /** The shell is let go, and its chats with it (`how`). The install starts afresh if it comes back. */
  const forget = (shell: Shell, how: (clientId: ClientId) => void): void => {
    clearTimeout(shell.grace);
    how(shell.clientId);
    shells.delete(shell.id);
    sweep();
  };
  /** The connection is gone (socket closed or heartbeat lost): the chats keep their work for the grace. */
  const disconnect = (shell: Shell): void => {
    if (!shell.conn) return;
    clearTimeout(shell.conn.beat);
    shell.conn = undefined;
    seen.set(shell.id, { ...seen.get(shell.id), leftAt: Date.now() });
    shells.delete(shell.id);
    shells.set(shell.id, shell);
    shell.grace = setTimeout(() => forget(shell, deps.expire), DISCONNECT_GRACE_MS);
    const waiting = [...shells.values()].filter((s) => !s.conn);
    if (waiting.length > MAX_RETAINED_SHELLS) forget(waiting[0]!, deps.expire);
  };

  return {
    /** Attach a shell (its persistent per-install id) beside those that are. With MAX_REMOTE_SHELLS connected another one is
     * refused, and nothing is kept of it. A reconnect from the same install keeps its client and chats, however many
     * there are; the shell then calls `resume`. */
    attach: (sentId: unknown, send: (m: AttachmentMessage) => void, opts: AttachOptions = {}): AttachResult => {
      if (typeof sentId !== "string" || !SHELL_ID.test(sentId)) throw new Error("malformed shell id");
      // `key:` is no UUID, so a shell without a pinned key can't name a paired device's install.
      const shellId = opts.keyId === undefined ? sentId : `key:${opts.keyId.toLowerCase()}`;
      let shell = shells.get(shellId);
      if (!shell?.conn && connected().length >= MAX_REMOTE_SHELLS) {
        return { ok: false, code: "shell_limit", message: `${MAX_REMOTE_SHELLS} devices are already connected.` };
      }
      if (!shell) shells.set(shellId, shell = { id: shellId, clientId: nextClientId-- });
      const old = shell.conn;
      clearTimeout(old?.beat);
      clearTimeout(shell.grace);
      shell.grace = undefined;
      shell.device = opts.device?.kind;
      seen.delete(shellId);
      seen.set(shellId, shell.device ? { device: shell.device } : {});
      if (seen.size > MAX_RETAINED_SHELLS) seen.delete(seen.keys().next().value!);
      generation += 1;
      shell.conn = {
        generation, send, ...(opts.close ? { close: opts.close } : {}), resumed: false, beat: watchdog(shell),
        features: new Set(opts.features ?? []),
      };
      old?.close?.(); // the same install again (its old socket lingered): that generation is over, so its close starts no grace
      return { ok: true, generation, clientId: shell.clientId };
    },
    /** Generation `gen`'s socket is gone: its shell's grace starts now. Nothing once another connection replaced it. */
    disconnected: (gen: unknown): void => {
      const shell = find(gen);
      if (shell) disconnect(shell);
    },
    /** Throws unless `gen` is the attached generation — before a request, and again after its async work. */
    check: (gen: unknown): void => { live(gen); },
    /** Runs a request for generation `gen`; a request of a connection that is over (or its late result) is rejected. */
    run: async <T>(gen: unknown, fn: () => T | Promise<T>): Promise<T> => {
      live(gen);
      const result = await calling.run(gen, fn);
      live(gen);
      return result;
    },
    /** For a request that waited and is about to change something: throws if the connection it came on is over. Work it
     * already started goes on. Always fine for this computer's own windows. */
    recheck: (): void => {
      const gen = calling.getStore();
      if (gen !== undefined) live(gen);
    },
    /** The shell's heartbeat; `acks` (last applied seq per chat) trims the replay buffers. `attention` = the frame's own
     * fields: a bad or missing one only clears what this connection said before. */
    heartbeat: (gen: unknown, acks?: unknown, attention?: unknown): void => {
      const shell = live(gen);
      clearTimeout(shell.conn!.beat);
      shell.conn!.beat = watchdog(shell);
      shell.conn!.attention = attend(shell.id, attention);
      trim(shell, acks);
      sweep();
    },
    /** What this computer's own windows show, from its shell: like a heartbeat's, it goes stale unless said again. */
    localAttention: (attention: unknown): void => { localAttention = attend(LOCAL_SHELL, attention); },
    /** Someone looks at this chat, on any device. `now` = `performance.now()`'s clock. */
    isViewingChat: (chatId: string, now = clock()): boolean =>
      [LOCAL_SHELL, ...shells.keys()].some((id) => shellLooksAt(id, now, (a) => a.activeChatId === chatId)),
    shellViewingHome: (shellId: string, now = clock()): boolean => shellLooksAt(shellId, now, (a) => a.activeChatId === HOME_THREAD_ID),
    shellViewingReport: (shellId: string, reportId: string, now = clock()): boolean => shellLooksAt(shellId, now, (a) => a.activeReportId === reportId),
    /** After attach: replays each chat's events past the shell's acks, once, then delivers live. */
    resume: (gen: unknown, acks: unknown): void => {
      const shell = live(gen);
      const conn = shell.conn!;
      if (conn.resumed) return; // once per connection: a repeat would re-deliver the replay
      trim(shell, acks);
      for (const id of deps.ofClient(shell.clientId)) for (const e of buffers.get(id)?.events ?? []) conn.send(e.push);
      conn.resumed = true;
    },
    /** A deliberate detach (the shell quits): its chats are released now, no grace. */
    detach: (gen: unknown): void => {
      const shell = live(gen);
      clearTimeout(shell.conn!.beat);
      shell.conn = undefined;
      seen.set(shell.id, { ...seen.get(shell.id), leftAt: Date.now() });
      forget(shell, deps.release);
    },
    /** The remote shells that are here, and those that were: `leftAt` = when. */
    seen: (): { id: string; device?: DeviceKind; connected: boolean; leftAt?: number }[] =>
      [...seen].map(([id, s]) => ({ id, ...s, connected: shells.get(id)?.conn !== undefined })),
    /** Every one of them is let go now, no grace. Their sockets are the caller's to end. */
    releaseAll: (): void => {
      for (const shell of [...shells.values()]) {
        clearTimeout(shell.conn?.beat);
        shell.conn = undefined;
        forget(shell, deps.release);
      }
    },
    /** Whether a client's current connection announced `feature`; false while it isn't connected. */
    hasFeature: (clientId: ClientId, feature: ShellFeature): boolean => shellOf(clientId)?.conn?.features.has(feature) === true,
    /** Whether a client is a remote shell's: attached, in its grace, or gone (what it started may still run). */
    isClient: isRemote,
    /** A core-wide event to every connected shell (the others re-read on attach). */
    event: (kind: AttachmentEventKind, payload: unknown): void => { for (const s of connected()) s.conn!.send({ type: "event", kind, payload }); },
    /** A chat room's push to the shell holding `mountId`: false = it isn't connected now, or let the chat go; undefined = no remote shell's chat. */
    room: (mountId: string, m: RoomPush | RoomGone): boolean | undefined => {
      const clientId = deps.holder(mountId);
      const shell = clientId === undefined ? undefined : shellOf(clientId);
      if (!shell) return left(mountId) ? false : undefined;
      shell.conn?.send(m);
      return shell.conn !== undefined;
    },
    /** The install a chat (mount) belongs to: LOCAL_SHELL for this computer's own windows; UNKNOWN_SHELL = no client has it. */
    shellOf: (mountId: string): string => {
      const clientId = deps.holder(mountId);
      return clientId === undefined ? UNKNOWN_SHELL : installOf(clientId);
    },
    installOf,
    /** Whether a chat's (mount's) client is there now: false for a remote shell's in its grace. */
    connected: (mountId: string): boolean => {
      const clientId = deps.holder(mountId);
      return clientId !== undefined && (!isRemote(clientId) || shellOf(clientId)?.conn !== undefined);
    },
    /** What an install runs on; undefined = it didn't say. Only the Mac app has windows of its own. */
    deviceOf: (install: string): DeviceKind | undefined => (install === LOCAL_SHELL ? "mac" : shells.get(install)?.device),
    /** What an install's window can show now: everything on this computer, what a connected remote shell announced. */
    featuresOf: (install: string): ReadonlySet<ShellFeature> => (install === LOCAL_SHELL ? new Set(SHELL_FEATURES) : shells.get(install)?.conn?.features ?? new Set()),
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
      const push: Push = { type: "push", mountId, seq: ++b.seq, kind, payload };
      const size = Buffer.byteLength(JSON.stringify(payload) ?? "");
      // An output line that big isn't kept either: one over the frame cap would end every connection that replays it.
      if (!isOutputLine(payload)) b.events.push({ push, bytes: size });
      else if (size <= REPLAY_MAX_BYTES) b.events.push({ push, bytes: 0 });
      // Bounded: the oldest output lines go past REPLAY_LIMIT, the oldest of the rest past REPLAY_MAX_BYTES.
      for (let i = 0; b.events.length > REPLAY_LIMIT && i < b.events.length;) {
        if (b.events[i]!.bytes > 0) i++;
        else b.events.splice(i, 1);
      }
      let bytes = b.events.reduce((n, e) => n + e.bytes, 0);
      while (bytes > REPLAY_MAX_BYTES) bytes -= b.events.splice(b.events.findIndex((e) => e.bytes > 0), 1)[0]!.bytes;
      if (shell.conn?.resumed) shell.conn.send(push);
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
