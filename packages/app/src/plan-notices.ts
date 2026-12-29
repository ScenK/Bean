import { delegateNotice, planNotice, type Notice } from "@bean/host";

type NoticeDeps = { focused: (mountId: string) => boolean; show: (mountId: string, body: string) => void };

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
