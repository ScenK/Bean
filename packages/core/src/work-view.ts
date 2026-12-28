// Works as a shell reads and closes them (#1784): one bounded page of rows, one work with its path, and the
// owner's verdicts. Owner only: rows quote private text and name signals, so no bot or member path calls this.
import type { DatabaseSync } from "node:sqlite";
import { dbFile } from "./config.js";
import { asksOf, type GroupHold, type SignalEntry } from "./coordination-types.js";
import type { CliName } from "./launcher.js";
import { openDb, transaction } from "./db.js";
import { LIVE_AGENT_NAMES } from "./handoff.js";
import { interruptedText } from "./plan-progress.js";
import type { Routine } from "./routine-store.js";
import { hasEnded, isArchived } from "./routine-until.js";
import { runHold } from "./standing.js";
import { ENDED_BEFORE_RUN } from "./todo-store.js";
import { ticketText } from "./watch.js";
import { filesOf, IMAGE_KINDS, removeWorkFile, type WorkFile } from "./work-files.js";
import {
  addVerdict, combineWorks, entriesOf, listWorks, openWorkFor, sameSide, seeChatLegs, ticketOf,
  type VerdictPayload, type WorkAsk, type WorkCloseReason, type WorkEntry, type WorkLeg, type WorkPlan, type WorkState, type WorkVerdict, type WorkView,
} from "./work-store.js";

export const WORK_PAGE = 100;
export const WORK_ENTRIES = 200;
/** What `workGet`'s entries may take of a remote frame. */
export const WORK_ENTRIES_BYTES = 8 * 1024 * 1024;
const RECENT_MS = 24 * 3_600_000;

/** A run by its record's id, or as the history has it. */
export type RunKey = { runId: string } | { routine: string; startedAt: string };
export interface WorkListFilter {
  /** `run` = every work the run `run` names had a leg on or asked something on, whatever its state. */
  section: "waiting" | "moving" | "recent" | "library" | "run";
  run?: RunKey;
  project?: string;
  /** Searches titles, refs and summaries. */
  q?: string;
  kind?: "accepted" | "reports" | "decisions" | "auto" | "unfinished";
  /** `recent`: closed since then (ISO). Absent = the last 24 hours. */
  since?: string;
  /** Also list what closed by itself with no ending set. Absent = only counted, in `undeclared` and `hidden`. */
  undeclared?: boolean;
  sort?: "date" | "bytes";
}
/** How a `stuck` work got there. `handoff` = its run went well but couldn't hand it on, `report` = part of its report was refused. */
export type StuckKind = "check" | "cancelled" | "handoff" | "report" | "failed" | "interrupted" | "stopped" | "stalled" | "reopened";
export interface WorkRow {
  id: string; title: string; project?: string; ref?: string; url?: string;
  state: WorkState; ask?: WorkAsk;
  /** The leg or question that asks. */
  entryId?: string;
  reason?: string; summary?: string;
  stuck?: StuckKind;
  /** The leg or question the row is about: what asks or was answered, else what runs or is queued, else the last one. */
  leg?: { id: string; routine?: string; runId?: string; startedAt: string; finishedAt?: string };
  /** A chat's work (#1792); it has no `leg`. `threadId` = the chat, absent once that was deleted. `agent` = whose turn the row
   * is about (absent: a plan's check), `running` = it, or the plan it is about, isn't over. */
  chat?: { threadId?: string; agent?: CliName; startedAt: string; running?: true };
  /** With `decide`: the sprout that asked takes an `answer`. Absent also from an older core. */
  answerable?: true;
  /** It can be combined with other work (#1794). Absent also from an older core. */
  combinable?: true;
  /** A leg of it waits in a queue, also beside what asks. */
  queued?: true;
  /** Where a send-back goes; `problem` completes "which …". */
  sendTo?: { name: string; problem?: string };
  openChildren: { id: string; ref?: string; title: string }[];
  /** `step` counts from 1; `who` = the CLI of that step, else its kind. */
  running?: { who: string; step: number; steps: number; startedAt: string };
  /** `off` = its sprout is turned off, and `text` is a whole sentence. `signal` = the one it waits on (absent also from an older core). */
  hold?: { text: string; canForce: boolean; off?: true; signal?: string };
  /** Its newest image. */
  thumb?: { fileId: string; bytes: number };
  /** It has a video. */
  video?: true;
  /** What its kept files take; absent = it has none. */
  bytes?: number;
  createdAt: string; updatedAt: string; closedAt?: string; closeReason?: WorkCloseReason;
}
export interface WorkPage {
  items: WorkRow[];
  /** Everything that waits, by project, whatever the filter. */
  waiting: { project?: string; count: number }[];
  /** Work that only waits in a sprout's queue with nothing holding it: counted here instead of listed in `moving`. */
  queued: { routine: string; count: number }[];
  undeclared: { routine: string; count: number }[];
  hidden: number;
  /** All kept files together, whatever the filter. */
  bytes: number;
  /** When the first work was made; absent = there is none. */
  trackedSince?: string;
  next?: string;
}
export type WorkDetail = {
  work: WorkRow; entries: WorkEntry[]; older: number; children: WorkRow[]; files: WorkFile[];
  parent?: { id: string; ref?: string; title: string };
  /** The leg whose result there is to look at: the newest that handed files in, else the one that is or was asked about. */
  deliverable?: string;
  /** What ended after that leg: another sprout on this work (`name`), or a child (`id`, and its ref or title). */
  changed?: { id?: string; name: string; at: string }[];
} | { gone: true };
/** What starts or stops something (`workRunAct`). `entryId` = the leg it is about. */
export type WorkRunAction =
  | { kind: "sendBack" | "acceptAndTicket"; entryId: string; text: string }
  /** `entryId` = the question. One choice per question, null = something else, which `note` then says. */
  | { kind: "answer"; entryId: string; choices: (number | null)[]; note?: string }
  | { kind: "retry" | "runAnyway"; entryId: string }
  /** `all` = also when its run works on others. */
  | { kind: "stop"; entryId: string; all?: boolean };
export type WorkRecordAction =
  /** `done` on a chat's work closes it and needs no `entryId`. `seen` = its owner looked at the chat after that turn ended. */
  | { kind: "accept" | "seen"; entryId: string }
  | { kind: "done"; entryId?: string }
  | { kind: "dismiss" | "reopen" }
  | { kind: "rename"; text: string }
  /** Moves its path into the work `into`, which is what the answer shows. */
  | { kind: "combine"; into: string }
  | { kind: "removeFile"; fileId: string };
export type WorkAction = WorkRecordAction | WorkRunAction;
export type WorkActResult =
  /** `ahead` = with `queued`: the tasks that run before it. */
  | { ok: true; work: WorkRow; started?: "started" | "next" | "queued"; ahead?: number }
  | { refused: string; work?: WorkRow; others?: { id: string; title: string }[] };

/** What rows show that isn't in the works tables. */
export interface WorkFacts {
  routines: readonly Routine[];
  signals: readonly SignalEntry[];
  groups: readonly GroupHold[];
  /** The live status of a run going on in this process; `step` counts from 0. */
  running: (runId: string) => { step: number; steps: number } | undefined;
}

export const WORK_CHANGED = "This changed while you were looking";

const liveLegs = (entries: readonly WorkEntry[]): WorkLeg[] =>
  entries.filter((e): e is WorkLeg => e.kind === "leg" && (e.status === "queued" || e.status === "running"));

/** Why this sprout can't be given a task: completes "which …". */
export function taskProblem(name: string, routines: readonly Routine[], now: Date): string | undefined {
  const to = routines.find((r) => r.name === name);
  return !to ? "was deleted" : isArchived(to, now) ? "is archived" : hasEnded(to, now) ? "has ended"
    : to.todoDriven !== true || to.steps.length === 0 ? "doesn't take tasks" : undefined;
}

export function sendToOf(entries: readonly WorkEntry[], asking: WorkEntry | undefined, routines: readonly Routine[], now: Date): WorkRow["sendTo"] {
  // Where it was sent back before, also when that can't take it any more: never quietly somewhere else.
  const before = entries.findLast((e): e is WorkVerdict => e.kind === "verdict" && e.payload.action === "sent-back" && e.payload.to !== undefined && (!asking || sameSide(e, asking)))?.payload.to;
  const from = routines.find((r) => r.name === asking?.routine);
  const name = before ?? (from && asksOf(from).asks?.sendTo);
  if (name === undefined) return undefined;
  const problem = taskProblem(name, routines, now);
  return { name, ...(problem ? { problem } : {}) };
}

function stuckKind(w: WorkView, asking: WorkEntry | undefined): StuckKind {
  // An expired one too: an older shell has no word for that.
  if (asking?.kind === "plan") return asking.payload.state === "failed" ? "failed" : "interrupted";
  if (asking?.kind !== "leg") return w.reason === "Reopened" ? "reopened" : "stalled";
  const { status, payload } = asking;
  if (status === "needs-attention") return "check";
  if (status === "failed" || status === "stopped" || status === "interrupted" || status === "cancelled") return status;
  return payload.problemAt !== undefined ? "handoff" : "report";
}

const firstLine = (text: string | undefined): string | undefined =>
  text?.split("\n").map((l) => l.replace(/^[#>*\s-]+/, "").trim()).find(Boolean)?.slice(0, 200);
/** A step id starts a sentence; a command or an instruction stays as written. */
const stepWord = (label: string): string => (/^[a-z][a-z0-9-]*$/.test(label) ? label[0]!.toUpperCase() + label.slice(1) : label);

/** Why the leg is stuck, in words; its own `problem` comes last. */
function stuckText({ status, routine, payload: { outline = [], problem, summary } }: WorkLeg): string | undefined {
  const last = outline.at(-1);
  if (status === "cancelled") return problem === ENDED_BEFORE_RUN ? problem : `Removed from ${routine ?? "the"}${routine ? "'s" : ""} queue`;
  const failed = outline.findLast((s) => !s.ok)?.label;
  const said = firstLine(summary);
  const how = status === "failed" ? `${failed ? stepWord(failed) : "The run"} failed${said ? `: ${said}` : ""}`
    : status === "needs-attention" ? (last ? `${stepWord(last.label)} said no` : "A check said no")
      : status === "stopped" ? `You stopped this${last?.step ? ` at step ${last.step}` : ""}`
        : status === "interrupted" ? "Bean stopped before this finished. Nothing was re-run." : undefined;
  return [how, problem].filter(Boolean).join(" · ") || undefined;
}

/** What keeps a queued task of `r` from starting. */
function queueHold(r: Routine, f: WorkFacts, now: Date): WorkRow["hold"] {
  if (!r.enabled) return { text: `${r.name} is turned off, so this won't start.`, canForce: false, off: true };
  const hold = runHold(r, f.signals, f.groups, now);
  return hold && { text: hold.text, canForce: hold.canForce, ...(hold.signal !== undefined ? { signal: hold.signal } : {}) };
}

function reasonOf(w: WorkView, entries: readonly WorkEntry[], asking: WorkEntry | undefined, elsewhere: boolean): string | undefined {
  if (asking?.kind === "question") {
    const n = asking.payload.questions.length;
    return `${asking.routine ?? "Bean"} has ${n} question${n === 1 ? "" : "s"}`;
  }
  if (w.ask === "stuck" && asking?.kind === "leg") return stuckText(asking) ?? w.reason;
  if (w.reason !== undefined || w.state !== "moving") return w.reason;
  if (elsewhere) return "Running in another Bean process";
  const last = entries.findLast((e) => e.kind === "leg" && e.status !== "quiet");
  return last && liveLegs(entries).length === 0 ? `${last.routine} finished. Waiting for the next sprout.` : undefined;
}

function planText({ finishedAt, payload }: WorkPlan): string {
  const { state, expired, steps, current, seen } = payload;
  const n = `${current + 1} of ${steps.length}`;
  const at = `step ${n}`;
  const who = steps[current]?.who;
  if (finishedAt === undefined) return state === "running" ? `Step ${n} · ${who === undefined || who === "command" ? "Check" : LIVE_AGENT_NAMES[who]}` : `Plan is waiting for your OK at ${at}`;
  if (state === "interrupted") return expired ? `Plan expired at ${at}. Open the chat to go on.` : interruptedText(payload);
  return state === "failed" ? `Plan failed at ${at}` : state === "done" && !seen ? "Plan finished" : "Your turn";
}

/** What a chat's row says instead of a run. */
function chatFacts(w: WorkView, entries: readonly WorkEntry[], asking: WorkEntry | undefined): Pick<WorkRow, "chat" | "reason"> {
  const running = legsOf(entries).findLast((l) => l.status === "running");
  const about = asking ?? entries.findLast((e) => e.kind === "plan" && e.finishedAt === undefined) ?? running ?? entries.findLast((e) => e.kind === "leg" || e.kind === "plan");
  if (about?.kind === "plan") {
    const who = about.payload.steps[about.payload.current]?.who;
    return {
      chat: {
        startedAt: about.startedAt, ...(who !== undefined && who !== "command" ? { agent: who } : {}),
        ...(w.threadId ? { threadId: w.threadId } : {}), ...(about.finishedAt === undefined ? { running: true as const } : {}),
      },
      ...(w.state === "closed" ? {} : { reason: planText(about) }),
    };
  }
  const leg = about;
  if (leg?.kind !== "leg" || !leg.payload.agent) return {};
  const name = LIVE_AGENT_NAMES[leg.payload.agent];
  const said = firstLine(leg.payload.summary);
  const reason = w.state === "closed" ? undefined : w.ask === "read" ? `${name} finished`
    : w.ask !== "stuck" ? (running ? `${name} is working` : "Your turn")
      : leg.status === "interrupted" ? `Bean stopped before ${name} finished. Nothing was re-run.` : `${name} failed${said ? `: ${said}` : ""}`;
  return {
    chat: { agent: leg.payload.agent, startedAt: leg.startedAt, ...(w.threadId ? { threadId: w.threadId } : {}), ...(running ? { running: true as const } : {}) },
    ...(reason ? { reason } : {}),
  };
}

function toRow(db: DatabaseSync, w: WorkView, f: WorkFacts, now: Date): WorkRow {
  const entries = entriesOf(db, w.id);
  const asking = entries.find((e) => e.id === w.entryId);
  // A question's own ticket: "Open the ticket" is where its answer goes.
  const ref = ticketOf(db, w.id, asking?.kind === "question" ? asking.payload.ref : undefined);
  const live = liveLegs(entries);
  const chat = w.origin === "chat" ? chatFacts(w, entries, entries.find((e) => e.id === w.entryId)) : undefined;
  const run = chat ? undefined : live.findLast((l) => l.status === "running");
  const at = run?.runId === undefined ? undefined : f.running(run.runId);
  const step = at && f.routines.find((r) => r.name === run!.routine)?.steps[at.step];
  const queued = live.findLast((l) => l.status === "queued");
  const target = queued && f.routines.find((r) => r.name === queued.routine);
  const next = w.onHold && f.routines.find((r) => r.name === w.onHold!.target);
  const nextSignal = next && queueHold(next, f, now)?.signal;
  const held = target && !run ? queueHold(target, f, now)
    : w.onHold && !run ? { text: `${w.onHold.target}: ${w.onHold.reason}`, canForce: false, ...(nextSignal !== undefined ? { signal: nextSignal } : {}) } : undefined;
  // The verdict's own leg first: that is what was accepted or read.
  const answered = entries.findLast((e) => e.kind === "verdict")?.payload.answers;
  const about = asking ?? (w.state === "closed" ? entries.find((e) => e.id === answered) : undefined);
  const summary = (about?.kind === "leg" ? about.payload.summary : undefined)
    ?? entries.findLast((e): e is WorkLeg => e.kind === "leg" && e.payload.summary !== undefined && e.status !== "quiet")?.payload.summary;
  const leg = about ?? run ?? queued ?? entries.findLast((e) => e.kind === "leg" && e.status !== "quiet") ?? entries.findLast((e) => e.kind === "leg");
  const reason = chat ? chat.reason : reasonOf(w, entries, asking, run !== undefined && !at);
  const sendTo = w.state === "waiting" ? sendToOf(entries, asking, f.routines, now) : undefined;
  const files = filesOf(db, w.id);
  const thumb = files.findLast((x) => IMAGE_KINDS.includes(x.kind));
  const children = db.prepare("SELECT id, title FROM works WHERE parent_id = ? AND state <> 'closed' ORDER BY rowid").all(w.id) as { id: string; title: string }[];
  return {
    id: w.id, title: w.title, state: w.state, createdAt: w.createdAt, updatedAt: w.updatedAt,
    openChildren: children.map(({ id, title }) => { const r = ticketOf(db, id); return { id, title, ...(r ? { ref: r.ref } : {}) }; }),
    ...(w.project !== undefined ? { project: w.project } : {}),
    ...(ref ? { ref: ref.ref, ...(ref.url !== null ? { url: ref.url } : {}) } : {}),
    ...(w.ask ? { ask: w.ask } : {}), ...(w.entryId ? { entryId: w.entryId } : {}),
    ...(reason ? { reason } : {}), ...(summary ? { summary } : {}), ...(sendTo ? { sendTo } : {}),
    ...(run && at ? { running: { who: step?.kind === "delegate" && step.cli ? step.cli : step?.kind ?? "step", step: at.step + 1, steps: at.steps, startedAt: run.startedAt } } : {}),
    ...(held ? { hold: held } : {}), ...(queued ? { queued: true as const } : {}),
    ...(asking?.kind === "question" && asking.routine !== undefined && !taskProblem(asking.routine, f.routines, now) ? { answerable: true as const } : {}),
    ...(w.origin === "sprout" && w.state !== "closed" && live.length === 0 ? { combinable: true as const } : {}),
    ...(w.ask === "stuck" ? { stuck: stuckKind(w, asking) } : {}),
    ...(chat?.chat ? { chat: chat.chat } : {}),
    ...(leg && !chat ? { leg: {
      id: leg.id, startedAt: leg.startedAt, ...(leg.routine !== undefined ? { routine: leg.routine } : {}),
      ...(leg.runId !== undefined ? { runId: leg.runId } : {}), ...(leg.finishedAt !== undefined ? { finishedAt: leg.finishedAt } : {}),
    } } : {}),
    ...(thumb ? { thumb: { fileId: thumb.id, bytes: thumb.bytes } } : {}),
    ...(files.some((x) => x.kind === "mp4" || x.kind === "webm") ? { video: true as const } : {}),
    ...(files.length > 0 ? { bytes: files.reduce((n, x) => n + x.bytes, 0) } : {}),
    ...(w.closedAt ? { closedAt: w.closedAt } : {}), ...(w.closeReason ? { closeReason: w.closeReason } : {}),
  };
}

/** Work that closed by itself after a sprout that declares nothing → that sprout. */
function undeclaredWorks(db: DatabaseSync): Map<string, string> {
  const rows = db.prepare(
    `SELECT w.id, e.routine FROM works w JOIN work_entries e ON e.rowid = (
       SELECT MAX(rowid) FROM work_entries WHERE work_id = w.id AND kind = 'leg' AND finished_at <= w.closed_at
         AND (status = 'ok' OR (status = 'quiet' AND json_extract(payload, '$.clears') = 1)))
     WHERE w.state = 'closed' AND w.close_reason = 'auto' AND json_extract(e.payload, '$.asks') IS NULL`,
  ).all() as { id: string; routine: string }[];
  return new Map(rows.map((r) => [r.id, r.routine]));
}

function count<K extends string | undefined>(keys: readonly K[]): { key: K; count: number }[] {
  const n = new Map<K, number>();
  for (const k of keys) n.set(k, (n.get(k) ?? 0) + 1);
  return [...n].map(([key, c]) => ({ key, count: c })).sort((a, b) => b.count - a.count);
}

const ASK_ORDER: Record<WorkAsk, number> = { decide: 0, stuck: 1, accept: 2, read: 3 };
type Key = (string | number)[];
/** Element by element; keys of one order have the same shape. */
function compare(a: Key, b: Key): number {
  for (const [i, x] of a.entries()) if (x !== b[i]) return x < b[i]! ? -1 : 1;
  return 0;
}

/** The order of a list. Its keys end in the id and don't change while other work closes, so a page
 * starts where the last one ended. */
function orderOf(db: DatabaseSync, { section, sort }: WorkListFilter): { name: string; down: boolean; key: (w: WorkView) => Key } {
  if (section === "waiting") return { name: "ask", down: false, key: (w) => [ASK_ORDER[w.ask!], w.createdAt, w.id] };
  if (section === "moving" || section === "run") return { name: "made", down: true, key: (w) => [w.createdAt, w.id] };
  if (sort !== "bytes") return { name: "closed", down: true, key: (w) => [w.closedAt ?? "", w.id] };
  const sizes = new Map((db.prepare("SELECT work_id, SUM(bytes) AS n FROM work_files GROUP BY work_id").all() as { work_id: string; n: number }[]).map((r) => [r.work_id, r.n]));
  return { name: "bytes", down: true, key: (w) => [sizes.get(w.id) ?? 0, w.closedAt ?? "", w.id] };
}

/** The key a page ended on. Throws on one that isn't from this order. */
function parseCursor(cursor: string, name: string, like: Key): Key {
  let v: unknown;
  try { v = JSON.parse(cursor); } catch { /* refused below */ }
  if (!Array.isArray(v) || v[0] !== name || v.length !== like.length + 1 || like.some((x, i) => typeof x !== typeof v[i + 1])) throw new Error("malformed page cursor");
  return v.slice(1) as Key;
}

/** The works that match `q` in their title, ref or a summary. */
function searchWorks(db: DatabaseSync, q: string): (w: WorkView) => boolean {
  const needle = q.trim().toLowerCase();
  const texts = new Map<string, string>();
  const add = (id: string, text: string): void => { texts.set(id, `${texts.get(id) ?? ""}\n${text.toLowerCase()}`); };
  for (const r of db.prepare("SELECT work_id, ref FROM work_refs").all() as { work_id: string; ref: string }[]) add(r.work_id, r.ref);
  for (const e of db.prepare("SELECT work_id, json_extract(payload, '$.summary') AS text FROM work_entries WHERE kind = 'leg' AND json_extract(payload, '$.summary') IS NOT NULL")
    .all() as { work_id: string; text: string }[]) add(e.work_id, e.text);
  return (w) => w.title.toLowerCase().includes(needle) || (texts.get(w.id)?.includes(needle) ?? false);
}

function kindFilter(db: DatabaseSync, kind: NonNullable<WorkListFilter["kind"]>): (w: WorkView) => boolean {
  switch (kind) {
    case "accepted": return (w) => w.closeReason === "accepted";
    // Also one a newer report took the place of.
    case "reports": return (w) => w.closeReason === "read" || w.closeReason === "replaced";
    case "auto": return (w) => w.closeReason === "auto";
    case "unfinished": return (w) => w.closeReason === "dismissed";
    case "decisions": {
      const asked = new Set((db.prepare("SELECT DISTINCT work_id FROM work_entries WHERE kind = 'question'").all() as { work_id: string }[]).map((r) => r.work_id));
      return (w) => asked.has(w.id);
    }
  }
}

/** One page of a section. `cursor` is the previous page's `next`. A `run` without its `runId` finds nothing: its caller looks that up. */
export function workList(dir: string, filter: WorkListFilter, cursor: string | undefined, facts: WorkFacts, now: Date = new Date()): WorkPage {
  const db = openDb(dbFile(dir));
  const { section, project, q, kind } = filter;
  const all = listWorks(db, now);
  const inProject = all.filter((w) => project === undefined || w.project === project);

  // Only queued, with nothing in its way: one line per sprout.
  const legs = db.prepare("SELECT work_id, routine, status FROM work_entries WHERE kind = 'leg' AND status IN ('queued', 'running') ORDER BY rowid")
    .all() as { work_id: string; routine: string; status: string }[];
  const running = new Set(legs.filter((l) => l.status === "running").map((l) => l.work_id));
  const queuedOn = new Map(legs.filter((l) => !running.has(l.work_id)).map((l) => [l.work_id, l.routine]));
  const held = new Set(facts.routines.filter((r) => queueHold(r, facts, now)).map((r) => r.name));
  const waitsIn = (w: WorkView): string | undefined => {
    const routine = w.state === "moving" ? queuedOn.get(w.id) : undefined;
    return routine === undefined || held.has(routine) ? undefined : routine;
  };

  const since = section === "recent" ? Date.parse(filter.since ?? new Date(now.getTime() - RECENT_MS).toISOString()) : undefined;
  if (Number.isNaN(since)) throw new Error("since must be a time");
  const found = q?.trim() ? searchWorks(db, q) : undefined;
  const ofKind = kind && kindFilter(db, kind);
  const { run } = filter;
  const ofRun = section === "run" && run && "runId" in run
    ? new Set((db.prepare("SELECT work_id FROM work_entries WHERE run_id = ? AND kind IN ('leg', 'question')").all(run.runId) as { work_id: string }[]).map((r) => r.work_id)) : undefined;
  const matching = inProject.filter((w) => (section === "run" ? ofRun?.has(w.id) : section === "waiting" || section === "moving" ? w.state === section : w.state === "closed")
    && (since === undefined || Date.parse(w.closedAt ?? "") >= since) && (!ofKind || ofKind(w)) && (!found || found(w)));

  const noEnding = section === "recent" || section === "library" ? undeclaredWorks(db) : new Map<string, string>();
  const undeclared = matching.flatMap((w) => noEnding.get(w.id) ?? []);
  const listed = section === "run" ? matching : matching.filter((w) => (filter.undeclared || !noEnding.has(w.id)) && waitsIn(w) === undefined);

  const order = orderOf(db, filter);
  const sign = order.down ? -1 : 1;
  const sorted = listed.map((w) => ({ w, key: order.key(w) })).sort((a, b) => sign * compare(a.key, b.key));
  const like = order.key({ ask: "read", createdAt: "", id: "" } as WorkView);
  const after = cursor === undefined ? undefined : parseCursor(cursor, order.name, like);
  const rest = after ? sorted.filter((x) => sign * compare(x.key, after) > 0) : sorted;
  const page = rest.slice(0, WORK_PAGE);
  const trackedSince = all.at(-1)?.createdAt; // newest first
  return {
    items: page.map(({ w }) => toRow(db, w, facts, now)),
    waiting: count(all.filter((w) => w.state === "waiting").map((w) => w.project)).map(({ key, count: n }) => ({ ...(key !== undefined ? { project: key } : {}), count: n })),
    queued: count(inProject.flatMap((w) => waitsIn(w) ?? [])).map(({ key, count: n }) => ({ routine: key, count: n })),
    undeclared: count(undeclared).map(({ key, count: n }) => ({ routine: key, count: n })),
    hidden: filter.undeclared ? 0 : undeclared.length,
    bytes: (db.prepare("SELECT COALESCE(SUM(bytes), 0) AS n FROM work_files").get() as { n: number }).n,
    ...(trackedSince !== undefined ? { trackedSince } : {}),
    ...(rest.length > page.length ? { next: JSON.stringify([order.name, ...page.at(-1)!.key]) } : {}),
  };
}

/** `idOrChat` = the work's id, or that of the chat it belongs to. One that was combined answers with the work it is in now. */
export function workGet(dir: string, idOrChat: string, facts: WorkFacts, now: Date = new Date()): WorkDetail {
  const db = openDb(dbFile(dir));
  const all = listWorks(db, now);
  const asked = all.find((w) => w.id === idOrChat || w.threadId === idOrChat);
  const work = asked?.combinedInto === undefined ? asked : all.find((w) => w.id === asked.combinedInto);
  if (!work) return { gone: true };
  const { id } = work;
  const entries = entriesOf(db, id);
  let from = entries.length;
  for (let left = WORK_ENTRIES_BYTES; from > 0 && entries.length - from < WORK_ENTRIES; from--) {
    left -= Buffer.byteLength(JSON.stringify(entries[from - 1]), "utf8");
    if (left < 0) break;
  }
  const row = toRow(db, work, facts, now);
  const files = filesOf(db, id);
  const children = all.filter((w) => w.parentId === id).reverse().map((w) => toRow(db, w, facts, now)); // in the order they were made
  const parent = all.find((w) => w.id === work.parentId);
  const legs = legsOf(entries);
  const result = legs.findLast((l) => files.some((f) => f.entryId === l.id) || l.payload.notKept?.length)
    ?? (work.ask === "accept" || work.ask === "read" || work.closeReason === "accepted" || work.closeReason === "read" ? legs.find((l) => l.id === row.leg?.id) : undefined);
  return {
    work: row, entries: entries.slice(from), older: from, children, files,
    ...(parent ? { parent: { id: parent.id, title: parent.title, ...firstRef(db, parent.id) } } : {}),
    ...(result ? { deliverable: result.id, changed: endedAfter(result, legs, children.map((c) => ({ id: c.id, name: c.ref ?? c.title, legs: legsOf(entriesOf(db, c.id)) }))) } : {}),
  };
}

const legsOf = (entries: readonly WorkEntry[]): WorkLeg[] => entries.filter((e): e is WorkLeg => e.kind === "leg");
function firstRef(db: DatabaseSync, id: string): { ref?: string } {
  const row = db.prepare("SELECT ref FROM work_refs WHERE work_id = ? ORDER BY rowid LIMIT 1").get(id) as { ref: string } | undefined;
  return row ? { ref: row.ref } : {};
}

/** The runs that did something after `result` ended, the last one of each sprout or child. Its own run's other legs are the same result. */
function endedAfter(result: WorkLeg, own: readonly WorkLeg[], children: readonly { id: string; name: string; legs: readonly WorkLeg[] }[]): { id?: string; name: string; at: string }[] {
  const later = (legs: readonly WorkLeg[]): WorkLeg[] => legs.filter((l) => result.finishedAt !== undefined && l.finishedAt !== undefined && l.finishedAt > result.finishedAt
    && l.status !== "quiet" && l.status !== "cancelled" && (l.runId === undefined || l.runId !== result.runId)).sort((a, b) => (a.finishedAt! < b.finishedAt! ? -1 : 1));
  const mine = new Map(later(own).map((l) => [l.routine ?? "Bean", l.finishedAt!]));
  return [
    ...[...mine].map(([name, at]) => ({ name, at })),
    ...children.flatMap(({ id, name, legs }) => { const at = later(legs).at(-1)?.finishedAt; return at ? [{ id, name, at }] : []; }),
  ];
}

export function rowOf(db: DatabaseSync, id: string, facts: WorkFacts, now: Date): WorkRow | undefined {
  const w = listWorks(db, now).find((x) => x.id === id);
  return w && toRow(db, w, facts, now);
}

/** The owner's action, checked against what is true now. A refusal changes nothing. */
export function workAct(dir: string, id: string, action: WorkRecordAction, facts: WorkFacts, now: () => Date = () => new Date()): WorkActResult {
  const db = openDb(dbFile(dir));
  const view = (of: string): WorkRow | undefined => rowOf(db, of, facts, now());
  if (action.kind === "removeFile") {
    const removed = removeWorkFile(db, dir, id, action.fileId);
    const work = view(id);
    return removed && work ? { ok: true, work } : { refused: "This file is already gone", ...(work ? { work } : {}) };
  }
  // The reason, and the work it is about.
  const refused = transaction(db, (): { why: string; about?: string } | undefined => {
    const w = listWorks(db, now()).find((x) => x.id === id);
    if (!w) return { why: "This work is gone" };
    const last = entriesOf(db, id).findLast((e) => e.kind === "verdict")?.payload;
    const give = (verdict: VerdictPayload): undefined => { addVerdict(db, id, verdict, now); };
    if (action.kind === "done" && w.origin === "chat") {
      if (w.state === "closed") return w.closeReason === "accepted" ? undefined : { why: "This work is already closed" };
      if (action.entryId !== undefined && action.entryId !== w.entryId) return { why: WORK_CHANGED };
      if (entriesOf(db, id).some((e) => e.kind === "plan" && e.finishedAt === undefined)) return { why: "A plan is still on in this chat" };
      if (liveLegs(entriesOf(db, id)).length > 0) return { why: "An agent is still working in this chat" };
      return give({ action: "accepted", ...(w.entryId ? { answers: w.entryId } : {}) });
    }
    switch (action.kind) {
      case "seen":
        return w.origin === "chat" && seeChatLegs(db, id, action.entryId, now) ? undefined : { why: WORK_CHANGED };
      case "accept":
      case "done": {
        const [ask, verdict] = action.kind === "accept" ? ["accept", "accepted"] as const : ["read", "read"] as const;
        if (w.state === "closed" && w.closeReason === verdict && last?.answers === action.entryId) return undefined;
        if (w.ask !== ask || action.entryId === undefined || w.entryId !== action.entryId) return { why: WORK_CHANGED };
        return give({ action: verdict, answers: action.entryId });
      }
      case "dismiss":
        if (w.state !== "closed") return give({ action: "dismissed" });
        return w.closeReason === "dismissed" ? undefined : { why: "This work is already closed" };
      case "reopen": {
        if (w.state !== "closed") return last?.action === "reopened" ? undefined : { why: "This work is already open" };
        for (const { ref } of db.prepare("SELECT ref FROM work_refs WHERE work_id = ? ORDER BY rowid").all(id) as { ref: string }[]) {
          const newer = openWorkFor(db, ref);
          if (newer) return { why: `${ref} is already open in a newer work`, about: newer };
        }
        if (w.origin === "chat" && !w.threadId) return { why: "Its chat was deleted" };
        if (w.combinedInto) return { why: "This was combined with other work", about: w.combinedInto };
        return give({ action: "reopened" });
      }
      case "combine": {
        const why = combineWorks(db, id, action.into, now);
        return why === undefined ? undefined : { why };
      }
      case "rename": {
        if (w.threadId) return { why: "This work goes by its chat's name: rename the chat" };
        const title = ticketText(action.text.replace(/\s+/g, " "));
        if (!title) return { why: "A title needs 1 to 200 characters" };
        db.prepare("UPDATE works SET title = ? WHERE id = ?").run(title, id);
        return undefined;
      }
    }
  });
  const work = view(refused ? refused.about ?? id : action.kind === "combine" ? action.into : id);
  if (refused) return { refused: refused.why, ...(work ? { work } : {}) };
  return { ok: true, work: work! };
}
