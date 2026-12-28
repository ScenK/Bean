// Pure logic of the answer form (#1791): what is filled in, what is sent, and why it can't be any more.
import type { QuestionPayload, QuestionSettlement } from "@bean/core";
import { wallClock, zoneTail, hereSuffix, type ScheduleZone } from "../routines/core-zone.js";
import { atText } from "./desk.js";

type Questions = QuestionPayload["questions"];
/** By question: the option picked (null = something else, undefined = nothing yet) and what was typed for something else. */
export interface AnswerDraft { picks: (number | null | undefined)[]; texts: string[] }
export interface Answers { choices: (number | null)[]; note?: string }

export const emptyDraft = (questions: Questions): AnswerDraft => ({ picks: questions.map(() => undefined), texts: questions.map(() => "") });
export const isEmpty = (d: AnswerDraft): boolean => d.picks.every((p) => p === undefined);
export const isAnswered = (d: AnswerDraft, i: number): boolean => (d.picks[i] === null ? Boolean(d.texts[i]?.trim()) : d.picks[i] !== undefined);

/** What to send. Undefined = not every question has its answer. */
export function answersOf(d: AnswerDraft): Answers | undefined {
  if (!d.picks.every((_, i) => isAnswered(d, i))) return undefined;
  const note = d.picks.flatMap((p, i) => (p === null ? [`${d.picks.length > 1 ? `Question ${i + 1}: ` : ""}${d.texts[i]!.trim()}`] : [])).join("\n");
  return { choices: d.picks.map((p) => p ?? null), ...(note ? { note } : {}) };
}

/** The recommended option of every question, or undefined when one has none. */
export function recommendedPicks(questions: Questions): number[] | undefined {
  const picks = questions.flatMap((q) => q.recommended ?? []);
  return picks.length === questions.length ? picks : undefined;
}

/** These very answers are what settled it: a send whose reply was lost did go through. */
export const wasSent = (settled: QuestionSettlement, a: Answers | undefined): boolean =>
  settled.by === "desk" && a !== undefined && a.note === settled.note && JSON.stringify(a.choices) === JSON.stringify(settled.choices);

const SETTLED = { ticket: "Settled on the ticket", desk: "Already answered in Bean", replaced: "Asked again" } as const;
export const lockedText = ({ by, at }: QuestionSettlement, now: Date): string => `${SETTLED[by]} ${atText(at, now)}, so this wasn't sent.`;

export const copyText = (questions: Questions, d: AnswerDraft): string => questions.map((q, i) => {
  const pick = d.picks[i];
  return `${i + 1}. ${q.text}\n${pick === undefined ? "(no answer)" : pick === null ? d.texts[i]!.trim() || "Something else" : q.options[pick]}`;
}).join("\n\n");

/** What the sprout says it does at `defaultAt`, on the core's clock. Bean itself never acts on it. */
export function deadlineText(who: string, defaultAt: string, zone: ScheduleZone, now: Date): string {
  const at = new Date(defaultAt);
  if (at <= now) return `That time has passed. ${who} hasn't reported back yet.`;
  const day = at.toLocaleDateString("en-US", { timeZone: zone.timeZone, month: "short", day: "numeric" });
  return `${who} says it will use its recommended answers on ${day}, ${wallClock(at, zone.timeZone).hhmm}${zoneTail(zone)}${hereSuffix(at, zone)}.`;
}
