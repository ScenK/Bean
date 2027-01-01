import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  actionTook, CARD_LEAD, HOME_THREAD_ID, isFeedback, isLiveCli, offeredReactions, reactionRequest, retryRow, userTargets, withReaction,
  type ChatItem, type CoordinationCard, type Memory, type TranscriptAction,
} from "@bean/core";
import type { buildChatReact } from "./chat-react.js";
import { ROOM_GONE, type ChatRoom, type ChatRoomStore, type RoomRefusal } from "./chat-rooms.js";
import { argsOk, roomIntentGuard, type RoomIntent, type RoomIntentReply, type RoomIntentRequest } from "./contract.js";
import type { ClientId } from "./shell-ops.js";

// What a user does to a room that no executor call covers (#1889): one request, `roomIntent`, a closed union. Each becomes
// `room.apply` here; a client never sends an action. Registered as a channel and a remote op from #1890.

/** The answers a room keeps, so a client that lost one can ask again. */
export const INTENT_CACHE = 256;

export interface RoomIntentDeps {
  rooms: ChatRoomStore;
  /** The client a chat is attached to now. */
  holder: (mountId: string) => ClientId | undefined;
  /** 🕶 for the chat of `mountId`; returns why not. */
  incognito: (client: ClientId, mountId: string, on: boolean) => string | undefined;
  /** Ends the follow-ups a chat's delegate card allowed. */
  revokeGrant: (chatId: string) => void;
  cancelChange: (cardId: string, kind: CoordinationCard["kind"], chatId: string) => void;
  react: ReturnType<typeof buildChatReact>;
  /** Home runs on the main conversation's log. */
  mainLogOn: () => boolean;
  deleteMemories: (ids: string[]) => Promise<unknown>;
  restoreMemory: (row: Memory) => Promise<unknown>;
  newId?: () => string;
  now?: () => Date;
}

const REFUSED: Record<RoomRefusal, string> = {
  unreadable: "This chat's saved messages can't be read.", readOnly: "Another Bean may still be running this data directory, so this chat is read-only for now.",
  closed: ROOM_GONE, stale: ROOM_GONE, unsaved: "This chat couldn't be saved.",
};
const NOTHING = "That can't be changed any more.";
const BUSY = "Wait until Bean has answered.";
const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export function buildRoomIntents(deps: RoomIntentDeps) {
  const { rooms } = deps;
  const newId = deps.newId ?? randomUUID;
  const at = (): string => (deps.now?.() ?? new Date()).toISOString();
  type Kept = { intent: RoomIntent; done: Promise<string | undefined> };
  const answered = new WeakMap<ChatRoom, Map<string, Kept>>();

  /** Applies `action`; returns why not. */
  const apply = (room: ChatRoom, action: TranscriptAction): string | undefined => {
    const r = room.apply(action);
    return !r.ok ? REFUSED[r.refused] : r.changed ? undefined : NOTHING;
  };

  const react = async (room: ChatRoom, { target, reaction, removed }: Extract<RoomIntent, { type: "react" }>): Promise<string | undefined> => {
    const it = room.state.items.find((x) => x.id === target);
    const ask = it && reactionRequest(it);
    const toggle = isFeedback(reaction);
    if (!it || !ask || !offeredReactions(it, room.incognito).includes(reaction) || (removed && !toggle)) return "That message doesn't take this reaction.";
    const on = removed !== true;
    const mark = (to: boolean): TranscriptAction => ({ type: "bean", step: "reaction", id: target, name: reaction, on: to });
    if (((it as Parameters<typeof withReaction>[0]).reactions?.includes(reaction) ?? false) === on) return NOTHING;
    if (room.refusal) return REFUSED[room.refusal];
    // Feedback shows at once; an action's mark only once the action took.
    if (toggle) room.apply(mark(on));
    const op = room.startOp();
    try {
      const out = await deps.react(
        { main: room.chatId === HOME_THREAD_ID && deps.mainLogOn(), offRecord: () => room.closed || room.incognito },
        { ...ask, emoji: reaction, ...(on ? {} : { removed: true }) },
      );
      const took = toggle || actionTook(out);
      rooms.settle(op, !toggle && took ? mark(true) : undefined);
      return took ? undefined : "That didn't work.";
    } catch (err) {
      rooms.settle(op, toggle ? mark(!on) : undefined);
      return `That didn't work: ${errorText(err)}`;
    }
  };

  /** Runs what an undo asked for, then says on its row how it went. */
  const undo = async (room: ChatRoom, ask: TranscriptAction, done: TranscriptAction, failed: (why: string) => TranscriptAction): Promise<string | undefined> => {
    const r = room.apply(ask);
    if (!r.ok) return REFUSED[r.refused];
    const effect = r.effects[0];
    if (effect?.type !== "deleteMemories" && effect?.type !== "restoreMemory") return NOTHING;
    const op = room.startOp();
    try {
      await (effect.type === "deleteMemories" ? deps.deleteMemories(effect.saved.map((m) => m.id)) : deps.restoreMemory(effect.row));
      rooms.settle(op, done);
      return undefined;
    } catch (err) {
      const why = /UNIQUE/i.test(errorText(err)) ? "a memory with this id already exists" : errorText(err);
      rooms.settle(op, failed(why));
      return why;
    }
  };

  const dismiss = (room: ChatRoom, mountId: string, it: ChatItem | undefined): string | undefined => {
    if (!it || it.kind === "plan") return NOTHING;
    const actedBy = rooms.deviceOf(mountId);
    const no = apply(room, { type: it.kind === "delegate" || it.kind === "sprout" ? it.kind : "card", step: "dismiss", id: it.id, ...(actedBy ? { actedBy } : {}) });
    if (no !== undefined) return no;
    if (it.kind === "coordination") deps.cancelChange(it.card.id, it.card.kind, room.chatId);
    if (it.kind === "delegate") deps.revokeGrant(room.chatId);
    return undefined;
  };

  /** Returns why it wasn't done, or undefined. */
  const run = async (client: ClientId, mountId: string, room: ChatRoom, intent: RoomIntent): Promise<string | undefined> => {
    switch (intent.type) {
      case "setNote":
        return room.refusal ? REFUSED[room.refusal] : room.setNote(intent.noteSlug) ? undefined : NOTHING;
      case "retrySave":
        if (room.ephemeral) return room.saveError === undefined ? undefined : deps.incognito(client, mountId, true);
        return room.flush() ? undefined : room.saveError ?? REFUSED[room.refusal ?? "unsaved"];
      case "setIncognito":
        return deps.incognito(client, mountId, intent.on);
      case "react":
        return react(room, intent);
      case "cardDismiss":
        return dismiss(room, mountId, room.state.items.find((it) => it.id === intent.cardId));
      case "cardEdit":
        return apply(room, { type: "card", step: "edit", id: intent.cardId, edits: intent.edits });
      case "retryDismiss": {
        if (room.hasInFlightTurn()) return BUSY;
        const hit = retryRow(room.state.items);
        // Edit & resend leaves its turn where it is.
        if (hit?.row.id !== intent.rowId || hit.row.retry.edit) return NOTHING;
        // A row live agents answer too stays: only Bean's turn runs again on it.
        const to = userTargets(hit.turn);
        return apply(room, { type: "bean", step: "retry", id: intent.rowId, keepTurn: to.includes("bean") && to.some(isLiveCli) });
      }
      case "delegateRetry":
        if (room.hasInFlightTurn()) return BUSY;
        return apply(room, { type: "delegate", step: "retry", id: intent.cardId, card: intent.newCardId, lead: { kind: "reply", id: newId(), text: CARD_LEAD, at: at() } });
      case "planCancel":
        return apply(room, { type: "plan", step: "cancel", id: intent.cardId });
      case "memoryUndo": {
        const id = intent.rowId;
        return undo(room, { type: "memory", step: "undo", id }, { type: "memory", step: "undone", id },
          (why) => ({ type: "memory", step: "undoFailed", id, row: { id: newId(), text: `Couldn't undo: ${why}`, tone: "error" } }));
      }
      case "forgotUndo": {
        const id = intent.rowId;
        return undo(room, { type: "forgot", step: "undo", id }, { type: "forgot", step: "restored", id }, (error) => ({ type: "forgot", step: "undoFailed", id, error }));
      }
      case "continuedPointer":
        if (room.ephemeral || room.chatId === HOME_THREAD_ID) return "This chat can't move to Discord.";
        return apply(room, { type: "continued", step: "moved", id: newId(), threadId: intent.conversationId, title: intent.title, partial: intent.partial });
      default: {
        const unknown: never = intent;
        throw new Error(`Unknown room intent: ${JSON.stringify(unknown)}`);
      }
    }
  };

  /** Only for a client that views the room. The same `clientMsgId` again gets the first answer; nothing runs twice. */
  return async (client: ClientId, req: RoomIntentRequest): Promise<RoomIntentReply> => {
    if (!argsOk([roomIntentGuard], [req])) throw new Error("malformed room request");
    const { chatId, incarnation, rev, clientMsgId, intent } = req;
    const room = rooms.peek(chatId);
    const mountId = room?.viewerIds().find((m) => deps.holder(m) === client);
    const no = (reason: string): RoomIntentReply => ({ ...(mountId === undefined ? { chatId, incarnation, rev } : room!.cursor), accepted: false, reason });
    if (!room || mountId === undefined || incarnation !== room.incarnation) return no(ROOM_GONE);
    if (rev > room.rev) return no("This chat changed. Try again.");
    const kept = answered.get(room) ?? new Map<string, Kept>();
    answered.set(room, kept);
    const key = `${client}:${clientMsgId}`;
    const before = kept.get(key);
    if (before && !isDeepStrictEqual(before.intent, intent)) return no("That request id was already used for something else.");
    const done = before?.done ?? run(client, mountId, room, intent).catch((err: unknown) => `That didn't work: ${errorText(err)}`);
    if (!before) {
      kept.set(key, { intent, done });
      if (kept.size > INTENT_CACHE) kept.delete(kept.keys().next().value!);
    }
    const reason = await done;
    return reason === undefined ? { ...room.cursor, accepted: true } : no(reason);
  };
}
