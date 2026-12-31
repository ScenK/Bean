import { coreSocketFile, describeStepError, describeWatchError, MAX_NOTE_IMAGE_BYTES, PROACTIVITY_LEVELS, type ContractRange, type RoutineWatch } from "@bean/core";
import { chmodSync, lstatSync, statSync, unlinkSync, type Stats } from "node:fs";
import { isAbsolute } from "node:path";
import { connect, createServer, type Socket } from "node:net";
import type { AttachmentMessage, Attachments } from "./attachments.js";
import { busyLabel, type CoreUpdateResult, type CoreUpdateStatus } from "./core-update.js";
import {
  argsOk, roomAgentSendGuard, attachDeviceGuard, bridgeGuard, boardListGuard, boardSetGuard, briefGuard, cardRefGuard, CONTRACT_RANGE, contractRange, groupHoldGuard, guard as g, homeMarkSeenGuard, mobileDevice, nameList, negotiateContract, pauseGuard, pushRegisterGuard, roomCardGuard, roomCursorGuard, roomDocumentGuard, roomLiveGuard, roomPlanGuard, roomRelayGuard, roomStageImageGuard, roomIdGuard, roomIntentGuard, roomKeyGuard, roomLimitGuard, roomQueueGuard, roomSendGuard, roomStopGuard, roomSubscribeGuard, routineGuard, runOnceGuard, SHELL_FEATURES, uuidGuard, watchGuard, workActionGuard, workFilterGuard,
  type Bridge, type BridgeAck, type BridgeRole, type DeviceKind, type Guard, type Handshake, type ShellFeature,
} from "./contract.js";
import type { HostHandlers } from "./host.js";
import { PHONE_OPS } from "./legacy-ops.js";
import type { StepAttemptView } from "./routines.js";
import type { ClientId } from "./shell-ops.js";

// Remote attach (#809): bean-core listens on a unix socket inside the 0700 data directory — never a
// TCP port — and a shell on another machine reaches it through SSH only, with `bean-core attach`
// piping stdio to that socket (`ssh <host> bean-core attach`, or `… docker exec -i <c> bean-core
// attach`). The wire is length-prefixed JSON frames (4-byte big-endian length, then UTF-8 JSON):
//
//   bridge → core: {type:"bridge", mode, …} first, written by `attach` itself (attach-stdio.ts), never by its client;
//                 answered {type:"bridgeAck", role}. It alone says which paired key a connection has (#1976).
//   shell → core: {type:"attach", shellId, contract, minContract?, maxContract?, features?, device?} next, then
//                 {type:"call", id, op, args}, {type:"heartbeat", acks?, …Attention}, {type:"resume", acks}, {type:"detach"}
//   core → shell: {type:"attached", handshake, generation, clientId}, {type:"result", id, ok, value|error},
//                 the attachment's {type:"push"…} / {type:"event"…} / {type:"room"…}, and {type:"error", message, code?} before a close
//
// `minContract..maxContract` (#1883): the versions the shell speaks, `contract` = the newest; absent = only
// `contract`. `attached` names the negotiated one in `handshake.contract`; no overlap is refused.
//
// `features` (#1531, still v9): what the shell can do beyond the base contract (SHELL_FEATURES; unknown
// names ignored), kept per connection. The handshake's `ops` lists what this core runs.
//
// Several shells are attached at once (#1972), up to MAX_REMOTE_SHELLS: one more gets {type:"error", code:"shell_limit"}.
// The same install reattaching replaces its old socket. Fields this core doesn't know are ignored: an older app still
// sends `ifFree` / `takeoverGeneration` on attach.
//
// `bean-core update` (#837) sends {type:"update", force} as its first frame instead — no attachment,
// so it takes no shell's place — and gets one {type:"update", result} back before the close. An
// attached shell updates through the coreUpdateStatus / coreUpdateApply ops (#838): no arguments
// beyond `force` (no URL, path or key), the new core's contract range must overlap the shell's, and an "updated"
// answer is flushed before the core exits.
//
// Only the operations in REMOTE_OPS run (default deny): every non-push `core` channel since #1541, never raw
// config / API-key reads, path opens, pty or the Terminal hand-off. Settings (#812) reads the config
// with the key blanked and saves a patch — the key is write-only from here.

/** One frame's body. Chat requests carry base64 images, hence well above a text turn. */
export const MAX_FRAME_BYTES = 16 * 1024 * 1024;
/** Frames queued to a shell that stopped reading: past this the connection drops; the shell catches
 * up through the attachment's replay when it reconnects. */
export const MAX_OUTBOX_BYTES = 64 * 1024 * 1024;
/** Calls a connection may have running at once. */
export const MAX_IN_FLIGHT = 32;
/** A connection that hasn't attached (or asked for an update) by then is dropped. */
export const HANDSHAKE_TIMEOUT_MS = 30_000;
/** Connections that may wait to attach at once. */
export const MAX_PRE_ATTACH = 32;
/** How long a connection this side ended may take to close. */
const CLOSE_LINGER_MS = 10_000;

/** A frame, or undefined when its body is over MAX_FRAME_BYTES. Half an emoji (a text cut to a length) goes out as U+FFFD:
 * JSON.stringify writes it as a lone `\ud83d`, and Apple's JSON parsers refuse the whole frame for one. */
export function encodeFrame(msg: unknown): Buffer | undefined {
  let json = JSON.stringify(msg) ?? "null";
  // Every escape is matched, so a written-out `\\ud83d` isn't taken for one.
  if (/\\ud[89a-f]/.test(json)) json = json.replace(/\\(?:ud[89a-f]..|.)/g, (esc) => (esc.length === 6 ? "\uFFFD" : esc));
  const body = Buffer.from(json, "utf8");
  if (body.length > MAX_FRAME_BYTES) return undefined;
  const head = Buffer.alloc(4);
  head.writeUInt32BE(body.length);
  return Buffer.concat([head, body]);
}

// `ignoreBOM` keeps a BOM in the text, where JSON.parse refuses it.
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
/** A frame's body. Throws on bytes that aren't UTF-8 as on bad JSON: a lossy decode would pass changed text on. */
export const decodeBody = (body: Uint8Array): unknown => JSON.parse(utf8.decode(body));

/** `end` = the stream is over: an error if that cut a frame off. */
export type FrameReader = ((chunk: Buffer) => void) & { end: () => void };

/** Splits a byte stream into frames. A declared length of 0 or over the cap fails on the header, before its
 * body is buffered; after a failure every later chunk is ignored. */
export function frameReader(onFrame: (msg: unknown) => void, onError: (why: string) => void): FrameReader {
  let chunks: Buffer[] = [];
  let size = 0;
  let need = 4;
  let dead = false;
  const fail = (why: string): void => {
    dead = true;
    chunks = [];
    onError(why);
  };
  const read = (chunk: Buffer): void => {
    if (dead) return;
    chunks.push(chunk);
    size += chunk.length;
    while (!dead && size >= need) {
      const buf = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, size);
      const len = buf.readUInt32BE(0);
      if (len === 0) return fail("empty frame");
      if (len > MAX_FRAME_BYTES) return fail(`frame of ${len} bytes is over the ${MAX_FRAME_BYTES}-byte cap`);
      if (buf.length < 4 + len) {
        chunks = [buf];
        need = 4 + len;
        return;
      }
      const rest = buf.subarray(4 + len);
      chunks = rest.length > 0 ? [rest] : [];
      size = rest.length;
      need = 4;
      let msg: unknown;
      try { msg = decodeBody(buf.subarray(4, 4 + len)); } catch { return fail("malformed frame"); }
      onFrame(msg);
    }
  };
  return Object.assign(read, { end: () => { if (!dead && size > 0) fail("the stream ended inside a frame"); } });
}

// Argument guards, in the same order as the IPC channels of the same name (app/src/channel-contract.ts;
// its test checks every op here is a `core` channel with the same arity).
const { str, num, bool, arr, opt, oneOf, shape, nullable } = g;
const reaction = shape({ messageId: str, emoji: str, text: str, removed: opt(bool) });
const taskAnchor = shape({ from: str, text: str, excerpt: opt(str) });
const botSurface = oneOf("discord", "teams");
// `shape`: an older shell still sends the history the host now reads from the room.
const deskContinueLink = shape({ channelId: str, title: str, threadAgent: opt(str) });

const configPatch = shape({
  openaiApiKey: opt(str), model: opt(str), terminalApp: opt(str), editorApp: opt(str), delegateCli: opt(str),
  systemControls: opt(bool), disabledClis: opt(arr(str)),
  webSearch: opt(bool), autoMemory: opt(bool), gitName: opt(str), gitEmail: opt(str),
  proactivity: opt(oneOf(...PROACTIVITY_LEVELS)),
});
const project = shape({ name: str, path: str, skills: opt(arr(str)) });
// Persona, memories and notes (#1541): the same shapes as the IPC contract; the handlers check contents.
const persona = shape({ name: str, tags: arr(str) });
const memory = shape({
  id: str, text: str, createdAt: str, projectPath: opt(str), subjectId: opt(str), category: opt(str),
  sourceId: opt(str), sourceTitle: opt(str),
});
const noteDraft = shape({ title: str, body: str, project: opt(str), source: opt(oneOf("chat", "manual")), slug: opt(str), expectedVersion: opt(num) });
const image = shape({ data: str, mimeType: str });

/** The longest base64 a note image may be: MAX_NOTE_IMAGE_BYTES, padded (13 981 016 chars). */
export const NOTE_IMAGE_B64_MAX = Math.ceil(MAX_NOTE_IMAGE_BYTES / 3) * 4;
// A-Z a-z 0-9 + /
const b64 = (c: number): boolean => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 43 || c === 47;

/** saveNoteImage's wire codec (#1541): the IPC channel takes bytes, which JSON can't carry, so a remote shell
 * sends canonical standard padded base64. One linear pass over the alphabet (no regex over the untrusted
 * string), then a round-trip that refuses any other spelling of the same bytes; 1..MAX_NOTE_IMAGE_BYTES decoded.
 * The format (raster magic bytes) is the core's own check, as for a local paste. */
export function decodeNoteImage(s: string): Buffer {
  const bad = (): never => { throw new Error("note image must be canonical base64 of at most 10 MB"); };
  if (s.length === 0 || s.length > NOTE_IMAGE_B64_MAX || s.length % 4 !== 0) bad();
  const pad = s.endsWith("==") ? 2 : s.endsWith("=") ? 1 : 0;
  for (let i = 0; i < s.length - pad; i++) if (!b64(s.charCodeAt(i))) bad();
  const buf = Buffer.from(s, "base64");
  if (buf.length === 0 || buf.length > MAX_NOTE_IMAGE_BYTES || buf.toString("base64") !== s) bad();
  return buf;
}

/** A remote shell types a project's path (it has no folder picker on this machine): a new or changed
 * path must be an absolute directory here. Paths already saved pass, so a moved repo can't block an
 * unrelated edit. */
export async function checkRemoteProjects(h: Pick<HostHandlers, "listProjects">, next: { path: string }[]): Promise<void> {
  const saved = new Set((await h.listProjects()).map((p) => p.path));
  for (const { path } of next) {
    if (saved.has(path)) continue;
    let dir = false;
    try { dir = isAbsolute(path) && statSync(path).isDirectory(); } catch { /* missing */ }
    if (!dir) throw new Error(`No folder at "${path}" on the core — use an absolute path on that machine.`);
  }
}

/** A remote shell types a step's folder too (#1535): each new or changed executable step `project` must be a
 * registered project or an absolute directory on the core — `checkRemoteProjects`. Empty or omitted = Scratch;
 * a step keeping its own saved folder (matched by `id`, else position) passes even if that folder is gone. */
export async function checkRemoteStepProjects(
  h: Pick<HostHandlers, "listProjects" | "routines">, name: string, steps: readonly unknown[],
): Promise<void> {
  // Wire data: anything but a non-empty string project on a delegate/command step is the handler's to refuse.
  const folder = (s: { kind?: unknown; project?: unknown }): string | undefined =>
    (s.kind === "delegate" || s.kind === "command") && typeof s.project === "string" && s.project ? s.project : undefined;
  const prior = (await h.routines.list()).find((r) => r.name === name)?.steps ?? [];
  const fresh = (steps as { kind?: unknown; project?: unknown; id?: unknown }[]).flatMap((s, i) => {
    const path = folder(s);
    const was = (typeof s.id === "string" && s.id ? prior.find((p) => p.id === s.id) : undefined) ?? prior[i];
    return path && (!was || folder(was) !== path) ? [{ path }] : [];
  });
  if (fresh.length > 0) await checkRemoteProjects(h, fresh);
}

/** A remote build's brief (#1535): its steps — the generated ones the build saves — must be valid and run in
 * folders on the core; the builder itself refuses a `sourceKind` that isn't feed or command. */
async function checkRemoteBrief(
  h: Pick<HostHandlers, "listProjects" | "routines">, brief: { name: string; steps: unknown[]; notifyOnly?: boolean },
): Promise<void> {
  if (brief.notifyOnly === true) return; // its steps are dropped (briefToRoutine), hidden leftovers included
  brief.steps.forEach((s, i) => {
    const error = describeStepError(s, i);
    if (error) throw new Error(error);
  });
  await checkRemoteStepProjects(h, brief.name, brief.steps);
}

/** Model-memory keys are skill names and `live:`/`effort:` tags; values are model ids, efforts or a folder. */
const MODEL_MEMORY_KEY_MAX = 256;
const MODEL_MEMORY_VALUE_MAX = 4096;
// The renderer's liveProjectKey(cli): the agent's last folder.
const LIVE_PROJECT_KEY = "desktop:live:project:";
const boundedMemoryKey = (key: string): string => {
  if (!key || key.length > MODEL_MEMORY_KEY_MAX || key === "__proto__") throw new Error("malformed model-memory key");
  return key;
};

/** What routinesAttempts may put on the wire (#1534): with the result envelope, well under MAX_FRAME_BYTES. */
export const ATTEMPTS_BUDGET_BYTES = 12 * 1024 * 1024;
// The `{type:"result", id, ok, value}` around the list.
const ENVELOPE_BYTES = 1024;

/** A run's step attempts sized for a remote frame: over `budget` (UTF-8 JSON), only `output` is cut —
 * the largest first, down to one shared cap, each keeping its tail and marked `truncated` — so every row,
 * its order, `todoId` and `resume` arrive. Rows alone over the budget fail with a reason, never a bare cap error. */
export function boundAttempts(list: StepAttemptView[], budget = ATTEMPTS_BUDGET_BYTES): StepAttemptView[] {
  const json = (v: unknown): number => Buffer.byteLength(JSON.stringify(v), "utf8");
  if (json(list) + ENVELOPE_BYTES <= budget) return list;
  const fixed = json(list.map((a) => ({ ...a, output: "", truncated: true }))) + ENVELOPE_BYTES;
  if (fixed > budget) throw new Error("This run has too many steps to show from a remote core.");
  const full = list.map((a) => json(a.output) - 2);
  const tail = (s: string, cap: number): string => s.slice(s.length - cap);
  const fits = (cap: number): boolean =>
    fixed + list.reduce((n, a, i) => n + (a.output.length > cap ? json(tail(a.output, cap)) - 2 : full[i]!), 0) <= budget;
  let lo = 0;
  let hi = Math.max(...list.map((a) => a.output.length));
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(mid)) lo = mid; else hi = mid - 1;
  }
  return list.map((a) => (a.output.length > lo ? { ...a, output: tail(a.output, lo), truncated: true as const } : a));
}

// `any[]`: the arguments have passed `args` by the time these run; the handlers check contents.
type Run = (h: HostHandlers, client: ClientId, ...args: any[]) => unknown;
interface RemoteOp {
  args: readonly Guard[];
  run: (d: RemoteDeps, client: ClientId, ...args: any[]) => unknown;
}
const op = (run: Run, ...args: Guard[]): RemoteOp => ({ args, run: (d, c, ...a) => run(d.handlers, c, ...a) });
/** A core without the self-update (the desktop's own, or a test) refuses these like an unknown op. */
const updates = (d: RemoteDeps): { update: NonNullable<RemoteDeps["update"]>; updateStatus: NonNullable<RemoteDeps["updateStatus"]> } => {
  if (!d.update || !d.updateStatus) throw new Error("This core can't update itself remotely.");
  return { update: d.update, updateStatus: d.updateStatus };
};
/** What a shell gets back from coreUpdateApply: the busy list as labels, like coreUpdateStatus's. */
export type RemoteUpdateResult =
  | Exclude<CoreUpdateResult, { status: "busy" } | { status: "updated" }>
  | { status: "busy"; version: string; busy: string[] }
  | { status: "updated"; from: string; version: string; stopped: string[] };
const forShell = (r: CoreUpdateResult): RemoteUpdateResult => (r.status === "busy" ? { ...r, busy: r.busy.map(busyLabel) }
  : r.status === "updated" ? { ...r, stopped: r.stopped.map(busyLabel) } : r);

/** The remote-safe operations — everything else is refused. Each is a `core` channel; the chat ones
 * are checked per chat (client + attached mount) by the host's chat sessions. */
export const REMOTE_OPS: Readonly<Record<string, RemoteOp>> = {
  chatAttach: op((h, c, mountId) => h.chat.attach(c, mountId), str),
  chatRelease: op((h, c, mountId) => h.chat.release(c, mountId), str),
  // Mount-checked like every chat op.
  chatThreadGet: op((h, c, id, mountId) => h.chat.threadGet(c, mountId, id), str, str),
  // Unlink a bound chat (#1580): mount-checked; a stale generation is refused.
  chatUnbind: op((h, c, generation, mountId) => h.chat.unbind(c, mountId, generation), str, str),
  // Reconnect an older plain-continued chat to its thread (#1581): mount-checked; the host checks the saved pointer.
  chatReconnect: op((h, c, conversationId, mountId) => h.chat.reconnect(c, mountId, conversationId), str, str),
  chatAdopt: op((h, c, conversationId, mountId) => h.chat.adopt(c, mountId, conversationId), str, str),
  // A reaction on a chat's message (#1286): mount-checked; the owner is the only desktop actor.
  chatReact: op((h, c, req, mountId) => h.chat.react(c, mountId, req), reaction, str),
  // Home context for a task chat spun off it (#1328): mount-checked, refused for any chat but Home.
  chatGatherContext: op((h, c, anchor, mountId) => h.chat.gatherContext(c, mountId, anchor), taskAnchor, str),
  chatPreviewFile: op((h, c, raw, mountId) => h.chat.previewFile(c, mountId, raw), str, str),
  // The chat window's history sidebar (#1539): no mount; the host refuses any client but the chat window.
  chatThreadList: op((h, c) => h.chat.history(c).list()),
  chatThreadSearch: op((h, c, query) => h.chat.history(c).search(query), str),
  chatThreadDelete: op((h, c, id, opts) => h.chat.history(c).delete(id, opts), str, opt(shape({ force: opt(bool) }))),
  chatThreadStar: op((h, c, id, starred) => h.chat.history(c).star(id, starred), str, bool),
  chatThreadRename: op((h, c, id, title) => h.chat.history(c).rename(id, title), str, str),
  chatThreadGroup: op((h, c, ids, name) => h.chat.history(c).group(ids, name), arr(str), nullable(str)),
  chatThreadGroupRename: op((h, c, from, to) => h.chat.history(c).groupRename(from, to), str, str),
  // Continue in Discord from a plain chat (#1579): link, then Retry link / Check again.
  deskContinueLink: op((h, c, req, mountId) => h.chat.deskContinueLink(c, mountId, req), deskContinueLink, str),
  deskContinueRelink: op((h, c, mountId) => h.chat.deskContinueRelink(c, mountId), str),
  // Read-only: whether the bots run (the Continue button), and the channels it may pick from.
  chatopsStatus: op((h) => h.chatopsStatus()),
  // Settings' bot Start/Stop (#1538): Start refused while the core updates; both settle after the save.
  chatopsStart: op((h, _c, bot) => h.chatopsStart(bot), botSurface),
  chatopsStop: op((h, _c, bot) => h.chatopsStop(bot), botSurface),
  destinationsList: op((h) => h.destinations.list()),
  // Settings destinations (#1537): the handlers check the surface (`toKey`), alias uniqueness and the owner-DM ban.
  destinationsName: op((h, _c, surface, conversationId, alias) => h.destinations.name(surface, conversationId, alias), str, str, str),
  destinationsClear: op((h, _c, surface, conversationId) => h.destinations.clear(surface, conversationId), str, str),
  destinationsRetarget: op((h, _c, alias, surface, conversationId) => h.destinations.retarget(alias, surface, conversationId), str, str, str),
  destinationsNameRaw: op((h, _c, surface, conversationId, alias) => h.destinations.nameRaw(surface, conversationId, alias), str, str, str),
  // Synced chats (#1331): the owner's Discord/Teams sidebar rows — the list for the chat window, the
  // rest mount-checked; the host scopes every id to the current owner's catalog, as for a local window.
  syncedChatList: op((h, c) => h.chat.syncedList(c)),
  syncedChatGet: op((h, c, surface, id, mountId) => h.chat.syncedGet(c, mountId, surface, id), botSurface, str, str),
  syncedChatSend: op((h, c, surface, id, text, mountId) => h.chat.syncedSend(c, mountId, surface, id, text), botSurface, str, str, str),
  syncedChatResume: op((h, c, surface, id, mountId) => h.chat.syncedResume(c, mountId, surface, id), botSurface, str, str),
  getModel: op((h) => h.getModel()),
  // A skill's / agent's last model, effort and folder pick (#1539): bounded, and a remembered folder must be on the core.
  getModelMemory: op((h, _c, key) => h.modelMemory.get(boundedMemoryKey(key)), str),
  setModelMemory: op(async (h, _c, key, value) => {
    boundedMemoryKey(key);
    if (value.length > MODEL_MEMORY_VALUE_MAX) throw new Error("That value is too long.");
    if (key.startsWith(LIVE_PROJECT_KEY) && value) await checkRemoteProjects(h, [{ path: value }]);
    return h.modelMemory.set(key, value);
  }, str, str),
  // The main conversation and the Home bubble are named after the persona (#1001); the shell re-broadcasts a save (#1541).
  getPersona: op((h) => h.persona.get()),
  savePersona: op((h, _c, p) => h.persona.save(p), persona),
  // Persona's memories and Dashboard's Remembered (#1541): the same handlers as the local IPC — insert-only
  // appends (Undo re-adds a row with its optional fields), per-row edits, the latest batch / dream and their undo.
  listMemories: op((h) => h.memory.list()),
  appendMemories: op((h, _c, additions) => h.memory.append(additions), arr(memory)),
  updateMemory: op((h, _c, id, text) => h.memory.update(id, text), str, str),
  deleteMemories: op((h, _c, ids) => h.memory.delete(ids), arr(str)),
  updateMemoryCategory: op((h, _c, id, category) => h.memory.updateCategory(id, category), str, nullable(str)),
  renameMemoryCategory: op((h, _c, from, to) => h.memory.renameCategory(from, to), str, str),
  memoryOwnerIds: op((h) => h.memory.ownerIds()),
  getMemoryBatch: op((h) => h.memory.batch()),
  undoMemoryBatch: op((h) => h.memory.undoBatch()),
  getLastDream: op((h) => h.memory.lastDream()),
  undoLastDream: op((h) => h.memory.undoLastDream()),
  dreamDetails: op((h) => h.memory.dreamDetails()),
  // Notes (#1541): slugs, versions (`expectedVersion`) and image limits are the handlers'. A shell sends a note's
  // images one saveNoteImage at a time and refs in the body, so a multi-image save never nears the frame cap.
  listNotes: op((h, _c, opts) => h.notes.list(opts), opt(shape({ includeArchived: opt(bool) }))),
  saveNote: op((h, c, draft, images, ref) => h.notes.save(draft, images, ref, c), noteDraft, opt(arr(image)), opt(cardRefGuard)),
  archiveNote: op((h, _c, slug) => h.notes.archive(slug), str),
  restoreNote: op((h, _c, slug) => h.notes.restore(slug), str),
  purgeNote: op((h, _c, slug) => h.notes.purge(slug), str),
  starNote: op((h, _c, slug, starred) => h.notes.star(slug, starred), str, bool),
  noteHistory: op((h, _c, slug) => h.notes.history(slug), str),
  // `bytes` locally, base64 here (decodeNoteImage) — the one op whose guard differs from its channel's.
  saveNoteImage: op((h, _c, data) => h.notes.saveImage(decodeNoteImage(data)), str),
  noteImage: op((h, _c, id) => h.notes.image(id), str),
  // A count only (#961): the remote shell's Home bubble and dot.
  homePending: op((h) => h.homePending()),
  roomSubscribe: op((h, c, chatId, opts) => h.rooms.subscribe(c, chatId, opts), uuidGuard, roomSubscribeGuard),
  roomLoadOlder: op((h, c, cursor, beforeItemId, limit) => h.rooms.loadOlder(c, cursor, beforeItemId, limit), roomCursorGuard, roomIdGuard, roomLimitGuard),
  roomUnsubscribe: op((h, c, key, mountId) => h.rooms.unsubscribe(c, key, mountId), roomKeyGuard, str),
  roomIntent: op((h, c, req) => h.rooms.intent(c, req), roomIntentGuard),
  roomSend: op((h, c, req) => h.rooms.send(c, req), roomSendGuard),
  roomStop: op((h, c, req) => h.rooms.stop(c, req), roomStopGuard),
  roomQueue: op((h, c, req) => h.rooms.queue(c, req), roomQueueGuard),
  roomCard: op((h, c, req) => h.rooms.card(c, req), roomCardGuard),
  roomDocument: op((h, c, req) => h.rooms.document(c, req), roomDocumentGuard),
  roomStageImage: op((h, c, req) => h.rooms.stageImage(c, req), roomStageImageGuard),
  roomLive: op((h, c, req) => h.rooms.live(c, req), roomLiveGuard),
  roomRelay: op((h, c, req) => h.rooms.relay(c, req), roomRelayGuard),
  roomPlan: op((h, c, req) => h.rooms.plan(c, req), roomPlanGuard),
  roomAgentSend: op((h, c, req) => h.rooms.agentSend(c, req), roomAgentSendGuard),
  homeMarkSeen: op((h, _c, upToPostId) => h.homeMarkSeen(upToPostId), homeMarkSeenGuard),
  // A bubble's Translate (#1322): text in, text out — no data-dir access; the host caps it in flight.
  translate: op((h, _c, text) => h.translate(text), str),
  // Never the key itself: `apiKeySet` says whether one is saved.
  getConfig: op((h) => ({ ...h.getConfig(), openaiApiKey: "" })),
  saveConfig: { args: [configPatch], run: (d, _c, patch) => {
    if (d.handshake.app && patch.systemControls !== undefined) throw new Error("System controls can only be changed on that Mac.");
    return d.handlers.applyConfig(patch);
  } },
  detectedClis: op((h) => h.detectedClis()),
  listSkills: op((h) => h.listSkills()),
  // Skills and retro proposals (#1537): the name check, built-in protection (delete touches only the user layer),
  // serialized writes and the proposals' stale-hash checks are the handlers', same as the local IPC.
  saveSkill: op((h, c, name, body, ref) => h.saveSkill(name, body, ref, c), str, str, opt(cardRefGuard)),
  deleteSkill: op((h, _c, name) => h.deleteSkill(name), str),
  skillProposalsList: op((h) => h.skillProposals.list()),
  skillProposalsApprove: op((h, _c, id) => h.skillProposals.approve(id), str),
  skillProposalsReject: op((h, _c, id) => h.skillProposals.reject(id), str),
  skillProposalsUndo: op((h, _c, id) => h.skillProposals.undo(id), str),
  listProjects: op((h) => h.listProjects()),
  saveProjects: op(async (h, _c, projects) => {
    await checkRemoteProjects(h, projects);
    return h.saveProjects(projects);
  }, arr(project)),
  availableClis: op((h) => h.availableClis()),
  // The Sprouts list (#983): its sections — Archived included — are the core's.
  routinesList: op((h) => h.routines.list()),
  routinesState: op((h) => h.routines.state()),
  routinesBuilds: op((h) => h.routines.builds()),
  // Sprouts execution and todo queues (#1534). Run now / Retry last step answer on admission (the panels
  // poll routinesState), so a long run never holds a call slot or fails on a reconnect. A run's step
  // outputs are cut to fit a frame (boundAttempts).
  routinesRunNow: op((h, _c, name, force) => h.routines.runNow(name, force), str, opt(bool)),
  routinesRetryLast: op((h, _c, name, runId, force) => h.routines.retryLast(name, runId, force), str, str, opt(bool)),
  // A dated pause (#1565): a state change in the sprout's lane, refused on a standby host.
  routinesPause: op((h, _c, name, opts) => h.routines.pause(name, opts), str, pauseGuard),
  // A one-time run (#1760): set or cancelled in the sprout's lane; its result goes to Home.
  routinesRunOnce: op((h, c, name, request, ref) => h.routines.runOnce(name, request, { surface: "desktop" }, ref, c), str, runOnceGuard, opt(cardRefGuard)),
  // Signals, handoffs and refused writes in bounded pages, the owner's edit, a held run's Drop (#1668).
  boardList: op((h, _c, query) => h.board.list(query), boardListGuard),
  boardSet: op((h, _c, change) => h.board.set(change), boardSetGuard),
  groupHold: op((h, _c, change) => h.board.hold(change), groupHoldGuard),
  // Works (#1784): bounded pages; a file goes out as base64, whose 10 MB limit fits a frame.
  workList: op((h, _c, filter, cursor) => h.work.list(filter, cursor), workFilterGuard, opt(str)),
  workGet: op((h, _c, id) => h.work.get(id), str),
  workAct: op((h, _c, id, action) => h.work.act(id, action), str, workActionGuard),
  workFile: op((h, _c, id, fileId) => h.work.file(id, fileId), str, str),
  routinesDropHeld: op((h, _c, name, slotAt) => h.routines.dropHeld(name, slotAt), str, str),
  routineStop: op((h, _c, name, run) => h.routines.stop(name, run), str, opt(str)),
  routinesAttempts: op((h, _c, runId) => boundAttempts(h.routines.attempts(runId)), str),
  // Sprouts authoring, watches and the builder (#1535). A typed step folder is checked on the core
  // (checkRemoteStepProjects); a watch is validated before it's polled; enable is idempotent (`alreadyEnabled`).
  routinesSave: op(async (h, _c, routine) => {
    await checkRemoteStepProjects(h, routine.name, routine.steps);
    return h.routines.save(routine);
  }, routineGuard),
  routinesDelete: op((h, _c, name) => h.routines.remove(name), str),
  routinesCheckNow: op((h, c, name, force, ref) => h.routines.checkNow(name, force, ref, c), str, opt(bool), opt(cardRefGuard)),
  routinesPreviewWatch: op((h, _c, watch: RoutineWatch) => {
    const error = describeWatchError(watch);
    if (error) throw new Error(error);
    return h.routines.previewWatch(watch);
  }, watchGuard),
  routinesEnableWatch: op((h, _c, name, queueExisting) => h.routines.enableWatch(name, queueExisting), str, bool),
  routinesSinkRecipients: op((h) => h.routines.sinkRecipients()),
  routinesDraftBrief: op((h, _c, sentence, previous) => h.routines.draftBrief(sentence, previous), str, opt(briefGuard)),
  routinesBuild: op(async (h, _c, brief) => {
    await checkRemoteBrief(h, brief);
    return h.routines.build(brief);
  }, briefGuard),
  routinesCancelBuild: op((h, _c, name) => h.routines.cancelBuild(name), str),
  routinesDismissBuild: op((h, _c, name) => h.routines.dismissBuild(name), str),
  todosList: op((h, _c, routine) => h.todos.list(routine), str),
  todosListAll: op((h) => h.todos.listAll()),
  todosAdd: op((h, _c, routine, text) => h.todos.add(routine, text), str, str),
  todosEdit: op((h, _c, id, text) => h.todos.edit(id, text), str, str),
  todosDelete: op((h, _c, id) => h.todos.remove(id), str),
  todosReorder: op((h, _c, id, order) => h.todos.reorder(id, order), str, num),
  todosClearFinished: op((h, _c, routine) => h.todos.clearFinished(routine), str),
  todosRetry: op((h, _c, id) => h.todos.retry(id), str),
  availableModels: op((h) => h.models()),
  // Channel project grants (#1255): the owner's Settings list and per-channel toggles; the handler
  // checks the channel is known and every path is in the core's registry.
  channelProjectsList: op((h) => h.channelProjects.list()),
  channelProjectsSet: op((h, _c, surface, scopeId, paths) => h.channelProjects.set(surface, scopeId, paths),
    oneOf("discord", "teams"), str, arr(str)),
  // Seeds in Home (#1235): the list, Done / Let it go, Undo, Edit (#1372) and Snooze / Wake (#1655) — the handlers check every argument
  // and the version the owner saw, same as the local IPC.
  listSeeds: op((h) => h.seeds.list()),
  resolveSeed: op((h, _c, id, status, version, reason) => h.seeds.resolve(id, status, version, reason),
    str, oneOf("done", "dismissed"), num, opt(oneOf("not-interested", "wrong"))),
  undoSeed: op((h, _c, id, version) => h.seeds.undo(id, version), str, num),
  editSeed: op((h, _c, id, text, version) => h.seeds.edit(id, text, version), str, str, num),
  snoozeSeed: op((h, _c, id, action, version) => h.seeds.snooze(id, action, version), str, oneOf("tomorrow", "next-week", "wake"), num),
  // Home's Reminders chip (#1364): only the owner's untargeted reminders, same as the local IPC.
  listReminders: op((h) => h.reminders.list()),
  cancelReminder: op((h, _c, id) => h.reminders.cancel(id), str),
  shiftReminder: op((h, _c, id, action, at) => h.reminders.shift(id, action, at), str, oneOf("skip", "resume"), str),
  // Phone push (#1978): a phone registers itself (PHONE_OPS), and any shell's Settings reads the health and sends a test.
  pushRegister: op((h, c, req) => h.push.register(c, req), pushRegisterGuard),
  pushUnregister: op((h, c) => h.push.unregister(c)),
  pushStatus: op((h) => h.push.status()),
  pushTest: op((h) => h.push.test()),
  // The core's self-update from a shell's About (#838).
  coreUpdateStatus: { args: [], run: (d) => updates(d).updateStatus() },
  coreUpdateApply: { args: [bool], run: async (d, _c, force: boolean) => forShell(await updates(d).update(force, d.shellContract ?? CONTRACT_RANGE)) },
};

export interface RemoteDeps {
  handshake: Handshake;
  /** What this process is, told to every bridge: one that expects the other is let go. Absent = `bean-core`. */
  role?: BridgeRole;
  attachments: Pick<Attachments, "attach" | "run" | "heartbeat" | "resume" | "detach" | "disconnected" | "hasFeature">;
  handlers: HostHandlers;
  /** Whether this process holds the scheduler lease now: without it no shell is let in and nothing runs. Absent = always. */
  held?: () => boolean;
  /** Devices aren't let in any more (`createRemoteAccess`): whatever comes until the socket is gone is ignored. Absent = never. */
  over?: () => boolean;
  /** Why nothing new is taken right now, though the connections stay. Absent = never. */
  refusal?: () => string | undefined;
  /** The core self-update (`bean-core update`, and a shell's coreUpdateApply with the shell's `contract` range);
   * absent = refused like any unknown first frame. */
  update?: (force: boolean, contract?: ContractRange) => Promise<CoreUpdateResult>;
  /** The attached shell's contract range: set per connection by `serveConnection`. */
  shellContract?: ContractRange;
  /** A shell's coreUpdateStatus (#838). */
  updateStatus?: () => Promise<CoreUpdateStatus>;
  /** An "updated" result has been written out: exit now, so the service manager starts the new version. */
  onUpdated?: () => void;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
// Never String() wire data: a frame like {"toString":0} makes the coercion throw.
const message = (err: unknown): string => (err instanceof Error ? err.message : "The call failed.");

/** That app cuts it at 300 characters and always adds the core's update command after it. */
const PRE_RANGE_REFUSAL = "The Bean app on this computer is older than the core. Update the Bean app on this computer. "
  + "The core update command shown with this message won't help: the core is already newer.";

export const NOT_HELD = "Another Bean may be running this data directory, so this one takes no requests.";

/** One shell connection: the bridge's preface and the attach handshake first, then calls, heartbeats, resume and detach. `ready` = its first
 * frame was a good one. Returns what drops it at once. */
export function serveConnection(sock: Socket, deps: RemoteDeps, ready: () => void = () => {}): () => void {
  let bridge: Bridge | undefined;
  let attached: { generation: number; clientId: ClientId; deps: RemoteDeps } | undefined;
  const inFlight = new Set<number>();
  // Set on a refusal or detach: frames already read (same chunk) are ignored after it.
  let closed = false;
  const close = (): void => {
    gone();
    sock.end();
    const linger = setTimeout(() => sock.destroy(), CLOSE_LINGER_MS);
    sock.once("close", () => clearTimeout(linger));
  };
  // Not a detach: its chats get the grace. By generation, so a connection that was replaced takes nothing from the new one.
  const gone = (): void => {
    closed = true;
    if (attached) deps.attachments.disconnected(attached.generation);
  };
  const drop = (): void => {
    gone();
    sock.destroy();
  };
  const send = (m: unknown): boolean => {
    if (sock.destroyed || sock.writableEnded) return true;
    const frame = encodeFrame(m);
    if (!frame) return false;
    if (sock.writableLength + frame.length > MAX_OUTBOX_BYTES) { sock.destroy(); return true; }
    sock.write(frame);
    return true;
  };
  const fail = (why: string, code?: string): void => {
    send({ type: "error", message: why, ...(code ? { code } : {}) });
    close();
  };
  /** What the core sends by itself. One too big for a frame ends the connection: left out, the shell would never know it
   * missed something, and attaching again brings it up to date. */
  const push = (m: AttachmentMessage): void => { if (!send(m)) fail("An update was too large to send. Connecting again to catch up."); };
  const update = (force: boolean, run: NonNullable<RemoteDeps["update"]>): void => {
    closed = true; // one request per connection
    ready();
    void run(force).catch((err: unknown): CoreUpdateResult => ({ status: "error", message: message(err) })).then((result) => {
      send({ type: "update", result });
      sock.end(() => { if (result.status === "updated") deps.onUpdated?.(); });
    });
  };
  /** The first frame: the bridge's preface, or `bean-core update` on this machine. */
  const open = (msg: unknown): void => {
    if (isObj(msg) && msg.type === "update") {
      if (deps.held?.() === false) return fail(NOT_HELD);
      return deps.update ? update(msg.force === true, deps.update) : fail("The Bean running here isn't updated with `bean-core update`. Update it from its own app.");
    }
    if (!bridgeGuard(msg)) return fail("The first frame must be the bridge preface.");
    const preface = msg as Bridge;
    const role = deps.role ?? "headless";
    send({ type: "bridgeAck", role } satisfies BridgeAck);
    if (preface.expectedRole !== role) return close();
    bridge = preface;
  };
  /** Whether this connection is offered an op, and may call it. */
  const offers = (name: string, via: Bridge): boolean => deps.handshake.ops?.includes(name) !== false
    && (!PHONE_OPS.has(name) || (via.mode === "paired" && mobileDevice(via.device)));
  const hello = (msg: unknown, via: Bridge): void => {
    if (!isObj(msg) || msg.type !== "attach") return fail("The first frame must be the attach handshake.");
    const shellContract = contractRange(msg);
    if (!shellContract || msg.contract !== shellContract.max) return fail("malformed contract range");
    const agreed = negotiateContract(contractRange(deps.handshake) ?? CONTRACT_RANGE, shellContract);
    if (!agreed.ok) {
      // An app from before contract ranges (#1883) shows its own "Update the older one" unless the refusal's
      // handshake names its own version; then it shows this message, and still never attaches (#1914).
      const preRange = agreed.older === "shell" && msg.minContract === undefined && msg.maxContract === undefined;
      const { min, max } = shellContract;
      send(preRange
        ? { type: "error", handshake: { ...deps.handshake, contract: max, minContract: min, maxContract: max }, message: PRE_RANGE_REFUSAL }
        : { type: "error", handshake: deps.handshake, message: agreed.message });
      return close();
    }
    // A name this core doesn't know is ignored.
    const announced = msg.features === undefined ? [] : nameList(msg.features, 32);
    if (!announced) return fail("malformed features");
    const features = new Set(announced.filter((f): f is ShellFeature => (SHELL_FEATURES as readonly string[]).includes(f)));
    if (!attachDeviceGuard(msg.device)) return fail("malformed device");
    const said = msg.device as { kind: DeviceKind } | undefined;
    const paired = via.mode === "paired" ? via : undefined;
    if (paired && said && said.kind !== paired.device) return fail("This device's key was set up for another kind of device.");
    const device = paired ? { kind: paired.device } : said;
    const refused = deps.held?.() === false ? NOT_HELD : deps.refusal?.();
    if (refused !== undefined) return fail(refused);
    let result;
    try {
      result = deps.attachments.attach(msg.shellId, push, { close: drop, features, ...(device ? { device } : {}), ...(paired ? { keyId: paired.keyId } : {}) });
    } catch (err) { return fail(message(err)); }
    if (!result.ok) return fail(result.message, result.code);
    ready();
    const { generation, clientId } = result;
    attached = { generation, clientId, deps: { ...deps, shellContract } };
    const { ops } = deps.handshake;
    send({ type: "attached", handshake: { ...deps.handshake, contract: agreed.contract, ...(ops ? { ops: ops.filter((name) => offers(name, via)) } : {}) }, generation, clientId });
  };
  const call = (msg: Record<string, unknown>, a: NonNullable<typeof attached>, via: Bridge): void => {
    const id = msg.id;
    // An answer goes by its id alone, so a second call on one that still runs can't be answered.
    if (!Number.isSafeInteger(id) || inFlight.has(id as number)) return fail("malformed call id");
    const reply = (r: { ok: true; value: unknown } | { ok: false; error: string }): void => {
      if (!send({ type: "result", id, ...r })) send({ type: "result", id, ok: false, error: "The result is over the frame cap." });
    };
    const name = msg.op;
    const remote = typeof name === "string" && Object.hasOwn(REMOTE_OPS, name) ? REMOTE_OPS[name] : undefined;
    if (!remote || !offers(name as string, via)) return reply({ ok: false, error: `${typeof name === "string" ? name : "That operation"} is not allowed over a remote attach.` });
    const args = msg.args ?? [];
    if (!Array.isArray(args) || !argsOk(remote.args, args)) return reply({ ok: false, error: `Malformed arguments for ${name}.` });
    const refused = deps.held?.() === false ? NOT_HELD : deps.refusal?.();
    if (refused !== undefined) return reply({ ok: false, error: refused });
    if (inFlight.size >= MAX_IN_FLIGHT) return reply({ ok: false, error: "Too many calls in flight." });
    inFlight.add(id as number);
    deps.attachments.run(a.generation, () => remote.run(a.deps, a.clientId, ...args))
      .then((value) => {
        reply({ ok: true, value });
        // The answer is out: close and exit, so the service manager starts the new version.
        if (name === "coreUpdateApply" && isObj(value) && value.status === "updated") {
          closed = true;
          sock.end(() => deps.onUpdated?.());
        }
      }, (err: unknown) => reply({ ok: false, error: message(err) }))
      .finally(() => { inFlight.delete(id as number); });
  };
  const lifecycle = (fn: () => void): void => {
    try { fn(); } catch (err) { fail(message(err)); }
  };
  const frame = (msg: unknown): void => {
    if (!bridge) return open(msg);
    if (!attached) return hello(msg, bridge);
    const a = attached;
    if (!isObj(msg)) return fail("malformed frame");
    switch (msg.type) {
      case "call": return call(msg, a, bridge);
      case "heartbeat": return lifecycle(() => deps.attachments.heartbeat(a.generation, msg.acks, msg));
      case "resume": return lifecycle(() => deps.attachments.resume(a.generation, msg.acks));
      case "detach":
        lifecycle(() => deps.attachments.detach(a.generation));
        return close();
      default: return fail("unknown frame type");
    }
  };
  const read = frameReader((msg) => {
    if (closed || deps.over?.()) return;
    // Whatever a frame does, a throw closes only this connection — never the core.
    try { frame(msg); } catch { fail("malformed frame"); }
  }, (why) => { if (!closed) fail(why); });
  sock.on("data", read);
  sock.on("end", read.end);
  sock.on("error", () => {});
  sock.on("close", gone);
  return drop;
}

/** Something else serves the socket path now, maybe on its way out. */
export class SocketBusyError extends Error {
  constructor(path: string) { super(`another bean-core is already serving ${path}.`); }
}

export interface RemoteServer { path: string; close: () => void }

/** Listens on `<dir>/core.sock` (0600) — only inside a private (0700) directory this user owns. A
 * stale socket from a crash is replaced; a live one (another bean-core on this data) is not. `close` takes no more
 * connections and drops every one there is, attached or not; the socket file goes with it. */
export async function listenRemote(dir: string, deps: RemoteDeps): Promise<RemoteServer> {
  const st = lstatSync(dir);
  if (!st.isDirectory() || (st.mode & 0o077) !== 0 || (process.getuid && st.uid !== process.getuid())) {
    throw new Error(`${dir} must be a private (0700) directory owned by this user.`);
  }
  const path = coreSocketFile(dir);
  await clearStale(path, deps.held);
  const drops = new Set<() => void>();
  let waiting = 0;
  const server = createServer((sock) => {
    if (waiting >= MAX_PRE_ATTACH) return void sock.destroy();
    waiting++;
    const timer = setTimeout(() => sock.destroy(), HANDSHAKE_TIMEOUT_MS);
    let waits = true;
    const settled = (): void => {
      if (!waits) return;
      waits = false;
      waiting--;
      clearTimeout(timer);
    };
    const drop = serveConnection(sock, deps, settled);
    drops.add(drop);
    sock.on("close", () => { settled(); drops.delete(drop); });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", (err: NodeJS.ErrnoException) => reject(err.code === "EADDRINUSE" ? new SocketBusyError(path) : err));
    server.listen(path, resolve);
  });
  let open = true;
  // Node removes the socket file as the server closes. Removing it by path later could take a successor's.
  const close = (): void => {
    if (!open) return;
    open = false;
    server.close();
    for (const drop of [...drops]) drop();
  };
  try { chmodSync(path, 0o600); } catch (err) { close(); throw err; }
  server.on("error", (err) => console.error("bean-core: attach socket failed", err));
  return { path, close };
}

/** Removes a socket file nobody listens on any more. Only certain ones: refused, still the same file of this user, and
 * this process holds the data directory. */
async function clearStale(path: string, held: RemoteDeps["held"]): Promise<void> {
  const look = (): Stats | undefined => {
    try { return lstatSync(path); } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw err;
    }
  };
  const st = look();
  if (!st) return;
  if (!st.isSocket()) throw new Error(`${path} exists and is not a socket.`);
  const code = await new Promise<string | undefined>((resolve) => {
    const s = connect(path);
    s.once("connect", () => { s.destroy(); resolve(undefined); });
    s.once("error", (err: NodeJS.ErrnoException) => resolve(err.code ?? "unknown"));
  });
  if (code === "ENOENT") return;
  if (code === undefined) throw new SocketBusyError(path);
  if (code !== "ECONNREFUSED") throw new Error(`can't tell whether ${path} is in use (${code}).`);
  const now = look();
  if (!now) return;
  if (!now.isSocket() || now.dev !== st.dev || now.ino !== st.ino) throw new SocketBusyError(path);
  if (process.getuid && now.uid !== process.getuid()) throw new Error(`${path} belongs to another user.`);
  if (held?.() === false) throw new SocketBusyError(path);
  unlinkSync(path);
}

/** Keeps the socket open for as long as this process holds the scheduler lease: `open` once it does (again is fine),
 * `close` as it loses it or quits, for good. While a Bean on its way out still serves the path, it tries again. */
export function createRemoteListener(deps: { held: () => boolean; listen: () => Promise<RemoteServer>; onError: (err: Error) => void; retryMs?: number }) {
  let server: RemoteServer | undefined;
  let state: "idle" | "opening" | "closed" = "idle";
  let told = false;
  const closed = (): boolean => state === "closed";
  const later = (): void => { setTimeout(() => void attempt(), deps.retryMs ?? 1_000).unref(); };
  const attempt = async (): Promise<void> => {
    if (closed()) return;
    if (!deps.held()) return later(); // lapsed, and renewed or lost by the next beat
    try {
      const s = await deps.listen();
      if (closed()) s.close();
      else server = s;
    } catch (err) {
      if (closed()) return;
      const busy = err instanceof SocketBusyError;
      if (!busy || !told) deps.onError(err as Error);
      told = true;
      if (busy) later();
    }
  };
  return {
    open: async (): Promise<void> => {
      if (state !== "idle") return;
      state = "opening";
      await attempt();
    },
    close: (): void => {
      state = "closed";
      server?.close();
      server = undefined;
    },
  };
}

/** `bean-core update`'s side of the socket: one update request to the running core. Undefined when
 * no core is listening (stopped or crash-looping). */
export function requestUpdate(path: string, force: boolean): Promise<CoreUpdateResult | undefined> {
  return new Promise((resolve, reject) => {
    const sock = connect(path);
    let answered = false;
    const answer = (r: CoreUpdateResult | undefined): void => {
      answered = true;
      sock.destroy();
      resolve(r);
    };
    sock.once("error", (err: NodeJS.ErrnoException) => {
      if (answered) return;
      if (err.code === "ENOENT" || err.code === "ECONNREFUSED") answer(undefined);
      else reject(err);
    });
    sock.once("connect", () => { sock.write(encodeFrame({ type: "update", force })!); });
    const read = frameReader((m) => {
      if (answered || !isObj(m)) return;
      if (m.type === "update" && isObj(m.result)) answer(m.result as CoreUpdateResult);
      else if (m.type === "error") answer({ status: "error", message: typeof m.message === "string" ? m.message : "The core refused the update." });
    }, (why) => { if (!answered) answer({ status: "error", message: why }); });
    sock.on("data", read);
    sock.on("end", read.end);
    sock.once("close", () => { if (!answered) reject(new Error("The core closed the connection without answering.")); });
  });
}
