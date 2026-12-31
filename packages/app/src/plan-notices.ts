import type { PlanNotice, PlanUpdate } from "@bean/core";
import { planNotice, roomListChangeGuard, waitingNotice, type DelegateEvent, type PlanStateEvent, type RoomListChange } from "@bean/host";

type Notice = { key: string; body: string };
/** The chat a notice is about: by its id, or (one with none, or from an older core) by the window's mount in it. */
export interface NoticeChat { chatId?: string; mountId?: string }
type NoticeDeps = { focused: (chat: NoticeChat) => boolean; show: (chat: NoticeChat, body: string) => void };

/** A chat delegate run's desktop notification (#1561), from its mount's `delegate` push — same fixed,
 * output-free wording rule as plans. Only a run that ended on its own: the user's Stop is `cancelled`. */
export function delegateNotice(e: DelegateEvent): Notice | undefined {
  if (e.type === "done") return { key: e.taskId, body: "Agent run finished" };
  if (e.type === "failed") return { key: e.taskId, body: "Agent run failed" };
  return undefined;
}

/** Dedupe by key across replays; `show` only when the chat isn't in front of the user. `old` = no news, but not to be told later either. */
function createNotices(deps: NoticeDeps) {
  const seen = new Set<string>();
  return (chat: NoticeChat, n: Notice | undefined, old = false): void => {
    if (!n || seen.has(n.key)) return;
    seen.add(n.key);
    // shortcut: unbounded per shell run (a few keys per plan/run); prune if they ever run by the thousand.
    if (!old && !deps.focused(chat)) deps.show(chat, n.body);
  };
}

/** What a remote core's sidebar row says of its chat's plan. */
const noticeIn = (change: unknown): { chatId: string; notice: PlanNotice } | undefined => {
  if (!roomListChangeGuard(change)) return undefined;
  const c = change as RoomListChange;
  return c.kind === "upsert" && c.row.activity.planNotice ? { chatId: c.row.id, notice: c.row.activity.planNotice } : undefined;
};

export function createPlanNotices(deps: NoticeDeps) {
  const tell = createNotices(deps);
  let listed = false;
  return {
    /** A move of a chat's plan on this machine's core. */
    moved: (chatId: string, e: PlanUpdate): void => tell({ chatId }, planNotice(e)),
    /** A remote core's push to a window here. */
    pushed: (payload: unknown): void => { const e = payload as PlanStateEvent; if (e.mountId !== undefined) tell({ mountId: e.mountId }, planNotice(e)); },
    /** A remote core's sidebar row changed: its plan may wait in a chat no window here has. */
    listChanged: (change: unknown): void => { const r = noticeIn(change); if (r) tell(r, waitingNotice(r.notice)); },
    /** Every row, on each attach. What the first one lists was so before this app started: only a plan still waiting is news. */
    seed(rows: unknown): void {
      if (!Array.isArray(rows)) return;
      for (const row of rows) {
        const r = noticeIn({ kind: "upsert", row });
        if (r) tell(r, waitingNotice(r.notice), !listed && r.notice.state === "expired");
      }
      listed = true;
    },
  };
}

export const createDelegateNotices = (deps: NoticeDeps): (payload: unknown) => void => {
  const tell = createNotices(deps);
  return (payload) => {
    const e = payload as DelegateEvent;
    if (e.mountId !== undefined) tell({ mountId: e.mountId }, delegateNotice(e));
  };
};
