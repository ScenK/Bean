// Pure logic of the Desk (#1786): what each row says and offers, and which rows stay put.
import type { Routine, WorkCloseReason, WorkPage, WorkRow } from "@bean/core";
import type { RoutineStateView } from "@bean/host";
import type { DashboardRunTarget } from "../../../channels.js";

const DAY_MS = 24 * 3_600_000;

const day = (d: Date): string => d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
export const dayText = (iso: string): string => day(new Date(iso));
export const clock = (d: Date): string => `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
const sameDay = (a: Date, b: Date): boolean => a.toDateString() === b.toDateString();
/** "at 12:04", or "Dec 25, 12:04" on another day. */
export const atText = (iso: string, now: Date): string => {
  const d = new Date(iso);
  return sameDay(d, now) ? `at ${clock(d)}` : `${day(d)}, ${clock(d)}`;
};
/** A finished row's time column. */
export const doneAt = (iso: string, now: Date): string => (sameDay(new Date(iso), now) ? clock(new Date(iso)) : day(new Date(iso)));

export const things = (n: number): string => `${n} thing${n === 1 ? "" : "s"}`;
const needs = (n: number): string => (n === 0 ? "Nothing needs you" : `${things(n)} need${n === 1 ? "s" : ""} you`);

/** The heading. With a project filter on it always says what waits elsewhere. */
export function headingOf(waiting: WorkPage["waiting"], project: string | undefined): { text: string; elsewhere: number } {
  const total = waiting.reduce((n, w) => n + w.count, 0);
  if (project === undefined) return { text: needs(total), elsewhere: 0 };
  const here = waiting.find((w) => w.project === project)?.count ?? 0;
  const text = here === 0 ? `Nothing in ${project} needs you` : `${things(here)} in ${project} need${here === 1 ? "s" : ""} you`;
  return { text, elsewhere: total - here };
}

/** `ticket` opens its link, `openChat` its chat, `signal` what it waits on in Sprouts, `open`, `answer`, `review` and `read` its page; the rest act on the core. */
export type DeskAction = "ticket" | "answer" | "open" | "review" | "read" | "retry" | "dismiss" | "stop" | "runAnyway" | "signal" | "openChat" | "done";
export const ACTION_LABELS: Record<DeskAction, string> = {
  ticket: "Open the ticket", answer: "Answer", open: "Open", review: "Review", read: "Read", retry: "Retry", dismiss: "Close without finishing", stop: "Stop", runAnyway: "Run anyway", signal: "See the signal",
  openChat: "Open chat", done: "Done",
};

/** A ref's short form: "owner/repo#12" → "#12". */
export const shortRef = (ref: string): string => ref.match(/#[^#]+$/)?.[0] ?? ref;
/** Its ticket's link, when a browser can open it. */
export const ticketUrl = (w: WorkRow): string | undefined => (w.url && /^https?:\/\//i.test(w.url) ? w.url : undefined);

/** A work's title as it is shown. A chat's is the first thing said in it, so the agent it was for goes, and a
 * GitHub link is cut to its number. A number the title's own cut may have shortened stays a link. */
export function titleOf(w: Pick<WorkRow, "title" | "chat">): string {
  if (!w.chat) return w.title;
  return w.title
    .replace(/^(?:[@＠](?:bean|claude|codex|opencode|agy)(?![\w./-])\s*)+/i, "")
    .replace(/https?:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:issues|pull|discussions)\/(\d+)(?![\d…])(?:[/?#][\w/?#=&%-]*)?/gi, "#$1")
    .trim() || w.title;
}

export interface RowView { word: string; line: string; more?: string; actions: DeskAction[] }

const STUCK: Record<NonNullable<WorkRow["stuck"]>, { word: string; actions: DeskAction[] }> = {
  check: { word: "Stopped by a check", actions: ["open"] },
  cancelled: { word: "Cancelled", actions: ["dismiss"] },
  handoff: { word: "Not handed on", actions: ["dismiss"] },
  report: { word: "Report not fully used", actions: ["dismiss"] },
  failed: { word: "Failed", actions: ["retry", "open"] },
  interrupted: { word: "Interrupted", actions: ["retry", "open"] },
  stopped: { word: "Stopped", actions: ["retry", "dismiss"] },
  stalled: { word: "Stalled", actions: ["open"] },
  reopened: { word: "Reopened", actions: ["open"] },
};

/** What a chat's work offers (#1792): it is closed only while no agent works in it. */
export const chatActions = (chat: NonNullable<WorkRow["chat"]>): DeskAction[] => [...(chat.threadId ? ["openChat" as const] : []), ...(chat.running ? [] : ["done" as const])];

/** A row of "Waiting for you". */
export function waitingView(w: WorkRow, now: Date): RowView {
  if (w.chat) return { word: w.ask === "read" ? "Ready to read" : w.ask === "decide" ? "Waiting for you" : STUCK[w.stuck ?? "failed"].word, line: w.reason ?? "", actions: chatActions(w.chat) };
  // A retry under way, or waiting its turn: said beside why it's stuck, and not offered twice.
  const again = w.running ? `Running again. ${stepText(w, now)}` : w.queued ? "Queued to run again." : undefined;
  if (w.ask === "decide") return { word: "Needs your answer", line: w.reason ?? "", actions: [w.answerable ? "answer" : ticketUrl(w) ? "ticket" : "open"] };
  if (w.ask === "accept" || w.ask === "read") {
    const left = w.openChildren.map((c) => (c.ref ? shortRef(c.ref) : c.title));
    const more = [w.ask === "accept" && left.length > 0 ? `${left.length} still open: ${left.join(", ")}` : undefined, again].filter(Boolean).join(" · ");
    return { word: w.ask === "accept" ? "Ready to accept" : "Ready to read", line: w.summary ?? "", ...(more ? { more } : {}), actions: [w.ask === "accept" ? "review" : "read"] };
  }
  const { word, actions } = STUCK[w.stuck ?? "stalled"];
  const last = w.leg?.finishedAt ? ` Last: ${w.leg.routine} finished ${atText(w.leg.finishedAt, now)}.` : "";
  return {
    word, line: w.stuck === "stalled" ? `${w.reason}.${last}` : w.reason ?? "", ...(again ? { more: again } : {}),
    actions: actions.filter((a) => a !== "retry" || !again),
  };
}

export function elapsed(since: string, now: Date): string {
  const min = Math.max(0, Math.floor((now.getTime() - Date.parse(since)) / 60_000));
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${min % 60} min`;
}
const stepText = ({ running: r }: WorkRow, now: Date, who?: string): string =>
  r ? [`Step ${r.step} of ${r.steps}`, who, elapsed(r.startedAt, now)].filter(Boolean).join(" · ") : "";

/** A row of "In progress". `who` = who runs its step, as the Sprouts editor names them. */
export function movingView(w: WorkRow, now: Date, who?: string): { line: string; actions: DeskAction[] } {
  if (w.chat) return { line: [w.reason, w.chat.running ? elapsed(w.chat.startedAt, now) : ""].filter(Boolean).join(" · "), actions: chatActions(w.chat) };
  if (w.running) return { line: stepText(w, now, who), actions: ["stop"] };
  if (w.hold) return { line: w.hold.off ? w.hold.text : `On hold: ${w.hold.text}`, actions: [...(w.hold.canForce ? ["runAnyway" as const] : []), ...(w.hold.signal !== undefined ? ["signal" as const] : [])] };
  if (w.leg?.finishedAt) return { line: `${w.leg.routine} finished ${atText(w.leg.finishedAt, now)}. Waiting for the next sprout.`, actions: [] };
  return { line: w.reason ?? "Waiting for the next sprout.", actions: [] };
}

const CLOSED_BY: Record<Exclude<WorkCloseReason, "replaced">, string> = {
  accepted: "You accepted it", read: "You read it", auto: "Closed by itself", dismissed: "Closed without finishing", combined: "Combined with other work",
};
/** How a closed work ended. A replaced report closes as the newer one comes in, so its closing day is that one's. */
export const closedBy = (w: WorkRow): string =>
  !w.closeReason ? "Closed" : w.chat && w.closeReason === "accepted" ? "Done" : w.closeReason !== "replaced" ? CLOSED_BY[w.closeReason]
    : w.closedAt ? `Replaced by ${dayText(w.closedAt)}'s · not read` : "Replaced by a newer report · not read";

/** Where a work stands, in a few words. */
export const stateWord = (w: WorkRow, now: Date): string =>
  w.state === "waiting" ? waitingView(w, now).word : w.state === "closed" ? closedBy(w) : "In progress";

/** Opens the signal a work on hold waits on. */
export const openSignal = (w: WorkRow): void => { if (w.hold?.signal !== undefined) void window.bean.openComponent("routines", { view: "signals", signal: w.hold.signal }); };

/** The run a leg belongs to. Its record's own start, when the history still has it: Sprouts finds a run by that. */
export function runOf(leg: { routine?: string; runId?: string; startedAt: string }, states: Record<string, RoutineStateView>): DashboardRunTarget | undefined {
  if (!leg.routine) return undefined;
  const record = leg.runId ? states[leg.routine]?.history.find((r) => r.id === leg.runId) : undefined;
  return { routine: leg.routine, startedAt: record?.startedAt ?? leg.startedAt };
}

/** More unread reports than this fold into one line. */
const READS_SHOWN = 3;
/** A chat that is the owner's turn and nothing happened in for a day: it folds too. */
const idleChat = (w: WorkRow, now: Date): boolean =>
  w.state === "moving" && w.chat !== undefined && !w.chat.running && now.getTime() - Date.parse(w.updatedAt) >= DAY_MS;
export const idleText = (n: number): string => `${n} idle chat${n === 1 ? "" : "s"}`;

/** `gone` = it left the list while its section was held. */
export interface ShownRow { row: WorkRow; gone?: true; folded?: true }

/** The rows to draw. Held (the pointer or focus is in this section or one below it): every row keeps its
 * place, with its newest text; one that left stays as `gone`, unless the owner's own action took it, and
 * new ones wait. `more` = the owner asked for the next page: new ones go below. */
export function showRows(shown: readonly ShownRow[], next: readonly WorkRow[], held: boolean, acted: ReadonlySet<string>, more = false, at = new Date()): ShownRow[] {
  const report = (w: WorkRow): boolean => w.ask === "read" && !w.chat;
  const fold = next.filter(report).length > READS_SHOWN;
  const fresh = (row: WorkRow): ShownRow => ({ row, ...((fold && report(row)) || idleChat(row, at) ? { folded: true as const } : {}) });
  if (!held) return next.map(fresh);
  const now = new Map(next.map((w) => [w.id, w]));
  const kept = shown.flatMap((s): ShownRow[] => {
    const row = now.get(s.row.id);
    const folded = s.folded ? { folded: true as const } : {};
    return row ? [{ row, ...folded }] : acted.has(s.row.id) ? [] : [{ row: s.row, gone: true, ...folded }];
  });
  return more ? [...kept, ...next.filter((w) => !shown.some((s) => s.row.id === w.id)).map(fresh)] : kept;
}

/** How many works wait, undrawn, for a hold to end: each once. One that changed section counts, though its old row still shows. */
export function undrawn(sections: readonly { rows: readonly ShownRow[]; next: readonly WorkRow[] }[]): number {
  return new Set(sections.flatMap(({ rows, next }) => {
    const drawn = new Set(rows.map((r) => r.row.id));
    return next.filter((w) => !drawn.has(w.id)).map((w) => w.id);
  })).size;
}
export const undrawnText = (n: number): string => `${n} new. ${n === 1 ? "It shows" : "They show"} when you leave the list.`;

/** "6 reports to read, oldest Dec 19" */
export function foldText(rows: readonly WorkRow[]): string {
  const oldest = rows.map((w) => w.leg?.finishedAt ?? w.updatedAt).sort()[0];
  return `${rows.length} report${rows.length === 1 ? "" : "s"} to read${oldest ? `, oldest ${day(new Date(oldest))}` : ""}`;
}

/** The footer: the sprouts whose checks found nothing in the last day, and the watches that can't check. */
export function checksOf(routines: readonly Routine[], states: Record<string, RoutineStateView>, now: Date): { quiet: number; failing: string[] } {
  const recent = (iso: string | undefined): boolean => iso !== undefined && now.getTime() - Date.parse(iso) < DAY_MS;
  const on = routines.filter((r) => r.enabled);
  const failing = on.filter((r) => r.watch && states[r.name]?.pollError).map((r) => r.name);
  const quiet = on.filter((r) => {
    const s = states[r.name];
    if (!s || failing.includes(r.name) || (s.queue?.pending ?? 0) + (s.queue?.running ?? 0) + s.runningCount > 0) return false;
    const runs = s.history.filter((h) => recent(h.finishedAt));
    return runs.every((h) => h.quiet !== undefined && h.status === "ok") && (runs.length > 0 || (r.watch !== undefined && recent(s.lastPoll)));
  }).length;
  return { quiet, failing };
}

/** What the first open says, with the day the first work was made. */
export function trackedText(since: string | undefined, now: Date): string {
  const from = since ? new Date(since) : now;
  return `Work is tracked from ${sameDay(from, now) ? "today, " : ""}${day(from)}. Earlier runs are in each sprout's History.`;
}

/** `since` for "Recently finished": the last visit, at least the last 24 hours. */
export const recentSince = (lastVisit: string | undefined, now: Date): string =>
  new Date(Math.min(now.getTime() - DAY_MS, Date.parse(lastVisit ?? "") || Infinity)).toISOString();
