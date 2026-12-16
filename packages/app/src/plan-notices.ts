import type { PlanStateEvent } from "@bean/host";

/** A chat plan's desktop notification (#1456), from its mount's `plan` push — fixed wording only: no
 * agent output, command output or note body ever reaches the OS notification center. Notifies on the
 * finish and on a pause/failure the user didn't cause; never on their own Pause, Stop or steering. */
export function planNotice(e: PlanStateEvent): { key: string; body: string } | undefined {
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

/** Dedupe by plan across replays; `show` only when the chat isn't in front of the user. */
export function createPlanNotices(deps: { focused: (mountId: string) => boolean; show: (mountId: string, body: string) => void }) {
  const seen = new Set<string>();
  return (payload: unknown): void => {
    const e = payload as PlanStateEvent;
    const n = planNotice(e);
    if (!n || seen.has(n.key)) return;
    seen.add(n.key);
    // shortcut: unbounded per shell run (a few keys per plan); prune by planId if plans ever run by the thousand.
    if (!deps.focused(e.mountId)) deps.show(e.mountId, n.body);
  };
}
