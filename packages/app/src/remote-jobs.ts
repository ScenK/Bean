import {
  applyDelegateJob, applyLiveJob, createTaskStatus, LIVE_AGENT_NAMES, roomListChangeGuard,
  type DelegateEvent, type LiveEvent, type RoomListChange, type TaskJob,
} from "@bean/host";
import type { CoreStatus } from "./channels.js";

// A remote core's work on the avatar (#1440): the core sends no job feed, so the shell projects the
// per-chat `delegate`/`live` pushes it already gets, plus Bean's turn in each chat it shows (its room's `turn`, #1923), onto a shell-side
// TaskStatus — the same bubbles and orb badge a local core shows. Home stays the polled count, kept apart
// so a poll can neither overwrite nor bring back a work job. A chat whose window is gone gets no pushes, and its delegates run
// on (#1926): one "Working…" bubble per chat, from its sidebar row's `activity.working` — or, when only its plan waits for the user, one that
// says so and keeps nothing awake (#1948). Dismissing is local: nothing goes back to
// the core (no new REMOTE_OPS).

/** The core expires a dropped shell after this (attachments.ts `DISCONNECT_GRACE_MS`) without `ended`
 * frames — the shell's running bubbles for it would spin forever. What still runs shows again on reattach (`seedRooms`). */
export const REMOTE_STALE_MS = 30 * 60_000;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): v is string => typeof v === "string";
const DELEGATE_TYPES = new Set(["started", "output", "done", "failed", "cancelled"]);
const LIVE_TYPES = new Set(["started", "output", "text", "turn-start", "consumed", "turn", "session", "ended"]);

/** A push payload, checked before it reaches a bubble: shape, and the envelope's chat is the payload's. */
function delegateEvent(mountId: string, p: unknown): DelegateEvent | undefined {
  if (!isObj(p) || !str(p.taskId) || !str(p.type) || !DELEGATE_TYPES.has(p.type) || p.mountId !== mountId) return undefined;
  if (p.type === "started" && !(str(p.projectPath) && str(p.instruction))) return undefined;
  if (p.type === "output" && !str(p.line)) return undefined;
  if (p.type === "failed" && !str(p.message)) return undefined;
  return p as unknown as DelegateEvent;
}
function liveEvent(mountId: string, p: unknown): LiveEvent | undefined {
  if (!isObj(p) || !str(p.sessionId) || !str(p.type) || !LIVE_TYPES.has(p.type) || p.mountId !== mountId) return undefined;
  if (!str(p.agent) || !Object.hasOwn(LIVE_AGENT_NAMES, p.agent)) return undefined;
  if (p.type === "started" && !str(p.projectPath)) return undefined;
  if (p.type === "output" && !str(p.line)) return undefined;
  if (p.type === "ended" && !(p.reason === "stopped" || p.reason === "ended" || p.reason === "failed")) return undefined;
  if (p.type === "ended" && p.error !== undefined && !str(p.error)) return undefined;
  return p as unknown as LiveEvent;
}

// The avatar is broadcast to every window: a remote bubble keeps its label (a folder name) and the
// fixed status lines task-status.ts writes, never the delegate's instruction, the session's full path or
// the agent's raw output and errors (they may carry paths) — those stay in the owning chat.
const FIXED_LINES = new Set(["Starting…", "Working…", "Waiting for you", "Turn stopped", "Turn failed", "Done", "Stopped",
  "Session ended", "Session ended on its own"]);
const generic = (j: TaskJob): TaskJob => (j.kind !== "delegate" && j.kind !== "live" ? j : {
  ...j, detail: "", line: FIXED_LINES.has(j.line) ? j.line : j.state === "failed" ? "Failed — details in the chat" : "Working…",
});

/** Keep-awake on a remote core: a delegate, or a live session in a turn, this shell's chats run there.
 * A session waiting for the user isn't work — it can sit there for hours. */
export const remoteWorking = (jobs: readonly TaskJob[]): boolean =>
  jobs.some((j) => j.state === "running" && !j.waiting && (j.kind === "delegate" || j.kind === "live"));

/** What a chat's row says goes on there: work, or a plan that only waits for the user. */
type RoomState = "working" | "checkpoint" | "paused";
const ROOM_LINES: Record<RoomState, string> = { working: "Working…", checkpoint: "Waiting for approval", paused: "Plan paused" };
const roomState = (a: { working?: unknown; plan?: unknown }): RoomState | undefined =>
  a.working === true ? "working" : a.plan === "checkpoint" || a.plan === "paused" ? a.plan : undefined;

export function createRemoteJobs(deps: {
  /** `working`: this shell keeps its machine awake for what runs there, shown by a bubble or not. */
  send: (jobs: TaskJob[], working: boolean) => void;
  timers?: { set: typeof setTimeout; clear: typeof clearTimeout };
  /** The thread a chat (mount) writes, as far as this shell saw (remote-core.ts). */
  chatOf?: (mountId: string) => string | undefined;
  /** Whether a chat window here has this chat: its own pushes make its bubbles. */
  holds?: (chatId: string) => boolean;
}) {
  const timers = deps.timers ?? { set: setTimeout, clear: clearTimeout };
  let home: TaskJob | undefined;
  /** Chats where something runs or a plan waits on the core, and since when the ones whose window went meanwhile show a bubble. */
  const rooms = new Map<string, RoomState>();
  const detached = new Map<string, number>();
  const list = (): TaskJob[] => {
    const jobs = work.list();
    // A delegate or agent this shell hears from in that chat already says so.
    const shown = [...detached].filter(([chatId]) => !remoteWorking(jobs.filter((j) => j.chatId === chatId)));
    return [...(home ? [home] : []), ...jobs.map(generic), ...shown.map(([chatId, startedAt]): TaskJob => {
      const state = rooms.get(chatId) ?? "working";
      return { id: `room:${chatId}`, kind: "delegate", name: "Chat", line: ROOM_LINES[state], detail: "", startedAt, state: "running", chatId, ...(state === "working" ? {} : { waiting: true }) };
    })];
  };
  const send = (): void => {
    const jobs = list();
    // A plan's command or note in a chat a window here has is no bubble: only its row says it runs.
    deps.send(jobs, remoteWorking(jobs) || [...rooms.values()].includes("working"));
  };
  const work = createTaskStatus(send, timers, deps.chatOf);
  let stale: ReturnType<typeof setTimeout> | undefined;
  /** Taken over, busy or mismatched: no failure is a bubble to chase — the core is another machine's now. */
  let gone = false;

  const clearWork = (): void => {
    const shown = detached.size > 0 || rooms.size > 0;
    rooms.clear();
    detached.clear();
    for (const j of work.list()) work.dismiss(j.id);
    if (shown) send();
  };
  /** Whether that ended anything. */
  const over = (chatId: string): boolean => { const was = rooms.delete(chatId); return detached.delete(chatId) || was; };
  const detach = (chatId: string): boolean => !detached.has(chatId) && detached.set(chatId, Date.now()) !== undefined;
  /** A later event for a job this shell no longer shows (cleared by a sweep, then a Take back resumed
   * past its acked `started`): rebuilt with a generic label, so `output`/`turn` or a failure don't drop
   * on the floor. */
  const ensure = (id: string, job: Omit<TaskJob, "id" | "line" | "detail" | "startedAt" | "state">): void => {
    if (!work.list().some((j) => j.id === id)) work.upsert(id, { ...job, line: "", startedAt: Date.now(), state: "running" });
  };

  return {
    list,
    /** A window here may have opened a chat: it shows its waiting plan itself. */
    tagChats: (): void => {
      work.tagChats();
      const here = [...detached.keys()].filter((id) => rooms.get(id) !== "working" && deps.holds?.(id));
      for (const id of here) detached.delete(id);
      if (here.length > 0) send();
    },
    /** The polled Home count's bubble (undefined = no posts). */
    setHome(job: TaskJob | undefined): void {
      home = job;
      send();
    },
    /** One per-chat push from the core; anything but a well-formed delegate/live event is ignored. */
    onPush(mountId: string, kind: string, payload: unknown): void {
      if (kind === "delegate") {
        const e = delegateEvent(mountId, payload);
        if (!e) return;
        if (e.type === "output" || e.type === "failed") ensure(e.taskId, { kind: "delegate", name: "delegate", mountId });
        applyDelegateJob(work, e);
      } else if (kind === "live") {
        const e = liveEvent(mountId, payload);
        if (!e) return;
        if (e.type === "output" || e.type === "turn-start" || e.type === "turn" || (e.type === "ended" && e.reason === "failed")) {
          ensure(`live:${e.sessionId}`, { kind: "live", agent: e.agent, name: LIVE_AGENT_NAMES[e.agent], mountId });
        }
        applyLiveJob(work, e);
      }
    },
    /** Bean's turn in a chat this shell shows, as its room says: "Thinking…" while one runs; a failure leaves a sticky bubble on that chat. */
    beanTurn(mountId: string, turn: { id: string } | undefined, failed = false): void {
      const id = `chat:${mountId}`;
      const shown = work.list().some((j) => j.id === id);
      if (!turn) { if (shown) work.dismiss(id); }
      else if (!shown) work.upsert(id, { kind: "chat", name: "Chat", line: "Thinking…", startedAt: Date.now(), state: "running", mountId });
      // The error text stays in the chat (it can carry paths): the bubble, broadcast to every window, says where.
      if (failed && !gone) work.error(`chat:error:${mountId}`, { kind: "chat", name: "Chat", line: "Failed — details in the chat", mountId });
    },
    dismiss: (id: unknown): void => { if (str(id)) work.dismiss(id); },
    /** A chat released on the core (window closed, reloaded or crashed, or the chat discarded): the core sends
     * nothing more for a mount it no longer holds. Failures stay; what runs on there shows by its chat. */
    releaseMount(mountId: string): void {
      const chatId = deps.chatOf?.(mountId);
      const on = chatId !== undefined && rooms.has(chatId) && !deps.holds?.(chatId) && detach(chatId);
      for (const j of work.list()) if (j.mountId === mountId && j.state === "running") work.dismiss(j.id);
      if (on) send();
    },
    /** A chat's sidebar row changed on the core (`roomListChanged`). */
    onRoomList(payload: unknown): void {
      if (!roomListChangeGuard(payload)) return;
      const e = payload as RoomListChange;
      if (e.kind === "refresh") return;
      const id = e.kind === "delete" ? e.id : e.row.id;
      const state = e.kind === "delete" ? undefined : roomState(e.row.activity);
      if (!state) { if (over(id)) send(); return; }
      const moved = rooms.get(id) !== state;
      rooms.set(id, state);
      if ((!deps.holds?.(id) && detach(id)) || moved) send();
    },
    /** Every chat as the core lists it on attach. A core that doesn't say what runs changes nothing. */
    seedRooms(rows: unknown): void {
      if (!Array.isArray(rows)) return;
      const known = rows.filter((r) => isObj(r) && str(r.id) && isObj(r.activity)) as { id: string; activity: { working?: unknown; plan?: unknown } }[];
      if (known.length === 0) return;
      const on = new Map(known.flatMap((r) => { const state = roomState(r.activity); return state ? [[r.id, state] as const] : []; }));
      for (const id of [...rooms.keys(), ...detached.keys()]) if (!on.has(id)) over(id);
      for (const [id, state] of on) {
        rooms.set(id, state);
        // One a window here has shows by its pushes, unless the sweep took its bubbles.
        if (!deps.holds?.(id) || (state === "working" && !work.list().some((j) => j.chatId === id && j.state === "running"))) detach(id);
      }
      // A delegate that ended while this shell was away too long to be told. An off-the-record chat isn't listed: not known.
      const idle = new Set(known.flatMap((r) => (on.get(r.id) === "working" ? [] : [r.id])));
      for (const j of work.list()) if (j.kind === "delegate" && j.state === "running" && j.chatId !== undefined && idle.has(j.chatId)) work.dismiss(j.id);
      send();
    },
    /** The connection's state: a core this shell lost for good (taken over, busy, mismatch) clears every
     * work bubble at once; reconnecting clears them only if it's still down after the core's grace. */
    onStatus(status: CoreStatus): void {
      if (status.kind !== "remote") return;
      gone = status.state === "revoked" || status.state === "busy" || status.state === "mismatch";
      if (gone) {
        if (stale !== undefined) { timers.clear(stale); stale = undefined; }
        clearWork();
      } else if (status.state === "reconnecting") {
        stale ??= timers.set(() => { stale = undefined; clearWork(); }, REMOTE_STALE_MS);
      } else if (status.state === "attached" && stale !== undefined) {
        timers.clear(stale);
        stale = undefined;
      }
    },
  };
}

export type RemoteJobs = ReturnType<typeof createRemoteJobs>;
