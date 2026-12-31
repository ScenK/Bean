import { activePlan, LIVE_AGENT_NAMES, type LiveCli } from "@bean/core";
import type { ChatSessions } from "./chat-sessions.js";
import { ROOM_GONE, type ChatRoom, type ChatRoomStore } from "./chat-rooms.js";
import { argsOk, roomLiveGuard, type Guard, type RoomKey, type RoomLive, type RoomLiveReply } from "./contract.js";
import type { RoomAdapters } from "./room-adapters.js";
import { hashOf, saidBy, SENDS_KEPT } from "./room-turns.js";
import type { ClientId } from "./shell-ops.js";

// The controls on a chat's agent sessions (#1944): End, Stop, Continue live, and who Discord steers. What changed reaches every
// window through `RoomMeta.live`; the answer only says it was done. See .memory/project-live-sessions.md.

export const ALREADY_OPEN = "Already open in this chat.";

export interface FenceDeps {
  rooms: Pick<ChatRoomStore, "peek" | "allows">;
  adapters: Pick<RoomAdapters, "chatOf">;
  sessions: Pick<ChatSessions, "key">;
}
/** A control only for a window in the chat, on the room it has. The same `clientMsgId` again gets the first answer; nothing runs twice. */
export function fencedCalls<Q extends RoomKey & { mountId: string; clientMsgId: string }, R>(
  { rooms, adapters, sessions }: FenceDeps, guard: Guard, run: (client: ClientId, k: string, room: ChatRoom, req: Q) => R | Promise<R>,
) {
  const asked = new WeakMap<ChatRoom, Map<string, { hash: string; reply: Promise<R> }>>();
  return async (client: ClientId, req: Q): Promise<R | { refused: string; code?: "gone" }> => {
    if (!argsOk([guard], [req])) throw new Error("malformed room request");
    const k = sessions.key(client, req.mountId);
    const room = rooms.peek(req.chatId);
    if (!room || req.incarnation !== room.incarnation || !rooms.allows(room, k) || adapters.chatOf(k) !== req.chatId) return { refused: ROOM_GONE, code: "gone" };
    const kept = asked.get(room) ?? new Map<string, { hash: string; reply: Promise<R> }>();
    asked.set(room, kept);
    const id = `${client}:${req.clientMsgId}`;
    const hash = hashOf(saidBy(req));
    const before = kept.get(id);
    if (before) return before.hash === hash ? before.reply : { refused: "That request id was already used for something else." };
    const reply = (async () => run(client, k, room, req))();
    kept.set(id, { hash, reply });
    if (kept.size > SENDS_KEPT) kept.delete(kept.keys().next().value!);
    return reply;
  };
}

export interface RoomLiveDeps extends FenceDeps {
  adapters: Pick<RoomAdapters, "chatOf" | "rejectedReceipts">;
  sessions: Pick<ChatSessions, "key" | "liveStop" | "liveInterrupt" | "liveResume" | "liveBoundSelect" | "liveBotSteer">;
  /** `agent` has a session in the chat that isn't ending. */
  isOpen: (chatId: string, agent: LiveCli) => boolean;
  /** The folder a recorded run worked in; undefined = no such record. */
  projectOf: (cliSession: string, chatId: string) => string | undefined;
  projectAllowed: (path: string) => Promise<boolean>;
  /** `path` "" = Bean's scratch workspace. */
  projectView: (path: string) => { path: string; name: string };
}

export function buildRoomLiveHandler(deps: RoomLiveDeps) {
  const { adapters, sessions } = deps;
  /** The agents a Continue live is on its way for: the bot may have to let go of the session first. */
  const opening = new WeakMap<ChatRoom, Set<LiveCli>>();

  /** Why a run of `project` can't go on in this chat. Open sessions hold the chat to their own project in live-tasks.ts. */
  const projectRefusal = async (room: ChatRoom, agent: LiveCli, project: string): Promise<RoomLiveReply | undefined> => {
    const ran = deps.projectView(project);
    const ranIn = `${LIVE_AGENT_NAMES[agent]}'s last session ran in`;
    const held = activePlan(room.state.items)?.plan.projectPath;
    if (held !== undefined && deps.projectView(held).path !== ran.path) return { refused: `${ranIn} ${ran.name}, not in this chat's ${deps.projectView(held).name}.`, code: "project" };
    // A linked Discord thread's own project counts, though projects.json may not list it (#1588).
    if (project === room.meta.binding?.project || await deps.projectAllowed(project)) return undefined;
    return { refused: `${ranIn} ${project}, which isn't a configured project.`, code: "project" };
  };

  const resume = async (client: ClientId, k: string, room: ChatRoom, rowId: string): Promise<RoomLiveReply> => {
    const row = room.state.items.find((it) => it.id === rowId);
    const receipt = row?.kind === "delegate" || (row?.kind === "status" && !row.exiting) ? row.receipt : undefined;
    const { agent, sessionId } = receipt ?? {};
    if (!sessionId || !agent) return { refused: "There's no session on that row to continue.", code: "gone" };
    const busy = opening.get(room) ?? new Set();
    opening.set(room, busy);
    if (busy.has(agent) || deps.isOpen(room.chatId, agent)) return { refused: ALREADY_OPEN };
    if (adapters.rejectedReceipts(room).has(sessionId)) return { refused: "That session couldn't be reopened.", code: "gone" };
    busy.add(agent);
    try {
      const project = deps.projectOf(sessionId, room.chatId);
      const no = project === undefined ? undefined : await projectRefusal(room, agent, project);
      if (no) return no;
      const r = await sessions.liveResume(client, k, sessionId);
      return "error" in r ? { refused: r.error, ...(r.code ? { code: r.code } : {}) } : { ok: true };
    } finally {
      busy.delete(agent);
    }
  };

  const run = async (client: ClientId, k: string, room: ChatRoom, req: RoomLive): Promise<RoomLiveReply> => {
    // These two always go through: during a core update and in a chat that can't be written.
    if (req.do === "end") {
      const [first = "", ...rest] = req.sessionIds;
      sessions.liveStop(client, k, first, true); // the grant ends with it
      for (const id of rest) sessions.liveStop(client, k, id);
      return { ok: true };
    }
    if (req.do === "interrupt") return sessions.liveInterrupt(client, k, req.sessionId, req.turns) ? { ok: true } : { refused: "That turn is already over." };
    if (room.refusal) return { refused: "This chat can't be changed right now." };
    if (req.do === "resume") return resume(client, k, room, req.rowId);
    const r = req.do === "steerDiscord" ? sessions.liveBoundSelect(client, k, req.sessionId, req.generation) : await sessions.liveBotSteer(client, k, req.text, req.generation);
    return "error" in r ? { refused: r.error } : { ok: true };
  };

  return fencedCalls<RoomLive, RoomLiveReply>(deps, roomLiveGuard, run);
}
