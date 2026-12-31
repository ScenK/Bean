import { createHash, randomUUID } from "node:crypto";
import {
  checkDocuments, checkImageAttachments, continuedTo, isLiveCli, retryRow, userTargets, validQuote,
  type ChatItem, type ChatQuote, type ChatRequest, type ConverseResult, type ImageAttachment, type LiveCli, type PdfAttachment, type QueuedMessage, type QueuedSend, type StatusRow,
} from "@bean/core";
import { ROOM_GONE, type ChatRoom, type ChatRoomStore } from "./chat-rooms.js";
import {
  argsOk, roomDocumentGuard, roomQueueGuard, roomSendGuard, roomStopGuard,
  type RoomDocument, type RoomDocumentReply, type RoomDocumentRequest, type RoomDone, type RoomQueue, type RoomSend, type RoomSendReply, type RoomStop,
} from "./contract.js";
import { jsonBytes, ROOM_PAGE_BYTES, wireQueue } from "./room-wire.js";
import { roomScope, type ClientId, type TurnOrigin } from "./shell-ops.js";

// Bean's turns as the core runs them (#1921): `roomSend` admits a message at once (it runs, or waits its turn in the room's
// queue) and the answer comes as room changes. Everything here is in memory: a queue that outlived the core could send words
// long after they were meant. See .memory/project-chat-rooms.md.

/** The admissions a room keeps, so a client that lost an answer can ask again. */
export const SENDS_KEPT = 256;
/** What one room's waiting messages may hold in memory, as JSON, a new one and the attached document included. */
export const ROOM_RETAINED_BYTES = 80 * 1024 * 1024;

export interface TurnRunner {
  /** Runs Bean's turn in window `k`'s chat (or, with none open, under its `roomScope`), with the chat's linked note. Registers `ctl` before its first await.
   * `origin` = what sent the message; undefined = nobody did (a run's outcome). */
  run: (k: string, req: ChatRequest, ctl: AbortController, noteSlug: string | null, origin?: TurnOrigin) => Promise<ConverseResult>;
  /** Why nothing new can start now (a core update), or undefined. */
  refuse: () => string | undefined;
  cancelTask: (taskId: string) => void;
}

/** What the runner needs of the room adapters it lives in. */
export interface RoomTurnsDeps<Begun> {
  rooms: ChatRoomStore;
  runner?: TurnRunner;
  beanName: () => string;
  newId: () => string;
  at: () => string;
  /** The room `k`'s message goes to, made when the chat is new. Throws why not. */
  enter: (k: string, chatId: string, first: { title: string; noteSlug?: string } & NonNullable<RoomSend["create"]>) => ChatRoom | undefined;
  /** Puts the turn in its room; throws when it can't be taken. */
  begin: (room: ChatRoom, k: string, req: ChatRequest, turn: { id: string; shared: boolean; attached: boolean }) => Begun;
  /** The turn came back, or was lost. */
  end: (room: ChatRoom, begun: Begun, res: ConverseResult) => void;
  lost: (room: ChatRoom, begun: Begun, err: unknown) => void;
  send: (begun: Begun) => ChatRequest;
  /** The chat `k` works in, or views. */
  chatOf: (k: string) => string | undefined;
  /** A window that works in the room, `k` when it still does. */
  mountIn: (room: ChatRoom, k: string) => string | undefined;
  /** `k`'s turn is over: a room nobody uses any more may go. */
  left: (k: string) => void;
}

/** An attached document. One object per file: every message sent with it shares it. `sent` = a turn has shown its chip. */
interface Doc extends RoomDocument { file: PdfAttachment; sent: boolean }
/** A message as admitted: nothing that changes later (another document, a new link) changes it. */
interface Entry {
  id: string; rowId: string; k: string; bytes: number; text: string; source: "typed" | "skill" | "loopback"; settledTask?: string; display?: string; quote?: ChatQuote; images?: ImageAttachment[]; effort?: string;
  coRecipients?: LiveCli[]; bindingGeneration?: string; doc?: Doc; origin?: TurnOrigin;
}
/** How a run ended, for Bean to hear as a turn of its own (#1922). `id` = that turn's row. */
export interface Outcome { id: string; send: QueuedSend }
interface Turns {
  active?: { id: string; rowId: string; ctl: AbortController };
  waiting: Map<string, Entry>;
  doc?: Doc;
  /** Names of the documents this room had, for a refusal. */
  names: Map<string, string>;
  /** Admissions by client and `clientMsgId`; a refusal is never kept, so the same message can be tried again. */
  sent: Map<string, { id: string; hash: string; reply: RoomSendReply }>;
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const SENT = "That message was already sent.";
const TOO_MUCH = "That is too much to send at once. Wait for the messages before it, or send less.";
/** What a request says, the same for one meaning: key order and the ids that name the request don't count. */
export const saidBy = ({ chatId: _c, mountId: _m, clientMsgId: _i, ...said }: { chatId: string; mountId: string; clientMsgId: string }): string => JSON.stringify(said, (_k, v: unknown) =>
  (typeof v === "object" && v !== null && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v));

export const hashOf = (said: string): string => createHash("sha256").update(said).digest("hex");

export function createRoomTurns<Begun>(deps: RoomTurnsDeps<Begun>) {
  const { rooms } = deps;
  const all = new WeakMap<ChatRoom, Turns>();
  /** Documents attached in a chat that has no room yet, by window. */
  const reserved = new Map<string, { chatId: string; doc: Doc }>();
  const turnsOf = (room: ChatRoom): Turns => {
    const s = all.get(room) ?? { waiting: new Map(), names: new Map(), sent: new Map() };
    all.set(room, s);
    return s;
  };
  /** Outcomes Bean hasn't been told, by chat: they outlive its room. `stuck` = the chat can't take a turn now (read-only, moved to Discord, or its thread has another owner). */
  const owed = new Map<string, { outcomes: Outcome[]; stuck: boolean }>();
  /** Chats whose last message came from this computer's own windows, for a turn nobody sent. Not saved: after a restart none did. */
  const askedHere = new Set<string>();
  const answering = (room: ChatRoom): boolean => all.get(room)?.active !== undefined || room.state.items.some((it) => it.kind === "working");
  const busy = (room: ChatRoom): boolean => answering(room) || room.state.queue.some((m) => !m.unsent);

  const pin = (room: ChatRoom, s: Turns, doc: Doc): void => {
    s.doc = doc;
    s.names.set(doc.id, doc.name);
    room.document = { id: doc.id, name: doc.name, size: doc.size };
  };
  /** Document `id` goes, from the messages waiting with it too; one attached since stays. */
  const unpin = (room: ChatRoom, s: Turns, id: string): void => {
    if (s.doc?.id === id) s.doc = room.document = undefined;
    const ids = [...s.waiting.values()].filter((e) => e.doc?.id === id).map((e) => e.id);
    for (const m of ids) s.waiting.set(m, { ...s.waiting.get(m)!, doc: undefined });
    if (ids.length > 0) room.apply({ type: "bean", step: "unpin", ids });
    room.publish();
  };

  /** Nothing waiting goes by itself any more. Words for Bean alone stay as "not sent"; a row live agents answer too says
   * that Bean didn't, with Try again. */
  const unsend = (room: ChatRoom): void => {
    const waiting = room.state.queue.filter((m) => !m.unsent);
    if (waiting.length === 0) return;
    const s = turnsOf(room);
    const mixed = waiting.filter((m) => m.coRecipients?.length);
    room.apply({ type: "bean", step: "dequeue", ids: mixed.map((m) => m.id), unsent: waiting.map((m) => m.id) });
    for (const m of mixed) {
      s.waiting.delete(m.id);
      // Its agents' send hasn't made the row yet, or never will: the words must not go with the queue.
      if (!room.state.items.some((it) => it.id === m.id)) {
        room.apply({ type: "live", step: "appendUserTargets", row: {
          kind: "user", id: m.id, text: m.text, source: "typed", at: deps.at(), ...(m.quote ? { quote: m.quote } : {}),
          ...(m.images?.length ? { images: m.images.map((i) => `data:${i.mimeType};base64,${i.data}`) } : {}),
        } });
      }
      const row: StatusRow = { id: deps.newId(), tone: "error", text: `${deps.beanName()} didn't answer this — the turn before it didn't finish.`, retry: { turn: m.id, ...(m.pdf ? { doc: m.pdf.name } : {}) } };
      room.apply({ type: "bean", step: "strand", turn: m.id, row });
    }
  };

  /** Starts the turn for the room's oldest untold outcome. False = there is none it can take now. */
  const tell = (room: ChatRoom): boolean => {
    const own = owed.get(room.chatId);
    if (!own) return false;
    own.stuck = room.refusal !== undefined || room.ownerChanged || continuedTo(room.state.items) !== undefined;
    if (own.stuck) return false;
    own.outcomes = own.outcomes.filter((o) => !room.state.items.some((it) => it.id === o.id));
    const k = deps.mountIn(room, "") ?? roomScope(room.chatId);
    const o = own.outcomes.shift();
    if (own.outcomes.length === 0) owed.delete(room.chatId);
    if (!o) return false;
    const { text, display, settledTask } = o.send;
    const generation = room.meta.binding?.generation;
    start(room, turnsOf(room), {
      id: o.id, rowId: o.id, k, bytes: 0, text, source: "loopback", ...(display ? { display } : {}), ...(settledTask ? { settledTask } : {}), ...(generation ? { bindingGeneration: generation } : {}),
    });
    return true;
  };

  /** The room's next turn, when Bean is free: an outcome before a message. During a core update everything waits (`resume`). */
  const next = (room: ChatRoom): void => {
    if (room.closed || !deps.runner || answering(room) || deps.runner.refuse() !== undefined || tell(room)) return;
    const first = room.state.queue.find((m) => !m.unsent);
    if (!first) return;
    const s = turnsOf(room);
    const e = s.waiting.get(first.id);
    if (!e) { unsend(room); return; }
    const k = deps.mountIn(room, e.k) ?? roomScope(room.chatId); // its window may have closed
    if (!room.apply({ type: "bean", step: "dequeue", ids: [e.id] }).ok) return;
    s.waiting.delete(e.id);
    start(room, s, { ...e, k });
  };
  /** A turn of the room ended: messages go on only after one that went well, outcomes always. */
  const settled = (room: ChatRoom, ok: boolean): void => {
    if (room.closed) return;
    if (!ok) unsend(room);
    next(room);
  };

  /** Goes on with a chat, open or not, once whatever is changing it is done. */
  const wake = (chatId: string): void => {
    const room = rooms.peek(chatId);
    if (!owed.has(chatId) && !room?.state.queue.some((m) => !m.unsent)) return;
    setImmediate(() => {
      try {
        const now = rooms.open(chatId);
        if (now) next(now);
        else owed.delete(chatId); // the chat is gone
      } catch (err) {
        console.error("bean: going on with a chat failed", chatId, err);
      }
      deps.left(roomScope(chatId));
    });
  };
  const owe = (chatId: string, o: Outcome): void => {
    const own = owed.get(chatId) ?? { outcomes: [], stuck: false };
    if (!own.outcomes.some((x) => x.id === o.id)) own.outcomes.push(o);
    owed.set(chatId, own);
    wake(chatId);
  };

  const start = (room: ChatRoom, s: Turns, e: Entry): void => {
    // Before anything runs, so a Stop always finds it.
    const active = { id: e.id, rowId: e.rowId, ctl: new AbortController() };
    const attached = e.doc !== undefined && !e.doc.sent;
    s.active = active;
    room.turn = { id: e.id, rowId: e.rowId };
    let begun: Begun;
    try {
      begun = deps.begin(room, e.k, {
        history: [], message: e.text, source: e.source, turnId: e.rowId, chatId: room.chatId, ...(e.settledTask ? { settledTask: e.settledTask } : {}), ...(e.display ? { display: e.display } : {}), ...(e.quote ? { quote: e.quote } : {}),
        ...(e.images?.length ? { images: e.images } : {}), ...(e.effort ? { effort: e.effort } : {}), ...(e.coRecipients?.length ? { coRecipients: e.coRecipients } : {}),
        ...(e.bindingGeneration ? { bindingGeneration: e.bindingGeneration } : {}), ...(e.doc ? { documents: [e.doc.file] } : {}),
      }, { id: e.rowId, shared: room.state.items.some((it) => it.id === e.rowId), attached });
    } catch (err) {
      s.active = room.turn = undefined;
      room.publish();
      throw err;
    }
    if (e.doc) e.doc.sent = true;
    const go = async (): Promise<void> => {
      let res: ConverseResult | undefined;
      let lost: unknown;
      try { res = await deps.runner!.run(e.k, deps.send(begun), active.ctl, room.noteSlug, e.origin); } catch (err) { lost = err; }
      s.active = room.turn = undefined;
      if (res) deps.end(room, begun, res);
      else deps.lost(room, begun, lost);
      const failed = res === undefined || (res.error !== undefined && !res.stopped);
      // The file may be what failed or hung: the next message must not sink with it.
      if (!room.closed && e.doc && (failed || (res?.stopped === true && attached))) unpin(room, s, e.doc.id);
      settled(room, !failed && !res?.stopped && !active.ctl.signal.aborted); // a Stop that lost the race still means "don't go on"
      room.publish();
      deps.left(e.k);
    };
    go().catch((err: unknown) => console.error("bean: chat turn failed", room.chatId, err));
  };

  /** What `k`'s next message to Bean brings along. */
  const docFor = (k: string, chatId: string): Doc | undefined => {
    const room = rooms.peek(chatId);
    const held = reserved.get(k);
    return (room && all.get(room)?.doc) ?? (held?.chatId === chatId ? held.doc : undefined);
  };
  /** Why document `id` can't go along, or undefined. */
  const docGone = (k: string, chatId: string, id: string): string | undefined => {
    const room = rooms.peek(chatId);
    return docFor(k, chatId)?.id === id ? undefined : `${(room && all.get(room)?.names.get(id)) ?? "That document"} is no longer attached. Drop it again.`;
  };
  /** `origin` = the sender as it was when a request that waited first came in. */
  const send = (client: ClientId, k: string, req: RoomSend, origin: TurnOrigin = rooms.originOf(k)): RoomSendReply => {
    if (!deps.runner) return { refused: "Bean can't answer here." };
    const { chatId, clientMsgId: id, create, cardId, retryRowId } = req;
    const open = rooms.open(chatId);
    if (open && !rooms.allows(open, k)) return { refused: ROOM_GONE };
    const known = open && all.get(open);
    // Every step below is synchronous, so a repeat finds either nothing or the whole admission.
    const key = `${client}:${id}`;
    const said = saidBy(req);
    const hash = hashOf(said);
    const bytes = Buffer.byteLength(said);
    const before = known?.sent.get(key);
    if (before) return before.hash === hash ? before.reply : { refused: "That message was already sent with other words." };
    const latched = deps.runner.refuse();
    if (latched !== undefined) return { refused: latched };
    if (!open && (!create || cardId !== undefined || retryRowId !== undefined)) return { refused: ROOM_GONE };
    if (!req.message.trim()) return { refused: "There is nothing to send." };

    const held = reserved.get(k);
    const doc = docFor(k, chatId);
    const gone = req.documentId === undefined ? undefined : docGone(k, chatId, req.documentId);
    if (gone !== undefined) return { refused: gone };
    const images = req.images?.length ? req.images : undefined;
    try { if (images) checkImageAttachments(images); } catch (err) { return { refused: errorText(err) }; }
    if (retained(known, doc) + bytes > ROOM_RETAINED_BYTES) return { refused: TOO_MUCH };

    const items = open?.state.items ?? [];
    const row = items.find((it) => it.id === id);
    const co = req.coRecipients?.length ? req.coRecipients : undefined;
    if (known?.active?.id === id || known?.active?.rowId === id || open?.state.queue.some((m) => m.id === id) || (row && !liveOnly(row, req.message, co))) return { refused: SENT };
    const card = cardId === undefined ? undefined : items.find((it): it is Extract<ChatItem, { kind: "proposal" }> => it.kind === "proposal" && it.id === cardId);
    if (cardId !== undefined && !card) return { refused: "That card isn't in this chat any more." };
    if (card && card.state !== "pending") return { refused: "That card was already used.", ...(card.actedBy ? { actedBy: card.actedBy } : {}) };
    const waits = open !== undefined && busy(open);
    if (waits && (req.source === "skill" || card || retryRowId !== undefined)) return { refused: `${deps.beanName()} is still answering.` };
    const again = retryRowId === undefined ? undefined : retryRow(items);
    if (retryRowId !== undefined && (again?.row.id !== retryRowId || again.row.retry.edit || again.turn.text !== req.message || row)) return { refused: "That can't be tried again any more." };
    if (again?.turn.images?.length && !images) return { refused: "This message's images aren't in this window. Send it again with them." };

    let room: ChatRoom | undefined;
    try { room = deps.enter(k, chatId, { title: req.display ?? req.message, ...create }); } catch (err) { return { refused: errorText(err) }; }
    if (!room) return { refused: ROOM_GONE };
    // Its agents' send made the chat first, and that one names no note.
    if (create?.noteSlug && row && room.noteSlug === null && items.every((it) => it.kind !== "user" || it === row)) room.setNote(create.noteSlug);
    const s = turnsOf(room);
    if (doc && !s.doc) pin(room, s, doc);
    if (card) {
      const claim = { type: "card" as const, step: "claim" as const, id: card.id, ...actor(k) };
      const r = room.ephemeral ? room.apply(claim) : room.commit([claim], () => {});
      if (!r.ok || !r.changed) return { refused: r.ok ? "That card was already used." : "This chat couldn't be saved, so nothing ran." };
      room.apply({ type: "appendSystem", row: { id: deps.newId(), text: "Running here…", tone: "done" } });
    }
    // The agents of a shared row have it: only Bean's turn runs again on it.
    const others = again ? userTargets(again.turn).filter(isLiveCli) : [];
    // An outcome turn keeps its row too: its words aren't the user's, and its id says the run was told.
    const outcome = again?.turn.source === "loopback";
    const keepTurn = others.length > 0 || outcome;
    if (again) room.apply({ type: "bean", step: "retry", id: again.row.id, keepTurn });
    const quote = validQuote(req.quote) ?? again?.turn.quote;
    const to = again ? others : co;
    const generation = req.bindingGeneration ?? room.meta.binding?.generation;
    const e: Entry = {
      id, rowId: again && keepTurn ? again.turn.id : id, k, origin, bytes, text: req.message, source: outcome ? "loopback" : req.source, ...(req.display ? { display: req.display } : {}), ...(quote ? { quote } : {}),
      ...(images ? { images } : {}), ...(req.effort ? { effort: req.effort } : {}), ...(to?.length ? { coRecipients: to } : {}), ...(generation ? { bindingGeneration: generation } : {}), ...(doc ? { doc } : {}),
    };
    if (waits && jsonBytes(wireQueue([...room.state.queue, queued(e)])) > ROOM_PAGE_BYTES) return { refused: TOO_MUCH };
    try {
      if (waits) enqueue(room, s, e);
      else start(room, s, e);
    } catch (err) {
      return { refused: errorText(err) };
    }
    if (origin.remote) askedHere.delete(chatId); else askedHere.add(chatId);
    if (held?.chatId === chatId) reserved.delete(k);
    const reply: RoomSendReply = { ...room.cursor, state: waits ? "queued" : "running" };
    s.sent.set(key, { id, hash, reply });
    if (s.sent.size > SENDS_KEPT) { // the oldest one that is over
      const over = [...s.sent].find(([, a]) => a.id !== s.active?.id && !s.waiting.has(a.id));
      if (over) s.sent.delete(over[0]);
    }
    return reply;
  };
  /** A row this message's live agents made first, that Bean hasn't been asked on. */
  const liveOnly = (row: ChatItem, text: string, co: readonly LiveCli[] | undefined): boolean =>
    co !== undefined && row.kind === "user" && row.text.trim() === text.trim() && userTargets(row).every((a) => isLiveCli(a) && co.includes(a));
  const actor = (k: string): { actedBy?: NonNullable<ReturnType<ChatRoomStore["deviceOf"]>> } => {
    const kind = rooms.deviceOf(k);
    return kind ? { actedBy: kind } : {};
  };
  const retained = (s: Turns | undefined, doc: Doc | undefined): number => {
    const docs = new Set([...s?.waiting.values() ?? []].flatMap((e) => (e.doc ? [e.doc] : [])));
    if (doc) docs.add(doc);
    return [...docs].reduce((n, d) => n + d.file.data.length, 0) + [...s?.waiting.values() ?? []].reduce((n, e) => n + e.bytes, 0);
  };
  const queued = (e: Entry): QueuedMessage => ({
    id: e.id, text: e.text, ...(e.images ? { images: e.images } : {}), ...(e.quote ? { quote: e.quote } : {}), ...(e.coRecipients ? { coRecipients: e.coRecipients } : {}),
    ...(e.doc && !e.doc.sent ? { pdf: { name: e.doc.name, size: e.doc.size } } : {}),
  });
  const enqueue = (room: ChatRoom, s: Turns, e: Entry): void => {
    s.waiting.set(e.id, e);
    const r = room.apply({ type: "bean", step: "enqueueTyped", message: queued(e) });
    if (r.ok && r.changed) return;
    s.waiting.delete(e.id);
    throw new Error(r.ok ? SENT : "This chat can't take messages now.");
  };

  const stop = (room: ChatRoom, what: RoomStop): RoomDone => {
    if ("taskId" in what) {
      if (!room.state.items.some((it) => it.kind === "delegate" && it.taskId === what.taskId && it.state === "running")) return { refused: "That run is over." };
      deps.runner?.cancelTask(what.taskId);
      return { ok: true };
    }
    const active = all.get(room)?.active;
    if (active?.id !== what.turnId) return { refused: "That turn is over." };
    room.turn = { id: active.id, rowId: active.rowId, stopping: true };
    active.ctl.abort();
    unsend(room);
    room.publish();
    return { ok: true };
  };

  const queue = (k: string, room: ChatRoom, { id, do: act }: RoomQueue): RoomDone => {
    const s = turnsOf(room);
    const m = room.state.queue.find((q) => q.id === id);
    if (!m) return { refused: s.active?.id === id || room.state.items.some((it) => it.id === id) ? "Already started" : "That message isn't waiting any more." };
    if (act === "cancel") {
      if (!room.apply({ type: "bean", step: "dequeue", ids: [id] }).ok) return { refused: "This chat can't be changed here now." };
      s.waiting.delete(id);
      return { ok: true };
    }
    if (!m.unsent) return { refused: "That message is already waiting." };
    const latched = deps.runner?.refuse();
    if (latched !== undefined) return { refused: latched };
    const e = s.waiting.get(id)!;
    const generation = room.meta.binding?.generation;
    const idle = !busy(room);
    if (!room.apply({ type: "bean", step: "dequeue", ids: [id] }).ok) return { refused: "This chat can't be changed here now." };
    // Still its first sender's message, but another device set it going: this computer's own controls aren't for it (#1977).
    const remote = rooms.originOf(k).remote === true;
    if (remote) askedHere.delete(room.chatId);
    enqueue(room, s, { ...e, k, bindingGeneration: generation, ...(remote && e.origin ? { origin: { ...e.origin, remote } } : {}) });
    if (idle) settled(room, true);
    return { ok: true };
  };

  const document = (k: string, { chatId, pin: file }: RoomDocumentRequest): RoomDocumentReply => {
    const room = rooms.open(chatId);
    if (room && !rooms.allows(room, k)) return { refused: ROOM_GONE };
    if ((deps.chatOf(k) ?? chatId) !== chatId) return { refused: "This window's chat is a different one." };
    if (room?.refusal) return { refused: "This chat can't be changed here now." };
    const s = room && turnsOf(room);
    if (!file) {
      if (room && s?.doc) unpin(room, s, s.doc.id);
      reserved.delete(k);
      return { ok: true };
    }
    let name: string;
    try { name = checkDocuments([file])[0]!.filename; } catch (err) { return { refused: errorText(err) }; }
    const doc: Doc = { id: randomUUID(), name, size: Buffer.byteLength(file.data, "base64"), file: { data: file.data, filename: name }, sent: false };
    if (retained(s, doc) > ROOM_RETAINED_BYTES) return { refused: "Too much is waiting to be sent. Attach it once those messages have gone." };
    if (room && s) { pin(room, s, doc); room.publish(); } else reserved.set(k, { chatId, doc });
    return { ok: true, document: { id: doc.id, name, size: doc.size } };
  };

  return {
    send, stop, queue, document, docGone, unsend, settled, wake, owe,
    owes: (chatId: string, id: string): boolean => owed.get(chatId)?.outcomes.some((o) => o.id === id) === true,
    /** An outcome of the chat goes to Bean as soon as it can. */
    telling: (chatId: string): boolean => owed.get(chatId)?.stuck === false,
    /** The chat is gone, so nothing is owed there. */
    forget: (chatId: string): void => { owed.delete(chatId); askedHere.delete(chatId); },
    askedHere: (chatId: string): boolean => askedHere.has(chatId),
    /** Ends the turn running in an open chat, whichever of its windows it is under. */
    abort: (chatId: string): void => {
      const room = rooms.peek(chatId);
      if (room) all.get(room)?.active?.ctl.abort();
    },
    /** What a restart would lose: messages that wait for Bean, and every outcome Bean is owed, also where the chat can't take one now. */
    waiting: (): string[] => [...[...rooms.activeIds()].flatMap((id) => rooms.peek(id)?.state.queue.filter((m) => !m.unsent).map((m) => m.id) ?? []),
      ...[...owed.values()].flatMap((o) => o.outcomes.map((x) => x.id))],
    /** Turns can start again (a core update that didn't happen, or the scheduler lease came): every chat goes on. */
    resume: (): void => { for (const id of new Set([...owed.keys(), ...rooms.activeIds()])) wake(id); },
    release: (k: string): void => { reserved.delete(k); },
  };
}
export type RoomTurns = Pick<ReturnType<typeof createRoomTurns>, "send" | "stop" | "queue" | "document">;

/** `roomSend`, `roomStop`, `roomQueue`, `roomDocument`, as clients call them. */
export function buildRoomTurnHandlers(rooms: ChatRoomStore, turns: RoomTurns, deps: {
  /** The chat (mount) `client` may act for; throws for any other, and unless `client` is the chat window. */
  key: (client: ClientId, mountId: unknown) => string;
  /** A mount of `client` in that chat, for a call that names none; throws unless `client` is the chat window. */
  mountIn: (client: ClientId, chatId: string) => string | undefined;
}) {
  const check = (ok: boolean): void => { if (!ok) throw new Error("malformed room request"); };
  const inRoom = (client: ClientId, chatId: string, act: (k: string, room: ChatRoom) => RoomDone): RoomDone => {
    const k = deps.mountIn(client, chatId);
    const room = rooms.peek(chatId);
    return k !== undefined && room && rooms.allows(room, k) ? act(k, room) : { refused: ROOM_GONE };
  };
  return {
    send: (client: ClientId, req: RoomSend): RoomSendReply => {
      check(argsOk([roomSendGuard], [req]));
      return turns.send(client, deps.key(client, req.mountId), req);
    },
    stop: (client: ClientId, req: RoomStop): RoomDone => {
      check(argsOk([roomStopGuard], [req]));
      return inRoom(client, req.chatId, (_k, room) => turns.stop(room, req));
    },
    queue: (client: ClientId, req: RoomQueue): RoomDone => {
      check(argsOk([roomQueueGuard], [req]));
      return inRoom(client, req.chatId, (k, room) => turns.queue(k, room, req));
    },
    document: (client: ClientId, req: RoomDocumentRequest): RoomDocumentReply => {
      check(argsOk([roomDocumentGuard], [req]));
      return turns.document(deps.key(client, req.mountId), req);
    },
  };
}
