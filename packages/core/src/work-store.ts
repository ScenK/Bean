// packages/core/src/work-store.ts
// A piece of work (#1776): what groups the sprout runs of one ticket. Its state is derived from its
// entries, never set by a caller. Every writer runs on the caller's handle and opens no transaction,
// so an entry can share the one that changes its todo or run.
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { STOPPED_BY_YOU } from "./command-step.js";
import { projectsFile, routinesDir } from "./config.js";
import type { RoutineAsks } from "./coordination-types.js";
import { openDb, transaction } from "./db.js";
import type { CliName } from "./launcher.js";
import { interruptedProgress, isPlanStateOver, type PlanProgress } from "./plan-progress.js";
import { loadProjects } from "./project-registry.js";
import { loadRoutines } from "./routine-store.js";
import { projectForFolder } from "./usage-sections.js";
import { filesOf, storeFile, type NotKept, type WorkFile } from "./work-files.js";
import { capNotKept, type RunReport, type WorkLine } from "./work-out.js";

export type WorkState = "moving" | "waiting" | "closed";
export type WorkAsk = "decide" | "stuck" | "accept" | "read";
export type WorkCloseReason = "accepted" | "read" | "auto" | "dismissed" | "replaced" | "combined";
export type LegStatus = "queued" | "running" | SettledLegStatus;
export type SettledLegStatus = "ok" | "quiet" | "failed" | "needs-attention" | "stopped" | "interrupted" | "cancelled";
/** What a sprout's successful run asks for. */
export type LegAsk = RoutineAsks["for"];

export interface Work {
  id: string;
  title: string;
  project?: string;
  state: WorkState;
  ask?: WorkAsk;
  closeReason?: WorkCloseReason;
  parentId?: string;
  /** The closed work this one picks up again. */
  followsId?: string;
  origin: "sprout" | "chat";
  routine?: string;
  threadId?: string;
  combinedInto?: string;
  createdAt: string;
  updatedAt: string;
  closedAt?: string;
}

/** The ticket an entry is about: a combined work (#1794) has several. Null = none, it came from work without one; absent = its work's own. */
export type TicketRef = string | null;

/** `step` = its number in the sprout, from 1. */
export interface LegOutlineStep { who: string; label: string; ok: boolean; step?: number; verdict?: string; round?: number }
export interface LegPayload {
  /** The value in force; absent = the sprout declares nothing. */
  asks?: LegAsk;
  /** With `asks: "read"`: going well, it takes the place of its sprout's older unread reports. */
  series?: true;
  /** A newer report of its series took its place. */
  replaced?: true;
  /** What its run hands on: `pending` = not decided yet, `sent` = on its way, `none` = nothing (any more). */
  handoff?: "pending" | "sent" | "none";
  summary?: string;
  outline?: LegOutlineStep[];
  /** Why the leg needs the owner, even when its run went well (a refused handoff). */
  problem?: string;
  /** When its handoff was lost: only a try of its sprout that started later answers that. */
  problemAt?: string;
  /** Files its run handed in that Bean didn't keep. */
  notKept?: NotKept[];
  /** On a quiet leg: nothing is wrong any more, so it uses up its sprout's failure as an ok leg would. */
  clears?: true;
  /** On a chat's work: the agent whose turn it is. */
  agent?: CliName;
  /** The owner has seen how this turn of a chat's agent ended. */
  seen?: true;
  ref?: TicketRef;
}
/** What a leg keeps of its sprout's `asks` as its run was admitted. */
export type AdmittedAsks = Pick<LegPayload, "asks" | "series">;
/** What a run tells about the leg it settles. */
export interface LegRun { runId?: string; summary?: string; outline?: LegOutlineStep[]; handoff?: "pending"; report?: RunReport }
/** `choices` = one per question, null = something else, said in `note`. */
export interface QuestionSettlement { by: "desk" | "ticket" | "replaced"; at: string; choices?: (number | null)[]; note?: string }
export interface QuestionPayload {
  title: string;
  questions: { text: string; options: string[]; recommended?: number }[];
  defaultAt?: string;
  settled?: QuestionSettlement;
  ref?: TicketRef;
}
export interface VerdictPayload {
  action: "accepted" | "read" | "dismissed" | "sent-back" | "reopened";
  text?: string;
  /** The sprout a send-back, or the request for a new ticket, went to. */
  to?: string;
  /** The entry it responds to. */
  answers?: string;
}

/** `side` = the works it was on when they were combined (#1794), the first one first, joined by "/"; absent = added since. */
interface EntryBase { id: string; workId: string; runId?: string; todoId?: string; routine?: string; startedAt: string; finishedAt?: string; side?: string }
export type WorkLeg = EntryBase & { kind: "leg"; status: LegStatus; payload: LegPayload };
export type WorkQuestion = EntryBase & { kind: "question"; payload: QuestionPayload };
export type WorkVerdict = EntryBase & { kind: "verdict"; payload: VerdictPayload };
/** A plan that ran in a chat (#1793); `finishedAt` = it is over. */
export type WorkPlan = EntryBase & { kind: "plan"; payload: PlanProgress & { seen?: true } };
export type WorkEntry = WorkLeg | WorkQuestion | WorkVerdict | WorkPlan;

export interface DerivedState {
  state: WorkState;
  ask?: WorkAsk;
  closeReason?: WorkCloseReason;
  /** The leg or question that asks. */
  entryId?: string;
  reason?: string;
  /** A leg is queued or running. */
  live: boolean;
  /** When a work that is `moving` with no live leg last moved; absent = when it was made. */
  since?: string;
}

/** A work between steps shows as stuck after this long. */
export const WORK_STALL_MS = 48 * 3_600_000;
export const LEG_SUMMARY_MAX = 2_000;
export const LEG_OUTLINE_MAX = 40;

const isLive = (l: WorkLeg): boolean => l.status === "queued" || l.status === "running";
const isStuck = (l: WorkLeg): boolean => !isLive(l) && ((l.status !== "ok" && l.status !== "quiet") || l.payload.problem !== undefined);
/** Its run's handoff hasn't reached the next sprout's leg yet. */
const handsOn = (l: WorkLeg): boolean => l.payload.handoff === "pending" || l.payload.handoff === "sent";
/** A quiet leg changes nothing, unless it clears a failure or its run hands on. */
const counts = (l: WorkLeg): boolean => l.status !== "quiet" || l.payload.clears === true || l.payload.problem !== undefined || handsOn(l);

/** `own` = one sprout's legs in order. Those whose handoff was lost, with no later try since: a task that
 * was already going then (the same drain, a parallel worker) is no answer to it. */
const unanswered = (own: readonly WorkLeg[]): WorkLeg[] => own.filter((l, i) => {
  const at = l.payload.problemAt;
  return at !== undefined && !own.slice(i + 1).some((o) => !isLive(o) && o.startedAt >= at);
});

/** Strongest first. */
const STRENGTH = ["stuck", "decide", "accept", "read", "pass", "replaced", "close"] as const;
type Result = (typeof STRENGTH)[number];

/** Neither came from the other half of a combined work. */
export const sameSide = (a: WorkEntry, b: WorkEntry): boolean => (a.side ?? "").endsWith(b.side ?? "") || (b.side ?? "").endsWith(a.side ?? "");

/** One path per side of a combined work (#1794), each with what was added since; any other work is one path. */
function pathsOf(entries: readonly WorkEntry[]): (readonly WorkEntry[])[] {
  const sides = [...new Set(entries.map((e) => e.side ?? ""))];
  if (sides.length < 2) return [entries];
  return sides.filter((s) => !sides.some((o) => o !== s && o.endsWith(s))).map((s) => entries.filter((e) => s.endsWith(e.side ?? "")));
}

/** `entries` in the order they were added. That order, not the finishing order, decides what is later.
 * A combined work asks for whatever one of its paths asks for, so combining settles nothing by itself. */
export function deriveState(entries: readonly WorkEntry[]): DerivedState {
  const all = pathsOf(entries).map(derivePath);
  if (all.length === 1) return all[0]!;
  const live = all.some((d) => d.live);
  // "Reopened" names no entry: what the other path asks says more.
  const rank = (d: DerivedState): number => (d.entryId === undefined ? STRENGTH.length : STRENGTH.findIndex((s) => s === d.ask));
  const place = (d: DerivedState): number => entries.findIndex((e) => e.id === d.entryId);
  const waiting = all.filter((d) => d.state === "waiting").sort((a, b) => rank(a) - rank(b) || place(b) - place(a))[0];
  if (waiting) return { ...waiting, live };
  const moving = all.filter((d) => d.state === "moving").sort((a, b) => ((a.since ?? "") < (b.since ?? "") ? 1 : -1))[0];
  if (moving) return { ...moving, live };
  return all.find((d) => d.closeReason !== "replaced") ?? all[0]!;
}

function derivePath(entries: readonly WorkEntry[]): DerivedState {
  const verdicts = entries.filter((e) => e.kind === "verdict");
  const last = verdicts.at(-1);
  const action = last?.payload.action;
  if (action === "accepted" || action === "read" || action === "dismissed") return { state: "closed", closeReason: action, live: false };

  // Outstanding: added after the last verdict, or a leg that was still going when it was given.
  const from = last ? entries.indexOf(last) : -1;
  // Reopening also brings back what the undone verdict answered. After an automatic close there is none.
  const undone = action === "reopened" ? verdicts.at(-2)?.payload : undefined;
  const broughtBack = undone && undone.action !== "sent-back" ? undone.answers : undefined;
  const outstanding = entries.filter((e, i) => i > from || e.id === broughtBack
    || (e.kind === "leg" && (e.finishedAt === undefined || e.finishedAt > last!.startedAt)));
  const legs = outstanding.filter((e) => e.kind === "leg").filter(counts);
  const live = legs.some(isLive);
  // The answer to a send-back asks to accept until the owner's next verdict. One that was accepted and reopened still does.
  const mustAccept = (l: WorkLeg): boolean => action === "sent-back" || (undone?.action === "accepted" && l.id === broughtBack);

  const results: { result: Result; entry: WorkLeg | WorkQuestion }[] = [];
  for (const q of outstanding) if (q.kind === "question" && !q.payload.settled) results.push({ result: "decide", entry: q });
  for (const routine of new Set(legs.map((l) => l.routine))) {
    const own = legs.filter((l) => l.routine === routine);
    // Its other tasks on this work: what they hand on, or couldn't, counts beside its latest leg.
    for (const l of unanswered(own)) results.push({ result: "stuck", entry: l });
    for (const l of own) if (!isLive(l) && handsOn(l)) results.push({ result: "pass", entry: l });
    let leg = own.at(-1)!;
    if (isLive(leg)) {
      // A retry under way doesn't clear a failure; any other earlier result is superseded.
      const settled = own.findLast((l) => !isLive(l));
      if (!settled || !isStuck(settled)) continue;
      leg = settled;
    }
    if (isStuck(leg)) { results.push({ result: "stuck", entry: leg }); continue; }
    let result: Result = leg.status === "quiet" ? "close" : leg.payload.replaced && !mustAccept(leg) ? "replaced" : leg.payload.asks ?? "close";
    if (result === "close") {
      if (handsOn(leg)) result = "pass";
      else if (mustAccept(leg)) result = "accept";
    }
    if (result === "read" && mustAccept(leg)) result = "accept";
    if (result === "pass" && !handsOn(leg) && legs.indexOf(leg) < legs.findLastIndex((l) => l.routine !== routine)) continue;
    results.push({ result, entry: leg });
  }

  // Reopened with no ask to bring back: that asks until a new leg is added, whatever an older leg still going comes to.
  const reopened = action === "reopened" && !results.some((r) => r.entry.id === broughtBack) && !legs.some((l) => entries.indexOf(l) > from);
  const strongest = STRENGTH.find((s) => results.some((r) => r.result === s));
  const top = results.findLast((r) => r.result === strongest)?.entry;
  // A failure of such an older leg says more, and can be retried.
  if (reopened && strongest !== "stuck") return { state: "waiting", ask: "stuck", reason: "Reopened", live };
  if (strongest && strongest !== "pass" && strongest !== "close" && strongest !== "replaced") {
    const reason = top?.kind === "leg" ? top.payload.problem : undefined;
    return { state: "waiting", ask: strongest, entryId: top!.id, ...(reason ? { reason } : {}), live };
  }
  if (live) return { state: "moving", live };
  if (strongest === "close") return { state: "closed", closeReason: "auto", live };
  if (strongest === "replaced") return { state: "closed", closeReason: "replaced", live };
  if (strongest === "pass") return { state: "moving", live, ...(top!.finishedAt ? { since: top!.finishedAt } : {}) };
  // A used-up pass or a settled question leaves nothing outstanding but did move the work.
  const since = outstanding.findLast((e) => e.kind !== "leg" || e.status !== "quiet")?.finishedAt ?? last?.startedAt;
  return { state: "moving", live, ...(since ? { since } : { reason: "Not started" }) };
}

/** A chat's work (#1792): one leg per turn of an agent, open until the owner says Done, reopened by the next turn.
 * A plan (#1793) counts like one long turn, and speaks for the turns it took. */
function deriveChat(entries: readonly WorkEntry[]): DerivedState {
  const turns = entries.filter((e) => e.kind === "leg" || e.kind === "plan");
  const last = entries.findLast((e) => e.kind === "verdict");
  const action = last?.payload.action;
  if ((action === "accepted" || action === "read" || action === "dismissed") && entries.indexOf(last!) > entries.indexOf(turns.at(-1)!)) {
    return { state: "closed", closeReason: action, live: false };
  }
  const plan = turns.findLast((t): t is WorkPlan => t.kind === "plan" && t.finishedAt === undefined);
  if (plan) return plan.payload.state === "running" ? { state: "moving", live: true } : { state: "waiting", ask: "decide", entryId: plan.id, live: true };
  const live = turns.some((t) => t.kind === "leg" && isLive(t));
  // A plan that was cut off may end before its agent's turn does: a quit leaves that turn to the next start's recovery.
  const inPlan = (t: WorkLeg | WorkPlan): boolean => t.kind === "leg" && turns.some((p) => p.kind === "plan" && t.startedAt >= p.startedAt
    && (t.finishedAt! <= p.finishedAt! || (t.startedAt < p.finishedAt! && (p.payload.state === "interrupted" || p.payload.state === "failed"))));
  // A turn that started later went on from there.
  const open = turns.filter((t, i) => t.finishedAt !== undefined && !turns.slice(i + 1).some((o) => o.startedAt >= t.finishedAt!) && !inPlan(t));
  const endOf = (t: WorkLeg | WorkPlan): string => (t.kind === "leg" ? t.status : t.payload.state === "done" ? "ok" : t.payload.state);
  const stuck = open.findLast((t) => ["failed", "interrupted"].includes(endOf(t)));
  if (stuck) return { state: "waiting", ask: "stuck", entryId: stuck.id, live };
  // The last to end: seeing it sees them all.
  const unread = open.filter((t) => endOf(t) === "ok" && !t.payload.seen).reduce<WorkLeg | WorkPlan | undefined>((a, l) => (a && a.finishedAt! > l.finishedAt! ? a : l), undefined);
  if (unread) return { state: "waiting", ask: "read", entryId: unread.id, live };
  return { state: "moving", live };
}

const derive = (work: Work, entries: readonly WorkEntry[]): DerivedState => (work.origin === "chat" ? deriveChat(entries) : deriveState(entries));

interface WorkRow {
  id: string; title: string; project: string | null; state: string; ask: string | null; close_reason: string | null;
  parent_id: string | null; follows_id: string | null; origin: string; routine: string | null; thread_id: string | null;
  combined_into: string | null; created_at: string; updated_at: string; closed_at: string | null;
}
interface EntryRow {
  id: string; work_id: string; kind: string; run_id: string | null; todo_id: string | null; routine: string | null;
  status: string | null; started_at: string; finished_at: string | null; payload: string; side: string | null;
}

function toWork(r: WorkRow): Work {
  return {
    id: r.id, title: r.title, state: r.state as WorkState, origin: r.origin as Work["origin"], createdAt: r.created_at, updatedAt: r.updated_at,
    ...(r.project !== null ? { project: r.project } : {}), ...(r.ask !== null ? { ask: r.ask as WorkAsk } : {}),
    ...(r.close_reason !== null ? { closeReason: r.close_reason as WorkCloseReason } : {}),
    ...(r.parent_id !== null ? { parentId: r.parent_id } : {}), ...(r.follows_id !== null ? { followsId: r.follows_id } : {}),
    ...(r.routine !== null ? { routine: r.routine } : {}), ...(r.thread_id !== null ? { threadId: r.thread_id } : {}),
    ...(r.combined_into !== null ? { combinedInto: r.combined_into } : {}), ...(r.closed_at !== null ? { closedAt: r.closed_at } : {}),
  };
}

function toEntry(r: EntryRow): WorkEntry {
  return {
    id: r.id, workId: r.work_id, kind: r.kind, startedAt: r.started_at, payload: JSON.parse(r.payload),
    ...(r.run_id !== null ? { runId: r.run_id } : {}), ...(r.todo_id !== null ? { todoId: r.todo_id } : {}),
    ...(r.routine !== null ? { routine: r.routine } : {}), ...(r.status !== null ? { status: r.status } : {}),
    ...(r.finished_at !== null ? { finishedAt: r.finished_at } : {}), ...(r.side !== null ? { side: r.side } : {}),
  } as WorkEntry;
}

function workRow(db: DatabaseSync, id: string): Work | undefined {
  const row = db.prepare("SELECT * FROM works WHERE id = ?").get(id) as unknown as WorkRow | undefined;
  return row && toWork(row);
}

export function entriesOf(db: DatabaseSync, workId: string): WorkEntry[] {
  return (db.prepare("SELECT * FROM work_entries WHERE work_id = ? ORDER BY rowid").all(workId) as unknown as EntryRow[]).map(toEntry);
}

/** The work's ticket `about`, else its own. */
export const ticketOf = (db: DatabaseSync, workId: string, about?: TicketRef): { ref: string; url: string | null } | undefined =>
  db.prepare("SELECT ref, url FROM work_refs WHERE work_id = ? ORDER BY ref IS ? DESC, rowid LIMIT 1").get(workId, about ?? null) as { ref: string; url: string | null } | undefined;

/** The open work that holds `ref`. */
export function openWorkFor(db: DatabaseSync, ref: string): string | undefined {
  return (db.prepare("SELECT work_id FROM work_refs WHERE ref = ? AND open = 1").get(ref) as { work_id: string } | undefined)?.work_id;
}

/** Stores the derived state. A closed work stays closed whatever settles on it; only `reopen` lifts that. */
function recompute(db: DatabaseSync, workId: string, at: string, reopen = false): void {
  const work = workRow(db, workId);
  if (!work || (work.state === "closed" && !reopen)) return;
  const d = derive(work, entriesOf(db, workId));
  const closed = d.state === "closed";
  db.prepare("UPDATE works SET state = ?, ask = ?, close_reason = ?, updated_at = ?, closed_at = ? WHERE id = ?")
    .run(d.state, d.ask ?? null, d.closeReason ?? null, at, closed ? at : null, workId);
  if (closed || reopen) db.prepare("UPDATE work_refs SET open = ? WHERE work_id = ?").run(closed ? 0 : 1, workId);
}

export interface WorkBinding {
  ref?: string;
  title: string;
  url?: string;
  parent?: { ref: string; title: string; url?: string };
  routine?: string;
  project?: string;
  /** Without a ref: the closed work this one picks up again. */
  follows?: string;
}

/** The open work for `ref`, or a new one. A ref whose last work closed gets a new work that follows it. */
export function bindWork(db: DatabaseSync, b: WorkBinding, now: () => Date = () => new Date()): Work {
  const parentId = b.parent && b.parent.ref !== b.ref
    ? bindWork(db, { ...b.parent, ...(b.routine ? { routine: b.routine } : {}), ...(b.project ? { project: b.project } : {}) }, now).id
    : undefined;
  const at = now().toISOString();
  const openId = b.ref ? openWorkFor(db, b.ref) : undefined;
  if (openId) {
    if (parentId && !hasAncestor(db, parentId, openId)) {
      db.prepare("UPDATE works SET parent_id = ?, updated_at = ? WHERE id = ? AND parent_id IS NOT ?").run(parentId, at, openId, parentId);
    }
    return workRow(db, openId)!;
  }
  const follows = b.ref
    ? (db.prepare("SELECT w.id FROM works w JOIN work_refs r ON r.work_id = w.id WHERE r.ref = ? ORDER BY w.rowid DESC LIMIT 1").get(b.ref) as { id: string } | undefined)?.id
    : b.follows;
  const id = randomUUID();
  db.prepare(
    "INSERT INTO works (id, title, project, state, parent_id, follows_id, origin, routine, created_at, updated_at) VALUES (?, ?, ?, 'moving', ?, ?, 'sprout', ?, ?, ?)",
  ).run(id, b.title, b.project ?? null, parentId ?? null, follows ?? null, b.routine ?? null, at, at);
  if (b.ref) db.prepare("INSERT INTO work_refs (ref, work_id, url) VALUES (?, ?, ?)").run(b.ref, id, b.url ?? null);
  return workRow(db, id)!;
}

/** `id` is `ancestor` or below it. */
function hasAncestor(db: DatabaseSync, id: string, ancestor: string): boolean {
  return db.prepare(
    "WITH RECURSIVE up(id) AS (SELECT ? UNION SELECT w.parent_id FROM works w JOIN up ON w.id = up.id WHERE w.parent_id IS NOT NULL) SELECT 1 FROM up WHERE id = ?",
  ).get(id, ancestor) !== undefined;
}

function addEntry(
  db: DatabaseSync, workId: string, at: string,
  e: { kind: WorkEntry["kind"]; status?: LegStatus; runId?: string; todoId?: string; routine?: string; finished?: boolean; payload: object },
): string {
  if (!workRow(db, workId)) throw new Error(`no work ${workId}`);
  const id = randomUUID();
  db.prepare("INSERT INTO work_entries (id, work_id, kind, run_id, todo_id, routine, status, started_at, finished_at, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(id, workId, e.kind, e.runId ?? null, e.todoId ?? null, e.routine ?? null, e.status ?? null, at, e.finished ? at : null, JSON.stringify(e.payload));
  return id;
}

/** Adds a leg, queued or already running. Returns its id. */
export function openLeg(
  db: DatabaseSync, workId: string,
  leg: { routine: string; status?: "queued" | "running"; runId?: string; todoId?: string; ref?: TicketRef } & AdmittedAsks,
  now: () => Date = () => new Date(),
): string {
  const at = now().toISOString();
  const { asks, series, ref, status = "queued", ...rest } = leg;
  const id = addEntry(db, workId, at, { ...rest, kind: "leg", status, payload: { asks, series, ref } });
  recompute(db, workId, at);
  return id;
}

/** A queued leg's run began. False = it wasn't queued any more. */
export function startLeg(db: DatabaseSync, id: string, start: { runId?: string; asks?: LegAsk } = {}, now: () => Date = () => new Date()): boolean {
  const at = now().toISOString();
  const row = db.prepare(
    "UPDATE work_entries SET status = 'running', run_id = COALESCE(?, run_id), started_at = ?, payload = json_patch(payload, ?) WHERE id = ? AND kind = 'leg' AND status = 'queued' RETURNING work_id",
  ).get(start.runId ?? null, at, JSON.stringify({ asks: start.asks }), id) as { work_id: string } | undefined;
  if (row) recompute(db, row.work_id, at);
  return row !== undefined;
}

/** Ends a leg and merges `payload` into what it holds. Settling again (a late result, a handoff that is
 * decided after the run) keeps the first `finished_at`, so it can't outlive a verdict given in between;
 * a new status drops the old one's `problem`. `runId` names the run that ended it.
 * False = no such leg. */
export function settleLeg(db: DatabaseSync, id: string, status: SettledLegStatus, end: LegPayload & Omit<LegRun, "report"> = {}, now: () => Date = () => new Date()): boolean {
  const at = now().toISOString();
  const { runId, ...payload } = end;
  const patch: LegPayload = {
    ...payload,
    ...(payload.summary !== undefined ? { summary: payload.summary.slice(0, LEG_SUMMARY_MAX) } : {}),
    // The end of a run is where it failed or finished.
    ...(payload.outline ? { outline: payload.outline.slice(-LEG_OUTLINE_MAX) } : {}),
  };
  const row = db.prepare(
    "UPDATE work_entries SET status = ?, run_id = COALESCE(?, run_id), finished_at = COALESCE(finished_at, ?), payload = json_patch(CASE WHEN status = ? THEN payload ELSE json_remove(payload, '$.problem', '$.problemAt') END, ?) WHERE id = ? AND kind = 'leg' RETURNING work_id",
  ).get(status, runId ?? null, at, status, JSON.stringify(patch), id) as { work_id: string } | undefined;
  if (row) recompute(db, row.work_id, at);
  if (row && status === "ok") replaceOlderReports(db, id, at);
  return row !== undefined;
}

/** Only the newest report of a `series` stays unread: the sprout's older ones on other open works are replaced.
 * Newest = added last, so a slower older run that ends after it is replaced too. */
function replaceOlderReports(db: DatabaseSync, legId: string, at: string): void {
  const unread = `routine = (SELECT routine FROM work_entries WHERE id = ?1) AND kind = 'leg' AND status = 'ok'
    AND json_extract(payload, '$.asks') = 'read' AND json_extract(payload, '$.replaced') IS NULL AND json_extract(payload, '$.problem') IS NULL
    AND work_id IN (SELECT id FROM works WHERE state <> 'closed')`;
  const series = db.prepare("SELECT 1 FROM work_entries WHERE id = ? AND json_extract(payload, '$.series') = 1 AND json_extract(payload, '$.asks') = 'read'").get(legId);
  if (!series) return;
  const newest = db.prepare(`SELECT rowid AS n, work_id, run_id, todo_id FROM work_entries WHERE ${unread} AND json_extract(payload, '$.series') = 1 ORDER BY rowid DESC LIMIT 1`)
    .get(legId) as { n: number; work_id: string; run_id: string | null; todo_id: string | null } | undefined;
  if (!newest) return;
  // One run can report on several works: those legs are the same report.
  const older = db.prepare(`SELECT id, work_id FROM work_entries WHERE ${unread} AND rowid < ?2 AND work_id <> ?3 AND NOT (run_id IS NOT NULL AND run_id IS ?4 AND todo_id IS ?5)`)
    .all(legId, newest.n, newest.work_id, newest.run_id, newest.todo_id) as { id: string; work_id: string }[];
  for (const l of older) {
    db.prepare("UPDATE work_entries SET payload = json_patch(payload, '{\"replaced\":true}') WHERE id = ?").run(l.id);
    recompute(db, l.work_id, at);
  }
}

export function addQuestion(
  db: DatabaseSync, workId: string, question: Omit<QuestionPayload, "settled">,
  from: { routine?: string; runId?: string; todoId?: string } = {}, now: () => Date = () => new Date(),
): string {
  const at = now().toISOString();
  const id = addEntry(db, workId, at, { ...from, kind: "question", payload: question });
  recompute(db, workId, at);
  return id;
}

const openQuestions = (db: DatabaseSync, workId: string): string[] =>
  (db.prepare("SELECT id FROM work_entries WHERE work_id = ? AND kind = 'question' AND finished_at IS NULL").all(workId) as { id: string }[]).map((q) => q.id);

/** The ticket a question was asked about. */
const askedOn = (db: DatabaseSync, id: string): TicketRef => (db.prepare(
  `SELECT CASE WHEN json_type(payload, '$.ref') IS NULL THEN (SELECT ref FROM work_refs WHERE work_id = work_entries.work_id ORDER BY rowid LIMIT 1)
     ELSE json_extract(payload, '$.ref') END AS ref FROM work_entries WHERE id = ?`,
).get(id) as { ref: string | null }).ref;

/** The first caller wins. False = already settled, or no such question. */
export function settleQuestion(db: DatabaseSync, id: string, settled: Omit<QuestionSettlement, "at">, now: () => Date = () => new Date()): boolean {
  const at = now().toISOString();
  const row = db.prepare(
    "UPDATE work_entries SET finished_at = ?, payload = json_set(payload, '$.settled', json(?)) WHERE id = ? AND kind = 'question' AND finished_at IS NULL RETURNING work_id",
  ).get(at, JSON.stringify({ ...settled, at }), id) as { work_id: string } | undefined;
  if (row) recompute(db, row.work_id, at);
  return row !== undefined;
}

/** Records the owner's verdict. Throws, writing nothing, when it doesn't fit: only a closed work can be
 * reopened, only an open one takes the others, and reopening needs the work's refs to be free. */
export function addVerdict(db: DatabaseSync, workId: string, verdict: VerdictPayload, now: () => Date = () => new Date()): string {
  const reopen = verdict.action === "reopened";
  const work = workRow(db, workId);
  if (!work) throw new Error(`no work ${workId}`);
  if ((work.state === "closed") !== reopen) throw new Error(reopen ? "this work is already open" : "this work is closed");
  const refs = db.prepare("SELECT ref FROM work_refs WHERE work_id = ?").all(workId) as { ref: string }[];
  if (reopen && refs.some((r) => openWorkFor(db, r.ref))) throw new Error("another open work has this ref");
  const at = now().toISOString();
  const id = addEntry(db, workId, at, { kind: "verdict", finished: true, payload: verdict });
  recompute(db, workId, at, reopen);
  return id;
}

/** Moves all of `id` into the open work `into`, and closes it (#1794). Runs in the caller's transaction.
 * Returns why not, having written nothing. */
export function combineWorks(db: DatabaseSync, id: string, into: string, now: () => Date = () => new Date()): string | undefined {
  const [from, to] = [workRow(db, id), workRow(db, into)];
  if (!from) return "This work is gone";
  if (!to) return "The other work is gone";
  if (from.state === "closed") return from.combinedInto === into ? undefined : "This work is already closed";
  if (to.state === "closed") return "The other work is already closed";
  if (from.origin !== "sprout" || to.origin !== "sprout") return "Only work from sprouts can be combined";
  if (hasAncestor(db, id, into) || hasAncestor(db, into, id)) return "One of these is part of the other";
  if ([id, into].some((w) => entriesOf(db, w).some((e) => e.kind === "leg" && isLive(e)))) return "One of these has a run that is queued or going on. Combine them once it has finished";
  if (openQuestions(db, id).length > 0 && openQuestions(db, into).length > 0) return "Both have open questions. Answer one of them first";
  const at = now().toISOString();
  // Before the entries move: what each side was told so far stays with it, and so does its ticket.
  db.prepare(
    `UPDATE work_entries SET side = COALESCE(side || '/', '') || work_id, payload = CASE WHEN json_type(payload, '$.ref') IS NULL
       THEN json_set(payload, '$.ref', (SELECT ref FROM work_refs WHERE work_id = work_entries.work_id ORDER BY rowid LIMIT 1)) ELSE payload END WHERE work_id IN (?, ?)`,
  ).run(id, into);
  db.prepare("UPDATE work_entries SET work_id = ? WHERE work_id = ?").run(into, id);
  db.prepare("UPDATE work_files SET work_id = ? WHERE work_id = ?").run(into, id);
  // Added again, not updated: a work goes by its first ref, and that stays `into`'s own.
  const refs = db.prepare("DELETE FROM work_refs WHERE work_id = ? RETURNING ref, url").all(id) as { ref: string; url: string | null }[];
  for (const r of refs) db.prepare("INSERT INTO work_refs (ref, work_id, url) VALUES (?, ?, ?)").run(r.ref, into, r.url);
  db.prepare("UPDATE works SET parent_id = ? WHERE parent_id = ?").run(into, id);
  // What `into` lacks it takes over, so a parent keeps its follow-up, and has it once.
  db.prepare("UPDATE works SET parent_id = COALESCE(parent_id, ?), project = COALESCE(project, ?) WHERE id = ?").run(from.parentId ?? null, from.project ?? null, into);
  db.prepare("UPDATE works SET parent_id = NULL WHERE id = ?1 AND parent_id = (SELECT parent_id FROM works WHERE id = ?2)").run(id, into);
  db.prepare("UPDATE works SET combined_into = ? WHERE combined_into = ?").run(into, id);
  db.prepare("UPDATE works SET state = 'closed', ask = NULL, close_reason = 'combined', combined_into = ?, updated_at = ?, closed_at = ? WHERE id = ?").run(into, at, at, id);
  recompute(db, into, at);
  return undefined;
}

// A sprout's queued tasks (#1777): each has a leg from the moment it is queued. todo-store and the
// handoff outbox call these inside the transaction that changes the todo.

type LegTodo = { id: string; routine: string; text: string };
/** The legs of a todo's last try: one per work it is about, all started at the same moment. */
const LAST_TRY = "todo_id = ?1 AND kind = 'leg' AND started_at = (SELECT started_at FROM work_entries WHERE todo_id = ?1 AND kind = 'leg' ORDER BY rowid DESC LIMIT 1)";

/** `work` while it is open; once it closed, the work that picks it up again. */
function openOrFollow(db: DatabaseSync, work: Work, routine: string, project: string | undefined, now: () => Date): Work {
  if (work.state !== "closed") return work;
  const ref = db.prepare("SELECT ref, url FROM work_refs WHERE work_id = ? ORDER BY rowid LIMIT 1").get(work.id) as { ref: string; url: string | null } | undefined;
  const again = work.project ?? project;
  return bindWork(db, {
    title: work.title, routine, follows: work.id, ...(again ? { project: again } : {}),
    ...(ref ? { ref: ref.ref, ...(ref.url !== null ? { url: ref.url } : {}) } : {}),
  }, now);
}
export const TASK_TITLE_MAX = 120;

function liveTodoLegs(db: DatabaseSync, todoId: string): { id: string; status: "queued" | "running" }[] {
  return db.prepare("SELECT id, status FROM work_entries WHERE todo_id = ? AND kind = 'leg' AND status IN ('queued', 'running') ORDER BY rowid")
    .all(todoId) as { id: string; status: "queued" | "running" }[];
}

/** Adds a `queued` leg for a todo: on each work of its last try (a new work that follows it, once that
 * closed), else on the work of its `ticket`, else on a new work titled with the first line of its text. */
export function queueTodoLeg(
  db: DatabaseSync, todo: LegTodo, project?: string, now: () => Date = () => new Date(), ticket?: Pick<WorkBinding, "ref" | "title" | "url" | "parent">,
): void {
  const last = db.prepare(`SELECT work_id, json_extract(payload, '$.ref') AS ref FROM work_entries WHERE ${LAST_TRY} ORDER BY rowid`).all(todo.id) as { work_id: string; ref: TicketRef }[];
  const works = last.flatMap((l) => workRow(db, l.work_id) ?? []).map((w) => openOrFollow(db, w, todo.routine, project, now).id);
  if (works.length === 0) {
    const title = [...todo.text.trim().split("\n", 1)[0]!.trim()].slice(0, TASK_TITLE_MAX).join("");
    works.push(bindWork(db, { ...(ticket ?? { title }), routine: todo.routine, ...(project ? { project } : {}) }, now).id);
  }
  joinTodo(db, todo, works, now, (id) => ticket?.ref ?? last.find((l) => l.work_id === id)?.ref);
  // Its ticket came back through a poll: whatever was asked there has its answer.
  if (ticket) for (const id of works) for (const q of openQuestions(db, id)) if (askedOn(db, q) === ticket.ref) settleQuestion(db, q, { by: "ticket" }, now);
}

/** A `queued` leg for the todo on each of `works` that has none waiting; `refOn` = the ticket it is about there. */
function joinTodo(db: DatabaseSync, todo: Pick<LegTodo, "id" | "routine">, works: readonly string[], now: () => Date, refOn: (workId: string) => TicketRef | undefined): void {
  const at = now();
  const waiting = db.prepare("SELECT 1 FROM work_entries WHERE work_id = ? AND todo_id = ? AND kind = 'leg' AND status = 'queued'");
  for (const id of new Set(works)) if (!waiting.get(id, todo.id)) openLeg(db, id, { routine: todo.routine, todoId: todo.id, ref: refOn(id) ?? undefined }, () => at);
}

/** A claimed todo's queued leg runs. False = it has none. */
export function startTodoLeg(db: DatabaseSync, todoId: string, now: () => Date = () => new Date()): boolean {
  const legs = liveTodoLegs(db, todoId);
  const at = now(); // one moment for all: they are one try
  for (const l of legs) startLeg(db, l.id, {}, () => at);
  return legs.length > 0;
}

/** A claimed todo went back to the queue, and its running leg with it. */
export function requeueTodoLeg(db: DatabaseSync, todoId: string, now: () => Date = () => new Date()): void {
  const rows = db.prepare("UPDATE work_entries SET status = 'queued' WHERE todo_id = ? AND kind = 'leg' AND status = 'running' RETURNING work_id").all(todoId) as { work_id: string }[];
  for (const r of rows) recompute(db, r.work_id, now().toISOString());
}

/** Names the run that took a claimed todo, so a result that comes after a recovery finds its own leg, and
 * keeps what that run was admitted to ask for. */
export function markTodoRun(db: DatabaseSync, todoId: string, runId: string, { asks, series }: AdmittedAsks = {}): void {
  db.prepare(
    `UPDATE work_entries SET run_id = ?2, payload = json_patch(payload, ?3) WHERE (todo_id = ?1 AND kind = 'leg' AND status = 'running') OR (${LAST_TRY})`,
  ).run(todoId, runId, JSON.stringify({ asks: asks ?? null, series: series ?? null }));
}

/** The todo was queued again after `runId` took it: that run's result is no longer the todo's. */
export function todoRunReplaced(db: DatabaseSync, todoId: string, runId: string): boolean {
  const legs = db.prepare("SELECT run_id FROM work_entries WHERE todo_id = ? AND kind = 'leg' ORDER BY rowid").all(todoId) as { run_id: string | null }[];
  return legs.at(-1)?.run_id !== runId && legs.some((l) => l.run_id === runId);
}

/** Ends a finished todo's legs with the todo's own result: those of `run.runId`, also when a recovery
 * interrupted them, else the live ones. A `queued` one too: an older build may have run it. */
export function settleTodoLeg(
  db: DatabaseSync, todoId: string, status: "done" | "failed", resultSummary: string | undefined, now: () => Date = () => new Date(), run: LegRun = {},
): void {
  const own = db.prepare("SELECT id, status, started_at FROM work_entries WHERE todo_id = ? AND run_id = ? AND kind = 'leg' ORDER BY rowid")
    .all(todoId, run.runId ?? null) as { id: string; status: LegStatus; started_at: string }[];
  // One drain can take a task twice (failed, then retried): its first try is over and keeps its result.
  const running = own.filter((l) => l.status === "running");
  const legs = running.length > 0 ? running : own.length > 0 ? own.filter((o) => o.started_at === own.at(-1)!.started_at) : liveTodoLegs(db, todoId);
  settleReported(db, legs.map((l) => l.id), todoLegStatus(status, resultSummary), run, now);
}

/** The summary is where a todo keeps why it failed. */
function todoLegStatus(status: "done" | "failed", resultSummary: string | undefined): SettledLegStatus {
  if (status === "done") return "ok";
  if (resultSummary === STOPPED_BY_YOU) return "stopped";
  if (resultSummary === "interrupted") return "interrupted";
  return resultSummary?.startsWith("needs attention:") ? "needs-attention" : "failed";
}

/** A todo left the queue unrun. A running leg stays: its run still settles it. */
export function cancelTodoLeg(db: DatabaseSync, todoId: string, reason: string, now: () => Date = () => new Date()): void {
  for (const l of liveTodoLegs(db, todoId)) if (l.status === "queued") settleLeg(db, l.id, "cancelled", { problem: reason }, now);
}

/** Startup recovery: no leg is still running, also when its todo was deleted mid-run, nor waiting for its
 * run to decide what it hands on, but for the runs in `live`: this process's own, started by hand before it held the lease. A chat's plan is over too (#1793). */
export function interruptLegs(db: DatabaseSync, live: readonly string[] = [], now: () => Date = () => new Date()): void {
  const legs = db.prepare(
    "SELECT id FROM work_entries WHERE kind = 'leg' AND status = 'running' AND (run_id IS NULL OR run_id NOT IN (SELECT value FROM json_each(?)))",
  ).all(JSON.stringify(live)) as { id: string }[];
  for (const l of legs) settleLeg(db, l.id, "interrupted", {}, now);
  // After the legs: it speaks for the turns that ended before it did.
  const plans = db.prepare(
    "SELECT id, payload FROM work_entries WHERE kind = 'plan' AND finished_at IS NULL AND run_id NOT IN (SELECT value FROM json_each(?))",
  ).all(JSON.stringify(live)) as { id: string; payload: string }[];
  for (const p of plans) updatePlan(db, p.id, interruptedProgress(JSON.parse(p.payload) as PlanProgress), now);
  loseHandoffs(db, db.prepare(
    `SELECT id, status FROM work_entries WHERE ${UNDECIDED} AND (run_id IS NULL OR run_id NOT IN (SELECT value FROM json_each(?)))`,
  ).all(JSON.stringify(live)) as SettledRow[], now);
}

// Handoffs (#1780): a leg waits as `pending` until its run decided its `then` edges, then as `sent` until
// each handoff reached the next sprout's leg. The outbox calls these in the transaction that moves the handoff.

type SettledRow = { id: string; status: LegStatus };
const UNDECIDED = "kind = 'leg' AND status NOT IN ('queued', 'running') AND json_extract(payload, '$.handoff') = 'pending'";

function markLeg(db: DatabaseSync, id: string, patch: Pick<LegPayload, "handoff" | "problem">, now: () => Date): void {
  const at = now().toISOString();
  // Beside what is already wrong with it, such as a refused report.
  const { problem } = (db.prepare("SELECT json_extract(payload, '$.problem') AS problem FROM work_entries WHERE id = ?").get(id) ?? {}) as { problem?: string | null };
  const both = patch.problem !== undefined && problem && problem !== patch.problem ? `${problem} · ${patch.problem}` : patch.problem;
  const row = db.prepare("UPDATE work_entries SET payload = json_patch(payload, ?) WHERE id = ? RETURNING work_id")
    .get(JSON.stringify({ ...patch, ...(both !== undefined ? { problem: both, problemAt: at } : {}) }), id) as { work_id: string } | undefined;
  if (!row) return;
  dropQuietWork(db, id);
  recompute(db, row.work_id, at);
}

const wentWell = (l: SettledRow): boolean => l.status === "ok" || l.status === "quiet";

/** The run that would have decided ended without: what went well was never handed on. */
function loseHandoffs(db: DatabaseSync, legs: readonly SettledRow[], now: () => Date): void {
  for (const l of legs) markLeg(db, l.id, { handoff: "none", ...(wentWell(l) ? { problem: "Couldn't hand this on: its run was cut off" } : {}) }, now);
}

/** `loseHandoffs` for a run that threw. */
export function loseRunHandoffs(db: DatabaseSync, runId: string, now: () => Date = () => new Date()): void {
  transaction(db, () => loseHandoffs(db, db.prepare(`SELECT id, status FROM work_entries WHERE run_id = ? AND ${UNDECIDED}`).all(runId) as SettledRow[], now));
}

/** The run's legs of these todos; absent = the run's own. */
function runLegs(db: DatabaseSync, runId: string, todoIds: readonly string[] | undefined): SettledRow[] {
  if (!todoIds) return db.prepare("SELECT id, status FROM work_entries WHERE run_id = ? AND kind = 'leg' AND todo_id IS NULL").all(runId) as SettledRow[];
  // Its last try in this run: a drain can take a task twice.
  const ofTodo = db.prepare(
    `SELECT id, status FROM work_entries WHERE run_id = ?1 AND todo_id = ?2 AND kind = 'leg'
       AND started_at = (SELECT started_at FROM work_entries WHERE run_id = ?1 AND todo_id = ?2 AND kind = 'leg' ORDER BY rowid DESC LIMIT 1)`,
  );
  return todoIds.flatMap((t) => ofTodo.all(runId, t) as SettledRow[]);
}

/** Handoff `eventId` was recorded: it carries the works of these legs. */
export function sendLegs(db: DatabaseSync, eventId: string, runId: string, todoIds: readonly string[] | undefined, now: () => Date): void {
  for (const l of runLegs(db, runId, todoIds)) {
    db.prepare("INSERT OR IGNORE INTO handoff_legs (event_id, entry_id) VALUES (?, ?)").run(eventId, l.id);
    markLeg(db, l.id, { handoff: "sent" }, now);
  }
}

/** Handoff `eventId` arrived, or never will (`problem`). Call it after the target's legs are open. */
export function endHandoff(db: DatabaseSync, eventId: string, now: () => Date, problem?: string): void {
  const legs = db.prepare("DELETE FROM handoff_legs WHERE event_id = ? RETURNING entry_id").all(eventId) as { entry_id: string }[];
  for (const l of legs) {
    const more = db.prepare("SELECT 1 FROM handoff_legs WHERE entry_id = ?").get(l.entry_id) !== undefined;
    markLeg(db, l.entry_id, { ...(more ? {} : { handoff: "none" as const }), ...(problem !== undefined ? { problem } : {}) }, now);
  }
}

/** The works these handoffs still carry, each open: one that closed meanwhile is picked up by a new one. */
function handedWorks(db: DatabaseSync, eventIds: readonly string[], routine: string, project: string | undefined, now: () => Date): string[] {
  const rows = db.prepare(
    "SELECT e.work_id FROM handoff_legs h JOIN work_entries e ON e.id = h.entry_id WHERE h.event_id IN (SELECT value FROM json_each(?)) GROUP BY e.work_id ORDER BY MIN(e.rowid)",
  ).all(JSON.stringify(eventIds)) as { work_id: string }[];
  return [...new Set(rows.flatMap((r) => workRow(db, r.work_id) ?? []).map((w) => openOrFollow(db, w, routine, project, now).id))];
}

/** The ticket these handoffs are about on that work. */
const handedRef = (db: DatabaseSync, eventIds: readonly string[], workId: string): TicketRef | undefined => (db.prepare(
  `SELECT json_extract(e.payload, '$.ref') AS ref FROM handoff_legs h JOIN work_entries e ON e.id = h.entry_id
   WHERE h.event_id IN (SELECT value FROM json_each(?)) AND e.work_id = ? AND ref IS NOT NULL ORDER BY e.rowid LIMIT 1`,
).get(JSON.stringify(eventIds), workId) as { ref: string } | undefined)?.ref;

/** A handoff's task gets a leg on each work it carries, beside those it has when it was `merged` into a waiting one. */
export function handTodoOn(db: DatabaseSync, eventId: string, todo: LegTodo, merged: boolean, project: string | undefined, now: () => Date): void {
  const works = handedWorks(db, [eventId], todo.routine, project, now);
  if (works.length > 0) joinTodo(db, todo, works, now, (id) => handedRef(db, [eventId], id));
  else if (!merged) queueTodoLeg(db, todo, project, now);
  endHandoff(db, eventId, now);
}

/** A handoff that didn't leave with its run, and whose legs say so (`todoIds` absent = the run's own). */
export interface MissedHandoff { todoIds?: string[]; problem: string }

/** The run decided: its legs that hand nothing on stop waiting, and those that went well say what was `missed`. */
export function decideRunHandoffs(db: DatabaseSync, runId: string, missed: readonly MissedHandoff[], now: () => Date = () => new Date()): void {
  transaction(db, () => {
    const problems = new Map<string, string[]>();
    for (const m of missed) for (const l of runLegs(db, runId, m.todoIds)) {
      if (wentWell(l)) problems.set(l.id, [...(problems.get(l.id) ?? []), m.problem]);
    }
    for (const [id, all] of problems) markLeg(db, id, { problem: all.join(" · ") }, now);
    for (const l of db.prepare(`SELECT id FROM work_entries WHERE run_id = ? AND ${UNDECIDED}`).all(runId) as { id: string }[]) markLeg(db, l.id, { handoff: "none" }, now);
  });
}

// A chat's agents (#1792): the chat has one work, and each turn of a delegate or live session is a leg on it.

/** Adds the running leg of a turn, on the chat's work or on its first one; a closed one opens again.
 * Undefined = the chat isn't saved (not yet, off the record, or deleted), so it has no work. */
export function openChatLeg(
  file: string, turn: { threadId: string; agent: CliName; runId: string }, now: () => Date = () => new Date(),
): { workId: string; legId: string } | undefined {
  const db = openDb(file);
  return transaction(db, () => {
    const added = addToChat(db, turn.threadId, { kind: "leg", status: "running", runId: turn.runId, payload: { agent: turn.agent } }, now);
    return added && { workId: added.workId, legId: added.id };
  });
}

/** Adds an entry to the saved chat's work, or to its first one; a closed one opens again. */
function addToChat(db: DatabaseSync, threadId: string, entry: Parameters<typeof addEntry>[3], now: () => Date): { workId: string; id: string } | undefined {
  const chat = db.prepare("SELECT title FROM desktop_chats WHERE id = ?").get(threadId) as { title: string } | undefined;
  if (!chat) return undefined;
  const at = now().toISOString();
  const known = db.prepare("SELECT id, state FROM works WHERE thread_id = ?").get(threadId) as { id: string; state: WorkState } | undefined;
  const workId = known?.id ?? randomUUID();
  if (!known) {
    db.prepare("INSERT INTO works (id, title, state, origin, thread_id, created_at, updated_at) VALUES (?, ?, 'moving', 'chat', ?, ?, ?)")
      .run(workId, chat.title, threadId, at, at);
  }
  const id = addEntry(db, workId, at, entry);
  recompute(db, workId, at, known?.state === "closed");
  return { workId, id };
}

/** A plan began in the chat (#1793). Undefined = the chat isn't saved. */
export function openChatPlan(file: string, threadId: string, progress: PlanProgress, now: () => Date = () => new Date()): { workId: string; id: string } | undefined {
  const db = openDb(file);
  return transaction(db, () => addToChat(db, threadId, { kind: "plan", runId: progress.planId, payload: progress }, now));
}

/** How far the chat's last plan got. */
export function chatPlanProgress(file: string, threadId: string): PlanProgress | undefined {
  const row = openDb(file).prepare(
    "SELECT payload FROM work_entries WHERE kind = 'plan' AND work_id IN (SELECT id FROM works WHERE thread_id = ?) ORDER BY rowid DESC LIMIT 1",
  ).get(threadId) as { payload: string } | undefined;
  return row && (JSON.parse(row.payload) as PlanProgress);
}

function updatePlan(db: DatabaseSync, id: string, progress: PlanProgress, now: () => Date): void {
  const at = now().toISOString();
  const row = db.prepare("UPDATE work_entries SET finished_at = ?, payload = json_patch(payload, ?) WHERE id = ? AND kind = 'plan' RETURNING work_id")
    .get(isPlanStateOver(progress.state) ? at : null, JSON.stringify(progress), id) as { work_id: string } | undefined;
  if (row) recompute(db, row.work_id, at);
}

/** Where the plan is now. Nothing when its entry is gone (the chat went off the record). */
export const saveChatPlan = (file: string, id: string, progress: PlanProgress, now: () => Date = () => new Date()): void => updatePlan(openDb(file), id, progress, now);

/** False = its work is gone (the chat went off the record). */
export const endChatLeg = (file: string, legId: string, status: "ok" | "failed" | "stopped", summary: string | undefined, now?: () => Date): boolean =>
  settleLeg(openDb(file), legId, status, summary ? { summary } : {}, now);

/** The CLI session a leg ran in: a delegate or plan step cut off by a quit leaves no receipt in its chat (#1840). */
export function setChatLegSession(file: string, legId: string, sessionId: string): void {
  openDb(file).prepare("UPDATE work_entries SET payload = json_patch(payload, ?) WHERE id = ? AND kind = 'leg'").run(JSON.stringify({ sessionId }), legId);
}

export const chatWorkSessions = (db: DatabaseSync, threadId: string): string[] => db.prepare(
  "SELECT json_extract(payload, '$.sessionId') AS id FROM work_entries WHERE work_id IN (SELECT id FROM works WHERE thread_id = ?) AND kind = 'leg'",
).all(threadId).flatMap((r) => (typeof r.id === "string" ? [r.id] : []));

/** A chat's work goes by the project its agents work in. */
export function setChatWorkProject(file: string, workId: string, project: string): void {
  openDb(file).prepare("UPDATE works SET project = ? WHERE id = ? AND origin = 'chat'").run(project, workId);
}

/** The owner looked at the chat: `entryId`'s turn and every one that ended before it are seen. False = no such turn. */
export function seeChatLegs(db: DatabaseSync, workId: string, entryId: string, now: () => Date = () => new Date()): boolean {
  const leg = db.prepare("SELECT finished_at FROM work_entries WHERE id = ? AND work_id = ? AND kind IN ('leg', 'plan') AND finished_at IS NOT NULL").get(entryId, workId) as { finished_at: string } | undefined;
  if (!leg) return false;
  const { changes } = db.prepare(
    `UPDATE work_entries SET payload = json_patch(payload, '{"seen":true}') WHERE work_id = ? AND kind IN ('leg', 'plan') AND finished_at <= ? AND json_extract(payload, '$.seen') IS NULL`,
  ).run(workId, leg.finished_at);
  if (changes > 0) recompute(db, workId, now().toISOString());
  return true;
}

/** The chat is being deleted: its work stays, closed and without its link. Runs in the caller's transaction. */
export function detachChatWork(db: DatabaseSync, threadId: string, now: () => Date = () => new Date()): void {
  const work = db.prepare("SELECT id, state FROM works WHERE thread_id = ?").get(threadId) as { id: string; state: WorkState } | undefined;
  if (!work) return;
  if (work.state !== "closed") addVerdict(db, work.id, { action: "dismissed" }, now);
  db.prepare("UPDATE works SET thread_id = NULL WHERE id = ?").run(work.id);
}

/** The chat went off the record: nothing of its work stays. Runs in the caller's transaction. */
export function forgetChatWork(db: DatabaseSync, threadId: string): void {
  db.prepare("DELETE FROM work_entries WHERE work_id IN (SELECT id FROM works WHERE thread_id = ?)").run(threadId);
  db.prepare("DELETE FROM works WHERE thread_id = ?").run(threadId);
}

// A plain sprout's runs (#1778): no task, so the run itself gets the leg.

/** Opens the `running` legs of a run without a task: on the `works` it retries, on those the `handoffs` that started it carry,
 * and on the one this sprout's last failure left Stuck, so repeats stay one work, titled after the
 * newest run. Else on a new one. Returns the legs' ids. */
export function openRunLegs(
  db: DatabaseSync, run: { routine: string; runId: string; project?: string; handoffs?: readonly string[]; works?: readonly string[] } & AdmittedAsks, now: () => Date = () => new Date(),
): string[] {
  const { routine, runId, project, handoffs = [], works: retried = [], asks, series } = run;
  const title = `${routine} · ${now().toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}`;
  return transaction(db, () => {
    const stuck = (db.prepare(
      `SELECT id FROM works WHERE routine = ? AND origin = 'sprout' AND state <> 'closed' AND ask = 'stuck'
         AND NOT EXISTS (SELECT 1 FROM work_refs WHERE work_id = works.id)
         AND NOT EXISTS (SELECT 1 FROM work_entries WHERE work_id = works.id AND todo_id IS NOT NULL)
       ORDER BY rowid DESC`,
    ).all(routine) as { id: string }[]).find(({ id }) => {
      const entries = entriesOf(db, id);
      const asking = deriveState(entries).entryId; // absent = the owner reopened it: not this run's to close
      return asking !== undefined && entries.find((e) => e.id === asking)?.routine === routine;
    });
    // Not one the owner renamed.
    if (stuck) db.prepare("UPDATE works SET title = ?1 WHERE id = ?2 AND substr(title, 1, length(?3)) = ?3").run(title, stuck.id, `${routine} · `);
    const open = retried.map((id) => workRow(db, id)?.combinedInto ?? id).filter((id) => (workRow(db, id)?.state ?? "closed") !== "closed");
    const works = new Set([...open, ...handedWorks(db, handoffs, routine, project, now), ...(stuck ? [stuck.id] : [])]);
    /** A retry is about the ticket of the run it retries: the one that asks. */
    const retriedRef = (id: string): TicketRef | undefined => {
      if (!open.includes(id)) return undefined;
      const entries = entriesOf(db, id);
      const { entryId } = deriveState(entries);
      return entries.find((e): e is WorkLeg => e.kind === "leg" && e.id === entryId)?.payload.ref ?? undefined;
    };
    if (works.size === 0) works.add(bindWork(db, { title, routine, ...(project ? { project } : {}) }, now).id);
    const legs = [...works].map((id) => openLeg(db, id, { routine, runId, status: "running", asks, series, ref: handedRef(db, handoffs, id) ?? retriedRef(id) }, now));
    for (const id of handoffs) endHandoff(db, id, now);
    return legs;
  });
}

/** Ends a plain run's legs, also those a recovery interrupted. A quiet run that hands nothing on leaves no work of its own, and
 * clears its sprout's failure on the work it was opened on. */
export function settleRunLegs(db: DatabaseSync, ids: readonly string[], status: SettledLegStatus, run: LegRun, now: () => Date = () => new Date()): void {
  transaction(db, () => {
    settleReported(db, ids, status, run, now);
    for (const id of ids) dropQuietWork(db, id);
  });
}

// What a run's commands reported (#1782). It reaches only the works of the run's own legs and their children.

interface OwnLeg { id: string; work_id: string; routine: string; run_id: string | null; todo_id: string | null; ref: TicketRef }
/** What one leg takes from the report. `news` = it left something for later on that leg's work: a child, a question, a
 * file or an ending to wait for. */
interface Reported { payload: Pick<LegPayload, "summary" | "asks" | "problem" | "notKept">; news?: true }

/** Ends one run's legs with what it reported. The report goes first: while they run, no work closes over a new question. */
function settleReported(db: DatabaseSync, ids: readonly string[], status: SettledLegStatus, { report, ...run }: LegRun, now: () => Date): void {
  const said = report ? applyReport(db, ids, report, now) : undefined;
  for (const id of ids) {
    const { payload, news } = said?.get(id) ?? {};
    const as = status === "quiet" && news ? "ok" : status; // it found something after all, on this work
    settleLeg(db, id, as, { ...run, ...payload, ...(as === "quiet" && followsFailure(db, id) ? { clears: true as const } : {}) }, now);
  }
}

/** Applies the lines that name a work of the run and refuses the others one by one. Returns what each leg takes
 * from it, by leg id: a line touches only the leg of the work it is about, or of that child's parent. */
function applyReport(db: DatabaseSync, ids: readonly string[], report: RunReport, clock: () => Date): Map<string, Reported> {
  const at = clock();
  const now = (): Date => at; // one time for the whole report, or its question could land between two of its tickets
  const legs = db.prepare("SELECT id, work_id, routine, run_id, todo_id, json_extract(payload, '$.ref') AS ref FROM work_entries WHERE id IN (SELECT value FROM json_each(?)) ORDER BY rowid")
    .all(JSON.stringify(ids)) as unknown as OwnLeg[];
  const said = new Map(legs.map((l): [string, Reported] => [l.id, { payload: {} }]));
  const refused = new Map(legs.map((l) => [l.id, new Set(report.refused)]));
  const summed = new Map<string, string>(); // the works a summary named → its leg there
  for (const line of report.lines) {
    const target = lineTarget(db, legs, line.ref);
    const why = typeof target === "string" ? target : applyLine(db, legs, line, target, said, summed, now);
    // A line that names no work of the run could have been about any of them.
    const about = typeof target === "string" ? legs : legs.filter((l) => l.work_id === target.own);
    for (const l of about) {
      if (why !== undefined) refused.get(l.id)!.add(`its "${line.op}" line ${why}`);
      else if (line.op === "work" || line.op === "ask" || (line.op === "end" && line.as !== "close")) said.get(l.id)!.news = true;
    }
  }
  if (report.files) applyFiles(db, legs, report.files, said, summed, now);
  for (const [id, why] of refused) if (why.size > 0) said.get(id)!.payload.problem = `Couldn't use all of its report: ${[...why].join("; ")}`;
  return said;
}

/** Gives the run's files to its one work, or in a shared run to the one work its summaries name. */
function applyFiles(
  db: DatabaseSync, legs: readonly OwnLeg[], { files, notKept }: NonNullable<RunReport["files"]>, said: Map<string, Reported>, summed: ReadonlyMap<string, string>, now: () => Date,
): void {
  const shared = new Set(legs.map((l) => l.work_id)).size > 1;
  const to = !shared ? legs[0]?.id : summed.size === 1 ? [...summed.values()][0] : undefined;
  if (to === undefined) {
    const reason = "the run is about several tasks, and it needs a summary line with the ref of exactly one";
    for (const s of said.values()) s.payload.notKept = capNotKept([...files.map(({ name }) => ({ name, reason })), ...notKept]);
    return;
  }
  const lost = files.filter((f) => !storeFile(db, to, f)).map(({ name }) => ({ name, reason: "it couldn't be stored" }));
  const left = capNotKept([...notKept, ...lost]);
  const own = said.get(to);
  if (own) own.news = true;
  if (left.length === 0) return;
  if (own) own.payload.notKept = left;
  else settleLeg(db, to, "quiet", { notKept: left }, now); // a follow-up's leg, settled with its summary
}

/** The work a line is about: `own` = the run's, `id` = that one or a direct child of it. A text = why there is none. */
function lineTarget(db: DatabaseSync, legs: readonly OwnLeg[], ref: string | undefined): { id: string; own: string } | string {
  const own = [...new Set(legs.map((l) => l.work_id))];
  if (ref === undefined) return own.length === 1 ? { id: own[0]!, own: own[0]! } : "needs a ref, because the run is about several tasks";
  const named = own.find((id) => db.prepare("SELECT 1 FROM work_refs WHERE work_id = ? AND ref = ?").get(id, ref));
  if (named) return { id: named, own: named };
  const child = newestWorkFor(db, ref);
  return child?.parentId && own.includes(child.parentId) ? { id: child.id, own: child.parentId } : "names a ref that is neither its task nor a follow-up of it";
}

/** Undefined = applied, else why not: fixed wording, never the report's text. */
function applyLine(
  db: DatabaseSync, legs: readonly OwnLeg[], line: WorkLine, { id: target }: { id: string }, said: Map<string, Reported>, summed: Map<string, string>, now: () => Date,
): string | undefined {
  const leg = legs.find((l) => l.work_id === target);
  const { routine } = legs[0]!;
  /** A leg of its own on a child. No run id: what this run hands on must not carry the child along (`runLegs`). */
  const childLeg = (status: "ok" | "quiet", payload: Reported["payload"]): string => {
    const id = openLeg(db, target, { routine, status: "running" }, now);
    settleLeg(db, id, status, payload, now);
    return id;
  };
  switch (line.op) {
    case "summary":
      if (leg) said.get(leg.id)!.payload.summary = line.text;
      // A follow-up is told, but nothing about its state changes.
      summed.set(target, leg?.id ?? childLeg("quiet", { summary: line.text }));
      return undefined;
    case "ask": {
      const { title, questions, defaultAt } = line;
      const before = openQuestions(db, target);
      const { run_id: runId, todo_id: todoId } = leg ?? legs[0]!;
      const ref = line.ref ?? leg?.ref ?? undefined;
      const asked = addQuestion(db, target, { title, questions, ...(defaultAt ? { defaultAt } : {}), ...(ref !== undefined ? { ref } : {}) }, { routine, ...(runId ? { runId } : {}), ...(todoId ? { todoId } : {}) }, now);
      for (const q of before) if (askedOn(db, q) === askedOn(db, asked)) settleQuestion(db, q, { by: "replaced" }, now);
      return undefined;
    }
    case "end":
      if (leg) { said.get(leg.id)!.payload.asks = line.as; return undefined; }
      if (line.as !== "close") return "can only close a follow-up";
      if (workRow(db, target)!.state !== "closed") childLeg("ok", { asks: "close" });
      return undefined;
    case "work": {
      const { childRef, title, url } = line;
      const known = newestWorkFor(db, childRef);
      if (known?.parentId === target) return undefined; // registered before
      if (known && (hasAncestor(db, target, known.id) || (known.state !== "closed" && known.parentId))) return "names a ref that already belongs to other work";
      const { project } = workRow(db, target)!;
      // A poll may have found the new ticket before this run ended: that work becomes the child.
      const child = bindWork(db, { ref: childRef, title, routine, ...(url ? { url } : {}), ...(project ? { project } : {}) }, now);
      db.prepare("UPDATE works SET parent_id = ? WHERE id = ?").run(target, child.id);
      return undefined;
    }
  }
}

/** The work `ref` stands for now: the open one, else the last that had it. */
function newestWorkFor(db: DatabaseSync, ref: string): Work | undefined {
  const row = db.prepare("SELECT w.* FROM works w JOIN work_refs r ON r.work_id = w.id WHERE r.ref = ? ORDER BY r.open DESC, w.rowid DESC LIMIT 1").get(ref) as unknown as WorkRow | undefined;
  return row && toWork(row);
}

/** Removes a quiet plain run's work when that leg is all it has, once the run hands nothing on. */
function dropQuietWork(db: DatabaseSync, legId: string): void {
  const alone = db.prepare(
    `SELECT work_id FROM work_entries e WHERE id = ? AND status = 'quiet' AND json_extract(payload, '$.problem') IS NULL
       AND COALESCE(json_extract(payload, '$.handoff'), 'none') = 'none'
       AND NOT EXISTS (SELECT 1 FROM work_entries o WHERE o.work_id = e.work_id AND o.id <> e.id)`,
  ).get(legId) as { work_id: string } | undefined;
  if (!alone) return;
  db.prepare("DELETE FROM work_entries WHERE id = ?").run(legId);
  db.prepare("DELETE FROM work_refs WHERE work_id = ?").run(alone.work_id);
  db.prepare("DELETE FROM works WHERE id = ?").run(alone.work_id);
}

/** The leg's sprout failed on this work, and nothing of it went well since. */
function followsFailure(db: DatabaseSync, id: string): boolean {
  const row = db.prepare("SELECT work_id FROM work_entries WHERE id = ?").get(id) as { work_id: string } | undefined;
  return row !== undefined && pathsOf(entriesOf(db, row.work_id)).some((path) => {
    const legs = path.filter((e) => e.kind === "leg");
    const at = legs.findIndex((l) => l.id === id);
    const own = legs.slice(0, Math.max(at, 0)).filter((l) => l.routine === legs[at]!.routine && !isLive(l) && counts(l));
    const last = own.at(-1);
    return last !== undefined && (isStuck(last) || unanswered(own).length > 0);
  });
}

/** Catches legs up with todos an older build changed on this file: gone = cancelled, finished = its result. */
function repairTodoLegs(db: DatabaseSync, now: Date): void {
  const stale = db.prepare(
    `SELECT e.id, t.status, t.finished_at, t.result_summary FROM work_entries e LEFT JOIN todos t ON t.id = e.todo_id
     WHERE e.kind = 'leg' AND e.todo_id IS NOT NULL
       AND ((e.status = 'queued' AND t.id IS NULL) OR (e.status IN ('queued', 'running') AND t.status IN ('done', 'failed')))`,
  );
  if (stale.all().length === 0) return;
  const repair = (): void => {
    // Read again: another process may have moved them before this one got the write lock.
    for (const s of stale.all() as { id: string; status: "done" | "failed" | null; finished_at: string | null; result_summary: string | null }[]) {
      if (s.status === null) settleLeg(db, s.id, "cancelled", { problem: "Its task is no longer in the queue" }, () => now);
      else settleLeg(db, s.id, todoLegStatus(s.status, s.result_summary ?? undefined), {}, () => (s.finished_at ? new Date(s.finished_at) : now));
    }
  };
  if (db.isTransaction) repair();
  else transaction(db, repair);
}

/** The project of a sprout's work: that of its first step folder inside a registered one, by name.
 * Never throws: an unreadable file means no project, not a task that can't be queued. */
export async function sproutWorkProject(dir: string, routine: string): Promise<string | undefined> {
  try {
    const [routines, projects] = await Promise.all([loadRoutines(routinesDir(dir)), loadProjects(projectsFile(dir))]);
    const folders = (routines.find((r) => r.name === routine)?.steps ?? []).flatMap((s) => (s.kind !== "chat" && s.project ? [s.project] : []));
    return folders.map((f) => projectForFolder(f, projects)).find((p) => p !== undefined)?.name;
  } catch (err) {
    console.error(`bean: finding the project of sprout "${routine}" failed`, err);
    return undefined;
  }
}

/** A work as shown: with the stall applied, and what asks for the owner. */
export type WorkView = Work & Pick<DerivedState, "entryId" | "reason"> & {
  /** A handoff of this work waits: for which sprout, and why. */
  onHold?: { target: string; reason: string };
};

function groupBy<T>(items: T[], keyOf: (item: T) => string | undefined): Map<string | undefined, T[]> {
  const groups = new Map<string | undefined, T[]>();
  for (const item of items) {
    const group = groups.get(keyOf(item));
    if (group) group.push(item);
    else groups.set(keyOf(item), [item]);
  }
  return groups;
}

/** Every open work with the 48-hour stall applied. */
function openWorks(db: DatabaseSync, now: Date): Map<string, WorkView> {
  repairTodoLegs(db, now);
  const works = (db.prepare("SELECT * FROM works WHERE state <> 'closed'").all() as unknown as WorkRow[]).map(toWork);
  const entries = groupBy(
    (db.prepare("SELECT * FROM work_entries WHERE work_id IN (SELECT id FROM works WHERE state <> 'closed') ORDER BY rowid").all() as unknown as EntryRow[]).map(toEntry),
    (e) => e.workId,
  );
  const children = groupBy(works, (w) => w.parentId);
  const holds = new Map((db.prepare(
    `SELECT e.work_id, h.target, h.reason FROM handoff_events h JOIN handoff_legs l ON l.event_id = h.id JOIN work_entries e ON e.id = l.entry_id
     WHERE h.status = 'held' ORDER BY h.created_at DESC, h.rowid DESC`,
  ).all() as { work_id: string; target: string; reason: string | null }[]).map((h) => [h.work_id, { target: h.target, reason: h.reason ?? "" }]));
  const views = new Map<string, WorkView>();
  const view = (w: Work): WorkView => {
    const known = views.get(w.id);
    if (known) return known;
    const { live, since = w.createdAt, entryId, reason } = derive(w, entries.get(w.id) ?? []);
    const v: WorkView = { ...w, ...(entryId ? { entryId } : {}), ...(reason ? { reason } : {}), ...(holds.has(w.id) ? { onHold: holds.get(w.id)! } : {}) };
    views.set(w.id, v);
    if (w.origin !== "chat" && w.state === "moving" && !live && now.getTime() - Date.parse(since) >= WORK_STALL_MS
      && !(children.get(w.id) ?? []).some((c) => view(c).state === "moving")) {
      Object.assign(v, { state: "waiting", ask: "stuck", reason: "Nothing has picked this up for 2 days" } satisfies Partial<WorkView>);
    }
    return v;
  };
  for (const w of works) view(w);
  return views;
}

/** Every work, newest first.
 * shortcut: reads every row, move the lists' filters into SQL when closed works reach tens of thousands */
export function listWorks(db: DatabaseSync, now: Date = new Date()): WorkView[] {
  const open = openWorks(db, now);
  return (db.prepare("SELECT * FROM works ORDER BY created_at DESC, rowid DESC").all() as unknown as WorkRow[]).map((r) => open.get(r.id) ?? toWork(r));
}

export function getWork(db: DatabaseSync, id: string, now: Date = new Date()): { work: WorkView; refs: { ref: string; url?: string }[]; entries: WorkEntry[]; files: WorkFile[] } | undefined {
  const work = openWorks(db, now).get(id) ?? workRow(db, id);
  if (!work) return undefined;
  const refs = (db.prepare("SELECT ref, url FROM work_refs WHERE work_id = ? ORDER BY rowid").all(id) as { ref: string; url: string | null }[])
    .map((r) => ({ ref: r.ref, ...(r.url !== null ? { url: r.url } : {}) }));
  return { work, refs, entries: entriesOf(db, id), files: filesOf(db, id) };
}
