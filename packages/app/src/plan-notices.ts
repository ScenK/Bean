import type { DelegateEvent, PlanStateEvent } from "@bean/host";

type Notice = { key: string; body: string };
type NoticeDeps = { focused: (mountId: string) => boolean; show: (mountId: string, body: string) => void };

/** A chat plan's desktop notification (#1456), from its mount's `plan` push — fixed wording only: no
 * agent output, command output or note body ever reaches the OS notification center. Notifies on the
 * finish and on a pause/failure the user didn't cause; never on their own Pause, Stop or steering. */
export function planNotice(e: PlanStateEvent): Notice | undefined {
  if (e.cause !== "system") return undefined;
  const n = e.steps.length;
  if (e.state === "done") return { key: `${e.planId}:done`, body: `Plan finished · ${n} step${n === 1 ? "" : "s"}` };
  if ((e.state === "paused" || e.state === "checkpoint") && e.stepIndex !== null) {
    // Once per pause: a remote replay of the same state (same generation) never notifies twice.
    return { key: `${e.planId}:${e.generation}:${e.stepIndex}`, body: e.state === "checkpoint" ? `Plan waiting for approval at step ${e.stepIndex + 1}` : `Plan paused at step ${e.stepIndex + 1}` };
  }
  if (e.state === "failed") return { key: `${e.planId}:failed`, body: "Plan stopped — a step failed" };
  return undefined;
}

/** A chat delegate run's desktop notification (#1561), from its mount's `delegate` push — same fixed,
 * output-free wording rule as plans. Only a run that ended on its own: the user's Stop is `cancelled`. */
export function delegateNotice(e: DelegateEvent): Notice | undefined {
  if (e.type === "done") return { key: e.taskId, body: "Agent run finished" };
  if (e.type === "failed") return { key: e.taskId, body: "Agent run failed" };
  return undefined;
}

/** Dedupe by key across replays; `show` only when the chat isn't in front of the user. */
function createNotices<E extends { mountId?: string }>(notice: (e: E) => Notice | undefined, deps: NoticeDeps) {
  const seen = new Set<string>();
  return (payload: unknown): void => {
    const e = payload as E;
    const n = notice(e);
    if (!n || e.mountId === undefined || seen.has(n.key)) return;
    seen.add(n.key);
    // shortcut: unbounded per shell run (a few keys per plan/run); prune if they ever run by the thousand.
    if (!deps.focused(e.mountId)) deps.show(e.mountId, n.body);
  };
}

export const createPlanNotices = (deps: NoticeDeps): (payload: unknown) => void => createNotices(planNotice, deps);
export const createDelegateNotices = (deps: NoticeDeps): (payload: unknown) => void => createNotices(delegateNotice, deps);
