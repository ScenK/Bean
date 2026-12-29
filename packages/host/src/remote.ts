import { beanDir, coreSocketFile, describeStepError, describeWatchError, MAX_NOTE_IMAGE_BYTES, PROACTIVITY_LEVELS, type RoutineWatch } from "@bean/core";
import { chmodSync, lstatSync, statSync, unlinkSync } from "node:fs";
import { isAbsolute } from "node:path";
import { connect, createServer, type Socket } from "node:net";
import type { Readable, Writable } from "node:stream";
import { StaleAttachmentError, type Attachments } from "./attachments.js";
import { busyLabel, type CoreUpdateResult, type CoreUpdateStatus } from "./core-update.js";
import {
  argsOk, boardListGuard, boardSetGuard, briefGuard, buildHandshake, cardAnswerGuard, coRecipientsGuard, CONTRACT_VERSION, groupHoldGuard, guard as g, nameList, pauseGuard, resumeGuard, routineGuard, runOnceGuard, SHELL_FEATURES, watchGuard, workActionGuard, workFilterGuard,
  type Guard, type Handshake, type ShellFeature,
} from "./contract.js";
import type { HostHandlers } from "./host.js";
import type { StepAttemptView } from "./routines.js";
import type { ClientId } from "./shell-ops.js";
import { KEEP_REASONS } from "./chat-sessions.js";
import { PLAN_CONTROLS } from "./plan-tasks.js";

// Remote attach (#809): bean-core (or the desktop app, when its owner lets a phone in) listens on a unix
// socket inside the 0700 data directory — never a TCP port — and a shell on another machine reaches it through SSH only, with `bean-core attach`
// piping stdio to that socket (`ssh <host> bean-core attach`, or `… docker exec -i <c> bean-core
// attach`). The wire is length-prefixed JSON frames (4-byte big-endian length, then UTF-8 JSON):
//
//   shell → core: {type:"attach", shellId, contract, ifFree?, takeoverGeneration?, features?} first, then
//                 {type:"call", id, op, args}, {type:"heartbeat", acks?, idleS?, phone?}, {type:"resume", acks}, {type:"detach"}
//   core → shell: {type:"attached", handshake, generation, clientId}, {type:"result", id, ok, value|error},
//                 the attachment's {type:"push"…} / {type:"revoked"}, and {type:"error", message} before a close
//
// `features` (#1531, still v9): what the shell can do beyond the base contract (SHELL_FEATURES; unknown
// names ignored), kept per connection. The handshake's `ops` lists what this core runs.
//
// Safe attach (#1378, still contract 6 — both fields optional): `ifFree: true` takes the core only from
// a shell with no running work that reported `idleS` ≥ IDLE_TAKEOVER_S; otherwise the core answers
// {type:"busy", generation, working, idleS?} and closes. `takeoverGeneration` (`ifFree: false`) = the
// user confirmed taking over that generation; a stale one gets a fresh `busy`. A legacy attach (neither)
// takes over as before. The same install reattaching replaces its old socket without `revoked`.
//
// `bean-core update` (#837) sends {type:"update", force} as its first frame instead — no attachment,
// so it never displaces a shell — and gets one {type:"update", result} back before the close. An
// attached shell updates through the coreUpdateStatus / coreUpdateApply ops (#838): no arguments
// beyond `force` (no URL, path or key), the new core must speak this contract, and an "updated"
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

/** A frame, or undefined when its body is over MAX_FRAME_BYTES. */
export function encodeFrame(msg: unknown): Buffer | undefined {
  const body = Buffer.from(JSON.stringify(msg) ?? "null", "utf8");
  if (body.length > MAX_FRAME_BYTES) return undefined;
  const head = Buffer.alloc(4);
  head.writeUInt32BE(body.length);
  return Buffer.concat([head, body]);
}

/** Splits a byte stream into frames. A declared length over the cap fails on the header, before its
 * body is buffered; after a failure every later chunk is ignored. */
export function frameReader(onFrame: (msg: unknown) => void, onError: (why: string) => void): (chunk: Buffer) => void {
  let chunks: Buffer[] = [];
  let size = 0;
  let need = 4;
  let dead = false;
  return (chunk) => {
    if (dead) return;
    chunks.push(chunk);
    size += chunk.length;
    while (!dead && size >= need) {
      const buf = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, size);
      const len = buf.readUInt32BE(0);
      if (len > MAX_FRAME_BYTES) {
        dead = true;
        onError(`frame of ${len} bytes is over the ${MAX_FRAME_BYTES}-byte cap`);
        return;
      }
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
      try { msg = JSON.parse(buf.subarray(4, 4 + len).toString("utf8")); } catch {
        dead = true;
        onError("malformed frame");
        return;
      }
      onFrame(msg);
    }
  };
}

// Argument guards, in the same order as the IPC channels of the same name (app/src/channel-contract.ts;
// its test checks every op here is a `core` channel with the same arity).
const { str, num, bool, obj, arr, opt, oneOf, shape, nullable } = g;
const turn = shape({ role: oneOf("user", "assistant", "system"), content: str, id: opt(str) });
const keyedTurn = shape({ key: str, role: oneOf("user", "assistant"), content: str });
const chatRequest = shape({
  history: arr(turn), summary: opt(str), message: str, gap: opt(bool), source: opt(str), incognito: opt(bool), droppedUrl: opt(str),
  linkedNote: opt(obj), images: opt(arr(shape({ data: str, mimeType: str }))), documents: opt(arr(() => true)), turnId: opt(str),
  delta: opt(arr(keyedTurn)), effort: opt(str), settledTask: opt(str), coRecipients: opt(coRecipientsGuard), bindingGeneration: opt(str),
});
// Home over SSH (#997): its open and its saves, so a remote shell reaches the main conversation too.
const threadSave = shape({
  id: str, title: str, items: arr(() => true), noteSlug: opt(str), turns: opt(arr(keyedTurn)), mainCursor: opt(num),
  bindingGeneration: opt(str), bindingCursor: opt(num), resume: opt(resumeGuard),
});
const closeOpts = shape({ incognito: bool, rejected: arr(str), mountId: str });
const reaction = shape({ messageId: str, emoji: str, text: str, removed: opt(bool) });
const taskAnchor = shape({ from: str, text: str, excerpt: opt(str) });
const delegateStart = shape({ projectPath: str, prompt: str, instruction: str, model: opt(str), effort: opt(str), cli: opt(str), skillName: opt(str) });
const botSurface = oneOf("discord", "teams");
const handoffItem = shape({ role: oneOf("user", "reply"), text: str, agent: opt(str), to: opt(str) });
const liveStart = shape({
  agent: str, projectPath: str, ask: str, label: opt(str), model: opt(str), effort: opt(str),
  history: opt(arr(handoffItem)), requestId: opt(str),
});
const deskContinueLink = shape({
  channelId: str, title: str, summary: opt(str), turns: opt(arr(keyedTurn)), lastAsk: opt(str), lastFinal: opt(str), threadAgent: opt(str),
});
const deskContinue = shape({
  channelId: str, title: str, history: opt(arr(handoffItem)), summary: opt(str), sessionId: opt(str), lastAsk: opt(str), lastFinal: opt(str),
});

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
  chat: op((h, c, req, mountId) => h.chat.chat(c, mountId, req), chatRequest, str),
  chatStop: op((h, c, mountId, turnId) => h.chat.stop(c, mountId, turnId), str, str),
  chatIncognito: op((h, c, on, mountId) => h.chat.incognito(c, mountId, on), bool, str),
  // Mount-checked like every chat op: a chat's thread pin and Home's drain are the host's, per mount.
  // keepNote: an older v9 shell can't look notes up, so its save never unlinks one; a `noteLink` shell (#1541)
  // links and unlinks like a local window.
  chatThreadSave: {
    args: [threadSave, str],
    run: (d, c, req, mountId) => d.handlers.chat.threadSave(c, mountId, req, { keepNote: !d.attachments.hasFeature(c, "noteLink") }),
  },
  chatThreadGet: op((h, c, id, mountId) => h.chat.threadGet(c, mountId, id), str, str),
  // A chat open on another device: handed over, or answered as `held`.
  chatThreadTake: op((h, c, id, mountId, lookOnly) => h.chat.threadTake(c, mountId, id, lookOnly), str, str, opt(bool)),
  chatYield: op((h, c, mountId, answer) => h.chat.yield(c, mountId, answer), str, opt(oneOf(...KEEP_REASONS))),
  // Home's owner-DM rows (#1000): mount-checked, and refused unless that chat holds Home on the log.
  chatMainSince: op((h, c, cursor, mountId) => h.chat.mainSince(c, mountId, cursor), num, str),
  // A bound chat's Discord thread rows (#1576): mount-checked; a stale generation answers `unbound`.
  chatBoundSince: op((h, c, cursor, generation, mountId) => h.chat.boundSince(c, mountId, cursor, generation), num, str, str),
  // Unlink a bound chat (#1580): mount-checked; a stale generation is refused.
  chatUnbind: op((h, c, generation, mountId) => h.chat.unbind(c, mountId, generation), str, str),
  // Reconnect an older plain-continued chat to its thread (#1581): mount-checked; the host checks the saved pointer.
  chatReconnect: op((h, c, conversationId, mountId) => h.chat.reconnect(c, mountId, conversationId), str, str),
  chatAdopt: op((h, c, conversationId, mountId) => h.chat.adopt(c, mountId, conversationId), str, str),
  // A reaction on a chat's message (#1286): mount-checked; the owner is the only desktop actor.
  chatReact: op((h, c, req, mountId) => h.chat.react(c, mountId, req), reaction, str),
  // Home context for a task chat spun off it (#1328): mount-checked, refused for any chat but Home.
  chatGatherContext: op((h, c, anchor, mountId) => h.chat.gatherContext(c, mountId, anchor), taskAnchor, str),
  rememberOnClose: op((h, c, transcript, opts) => h.chat.rememberOnClose(c, transcript, opts), arr(turn), closeOpts),
  delegateStart: op((h, c, req, mountId) => h.chat.delegateStart(c, mountId, req), delegateStart, str),
  chatSproutRun: op((h, c, name, thread, mountId, force) => h.chat.sproutRun(c, mountId, name, thread, force), str, str, str, opt(bool)),
  chatTodoDispatch: op((h, c, routine, text, mode, thread, mountId, force) => h.chat.todoDispatch(c, mountId, routine, text, mode, thread, force), str, str, oneOf("run", "queue"), str, str, opt(g.either(bool, str))),
  delegateCancel: op((h, _c, taskId) => h.cancelDelegate(taskId), str),
  // A delegate card's Dismiss / the agent session's End (epic #1111): the chat's task grant ends.
  delegateRevoke: op((h, c, mountId) => h.chat.revokeGrant(c, mountId), str),
  liveStart: op((h, c, req, mountId) => h.chat.liveStart(c, mountId, req), liveStart, str),
  liveSend: op((h, c, sessionId, text, mountId, delta) => h.chat.liveSend(c, mountId, sessionId, text, delta), str, str, str, opt(arr(handoffItem))),
  liveStop: op((h, c, sessionId, mountId) => h.chat.liveStop(c, mountId, sessionId), str, str),
  liveInterrupt: op((h, c, sessionId, mountId, turns) => h.chat.liveInterrupt(c, mountId, sessionId, turns), str, str, num),
  liveBotSteer: op((h, c, text, mountId) => h.chat.liveBotSteer(c, mountId, text), str, str),
  liveResume: op((h, c, sessionId, mountId, delta) => h.chat.liveResume(c, mountId, sessionId, delta), str, str, opt(arr(handoffItem))),
  // A linked chat's mount takes back its detached agent sessions (#1582).
  liveBoundAttach: op((h, c, mountId) => h.chat.liveBoundAttach(c, mountId), str),
  // Steer from Discord (#1583): generation-checked, the session must be this chat's.
  liveBoundSelect: op((h, c, sessionId, generation, mountId) => h.chat.liveBoundSelect(c, mountId, sessionId, generation), str, str, str),
  chatPreviewFile: op((h, c, raw, mountId) => h.chat.previewFile(c, mountId, raw), str, str),
  // Interactive plans (#1455): mount-checked; the host re-validates the plan and refuses Home.
  planStart: op((h, c, plan, mountId) => h.chat.planStart(c, mountId, plan), obj, str),
  planControl: op((h, c, planId, action, generation, stepId, mountId) => h.chat.planControl(c, mountId, planId, action, generation, stepId),
    str, oneOf(...PLAN_CONTROLS), num, str, str),
  // Another agent for the step whose agent failed (#1849): the host checks the agent and the step.
  planReassign: op((h, c, planId, stepId, cli, generation, mountId) => h.chat.planReassign(c, mountId, planId, stepId, cli, generation),
    str, str, str, num, str),
  // Mount-owned cards and staging (#1539): each checks the chat is attached to this client, and a card only
  // confirms in the chat whose turn built it (claimed before any await; dropped with the chat's release).
  planGraduate: op((h, c, planId, name, mountId) => h.chat.planGraduate(c, mountId, planId, name), str, str, str),
  sendToDestination: op((h, c, proposalId, optionId, mountId) => h.chat.sendToDestination(c, mountId, proposalId, optionId), str, str, str),
  routineDraftSave: op((h, c, id, mountId) => h.chat.routineDraftSave(c, mountId, id), str, str),
  // A signal / group-pause card's answer (#1673): only in the chat whose turn built it.
  chatBoardConfirm: op((h, c, answer, mountId) => h.chat.coordinationAnswer(c, mountId, "signal", answer), cardAnswerGuard, str),
  chatGroupPauseConfirm: op((h, c, answer, mountId) => h.chat.coordinationAnswer(c, mountId, "group", answer), cardAnswerGuard, str),
  chatStageImage: op((h, c, data, mime, mountId) => h.chat.stageImage(c, mountId, data, mime), str, str, str),
  // The chat window's history sidebar (#1539): no mount; the host refuses any client but the chat window.
  chatThreadList: op((h, c) => h.chat.history(c).list()),
  chatThreadSearch: op((h, c, query) => h.chat.history(c).search(query), str),
  chatThreadDelete: op((h, c, id) => h.chat.history(c).delete(id), str),
  chatThreadStar: op((h, c, id, starred) => h.chat.history(c).star(id, starred), str, bool),
  chatThreadRename: op((h, c, id, title) => h.chat.history(c).rename(id, title), str, str),
  chatThreadGroup: op((h, c, ids, name) => h.chat.history(c).group(ids, name), arr(str), nullable(str)),
  chatThreadGroupRename: op((h, c, from, to) => h.chat.history(c).groupRename(from, to), str, str),
  // Continue in Discord (#1330): mount-checked; the host refuses Home and an off-the-record chat.
  deskContinue: op((h, c, req, mountId) => h.chat.deskContinue(c, mountId, req), deskContinue, str),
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
  saveNote: op((h, _c, draft, images) => h.notes.save(draft, images), noteDraft, opt(arr(image))),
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
  // A bubble's Translate (#1322): text in, text out — no data-dir access; the host caps it in flight.
  translate: op((h, _c, text) => h.translate(text), str),
  // Never the key itself: `apiKeySet` says whether one is saved.
  getConfig: op((h) => ({ ...h.getConfig(), openaiApiKey: "" })),
  saveConfig: op((h, _c, patch) => h.applyConfig(patch), configPatch),
  detectedClis: op((h) => h.detectedClis()),
  listSkills: op((h) => h.listSkills()),
  // Skills and retro proposals (#1537): the name check, built-in protection (delete touches only the user layer),
  // serialized writes and the proposals' stale-hash checks are the handlers', same as the local IPC.
  saveSkill: op((h, _c, name, body) => h.saveSkill(name, body), str, str),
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
  routinesRunOnce: op((h, _c, name, request) => h.routines.runOnce(name, request, { surface: "desktop" }), str, runOnceGuard),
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
  routinesCheckNow: op((h, _c, name, force) => h.routines.checkNow(name, force), str, opt(bool)),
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
  // The core's self-update from a shell's About (#838).
  coreUpdateStatus: { args: [], run: (d) => updates(d).updateStatus() },
  coreUpdateApply: { args: [bool], run: async (d, _c, force: boolean) => forShell(await updates(d).update(force, CONTRACT_VERSION)) },
};

/** What a core tells its remote shells, headless or in the desktop app. No capabilities either way: the
 * host-bound channels never run over the wire. */
export const remoteHandshake = (version: string, { selfUpdate }: { selfUpdate: boolean }): Handshake =>
  buildHandshake(version, process.platform, [], {
    // `ops` (#1531): what this core runs, so a newer shell hides what it doesn't.
    ops: Object.keys(REMOTE_OPS).filter((name) => selfUpdate || !name.startsWith("coreUpdate")),
    // `Intl` already honors `TZ`, POSIX strings like EST5EDT included.
    tz: Intl.DateTimeFormat().resolvedOptions().timeZone, desktopNotify: false, textDocuments: true, handoffCheck: true, workRows: true,
  });

export interface RemoteDeps {
  handshake: Handshake;
  attachments: Pick<Attachments, "attach" | "run" | "heartbeat" | "resume" | "detach" | "hasFeature">;
  handlers: HostHandlers;
  /** The core self-update (`bean-core update`, and a shell's coreUpdateApply with its `contract`);
   * absent = refused like any unknown first frame. */
  update?: (force: boolean, contract?: number) => Promise<CoreUpdateResult>;
  /** A shell's coreUpdateStatus (#838). */
  updateStatus?: () => Promise<CoreUpdateStatus>;
  /** An "updated" result has been written out: exit now, so the service manager starts the new version. */
  onUpdated?: () => void;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
// Never String() wire data: a frame like {"toString":0} makes the coercion throw.
const message = (err: unknown): string => (err instanceof Error ? err.message : "The call failed.");

/** One shell connection: the attach handshake first, then calls, heartbeats, resume and detach. */
export function serveConnection(sock: Socket, deps: RemoteDeps): void {
  let attached: { generation: number; clientId: ClientId } | undefined;
  let inFlight = 0;
  // Set on a refusal, detach or revocation: frames already read (same chunk) are ignored after it.
  let closed = false;
  const close = (): void => {
    closed = true;
    sock.end();
  };
  const send = (m: unknown): boolean => {
    if (sock.destroyed || sock.writableEnded) return true;
    if (sock.writableLength > MAX_OUTBOX_BYTES) { sock.destroy(); return true; }
    const frame = encodeFrame(m);
    if (!frame) return false;
    sock.write(frame);
    return true;
  };
  const fail = (why: string): void => {
    send({ type: "error", message: why });
    close();
  };
  const update = (force: boolean, run: NonNullable<RemoteDeps["update"]>): void => {
    closed = true; // one request per connection
    void run(force).catch((err: unknown): CoreUpdateResult => ({ status: "error", message: message(err) })).then((result) => {
      send({ type: "update", result });
      sock.end(() => { if (result.status === "updated") deps.onUpdated?.(); });
    });
  };
  const hello = (msg: unknown): void => {
    if (isObj(msg) && msg.type === "update" && deps.update) return update(msg.force === true, deps.update);
    if (!isObj(msg) || msg.type !== "attach") return fail("The first frame must be the attach handshake.");
    if (msg.contract !== CONTRACT_VERSION) {
      send({ type: "error", handshake: deps.handshake, message: `Contract version mismatch: the core speaks v${CONTRACT_VERSION}.` });
      return close();
    }
    const { ifFree, takeoverGeneration } = msg;
    if (ifFree !== undefined && typeof ifFree !== "boolean") return fail("malformed ifFree");
    if (takeoverGeneration !== undefined && !(Number.isSafeInteger(takeoverGeneration) && (takeoverGeneration as number) > 0)) {
      return fail("malformed takeoverGeneration");
    }
    if ((ifFree === true && takeoverGeneration !== undefined) || (ifFree === false && takeoverGeneration === undefined)) {
      return fail("ifFree and takeoverGeneration don't go together that way");
    }
    // Checked before the attach can displace anyone; a name this core doesn't know is ignored.
    const announced = msg.features === undefined ? [] : nameList(msg.features, 32);
    if (!announced) return fail("malformed features");
    const features = new Set(announced.filter((f): f is ShellFeature => (SHELL_FEATURES as readonly string[]).includes(f)));
    let result;
    try {
      result = deps.attachments.attach(msg.shellId, (m) => {
        send(m);
        if (m.type === "revoked") close(); // displaced: its later requests would be stale anyway
      }, {
        ...(ifFree !== undefined ? { ifFree } : {}), ...(takeoverGeneration !== undefined ? { takeoverGeneration: takeoverGeneration as number } : {}),
        close, features,
      });
    } catch (err) { return fail(message(err)); }
    if (!result.ok) {
      send({ type: "busy", ...result.busy });
      return close();
    }
    attached = { generation: result.generation, clientId: result.clientId };
    send({ type: "attached", handshake: deps.handshake, ...attached });
  };
  const call = (msg: Record<string, unknown>, a: NonNullable<typeof attached>): void => {
    const id = msg.id;
    if (typeof id !== "number") return fail("malformed call");
    const reply = (r: { ok: true; value: unknown } | { ok: false; error: string }): void => {
      if (!send({ type: "result", id, ...r })) send({ type: "result", id, ok: false, error: "The result is over the frame cap." });
    };
    const name = msg.op;
    const remote = typeof name === "string" && Object.hasOwn(REMOTE_OPS, name) ? REMOTE_OPS[name] : undefined;
    if (!remote) return reply({ ok: false, error: `${typeof name === "string" ? name : "That operation"} is not allowed over a remote attach.` });
    const args = msg.args ?? [];
    if (!Array.isArray(args) || !argsOk(remote.args, args)) return reply({ ok: false, error: `Malformed arguments for ${name}.` });
    if (inFlight >= MAX_IN_FLIGHT) return reply({ ok: false, error: "Too many calls in flight." });
    inFlight++;
    deps.attachments.run(a.generation, () => remote.run(deps, a.clientId, ...args))
      .then((value) => {
        reply({ ok: true, value });
        // The answer is out: close and exit, so the service manager starts the new version.
        if (name === "coreUpdateApply" && isObj(value) && value.status === "updated") {
          closed = true;
          sock.end(() => deps.onUpdated?.());
        }
      }, (err: unknown) => {
        // Given up while its call ran (a shell that slept past the heartbeat): closed, so it reads as a lost connection
        // and the answer comes as a push after the reattach. A refusal would read as the call's own failure.
        if (err instanceof StaleAttachmentError) fail(message(err));
        else reply({ ok: false, error: message(err) });
      })
      .finally(() => { inFlight--; });
  };
  const lifecycle = (fn: () => void): void => {
    try { fn(); } catch (err) { fail(message(err)); }
  };
  const frame = (msg: unknown): void => {
    if (!attached) return hello(msg);
    const a = attached;
    if (!isObj(msg)) return fail("malformed frame");
    switch (msg.type) {
      case "call": return call(msg, a);
      case "heartbeat": return lifecycle(() => deps.attachments.heartbeat(a.generation, msg.acks, msg.idleS, msg.phone));
      case "resume": return lifecycle(() => deps.attachments.resume(a.generation, msg.acks));
      case "detach":
        lifecycle(() => deps.attachments.detach(a.generation));
        return close();
      default: return fail("unknown frame type");
    }
  };
  sock.on("data", frameReader((msg) => {
    if (closed) return;
    // Whatever a frame does, a throw closes only this connection — never the core.
    try { frame(msg); } catch { fail("malformed frame"); }
  }, fail));
  // A dropped connection is not a detach: the heartbeat watchdog disconnects it and its chats get the grace.
  sock.on("error", () => {});
}

/** Listens on `<dir>/core.sock` (0600) — only inside a private (0700) directory this user owns. A
 * stale socket from a crash is replaced; a live one (another bean-core on this data) is not. */
export async function listenRemote(dir: string, deps: RemoteDeps): Promise<{ path: string; close: () => void }> {
  const st = lstatSync(dir);
  if (!st.isDirectory() || (st.mode & 0o077) !== 0 || (process.getuid && st.uid !== process.getuid())) {
    throw new Error(`${dir} must be a private (0700) directory owned by this user.`);
  }
  const path = coreSocketFile(dir);
  await clearStale(path);
  const open = new Set<Socket>();
  const server = createServer((sock) => {
    open.add(sock);
    sock.once("close", () => open.delete(sock));
    serveConnection(sock, deps);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => { server.off("error", reject); resolve(); });
  });
  chmodSync(path, 0o600);
  server.on("error", (err) => console.error("bean-core: attach socket failed", err));
  return {
    path,
    close: () => {
      server.close();
      for (const sock of open) sock.destroy(); // the desktop app runs on after a close
      try { unlinkSync(path); } catch { /* already gone */ }
    },
  };
}

async function clearStale(path: string): Promise<void> {
  let st;
  try { st = lstatSync(path); } catch { return; }
  if (!st.isSocket()) throw new Error(`${path} exists and is not a socket.`);
  const live = await new Promise<boolean>((resolve) => {
    const s = connect(path);
    s.once("connect", () => { s.destroy(); resolve(true); });
    s.once("error", () => resolve(false));
  });
  if (live) throw new Error(`another bean-core is already serving ${path}.`);
  unlinkSync(path);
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
    sock.on("data", frameReader((m) => {
      if (answered || !isObj(m)) return;
      if (m.type === "update" && isObj(m.result)) answer(m.result as CoreUpdateResult);
      else if (m.type === "error") answer({ status: "error", message: typeof m.message === "string" ? m.message : "The core refused the update." });
    }, (why) => { if (!answered) answer({ status: "error", message: why }); }));
    sock.once("close", () => { if (!answered) reject(new Error("The core closed the connection without answering.")); });
  });
}

/** `bean-core attach`: pipes stdio to the core's socket, byte for byte (the core enforces the frames).
 * Resolves when the core has closed the connection and everything it sent is written to `output`. */
export function attachStdio(path: string, input: Readable, output: Writable): Promise<void> {
  return new Promise((resolve, reject) => {
    const sock = connect(path);
    sock.once("error", reject);
    sock.once("connect", () => {
      input.pipe(sock);
      sock.pipe(output, { end: false });
    });
    // Resolve once the output has flushed: exiting on the socket's close alone truncates a slow stdout.
    sock.once("close", () => output.end(() => resolve()));
  });
}

/** The `attach` command: this account's core over stdio. Returns the exit code. */
export async function attachCommand(): Promise<number> {
  const path = coreSocketFile(beanDir());
  try {
    await attachStdio(path, process.stdin, process.stdout);
    return 0;
  } catch (err) {
    console.error(`bean-core attach: no bean-core is listening on ${path} (${(err as Error).message}).`);
    return 1;
  }
}
