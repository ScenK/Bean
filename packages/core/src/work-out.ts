// What a command step reports about its work (#1782): the BEAN_WORK_OUT file, read whichever way the
// command ends. work-store.ts applies it when the run's leg settles.
import type { RoutineAsks } from "./coordination-types.js";
import { parseReport, readBounded, withReportFile } from "./signal-writes.js";
import { ticketText, toTicket } from "./watch.js";
import { TOO_MANY, WORK_FILES_MAX, type HandedIn, type NotKept } from "./work-files.js";

export const WORK_OUT_MAX_BYTES = 64 * 1024;
export const WORK_OUT_MAX_RECORDS = 32;

/** One line. `ref` = the task's own work or a direct child of it; absent = the run's only work. */
export type WorkLine = { ref?: string } & (
  | { op: "summary"; text: string }
  | { op: "work"; childRef: string; title: string; url?: string }
  | { op: "ask"; title: string; questions: { text: string; options: string[]; recommended?: number }[]; defaultAt?: string }
  | { op: "end"; as: RoutineAsks["for"] }
);
/** What the file held, or why it couldn't be read: Bean's own fixed wording, never the file's text. */
export type WorkReport = readonly WorkLine[] | { unreadable: string };
/** What counts of a run's (or task's) reports. `refused` = why a step's whole file was. */
export interface RunReport { lines: WorkLine[]; refused: string[]; files?: HandedIn }
/** One step's latest round. */
export interface StepReport { ok: boolean; name: string; work: WorkReport; files?: HandedIn }

const ENDS: readonly unknown[] = ["accept", "read", "close", "pass"] satisfies RoutineAsks["for"][];
const FIELDS: Record<WorkLine["op"], string[]> = {
  summary: ["text"], work: ["childRef", "title", "url"], ask: ["title", "questions", "defaultAt"], end: ["as"],
};
const isText = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";
const only = (o: object, allowed: readonly string[]): boolean => Object.keys(o).every((k) => allowed.includes(k));

/** Throws on anything malformed or over a limit. A null field counts as absent: that is how `jq` prints a missing one. */
export function parseWorkOut(bytes: Uint8Array): WorkLine[] {
  return parseReport(bytes, { bytes: WORK_OUT_MAX_BYTES, records: WORK_OUT_MAX_RECORDS }, (raw, bad): WorkLine => {
    const { op, ref: rawRef, ...v } = Object.fromEntries(Object.entries(raw).filter(([, x]) => x !== null));
    if (typeof op !== "string" || !Object.hasOwn(FIELDS, op)) throw bad('needs op "summary", "work", "ask" or "end"');
    if (!only(v, FIELDS[op as WorkLine["op"]])) throw bad("has an unknown field");
    if (rawRef !== undefined && !isText(rawRef)) throw bad("has a ref that isn't text");
    const ref = rawRef === undefined ? {} : { ref: rawRef.trim() };
    switch (op as WorkLine["op"]) {
      case "summary":
        if (!isText(v.text)) throw bad("needs a text");
        return { op: "summary", ...ref, text: v.text.trim() };
      case "work": {
        const ticket = toTicket({ ref: v.childRef, title: v.title, url: v.url });
        if (!ticket) throw bad("needs a childRef and a title, each of up to 200 characters, and an https url if any");
        const { ref: childRef, ...rest } = ticket;
        return { op: "work", ...ref, childRef, ...rest };
      }
      case "ask": {
        const title = ticketText(v.title);
        if (!title) throw bad("needs a title of up to 200 characters");
        if (!Array.isArray(v.questions) || v.questions.length < 1 || v.questions.length > 10) throw bad("needs 1 to 10 questions");
        const { defaultAt } = v;
        if (defaultAt !== undefined && !isInstant(defaultAt)) throw bad("has a defaultAt that isn't an ISO time with its UTC offset");
        return {
          op: "ask", ...ref, title, questions: v.questions.map((q) => toQuestion(q, bad)),
          ...(defaultAt !== undefined ? { defaultAt: new Date(defaultAt).toISOString() } : {}),
        };
      }
      case "end":
        if (!ENDS.includes(v.as)) throw bad('needs as "accept", "read", "close" or "pass"');
        return { op: "end", ...ref, as: v.as as RoutineAsks["for"] };
    }
  });
}

const isInstant = (v: unknown): v is string =>
  typeof v === "string" && /^\d{4}-\d\d-\d\dT[\d:.]+(Z|[+-]\d\d:\d\d)$/.test(v) && !Number.isNaN(Date.parse(v));

function toQuestion(raw: unknown, bad: (why: string) => Error): { text: string; options: string[]; recommended?: number } {
  const q = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  if (!only(q, ["text", "options", "recommended"])) throw bad("has a question with an unknown field");
  if (!isText(q.text)) throw bad("has a question without a text");
  const { options } = q;
  if (!Array.isArray(options) || options.length < 2 || options.length > 10 || !options.every(isText)) throw bad("has a question without 2 to 10 text options");
  const recommended = q.recommended ?? undefined;
  if (recommended !== undefined && !(Number.isInteger(recommended) && (recommended as number) >= 0 && (recommended as number) < options.length)) {
    throw bad("recommends an option that isn't there (the first is 0)");
  }
  return { text: q.text.trim(), options: options.map((o) => o.trim()), ...(recommended !== undefined ? { recommended: recommended as number } : {}) };
}

/** Runs a command with its `BEAN_WORK_OUT` file and adds what it wrote as `work` to the outcome, or to the
 * error when the command was stopped or timed out. A malformed file never fails the command. */
export function withWorkOut<T extends object>(dir: string, run: (file: string) => Promise<T>): Promise<T & { work?: WorkReport }> {
  return withReportFile(dir, async (file) => {
    const reported = (): { work?: WorkReport } => {
      try {
        const work = parseWorkOut(readBounded(file, WORK_OUT_MAX_BYTES));
        return work.length > 0 ? { work } : {};
      } catch (err) {
        return { work: { unreadable: err instanceof Error ? err.message : "unreadable" } };
      }
    };
    let result: T;
    try {
      result = await run(file);
    } catch (err) {
      throw err instanceof Error ? Object.assign(err, reported()) : err;
    }
    return { ...result, ...reported() };
  });
}

/** What counts of the latest report of each step: everything of one that ended ok, only the summary and the files of any other. */
export function runReport(steps: Iterable<StepReport>): { report?: RunReport } {
  const report: RunReport = { lines: [], refused: [] };
  const files: HandedIn = { files: [], notKept: [] };
  for (const { ok, name, work, files: own } of steps) {
    files.files.push(...(own?.files ?? []));
    files.notKept.push(...(own?.notKept ?? []));
    if ("unreadable" in work) report.refused.push(`${name}: ${work.unreadable}`);
    else report.lines.push(...work.filter((l) => ok || l.op === "summary"));
  }
  if (files.files.length + files.notKept.length > 0) {
    const over = files.files.splice(WORK_FILES_MAX).map(({ name }) => ({ name, reason: TOO_MANY }));
    report.files = { files: files.files, notKept: [...files.notKept, ...over] };
  }
  return report.lines.length + report.refused.length > 0 || report.files ? { report } : {};
}

/** A list the owner can read, and a leg can hold. */
export const NOT_KEPT_MAX = 100;
export const capNotKept = (all: readonly NotKept[]): NotKept[] => (all.length <= NOT_KEPT_MAX ? [...all]
  : [...all.slice(0, NOT_KEPT_MAX), { name: `${all.length - NOT_KEPT_MAX} more`, reason: "not listed" }]);
