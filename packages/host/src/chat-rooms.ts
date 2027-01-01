import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import {
  activePlan, conversationKeys, createDesktopChat, cursorForSave, continuedTo, DEFAULT_PERSONA, deleteDesktopChat, desktopChatListing, executingPlan, getBinding, getDesktopChat, hasActiveDelegates, hasPendingCard, hasRunningSprouts,
  holdsWork, HOME_THREAD_ID, hydrateTranscript, isTypedItem, latestPlanNotice, newestConversationalId, normalizeForSave, ownsSchedulerLease, reduceTranscript, unseenHomePosts, updateDesktopChat, waitingPlan, withSchedulerLease, withUnfinishedTurn,
  type ChatItem, type DelegateRunRow, type DeviceKind, type LiveCli, type TranscriptAction, type TranscriptEffect, type TranscriptState,
} from "@bean/core";
import { THREAD_ITEMS_MAX, THREAD_LIVE_SLACK } from "@bean/core/chat-transcript";
import {
  argsOk, SHELL_FEATURES, roomCursorGuard, roomIdGuard, roomKeyGuard, roomLimitGuard, roomSubscribeGuard, uuidGuard,
  type RoomActivity, type RoomCursor, type RoomDeleted, type RoomDelta, type RoomDocument, type RoomKey, type RoomListChange, type RoomMeta, type RoomPage, type RoomPush, type RoomSubscribe, type RoomSubscribed, type ShellFeature, type ThreadDeleteReply,
} from "./contract.js";
import type { BoundView } from "./chat.js";
import { MAX_FRAME_BYTES } from "./remote.js";
import { clientItems, framedBytes, pageAnchor, pageBefore, ROOM_PAGE_BYTES, ROOM_TOO_BIG, rowBudget, rowChanges, wireQueue, wireRow } from "./room-wire.js";
import { LOCAL_SHELL, scopedChat, UNKNOWN_SHELL, type ClientId, type TurnOrigin } from "./shell-ops.js";

// Core-owned chat rooms (#1884): one live transcript per open chat, the only writer of its `desktop_chats` row.
// Clients read a room through `buildRoomHandlers` (#1885) and never change one: `apply` is host-internal.
// See .memory/project-chat-rooms.md.

/** How long streamed output may wait for its save. */
export const THREAD_SAVE_MS = 1000;
/** How long streamed output gathers before it goes out as one rev, each row with its whole text. */
export const ROOM_PUSH_MS = 100;
/** The revs a room keeps for a client that fell behind. */
export const ROOM_RING = 256;
// What the ring may add up to: a catch-up over it wouldn't fit its answer's frame, so those revs are no use.
const RING_MAX_BYTES = MAX_FRAME_BYTES - 1024;

export const ROOM_GONE = "That chat isn't here any more.";
export const OTHER_CHAT = "This window's chat is a different one.";

/** An async operation a room is waiting on, answered once through `ChatRoomStore.settle`. */
export interface RoomOp { chatId: string; incarnation: string; opId: string }

/** `unsaved` = a `commit` whose transaction failed: nothing of it happened. */
export type RoomRefusal = "unreadable" | "readOnly" | "closed" | "stale" | "unsaved";
/** `changed: false` = nothing to do (a duplicate, a stale card tap). `effects` = IO for the caller to run once. */
export type RoomApply = { ok: true; changed: boolean; effects: readonly TranscriptEffect[] } | { ok: false; refused: RoomRefusal };

export interface ChatRoomDeps {
  dbFile: string;
  /** This process's id in the scheduler lease: the owner epoch every write is checked against. */
  leaseHolder: () => string;
  now?: () => Date;
  /** Sends one viewer its room's change; false = it can't be reached now (it is caught up with a later one). */
  push?: (mountId: string, m: RoomPush) => boolean;
  listChanged?: (e: RoomListChange) => void;
  /** One viewer's chat is gone: it was deleted, or went off the record on another computer. */
  roomDeleted?: (mountId: string, e: RoomDeleted) => void;
  /** The shell a chat window's mount belongs to (LOCAL_SHELL = this computer). Absent = all are local. */
  shellOf?: (mountId: string) => string;
  /** What a shell runs on, when it said. */
  deviceOf?: (shell: string) => DeviceKind | undefined;
  /** What a shell's window can show now. Absent = all are local, which show everything. */
  featuresOf?: (shell: string) => ReadonlySet<ShellFeature>;
  /** Home's name in the sidebar. */
  homeName?: () => string;
  /** A saved chat's room was just opened: it catches up with its Discord thread (#1887). */
  opened?: (room: ChatRoom) => void;
  /** A new chat's first message was refused: its room is about to close as if it never was. */
  unmade?: (chatId: string) => void;
  /** A chat's room closed; `gone` = the chat itself is over (deleted, or an off-the-record one that was left). */
  closed?: (chatId: string, gone: boolean) => void;
  /** A chat's saved row changed. */
  saved?: (room: ChatRoom) => void;
  /** What a change asks the host to do, once: a run's outcome turn (#1922). Called inside the change, so only take note of it. */
  effects?: (room: ChatRoom, effects: readonly TranscriptEffect[]) => void;
  /** The chat's thread is no longer another owner's: unlinked, or its owner is back. It can take a turn again. */
  unfrozen?: (chatId: string) => void;
  /** The delegate card whose task grant the chat has now (#1925). Whoever changes it calls `publish`. */
  grantOf?: (chatId: string) => string | undefined;
  /** The chat's agent sessions now (#1943, live-tasks.ts `liveOf`); `generation` = its Discord link's. Whoever changes one calls `publish`, as for the next two. */
  liveOf?: (chatId: string, generation: string | undefined) => NonNullable<RoomMeta["live"]>;
  /** The folder its sessions last ran in, and one as clients know it (`RoomMeta.project`). */
  projectOf?: (chatId: string) => string | undefined;
  projectView?: (path: string) => { path: string; name: string };
  /** The agent whose session the Discord bot runs in that thread now. */
  botHeldOf?: (conversationId: string) => LiveCli | undefined;
  /** The runs that left the run log with a chat's saved row, as it went off the record. */
  forgot?: (chatId: string, runs: DelegateRunRow[]) => void;
  /** A saved chat's conversation went on; `typed` = with words the user typed (#1888). */
  talked?: (chatId: string, typed: boolean) => void;
}

const DEVICE_NAMES: Record<DeviceKind, string> = { mac: "a Mac", windows: "a Windows PC", ios: "an iPhone", ipad: "an iPad" };

/** What a room tells its store. */
interface RoomEvents { closed: () => void; gone: () => void; listed: () => void }
interface RoomInit { title: string; updatedAt?: string; noteSlug: string | null; state: TranscriptState; stored: boolean; unreadable: boolean; readOnly: boolean; owner?: string }

/** Streamed output and loaded pictures: saved together, at most THREAD_SAVE_MS late. Everything else is saved at once. */
function coalesced(a: TranscriptAction): boolean {
  return (a.type === "live" && (a.step === "streamEvent" || a.step === "image"))
    || (a.type === "bean" && a.step === "progress")
    || (a.type === "delegate" && (a.step === "image" || (a.step === "event" && a.event.type === "output")));
}

/** Whether `next` holds an id twice: a client's retry of an item that is already here. */
function repeatsId(state: TranscriptState, next: TranscriptState): boolean {
  return next.items !== state.items && new Set(next.items.map((it) => it.id)).size !== next.items.length;
}

/** One open chat. Every transition is synchronous, start to end, so two never interleave and none spans IO: IO starts
 * after it (`startOp`) and comes back as another. */
export class ChatRoom {
  readonly incarnation = randomUUID();
  /** Goes up by one with each change clients can see. Streamed output shares one per ROOM_PUSH_MS. */
  rev = 0;
  state: TranscriptState;
  title: string;
  updatedAt: string | undefined;
  noteSlug: string | null;
  /** The saved row can't be read: shown as such, never changed and never written. */
  readonly unreadable: boolean;
  /** Another process owns this data dir now. What isn't saved stays readable here. */
  readOnly: boolean;
  /** The shell whose off-the-record chat this is: in memory only, never written, and no other shell's to see. Never unset. */
  owner: string | undefined;
  /** Off the record now. Switching it off doesn't make the chat saved again. */
  incognito: boolean;
  /** Bean's running turn and the attached document, as clients see them (#1921). Whoever sets one calls `publish`. */
  turn: RoomMeta["turn"];
  document: RoomDocument | undefined;
  /** "Let them talk" (room-relay.ts); set as the two above. */
  relay: RoomMeta["relay"];
  /** A window that works here holds images staged for its agents (room-images.ts), also while its page reloads. */
  staged = false;
  dirty = false;
  /** Why the last save failed; the next change, `flush` or eviction tries again. */
  saveError: string | undefined;
  closed = false;
  stored: boolean;
  private savedJson: string;
  private savedItems: readonly ChatItem[];
  private savedNote: string | null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly ops = new Set<string>();
  private liveOpen = false;
  private binding: BoundView | undefined;
  private botHeld: RoomMeta["botHeld"];
  private pushTimer: ReturnType<typeof setTimeout> | undefined;
  /** What clients were last told. */
  private shown: { items: TranscriptState["items"]; meta: string; listed: string };
  /** The last rev that changed a row, and the last whose rows are saved. */
  private rowsRev = 0;
  private savedRev = 0;
  private readonly ring: { delta: RoomDelta; bytes: number }[] = [];
  /** Viewers (mount ids) and the rev each was sent last. */
  private readonly viewers = new Map<string, number>();

  constructor(readonly chatId: string, init: RoomInit, private readonly deps: ChatRoomDeps, private readonly events: RoomEvents) {
    this.title = init.title;
    this.updatedAt = init.updatedAt;
    this.noteSlug = init.noteSlug;
    this.state = init.state;
    this.stored = init.stored;
    this.unreadable = init.unreadable;
    this.readOnly = init.readOnly;
    this.owner = init.owner;
    this.incognito = init.owner !== undefined;
    this.savedNote = init.noteSlug;
    // The baseline is what opening shows, recovered cards included: only a real change makes a write.
    const saved = normalizeForSave(init.state.items);
    this.savedJson = JSON.stringify(saved);
    this.savedItems = saved;
    this.shown = { items: this.state.items, meta: JSON.stringify(this.meta), listed: this.listed };
  }

  /** Never saved: off the record, now or once. */
  get ephemeral(): boolean {
    return this.owner !== undefined;
  }

  get refusal(): RoomRefusal | undefined {
    return this.closed ? "closed" : this.unreadable ? "unreadable" : this.readOnly ? "readOnly" : undefined;
  }

  /** Home never ends: an open chat stays about as long as a saved one (#976). Posts nobody has seen stay. */
  private trimmed(state: TranscriptState): TranscriptState {
    if (state.items.length <= THREAD_ITEMS_MAX + THREAD_LIVE_SLACK) return state;
    const undrained = new Set(this.chatId === HOME_THREAD_ID ? unseenHomePosts(this.deps.dbFile) : []);
    return reduceTranscript(state, { type: "trim", undrained, unacked: new Set() }).state;
  }

  apply(action: TranscriptAction): RoomApply {
    const refused = this.refusal;
    if (refused) return { ok: false, refused };
    const { state: grown, effects = [] } = reduceTranscript(this.state, action);
    const state = this.trimmed(grown);
    // A queued message is in no item yet, so its retry after it was sent needs its own check (Bean's leg of a
    // fan-out shares its row's id on purpose).
    const resent = action.type === "bean" && action.step === "enqueueTyped" && !action.message.coRecipients
      && this.state.items.some((it) => it.id === action.message.id);
    if (state === this.state || resent || repeatsId(this.state, state)) return { ok: true, changed: false, effects: [] };
    const itemsChanged = state.items !== this.state.items; // the queue is never saved
    this.state = state;
    if (itemsChanged) this.dirty = true;
    if (itemsChanged && coalesced(action)) {
      this.timer ??= setTimeout(() => this.flush(), THREAD_SAVE_MS);
      this.pushTimer ??= setTimeout(() => this.publish(), ROOM_PUSH_MS);
    } else if (itemsChanged) this.flush();
    else this.publish();
    if (effects.length > 0) this.deps.effects?.(this, effects);
    return { ok: true, changed: true, effects };
  }

  /** `actions` and the database writes that go with them (`also`: what the rows were read from is marked taken), saved in
   * one transaction (#1887): all of it happens, or none of it, here and in the database. `also` runs even when no row
   * changed; it throws to refuse. */
  commit(actions: readonly TranscriptAction[], also: () => void): RoomApply {
    const refused = this.refusal ?? (this.ephemeral ? "unsaved" : undefined);
    if (refused) return { ok: false, refused };
    const { state: before, dirty, saveError } = this;
    this.state = this.trimmed(actions.reduce((s, a) => reduceTranscript(s, a).state, before));
    const changed = this.state !== before;
    if (this.state.items !== before.items) this.dirty = true;
    const saved = this.save(also);
    if (!saved) {
      this.state = before;
      this.dirty = dirty;
      if (!dirty) this.saveError = saveError; // what the chat shows is saved
    }
    this.publish();
    if (this.closed) return { ok: false, refused: "closed" };
    return saved ? { ok: true, changed, effects: [] } : { ok: false, refused: this.refusal ?? "unsaved" };
  }

  /** Marks async work begun for this room. It holds off eviction until `ChatRoomStore.settle` answers it. */
  startOp(): RoomOp {
    const opId = randomUUID();
    this.ops.add(opId);
    this.publish();
    return { chatId: this.chatId, incarnation: this.incarnation, opId };
  }

  /** Takes an op back, once. The caller publishes. */
  endOp(op: RoomOp): boolean {
    return op.incarnation === this.incarnation && this.ops.delete(op.opId);
  }

  /** A message waits its turn. An `unsent` one waits for its user, so it holds the room but never makes it busy (#1921). */
  private get waiting(): boolean {
    return this.state.queue.some((m) => !m.unsent);
  }

  /** Work is under way, or a message waits its turn (a queued one is never saved). */
  get busy(): boolean {
    return this.ops.size > 0 || this.waiting;
  }

  /** Whether letting the room go would lose something besides unsaved text. */
  get held(): boolean {
    return this.busy || this.staged || this.relay !== undefined || this.state.queue.length > 0 || this.liveOpen || this.lives.length > 0 || this.viewers.size > 0 || holdsWork(this.state.items);
  }

  /** A turn is running, or a message waits for one. */
  hasInFlightTurn(): boolean {
    return this.waiting || this.state.items.some((it) => it.kind === "working" || (it.kind === "reply" && it.streaming === true));
  }

  /** Its Discord thread belongs to another owner now: the chat is read-only until Unlink (#1581). */
  get ownerChanged(): boolean {
    return this.binding?.delivery.state === "owner-changed";
  }

  /** The Discord thread this chat is linked to, as it stands now. */
  setBinding(binding: BoundView | undefined): void {
    const frozen = this.ownerChanged;
    this.binding = binding;
    this.publish();
    if (frozen && !this.ownerChanged) this.deps.unfrozen?.(this.chatId);
  }

  private get lives(): NonNullable<RoomMeta["live"]> {
    return this.deps.liveOf?.(this.chatId, this.binding && !this.ownerChanged ? this.binding.generation : undefined) ?? [];
  }

  private projectIn(lives: NonNullable<RoomMeta["live"]>): RoomMeta["project"] {
    const holds = lives.find((l) => l.state !== "stopping" && l.project !== undefined)?.project ?? activePlan(this.state.items)?.plan.projectPath;
    const path = holds ?? (this.chatId === HOME_THREAD_ID ? undefined : this.deps.projectOf?.(this.chatId)); // Home asks again each time
    return path === undefined ? undefined : { ...(this.deps.projectView?.(path) ?? { path, name: path }), pinned: holds !== undefined };
  }

  /** Whether the bot has this chat's session, read as the room tells its clients. */
  private readBotHeld(): void {
    const agent = this.binding && !this.ownerChanged ? this.deps.botHeldOf?.(this.binding.conversationId) : undefined;
    if (agent) this.botHeld = { agent };
    else if (this.botHeld) this.botHeld = this.binding && this.lives.length === 0 ? { agent: this.botHeld.agent, ended: true } : undefined;
  }

  /** An agent session opened or ended in this chat. */
  setLive(on: boolean): void {
    this.liveOpen = on;
    this.publish();
  }

  /** The chat was renamed. */
  retitle(title: string): void {
    this.title = title;
    this.publish();
  }

  /** The note this chat keeps up to date. False = no change. */
  setNote(noteSlug: string | null): boolean {
    if (this.refusal || noteSlug === this.noteSlug) return false;
    this.noteSlug = noteSlug;
    this.dirty = true;
    this.flush();
    return true;
  }

  /** `owner` takes the chat off the record: from here nothing saves it, a queued save included. */
  goPrivate(owner: string): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.owner = owner;
    this.incognito = true;
    this.dirty = false;
  }

  get cursor(): RoomCursor {
    return { chatId: this.chatId, incarnation: this.incarnation, rev: this.rev };
  }

  get activity(): RoomActivity {
    const { items } = this.state;
    const { lives } = this;
    const plan = waitingPlan(items);
    const planNotice = latestPlanNotice(items);
    return {
      working: this.busy || lives.some((l) => l.state === "starting" || l.state === "busy") || items.some((it) => it.kind === "working" || (it.kind === "reply" && it.streaming === true))
        || hasActiveDelegates([...items], 0) || hasRunningSprouts(items) || executingPlan(items) !== undefined,
      live: this.liveOpen || lives.length > 0, awaiting: plan !== undefined || hasPendingCard(items),
      ...(plan ? { plan } : {}), ...(planNotice ? { planNotice } : {}),
    };
  }

  private get planMeta(): RoomMeta["plan"] {
    const it = activePlan(this.state.items);
    if (!it) return undefined;
    const run = it.state === "started" ? it.run : undefined;
    const step = run && run.stepIndex !== null ? it.plan.steps[run.stepIndex] : undefined;
    return {
      cardId: it.id, ...(it.planId !== undefined ? { planId: it.planId } : {}), state: run?.state ?? "starting", generation: run?.generation ?? 0,
      ...(run?.expiresAt !== undefined ? { expiresAt: run.expiresAt } : {}), ...(step ? { stepId: step.id, stepIndex: run!.stepIndex! } : {}), totalSteps: it.plan.steps.length,
    };
  }

  get meta(): RoomMeta {
    const newest = newestConversationalId(this.state.items);
    const { queue } = this.state;
    const grantCardId = this.deps.grantOf?.(this.chatId);
    const { lives } = this;
    const project = this.projectIn(lives);
    const plan = this.planMeta;
    return {
      title: this.title, noteSlug: this.noteSlug, incognito: this.incognito, notSaved: this.ephemeral, unreadable: this.unreadable, readOnly: this.readOnly, dirty: this.dirty,
      ...(this.saveError !== undefined ? { saveError: this.saveError } : {}), savedRev: this.savedRev, activity: this.activity,
      ...(newest !== undefined ? { newestConversationalId: newest } : {}), ...(this.binding ? { binding: this.binding } : {}),
      ...(this.turn ? { turn: this.turn } : {}), ...(this.document ? { document: this.document } : {}),
      ...(queue.length > 0 ? { queue: wireQueue(queue) } : {}), ...(grantCardId !== undefined ? { grantCardId } : {}),
      ...(project ? { project } : {}), ...(lives.length > 0 ? { live: lives } : {}), ...(this.botHeld ? { botHeld: this.botHeld } : {}),
      ...(this.relay ? { relay: this.relay } : {}), ...(plan ? { plan } : {}),
    };
  }

  /** What of this room its sidebar row shows. */
  private get listed(): string {
    return JSON.stringify([this.title, this.updatedAt, this.activity, newestConversationalId(this.state.items)]);
  }

  /** Tells clients what changed since the last time, as one rev; nothing visible = nothing sent. */
  publish(): void {
    clearTimeout(this.pushTimer);
    this.pushTimer = undefined;
    if (this.closed) return;
    this.readBotHeld();
    const ops = this.shown.items === this.state.items ? [] : rowChanges(clientItems(this.shown.items), clientItems(this.state.items));
    const rev = this.rev + 1;
    if (ops.length > 0) this.rowsRev = rev;
    if (!this.dirty) this.savedRev = this.rowsRev;
    const meta = this.meta;
    const metaJson = JSON.stringify(meta);
    if (metaJson !== this.shown.meta) ops.push({ op: "meta", meta });
    const { listed } = this;
    const relisted = listed !== this.shown.listed;
    this.shown = { items: this.state.items, meta: metaJson, listed };
    if (ops.length > 0) {
      this.rev = rev;
      const delta: RoomDelta = { ...this.cursor, ops };
      this.ring.push({ delta, bytes: Buffer.byteLength(JSON.stringify({ type: "room", ...delta }), "utf8") });
      let bytes = this.ring.reduce((sum, r) => sum + r.bytes, 0);
      while (this.ring.length > ROOM_RING || bytes > RING_MAX_BYTES) bytes -= this.ring.shift()!.bytes;
      // One on another shell is about to be dropped (`ChatRoomStore.goPrivate`): it hears nothing more.
      for (const mountId of this.viewers.keys()) if (this.owner === undefined || (this.deps.shellOf?.(mountId) ?? LOCAL_SHELL) === this.owner) this.send(mountId);
    }
    if (relisted) this.events.listed();
  }

  /** The revs after `rev`, or undefined when they aren't all kept (or `rev` never was). */
  private since(rev: number): { delta: RoomDelta; bytes: number }[] | undefined {
    const behind = this.rev - rev;
    return behind < 0 || behind > this.ring.length ? undefined : this.ring.slice(this.ring.length - behind);
  }

  /** Brings a viewer up to date: every rev it lacks in order, or a reset when they are gone or too big for a frame. */
  private send(mountId: string): void {
    const missed = this.since(this.viewers.get(mountId)!);
    const pushes: RoomPush[] = missed ? missed.map(({ delta }) => ({ type: "room", ...delta })) : [{ type: "room", ...this.cursor, reset: true }];
    for (const m of pushes) {
      if (!this.deps.push?.(mountId, m)) return;
      this.viewers.set(mountId, m.rev);
    }
  }

  /** What `mountId` lacks (when it says what it holds and that is still kept) or the whole room, and every change from
   * then on. With `tailLimit`, only the newest rows, in an answer whose whole frame fits ROOM_PAGE_BYTES; throws when `meta` alone doesn't. */
  subscribe({ mountId, sinceIncarnation, sinceRev, tailLimit }: RoomSubscribe): RoomSubscribed {
    this.publish();
    const answer = this.catchUp(sinceIncarnation, sinceRev, tailLimit);
    this.viewers.set(mountId, this.rev);
    return answer;
  }

  private catchUp(sinceIncarnation: string | undefined, sinceRev: number | undefined, tailLimit: number | undefined): RoomSubscribed {
    const missed = sinceRev !== undefined && sinceIncarnation === this.incarnation ? this.since(sinceRev) : undefined;
    if (missed) {
      const delta: RoomSubscribed = { ...this.cursor, mode: "delta", deltas: missed.map((r) => r.delta) };
      if (tailLimit === undefined || framedBytes(delta) <= ROOM_PAGE_BYTES) return delta;
    }
    const items = clientItems(this.state.items);
    const rest = { ...this.cursor, mode: "snapshot" as const, meta: this.meta, totalCount: items.length };
    if (tailLimit === undefined) return { ...rest, items: items.map(wireRow), hasMoreBefore: false };
    const budget = rowBudget(rest);
    if (budget < 2) throw new Error(ROOM_TOO_BIG); // not even an empty list fits
    return { ...rest, ...pageBefore(items, items.length, tailLimit, budget) };
  }

  /** The rows before `beforeItemId`; `snapshotRequired` when the client's view is too old to add them to. */
  loadOlder(cursor: RoomCursor, beforeItemId: string, limit: number): RoomPage {
    this.publish();
    const items = clientItems(this.state.items);
    const end = items.findIndex((it) => it.id === pageAnchor(beforeItemId));
    if (cursor.incarnation !== this.incarnation || !this.since(cursor.rev) || end < 0) return { mode: "snapshotRequired", cursor: this.cursor };
    const rest = { mode: "page" as const, cursor: this.cursor };
    return { ...rest, ...pageBefore(items, end, limit, rowBudget(rest)) };
  }

  unsubscribe(mountId: string): boolean {
    return this.viewers.delete(mountId);
  }

  /** Ends one viewer's view: `gone`, or it must subscribe again. */
  drop(mountId: string, gone?: Pick<RoomDeleted, "reason" | "device">): void {
    if (!this.viewers.delete(mountId)) return;
    const { rev: _r, ...key } = this.cursor;
    if (gone && this.deps.roomDeleted) this.deps.roomDeleted(mountId, { ...key, ...gone });
    else this.deps.push?.(mountId, { type: "room", ...this.cursor, reset: true });
  }

  viewerIds(): string[] {
    return [...this.viewers.keys()];
  }

  /** Saves what isn't saved yet. True = nothing is left unsaved (also when the row is gone: the room closes instead). */
  flush(): boolean {
    const saved = this.save();
    this.publish();
    return saved;
  }

  /** `also` = writes that go in the same transaction, after the row's. */
  private save(also?: () => void): boolean {
    clearTimeout(this.timer);
    this.timer = undefined;
    if ((!this.dirty && !also) || this.closed) return true;
    if (this.readOnly) return false;
    if (this.ephemeral) {
      this.dirty = false;
      return true;
    }
    const { dbFile, leaseHolder } = this.deps;
    const at = this.deps.now?.() ?? new Date();
    try {
      const items = normalizeForSave(this.state.items);
      const itemsJson = JSON.stringify(items);
      const changed = itemsJson !== this.savedJson || this.noteSlug !== this.savedNote;
      if (changed || also) {
        const before = this.savedItems;
        const savedKeys = conversationKeys(before);
        const touch = [...conversationKeys(items)].some((k) => !savedKeys.has(k)); // only conversation moves a chat up the sidebar
        const chat = { id: this.chatId, title: this.title, itemsJson, noteSlug: this.noteSlug };
        const write = withSchedulerLease(dbFile, leaseHolder(), () => {
          const row = !changed ? undefined
            : this.stored ? updateDesktopChat(dbFile, chat, at, touch, (was) => cursorForSave(was, before, items)) : { updated: true, ...createDesktopChat(dbFile, chat, at) };
          if (row?.updated !== false) also?.();
          return row;
        });
        if (!write.held) {
          this.readOnly = true;
          return false;
        }
        if (write.value?.updated === false) { // deleted, or gone off the record: never brought back
          this.close();
          this.events.gone();
          return true;
        }
        if (write.value) {
          this.stored = true;
          this.title = write.value.title ?? this.title;
          this.updatedAt = write.value.updatedAt;
          this.savedJson = itemsJson;
          this.savedItems = items;
          this.savedNote = chat.noteSlug;
          const had = new Set(before.map((it) => it.id));
          this.deps.saved?.(this);
          if (touch) this.deps.talked?.(this.chatId, items.some((it) => !had.has(it.id) && isTypedItem(it)));
        }
      }
      this.dirty = false;
      this.saveError = undefined;
      return true;
    } catch (err) {
      this.saveError = err instanceof Error ? err.message : String(err);
      console.error("bean: chat room save failed", this.chatId, err);
      return false;
    }
  }

  /** Ends this incarnation: later actions and answers are refused, nothing more is written, and viewers must subscribe
   * again, unless the chat itself is `gone`. */
  close(gone?: Pick<RoomDeleted, "reason" | "device">): void {
    if (this.closed) return;
    clearTimeout(this.timer);
    clearTimeout(this.pushTimer);
    this.closed = true;
    this.dirty = false;
    this.ops.clear();
    this.events.closed();
    for (const mountId of this.viewerIds()) this.drop(mountId, gone);
  }
}

/** What to call the computer this core runs on. */
export const coreName = (): string => hostname().replace(/\.local$/, "");

export class ChatRoomStore {
  private readonly rooms = new Map<string, ChatRoom>();
  /** Terminal, like the host's own loss: the lease row can still name this process when its renewals kept failing. */
  private lost = false;
  /** Deleted chats, and off-the-record ones that were left: a late message can't start one again under its id. */
  private readonly gone = new Set<string>();
  /** Every off-the-record chat's shell, from the moment it is one and for as long as this process runs: what is written, listed
   * or told about a chat asks here, as its room may be closed by then, or its saved row left when that couldn't be deleted. */
  private readonly privates = new Map<string, string>();

  constructor(private readonly deps: ChatRoomDeps) {}

  private owned(): boolean {
    return !this.lost && ownsSchedulerLease(this.deps.dbFile, this.deps.leaseHolder());
  }

  shellOf(mountId: string): string {
    return this.deps.shellOf?.(mountId) ?? LOCAL_SHELL;
  }

  /** Whether `mountId` may see the room: an off-the-record one is its own shell's only, and a mount nobody has sees none.
   * The core's own turn (`roomScope`) has no shell: it may in its own chat, if that is a saved one. */
  allows(room: ChatRoom, mountId: string): boolean {
    if (scopedChat(mountId) === room.chatId) return room.owner === undefined;
    return this.allowsShell(room, this.shellOf(mountId));
  }

  /** The same for a call that names no mount; no `shell` = not known, so never an off-the-record room. */
  allowsShell(room: ChatRoom, shell: string | undefined): boolean {
    return shell !== UNKNOWN_SHELL && (room.owner === undefined || room.owner === shell);
  }

  /** The shell whose off-the-record chat this is, or was; undefined = it is a saved one. */
  privateOwner(chatId: string): string | undefined {
    return this.privates.get(chatId);
  }

  /** Whether `shell` has an off-the-record chat open: it ends with its last window. */
  hasPrivate(shell: string): boolean {
    return [...this.rooms.values()].some((r) => r.owner === shell);
  }

  /** The off-the-record chats open on other devices, in their grace too. */
  remotePrivates(): { chatId: string; owner: string }[] {
    return [...this.rooms.values()].flatMap((r) => (r.owner !== undefined && r.owner !== LOCAL_SHELL ? [{ chatId: r.chatId, owner: r.owner }] : []));
  }

  /** What `mountId`'s shell runs on, when it said. */
  deviceOf(mountId: string): DeviceKind | undefined {
    return this.deps.deviceOf?.(this.shellOf(mountId));
  }

  /** What `mountId`'s shell is now, for a message to keep from its admission on. */
  originOf(mountId: string): TurnOrigin {
    const shell = this.shellOf(mountId);
    return { device: this.deviceOf(mountId), features: new Set(this.deps.featuresOf?.(shell) ?? SHELL_FEATURES), ...(shell === LOCAL_SHELL ? {} : { remote: true }) };
  }

  /** What to call a chat window's device. */
  device(shell: string): string {
    if (shell === LOCAL_SHELL) return coreName();
    const kind = this.deps.deviceOf?.(shell);
    return kind ? DEVICE_NAMES[kind] : "another device";
  }

  /** The chat's room, opened from its saved row if it isn't open. Undefined = no such chat; Home always has one. */
  open(chatId: string): ChatRoom | undefined {
    const owned = this.owned();
    const open = this.rooms.get(chatId);
    // One opened while another process owned the data dir may be out of date by now: read it again.
    if (open?.ephemeral || (open && !(owned && open.readOnly && !open.dirty))) return open;
    if (!open && this.privates.has(chatId)) return undefined; // over, whatever row is left of it
    open?.close();
    const row = getDesktopChat(this.deps.dbFile, chatId);
    if (!row && chatId !== HOME_THREAD_ID) return undefined;
    const saved = row ? hydrateTranscript(row.itemsJson, randomUUID) : { ok: true as const, items: [] };
    const room = this.add(chatId, {
      title: row?.title ?? DEFAULT_PERSONA.name, ...(row ? { updatedAt: row.updatedAt } : {}), noteSlug: row?.noteSlug ?? null, stored: row !== undefined,
      state: { items: !saved.ok ? [] : owned ? withUnfinishedTurn(saved.items) : saved.items, queue: [] }, unreadable: !saved.ok, readOnly: !owned,
    });
    this.deps.opened?.(room);
    return room;
  }

  /** A new chat's room; its row is created by its first save. `owner` = the shell it is off the record on: it never has one. */
  create(chatId: string, chat: { title: string; noteSlug?: string | null; owner?: string }): ChatRoom {
    if (this.gone.has(chatId) || chat.owner === UNKNOWN_SHELL) throw new Error(ROOM_GONE);
    if (this.rooms.has(chatId) || getDesktopChat(this.deps.dbFile, chatId)) throw new Error("that chat already exists");
    if (chat.owner !== undefined) this.privates.set(chatId, chat.owner);
    return this.add(chatId, {
      title: chat.title, noteSlug: chat.noteSlug ?? null, stored: false, state: { items: [], queue: [] }, unreadable: false,
      readOnly: !this.owned(), ...(chat.owner !== undefined ? { owner: chat.owner } : {}),
    });
  }

  private add(chatId: string, init: RoomInit): ChatRoom {
    const room: ChatRoom = new ChatRoom(chatId, init, this.deps, {
      closed: () => {
        if (this.rooms.get(chatId) === room) this.rooms.delete(chatId);
        this.deps.closed?.(chatId, this.gone.has(chatId));
      },
      gone: () => {
        this.deps.closed?.(chatId, true);
        this.deps.listChanged?.({ kind: "delete", id: chatId });
      },
      listed: () => this.listed(chatId),
    });
    this.rooms.set(chatId, room);
    return room;
  }

  /** What goes on in a chat now; with its room closed, only a linked chat's session Discord opened. */
  activityOf(chatId: string): RoomActivity {
    const open = this.rooms.get(chatId)?.activity;
    if (open) return open;
    const lives = this.deps.liveOf?.(chatId, undefined) ?? [];
    return { working: lives.some((l) => l.state === "starting" || l.state === "busy"), live: lives.length > 0, awaiting: false };
  }

  /** The chat's agent sessions changed: its clients hear it, or with its room closed its sidebar row does. */
  livesChanged(chatId: string): void {
    const room = this.rooms.get(chatId);
    if (room) room.publish();
    else this.listed(chatId);
  }

  /** The chat's sidebar row changed. One with no saved row (yet) has none. */
  listed(chatId: string): void {
    if (!this.deps.listChanged || this.privates.has(chatId)) return;
    try {
      const row = desktopChatListing(this.deps.dbFile, chatId);
      if (!row) return;
      const room = this.rooms.get(chatId);
      const newest = room && newestConversationalId(room.state.items);
      this.deps.listChanged({ kind: "upsert", row: {
        ...row, ...(chatId === HOME_THREAD_ID ? { home: true as const, title: this.deps.homeName?.() ?? row.title } : {}),
        activity: this.activityOf(chatId), ...(newest !== undefined ? { newestConversationalId: newest } : {}),
      } });
    } catch (err) {
      console.error("bean: chat row read failed", chatId, err);
      this.deps.listChanged({ kind: "refresh" });
    }
  }

  /** Several chats' rows changed at once (groups). */
  relisted(): void {
    this.deps.listChanged?.({ kind: "refresh" });
  }

  /** The chat was renamed in the sidebar. */
  renamed(chatId: string, title: string): void {
    const room = this.rooms.get(chatId);
    if (room) room.retitle(title);
    else this.listed(chatId);
  }

  /** The chat's row was deleted: its room ends with it. */
  deleted(chatId: string): void {
    this.gone.add(chatId);
    this.rooms.get(chatId)?.close({ reason: "deleted" });
    this.deps.closed?.(chatId, true); // a window may work in it with no room open
    this.deps.listChanged?.({ kind: "delete", id: chatId });
  }

  /** What stops a sidebar delete (undefined = nothing): work under way, or, unless `force`d, the windows that have the
   * chat open (`holders` = those that work in it, viewing it or not). */
  blocksDelete(chatId: string, force: boolean, holders: string[] = []): Exclude<ThreadDeleteReply, { deleted: true }> | undefined {
    const room = this.rooms.get(chatId);
    if (room?.ephemeral) throw new Error("An off-the-record chat isn't in the history.");
    const { live, working, plan } = this.activityOf(chatId);
    if (live) return { running: true, reason: "An agent session is still open in that chat." };
    if (working) return { running: true, reason: "Something is still running in that chat." };
    if (plan) return { running: true, reason: "A plan is waiting for you in that chat." };
    const mounts = [...room?.viewerIds() ?? [], ...holders];
    return force || mounts.length === 0 ? undefined : { openOn: [...new Set(mounts.map((m) => this.device(this.shellOf(m))))] };
  }

  /** Takes a chat off the record for `by`'s shell. In order: nothing saves it any more; `latch` stops what else would write
   * about it; its saved row goes; other shells lose it. Returns why not. A failed delete leaves it off the record with
   * `saveError`, and asking again tries again. */
  goPrivate(room: ChatRoom, by: string, latch: () => void): string | undefined {
    if (room.chatId === HOME_THREAD_ID) return "Home can't go off the record.";
    if (room.refusal) return room.refusal === "unreadable" ? "This chat's saved messages can't be read." : "This chat can't be changed here now.";
    const binding = getBinding(this.deps.dbFile, room.chatId);
    if (binding && !binding.ended) return "This chat is linked to a Discord thread. Unlink it first.";
    const shell = this.shellOf(by);
    if (shell === UNKNOWN_SHELL) return ROOM_GONE;
    room.goPrivate(shell);
    this.privates.set(room.chatId, shell); // before anything asks
    let failed: string | undefined;
    try {
      latch();
      this.forget(room);
      room.saveError = undefined;
    } catch (err) {
      failed = room.saveError = `Couldn't delete the saved copy of this chat: ${err instanceof Error ? err.message : String(err)}`;
      console.error("bean: chat going off the record failed", room.chatId, err);
      this.deps.listChanged?.({ kind: "delete", id: room.chatId }); // its row is still there, and shown nowhere
    }
    // Another shell never sees more of it, even while its row couldn't be deleted.
    for (const m of room.viewerIds()) if (!this.allows(room, m)) room.drop(m, failed === undefined ? { reason: "private", device: this.device(shell) } : undefined);
    room.publish();
    return failed;
  }

  /** Deletes the saved row of a room that went off the record, if it still has one. */
  private forget(room: ChatRoom): void {
    if (!room.stored) return;
    if (!this.owned()) throw new Error("another Bean runs this data directory");
    const runs = deleteDesktopChat(this.deps.dbFile, room.chatId, true);
    this.deps.forgot?.(room.chatId, runs);
    room.stored = false;
    this.deps.listChanged?.({ kind: "delete", id: room.chatId });
  }

  /** An off-the-record chat was left: nothing of it stays. */
  private forgetRoom(room: ChatRoom): void {
    try { this.forget(room); } catch (err) { console.error("bean: an off-the-record chat's saved row stays", room.chatId, err); }
    this.gone.add(room.chatId);
    room.close();
  }

  /** A new chat whose first message was refused never was: its room goes, and the row it may have saved. */
  discard(room: ChatRoom): void {
    this.deps.unmade?.(room.chatId);
    room.close();
    if (room.ephemeral) {
      this.privates.delete(room.chatId); // so its first message can be sent again
      return;
    }
    if (room.stored && this.owned()) deleteDesktopChat(this.deps.dbFile, room.chatId);
    this.deps.listChanged?.({ kind: "delete", id: room.chatId });
  }

  /** Whether the saved chat went on in Discord, read without opening its room. */
  moved(chatId: string): boolean {
    const row = getDesktopChat(this.deps.dbFile, chatId);
    const was = row && hydrateTranscript(row.itemsJson, randomUUID);
    return was?.ok === true && continuedTo(was.items) !== undefined;
  }

  /** Whether the chat has its saved row (an off-the-record one needs none). */
  saved(room: ChatRoom): boolean {
    return room.ephemeral || room.stored;
  }

  /** The open room a chat window's mount views. */
  viewedBy(mountId: string): ChatRoom | undefined {
    return [...this.rooms.values()].find((r) => r.viewerIds().includes(mountId));
  }

  /** An open room; never opens one. */
  peek(chatId: string): ChatRoom | undefined {
    return this.rooms.get(chatId);
  }

  subscribe(chatId: string, opts: RoomSubscribe): RoomSubscribed {
    const room = this.open(chatId);
    if (!room || !this.allows(room, opts.mountId)) throw new Error(ROOM_GONE);
    // One mount, one chat: what a mount does (its private mode too) goes to the room it views.
    if ((this.viewedBy(opts.mountId) ?? room) !== room) throw new Error(OTHER_CHAT);
    return room.subscribe(opts);
  }

  /** Stops a viewer's changes, and lets the room go when nothing else holds it. */
  unsubscribe({ chatId, incarnation }: RoomKey, mountId: string): void {
    const room = this.rooms.get(chatId);
    if (room?.incarnation === incarnation && room.unsubscribe(mountId)) this.evict(chatId);
  }

  /** A chat window's chat is gone: it views nothing any more. */
  releaseMount(mountId: string): void {
    for (const room of [...this.rooms.values()]) this.unsubscribe(room.cursor, mountId);
  }

  /** Its page reloaded, and it comes back. An attached document is only in the room, so that one stays until the window goes. */
  reloadMount(mountId: string): void {
    for (const room of [...this.rooms.values()]) if (room.unsubscribe(mountId) && !room.document) this.evict(room.chatId);
  }

  /** The answer to async work: applied once, and only to the room (this very opening of it) that started it. No
   * `action` = the work ended with nothing to say. */
  settle(op: RoomOp, action?: TranscriptAction): RoomApply {
    const room = this.rooms.get(op.chatId);
    if (!room?.endOp(op)) return { ok: false, refused: "stale" };
    const applied: RoomApply = action ? room.apply(action) : { ok: true, changed: false, effects: [] };
    room.publish(); // the op ended, whatever the action did
    return applied;
  }

  /** Lets a room go. False = it stays: work is under way, a card waits, someone views it, or it holds text that couldn't be
   * saved. An off-the-record one nobody views goes whatever it holds. */
  evict(chatId: string): boolean {
    const room = this.rooms.get(chatId);
    if (!room) return true;
    if (room.ephemeral && room.viewerIds().length === 0) {
      this.forgetRoom(room);
      return true;
    }
    if (room.held || !room.flush()) return false;
    room.close();
    return true;
  }

  /** The open rooms' chats: never pruned (listDesktopChats). */
  activeIds(): ReadonlySet<string> {
    return new Set(this.rooms.keys());
  }

  /** This process holds the scheduler lease now, after standing by: what opened read-only unlocks. A saved chat is read
   * again (the last holder may have written it), so its viewers subscribe again; an off-the-record one has no row. */
  leaseWon(): void {
    if (this.lost) return;
    for (const room of [...this.rooms.values()]) {
      if (!room.readOnly) continue;
      if (room.ephemeral) {
        room.readOnly = false;
        room.publish();
      } else room.close();
    }
  }

  /** This process lost the scheduler lease, for good: every room, open now or later, is read-only and keeps what it shows. What still ran
   * was stopped, and no answer of it gets in any more: it shows as a chat opened again would. */
  leaseLost(): void {
    this.lost = true;
    for (const room of this.rooms.values()) {
      room.readOnly = true;
      room.state = { ...room.state, items: normalizeForSave(room.state.items) };
      room.publish();
    }
  }

  /** The host quits: last saves, while the lease is still held. */
  closeAll(): void {
    for (const room of [...this.rooms.values()]) {
      for (const mountId of room.viewerIds()) room.unsubscribe(mountId); // a reset now would only open it again
      if (room.ephemeral) this.forgetRoom(room);
      else {
        const n = room.state.queue.length;
        if (n > 0) room.apply({ type: "appendSystem", row: { id: randomUUID(), tone: "info", text: `${n === 1 ? "1 message wasn't" : `${n} messages weren't`} sent before Bean stopped.` } });
        room.flush();
      }
      room.close();
    }
  }
}

export interface RoomHandlerDeps {
  /** The chat (mount) `client` may act for; throws for any other, and unless `client` is the chat window. */
  key: (client: ClientId, mountId: unknown) => string;
  /** The client a chat is attached to now. */
  holder: (mountId: string) => ClientId | undefined;
  /** Wraps a mount's `subscribe`: may refuse it, and makes the mount fit the room before the client hears. */
  view?: <T>(mountId: string, chatId: string, subscribe: () => T) => T;
}

/** What a client may ask of rooms (#1885): read them, never change one. Registered as channels and remote ops from #1890. */
export function buildRoomHandlers(rooms: ChatRoomStore, deps: RoomHandlerDeps) {
  const check = (ok: boolean): void => { if (!ok) throw new Error("malformed room request"); };
  return {
    subscribe: (client: ClientId, chatId: string, opts: RoomSubscribe): RoomSubscribed => {
      check(argsOk([uuidGuard, roomSubscribeGuard], [chatId, opts]));
      const mountId = deps.key(client, opts.mountId);
      const subscribe = (): RoomSubscribed => rooms.subscribe(chatId, { ...opts, mountId });
      return deps.view ? deps.view(mountId, chatId, subscribe) : subscribe();
    },
    /** Only for a client that views the room; to any other it is as good as gone. */
    loadOlder: (client: ClientId, cursor: RoomCursor, beforeItemId: string, limit: number): RoomPage => {
      check(argsOk([roomCursorGuard, roomIdGuard, roomLimitGuard], [cursor, beforeItemId, limit]));
      const room = rooms.peek(cursor.chatId);
      return room?.viewerIds().some((m) => deps.holder(m) === client) ? room.loadOlder(cursor, beforeItemId, limit) : { mode: "snapshotRequired", cursor };
    },
    unsubscribe: (client: ClientId, key: RoomKey, mountId: string): { ok: true } => {
      check(roomKeyGuard(key));
      rooms.unsubscribe(key, deps.key(client, mountId));
      return { ok: true };
    },
  };
}
