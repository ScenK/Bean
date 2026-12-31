import { randomUUID } from "node:crypto";
import {
  agentDelta, buildDelta, buildHandoff, CARD_LEAD, chatQuoteBlock, cursorOf, executingPlan, HOME_THREAD_ID, isLiveCli, isTextDocument, keyedTurns,
  LIVE_AGENT_NAMES, liveHandoff, mirrorQuote, modelHistory, planCardFor, planEnded, planRows, resumesAfterGap, sproutLoopback,
  userLiveFor, userTargets, validQuote, withReassigned,
  type BindingEndView, type ChatItem, type ChatQuote, type ChatRequest, type ConverseResult, type DelegateUpdate, type LiveCli, type LiveUpdate,
  type LoopbackClaim, type PlanUpdate, type SproutEnd, type SproutRunOnceResult, type StatusRow, type TranscriptAction, type TranscriptEffect, type WatchCheckResult,
} from "@bean/core";
import { threadTitle } from "@bean/core/chat-transcript";
import { argsOk, uuidGuard, type RoomSend, type StagedRef } from "./contract.js";
import type { buildChatThreadHandlers, ReconnectReply } from "./chat.js";
import type { DeskLinkReply } from "./desk-continue.js";
import { OTHER_CHAT, ROOM_GONE, type ChatRoom, type ChatRoomStore } from "./chat-rooms.js";
import type { DelegateEvent } from "./delegate-tasks.js";
import type { LiveResumeResult, LiveSendResult, LiveStartResult } from "./live-tasks.js";
import type { PlanAnswer } from "./plan-tasks.js";
import type { Notices, TurnOver } from "./notices.js";
import { cardEnds, createRoomCards, type CardRunner } from "./room-cards.js";
import { createRoomImages, stagedGone } from "./room-images.js";
import { createRoomRelay } from "./room-relay.js";
import { createRoomTurns, type TurnRunner } from "./room-turns.js";
import { scopedChat, type MountPushKind } from "./shell-ops.js";

// What the host's executors do to a chat's core-owned room (#1886): each call and each event becomes `room.apply`, before
// the caller hears of it. Internal: no channel or remote op takes an action. A request that names no chat, from a window that
// views none, just runs.
// See .memory/project-chat-rooms.md.

/** Which chat's card a tap is on. */
export interface RoomRef { chatId?: string; cardId?: string }
/** A first message's word on its new chat: off the record now, or once (switched off again: still never saved). A chat with a room knows itself. */
export interface OffRecord { incognito?: boolean; notSaved?: boolean }
/** A message to a live agent, as its chat shows it. Sends to several agents name one `userRowId`: one row, one delivery each. */
export interface LiveRef extends RoomRef, OffRecord {
  userRowId?: string;
  /** The words as typed; absent = the text the agent gets. */
  row?: { text: string; display?: string; quote?: ChatQuote; skill?: boolean };
  spinOff?: ChatRequest["spinOff"];
  /** Whose reply "Let them talk" passes on with this send: it has no user row. */
  relayed?: LiveCli;
  /** The images its user's own words name (room-images.ts): the agent gets their paths. */
  staged?: StagedRef[];
}

export interface RoomAdapterDeps {
  rooms: ChatRoomStore;
  threads: Pick<ReturnType<typeof buildChatThreadHandlers>, "bind" | "offRecord" | "logOf" | "holdersOf" | "logged">;
  isIncognito: (mountId: string) => boolean;
  /** Switches a mount's own 🕶: what runs in it follows. On also means its chat is never saved again. */
  setIncognito: (mountId: string, on: boolean) => void;
  /** The chat went off the record: nothing of it is remembered. */
  forget?: (chatId: string) => void;
  /** Asks for every sprout result still owed again (`deliverSprout`). */
  redeliver?: () => void;
  /** Every open chat re-reads its Discord link. */
  relink?: () => void;
  /** Runs the turns `roomSend` admits (#1921). Absent = it refuses. */
  runner?: TurnRunner;
  /** Does what `roomCard` confirms (#1924). Absent = it refuses. */
  cards?: CardRunner;
  /** The agent sessions a chat has now, one that still starts included (live-tasks.ts `openIn`); whoever changes one calls `syncLives`. */
  livesIn?: (chatId: string) => OpenSession[];
  /** Sends to a chat's open session, whichever window has it: what "Let them talk" passes on. */
  relaySend?: (chatId: string, sessionId: string, text: string, delta: unknown) => LiveSendResult;
  /** Hears of what ended here or waits for the user, once and live: never of what a chat opened again shows (#1979). */
  notices?: Pick<Notices, "turnOver" | "agentWaits">;
  beanName: () => string;
  newId?: () => string;
  now?: () => Date;
}

/** One agent session in a chat. `key` marks the messages waiting for it; a batch = what one send hands over with it. */
interface Live {
  /** `incarnation` = the opening of the room that let it in: nothing it does later touches another one. */
  chatId: string; incarnation: string; key: string; agent?: LiveCli; project: string; rows: string[]; turns: number;
  /** Its CLI session: the one it reported, else the one it reopened. */
  cli?: string; receipt?: Extract<LiveUpdate, { type: "session" }>["receipt"];
  batches: { ids: string[]; consumed: boolean; rowless?: true }[];
  /** A reopened CLI session: nothing it was sent counts until it reports itself (`receipt`). */
  reopened?: true;
  /** By row, what keeps a message for its Retry should it never report itself (`ifNeverOpened`). */
  keeps?: Map<string, () => void>;
  /** Its `started` came: from here on only its `ended` lets it go. */
  started?: true;
}
/** A session as the host's registry has it. `reopened` = it still has to report the CLI session it reopened (`cli`). */
export interface OpenSession { sessionId: string; agent: LiveCli; project: string; turns: number; started: boolean; cli?: string; receipt?: Live["receipt"]; reopened?: true }
type Card<K extends ChatItem["kind"]> = Extract<ChatItem, { kind: K }>;

/** What the run log keeps of a first message (live-tasks.ts refuses a longer label). */
const LABEL_MAX = 2000;
/** The one-shot loopback claims kept. */
const CLAIMS_MAX = 1000;
/** The id of the row a run's outcome turn gets: the same however often the run is told, so a saved one is never sent again. */
const OUTCOME = "outcome:";
const outcomeRow = (runId: string): string => `${OUTCOME}${runId}`;
const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const privacy = (r: OffRecord): OffRecord => ({ incognito: r.incognito === true, notSaved: r.notSaved === true });
const plural = (n: number, one: string): string => `${n} ${one}${n === 1 ? "" : "s"}`;

export function createRoomAdapters(deps: RoomAdapterDeps) {
  const { rooms, threads } = deps;
  const newId = deps.newId ?? randomUUID;
  const at = (): string => (deps.now?.() ?? new Date()).toISOString();
  /** The chat each window's mount works in; dropped at release. */
  const chats = new Map<string, string>();
  /** The chat of a running delegate: its events outlive the mount. */
  const owners = new Map<string, string>();
  const claims = new Set<string>();
  const earlyDelegate = new Map<string, DelegateUpdate[]>();
  /** Sprout runs whose result a chat still has to be told, by chat. */
  const owedJobs = new Map<string, Set<string>>();
  let rechecking = false;
  const starting: Live[] = [];
  const lives = new Map<string, Live>();
  const planKeys = new Map<string, string>();
  /** The CLI sessions that wouldn't reopen, by room: an agent asked again starts fresh. */
  const rejected = new WeakMap<ChatRoom, Set<string>>();
  const rejectedReceipts = (room: ChatRoom): Set<string> => {
    const known = rejected.get(room) ?? new Set<string>();
    rejected.set(room, known);
    return known;
  };
  /** Task chats spun off Home whose first message isn't accepted yet: chat → its title. */
  const spun = new Map<string, string>();

  const status = (room: ChatRoom, text: string, tone: StatusRow["tone"], rest: Partial<StatusRow> = {}): void =>
    void room.apply({ type: "appendSystem", row: { id: newId(), text, tone, ...rest } });
  const cardIn = <K extends ChatItem["kind"]>(room: ChatRoom, kind: K, pred: (it: Card<K>) => boolean): Card<K> | undefined =>
    room.state.items.find((it): it is Card<K> => it.kind === kind && pred(it as Card<K>));

  /** An off-the-record room's mount is off the record too: what it runs, stages or sends goes by its own 🕶. */
  const syncPrivate = (k: string, room: ChatRoom): void => {
    if (!room.ephemeral || (deps.isIncognito(k) === room.incognito && threads.offRecord(k))) return;
    deps.setIncognito(k, true);
    if (!room.incognito) deps.setIncognito(k, false); // off again, but still never saved
  };
  const bind = (k: string, room: ChatRoom): void => {
    const was = chats.get(k) ?? rooms.viewedBy(k)?.chatId;
    if (was !== undefined && was !== room.chatId) throw new Error(OTHER_CHAT);
    if (!room.ephemeral) threads.bind(k, room.chatId);
    else syncPrivate(k, room);
    chats.set(k, room.chatId);
  };
  /** The room `k` works in, or views. */
  const roomOf = (k: string): ChatRoom | undefined => {
    const id = chats.get(k);
    if (id !== undefined) {
      const mine = rooms.open(id);
      if (mine && !rooms.allows(mine, k)) throw new Error(ROOM_GONE); // off the record on another computer since
      return mine;
    }
    const room = rooms.viewedBy(k);
    if (room) bind(k, room);
    const scope = scopedChat(k);
    return scope === undefined ? room : rooms.open(scope);
  };
  const chatOf = (k: string): string | undefined => chats.get(k) ?? rooms.viewedBy(k)?.chatId ?? scopedChat(k);
  const images = createRoomImages({ rooms, chatOf, isPrivate: (k) => deps.isIncognito(k) || threads.offRecord(k) });
  /** Rooms no window works in any more go once nothing holds them. One with an outcome to tell stays: its chat's task grant goes with it. */
  const sweep = (): void => {
    const used = new Set([...chats].flatMap(([k, id]) => {
      const room = rooms.peek(id);
      return room && !rooms.allows(room, k) ? [] : [id];
    }));
    for (const id of rooms.activeIds()) if (!used.has(id) && !turns.telling(id)) rooms.evict(id);
  };
  /** The room a message goes to, made for a chat's first one (off the record: in memory only). */
  const enter = (k: string, chatId: string | undefined, first: OffRecord & { title: string; spinOff?: ChatRequest["spinOff"]; noteSlug?: string }): ChatRoom | undefined => {
    if (chatId === undefined) return roomOf(k);
    if (!argsOk([uuidGuard], [chatId])) throw new Error("chat id must be a UUID");
    const offRecord = first.incognito === true || first.notSaved === true || deps.isIncognito(k) || threads.offRecord(k);
    const open = rooms.open(chatId);
    if (open && !rooms.allows(open, k)) throw new Error(ROOM_GONE);
    if (open && offRecord && !open.ephemeral) throw new Error("This chat is saved, so it can't take an off-the-record message.");
    if (!open && images.reservedByOther(k, chatId)) throw new Error(OTHER_CHAT);
    const title = threadTitle(first.spinOff?.title ?? first.title);
    const room = open ?? rooms.create(chatId, { title, ...(first.noteSlug ? { noteSlug: first.noteSlug } : {}), ...(offRecord ? { owner: rooms.shellOf(k) } : {}) });
    if (!open && offRecord) room.incognito = first.incognito === true || deps.isIncognito(k); // switched off again before its first message
    try {
      bind(k, room);
      if (room.unreadable) throw new Error("This chat's saved messages can't be read.");
      if (room.readOnly) throw new Error("Another Bean may still be running this data directory, so this chat is read-only for now.");
    } catch (err) {
      if (!open) {
        room.close();
        if (chats.get(k) === chatId) chats.delete(k);
      }
      throw err;
    }
    if (!open) images.roomMade(room);
    if (!open && first.spinOff && !offRecord) spun.set(chatId, title);
    const brief = first.spinOff?.brief;
    const row = `${chatId}:brief`; // told once, however often it is sent
    if (typeof brief === "string" && brief.trim() && !room.state.items.some((it) => it.id === row)) {
      room.apply({ type: "appendSystem", row: { id: row, tone: "info", text: "Gathering context…" } });
      room.apply({ type: "bean", step: "summary", id: newId(), row: { id: row, tone: "done", text: `Brought context from your chat with ${deps.beanName()}`, details: [brief] }, brief });
    }
    return room;
  };
  /** Puts a message in its room. False = it is there already. A new chat that can't be saved isn't one. */
  const admit = (room: ChatRoom, action: TranscriptAction): boolean => {
    const r = room.apply(action);
    if (!r.ok) throw new Error("This chat can't take messages now.");
    if (room.saveError !== undefined && !rooms.saved(room)) {
      const why = room.saveError;
      rooms.discard(room);
      throw new Error(`Couldn't save this chat: ${why}`);
    }
    return r.changed;
  };
  /** A first message was accepted: Home points at the task chat spun off it. */
  const accepted = (room: ChatRoom): void => {
    const title = spun.get(room.chatId);
    if (title === undefined) return;
    spun.delete(room.chatId);
    rooms.open(HOME_THREAD_ID)?.apply({ type: "taskLink", id: newId(), threadId: room.chatId, title });
    rooms.evict(HOME_THREAD_ID); // stays when a window views it
  };

  /** One loopback per run, whoever asks first; kept while the host runs, whatever becomes of the room. */
  const claimLoopback = (chatId: string, runId: string): LoopbackClaim => {
    const key = `${chatId}:${runId}`;
    const duplicate = claims.delete(key);
    claims.add(key); // the newest again
    if (claims.size > CLAIMS_MAX) claims.delete(claims.values().next().value!);
    return duplicate ? { claimed: false, duplicate: true } : { claimed: true };
  };

  /** Something in the chat changed that a result owed there may have waited for. Later, so the dispatch's claim is released by
   * then; never called just because a result couldn't be taken, or it would spin. */
  const recheck = (chatId: string): void => {
    if (rechecking || !owedJobs.has(chatId)) return;
    rechecking = true;
    setImmediate(() => {
      rechecking = false;
      deps.redeliver?.();
    });
  };

  /** A card's tap: claimed once, then `run`, then what became of it. */
  const tap = async <T>(room: ChatRoom, claim: TranscriptAction, run: () => Promise<T>, end: (r: T) => TranscriptAction[], failed: (why: string) => TranscriptAction[]): Promise<T> => {
    const r = room.apply(claim);
    if (!r.ok || !r.changed) throw new Error("That card was already used.");
    return work(room, run, end, failed);
  };
  const work = async <T>(room: ChatRoom, run: () => Promise<T>, end: (r: T) => TranscriptAction[], failed: (why: string) => TranscriptAction[]): Promise<T> => {
    const op = room.startOp();
    try {
      const res = await run();
      if (rooms.settle(op).ok) for (const a of end(res)) room.apply(a);
      return res;
    } catch (err) {
      if (rooms.settle(op).ok) for (const a of failed(errorText(err))) room.apply(a);
      throw err;
    } finally {
      recheck(room.chatId); // its run may have ended before the card knew its job
      relay.wake(room); // a plan that didn't start holds nothing up
    }
  };
  const sessionRow = (s: { agent: LiveCli; sessionId: string }, title: string): StatusRow => ({
    id: newId(), tone: "info", text: `${LIVE_AGENT_NAMES[s.agent]} session from #${title}`,
    receipt: { sessionId: s.sessionId, agent: s.agent, label: `${s.agent} · ${s.sessionId.slice(0, 4)}…` },
  });
  const said = (text: string, tone: StatusRow["tone"]): TranscriptAction => ({ type: "appendSystem", row: { id: newId(), text, tone } });
  const ends = cardEnds(said);
  const claim = (id: string): TranscriptAction => ({ type: "card", step: "claim", id });
  /** The card a tap from `shell` is on. */
  const refRoom = (shell: string | undefined, ref: RoomRef | undefined): { room: ChatRoom; id: string } | undefined => {
    if (ref?.chatId === undefined) return undefined;
    const known = rooms.peek(ref.chatId);
    if (known && !rooms.allowsShell(known, shell)) throw new Error(ROOM_GONE); // it may know the card's id from before
    if (ref.cardId === undefined) return undefined;
    const room = rooms.open(ref.chatId);
    if (!room?.state.items.some((it) => it.id === ref.cardId)) throw new Error("That card isn't in this chat any more.");
    return { room, id: ref.cardId };
  };
  const save = async <T>(shell: string | undefined, ref: RoomRef | undefined, kind: "note" | "skill", name: string, run: () => Promise<T>): Promise<T> => {
    const on = refRoom(shell, ref);
    if (!on) return run();
    if (!cardIn(on.room, kind, (it) => it.id === on.id)) throw new Error("That card is for something else.");
    return tap(on.room, claim(on.id), run, () => (kind === "note" ? ends.noteSaved : ends.skillSaved)(on.id, name), (why) => (kind === "note" ? ends.noteFailed : ends.skillFailed)(on.id, why));
  };

  /** Tells the chat how a sprout run ended. True = its outcome turn's row is saved, or the chat can never take it. */
  const tellEnd = (chatId: string, end: SproutEnd, routine: string): boolean => {
    if (!rooms.peek(chatId) && rooms.moved(chatId)) return false;
    const room = rooms.open(chatId);
    if (!room || room.unreadable) {
      console.error(`bean: the result of sprout run ${end.jobId} has no chat to go to: ${room ? "its messages can't be read" : "it is gone"}`);
      return true;
    }
    if (room.readOnly) return false;
    const row = outcomeRow(end.jobId);
    if (room.state.items.some((it) => it.id === row)) return room.flush();
    // A tap on this sprout has no answer yet: the run may be its own.
    if (room.state.items.some((it) => (it.kind === "sprout" || it.kind === "todo") && it.state === "sending" && (it.kind === "sprout" ? it.plan : it.todo).routine === routine)) return false;
    room.apply({ type: "sprout", step: "end", end });
    // The card settled before, and the turn never came (a crash in between): the row says so, not the card.
    if (!turns.owes(chatId, row)) {
      claimLoopback(chatId, end.jobId);
      turns.owe(chatId, { id: row, send: sproutLoopback(routine, end) });
    }
    return false;
  };

  const takeDelegate = (taskId: string): DelegateUpdate[] => {
    const buffered = earlyDelegate.get(taskId) ?? [];
    earlyDelegate.delete(taskId);
    if (buffered.some(delegateOver)) owners.delete(taskId);
    return buffered;
  };
  const delegateOver = (e: DelegateUpdate): boolean => e.type === "done" || e.type === "failed" || e.type === "cancelled";
  const onDelegate = (k: string, e: DelegateUpdate): void => {
    // Its window may be gone before the run starts: `started` names the chat.
    const chatId = owners.get(e.taskId) ?? (e as DelegateEvent).chatId ?? roomOf(k)?.chatId;
    const room = chatId === undefined ? undefined : rooms.open(chatId);
    if (!room) return;
    owners.set(e.taskId, room.chatId);
    const has = (): boolean => cardIn(room, "delegate", (it) => it.taskId === e.taskId) !== undefined;
    const known = has();
    room.apply({ type: "delegate", step: "event", id: newId(), event: e });
    if (!has()) { // its start's answer names the card
      earlyDelegate.set(e.taskId, [...(earlyDelegate.get(e.taskId) ?? []), e]);
      return;
    }
    if (!known) for (const b of takeDelegate(e.taskId)) onDelegate(k, b); // a follow-up's card, just made
    if (delegateOver(e)) owners.delete(e.taskId);
  };

  /** Rows an agent send put in its room before the agents took them (`openRow`), and who hasn't yet. */
  const ahead = new Map<string, Set<LiveCli>>();
  /** Of those, the ones for one agent alone: refused, the send's answer says why, and nothing of it stays in the chat. */
  const alone = new Set<string>();
  const openTo = (room: ChatRoom): [string, Live][] => [...lives].filter(([, l]) => l.incarnation === room.incarnation);
  const relay = createRoomRelay({
    talkers: (room) => openTo(room).flatMap(([, l]) => (l.agent && (l.rows.length > 0 || (l.cli !== undefined && room.state.items.some((it) => it.kind === "user" && userLiveFor(it, l.agent!)?.session === l.cli))) ? [l.agent] : [])),
    pass: (room, to, from, ask) => {
      const [id, l] = openTo(room).find(([, x]) => x.agent === to) ?? [];
      return id === undefined || !l || !deps.relaySend ? { error: "That agent session has ended." } : deliver(room, id, l, to, ask, { relayed: from }, (d, t) => deps.relaySend!(room.chatId, id, t as string, d));
    },
    say: status,
  });
  const showLive = (room: ChatRoom): void => room.setLive([...lives.values()].some((l) => l.incarnation === room.incarnation));
  /** Row `rowId` goes to `agent` too. False = it did before. */
  const address = (room: ChatRoom, rowId: string, l: Pick<Live, "key">, agent: LiveCli, row: NonNullable<LiveRef["row"]>): boolean => {
    const waits = ahead.get(rowId);
    if (waits?.delete(agent)) {
      if (waits.size === 0) ahead.delete(rowId);
      room.apply({ type: "live", step: "pending", row: rowId, agent, key: l.key });
      return true;
    }
    const it = room.state.items.find((x) => x.id === rowId);
    if (!it) {
      const bean = room.state.queue.some((m) => m.id === rowId); // Bean's leg came first and waits
      const quote = validQuote(row.quote);
      return admit(room, { type: "live", step: "appendUserTargets", row: {
        kind: "user", id: rowId, text: row.text, ...(row.display ? { display: row.display } : {}), ...(quote ? { quote } : {}),
        source: row.skill ? "skill" : bean ? "typed" : "live", ...(bean ? { targets: ["bean", agent], beanQueued: true } : { to: agent }), pending: { [agent]: l.key }, at: at(),
      } });
    }
    if (it.kind !== "user" || userTargets(it).includes(agent)) return false;
    for (const s of room.state.items) if (s.kind === "status" && s.deliveryRetry?.rowId === rowId && s.deliveryRetry.agent === agent) room.apply({ type: "live", step: "legRetry", id: s.id });
    admit(room, { type: "live", step: "legAccepted", row: rowId, agent, bean: userTargets(it).includes("bean") });
    room.apply({ type: "live", step: "pending", row: rowId, agent, key: l.key });
    return true;
  };
  /** `agent` never got row `rowId`: it leaves the recipients, or the row goes when it was the only one. */
  const refuse = (room: ChatRoom, rowId: string, agent: LiveCli, why: string): void => {
    const it = room.state.items.find((x) => x.id === rowId);
    const waits = ahead.get(rowId);
    if (waits?.delete(agent) && waits.size === 0) ahead.delete(rowId);
    if (it?.kind !== "user" || !userTargets(it).includes(agent)) return; // told already
    const bean = userTargets(it).includes("bean");
    const all = userTargets(it).every((a) => a === agent);
    if (all && alone.has(rowId)) room.apply({ type: "live", step: "handBack", ids: [rowId] });
    else room.apply({ type: "live", step: "legRefused", row: rowId, agent, bean, all, note: {
      id: newId(), tone: "error", text: `${LIVE_AGENT_NAMES[agent]} didn't get this: ${why.trim().replace(/(?<![.\s])[.\s]+$/, "") || "no details"}`,
      ...(all ? {} : { deliveryRetry: { rowId, agent } }),
    } });
    relay.wake(room); // it waited for that row
    // Nothing was ever said here: not a chat. Bean's own leg may still make it one.
    if (!room.turn && room.state.queue.length === 0 && room.chatId !== HOME_THREAD_ID && room.state.items.every((x) => x.kind === "status" || x.kind === "summary")) rooms.discard(room);
  };
  const stamp = (room: ChatRoom, l: Live, agent: LiveCli, rows: readonly string[]): void => {
    if (l.receipt) room.apply({ type: "live", step: "stamp", rows, agent, stamp: { session: l.receipt.sessionId, project: l.project } });
  };
  const unstart = (l: Live): void => { if (starting.includes(l)) starting.splice(starting.indexOf(l), 1); };

  /** Lets each session of a chat into the room that is open: at its admission, before the host checks anything, or, admitted with
   * no room open (Discord started it), into the first that opens. That one stays its room: a later opening isn't. */
  const syncLives = (chatId: string): void => {
    const open = deps.livesIn?.(chatId) ?? [];
    for (const [id, l] of lives) if (l.chatId === chatId && !l.started && !open.some((o) => o.sessionId === id)) lives.delete(id); // refused
    const room = rooms.peek(chatId);
    if (!room) return;
    for (const { sessionId, started, ...o } of open) {
      if (lives.has(sessionId)) continue;
      // One this host was asked for, or one a plan or Discord opened.
      const asked = started ? undefined : starting.find((x) => x.incarnation === room.incarnation && (x.agent ?? o.agent) === o.agent);
      const l: Live = asked ?? { chatId, incarnation: room.incarnation, key: newId(), rows: [], batches: [], ...o };
      l.agent = o.agent;
      if (started) l.started = true;
      unstart(l);
      lives.set(sessionId, l);
    }
    showLive(room);
    relay.wake(room);
  };

  /** An agent's turn ended. Looked at once what follows it has started: a message that waited, or another agent's answer. */
  const waits = (room: ChatRoom, l: Live, sessionId: string, agent: LiveCli): void => {
    const turn = `${sessionId}:${l.turns}`;
    setImmediate(() => {
      const open = room.meta.live ?? [];
      const talking = room.relay !== undefined && !room.relay.paused && open.some((o) => o.state !== "open");
      if (room.closed || l.batches.length > 0 || talking || open.find((o) => o.sessionId === sessionId)?.state !== "open") return;
      deps.notices?.agentWaits(room.chatId, agent, turn);
    });
  };

  const onLive = (chatId: string, e: LiveUpdate & { mountId?: string; seq?: number }): void => {
    const { mountId: _m, seq: _s, ...event } = e;
    const room = rooms.peek(chatId); // never opens one: what no room hears, a linked chat reads from its thread
    const known = lives.get(e.sessionId);
    if (!room || !known || known.incarnation !== room.incarnation) {
      if (event.type === "ended") lives.delete(e.sessionId);
      return;
    }
    if (event.type === "started") {
      known.started = true;
      known.project = event.scratch ? "" : event.projectPath;
      if (event.waiting) return; // reopened: nothing runs until the first send
    }
    const l = known;
    if (event.type === "consumed") {
      const took = l.batches.filter((x) => !x.consumed).slice(0, event.count);
      for (const b of took) b.consumed = true;
      room.apply({ type: "live", step: "consumed", id: newId(), at: at(), session: e.sessionId, key: l.key, agent: e.agent, count: event.count - took.filter((b) => b.rowless).length });
      return;
    }
    if (event.type === "session") {
      l.receipt = event.receipt;
      delete l.keeps;
      l.cli = event.receipt.sessionId;
      stamp(room, l, e.agent, l.rows);
      return;
    }
    if (event.type === "turn") {
      const planned = executingPlan(room.state.items) !== undefined; // a step's: the plan tells of itself
      room.apply({ type: "live", step: "turnCommit", id: newId(), at: at(), event });
      l.turns += 1;
      // Only a completed turn moves the agent's cursor; an interrupted or failed one's catch-up goes again.
      const ids = l.batches.filter((b) => b.consumed).flatMap((b) => b.ids);
      l.batches = l.batches.filter((b) => !b.consumed);
      if (!event.failed && !event.interrupted) room.apply({ type: "live", step: "cursor", session: e.sessionId, agent: e.agent, ids, ...(l.cli ? { cli: l.cli } : {}) });
      relay.turnEnded(room, e.agent, event.failed || event.interrupted ? "" : event.result);
      if (!event.interrupted && !planned) waits(room, l, e.sessionId, e.agent);
      return;
    }
    if (event.type !== "ended") {
      room.apply({ type: "live", step: "streamEvent", id: newId(), at: at(), event });
      return;
    }
    room.apply({ type: "live", step: "ended", event });
    const name = LIVE_AGENT_NAMES[e.agent];
    const neverOpened = l.reopened && !l.receipt && event.reason === "failed";
    if (neverOpened && l.cli) rejectedReceipts(room).add(l.cli);
    if (neverOpened) { // nobody got these: one only it was asked goes back to the composer, a shared one offers Retry
      const sent = room.state.items.filter((it) => it.kind === "user" && l.rows.includes(it.id));
      const own = sent.filter((it) => it.kind === "user" && userTargets(it).every((a) => a === e.agent)).map((it) => it.id);
      room.apply({ type: "live", step: "handBack", ids: own });
      for (const it of sent) {
        if (own.includes(it.id)) continue;
        l.keeps?.get(it.id)?.();
        refuse(room, it.id, e.agent, event.error ?? "");
      }
    }
    const [text, tone]: [string, StatusRow["tone"]] = neverOpened ? [`${event.error ?? `${name} couldn't reopen that session.`} Send it again to start a fresh ${name} session.`, "error"]
      : event.reason === "failed" ? [`${name} stopped unexpectedly: ${event.error ?? "no details"}.`, "error"]
      : event.reason === "ended" ? [`${name} session ended (idle for 30 min, or it exited). @${e.agent} ${l.receipt ? "picks it up again" : "starts a fresh one with this chat"}.`, "info"]
      : event.by === "discord" ? [`${name} session — Stopped from Discord.`, "info"]
      : [`${name} ended (${plural(l.turns, "turn")})`, "info"];
    status(room, text, tone, { ...(l.receipt ? { receipt: l.receipt } : {}), ...(event.key ? { turnKey: event.key } : {}) });
    room.apply({ type: "live", step: "released", agent: e.agent, key: l.key });
    lives.delete(e.sessionId);
    showLive(room);
    relay.left(room, event.reason);
  };

  const onPlan = (chatId: string, e: PlanUpdate): void => {
    const room = rooms.open(chatId);
    if (!room) return;
    const { items } = room.state;
    // Its first push beats the start's answer.
    const card = planCardFor(items, e) ?? (e.replaces === undefined ? cardIn(room, "plan", (it) => it.state === "starting" && it.planId === undefined) : undefined);
    if (!card) return;
    const { rows, key } = planRows(withReassigned(card, e), e, planKeys.get(e.planId), deps.beanName(), newId);
    if (key !== undefined) planKeys.set(e.planId, key);
    room.apply({ type: "plan", step: "stateEvent", id: card.id, event: e, rows });
    const now = cardIn(room, "plan", (it) => it.id === card.id);
    relay.wake(room);
    if (now && planEnded(now) && !now.run?.continuable) planKeys.delete(e.planId);
  };
  const planCard = (k: string, planId: unknown): { room: ChatRoom; card: Card<"plan"> } | undefined => {
    const room = roomOf(k);
    const card = room && cardIn(room, "plan", (it) => it.planId === planId);
    return room && card ? { room, card } : undefined;
  };

  /** A finished Bean turn, in the order its chat shows it: the reply, its cards, its receipts, then Stop, or a line when there is none of these. */
  const finishTurn = (room: ChatRoom, turn: { id: string; working: string; owners: string[]; doc?: string; attached: boolean; edit: boolean }, res: ConverseResult): void => {
    const failed = res.error !== undefined && !res.stopped;
    const images = res.generatedImages?.map((g) => g.path);
    room.apply({
      type: "bean", step: "reply", id: newId(), working: turn.working, turn: turn.id, owners: turn.owners, ...(res.gapMarker ? { marker: res.gapMarker } : {}), ...(res.summary ? { summary: res.summary } : {}),
      ...(!failed && (res.reply.trim() || images?.length) ? { reply: {
        // The id its copy on the main log is keyed by (chat.ts), so the next delta doesn't log it twice.
        kind: "reply", id: `${turn.id}:reply`, text: res.reply, ...(images?.length ? { agentImages: images } : {}), at: at(), target: `desktop:${turn.id}:reply`,
      } } : {}),
    });
    const last = room.state.items.at(-1)?.id;
    if (failed) room.apply({ type: "bean", step: "failRetry", id: newId(), working: turn.working, turn: turn.id, ...(turn.doc ? { doc: turn.doc } : {}),
      failure: { reply: res.reply, ...(res.actionsRan ? { actionsRan: true } : {}) } });
    const card = { state: "pending" as const };
    const propose = (...cards: (ChatItem | undefined)[]): void => void room.apply({ type: "card", step: "propose", cards: cards.filter((c) => c !== undefined) });
    propose(
      res.proposedRun && { ...card, kind: "proposal", id: newId(), run: res.proposedRun }, res.proposedNote && { ...card, kind: "note", id: newId(), note: res.proposedNote },
      res.proposedSkill && { ...card, kind: "skill", id: newId(), skill: res.proposedSkill }, res.proposedTodo && { ...card, kind: "todo", id: newId(), todo: res.proposedTodo },
    );
    if (res.sproutRun) room.apply({ type: "sprout", step: "propose", id: newId(), plan: res.sproutRun });
    propose(
      res.sendCard && { ...card, kind: "send", id: newId(), card: res.sendCard }, res.coordinationCard && { ...card, kind: "coordination", id: newId(), card: res.coordinationCard },
      res.routineDraft && { ...card, kind: "routine", id: newId(), card: res.routineDraft },
    );
    if (res.continuedDelegate) {
      const { taskId, proposal } = res.continuedDelegate;
      const buffered = takeDelegate(taskId);
      room.apply({ type: "delegate", step: "continued", id: newId(), taskId, proposal, buffered });
    }
    if (res.delegateNotice) status(room, res.delegateNotice, "info");
    if (res.proposedDelegate) room.apply({ type: "delegate", step: "propose", id: newId(), proposal: res.proposedDelegate });
    propose(
      res.proposedLiveSession && { ...card, kind: "offer", id: newId(), offer: res.proposedLiveSession },
      res.proposedPlan && { ...card, kind: "plan", id: newId(), plan: res.proposedPlan.plan },
    );
    for (const m of res.remembered ?? []) status(room, `🧠 Remembered — ${m.text}${m.category ? ` (${m.category})` : ""}`, "done");
    for (const m of res.forgotten ?? []) room.apply({ type: "forgot", step: "saved", id: newId(), row: m });
    if (res.stopped) room.apply({ type: "bean", step: "stop", id: newId(), turn: turn.id, edit: turn.edit, ...(res.actionsRan !== undefined ? { actionsRan: res.actionsRan } : {}),
      ...(turn.doc && turn.attached ? { unpinned: turn.doc } : {}) });
    // Nothing to show for it: say so, or the chat reads as cut off when it opens again (`withUnfinishedTurn`). A continued run's card may
    // have been the last row already.
    if (!res.reply.trim() && !images?.length && !res.continuedDelegate && room.state.items.at(-1)?.id === last) status(room, `${deps.beanName()} finished without writing a reply.`, "info");
  };

  /** Puts a turn in its room, and makes the request Bean gets: with the history the room holds, never the client's. `shared` =
   * a live agent's send made its row. `attached` = the turn that shows the document's chip. */
  const begin = (room: ChatRoom, k: string, req: ChatRequest, { id: turnId, shared, attached }: { id: string; shared: boolean; attached: boolean }, admitted?: () => void) => {
    const time = at();
    const before = room.state.items.filter((it) => it.id !== turnId);
    const quote = validQuote(req.quote);
    const quoted = quote && { role: "user" as const, content: chatQuoteBlock(quote) };
    const { summary, turns, owners: from } = modelHistory(before);
    const log = threads.logOf(k);
    const delta = log && [...keyedTurns(before, log.kind === "bound"), ...(quote && quoted ? [{ key: `${turnId}:quote`, ...quoted, display: mirrorQuote(quote) }] : [])];
    const doc = req.documents?.[0];
    const pdf = doc && attached ? { pdf: { name: doc.filename, size: Buffer.byteLength(doc.data, "base64") } } : {};
    const working = newId();
    admit(room, { type: "bean", step: "working", id: working, text: doc && attached ? `Reading ${doc.filename}…` : "Spinning up", user: shared ? { id: turnId, ...pdf } : {
      kind: "user", id: turnId, text: req.message, ...(req.display ? { display: req.display } : {}), source: req.source ?? "typed", at: time, ...(quote ? { quote } : {}),
      ...(req.images?.length ? { images: req.images.map((i) => `data:${i.mimeType};base64,${i.data}`) } : {}), ...pdf,
    } });
    admitted?.();
    recheck(room.chatId); // an off-the-record chat has no save to say so
    accepted(room);
    const op = room.startOp();
    const { history: _h, summary: _s, delta: _d, gap: _g, incognito: _i, ...rest } = req;
    const send: ChatRequest = {
      ...rest, turnId, history: quoted ? [...turns, quoted] : turns, ...(summary ? { summary } : {}), ...(delta ? { delta } : {}),
      ...(resumesAfterGap(before, time) ? { gap: true } : {}), ...(room.incognito ? { incognito: true } : {}),
    };
    return { op, send, turn: {
      id: turnId, working, owners: quoted ? [...from, turnId] : from, ...(doc ? { doc: doc.filename } : {}), attached, outcome: req.source === "loopback" && turnId.startsWith(OUTCOME),
      edit: (req.source ?? "typed") === "typed" && !shared && !req.coRecipients?.length, // the agents may join the row only after it starts
    } };
  };
  /** Text to an open session, with what the agent missed. */
  const deliver = (room: ChatRoom, sessionId: string, l: Live, agent: LiveCli, text: string, ref: LiveRef | undefined, run: (delta: unknown, text: unknown) => LiveSendResult, unsent?: string): LiveSendResult => {
    const relayed = isLiveCli(ref?.relayed) ? ref.relayed : undefined;
    const rowId = ref?.userRowId ?? newId();
    const { items } = room.state;
    const cursor = cursorOf(items, agent, l.cli);
    const d = agentDelta(items, agent, cursor, new Set([...l.batches.flatMap((b) => b.ids), rowId]));
    const recap = d.lost || (cursor === undefined && l.cli !== undefined && (l.receipt === undefined || l.turns > 0));
    const passed = relayed ? d.items.findLastIndex((h) => h.role === "reply" && h.agent === relayed) : -1;
    if (passed >= 0) d.items.push(...d.items.splice(passed, 1)); // last: the size caps keep the newest
    const batch: Live["batches"][number] = { ids: d.ids, consumed: false, ...(relayed ? { rowless: true } : {}) };
    try {
      if (!relayed && !address(room, rowId, l, agent, ref?.row ?? { text })) return { error: `${LIVE_AGENT_NAMES[agent]} already has that message.` };
    } catch (err) {
      return { error: errorText(err) };
    }
    if (unsent !== undefined) {
      refuse(room, rowId, agent, unsent);
      return { error: unsent };
    }
    l.batches.push(batch); // before the send: an idle agent picks it up inside it
    if (!relayed) l.rows.push(rowId);
    const res = run(d.items.length ? d.items : undefined, text);
    if ("error" in res) {
      l.batches = l.batches.filter((b) => b !== batch);
      l.rows = l.rows.filter((r) => r !== rowId);
      if (!relayed) refuse(room, rowId, agent, res.error);
      return res;
    }
    if (!relayed) {
      stamp(room, l, agent, [rowId]);
      relay.spoke(room);
    }
    const framed = res.caughtUp > 0 ? buildDelta(d.items, text) : undefined;
    const name = LIVE_AGENT_NAMES[agent];
    if (framed) status(room, relayed ? `${LIVE_AGENT_NAMES[relayed]} → ${name}` : recap ? `${name} doesn't know where it left off here — it got a recap of the ${res.caughtUp} most recent message${res.caughtUp === 1 ? "" : "s"}`
      : `Caught up on ${plural(res.caughtUp, "message")} → ${name}${res.truncated ? " (trimmed to fit)" : ""}`, "info", { details: "lines" in framed ? framed.lines : [] });
    const bubble = { type: "live" as const, id: newId(), at: at(), session: sessionId, agent };
    if (!relayed) room.apply({ ...bubble, step: "delivered", row: rowId });
    else if (l.batches.includes(batch)) room.apply({ ...bubble, step: "relay" }); // else its turn is over already
    return res;
  };
  type Begun = ReturnType<typeof begin>;
  const end = (room: ChatRoom, { op, turn }: Begun, res: ConverseResult): void => {
    if (turn.doc && res.error !== undefined && !res.stopped) {
      const why = isTextDocument(turn.doc) ? "it may be too long for this model"
        : "it may have too many pages or be password-protected, or this model doesn't take files";
      res.reply = `${res.reply}\n\nI couldn't read ${turn.doc} — ${why}. I've unpinned it; drop it again to retry.`;
    }
    const before = new Set(room.state.items.map((it) => it.id));
    if (!rooms.settle(op).ok) return;
    finishTurn(room, turn, res);
    over(room, op.opId, turn, { added: room.state.items.filter((it) => !before.has(it.id)), res });
  };
  const over = (room: ChatRoom, op: string, turn: Begun["turn"], how: Pick<TurnOver, "added" | "res">): void =>
    deps.notices?.turnOver(room.chatId, { op, rowId: turn.id, ...(turn.outcome ? { outcomeOf: turn.id.slice(OUTCOME.length) } : {}), ...how });
  const lost = (room: ChatRoom, { op, turn }: Begun, err: unknown): void => {
    const r = rooms.settle(op, { type: "bean", step: "failRetry", id: newId(), working: turn.working, turn: turn.id, failure: { unreachable: `${deps.beanName()} couldn't answer: ${errorText(err)}` }, ...(turn.doc ? { doc: turn.doc } : {}) });
    if (r.ok) over(room, op.opId, turn, { added: [] });
  };
  /** What a delegate card's start does to it. */
  const startCard = (room: ChatRoom, id: string, prompt: string, run: () => Promise<string>): Promise<string> => work(room, run, (taskId) => {
    const buffered = takeDelegate(taskId);
    if (!buffered.some(delegateOver)) owners.set(taskId, room.chatId);
    return [{ type: "delegate", step: "attachTaskId", id, taskId, instruction: prompt, buffered }];
  }, (error) => [{ type: "delegate", step: "startFailed", id, error }]);
  const cards = createRoomCards({ enter, accepted, startCard, lead: () => ({ kind: "reply", id: newId(), text: CARD_LEAD, at: at() }), rooms, refuse: () => deps.runner?.refuse(), chatOf, said, work, ...(deps.cards ? { runner: deps.cards } : {}) });
  const turns = createRoomTurns<Begun>({
    rooms, beanName: deps.beanName, newId, at, enter, begin, end, lost, ...(deps.runner ? { runner: deps.runner } : {}), send: (b) => b.send,
    chatOf,
    mountIn: (room, k) => {
      const mine = [...chats].flatMap(([m, id]) => (id === room.chatId && rooms.allows(room, m) ? [m] : []));
      const m = mine.includes(k) ? k : mine[0] ?? room.viewerIds()[0];
      if (m !== undefined) bind(m, room);
      return m;
    },
    left: (k) => { if (!chats.has(k)) sweep(); },
  });

  return {
    claimLoopback,
    /** Bean's turns as the core runs them (#1921). */
    turns,
    cards,
    images,
    rejectedReceipts,
    /** "Let them talk" (#1947). */
    relay: {
      ...relay,
      /** Stop on a turn in `chatId`: the talk waits for the user. */
      stopped: (chatId: string): void => { const room = rooms.peek(chatId); if (room) relay.pause(room); },
      /** Off in every chat, each with a line that says so. */
      stopAll: (why: string): void => { for (const id of rooms.activeIds()) relay.stop(rooms.peek(id)!, why); },
    },
    /** One row for a message to several (#1945), in its room before any agent is asked: so none of them being refused takes it away from
     * the others. Bean's leg, when there is one, came first. Throws why the chat can't take it. */
    openRow(k: string, chatId: string, rowId: string, agents: readonly LiveCli[], row: NonNullable<LiveRef["row"]>, create: RoomSend["create"]): ChatRoom {
      const room = enter(k, chatId, { title: row.display ?? row.text, ...create });
      if (!room) throw new Error(ROOM_GONE);
      if (agents.length === 1 && !room.state.items.some((it) => it.id === rowId) && !room.state.queue.some((m) => m.id === rowId)) alone.add(rowId);
      for (const agent of agents) address(room, rowId, { key: rowId }, agent, row);
      ahead.set(rowId, new Set(agents));
      return room;
    },
    rowDone: (rowId: string): void => { alone.delete(rowId); },
    /** `agent` won't get row `rowId`; nothing when that was told already. */
    refuseLeg: refuse,
    /** Session `sessionId` took row `rowId`; reopened, it may still fail before it reports itself: `keep` runs then, as the row offers Retry. */
    ifNeverOpened: (sessionId: string, rowId: string, keep: () => void): void => {
      const l = lives.get(sessionId);
      if (l?.reopened && !l.receipt) (l.keeps ??= new Map()).set(rowId, keep);
    },
    /** Bean won't, though agents may have. */
    refuseBean: (room: ChatRoom, rowId: string, why: string): void => status(room, `${deps.beanName()} didn't get this: ${why}`, "error", { deliveryRetry: { rowId, agent: "bean" } }),
    /** Bean's leg goes once more: its Retry is used. */
    retriedBean: (room: ChatRoom, rowId: string): void => {
      for (const s of room.state.items) if (s.kind === "status" && s.deliveryRetry?.rowId === rowId && s.deliveryRetry.agent === "bean") room.apply({ type: "live", step: "legRetry", id: s.id });
    },
    /** Nobody knows whether `agent` has row `rowId`: said so, and never sent again by itself. */
    unknownLeg: (room: ChatRoom, rowId: string, agent: LiveCli, why: string): void => void room.apply({ type: "live", step: "legUnknown", row: rowId, agent, note: {
      id: newId(), tone: "error", text: `Delivery unknown — ${LIVE_AGENT_NAMES[agent]} may not have this message (${why.replace(/\.$/, "")}). Check its reply before sending it again.`,
    } }),
    say: status,
    /** What a change of a room asks for (`ChatRoomDeps.effects`): a run that ended there gets its outcome turn, once. */
    effects: (room: ChatRoom, effects: readonly TranscriptEffect[]): void => {
      for (const e of effects) {
        if (e.type !== "delegateLoopback" && e.type !== "sproutLoopback") continue;
        const runId = e.type === "delegateLoopback" ? e.taskId : e.jobId;
        if (claimLoopback(room.chatId, runId).claimed) turns.owe(room.chatId, { id: outcomeRow(runId), send: e.send });
      }
    },
    /** The chat's row was saved: also after saves that failed. */
    saved: recheck,
    /** A chat-started sprout run ended: settles its card and gives it its outcome turn, in a chat open or not. True only once
     * that turn's row is saved, or the chat can never take one; else the result stays owed. */
    deliverSprout(chatId: string, end: SproutEnd, routine: string): boolean {
      const done = tellEnd(chatId, end, routine);
      const jobs = owedJobs.get(chatId) ?? new Set<string>();
      if (done) jobs.delete(end.jobId);
      else jobs.add(end.jobId);
      if (jobs.size > 0) owedJobs.set(chatId, jobs);
      else owedJobs.delete(chatId);
      sweep();
      return done;
    },
    /** The chat's task grant changed: its clients hear which card has it now. */
    regranted: (chatId: string): void => rooms.peek(chatId)?.publish(),
    /** The chat `k` works in, or views. */
    chatOf,
    /** Whether `k` may reach what the chat holds: an off-the-record one is its own shell's only. */
    allows: (k: string, chatId: string): boolean => {
      const room = rooms.peek(chatId);
      return room === undefined || rooms.allows(room, k);
    },
    /** The chat has a room, or a window works in it. */
    inUse: (chatId: string): boolean => rooms.peek(chatId) !== undefined || [...chats.values()].includes(chatId),
    /** `k`'s chat is off the record and ends when `k` leaves: no other window views it. Ask while `k` is attached: a released mount has no shell. */
    endsWith: (k: string): boolean => {
      const id = chats.get(k) ?? rooms.viewedBy(k)?.chatId;
      const room = id === undefined ? undefined : rooms.peek(id);
      return room !== undefined && room.ephemeral && rooms.allows(room, k) && room.viewerIds().every((m) => m === k);
    },
    /** 🕶 on or off for the chat `k` has open. Returns why not. `linking` = a mount whose chat may be about to join a Discord thread. */
    setIncognito: (k: string, on: boolean, linking: (mountId: string) => boolean): string | undefined => {
      const room = rooms.viewedBy(k) ?? roomOf(k);
      if (!room || !rooms.allows(room, k)) return ROOM_GONE;
      if (on === room.incognito && !(on && room.saveError !== undefined)) return undefined;
      const mounts = new Set([...room.viewerIds(), ...[...chats].flatMap(([m, id]) => (id === room.chatId ? [m] : [])), ...threads.holdersOf(room.chatId), k]);
      if (!on) {
        turns.unsend(room); // typed under the other setting
        room.incognito = false;
        for (const m of mounts) if (rooms.allows(room, m)) deps.setIncognito(m, false);
        room.publish();
        return undefined;
      }
      if ([...mounts].some(linking)) return "This chat is just being linked to Discord. Try again when that is done.";
      return rooms.goPrivate(room, k, () => {
        images.goPrivate(room.chatId); // first: the saved row may fail to go
        turns.unsend(room);
        deps.forget?.(room.chatId); // before the mounts: a session that ends with theirs is told of as a private chat's (#1971)
        for (const m of mounts) deps.setIncognito(m, true);
      });
    },
    /** `k` starts to view `chatId`: only the chat it works in, and with that room's 🕶. */
    view: <T>(k: string, chatId: string, subscribe: () => T): T => {
      if ((chats.get(k) ?? chatId) !== chatId) throw new Error(OTHER_CHAT);
      const answer = subscribe();
      syncPrivate(k, rooms.peek(chatId)!);
      if (deps.redeliver) setImmediate(deps.redeliver);
      turns.wake(chatId);
      return answer;
    },
    /** `k`'s page reloaded: it views its chat no more, and works on in it. False = nothing to come back to (no chat and no
     * images staged for one, or an off-the-record one, gone with its view). */
    leaveView: (k: string): boolean => {
      const id = chats.get(k) ?? rooms.viewedBy(k)?.chatId;
      const room = id === undefined ? undefined : rooms.peek(id);
      if (id === undefined) return images.holdsDraft(k);
      if (room?.ephemeral) return false;
      rooms.reloadMount(k);
      return true;
    },
    /** A chat window's chat is gone. What still runs keeps its own way to the room. */
    release: (k: string): void => {
      chats.delete(k);
      turns.release(k);
      images.release(k);
      sweep();
    },

    /** The turn is drawing an image, up to a minute: its bubble says so. */
    painting: (k: string): void => { roomOf(k)?.apply({ type: "bean", step: "progress", text: "🎨 Painting" }); },
    /** A live event of `chatId`, before any window hears it: told here once, whoever holds the session. */
    observeLive(chatId: string, e: LiveUpdate): void {
      try {
        onLive(chatId, e);
      } catch (err) {
        console.error("bean: chat room update failed:", errorText(err)); // never breaks the session it is about
      }
      if (![...chats.values()].includes(chatId)) sweep();
    },
    /** A move of `chatId`'s plan, as `observeLive`: told once, before any window hears it. */
    observePlan(chatId: string, e: PlanUpdate): void {
      try {
        onPlan(chatId, e);
      } catch (err) {
        console.error("bean: chat room update failed:", errorText(err)); // never breaks the plan it is about
      }
      if (![...chats.values()].includes(chatId)) sweep();
    },
    /** The chat's sessions changed, or its room opened. */
    syncLives,
    /** The mounts working in a chat. */
    mountsOf: (chatId: string): string[] => [...chats].flatMap(([k, id]) => (id === chatId ? [k] : [])),
    /** A host push to a mount, before it goes out. A live event or a plan isn't told here (`observeLive`, `observePlan`). */
    observe(k: string, kind: MountPushKind, payload: unknown): void {
      try {
        if (kind === "delegate") onDelegate(k, payload as DelegateUpdate);
      } catch (err) {
        console.error("bean: chat room update failed:", errorText(err)); // never breaks the run it is about
      }
      if (!chats.has(k)) sweep();
    },
    /** A link's outcome (Continue, Retry link, Reconnect) for `k`'s chat: its row, then what the thread holds. */
    linked: (k: string, res: DeskLinkReply | ReconnectReply, title = ""): void => {
      const room = roomOf(k);
      if (!room || "refused" in res) return;
      const pending = room.state.items.findLast((it) => it.kind === "status" && it.link !== undefined && it.link.action !== "open")?.id;
      if ("failed" in res) { // the thread is let go: nothing to retry
        if (pending) room.apply({ type: "clearTransient", id: pending });
        return;
      }
      const row = (text: string, tone: StatusRow["tone"], link: StatusRow["link"]): StatusRow => ({ id: newId(), text, tone, ...(link ? { link } : {}) });
      const pointer = cardIn(room, "continued", () => true);
      if (pointer && "session" in res && res.session) room.apply({ type: "continued", step: "reconnected", session: sessionRow(res.session, pointer.title) });
      else if (pointer) room.apply({ type: "continued", step: "reconnected" });
      room.apply({ type: "continued", step: "link", ...(pending ? { replace: pending } : {}), row: "linked" in res
        ? row(`Linked to Discord · #${res.linked.title || title}`, "done", { action: "open", conversationId: res.linked.conversationId })
        : "unlinked" in res ? row("Thread opened, not linked", "error", { action: "retry" }) : row("Couldn't confirm the link", "error", { action: "check" }) });
      if (!("linked" in res)) return;
      threads.logged(room.chatId, keyedTurns([...room.state.items], true)); // the thread got what it needs of these with the link
      deps.relink?.();
      turns.wake(room.chatId); // it may have been read-only until now
      recheck(room.chatId);
    },
    /** `k`'s chat was unlinked: what its thread leaves it. */
    unlinked: (k: string, end: BindingEndView): void => {
      const room = roomOf(k);
      if (!room) return;
      room.apply({ type: "bindingEnded", id: newId(), end, fallbackTitle: room.title });
      room.setBinding(undefined);
    },
    /** An adopted thread's last session, to Continue live. */
    adopted: (chatId: string, session: { agent: LiveCli; sessionId: string }, title: string): void =>
      void rooms.open(chatId)?.apply({ type: "appendSystem", row: sessionRow(session, title) }),
    // These four name no chat window, so the host says which `shell` asks (`allowsShell`).
    note: <T>(shell: string | undefined, ref: RoomRef | undefined, title: string, run: () => Promise<T>): Promise<T> => save(shell, ref, "note", title, run),
    skill: <T>(shell: string | undefined, ref: RoomRef | undefined, name: string, run: () => Promise<T>): Promise<T> => save(shell, ref, "skill", name, run),
    /** A check card's Check now. */
    async sproutCheck(shell: string | undefined, ref: RoomRef | undefined, run: () => Promise<WatchCheckResult>): Promise<WatchCheckResult> {
      const on = refRoom(shell, ref);
      const card = on && cardIn(on.room, "sprout", (it) => it.id === on.id);
      if (!on || !card) return run();
      return tap(on.room, { type: "sprout", step: "claim", id: on.id }, run, (r) => ends.sproutChecked(on.id, card.plan, r), (why) => ends.sproutFailed(on.id, why));
    },
    /** A set-time card's Schedule. */
    async sproutOnce(shell: string | undefined, ref: RoomRef | undefined, run: () => Promise<SproutRunOnceResult>): Promise<SproutRunOnceResult> {
      const on = refRoom(shell, ref);
      const card = on && cardIn(on.room, "sprout", (it) => it.id === on.id);
      if (!on || !card) return run();
      return tap(on.room, { type: "sprout", step: "claim", id: on.id }, run, (r) => ends.sproutScheduled(on.id, card.plan, r), (why) => ends.scheduleFailed(on.id, why));
    },
    /** A fresh agent session: the chat so far is handed over from the room. */
    async liveStart(k: string, raw: unknown, run: (req: unknown) => Promise<LiveStartResult>): Promise<LiveStartResult> {
      const req = raw as (LiveRef & { agent?: unknown; ask?: unknown; label?: unknown; projectPath?: unknown }) | null;
      const agent = req?.agent;
      if (!req || !isLiveCli(agent) || typeof req.ask !== "string" || typeof req.projectPath !== "string") return run(raw);
      const row = req.row ?? { text: req.ask };
      let room: ChatRoom | undefined;
      const rowId = req.userRowId ?? newId();
      const l: Live = { chatId: "", incarnation: "", key: newId(), agent, project: req.projectPath, rows: [rowId], turns: 0, batches: [] };
      let history: ReturnType<typeof liveHandoff> = [];
      const sent = images.expand(k, req.chatId, req.staged, agent, req.ask); // before a new chat takes over what was staged
      try {
        room = enter(k, req.chatId, { title: row.display ?? row.text, ...privacy(req), ...(req.spinOff ? { spinOff: req.spinOff } : {}) });
        if (!room) return "refused" in sent ? { error: sent.refused } : await run(raw);
        const before = room.state.items.filter((it) => it.id !== rowId);
        history = liveHandoff(before);
        l.chatId = room.chatId;
        l.incarnation = room.incarnation;
        l.batches = [{ ids: agentDelta(before, agent, undefined, new Set()).ids, consumed: false }];
        if (!address(room, rowId, l, agent, row)) return { error: `${LIVE_AGENT_NAMES[agent]} already has that message.` };
      } catch (err) {
        return { error: errorText(err) };
      }
      if ("refused" in sent) {
        refuse(room, rowId, agent, sent.refused);
        return { error: sent.refused };
      }
      starting.push(l);
      const op = room.startOp();
      // The run log never gets a path.
      const label = req.label ?? (sent.text === req.ask ? undefined : row.text.slice(0, LABEL_MAX));
      const res = await run({ ...req, ask: sent.text, ...(label !== undefined ? { label } : {}), history }).catch((err: unknown) => ({ error: errorText(err) }));
      unstart(l);
      if (!rooms.settle(op).ok) return res;
      if ("error" in res) {
        refuse(room, rowId, agent, res.error);
        return res;
      }
      accepted(room);
      relay.spoke(room);
      if (res.handedOver > 0) {
        const handed = buildHandoff(history, sent.text);
        room.apply({ type: "live", step: "handedOver", after: rowId, row: {
          id: newId(), tone: "info", text: `Handed over ${plural(res.handedOver, "message")} → ${LIVE_AGENT_NAMES[agent]}`, details: "lines" in handed ? handed.lines : [],
        } });
      }
      return res;
    },
    /** A message to an open session, with what the agent missed. */
    liveSend(k: string, sessionId: unknown, text: unknown, delta: unknown, ref: LiveRef | undefined, run: (delta: unknown, text: unknown) => LiveSendResult): LiveSendResult {
      const room = roomOf(k); // first: opening it lets in the sessions it had
      const l = typeof sessionId === "string" ? lives.get(sessionId) : undefined;
      if (!l?.agent || room?.incarnation !== l.incarnation || typeof text !== "string" || !text.trim()) return ref?.staged?.[0] ? { error: stagedGone(ref.staged[0].label) } : run(delta, text);
      const { agent } = l;
      const sent = images.expand(k, l.chatId, ref?.staged, agent, text);
      return deliver(room, sessionId as string, l, agent, "text" in sent ? sent.text : text, ref, run, "refused" in sent ? sent.refused : undefined);
    },
    /** Reopens an ended session; nothing runs, and nothing is staged: the first send brings what it missed. */
    liveResume(k: string, cliId: unknown, delta: unknown, run: (delta: unknown) => LiveResumeResult): LiveResumeResult {
      const room = roomOf(k);
      if (!room) return run(delta);
      const l: Live = { chatId: room.chatId, incarnation: room.incarnation, key: newId(), project: "", rows: [], turns: 0, batches: [], reopened: true, ...(typeof cliId === "string" ? { cli: cliId } : {}) };
      starting.push(l);
      try {
        return run(undefined);
      } finally {
        unstart(l);
      }
    },

    /** A control on a plan the core holds no more: its card is over. */
    async planControl(k: string, planId: unknown, run: () => Promise<PlanAnswer>): Promise<PlanAnswer> {
      const r = await run();
      const on = "error" in r && r.gone ? planCard(k, planId) : undefined;
      if (on && "error" in r) on.room.apply({ type: "plan", step: "gone", id: on.card.id, planId: planId as string, error: r.error });
      if (on) relay.wake(on.room);
      return r;
    },
    async planGraduate(k: string, planId: unknown, name: unknown, run: () => Promise<PlanAnswer>): Promise<PlanAnswer> {
      const r = await run();
      const on = "error" in r ? undefined : planCard(k, planId);
      if (on && typeof name === "string") on.room.apply({ type: "plan", step: "graduate", id: on.card.id, name });
      return r;
    },
  };
}

export type RoomAdapters = ReturnType<typeof createRoomAdapters>;
