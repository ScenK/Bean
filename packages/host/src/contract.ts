import { CLI_NAMES, contractText, isLiveCli, validReactions, type CardEdit, type ChatQuote, type ContractRange, type DesktopChatListing, type DeviceKind, type ImageAttachment, type LiveCli, type PdfAttachment, type PlanNotice, type PlanState, type ReactionName } from "@bean/core";
import type { BoundView } from "./chat.js";

// The service contract a shell speaks to a host (#807): a version, a handshake naming what the host
// machine can do, and the runtime guards every adapter runs a payload through before a handler sees it.
// The per-channel table lives beside the channel names (app/src/channel-contract.ts).

/** Bump on any breaking change to a channel's arguments, results or events.
 * v2 (#975): `chat` history is the turns after the shell's rolling `summary`, and the reply may carry
 * a new one — a v1 core would drop the summary's context, a v1 shell would re-summarize every turn.
 * v3 (#976): Home is one fixed thread; `chatThreadGet("home")` no longer carries `home.until` — a v2
 * shell would end Home's "day" the moment it opened.
 * v4 (#997): Home's model history can be the core's main log — `chat` takes a keyed `delta` instead of
 * history, and `chatThreadGet("home")` says so (`home.log`); a v3 shell would keep sending history.
 * v5 (#1000): Home pulls the owner's DM rows (`chatMainSince`, the `main` push); a v4 core refuses the
 * pull, so its shell would connect fine and never show a DM exchange. Also `getPersona` (#1001, same
 * unreleased stack): the main conversation's name. Ship #1000 alone and this needs a v6.
 * v6 (#1113): a `chat` reply may carry `continuedDelegate` — a run the core already started with no
 * card — and `delegateNotice`; `delegateRevoke` ends a chat's task grant. A v5 shell would leave that
 * run invisible and never revoke the grant.
 * v7 (#1388): delegate sprout steps may carry `mode: "plan"` (read-only) and `freshContext: true`; a
 * v6 core drops both on save and would run a read-only verifier step unrestricted.
 * v8 (#1421/#1422): a failed `chat` result says `actionsRan`; a v7 core never does, so its shell would
 * offer Try again on a turn that already ran an action and repeat the side effect.
 * v9 (#1451): `liveSend` answers `{ caughtUp, truncated } | { error }` (was the error string or
 * nothing) and takes a trailing `delta`, as `liveResume` does; `liveStart` takes a `requestId` it
 * echoes on `started`. A v8 core would refuse every delta-carrying send; a v8 shell would read every
 * accepted send as failed.
 * v10 (#1576): a desk chat bound to a Discord thread runs on that thread's log — `chat` takes
 * `bindingGeneration` and may answer `unbound`, `chatThreadGet` returns `binding`, `chatThreadSave` takes
 * `bindingGeneration`/`bindingCursor` and may answer `unbound`; the new op `chatBoundSince` is advertised in
 * the handshake `ops`. A v9 shell would keep sending history for a bound chat, so its turns would miss the
 * thread. The bindings epic's only bump (#1573): later stories add ops or optional fields only.
 * v11 (#1891): the core owns every chat's transcript. A shell reads rooms (`roomSubscribe` and its pushes) and asks for
 * changes (`roomIntent`); the ops that saved or pulled a transcript from the shell are gone (`chatThreadSave`,
 * `chatMainSince`, `chatBoundSince`, `rememberOnClose`, `chatIncognito`). A v10 shell would keep a chat this core never sees. */
export const CONTRACT_VERSION = 11;
/** The oldest contract this build still speaks (#1883): below CONTRACT_VERSION only when it really
 * serves both. Peers whose ranges overlap run on the newest version both know. */
const MIN_CONTRACT_VERSION = 11;
export const CONTRACT_RANGE: ContractRange = { min: MIN_CONTRACT_VERSION, max: CONTRACT_VERSION };

/** What the host machine offers beyond core: Mac system controls, a Terminal.app handoff, chat pty
 * terminals, and opening/picking paths on its desktop. Host-bound channels each need one. */
export const CAPABILITIES = ["systemControls", "terminalHandoff", "pty", "pathOpen"] as const;
export type Capability = (typeof CAPABILITIES)[number];

/** Optional features a shell announces on `attach` (`features`, #1531); the core keeps them per
 * connection. A name this core doesn't know is ignored. */
export const SHELL_FEATURES = ["routineDrafts", "noteLink", "coordinationCards", "sproutRunOnce"] as const;
export type ShellFeature = (typeof SHELL_FEATURES)[number];

export type { DeviceKind };

/** Additive v9 fields (#1531): a v9 peer that predates them ignores them, so no contract bump. */
export interface HandshakeExtra {
  /** The REMOTE_OPS this core runs; absent = an older v9 core (LEGACY_V9_OPS), `[]` = none. */
  ops?: string[];
  /** The core machine's IANA time zone. */
  tz?: string;
  /** Whether the core can raise a desktop notification on the shell's own machine (a local core). */
  desktopNotify?: boolean;
  /** Whether `chat` reads an attached text file (#1628); absent = an older core that takes only PDFs. */
  textDocuments?: boolean;
  /** Whether a sprout's `then` may check a watch (`action: "check"`, #1740); absent = an older core that refuses it. */
  handoffCheck?: boolean;
  /** Whether a `workList` row says which run it is about and how it got stuck (`leg`, `stuck`, #1786); absent = an older core. */
  workRows?: boolean;
  /** This core is Bean's Mac app (#1977), which updates itself on that Mac and keeps its Mac-only settings there; absent = `bean-core`. */
  app?: boolean;
}

export interface Handshake extends HandshakeExtra {
  /** The version in use: the negotiated one once attached, else the newest the core speaks. */
  contract: number;
  /** The range the core speaks (#1883); absent = an older core that speaks only `contract`. */
  minContract?: number;
  maxContract?: number;
  /** The core build's version. */
  core: string;
  platform: string;
  capabilities: Capability[];
}

export const buildHandshake = (core: string, platform: string, capabilities: Capability[], extra: HandshakeExtra = {}): Handshake => ({
  contract: CONTRACT_VERSION, minContract: CONTRACT_RANGE.min, maxContract: CONTRACT_RANGE.max, core, platform, capabilities,
  ...(extra.ops !== undefined ? { ops: [...extra.ops] } : {}),
  ...(extra.tz !== undefined ? { tz: extra.tz } : {}),
  ...(extra.desktopNotify !== undefined ? { desktopNotify: extra.desktopNotify } : {}),
  ...(extra.textDocuments !== undefined ? { textDocuments: extra.textDocuments } : {}),
  ...(extra.handoffCheck !== undefined ? { handoffCheck: extra.handoffCheck } : {}),
  ...(extra.workRows !== undefined ? { workRows: extra.workRows } : {}),
  ...(extra.app !== undefined ? { app: extra.app } : {}),
});

/** A wire list of short names: an array of at most `max` strings of 1–64 chars, deduplicated; else undefined. */
export function nameList(v: unknown, max: number): string[] | undefined {
  if (!Array.isArray(v) || v.length > max || !v.every((s) => typeof s === "string" && s.length >= 1 && s.length <= 64)) return undefined;
  return [...new Set(v as string[])];
}

const validTz = (tz: string): boolean => {
  if (tz.length === 0 || tz.length > 128) return false;
  try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return true; } catch { return false; }
};

/** The range a handshake or an `attach` frame names (absent ends = `contract`), or undefined when malformed. */
export function contractRange(v: { contract?: unknown; minContract?: unknown; maxContract?: unknown }): ContractRange | undefined {
  const { contract, minContract: min = contract, maxContract: max = contract } = v;
  if (!Number.isSafeInteger(contract) || !Number.isSafeInteger(min) || !Number.isSafeInteger(max)) return undefined;
  const r = { min: min as number, max: max as number };
  return r.min >= 1 && r.min <= (contract as number) && (contract as number) <= r.max ? r : undefined;
}

export type ContractAgreement =
  | { ok: true; contract: number }
  | { ok: false; older: "core" | "shell"; message: string };

/** The newest version both peers speak, or a refusal that names the older one. */
export function negotiateContract(core: ContractRange, shell: ContractRange): ContractAgreement {
  const contract = Math.min(core.max, shell.max);
  if (contract >= Math.max(core.min, shell.min)) return { ok: true, contract };
  const older = core.max < shell.min ? "core" : "shell";
  return {
    ok: false, older,
    message: `Contract version mismatch: the core speaks v${contractText(core)}, the shell speaks v${contractText(shell)}. `
      + (older === "core" ? "The core is older: update it." : "The shell is older: update the Bean app on this computer."),
  };
}

export type HandshakeCheck =
  | { ok: true; handshake: Handshake }
  | { ok: false; reason: "version"; older: "core" | "shell"; message: string; app?: boolean }
  | { ok: false; reason: "malformed"; message: string };

/** A shell's check of the handshake a host sent: contract ranges that don't overlap are reported as such,
 * apart from a malformed reply. A capability this shell doesn't know is dropped, not refused (#838):
 * adding one to a newer core mustn't break every older shell. */
export function checkHandshake(v: unknown, shell = CONTRACT_RANGE): HandshakeCheck {
  const core = obj(v) ? contractRange(v) : undefined;
  if (!obj(v) || !core) return { ok: false, reason: "malformed", message: "The core sent a malformed handshake." };
  const agreed = negotiateContract(core, shell);
  if (!agreed.ok) return { ...agreed, reason: "version", ...(typeof v.app === "boolean" ? { app: v.app } : {}) };
  const caps = v.capabilities;
  if (typeof v.core !== "string" || typeof v.platform !== "string" || !Array.isArray(caps)
    || !caps.every((c) => typeof c === "string")) {
    return { ok: false, reason: "malformed", message: "The core sent a malformed handshake." };
  }
  // The additive fields (#1531): absent stays absent, a malformed one fails the whole handshake.
  const ops = v.ops === undefined ? undefined : nameList(v.ops, 512);
  if ((v.ops !== undefined && !ops) || (v.tz !== undefined && !(typeof v.tz === "string" && validTz(v.tz)))
    || (v.desktopNotify !== undefined && typeof v.desktopNotify !== "boolean")
    || (v.textDocuments !== undefined && typeof v.textDocuments !== "boolean")
    || (v.handoffCheck !== undefined && typeof v.handoffCheck !== "boolean")
    || (v.workRows !== undefined && typeof v.workRows !== "boolean")
    || (v.app !== undefined && typeof v.app !== "boolean")) {
    return { ok: false, reason: "malformed", message: "The core sent a malformed handshake." };
  }
  const known = caps.filter((c): c is Capability => (CAPABILITIES as readonly unknown[]).includes(c));
  return {
    ok: true,
    handshake: {
      ...buildHandshake(v.core, v.platform, known, {
        ...(ops ? { ops } : {}), ...(v.tz !== undefined ? { tz: v.tz as string } : {}),
        ...(v.desktopNotify !== undefined ? { desktopNotify: v.desktopNotify as boolean } : {}),
        ...(v.textDocuments !== undefined ? { textDocuments: v.textDocuments as boolean } : {}),
        ...(v.handoffCheck !== undefined ? { handoffCheck: v.handoffCheck as boolean } : {}),
        ...(v.workRows !== undefined ? { workRows: v.workRows as boolean } : {}),
        ...(v.app !== undefined ? { app: v.app as boolean } : {}),
      }),
      contract: agreed.contract, minContract: core.min, maxContract: core.max,
    },
  };
}

// Hand-written guards (no schema dependency). Shallow on purpose: they check what crosses the wire
// is the declared shape; handlers still validate contents (ids, paths, enums) themselves.
export type Guard = (v: unknown) => boolean;
function obj(v: unknown): v is Record<string, unknown> { return typeof v === "object" && v !== null && !Array.isArray(v); }
export const guard = {
  str: ((v) => typeof v === "string") as Guard,
  num: ((v) => typeof v === "number" && Number.isFinite(v)) as Guard,
  bool: ((v) => typeof v === "boolean") as Guard,
  none: ((v) => v === undefined) as Guard,
  bytes: ((v) => v instanceof Uint8Array) as Guard,
  obj: obj as Guard,
  arr: (g: Guard): Guard => (v) => Array.isArray(v) && v.every(g),
  opt: (g: Guard): Guard => (v) => v === undefined || g(v),
  nullable: (g: Guard): Guard => (v) => v === null || g(v),
  oneOf: (...values: readonly unknown[]): Guard => (v) => values.includes(v),
  either: (...gs: Guard[]): Guard => (v) => gs.some((g) => g(v)),
  /** An object whose listed fields pass (wrap optional ones in `opt`); unlisted fields pass through. */
  shape: (fields: Record<string, Guard>): Guard => (v) => obj(v) && Object.entries(fields).every(([k, g]) => g(v[k])),
  /** `shape` with no other fields. */
  exact: (fields: Record<string, Guard>): Guard => (v) => guard.shape(fields)(v) && Object.keys(v as object).every((k) => Object.hasOwn(fields, k)),
};

// Sprout definitions (#1535): one set of guards for the IPC contract and REMOTE_OPS, so they can't drift.
const { str, num, bool, arr, opt, oneOf, either, shape } = guard;
const anObj = guard.obj;
export const watchGuard: Guard = either(
  shape({ kind: oneOf("feed"), url: str, everyMinutes: opt(num), window: opt(anObj) }),
  shape({ kind: oneOf("command"), command: str, everyMinutes: opt(num), window: opt(anObj) }),
);
export const routineGuard: Guard = shape({
  name: str, description: opt(str), enabled: bool, cron: opt(str), watch: opt(watchGuard), todoDriven: opt(bool),
  maxParallel: opt(num), webSearch: opt(bool), projects: opt(arr(str)), steps: arr(anObj), sinks: anObj,
});
// A dated pause (#1565): the handler takes exactly one of these (`parsePauseRequest`).
export const pauseGuard: Guard = shape({ resumeOn: opt(str), skipNext: opt(bool), resume: opt(bool) });
// A one-time run (#1760): set or cancel; the handler checks the times (`parseRunOnceRequest`).
export const runOnceGuard: Guard = either(shape({ at: str, replaces: opt(str) }), shape({ cancel: str }));
export const briefGuard: Guard = shape({
  name: str, description: opt(str), trigger: oneOf("schedule", "watch"), cron: opt(str), source: opt(str),
  sourceKind: opt(oneOf("feed", "command")), everyMinutes: opt(num), notifyOnly: opt(bool), steps: arr(anObj), sinks: anObj,
  missing: arr(anObj), builder: opt(anObj),
});

// The signals board (#1668): the handlers check sizes, keys, values and dates.
export const boardListGuard: Guard = shape({ section: oneOf("signals", "events", "rejections", "groups"), after: opt(str), limit: opt(num) });
export const boardSetGuard: Guard = either(
  shape({ action: oneOf("set"), key: str, version: num, value: str, note: opt(str), expiresAt: opt(str) }),
  shape({ action: oneOf("pin"), key: str, version: num, value: str, note: opt(str), pinExpiresAt: opt(str) }),
  shape({ action: oneOf("unpin"), key: str, version: num, shadowAt: opt(str) }),
  shape({ action: oneOf("clear"), key: str, version: num }),
  shape({ action: oneOf("dismissRejection"), id: str }),
);
// Pausing or resuming a sprout group (#1671). `until` null = until resumed.
export const groupHoldGuard: Guard = either(
  shape({ action: oneOf("pause"), group: str, version: num, until: guard.nullable(str), reason: opt(str) }),
  shape({ action: oneOf("resume"), group: str, version: num }),
);

// Works (#1784): the handlers check ids, the cursor and what is true now.
export const WORK_TEXT_MAX = 4_000;
const workText: Guard = (v) => typeof v === "string" && v.length <= WORK_TEXT_MAX;
export const workFilterGuard: Guard = guard.exact({
  section: oneOf("waiting", "moving", "recent", "library", "run"), run: opt(either(guard.exact({ runId: str }), guard.exact({ routine: str, startedAt: str }))), project: opt(workText), q: opt(workText),
  kind: opt(oneOf("accepted", "reports", "decisions", "auto", "unfinished")), since: opt(str), undeclared: opt(bool), sort: opt(oneOf("date", "bytes")),
});
export const workActionGuard: Guard = either(
  guard.exact({ kind: oneOf("accept", "seen", "retry", "runAnyway"), entryId: str }),
  guard.exact({ kind: oneOf("done"), entryId: opt(str) }),
  guard.exact({ kind: oneOf("sendBack", "acceptAndTicket"), entryId: str, text: workText }),
  guard.exact({ kind: oneOf("answer"), entryId: str, choices: (v) => Array.isArray(v) && v.length <= 10 && v.every((c) => c === null || Number.isInteger(c)), note: opt(workText) }),
  guard.exact({ kind: oneOf("stop"), entryId: str, all: opt(bool) }),
  guard.exact({ kind: oneOf("dismiss", "reopen") }),
  guard.exact({ kind: oneOf("rename"), text: workText }),
  guard.exact({ kind: oneOf("combine"), into: str }),
  guard.exact({ kind: oneOf("removeFile"), fileId: str }),
);

/** `chat`'s optional `coRecipients` (#1508): distinct allowlisted live CLIs, at most 4. Additive — an
 * older peer's `shape()` passes the unlisted field through, so no `CONTRACT_VERSION` bump. */
export const coRecipientsGuard: Guard = (v) =>
  Array.isArray(v) && v.length <= 4 && new Set(v).size === v.length && v.every(isLiveCli);

// Core-owned chat rooms (#1885): what a client sees of one.
/** One opening of a chat's room: a reopened room gets a new `incarnation`, and nothing of the old one applies to it. */
export interface RoomKey { chatId: string; incarnation: string }
export interface RoomCursor extends RoomKey { rev: number }
/** `working` = something runs; `live` = an agent session is open; `awaiting` = a card or a plan waits for an answer.
 * `plan` = how its plan waits (never `working` by itself); `planNotice` = what a shell notifies about it, also once it expired. */
export interface RoomActivity { working: boolean; live: boolean; awaiting: boolean; plan?: "checkpoint" | "paused"; planNotice?: PlanNotice }
export interface RoomMeta {
  title: string; noteSlug: string | null; incognito: boolean;
  /** Went off the record once: never saved again, even with that off. */
  notSaved: boolean;
  unreadable: boolean; readOnly: boolean;
  /** Something isn't saved yet; `savedRev` = the last rev whose rows are. */
  dirty: boolean; saveError?: string; savedRev: number;
  binding?: BoundView; activity: RoomActivity; newestConversationalId?: string;
  /** Bean's running turn (#1921): `id` = its message's `clientMsgId`, `rowId` = the user row it answers. */
  turn?: { id: string; rowId: string; stopping?: true };
  /** Messages waiting for Bean; never saved. `unsent` = one that won't go by itself: resend or cancel it. */
  queue?: RoomQueued[];
  /** The document Bean reads with each message. */
  document?: RoomDocument;
  /** The delegate card whose task Bean may continue without asking (#1925); it goes when that ends or sat idle too long. */
  grantCardId?: string;
  /** The folder the chat's agents work in (#1943): `path` "" = Bean's scratch workspace. `pinned` = an agent that starts or runs, or a plan, holds the chat to it. */
  project?: { path: string; name: string; pinned: boolean };
  /** The plan that's starting or hasn't ended (#1948). `expiresAt` = when it ends by itself, while it waits for the user. */
  plan?: { cardId: string; planId?: string; state: "starting" | PlanState; generation: number; expiresAt?: number; stepId?: string; stepIndex?: number; totalSteps: number };
  /** The chat's agent sessions, whichever window or thread opened them; `sessionId` is there from the start's first moment.
   * `project` as above, once the core let it start there. `steersDiscord` = the one its linked thread talks to. */
  live?: {
    agent: LiveCli; sessionId: string; project?: string; projectName?: string; state: "starting" | "open" | "busy" | "stopping"; turns: number;
    model?: string; effort?: string; steersDiscord?: true;
    /** The window it ends with, unless the chat is linked by then; absent = none (or a core from before #1947). */
    mountId?: string;
    /** `stopping` is the session's End, not just its turn's; absent too on an older core. */
    ending?: true;
  }[];
  /** The Discord bot runs the linked thread's session; `ended` = it did, and nothing was opened here since. */
  botHeld?: { agent: LiveCli; ended?: true };
  /** "Let them talk" is on (#1947): `passed` replies of at most `max` went from one agent to the next since the user spoke. `paused` = until the user speaks again. */
  relay?: { enabled: true; passed: number; max: number; paused?: true };
}
export interface RoomQueued {
  id: string; text: string; quote?: ChatQuote; imageCount?: number; pdf?: { name: string; size: number }; coRecipients?: LiveCli[]; unsent?: true;
}
export interface RoomDocument { id: string; name: string; size: number }
/** One transcript row: its kind's allowlisted fields (room-wire.ts). `fallbackText` = what a client that doesn't know the
 * kind shows. The model history's rolling summaries never go out, nor count anywhere. */
export interface WireRow { id: string; kind: string; fallbackText?: string; [field: string]: unknown }
/** `put` without `afterId` replaces the row where it is; with it, the row goes right after that one (null = first), leaving
 * its old place. A client holding only the tail ignores a put in place of a row it hasn't loaded (but for its time,
 * `newestAtBefore`). It subscribes afresh (no `since…`) when a put's place (null too) or a removed row is above what it holds,
 * and when no row is left to page from while there are some above. */
export type RoomChange = { op: "put"; row: WireRow; afterId?: string | null } | { op: "remove"; id: string } | { op: "meta"; meta: RoomMeta };
/** What took the room from `rev - 1` to `rev`. */
export interface RoomDelta extends RoomCursor { ops: RoomChange[] }
/** `sinceIncarnation` + `sinceRev` go together: what the client already holds. No `tailLimit` = the whole room. */
export interface RoomSubscribe { mountId: string; sinceIncarnation?: string; sinceRev?: number; tailLimit?: number }
/** `newestAtBefore` = the newest time among the rows before the page (its first divider needs it). */
export interface RoomRows { items: WireRow[]; hasMoreBefore: boolean; newestAtBefore?: string }
/** A push can overtake the request, so `deltas` may start with revs the client has by now: it skips those. */
export type RoomSubscribed = RoomCursor & (({ mode: "snapshot"; meta: RoomMeta; totalCount: number } & RoomRows) | { mode: "delta"; deltas: RoomDelta[] });
/** A page is as of `cursor`, which every push sent before it has already brought the client to. */
export type RoomPage = ({ mode: "page"; cursor: RoomCursor } & RoomRows) | { mode: "snapshotRequired"; cursor: RoomCursor };
/** `roomChanged`. `reset` = the client can't follow from what it holds: subscribe again. So does a client that sees a rev
 * other than its own + 1. */
export type RoomPush = ({ type: "room" } & RoomDelta) | ({ type: "room"; reset: true } & RoomCursor);
/** `roomListChanged` (event kind `threads`): a sidebar row changed. No `newestConversationalId` = not known, keep yours. */
export type RoomListChange =
  | { kind: "upsert"; row: DesktopChatListing & { activity: RoomActivity; newestConversationalId?: string } }
  | { kind: "delete"; id: string } | { kind: "refresh" };
/** The user's own changes to a room (room-intents.ts). */
export type RoomIntent =
  | { type: "setNote"; noteSlug: string | null } | { type: "setIncognito"; on: boolean }
  | { type: "react"; target: string; reaction: ReactionName; removed?: boolean }
  | { type: "cardDismiss"; cardId: string } | { type: "cardEdit"; cardId: string; edits: CardEdit }
  | { type: "retryDismiss"; rowId: string } | { type: "delegateRetry"; cardId: string; newCardId: string } | { type: "planCancel"; cardId: string }
  /** Saves what a failed save left unsaved (or, off the record, deletes the saved copy). */
  | { type: "retrySave" }
  | { type: "memoryUndo"; rowId: string } | { type: "forgotUndo"; rowId: string }
  | { type: "continuedPointer"; surface: "discord"; conversationId: string; title: string; partial: boolean };
export type RoomIntentRequest = RoomCursor & { clientMsgId: string; intent: RoomIntent };
/** `reason` = why it wasn't accepted, for the user. */
export type RoomIntentReply = RoomCursor & { accepted: boolean; reason?: string };
/** A message to Bean (#1921). `clientMsgId` becomes its row's id; the same one again is answered as before, never run twice.
 * `coRecipients` = the live agents the same row goes to. `cardId` = the skill card it runs. `retryRowId` = the row whose Try again
 * this is. `documentId` = the document the sender saw attached. Only a request with `create` may start a chat. */
export interface RoomSend {
  chatId: string; mountId: string; clientMsgId: string; message: string; source: "typed" | "skill";
  display?: string; quote?: ChatQuote; images?: ImageAttachment[]; effort?: string; coRecipients?: LiveCli[]; bindingGeneration?: string;
  cardId?: string; retryRowId?: string; documentId?: string;
  create?: { incognito?: boolean; notSaved?: boolean; noteSlug?: string; spinOff?: { title?: string; brief?: string } };
}
/** `refused` = why, for the user; `actedBy` = the device that used the card first. */
export type RoomSendReply = (RoomCursor & { state: "running" | "queued" }) | { refused: string; actedBy?: DeviceKind };
/** A confirm card's tap (#1924), for every card the core runs itself. `edits` = what the card's own fields said; `asNew` and
 * `includeImages` are a note's. `local` = a `/skill` card only the window has yet (#1925): the core makes it, from its own copy of
 * the skill. Only that one may start a chat, with `create`. Or it is the rest of the interrupted plan on card `fromCardId` (#1949): the
 * core works that out itself, from the stored card and how far it got. `do`: `queue` is a todo's, `force` runs a held sprout or todo once anyway.
 * `incarnation` = the room the window has; an offer's or a plan's tap must name it. */
export interface RoomCard {
  chatId: string; incarnation?: string; mountId: string; clientMsgId: string; cardId: string; do: "confirm" | "queue" | "force"; edits?: CardEdit; asNew?: boolean; includeImages?: boolean;
  local?: { skillName: string; rest: string } | { fromCardId: string }; create?: RoomSend["create"];
}
/** `accepted` = the card is claimed; what came of it is a room change. A refusal names no cursor when the caller can't see
 * the chat, or none was made; `actedBy` = the device that used the card first. */
export type RoomCardReply = (RoomCursor & { accepted: true }) | (Partial<RoomCursor> & { accepted: false; reason: string; actedBy?: DeviceKind });
export type RoomStop = { chatId: string } & ({ turnId: string } | { taskId: string });
export interface RoomQueue { chatId: string; id: string; do: "cancel" | "resend" }
export interface RoomDocumentRequest { chatId: string; mountId: string; pin: PdfAttachment | null }
export type RoomDone = { ok: true } | { refused: string };
/** An image for the chat's live agents (#1942), one per call. A chat with a room names its `incarnation`; one that has none yet
 * says with `create` whether it is off the record. `minLabel` = the lowest number the window has free: a core that restarted
 * doesn't know the ones used before. `invalidate` drops what the chat staged; `stickyPrivate` = it went off the record, so it never stages again. */
export type RoomStageImage = { chatId: string; incarnation?: string; mountId: string; clientMsgId: string } & (
  | { do: "stage"; image: ImageAttachment; minLabel?: number; create?: RoomSend["create"] }
  | { do: "invalidate"; stickyPrivate?: true });
/** `id` = what a send names the image by (`StagedRef`), `label` = its number in `[Image #N]`. `refused` = why, for the user. */
export type RoomStageImageReply = { ok: true; id: string; label: number } | { ok: true } | { refused: string };
/** A control on the chat's agent sessions (#1944). `end` names the sessions the window saw, so a late End never ends a newer one, and
 * also ends the chat's delegate task grant (`[]` = only that). An id the core doesn't know is skipped: a send or resume not answered yet goes
 * by its `clientMsgId`, which the shell knows it by while it is unsent. `turns` = the turns the window had seen: an interrupt of an earlier one is dropped.
 * `resume` = Continue live on an ended session's row. `generation` = the Discord link's. */
export type RoomLiveDo =
  | { do: "end"; sessionIds: string[] } | { do: "interrupt"; sessionId: string; turns: number } | { do: "resume"; rowId: string }
  | { do: "steerDiscord"; sessionId: string; generation: string } | { do: "botSteer"; text: string; generation: string };
export type RoomLive = RoomKey & { mountId: string; clientMsgId: string } & RoomLiveDo;
/** "Let them talk" on or off (#1947): it runs in the core, and shows in `RoomMeta.relay`. */
export type RoomRelay = RoomKey & { mountId: string; clientMsgId: string; enabled: boolean };
/** A control on the chat's plan (#1949). `generation` = the one the window saw, so a late tap never acts on a plan that moved on. `stop` names
 * the plan, or the card while it is starting; one that ended already is fine. `pause` also says what the window saw it doing.
 * `version` = the saved note's. `graduate` = Save as Sprout. */
export type RoomPlanDo =
  | { do: "stop"; planId: string } | { do: "stop"; cardId: string }
  | { do: "pause"; planId: string; generation: number; state: "running" | "checkpoint"; stepId: string | null }
  | { do: "approve"; planId: string; stepId: string; generation: number }
  | { do: "resume" | "retry" | "skip" | "oneMore" | "continueExpired"; planId: string; generation: number }
  | { do: "reassign"; planId: string; stepId: string; cli: LiveCli; generation: number }
  | { do: "graduate"; planId: string; name: string } | { do: "undoNote"; planId: string; version: number } | { do: "status"; planId: string };
export type RoomPlan = RoomKey & { mountId: string; clientMsgId: string } & RoomPlanDo;
/** `actedBy` = the device that did just this first. What changed is in the room. */
export type RoomPlanReply = RoomDone & { actedBy?: DeviceKind };
/** Why a session can't open: `cap` = too many are open, `project` = its project isn't the chat's or isn't configured, `gone` = it, or the chat, is no more. */
export type LiveRefusalCode = "cap" | "project" | "gone" | "botHeld";
/** What changed is in the room (`RoomMeta.live`). */
export type RoomLiveReply = RoomDone & { code?: LiveRefusalCode };
/** A message to live agents, and with `bean` to Bean too (#1945): one row, `clientMsgId`, whoever gets it. A chat with a room names its
 * `incarnation`; a new one's first message says `create`. `picks` = what an agent that isn't open starts with (`fresh`: not its last session here).
 * `skill` = the `/skill` typed: the core composes it, and `message` is only what was typed. `noteSlug` = the note added to it, body and images.
 * `retry` = a leg that didn't get there, once more; the core still has what was asked. */
export type RoomAgentSend = { chatId: string; mountId: string; clientMsgId: string } & (
  | { incarnation?: string; message: string; display?: string; to: LiveCli[]; bean?: boolean; projectPath?: string; picks?: Partial<Record<LiveCli, AgentLaunchPick>>;
      quote?: ChatQuote; skill?: { name: string; rest: string }; noteSlug?: string | null; images?: ImageAttachment[]; staged?: StagedRef[]; documentId?: string;
      /** The agents' version of `message` (of the skill's `rest`): what Bean gets as a picture or a file is a label or a path in it. */
      agentText?: string;
      /** Bean's. */
      effort?: string; bindingGeneration?: string; create?: RoomSend["create"]; retry?: undefined }
  | { incarnation: string; retry: { rowId: string; agent: LiveCli | "bean" } });
export interface AgentLaunchPick { model?: string; effort?: string; fresh?: true }
/** `starting` = a new session, `queued` = it is on another turn. `reason` = why it was refused, or that nobody knows whether it got there. */
export interface RoomLeg { agent: LiveCli | "bean"; state: "starting" | "sent" | "queued" | "refused"; reason?: string }
/** `refused` = nobody got it, so nothing of it is in the chat. */
export type RoomAgentSendReply = (RoomCursor & { legs: RoomLeg[] }) | { refused: string; code?: LiveRefusalCode | "private"; actedBy?: DeviceKind };
/** A staged image a send's own words name. `agent` = the only one that may read it; absent = every one it goes to. */
export interface StagedRef { id: string; label: number; agent?: LiveCli }
export type RoomDocumentReply = { ok: true; document?: RoomDocument } | { refused: string };
/** The chat is gone for this viewer; `device` = where that was done, when known. */
export interface RoomDeleted extends RoomKey { reason: "private" | "deleted"; device?: string }
/** `chatThreadDelete`'s answer. `openOn` = the computers that have the chat open: ask, then delete with `force`. */
export type ThreadDeleteReply = { deleted: true } | { openOn: string[] } | { running: true; reason: string };

export const ROOM_PAGE_MAX = 500;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const uuidGuard: Guard = (v) => typeof v === "string" && UUID.test(v);
const nat: Guard = (v) => Number.isSafeInteger(v) && (v as number) >= 0;
export const roomLimitGuard: Guard = (v) => nat(v) && (v as number) >= 1 && (v as number) <= ROOM_PAGE_MAX;
/** A row, card or conversation id. */
export const roomIdGuard: Guard = (v) => typeof v === "string" && v.length > 0 && v.length <= 200;
/** A linked note rides in every `meta` of its chat, so its name is held short. */
const noteSlugGuard: Guard = (v) => typeof v === "string" && v.length <= 256;
const { exact, nullable } = guard;
// Which chat, card or row a call is about, for a host with core-owned rooms (#1886). One set for the IPC contract and REMOTE_OPS.
const quoteGuard: Guard = shape({ id: str, from: str, text: str, excerpt: opt(str) });
const spinOffGuard: Guard = shape({ title: opt(str), brief: opt(str) });
export const cardRefFields = { chatId: opt(uuidGuard), cardId: opt(roomIdGuard) };
export const cardRefGuard: Guard = exact(cardRefFields);
/** A new chat's first message (#1891): off the record, now or once. */
export const offRecordFields = { incognito: opt(bool), notSaved: opt(bool) };
/** `[Image #N]` is read back with at most nine digits. */
export const IMAGE_LABEL_MAX = 999_999_999;
const imageLabelGuard: Guard = (v) => nat(v) && (v as number) >= 1 && (v as number) <= IMAGE_LABEL_MAX;
const stagedGuard: Guard = arr(exact({ id: uuidGuard, label: imageLabelGuard, agent: opt((v) => isLiveCli(v)) }));
const roomKey = { chatId: uuidGuard, incarnation: uuidGuard };
const roomCursor = { ...roomKey, rev: nat };
export const roomKeyGuard: Guard = exact(roomKey);
export const roomCursorGuard: Guard = exact(roomCursor);
export const roomSubscribeGuard: Guard = (v) => exact({ mountId: str, sinceIncarnation: opt(uuidGuard), sinceRev: opt(nat), tailLimit: opt(roomLimitGuard) })(v)
  && ((v as RoomSubscribe).sinceIncarnation === undefined) === ((v as RoomSubscribe).sinceRev === undefined);
/** `attach.device`: what the shell runs on. Absent = an older shell. */
const deviceKindGuard = oneOf("mac", "windows", "ios", "ipad");
export const attachDeviceGuard: Guard = opt(exact({ kind: deviceKindGuard }));

/** Which kind of process serves the socket: the Mac app, or `bean-core`. */
export type BridgeRole = "desktop" | "headless";
/** The first frame on the socket (#1976), written by the bridge itself before it forwards a byte of its client's: `paired` =
 * the SSH key's forced command pins who the device is, `legacy` = a login with a shell of its own. Answered with `BridgeAck`. */
export type Bridge =
  | { type: "bridge"; mode: "paired"; keyId: string; device: DeviceKind; expectedRole: BridgeRole }
  | { type: "bridge"; mode: "legacy"; expectedRole: "headless" };
export interface BridgeAck { type: "bridgeAck"; role: BridgeRole }
const bridgeRoleGuard = oneOf("desktop", "headless");
export const bridgeGuard: Guard = either(
  exact({ type: oneOf("bridge"), mode: oneOf("paired"), keyId: uuidGuard, device: deviceKindGuard, expectedRole: bridgeRoleGuard }),
  exact({ type: oneOf("bridge"), mode: oneOf("legacy"), expectedRole: oneOf("headless") }),
);
export const bridgeAckGuard: Guard = exact({ type: oneOf("bridgeAck"), role: bridgeRoleGuard });

// Phone push (#1978).
export type MobileDevice = Extract<DeviceKind, "ios" | "ipad">;
export const mobileDevice = (v: unknown): v is MobileDevice => v === "ios" || v === "ipad";
/** Apple's address of the app on one phone: 32–256 bytes as lowercase hex. */
export const pushTokenGuard: Guard = (v) => typeof v === "string" && v.length % 2 === 0 && /^[0-9a-f]{64,512}$/.test(v);
export interface PushRegister {
  token: string;
  /** What the phone calls this core; each push hands it back. */
  mac: string;
}
export const pushRegisterGuard: Guard = exact({ token: pushTokenGuard, mac: uuidGuard });
/** How pushes to the phones are doing. Never a token, nor anything of the key. */
export interface PushStatus {
  key: "missing" | "ready" | { error: string };
  phoneCount: number;
  lastFailure?: { reason: string; at: number };
}
/** `sent` = Apple took it, which is not yet that a phone showed it. */
export interface PushTestResult { sent: number; total: number; error?: string }

const roomDocumentShape = shape({ id: str, name: str, size: nat });
const activityGuard = shape({
  working: bool, live: bool, awaiting: bool, plan: opt(oneOf("checkpoint", "paused")),
  planNotice: opt(shape({ planId: str, generation: nat, stepId: str, step: nat, state: oneOf("checkpoint", "paused", "expired"), expiresAt: opt(num), cause: oneOf("user", "system") })),
});
// Answers and pushes take unknown extra fields: a newer core may add some.
export const roomMetaGuard: Guard = shape({
  title: str, noteSlug: nullable(str), incognito: bool, notSaved: bool, unreadable: bool, readOnly: bool, dirty: bool, saveError: opt(str), savedRev: nat,
  binding: opt(shape({ surface: oneOf("discord"), conversationId: str, title: str, generation: str, cursor: num, delivery: anObj, project: opt(str) })),
  activity: activityGuard, newestConversationalId: opt(str),
  turn: opt(shape({ id: str, rowId: str, stopping: opt(oneOf(true)) })),
  queue: opt(arr(shape({ id: str, text: str, quote: opt(quoteGuard), imageCount: opt(nat), pdf: opt(shape({ name: str, size: nat })), coRecipients: opt(arr(str)), unsent: opt(oneOf(true)) }))),
  document: opt(roomDocumentShape), grantCardId: opt(str),
  project: opt(shape({ path: str, name: str, pinned: bool })),
  plan: opt(shape({ cardId: str, planId: opt(str), state: str, generation: nat, expiresAt: opt(num), stepId: opt(str), stepIndex: opt(nat), totalSteps: nat })),
  live: opt(arr(shape({
    agent: (v) => isLiveCli(v), sessionId: str, project: opt(str), projectName: opt(str), state: oneOf("starting", "open", "busy", "stopping"), turns: nat,
    model: opt(str), effort: opt(str), steersDiscord: opt(oneOf(true)), mountId: opt(str), ending: opt(oneOf(true)),
  }))),
  botHeld: opt(shape({ agent: (v) => isLiveCli(v), ended: opt(oneOf(true)) })),
  relay: opt(shape({ enabled: oneOf(true), passed: nat, max: nat, paused: opt(oneOf(true)) })),
});
const wireRowGuard = shape({ id: str, kind: str, fallbackText: opt(str) });
const roomChangeGuard = either(
  shape({ op: oneOf("put"), row: wireRowGuard, afterId: opt(nullable(str)) }), shape({ op: oneOf("remove"), id: str }), shape({ op: oneOf("meta"), meta: roomMetaGuard }),
);
const roomDelta = { ...roomCursor, ops: arr(roomChangeGuard) };
const roomRows = { items: arr(wireRowGuard), hasMoreBefore: bool, newestAtBefore: opt(str) };
export const roomSubscribedGuard: Guard = either(
  shape({ ...roomCursor, mode: oneOf("snapshot"), meta: roomMetaGuard, totalCount: nat, ...roomRows }),
  shape({ ...roomCursor, mode: oneOf("delta"), deltas: arr(shape(roomDelta)) }),
);
export const roomPageGuard: Guard = either(
  shape({ mode: oneOf("page"), cursor: shape(roomCursor), ...roomRows }), shape({ mode: oneOf("snapshotRequired"), cursor: shape(roomCursor) }),
);
export const roomPushGuard: Guard = either(
  shape({ type: oneOf("room"), ...roomDelta }), shape({ type: oneOf("room"), ...roomCursor, reset: oneOf(true) }),
);
export const roomListChangeGuard: Guard = either(
  shape({ kind: oneOf("upsert"), row: shape({
    id: uuidGuard, title: str, updatedAt: str, agents: arr(str), starred: bool, groupName: nullable(str), activity: activityGuard, newestConversationalId: opt(str),
  }) }),
  shape({ kind: oneOf("delete"), id: uuidGuard }), shape({ kind: oneOf("refresh") }),
);
const cardEditGuard = either(
  exact({ kind: oneOf("note"), title: str, body: str }), exact({ kind: oneOf("skill"), name: str, body: str }), exact({ kind: oneOf("send"), pick: roomIdGuard }),
  exact({ kind: oneOf("delegate"), prompt: str, projectPath: str, cli: opt(oneOf(...CLI_NAMES)), model: opt(str), effort: opt(str) }),
  exact({ kind: oneOf("offer"), cli: isLiveCli, projectPath: str, model: opt(str), effort: opt(str) }),
);
export const roomIntentGuard: Guard = exact({ ...roomCursor, clientMsgId: uuidGuard, intent: either(
  exact({ type: oneOf("setNote"), noteSlug: nullable(noteSlugGuard) }), exact({ type: oneOf("setIncognito"), on: bool }),
  exact({ type: oneOf("react"), target: roomIdGuard, reaction: (v) => validReactions([v]) !== undefined, removed: opt(bool) }),
  exact({ type: oneOf("cardDismiss", "planCancel"), cardId: roomIdGuard }), exact({ type: oneOf("cardEdit"), cardId: roomIdGuard, edits: cardEditGuard }),
  exact({ type: oneOf("retrySave") }), exact({ type: oneOf("retryDismiss", "memoryUndo", "forgotUndo"), rowId: roomIdGuard }),
  exact({ type: oneOf("delegateRetry"), cardId: roomIdGuard, newCardId: roomIdGuard }),
  exact({ type: oneOf("continuedPointer"), surface: oneOf("discord"), conversationId: roomIdGuard, title: str, partial: bool }),
) });
export const roomIntentReplyGuard: Guard = shape({ ...roomCursor, accepted: bool, reason: opt(str) });
const roomCreateGuard: Guard = exact({ ...offRecordFields, noteSlug: opt(noteSlugGuard), spinOff: opt(spinOffGuard) });
/** `exact`: a client can't name a history, a settled task or an outcome turn. */
export const roomSendGuard: Guard = exact({
  chatId: uuidGuard, mountId: str, clientMsgId: uuidGuard, message: str, source: oneOf("typed", "skill"), display: opt(str), quote: opt(quoteGuard),
  images: opt(arr(shape({ data: str, mimeType: str }))), effort: opt(str), coRecipients: opt(coRecipientsGuard), bindingGeneration: opt(str),
  cardId: opt(roomIdGuard), retryRowId: opt(roomIdGuard), documentId: opt(roomIdGuard),
  create: opt(roomCreateGuard),
});
export const roomCardGuard: Guard = exact({
  chatId: uuidGuard, incarnation: opt(uuidGuard), mountId: str, clientMsgId: uuidGuard, cardId: roomIdGuard, do: oneOf("confirm", "queue", "force"), edits: opt(cardEditGuard), asNew: opt(bool), includeImages: opt(bool),
  local: opt(either(exact({ skillName: str, rest: str }), exact({ fromCardId: roomIdGuard }))), create: opt(roomCreateGuard),
});
export const roomStopGuard: Guard = either(exact({ chatId: uuidGuard, turnId: roomIdGuard }), exact({ chatId: uuidGuard, taskId: roomIdGuard }));
export const roomQueueGuard: Guard = exact({ chatId: uuidGuard, id: roomIdGuard, do: oneOf("cancel", "resend") });
export const roomDocumentGuard: Guard = exact({ chatId: uuidGuard, mountId: str, pin: nullable(exact({ data: str, filename: str })) });
// The chat's id names a folder, and a Mac's disk takes two spellings for one: only the one every window makes.
const folderIdGuard: Guard = (v) => uuidGuard(v) && v === (v as string).toLowerCase();
const roomStageFields = { chatId: folderIdGuard, incarnation: opt(uuidGuard), mountId: str, clientMsgId: uuidGuard };
export const roomStageImageGuard: Guard = either(
  exact({ do: oneOf("stage"), ...roomStageFields, image: exact({ data: str, mimeType: str }), minLabel: opt(imageLabelGuard), create: opt(roomCreateGuard) }),
  exact({ do: oneOf("invalidate"), ...roomStageFields, stickyPrivate: opt(oneOf(true)) }),
);
const roomLiveFields = { ...roomKey, mountId: str, clientMsgId: uuidGuard };
export const roomLiveGuard: Guard = either(
  exact({ do: oneOf("end"), ...roomLiveFields, sessionIds: arr(roomIdGuard) }), exact({ do: oneOf("interrupt"), ...roomLiveFields, sessionId: roomIdGuard, turns: nat }),
  exact({ do: oneOf("resume"), ...roomLiveFields, rowId: roomIdGuard }), exact({ do: oneOf("steerDiscord"), ...roomLiveFields, sessionId: roomIdGuard, generation: str }),
  exact({ do: oneOf("botSteer"), ...roomLiveFields, text: str, generation: str }),
);
export const roomRelayGuard: Guard = exact({ ...roomLiveFields, enabled: bool });
const roomPlanFields = { ...roomLiveFields, planId: roomIdGuard };
export const roomPlanGuard: Guard = either(
  exact({ do: oneOf("stop"), ...roomPlanFields }), exact({ do: oneOf("stop"), ...roomLiveFields, cardId: roomIdGuard }),
  exact({ do: oneOf("pause"), ...roomPlanFields, generation: nat, state: oneOf("running", "checkpoint"), stepId: nullable(roomIdGuard) }),
  exact({ do: oneOf("approve"), ...roomPlanFields, stepId: roomIdGuard, generation: nat }),
  exact({ do: oneOf("resume", "retry", "skip", "oneMore", "continueExpired"), ...roomPlanFields, generation: nat }),
  exact({ do: oneOf("reassign"), ...roomPlanFields, stepId: roomIdGuard, cli: isLiveCli, generation: nat }),
  exact({ do: oneOf("graduate"), ...roomPlanFields, name: str }), exact({ do: oneOf("undoNote"), ...roomPlanFields, version: nat }),
  exact({ do: oneOf("status"), ...roomPlanFields }),
);
/** `homeMarkSeen(upToPostId)` → `{ pending }`. */
export const homeMarkSeenGuard: Guard = roomIdGuard;
export const homeSeenGuard: Guard = shape({ pending: nat });
export const roomDeletedGuard: Guard = shape({ ...roomKey, reason: oneOf("private", "deleted"), device: opt(str) });

/** A call's arguments against its guards: no extras; a missing trailing one is `undefined`. */
export const argsOk = (guards: readonly Guard[], args: readonly unknown[]): boolean =>
  args.length <= guards.length && guards.every((g, i) => g(args[i]));
const pickGuard = opt(exact({ model: opt(str), effort: opt(str), fresh: opt(oneOf(true)) }));
const agentSendFields = { chatId: uuidGuard, mountId: str, clientMsgId: uuidGuard };
export const roomAgentSendGuard: Guard = either(
  exact({
    ...agentSendFields, incarnation: opt(uuidGuard), message: str, agentText: opt(str), display: opt(str), to: (v) => coRecipientsGuard(v) && (v as unknown[]).length > 0, bean: opt(bool), projectPath: opt(str),
    picks: opt(exact({ claude: pickGuard, codex: pickGuard, opencode: pickGuard, agy: pickGuard })), quote: opt(quoteGuard), skill: opt(exact({ name: str, rest: str })), noteSlug: opt(nullable(noteSlugGuard)),
    images: opt(arr(shape({ data: str, mimeType: str }))), staged: opt(stagedGuard), documentId: opt(roomIdGuard), effort: opt(str), bindingGeneration: opt(str), create: opt(roomCreateGuard),
  }),
  exact({ ...agentSendFields, incarnation: uuidGuard, retry: exact({ rowId: roomIdGuard, agent: (v) => v === "bean" || isLiveCli(v) }) }),
);
