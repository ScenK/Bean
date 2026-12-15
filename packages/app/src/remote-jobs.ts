import {
  applyDelegateJob, applyLiveJob, createTaskStatus, LIVE_AGENT_NAMES,
  type DelegateEvent, type LiveEvent, type TaskJob,
} from "@bean/host";
import type { CoreStatus } from "./channels.js";

// A remote core's work on the avatar (#1440): the core sends no job feed, so the shell projects the
// per-chat `delegate`/`live` pushes it already gets, plus its own in-flight Bean turns, onto a shell-side
// TaskStatus — the same bubbles and orb badge a local core shows. Home stays the polled count, kept apart
// so a poll can neither overwrite nor bring back a work job. Dismissing is local: nothing goes back to
// the core (no new REMOTE_OPS).

/** The core expires a dropped shell after this (attachments.ts `DISCONNECT_GRACE_MS`) without `ended`
 * frames — the shell's running bubbles for it would spin forever. */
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
  return p as unknown as LiveEvent;
}

// The avatar is broadcast to every window: a remote bubble keeps its label (a folder name) but not
// the delegate's instruction or the live session's full project path.
const generic = (j: TaskJob): TaskJob => (j.kind === "delegate" || j.kind === "live" ? { ...j, detail: "" } : j);

export function createRemoteJobs(deps: {
  send: (jobs: TaskJob[]) => void;
  timers?: { set: typeof setTimeout; clear: typeof clearTimeout };
}) {
  const timers = deps.timers ?? { set: setTimeout, clear: clearTimeout };
  let home: TaskJob | undefined;
  const list = (): TaskJob[] => [...(home ? [home] : []), ...work.list().map(generic)];
  const work = createTaskStatus(() => deps.send(list()), timers);
  let stale: ReturnType<typeof setTimeout> | undefined;
  /** Taken over, busy or mismatched: a turn that fails after the clear (its call fails on the drop)
   * isn't a bubble to chase — the chat window says it, and the core is another machine's now. */
  let gone = false;

  const clearWork = (): void => { for (const j of work.list()) work.dismiss(j.id); };
  /** A later event for a job this shell no longer shows (cleared by a sweep, then a Take back resumed
   * past its acked `started`): rebuilt with a generic label, so `output`/`turn` don't drop on the floor. */
  const ensure = (id: string, job: Omit<TaskJob, "id" | "line" | "detail" | "startedAt" | "state">): void => {
    if (!work.list().some((j) => j.id === id)) work.upsert(id, { ...job, line: "", startedAt: Date.now(), state: "running" });
  };

  return {
    list,
    /** The polled Home count's bubble (undefined = no posts). */
    setHome(job: TaskJob | undefined): void {
      home = job;
      deps.send(list());
    },
    /** One per-chat push from the core; anything but a well-formed delegate/live event is ignored. */
    onPush(mountId: string, kind: string, payload: unknown): void {
      if (kind === "delegate") {
        const e = delegateEvent(mountId, payload);
        if (!e) return;
        if (e.type === "output") ensure(e.taskId, { kind: "delegate", name: "delegate", mountId });
        applyDelegateJob(work, e);
      } else if (kind === "live") {
        const e = liveEvent(mountId, payload);
        if (!e) return;
        if (e.type === "output" || e.type === "turn-start" || e.type === "turn") {
          ensure(`live:${e.sessionId}`, { kind: "live", agent: e.agent, name: LIVE_AGENT_NAMES[e.agent], mountId });
        }
        applyLiveJob(work, e);
      }
    },
    /** A Bean turn this shell sent: "Thinking…" while in flight; a failure leaves a sticky bubble on that chat. */
    chatTurn(mountId: string): (error?: string) => void {
      const id = `chat:${mountId}:${Date.now()}:${Math.random().toString(36).slice(2)}`;
      work.upsert(id, { kind: "chat", name: "Chat", line: "Thinking…", startedAt: Date.now(), state: "running", mountId });
      return (error) => {
        work.dismiss(id);
        if (error && !gone) work.error(`chat:error:${mountId}`, { kind: "chat", name: "Chat", line: error, detail: error, mountId });
      };
    },
    dismiss: (id: unknown): void => { if (str(id)) work.dismiss(id); },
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
