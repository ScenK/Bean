// Pure logic of the work page (#1787): what it says beside a result, and which files it shows where.
import type { LegOutlineStep, Routine, WorkActResult, WorkDetail, WorkEntry, WorkFile, WorkPlan, WorkRow } from "@bean/core";
import { agentMark } from "../../shared/marks.js";
import { atText, elapsed, shortRef } from "./desk.js";

export type Detail = Exclude<WorkDetail, { gone: true }>;

/** A bigger report would hang the window: it is listed like an HTML file. */
const REPORT_MAX_BYTES = 1024 * 1024;

export interface FileGroups { media: WorkFile[]; reports: WorkFile[]; listed: WorkFile[]; earlier: WorkFile[] }
/** The deliverable's files by how they show, videos first; `earlier` = those of other runs. */
export function filesFor({ files, deliverable }: Pick<Detail, "files" | "deliverable">): FileGroups {
  const own = files.filter((f) => f.entryId === deliverable);
  const video = (f: WorkFile): boolean => f.kind === "mp4" || f.kind === "webm";
  const reports = own.filter((f) => f.kind === "md" && f.bytes <= REPORT_MAX_BYTES);
  const listed = own.filter((f) => f.kind === "html" || (f.kind === "md" && !reports.includes(f)));
  const media = own.filter((f) => !reports.includes(f) && !listed.includes(f));
  return { media: [...media.filter(video), ...media.filter((f) => !video(f))], reports, listed, earlier: files.filter((f) => f.entryId !== deliverable) };
}

export const sizeText = (bytes: number): string => (bytes < 100 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(bytes < 100 * 1024 * 1024 ? 1 : 0)} MB`);

const CHANGED = /^This changed while you were looking/;
/** Why the core refused, as a sentence. A ticket goes by its short form. */
export const refusedText = (why: string): string => (CHANGED.test(why) ? "This changed while you were looking. Nothing was sent."
  : /[.!?]$/.test(why) ? why : `${why.replace(/^\S+(?= is already open in a newer work$)/, shortRef)}.`);

export function sentText(to: string, r: Extract<WorkActResult, { ok: true }>): string {
  if (r.started === "started") return `Sent to ${to}. It has started.`;
  if (r.started === "next") return `Sent to ${to}. It runs next.`;
  return r.ahead ? `Sent to ${to}, ${r.ahead} task${r.ahead === 1 ? "" : "s"} ahead of it.` : `Sent to ${to}.`;
}

/** Whether the work is still on its way after `answered` was sent back or retried. A retry, or a refresh that failed, leaves it asking about that same entry. */
export const onItsWay = (w: Pick<WorkRow, "state" | "entryId">, answered: string): boolean =>
  w.state === "moving" || (w.state === "waiting" && w.entryId === answered);

/** The lines under the actions. */
export function notesOf({ work, entries, deliverable, changed = [] }: Detail, routines: readonly Routine[], now: Date): string[] {
  const from = entries.find((e) => e.kind === "leg")?.routine;
  const result = entries.find((e) => e.id === deliverable);
  const lost = result?.kind === "leg" ? result.payload.notKept ?? [] : [];
  return [
    ...(changed.length > 0 ? [`Changed since this was recorded: ${changed.map((c) => `${c.id ? shortRef(c.name) : c.name} finished ${atText(c.at, now)}`).join(", ")}.`] : []),
    ...(!work.ref && routines.find((r) => r.name === from)?.watch ? ["Not linked to a ticket. Its watch doesn't send one."] : []),
    ...(lost.length > 0 ? [`${lost.length === 1 ? "1 file wasn't" : `${lost.length} files weren't`} kept: ${lost.map((f) => `${f.name} (${f.reason})`).join(", ")}.`] : []),
  ];
}

/** Retrying makes sense only after a run that didn't go well, and not twice. */
export const canRetry = (w: WorkRow): boolean =>
  ["check", "failed", "interrupted", "stopped"].includes(w.stuck ?? "") && !w.running && !w.queued;

/** The leg of the run that is going. On a stuck work that runs again `work.leg` is the one that failed. */
export const runningLeg = ({ work, entries }: Pick<Detail, "work" | "entries">): WorkEntry | undefined =>
  (work.running ? entries.findLast((e) => e.kind === "leg" && e.status === "running") : undefined);

const LEG = {
  queued: "queued", running: "running", ok: "finished", quiet: "found nothing", failed: "failed", "needs-attention": "stopped by a check",
  stopped: "stopped by you", interrupted: "cut off when Bean stopped", cancelled: "removed from the queue",
} as const;
const VERDICT = { accepted: "accepted it", read: "read it", dismissed: "closed it without finishing", "sent-back": "sent it back", reopened: "reopened it" } as const;

const PLAN = { running: "running", paused: "paused", checkpoint: "waiting for your OK", done: "finished", stopped: "stopped by you", failed: "failed", interrupted: "interrupted" } as const;
export const planWord = ({ payload: { state, expired } }: WorkPlan): string => (expired ? "expired" : PLAN[state]);

/** The steps of a sprout's run, or of a chat's plan with how far each got. */
export const outlineOf = (e: WorkEntry): LegOutlineStep[] => (e.kind === "leg" ? e.payload.outline ?? []
  : e.kind !== "plan" ? [] : e.payload.steps.map(({ id, who }, i) => {
    const status = e.payload.statuses[i] ?? "pending";
    const round = e.payload.rounds[i] ?? 0;
    return { who, label: id, ok: status !== "failed", verdict: status === "passed" ? "done" : status === "pending" ? "not started" : status, ...(round > 1 ? { round } : {}) };
  }));

/** When it started, and how long a run took. */
export function whenText(e: WorkEntry, now: Date): string {
  const runs = e.kind === "plan" || (e.kind === "leg" && e.status === "running");
  const end = e.kind !== "leg" && e.kind !== "plan" ? undefined : e.finishedAt ? new Date(e.finishedAt) : runs ? now : undefined;
  const took = end ? elapsed(e.startedAt, end) : "0 min";
  return `${atText(e.startedAt, now).replace(/^at /, "")}${took === "0 min" ? "" : `, ${took}`}`;
}

/** One run, question or verdict of "How it got here", in full. `summary` is Markdown, `text` is plain. */
export function entryView(e: WorkEntry, now: Date): { who: string; when: string; result: string; summary?: string; text?: string } {
  const when = whenText(e, now);
  if (e.kind === "verdict") {
    const { action, to, text } = e.payload;
    return { who: "You", when, result: `${VERDICT[action]}${to ? (action === "accepted" ? ` and asked ${to} for a ticket` : ` to ${to}`) : ""}`, ...(text ? { text } : {}) };
  }
  if (e.kind === "plan") return { who: "Plan", when, result: planWord(e) };
  const who = e.routine ?? (e.kind === "leg" && e.payload.agent ? agentMark(e.payload.agent, "").label : "Bean");
  if (e.kind === "question") {
    const n = e.payload.questions.length;
    return { who, when, result: `asked ${n} question${n === 1 ? "" : "s"}${!e.payload.settled ? "" : e.payload.settled.by === "replaced" ? ", asked again later" : ", answered"}`, text: [e.payload.title, ...e.payload.questions.map((q, i) => { const got = e.payload.settled?.choices?.[i]; return got === undefined ? q.text : `${q.text} ${got === null ? "Something else" : q.options[got] ?? ""}`; }), e.payload.settled?.note].filter(Boolean).join("\n") };
  }
  const { summary, problem } = e.payload;
  return { who, when, result: LEG[e.status], ...(summary ? { summary } : {}), ...(problem ? { text: problem } : {}) };
}
