import { COORDINATION_CHANGED, type CardOutcome, type ChatItem, type CoordinationAnswer, type CoordinationCard, type ImageAttachment, type Note, type NoteDraft, type ProposedNote, type StatusRow, type TranscriptAction } from "@bean/core";
import { OTHER_CHAT, ROOM_GONE, type ChatRoom, type ChatRoomStore } from "./chat-rooms.js";
import { argsOk, roomCardGuard, type RoomCard, type RoomCardReply } from "./contract.js";
import type { SendResult } from "./destinations.js";
import type { RoutineDraftResult } from "./routine-drafts.js";
import { hashOf, saidBy, SENDS_KEPT } from "./room-turns.js";
import type { ClientId } from "./shell-ops.js";

// A confirm card's tap as the core runs it (#1924): the claim is saved before anything happens, so two computers never both
// run one card. The answer says the card is claimed; what came of it is a room change. See .memory/project-chat-rooms.md.

export interface CardRunner {
  /** `stored` = the ids this card's images already got, by position; it fills in the rest. */
  note: (draft: NoteDraft, images: ImageAttachment[], stored: string[]) => Promise<string>;
  /** Every note, the archived ones too. */
  notes: () => Promise<Note[]>;
  skill: (name: string, body: string) => Promise<void>;
  send: (proposalId: string, pick: string, chatId: string, live: () => boolean) => Promise<SendResult>;
  routine: (draftId: string, chatId: string, live: () => boolean) => Promise<RoutineDraftResult>;
  coordination: (id: string, kind: CoordinationCard["kind"], chatId: string) => Promise<CoordinationAnswer>;
}

type Card = Extract<ChatItem, { kind: "note" | "skill" | "send" | "routine" | "coordination" }>;
type Said = (text: string, tone: StatusRow["tone"]) => TranscriptAction;
const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const USED = "That card was already used.";
const STALE = "This note changed since Bean read it — ask again to redraft.";

/** How a card ends. It is offered again only when surely nothing happened; "unknown" = it may have. */
export const cardEnds = (said: Said) => {
  const settled = (id: string, outcome: CardOutcome): TranscriptAction => ({ type: "card", step: "settle", id, outcome });
  const offered = (id: string): TranscriptAction => ({ type: "card", step: "retry", id });
  const failed = (id: string, notice: string): TranscriptAction[] => [settled(id, { kind: "coordination", state: "failed", notice })];
  return {
    noteSaved: (id: string, title: string): TranscriptAction[] => [settled(id, { kind: "note", state: "saved" }), said(`✓ Saved to Notes — "${title}"`, "done")],
    // The save is one transaction.
    noteFailed: (id: string, why: string): TranscriptAction[] => [offered(id), said(why.includes("changed since Bean read it") ? STALE : `Couldn't save the note: ${why}`, "error")],
    noteGone: (id: string, text: string): TranscriptAction[] => [offered(id), said(text, "error")],
    skillSaved: (id: string, name: string): TranscriptAction[] => [settled(id, { kind: "skill", state: "saved" }), said(`✓ Saved skill — "${name}"`, "done")],
    // The file is written in place, so a failed write may have left some of it.
    skillFailed: (id: string, why: string): TranscriptAction[] =>
      [why.startsWith("invalid skill name") ? offered(id) : settled(id, { kind: "skill", state: "unknown" }), said(`Couldn't save the skill: ${why}`, "error")],
    sent: (id: string, r: SendResult): TranscriptAction[] => (r.ok ? [settled(id, { kind: "send", state: "sent" }), said(`Queued → ${r.label}`, "done")]
      : [offered(id), said(`Couldn't send: ${r.error}`, "error")]),
    // The queue's file is written in place too.
    sendFailed: (id: string, why: string): TranscriptAction[] => [settled(id, { kind: "send", state: "unknown" }), said(`Couldn't send: ${why}`, "error")],
    routineSaved: (id: string, r: RoutineDraftResult): TranscriptAction[] => (r.ok ? [settled(id, { kind: "routine", state: "saved" }), said(`Saved sprout "${r.name}" — it's on.`, "done")]
      : r.partial ? [settled(id, { kind: "routine", state: "unknown" }), said(r.error, "error")] : [offered(id), said(`Couldn't save the sprout: ${r.error}`, "error")]),
    routineFailed: (id: string, why: string): TranscriptAction[] => [offered(id), said(`Couldn't save the sprout: ${why}`, "error")],
    // Its store used the card up, whatever the answer.
    coordinated: (id: string, r: CoordinationAnswer): TranscriptAction[] => ("done" in r ? [settled(id, { kind: "coordination", state: "done" })]
      : "changed" in r ? [{ type: "card", step: "retry", id, changed: { id: r.changed.id, card: r.changed, notice: COORDINATION_CHANGED } }] : failed(id, r.problem)),
    coordinationFailed: failed,
  };
};

/** What the card confirms can't be read from the request: only a card's own fields can be edited, only a note takes options. */
const problemWith = (it: Card, { edits, asNew, includeImages }: RoomCard): string | undefined => {
  if ((edits && edits.kind !== it.kind) || (it.kind !== "note" && (asNew !== undefined || includeImages !== undefined))) return "That isn't something this card takes.";
  if (it.kind === "send") {
    const pick = edits?.kind === "send" ? edits.pick : it.card.pick;
    return pick === undefined ? "Pick a destination first." : it.card.options.some((o) => o.id === pick) ? undefined : "That destination wasn't on this card.";
  }
  if (it.kind === "routine") return it.card.problem;
  if (it.kind === "note" && includeImages && !it.images?.length) return "This note's images aren't here any more. Save it without them.";
  return undefined;
};

const attachment = (url: string): ImageAttachment[] => {
  const at = url.indexOf(";base64,");
  return url.startsWith("data:") && at > 0 ? [{ mimeType: url.slice(5, at), data: url.slice(at + 8) }] : [];
};

export function createRoomCards(deps: {
  rooms: ChatRoomStore;
  runner?: CardRunner;
  /** Why nothing new can start now (a core update), or undefined. */
  refuse: () => string | undefined;
  /** The chat `k` works in, or views. */
  chatOf: (k: string) => string | undefined;
  said: Said;
  /** Runs a claimed card's work: it holds the room before the first await, and `end` or `failed` say what became of it. */
  work: <T>(room: ChatRoom, run: () => Promise<T>, end: (r: T) => TranscriptAction[], failed: (why: string) => TranscriptAction[]) => Promise<T>;
}) {
  const { rooms } = deps;
  const ends = cardEnds(deps.said);
  const answered = new WeakMap<ChatRoom, Map<string, { hash: string; reply: RoomCardReply }>>();
  /** Image ids stored for a note card whose save failed, so its next try stores none twice. */
  const stored = new WeakMap<ChatRoom, Map<string, string[]>>();

  const saveNote = async (runner: CardRunner, room: ChatRoom, id: string, note: ProposedNote, images: ImageAttachment[], asNew: boolean): Promise<TranscriptAction[]> => {
    const kept = stored.get(room) ?? new Map<string, string[]>();
    stored.set(room, kept);
    const ids = kept.get(id) ?? [];
    kept.set(id, ids);
    const slug = asNew ? undefined : note.slug;
    try {
      await runner.note({
        title: note.title, body: note.body, project: note.project, source: "chat", slug,
        // A note Bean read this turn: refuse the save if it changed since (#1428).
        ...(slug !== undefined && note.baseVersion !== undefined ? { expectedVersion: note.baseVersion } : {}),
      }, images, ids);
      kept.delete(id);
      return ends.noteSaved(id, note.title);
    } catch (err) {
      const now = slug === undefined ? undefined : await runner.notes().catch(() => undefined);
      const was = now?.find((n) => n.slug === slug);
      if (!now || (was && !was.archivedAt)) return ends.noteFailed(id, errorText(err));
      // The note is gone: this chat isn't about it any more.
      if (room.noteSlug === slug) room.setNote(null);
      return ends.noteGone(id, was ? `"${was.title}" is archived — restore it in Notes, or use Save as new note.` : `"${note.title}" was deleted — use Save as new note.`);
    }
  };

  /** Does what the claimed card says. */
  const run = (runner: CardRunner, room: ChatRoom, it: Card, req: RoomCard): Promise<unknown> => {
    const { id } = it;
    const live = (): boolean => rooms.peek(room.chatId) === room;
    switch (it.kind) {
      case "note":
        return deps.work(room, () => saveNote(runner, room, id, it.note, req.includeImages ? (it.images ?? []).flatMap(attachment) : [], req.asNew === true), (done) => done, (why) => ends.noteFailed(id, why));
      case "skill":
        return deps.work(room, () => runner.skill(it.skill.name, it.skill.body), () => ends.skillSaved(id, it.skill.name), (why) => ends.skillFailed(id, why));
      case "send":
        return deps.work(room, () => runner.send(it.card.id, it.card.pick!, room.chatId, live), (r) => ends.sent(id, r), (why) => ends.sendFailed(id, why));
      case "routine":
        return deps.work(room, () => runner.routine(it.card.id, room.chatId, live), (r) => ends.routineSaved(id, r), (why) => ends.routineFailed(id, why));
      case "coordination":
        return deps.work(room, () => runner.coordination(it.card.id, it.card.kind, room.chatId), (r) => ends.coordinated(id, r), (why) => ends.coordinationFailed(id, why));
    }
  };

  /** Synchronous up to the claim, so a second tap finds the card used. */
  const confirm = (client: ClientId, k: string, req: RoomCard): RoomCardReply => {
    const { runner } = deps;
    const room = rooms.open(req.chatId);
    if (!room || !rooms.allows(room, k)) return { accepted: false, reason: ROOM_GONE };
    const no = (reason: string, actedBy?: Card["actedBy"]): RoomCardReply => ({ ...room.cursor, accepted: false, reason, ...(actedBy ? { actedBy } : {}) });
    if ((deps.chatOf(k) ?? req.chatId) !== req.chatId) return no(OTHER_CHAT);
    const kept = answered.get(room) ?? new Map<string, { hash: string; reply: RoomCardReply }>();
    const key = `${client}:${req.clientMsgId}`;
    const hash = hashOf(saidBy(req));
    const before = kept.get(key);
    if (before) return before.hash === hash ? before.reply : no("That request id was already used for something else.");
    const latched = deps.refuse();
    if (latched !== undefined) return no(latched);
    const find = (): ChatItem | undefined => room.state.items.find((x) => x.id === req.cardId);
    const it = find();
    if (!it) return no("That card isn't in this chat any more.");
    // The others have calls of their own: a skill run is a message (`roomSend`).
    if (!runner || (it.kind !== "note" && it.kind !== "skill" && it.kind !== "send" && it.kind !== "routine" && it.kind !== "coordination")) return no("That card can't be confirmed this way.");
    if (it.state !== "pending") return no(USED, it.actedBy);
    const problem = problemWith(it, req);
    if (problem !== undefined) return no(problem);
    const actedBy = rooms.deviceOf(k);
    const claim: TranscriptAction = { type: "card", step: "claim", id: it.id, ...(actedBy ? { actedBy } : {}), ...(req.edits ? { edits: req.edits } : {}) };
    const r = room.ephemeral ? room.apply(claim) : room.commit([claim], () => {});
    if (!r.ok) return r.refused === "closed" ? { accepted: false, reason: ROOM_GONE } : no("This chat couldn't be saved, so nothing ran.");
    if (!r.changed) return no(USED);
    void run(runner, room, find() as Card, req).catch((err: unknown) => console.error("bean: a card's confirm failed", room.chatId, err));
    const reply: RoomCardReply = { ...room.cursor, accepted: true };
    answered.set(room, kept.set(key, { hash, reply }));
    if (kept.size > SENDS_KEPT) kept.delete(kept.keys().next().value!);
    return reply;
  };
  return { confirm };
}
export type RoomCards = ReturnType<typeof createRoomCards>;

/** `roomCard`, as clients call it. `key` = the chat window `client` may act for; it throws for any other. */
export const buildRoomCardHandler = (cards: RoomCards, key: (client: ClientId, mountId: unknown) => string) =>
  (client: ClientId, req: RoomCard): RoomCardReply => {
    if (!argsOk([roomCardGuard], [req])) throw new Error("malformed room request");
    return cards.confirm(client, key(client, req.mountId), req);
  };
