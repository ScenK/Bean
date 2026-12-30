import { randomUUID } from "node:crypto";
import {
  conversationKeys, createDesktopChat, DEFAULT_PERSONA, getDesktopChat, HOME_THREAD_ID, hydrateTranscript, normalizeForSave, ownsSchedulerLease,
  reduceTranscript, updateDesktopChat, withSchedulerLease,
  type TranscriptAction, type TranscriptEffect, type TranscriptState,
} from "@bean/core";

// Core-owned chat rooms (#1884): one live transcript per open chat, the only writer of its `desktop_chats` row.
// Host-internal: nothing here is reachable over IPC or SSH. Off until the cutover (HostDeps.chatRooms).
// See .memory/project-chat-rooms.md.

/** How long streamed output may wait for its save. */
export const THREAD_SAVE_MS = 1000;

/** An async operation a room is waiting on, answered once through `ChatRoomStore.settle`. */
export interface RoomOp { chatId: string; incarnation: string; opId: string }

export type RoomRefusal = "unreadable" | "readOnly" | "closed" | "stale";
/** `changed: false` = nothing to do (a duplicate, a stale card tap). `effects` = IO for the caller to run once. */
export type RoomApply = { ok: true; changed: boolean; effects: readonly TranscriptEffect[] } | { ok: false; refused: RoomRefusal };

export interface ChatRoomDeps {
  dbFile: string;
  /** This process's id in the scheduler lease: the owner epoch every write is checked against. */
  leaseHolder: () => string;
  now?: () => Date;
}

interface RoomInit { title: string; noteSlug: string | null; state: TranscriptState; stored: boolean; unreadable: boolean; readOnly: boolean }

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
  /** Goes up by one with each transition that changed something. */
  rev = 0;
  state: TranscriptState;
  title: string;
  updatedAt: string | undefined;
  readonly noteSlug: string | null;
  /** The saved row can't be read: shown as such, never changed and never written. */
  readonly unreadable: boolean;
  /** Another process owns this data dir now. What isn't saved stays readable here. */
  readOnly: boolean;
  dirty = false;
  /** Why the last save failed; the next change, `flush` or eviction tries again. */
  saveError: string | undefined;
  closed = false;
  private stored: boolean;
  private savedJson: string;
  private savedKeys: Set<string>;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly ops = new Set<string>();

  constructor(readonly chatId: string, init: RoomInit, private readonly deps: ChatRoomDeps, private readonly onClosed: () => void) {
    this.title = init.title;
    this.noteSlug = init.noteSlug;
    this.state = init.state;
    this.stored = init.stored;
    this.unreadable = init.unreadable;
    this.readOnly = init.readOnly;
    // The baseline is what opening shows, recovered cards included: only a real change makes a write.
    const saved = normalizeForSave(init.state.items);
    this.savedJson = JSON.stringify(saved);
    this.savedKeys = conversationKeys(saved);
  }

  apply(action: TranscriptAction): RoomApply {
    const refused = this.closed ? "closed" : this.unreadable ? "unreadable" : this.readOnly ? "readOnly" : undefined;
    if (refused) return { ok: false, refused };
    const { state, effects = [] } = reduceTranscript(this.state, action);
    // A queued message is in no item yet, so its retry after it was sent needs its own check (Bean's leg of a
    // fan-out shares its row's id on purpose).
    const resent = action.type === "bean" && action.step === "enqueueTyped" && !action.message.coRecipients
      && this.state.items.some((it) => it.id === action.message.id);
    if (state === this.state || resent || repeatsId(this.state, state)) return { ok: true, changed: false, effects: [] };
    const itemsChanged = state.items !== this.state.items; // the queue is never saved
    this.state = state;
    this.rev++;
    if (itemsChanged) {
      this.dirty = true;
      if (coalesced(action)) this.timer ??= setTimeout(() => this.flush(), THREAD_SAVE_MS);
      else this.flush();
    }
    return { ok: true, changed: true, effects };
  }

  /** Marks async work begun for this room. It holds off eviction until `ChatRoomStore.settle` answers it. */
  startOp(): RoomOp {
    const opId = randomUUID();
    this.ops.add(opId);
    return { chatId: this.chatId, incarnation: this.incarnation, opId };
  }

  /** Takes an op back, once. */
  endOp(op: RoomOp): boolean {
    return op.incarnation === this.incarnation && this.ops.delete(op.opId);
  }

  /** Work is under way, or a message waits its turn (a queued one is never saved). */
  get busy(): boolean {
    return this.ops.size > 0 || this.state.queue.length > 0;
  }

  /** Saves what isn't saved yet. True = nothing is left unsaved (also when the row is gone: the room closes instead). */
  flush(): boolean {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.dirty || this.closed) return true;
    if (this.readOnly) return false;
    const { dbFile, leaseHolder } = this.deps;
    const at = this.deps.now?.() ?? new Date();
    try {
      const items = normalizeForSave(this.state.items);
      const itemsJson = JSON.stringify(items);
      if (itemsJson !== this.savedJson) {
        const keys = conversationKeys(items);
        const touch = [...keys].some((k) => !this.savedKeys.has(k)); // only conversation moves a chat up the sidebar
        const chat = { id: this.chatId, title: this.title, itemsJson, noteSlug: this.noteSlug };
        const write = withSchedulerLease(dbFile, leaseHolder(), () =>
          (this.stored ? updateDesktopChat(dbFile, chat, at, touch) : { updated: true, ...createDesktopChat(dbFile, chat, at) }));
        if (!write.held) {
          this.readOnly = true;
          return false;
        }
        if (!write.value.updated) { // deleted, or gone off the record: never brought back
          this.close();
          return true;
        }
        this.stored = true;
        this.title = write.value.title ?? this.title;
        this.updatedAt = write.value.updatedAt;
        this.savedJson = itemsJson;
        this.savedKeys = keys;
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

  /** Ends this incarnation: later actions and answers are refused, nothing more is written. */
  close(): void {
    if (this.closed) return;
    clearTimeout(this.timer);
    this.closed = true;
    this.dirty = false;
    this.ops.clear();
    this.onClosed();
  }
}

export class ChatRoomStore {
  private readonly rooms = new Map<string, ChatRoom>();
  /** Terminal, like the host's own loss: the lease row can still name this process when its renewals kept failing. */
  private lost = false;

  constructor(private readonly deps: ChatRoomDeps) {}

  private owned(): boolean {
    return !this.lost && ownsSchedulerLease(this.deps.dbFile, this.deps.leaseHolder());
  }

  /** The chat's room, opened from its saved row if it isn't open. Undefined = no such chat; Home always has one. */
  open(chatId: string): ChatRoom | undefined {
    const owned = this.owned();
    const open = this.rooms.get(chatId);
    // One opened while another process owned the data dir may be out of date by now: read it again.
    if (open && !(owned && open.readOnly && !open.dirty)) return open;
    open?.close();
    const row = getDesktopChat(this.deps.dbFile, chatId);
    if (!row && chatId !== HOME_THREAD_ID) return undefined;
    const saved = row ? hydrateTranscript(row.itemsJson, randomUUID) : { ok: true as const, items: [] };
    return this.add(chatId, {
      title: row?.title ?? DEFAULT_PERSONA.name, noteSlug: row?.noteSlug ?? null, stored: row !== undefined,
      state: { items: saved.ok ? saved.items : [], queue: [] }, unreadable: !saved.ok, readOnly: !owned,
    });
  }

  /** A new chat's room; its row is created by its first save. */
  create(chatId: string, chat: { title: string; noteSlug?: string | null }): ChatRoom {
    if (this.rooms.has(chatId) || getDesktopChat(this.deps.dbFile, chatId)) throw new Error("that chat already exists");
    return this.add(chatId, {
      title: chat.title, noteSlug: chat.noteSlug ?? null, stored: false, state: { items: [], queue: [] }, unreadable: false,
      readOnly: !this.owned(),
    });
  }

  private add(chatId: string, init: RoomInit): ChatRoom {
    const room: ChatRoom = new ChatRoom(chatId, init, this.deps, () => {
      if (this.rooms.get(chatId) === room) this.rooms.delete(chatId);
    });
    this.rooms.set(chatId, room);
    return room;
  }

  /** The answer to async work: applied once, and only to the room (this very opening of it) that started it. No
   * `action` = the work ended with nothing to say. */
  settle(op: RoomOp, action?: TranscriptAction): RoomApply {
    const room = this.rooms.get(op.chatId);
    if (!room?.endOp(op)) return { ok: false, refused: "stale" };
    return action ? room.apply(action) : { ok: true, changed: false, effects: [] };
  }

  /** Lets a room go. False = it stays: work is under way, or it holds text that couldn't be saved. */
  evict(chatId: string): boolean {
    const room = this.rooms.get(chatId);
    if (!room) return true;
    if (room.busy || !room.flush()) return false;
    room.close();
    return true;
  }

  /** The open rooms' chats: never pruned (listDesktopChats). */
  activeIds(): ReadonlySet<string> {
    return new Set(this.rooms.keys());
  }

  /** This process lost the scheduler lease, for good: every room, open now or later, is read-only and keeps what it shows. */
  leaseLost(): void {
    this.lost = true;
    for (const room of this.rooms.values()) room.readOnly = true;
  }

  /** The host quits: last saves, while the lease is still held. */
  closeAll(): void {
    for (const room of [...this.rooms.values()]) {
      room.flush();
      room.close();
    }
  }
}
