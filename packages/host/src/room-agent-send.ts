import {
  agentQuoted, ASK_LIMIT, composePrompt, fanFrame, labelNoteImages, linkedNoteData, LIVE_AGENT_NAMES, MAX_IMAGES_PER_MESSAGE, noteImageWarnings, plainImageLabels, resumableReceipt, RETRY_GONE, validQuote,
  type ImageAttachment, type LiveCli, type Note, type Skill,
} from "@bean/core";
import { StaleAttachmentError } from "./attachments.js";
import type { ChatSessions } from "./chat-sessions.js";
import { OTHER_CHAT, ROOM_GONE, type ChatRoom, type ChatRoomStore } from "./chat-rooms.js";
import {
  argsOk, roomAgentSendGuard, type AgentLaunchPick, type LiveRefusalCode, type RoomAgentSend, type RoomAgentSendReply, type RoomLeg, type RoomSend, type StagedRef,
} from "./contract.js";
import type { LiveRef, RoomAdapters } from "./room-adapters.js";
import { hashOf, saidBy, SENDS_KEPT } from "./room-turns.js";
import type { ClientId, TurnOrigin } from "./shell-ops.js";

// A message to a chat's live agents (#1945), and to Bean too with `bean`: the core composes it, checks all of it before the chat
// has anything of it, then sends each agent its own (a "leg"): to its open session, its last one here, or a new one.
// One at a time per chat, so the first to open an agent decides the chat's project. See .memory/convention-project-gate.md.

/** Refused legs a room keeps for their Retry, the oldest forgotten first. */
export const RETRIES_KEPT = 16;
const LABEL_MAX = 2000; // live-tasks LABEL_LIMIT

export interface RoomAgentSendDeps {
  rooms: Pick<ChatRoomStore, "open" | "peek" | "allows" | "originOf">;
  adapters: Pick<RoomAdapters, "chatOf" | "rejectedReceipts" | "openRow" | "rowDone" | "refuseLeg" | "ifNeverOpened" | "refuseBean" | "retriedBean" | "unknownLeg" | "say" | "images"> & { turns: Pick<RoomAdapters["turns"], "send" | "docGone"> };
  sessions: Pick<ChatSessions, "key" | "liveStart" | "liveSend" | "liveResume">;
  gate: ProjectGate;
  refuseStart: () => string | undefined;
  /** Why the agent can't run with these picks, or at all. */
  pickRefusal: (agent: LiveCli, model?: string, effort?: string) => string | undefined;
  /** The agent's session in the chat that isn't ending. */
  sessionOf: (chatId: string, agent: LiveCli) => { sessionId: string; busy: boolean } | undefined;
  /** The folder a recorded run worked in; undefined = no such record. */
  projectOf: (cliSession: string, chatId: string) => string | undefined;
  /** The skills `/` runs. */
  skills: () => Promise<Skill[]>;
  /** A note that isn't archived. */
  note: (slug: string) => Promise<Note | undefined>;
  noteImage: (id: string) => Promise<ImageAttachment | undefined>;
  beanName: () => string;
}
type Refused = { refused: string; code?: LiveRefusalCode | "private" };
type Send = Extract<RoomAgentSend, { message: string }>;
/** What one agent is asked: kept when it was refused, for its Retry. */
interface Leg { agent: LiveCli; text: string; row: NonNullable<LiveRef["row"]>; staged: StagedRef[]; project: string; pick: AgentLaunchPick }
/** How it gets there. */
type Way = { to: "session"; sessionId: string; busy: boolean } | { to: "receipt"; receipt: string } | { to: "new"; why?: string } | ({ to: "nobody" } & Refused);
type Kept = { leg: Leg } | { bean: RoomSend };

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Which project a chat's next agent may open in (#1945): one a session or a plan holds the chat to, for as long as it does. */
export const buildProjectGate = (deps: {
  /** The project ("" = scratch) the chat's sessions are in, one still starting included. */
  sessionsIn: (chatId: string) => string | undefined;
  planIn: (chatId: string) => string | undefined;
  openRefusal: (chatId: string, agent: LiveCli, path: string) => { error: string; code?: LiveRefusalCode } | undefined;
  projectAllowed: (path: string) => Promise<boolean>;
  /** An existing directory: a configured project's may have been moved or deleted. */
  isFolder: (path: string) => boolean;
  /** `path` "" = Bean's scratch workspace. */
  projectView: (path: string) => { path: string; name: string };
}) => {
  const pinOf = (chatId: string): string | undefined => {
    const path = deps.sessionsIn(chatId) ?? deps.planIn(chatId);
    return path === undefined ? undefined : deps.projectView(path).path;
  };
  const taken = (chatId: string, path: string): Refused | undefined => {
    const pin = pinOf(chatId);
    return pin === undefined || pin === deps.projectView(path).path ? undefined
      : { refused: `Already working in ${deps.projectView(pin).name}. Send again to use it there, or end its agents to switch.`, code: "project" };
  };
  const allowed = async (path: string): Promise<boolean> => deps.projectView(path).path === "" || deps.projectAllowed(path);
  return {
    pinOf, taken, allowed, view: deps.projectView,
    /** Why no agent can open in `path`, whatever the chat works in. */
    unusable: async (path: string): Promise<Refused | undefined> =>
      !await allowed(path) ? { refused: `${path} isn't a configured project.`, code: "project" }
        : deps.projectView(path).path !== "" && !deps.isFolder(path) ? { refused: `The project folder ${path} doesn't exist anymore.`, code: "project" } : undefined,
    /** Why `agent` can't open a session in `path` now. */
    refusal: (chatId: string, agent: LiveCli, path: string): Refused | undefined => {
      const no = taken(chatId, path);
      if (no) return no;
      const r = deps.openRefusal(chatId, agent, path);
      return r && { refused: r.error, ...(r.code ? { code: r.code } : {}) };
    },
  };
};
export type ProjectGate = ReturnType<typeof buildProjectGate>;

export function buildRoomAgentSendHandler(deps: RoomAgentSendDeps) {
  const { rooms, adapters, sessions, gate } = deps;
  const { images, turns } = adapters;
  const asked = new Map<string, { hash: string; reply: Promise<RoomAgentSendReply>; over: boolean }>();
  /** The last send of each chat: the next one waits for it. */
  const lines = new Map<string, Promise<unknown>>();
  /** New chats whose first message is still being checked: resolves once the chat is there, or never will be. */
  const making = new Map<string, { done: Promise<void>; over: () => void }>();
  const kept = new WeakMap<ChatRoom, Map<string, Kept>>();
  const keep = (room: ChatRoom, rowId: string, agent: LiveCli | "bean", what: Kept): void => {
    const mine = kept.get(room) ?? new Map<string, Kept>();
    kept.set(room, mine.set(`${rowId}:${agent}`, what));
    if (mine.size > RETRIES_KEPT) mine.delete(mine.keys().next().value!);
  };

  /** The room `k` asks about, as it is now: undefined = the chat is new. */
  const roomNow = (k: string, req: RoomAgentSend): { room: ChatRoom | undefined } | Refused => {
    const gone: Refused = { refused: ROOM_GONE, code: "gone" };
    if ((adapters.chatOf(k) ?? req.chatId) !== req.chatId) return { refused: OTHER_CHAT, code: "gone" };
    const room = rooms.peek(req.chatId) ?? rooms.open(req.chatId);
    if (!room) return req.incarnation === undefined && !req.retry && req.create ? { room } : gone;
    if (req.incarnation !== room.incarnation || !rooms.allows(room, k) || adapters.chatOf(k) !== req.chatId) return gone;
    if (room.refusal || room.ownerChanged) return { refused: "This chat can't be changed right now." };
    const held = room.meta.botHeld;
    if (held && !held.ended) return { refused: `${LIVE_AGENT_NAMES[held.agent]} is still running in the Discord bot. Continue live here first.` };
    return { room };
  };

  const wayOf = async (chatId: string, room: ChatRoom | undefined, { agent, project, pick }: Leg): Promise<Way> => {
    // Also for an open session: it may be another window's, in another project.
    const elsewhere = gate.taken(chatId, project);
    if (elsewhere) return { to: "nobody", ...elsewhere };
    const open = deps.sessionOf(chatId, agent);
    if (open) return { to: "session", ...open };
    const name = LIVE_AGENT_NAMES[agent];
    const found = room && !pick.fresh ? resumableReceipt(room.state.items, agent, adapters.rejectedReceipts(room)) : undefined;
    const no = gate.refusal(chatId, agent, project);
    if (no) return { to: "nobody", ...no };
    if (!found) return { to: "new" };
    const path = found.project ?? deps.projectOf(found.sessionId, chatId);
    if (path === undefined) return { to: "new", why: `${name}'s earlier session here isn't tied to a project — starting a fresh one. Continue live on its row reopens it.` };
    const ran = gate.view(path);
    if (ran.path === gate.view(project).path) return { to: "receipt", receipt: found.sessionId };
    if (project === "" && !await gate.allowed(path)) {
      adapters.rejectedReceipts(room!).add(found.sessionId);
      return { to: "nobody", refused: `${name}'s last session ran in ${path}, which isn't configured anymore. ${again(agent)}`, code: "project" };
    }
    return { to: "new", why: `${name}'s last session here ran in ${ran.name} — starting a fresh one in ${gate.view(project).name}.` };
  };
  const again = (agent: LiveCli): string => `Send it again to start a fresh ${LIVE_AGENT_NAMES[agent]} session.`;

  /** Sends one leg, whose agent row `rowId` names already. */
  const run = async (client: ClientId, mountId: string, room: ChatRoom, rowId: string, leg: Leg, way: Way): Promise<RoomLeg & { code?: Refused["code"] }> => {
    const { agent, text, row, staged } = leg;
    const no = (reason: string, code?: Refused["code"]): RoomLeg & { code?: Refused["code"] } => {
      if (!room.closed) {
        keep(room, rowId, agent, { leg });
        adapters.refuseLeg(room, rowId, agent, reason);
      }
      return { agent, state: "refused", reason, ...(code ? { code } : {}) };
    };
    if (way.to === "nobody") return no(way.refused, way.code);
    const ref = { chatId: room.chatId, userRowId: rowId, row, ...(staged.length ? { staged } : {}) };
    let out = false; // it may be with the agent
    try {
      if (way.to === "new") {
        if (way.why) adapters.say(room, way.why, "info");
        const { model, effort } = leg.pick;
        const label = row.display ?? (text === row.text ? undefined : row.text.slice(0, LABEL_MAX));
        out = true;
        const r = await sessions.liveStart(client, mountId, {
          ...ref, agent, projectPath: leg.project, ask: text, ...(label ? { label } : {}), ...(model ? { model } : {}), ...(effort ? { effort } : {}),
        });
        return "error" in r ? no(r.error, "code" in r ? r.code : undefined) : { agent, state: "starting" };
      }
      let to = way.to === "session" ? way.sessionId : undefined;
      if (way.to === "receipt") {
        const r = await sessions.liveResume(client, mountId, way.receipt);
        if ("error" in r) {
          if (r.code !== "cap") adapters.rejectedReceipts(room).add(way.receipt);
          return no(`${r.error.replace(/(?<![.!?])$/, ".")} ${r.code === "cap" ? "" : again(agent)}`.trim(), r.code);
        }
        to = r.sessionId;
      }
      out = true;
      const r = sessions.liveSend(client, mountId, to, text, undefined, ref);
      if ("error" in r) return no(r.error);
      adapters.ifNeverOpened(to!, rowId, () => keep(room, rowId, agent, { leg }));
      return { agent, state: way.to === "session" && way.busy ? "queued" : "sent" };
    } catch (err) {
      if (!out) return no(errorText(err));
      adapters.unknownLeg(room, rowId, agent, errorText(err));
      return { agent, state: "sent", reason: "Delivery unknown" };
    }
  };

  const bean = (client: ClientId, k: string, send: RoomSend, origin: TurnOrigin): RoomLeg => {
    const r = turns.send(client, k, send, origin);
    return "refused" in r ? { agent: "bean", state: "refused", reason: r.refused } : { agent: "bean", state: r.state === "queued" ? "queued" : "sent" };
  };

  /** What the message is, composed and checked: nothing of it is in the chat yet. */
  const prepare = async (client: ClientId, k: string, room: ChatRoom | undefined, req: Send): Promise<{ legs: Leg[]; bean?: RoomSend; warn: ReturnType<typeof noteImageWarnings> } | Refused> => {
    const { chatId, to } = req;
    const latched = deps.refuseStart();
    if (latched !== undefined) return { refused: latched };
    const stopping = to.find((a) => !deps.sessionOf(chatId, a) && room?.meta.live?.some((l) => l.agent === a));
    if (stopping) return { refused: `${LIVE_AGENT_NAMES[stopping]} is still stopping. Send that again in a moment.` };
    const opens = to.filter((a) => !deps.sessionOf(chatId, a));
    for (const a of to) {
      const pick = opens.includes(a) ? req.picks?.[a] : undefined;
      const no = deps.pickRefusal(a, pick?.model, pick?.effort);
      if (no !== undefined) return { refused: no };
    }
    const project = gate.view(req.projectPath ?? gate.pinOf(chatId) ?? room?.meta.project?.path ?? "").path;
    const no = gate.taken(chatId, project) ?? (opens.length > 0 ? await gate.unusable(project) : undefined);
    if (no) return no;
    const isPrivate = room ? room.ephemeral : req.create?.incognito === true || req.create?.notSaved === true;
    if (isPrivate && req.staged?.length) return { refused: "An off-the-record chat can't attach images for an agent.", code: "private" };
    let text = req.message;
    let forAgents = req.agentText ?? text;
    let display = req.display;
    if (req.skill) {
      const { name, rest } = req.skill;
      const skill = (await deps.skills()).find((s) => s.name === name && s.enabled !== false && !s.hidden);
      if (!skill) return { refused: `There's no skill "${name}".` };
      if (req.bean && skill.target !== "chat") return { refused: `"${name}" runs as a background agent. Send it to ${deps.beanName()} on its own.` };
      if (skill.browser && to.includes("opencode")) return { refused: `"${name}" needs the browser; opencode can't.` };
      text = composePrompt(skill, rest);
      forAgents = composePrompt(skill, req.agentText ?? rest);
      display ??= `▶ ${name}${rest ? ` — ${rest}` : ""}`;
    }
    if (!text.trim()) return { refused: "There is nothing to send." };
    const gone = req.documentId === undefined ? undefined : turns.docGone(k, chatId, req.documentId);
    if (gone !== undefined) return { refused: gone };
    const staged = [...req.staged ?? []];
    const warn: ReturnType<typeof noteImageWarnings> = [];
    if (req.noteSlug) {
      const note = await deps.note(req.noteSlug);
      if (!note) return { refused: "That note is archived or gone. Nothing was sent." };
      const only = to.length === 1 ? to[0] : undefined;
      const body = await labelNoteImages(plainImageLabels(note.body), MAX_IMAGES_PER_MESSAGE, async (id) => {
        const image = await deps.noteImage(id).catch(() => undefined);
        const r = image && await images.request(client, k, { chatId, mountId: k, clientMsgId: crypto.randomUUID(), do: "stage", image, ...(room ? { incarnation: room.incarnation } : { create: req.create ?? {} }) });
        if (!r || !("id" in r)) return undefined;
        staged.push({ id: r.id, label: r.label, ...(only ? { agent: only } : {}) });
        return `[Image #${r.label}]`;
      });
      const data = linkedNoteData({ slug: note.slug, title: plainImageLabels(note.title), version: note.version, body: body.text });
      text = `${text}\n\n${data}`;
      forAgents = `${forAgents}\n\n${data}`;
      warn.push(...noteImageWarnings(to[0]!, body.failed, body.over));
    }
    const quote = validQuote(req.quote);
    const all = [...(req.bean ? ["bean" as const] : []), ...to];
    const row = { text, ...(display ? { display } : {}), ...(quote ? { quote } : {}), ...(req.skill ? { skill: true } : {}) };
    const legs = to.map((agent): Leg => {
      const ask = all.length > 1 ? fanFrame(forAgents, agent, all) : forAgents;
      return { agent, text: quote ? agentQuoted(quote, ask) : ask, row, staged, project, pick: req.picks?.[agent] ?? {} };
    });
    for (const leg of legs) {
      const whole = images.expand(k, chatId, staged, leg.agent, leg.text);
      if ("refused" in whole) return whole;
      if (whole.text.length > ASK_LIMIT) return { refused: `That message is too long to send (${whole.text.length} of ${ASK_LIMIT} characters).` };
    }
    return {
      legs, warn,
      ...(req.bean ? { bean: {
        chatId, mountId: req.mountId, clientMsgId: req.clientMsgId, message: text, source: req.skill ? "skill" : "typed", coRecipients: to, ...(display ? { display } : {}), ...(quote ? { quote } : {}),
        ...(req.images?.length ? { images: req.images } : {}), ...(req.documentId ? { documentId: req.documentId } : {}), ...(req.bindingGeneration ? { bindingGeneration: req.bindingGeneration } : {}), ...(req.effort ? { effort: req.effort } : {}),
        ...(req.create ? { create: req.create } : {}),
      } } : {}),
    };
  };

  const reply = (room: ChatRoom, legs: (RoomLeg & { code?: Refused["code"] })[]): RoomAgentSendReply => {
    const said = legs.find((l) => l.code) ?? legs[0]!;
    if (legs.every((l) => l.state === "refused")) return { refused: said.reason ?? "It wasn't sent.", ...(said.code ? { code: said.code } : {}) };
    return { ...room.cursor, legs: legs.map(({ code: _c, ...l }) => l) };
  };

  const send = async (client: ClientId, k: string, req: Send, origin: TurnOrigin): Promise<RoomAgentSendReply> => {
    const before = roomNow(k, req);
    if ("refused" in before) return before;
    const ready = await prepare(client, k, before.room, req);
    if ("refused" in ready) return ready;
    const ways: Way[] = [];
    for (const leg of ready.legs) ways.push(await wayOf(req.chatId, before.room, leg));
    const nobody = ways.map((w) => (w.to === "nobody" ? w : undefined));
    const first = nobody.find((w) => w);
    if (first && !ready.bean && nobody.every((w) => w)) return { refused: first.refused, ...(first.code ? { code: first.code } : {}) };
    // From here to the first await in `run` nothing else can happen in the chat.
    if (sessions.key(client, req.mountId) !== k) return { refused: OTHER_CHAT, code: "gone" };
    const now = roomNow(k, req);
    if ("refused" in now) return now;
    const rowId = req.clientMsgId;
    if (now.room?.state.items.some((it) => it.id === rowId)) return { refused: "That message was already sent." };
    // Bean's leg first: agents join its row, also while it waits in the queue.
    const beans = ready.bean && bean(client, k, ready.bean, origin);
    let room: ChatRoom;
    try {
      room = adapters.openRow(k, req.chatId, rowId, ready.legs.map((l) => l.agent), ready.legs[0]!.row, req.create ?? {});
      making.get(req.chatId)?.over();
    } catch (err) {
      const reason = errorText(err);
      const on = rooms.peek(req.chatId);
      return beans && on ? reply(on, [beans, ...ready.legs.map((l) => ({ agent: l.agent, state: "refused" as const, reason }))]) : { refused: reason };
    }
    if (req.noteSlug && room.noteSlug !== req.noteSlug) room.setNote(req.noteSlug);
    for (const w of ready.warn) adapters.say(room, w.text, w.tone);
    const legs = await Promise.all(ready.legs.map((leg, i) => run(client, req.mountId, room, rowId, leg, ways[i]!)));
    adapters.rowDone(rowId);
    if (beans?.state === "refused" && !room.closed && legs.some((l) => l.state !== "refused")) {
      keep(room, rowId, "bean", { bean: { ...ready.bean!, create: undefined } });
      adapters.refuseBean(room, rowId, beans.reason!);
    }
    return reply(room, beans ? [beans, ...legs] : legs);
  };

  const retry = async (client: ClientId, k: string, req: Extract<RoomAgentSend, { retry: object }>, origin: TurnOrigin): Promise<RoomAgentSendReply> => {
    const { rowId, agent } = req.retry;
    const at = roomNow(k, req);
    if ("refused" in at) return at;
    const room = at.room!;
    const mine = kept.get(room);
    const id = `${rowId}:${agent}`;
    const was = mine?.get(id);
    if (!was || !room.state.items.some((it) => it.id === rowId)) return { refused: RETRY_GONE, code: "gone" };
    const latched = deps.refuseStart();
    if (latched !== undefined) return { refused: latched };
    if ("bean" in was) {
      const r = bean(client, k, { ...was.bean, mountId: req.mountId }, origin);
      if (r.state === "refused") return { refused: r.reason! }; // its Retry stays
      mine!.delete(id);
      adapters.retriedBean(room, rowId);
      return reply(room, [r]);
    }
    const { leg } = was;
    const off = deps.pickRefusal(leg.agent, leg.pick.model, leg.pick.effort);
    if (off !== undefined) return { refused: off };
    const closed = deps.sessionOf(req.chatId, leg.agent) ? undefined : await gate.unusable(leg.project);
    if (closed) return closed;
    const way = await wayOf(req.chatId, room, leg);
    if (way.to === "nobody") return { refused: way.refused, ...(way.code ? { code: way.code } : {}) };
    sessions.key(client, req.mountId); // it may have gone while this waited
    if (room.closed || !mine!.delete(id)) return { refused: RETRY_GONE, code: "gone" };
    adapters.openRow(k, req.chatId, rowId, [leg.agent], leg.row, {});
    return reply(room, [await run(client, req.mountId, room, rowId, leg, way)]);
  };

  /** The same `clientMsgId` again gets the first answer, the one still on its way included; nothing is sent twice. */
  const handle = async (client: ClientId, req: RoomAgentSend): Promise<RoomAgentSendReply> => {
    if (!argsOk([roomAgentSendGuard], [req])) throw new Error("malformed room request");
    const k = sessions.key(client, req.mountId);
    const id = `${client}:${req.chatId}:${req.clientMsgId}`;
    const hash = hashOf(saidBy(req));
    const before = asked.get(id);
    if (before && before.hash !== hash) return { refused: "That request id was already used for something else." };
    // The connection it came on ended before anything was sent: this one, on a new connection, does it.
    if (before) return before.reply.catch((err: unknown) => { if (err instanceof StaleAttachmentError) return handle(client, req); throw err; });
    const last = lines.get(req.chatId);
    if (!making.has(req.chatId) && !rooms.peek(req.chatId)) {
      let over!: () => void;
      const done = new Promise<void>((r) => { over = r; });
      making.set(req.chatId, { done, over });
    }
    const origin = rooms.originOf(k); // now: its shell may be gone once the checks are done
    const job = (async () => {
      await last?.catch(() => {});
      return req.retry ? retry(client, k, req, origin) : send(client, k, req, origin);
    })();
    const entry = { hash, reply: job, over: false };
    asked.set(id, entry);
    lines.set(req.chatId, job);
    const old = asked.size > SENDS_KEPT ? [...asked].find(([, a]) => a.over) : undefined;
    if (old) asked.delete(old[0]);
    try {
      return await job;
    } catch (err) {
      if (err instanceof StaleAttachmentError) asked.delete(id);
      throw err;
    } finally {
      entry.over = true;
      if (lines.get(req.chatId) === job) {
        lines.delete(req.chatId);
        making.get(req.chatId)?.over();
        making.delete(req.chatId);
      }
    }
  };
  /** A window views a new chat as it sends the first message: its subscribe waits for this, or it would find no chat. */
  return Object.assign(handle, { made: (chatId: string): Promise<void> | undefined => (rooms.peek(chatId) ? undefined : making.get(chatId)?.done) });
}
