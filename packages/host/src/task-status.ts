// What the avatar's status bubbles show: one entry per thing Bean is working on (design 2a) —
// delegate tasks, routine runs, chat turns — plus failures, so a glance says Bean is alive or
// broken. Main owns the list and pushes the whole thing on every change.
// Browser-safe: the avatar renderer bundles this file, so value imports stay node-free (types only).
import type { LiveCli, RoutineHostStatus } from "@bean/core";
import type { ChatopsBot } from "./chatops-servers.js";
import type { DelegateEvent } from "./delegate-tasks.js";
import type { LiveEvent } from "./live-tasks.js";
import type { LOCAL_SHELL } from "./shell-ops.js";

export interface TaskJob {
  id: string;
  kind: "delegate" | "routine" | "chat" | "bot" | "reminder" | "memory" | "live" | "home";
  /** A desktop live session's agent — the pet wears its badge while the job runs. */
  agent?: LiveCli;
  name: string;
  /** One-line status: latest delegate output line, or the routine's current step label. */
  line: string;
  /** Shown when the bubble is expanded: the delegate's instruction. */
  detail: string;
  /** Routine step labels; `step` indexes the one running now. */
  steps?: string[];
  step?: number;
  startedAt: number;
  state: "running" | "done" | "failed";
  /** A running live session idle between turns, waiting on the user: the orb rests, no caret. */
  waiting?: boolean;
  /** Repeats merged into one error bubble (see `error()`); absent means 1. The Home bubble: its
   * pending post count. */
  count?: number;
  /** The desktop chat (mount id) that owns a delegate or live session — what its click opens. */
  mountId?: string;
  /** That chat's thread id, once it has one: a click opens it even when the mount died with its window (#1887). */
  chatId?: string;
  /** The shell whose window it was started in (LOCAL_SHELL = this computer), when known; an off-the-record chat's owner. */
  ownerShellId?: string;
  /** It is an off-the-record chat's: shown to `ownerShellId` alone, and named nowhere else (`visibleJobs`, `busyWork`, `jobLogger`). */
  private?: true;
  /** The Discord/Teams conversation a bot's live session runs in — its click opens that synced chat. */
  synced?: { surface: ChatopsBot; conversationId: string };
  /** A sprout run's own name, from the host's start event (`name` may be a todo's text) — what its
   * Stop stops. */
  routine?: string;
  /** That run's record id: finds the job of a work's leg, and is what a finished bubble's click opens. */
  runId?: string;
}

// How long a finished (or user-stopped) bubble stays before it clears (the design said a minute;
// 10s proved enough to notice the result). Failures don't linger-and-clear: they stay until the
// user clicks them away, since a failure that happened while you were away is the one to see.
export const FINISHED_LINGER_MS = 10_000;

const HERE: typeof LOCAL_SHELL = "local"; // no value import (above)

/** Whose a job is: set as it starts, and again when its chat goes off the record. */
export type JobOwner = Pick<TaskJob, "ownerShellId" | "private">;

/** The jobs `shell` may show: another shell's off-the-record chat has none there. */
export const visibleJobs = (jobs: readonly TaskJob[], shell: string): TaskJob[] => jobs.filter((j) => !j.private || j.ownerShellId === shell);

export function createTaskStatus(
  send: (jobs: TaskJob[]) => void,
  timers: { set: typeof setTimeout; clear: typeof clearTimeout } = { set: setTimeout, clear: clearTimeout },
  /** The thread a chat (mount) writes now; undefined = none yet, or off the record. */
  chatOf: (mountId: string) => string | undefined = () => undefined,
) {
  const jobs = new Map<string, TaskJob>();
  const lingers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Fills in the thread of jobs that don't have one yet; it stays after the mount is released. */
  const tag = (): boolean => {
    let changed = false;
    for (const [id, j] of jobs) {
      const chatId = j.mountId !== undefined && j.chatId === undefined ? chatOf(j.mountId) : undefined;
      if (chatId !== undefined) { jobs.set(id, { ...j, chatId }); changed = true; }
    }
    return changed;
  };
  const push = (): void => { tag(); send([...jobs.values()]); };

  /** No bubble here shows it, so nobody could dismiss it: its failure clears like any end. */
  const hidden = (j: JobOwner): boolean => j.private === true && j.ownerShellId !== HERE;

  return {
    /** Every job, off-the-record chats' of any shell too: for keep-awake and busy checks, never to be shown as it is. */
    list: (): TaskJob[] => [...jobs.values()],
    /** What `shell`'s bubbles show. */
    visibleFor: (shell: string): TaskJob[] => visibleJobs([...jobs.values()], shell),
    /** A chat went off the record for `owner`'s shell: its running jobs are that shell's alone from here, and what is over goes. */
    goPrivate(owner: string, of: (j: TaskJob) => boolean): void {
      let changed = false;
      for (const [id, j] of [...jobs]) {
        if (!of(j)) continue;
        changed = true;
        if (j.state === "running") { jobs.set(id, { ...j, ownerShellId: owner, private: true }); continue; }
        timers.clear(lingers.get(id));
        lingers.delete(id);
        jobs.delete(id);
      }
      if (changed) push();
    },
    /** A chat got its thread (its first save): its bubbles learn it. */
    tagChats(): void { if (tag()) send([...jobs.values()]); },
    /** Create (needs every field) or patch an existing job. A patch for an unknown id is dropped. */
    upsert(id: string, patch: Partial<Omit<TaskJob, "id">>): void {
      const cur = jobs.get(id);
      if (!cur && !(patch.kind && patch.name !== undefined)) return;
      const t = lingers.get(id);
      if (t !== undefined) { timers.clear(t); lingers.delete(id); } // a rerun revives it
      jobs.set(id, { line: "", detail: "", startedAt: Date.now(), state: "running", ...cur, ...("mountId" in patch && patch.mountId !== cur?.mountId ? { chatId: undefined } : {}), ...patch, id } as TaskJob);
      push();
    },
    /** `sticky` (default: failed) keeps the bubble until dismiss(); otherwise it lingers briefly.
     * `patch` lands with the state change (one push). */
    finish(id: string, state: "done" | "failed", line: string, sticky = state === "failed", patch: Partial<Omit<TaskJob, "id">> = {}): void {
      const cur = jobs.get(id);
      if (!cur) return;
      jobs.set(id, { ...cur, ...patch, state, line });
      push();
      const prev = lingers.get(id);
      if (prev !== undefined) { timers.clear(prev); lingers.delete(id); }
      if (!sticky || hidden(cur)) lingers.set(id, timers.set(() => { lingers.delete(id); jobs.delete(id); push(); }, FINISHED_LINGER_MS));
    },
    /** A standalone failure. Reusing an id that's already showing an error bumps its count
     * instead of stacking another bubble — a crash loop stays one bubble. */
    error(id: string, e: { kind: TaskJob["kind"]; name: string; line: string; detail?: string; mountId?: string } & JobOwner): void {
      if (hidden(e)) return;
      const cur = jobs.get(id);
      const count = cur?.state === "failed" ? (cur.count ?? 1) + 1 : 1;
      const t = lingers.get(id);
      if (t !== undefined) { timers.clear(t); lingers.delete(id); }
      jobs.set(id, { detail: "", ...e, id, startedAt: Date.now(), state: "failed", count });
      push();
    },
    dismiss(id: string): void {
      const t = lingers.get(id);
      if (t !== undefined) { timers.clear(t); lingers.delete(id); }
      if (jobs.delete(id)) push();
    },
  };
}

export type TaskStatus = ReturnType<typeof createTaskStatus>;

/** The avatar's Home bubble (#961): one job while posts are pending, named after the persona (#1001). Never "running" — no spinner,
 * Stop, keep-awake or update block — and never lingers: only a recount to zero removes it. The local
 * host and a remote shell (which polls `homePending`) both build it here. */
export const HOME_JOB_ID = "home:posts";
export const homeJob = (count: number, name: string, startedAt = Date.now()): TaskJob => ({
  id: HOME_JOB_ID, kind: "home", name, line: `${name} has ${count} post${count === 1 ? "" : "s"} for you`,
  detail: "", startedAt, state: "done", count,
});

/** A stopping sprout bubble's line — the renderer disables its Stop on it. */
export const STOPPING_LINE = "Stopping…";

/** Core's routine host events onto the registry, plus the user's Stop: `stopping(routine, run?)` turns that
 * sprout's running bubbles (or only `run`'s, by bubble id) to "Stopping…" at once, and later step events can't overwrite it. A
 * stopped finish lingers and clears like a delegate's Stop — it isn't a failure to chase. */
export function createRoutineBubbles(status: TaskStatus) {
  const stopping = new Set<string>(); // bubble ids
  return {
    onStatus(e: RoutineHostStatus): void {
      if (e.type === "start") {
        stopping.delete(e.id);
        status.upsert(e.id, { kind: "routine", name: e.name, routine: e.routine, runId: e.runId, line: e.steps[0] ?? "", detail: e.detail, steps: e.steps, step: 0, startedAt: e.startedAt, state: "running" });
      } else if (e.type === "step") {
        if (!stopping.has(e.id)) status.upsert(e.id, { step: e.step, line: e.line });
      } else {
        stopping.delete(e.id);
        status.finish(e.id, e.state, e.line, e.stopped ? false : undefined);
      }
    },
    stopping(routine: string, run?: string): void {
      for (const j of status.list()) {
        if (j.kind !== "routine" || j.routine !== routine || j.state !== "running" || (run !== undefined && j.id !== run)) continue;
        stopping.add(j.id);
        status.upsert(j.id, { line: STOPPING_LINE });
      }
    },
  };
}

export const LIVE_AGENT_NAMES: Record<LiveCli, string> = { claude: "Claude Code", codex: "Codex", opencode: "opencode", agy: "Antigravity" };

// node:path's basename, without node:path (this file ships to the browser).
const pathTail = (p: string): string => p.split(/[\\/]/).filter(Boolean).pop() ?? "";

/** A chat delegate's events onto its bubble. */
export function applyDelegateJob(status: TaskStatus, event: DelegateEvent, owner: JobOwner = {}): void {
  if (event.type === "started") {
    status.upsert(event.taskId, {
      kind: "delegate", name: (event.projectPath && pathTail(event.projectPath)) || "delegate",
      line: "Starting…", detail: event.instruction, startedAt: Date.now(), state: "running", ...owner,
      ...(event.mountId ? { mountId: event.mountId } : {}),
    });
  } else if (event.type === "output") {
    const line = event.line.trim();
    if (line) status.upsert(event.taskId, { line });
  } else if (event.type === "done") status.finish(event.taskId, "done", "Done");
  else if (event.type === "failed") status.finish(event.taskId, "failed", event.message);
  else status.finish(event.taskId, "failed", "Stopped", false); // the user's own Stop isn't a failure to chase
}

/** #1588: a linked chat's session bubble names its Discord thread and opens through it, never its mount — the
 * chat it started in may be gone by the click (a detached session has none). The window shows the bound chat. */
export function applyBoundLiveJob(status: TaskStatus, sessionId: string, agent: LiveCli, title: string, conversationId: string, coreName: string): void {
  status.upsert(`live:${sessionId}`, { name: `${LIVE_AGENT_NAMES[agent]} · #${title} · on ${coreName}`, mountId: undefined, synced: { surface: "discord", conversationId } });
}

/** A desktop live session's events onto its bubble. Between turns it stays running but `waiting`. `chatId` = what the bubble of one no
 * window holds opens. */
export function applyLiveJob(status: TaskStatus, event: LiveEvent, chatId?: string, owner: JobOwner = {}): void {
  const id = `live:${event.sessionId}`;
  if (event.type === "started") {
    const waiting = event.waiting === true; // a lazy resume: nothing runs until the user sends
    status.upsert(id, {
      kind: "live", agent: event.agent, name: `${LIVE_AGENT_NAMES[event.agent]} · ${pathTail(event.projectPath) || "scratch"}`,
      line: waiting ? "Waiting for you" : "Starting…", detail: event.projectPath, startedAt: Date.now(), state: "running", ...owner,
      ...(event.mountId ? { mountId: event.mountId } : { mountId: undefined, ...(chatId !== undefined ? { chatId } : {}) }), waiting,
    });
  } else if (event.type === "turn-start") status.upsert(id, { line: "Working…", waiting: false });
  else if (event.type === "output") {
    const line = event.line.trim();
    if (line) status.upsert(id, { line, waiting: false });
  } else if (event.type === "turn") {
    status.upsert(id, { line: event.interrupted ? "Turn stopped" : event.failed ? "Turn failed" : "Waiting for you", waiting: true });
  } else if (event.type === "ended") {
    if (event.reason === "failed") status.finish(id, "failed", event.error ?? "Session died", undefined, { waiting: false });
    else status.finish(id, "done", event.reason === "stopped" ? "Session ended" : "Session ended on its own", false, { waiting: false });
  } // session / text / consumed are for the chat window only
}
