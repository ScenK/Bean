import { isDeepStrictEqual } from "node:util";
import { describeSchedule, RUNS_UNTIL_OFF } from "./chatops/routine-proposals.js";
import { ASK_LABELS, type RoutineAsks } from "./coordination-types.js";
import { lineDiffIndexes } from "./note-diff.js";
import { normalizeRoutine, stopsLabel, type Routine } from "./routine-store.js";

/** One difference between a saved sprout and the draft that would replace it. */
export interface SproutChange {
  label: string;
  /** Absent = was not set. */
  from?: string;
  /** Absent = removed. */
  to?: string;
  /** Changed text (instructions, commands, a whole step), never clipped. */
  removed?: string[];
  added?: string[];
}

type Obj = Record<string, unknown>;
/** `text`: shown as removed/added lines, `prose` split into sentences too. `absent`: how "not set" reads. */
interface Field { label: string; words?: (v: unknown) => string; absent?: string; text?: "prose" | "code" }
type Fields = Record<string, Field>;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const only = (v: unknown, ...keys: string[]): v is Obj => isObj(v) && Object.keys(v).every((k) => keys.includes(k));
const raw = (v: unknown): string => (v === undefined ? "not set" : JSON.stringify(v));

/** Any JSON value in full, so no nested difference can hide. */
function plain(v: unknown): string {
  if (typeof v === "string" && v.trim()) return v;
  if (typeof v === "boolean") return v ? "on" : "off";
  if (Array.isArray(v) && v.length > 0) return v.map(plain).join(v.some(isObj) ? "; " : ", ");
  if (isObj(v) && Object.keys(v).length > 0) return Object.entries(v).map(([k, x]) => `${k}: ${plain(x)}`).join(", ");
  return raw(v);
}

// Friendly wording only for exactly the known shape: an extra key falls back to `plain`.
const gateWords = (v: unknown): string => {
  if (!only(v, "onFail")) return plain(v);
  if (v.onFail === "stop") return "stop the run on FAIL";
  if (!only(v.onFail, "goto", "maxRounds")) return plain(v);
  return `on FAIL go to ${plain(v.onFail.goto)}${v.onFail.maxRounds === undefined ? "" : ` (at most ${plain(v.onFail.maxRounds)} rounds)`}`;
};
const routeWords = (v: unknown): string => {
  if (!only(v, "paths", "otherwise") || !Array.isArray(v.paths) || !v.paths.every((p) => only(p, "when", "goto"))) return plain(v);
  return [...(v.paths as Obj[]).map((p) => `${plain(p.when)}: ${plain(p.goto)}`), ...(v.otherwise === undefined ? [] : [`otherwise: ${plain(v.otherwise)}`])].join(", ");
};
const chatopsWords = (v: unknown): string =>
  Array.isArray(v) && v.length > 0
    ? v.map((s) => (only(s, "transport", "alias") && s.alias !== undefined ? `${plain(s.alias)} (${s.transport === "teams" ? "Teams" : "Discord"})` : plain(s))).join("; ")
    : plain(v);

const asksWords = (v: unknown): string => {
  if (!only(v, "for", "sendTo", "series") || typeof v.for !== "string" || !Object.hasOwn(ASK_LABELS, v.for)) return plain(v);
  return [
    ASK_LABELS[v.for as RoutineAsks["for"]], ...(v.sendTo !== undefined ? [`changes go to ${plain(v.sendTo)}`] : []),
    ...(v.series === true ? ["only the latest one stays unread"] : v.series !== undefined ? [`series: ${plain(v.series)}`] : []),
  ].join(", ");
};

// A field missing from these tables still gets a line, under its own name.
const ROUTINE: Fields = {
  enabled: { label: "Status" },
  description: { label: "About", text: "prose" },
  schedulePending: { label: "Schedule not picked yet" },
  todoDriven: { label: "Runs once per queued task" },
  maxParallel: { label: "Tasks at once" },
  webSearch: { label: "Searches the public web" },
  feedBrain: { label: "Seeds & check-ins" },
  finalStepDigest: { label: "Report is the last step's output" },
  needsOwnerApproval: { label: "Waiting for your approval" },
  projects: { label: "Listed under" },
  group: { label: "Group" },
  requires: { label: "Runs only if" },
  writes: { label: "Can set" },
  then: { label: "Then" },
  asks: { label: "When a run succeeds", words: asksWords },
};
const WATCH: Fields = {
  command: { label: "Watch command", text: "code" },
  everyMinutes: { label: "Minutes between checks" },
  window: { label: "Checking hours" },
};
const SINKS: Fields = {
  chatops: { label: "Chat destinations", words: chatopsWords },
  chatopsOnlyOnProblems: { label: "Chat only on problems" },
  chatopsVerbatim: { label: "Full report in chat" },
  note: { label: "Saved as a note" },
  notify: { label: "Desktop notification" },
  home: { label: "Home post" },
};
const STEP: Fields = {
  kind: { label: "type" },
  skill: { label: "skill" },
  project: { label: "folder" },
  cli: { label: "coding agent", absent: "default" },
  model: { label: "model", absent: "default" },
  effort: { label: "effort", absent: "default" },
  mode: { label: "mode" },
  freshContext: { label: "fresh context" },
  continues: { label: "continues step" },
  timeoutMinutes: { label: "timeout (minutes)" },
  gate: { label: "gate", words: gateWords },
  route: { label: "routes", words: routeWords },
  next: { label: "next step" },
  alongside: { label: "runs alongside the step above" },
  id: { label: "id" },
  instruction: { label: "instruction", text: "prose" },
  command: { label: "command", text: "code" },
};

const squash = (s: string): string => s.replace(/\s+/g, " ").trim();

/** `a` → `b` in words, or their raw values when the words read the same. */
function valueChange(label: string, a: unknown, b: unknown, from: string | undefined, to: string | undefined): SproutChange {
  const same = squash(from ?? "not set") === squash(to ?? "removed");
  const [f, t] = same ? [raw(a), raw(b)] : [from, to];
  return { label, ...(f !== undefined ? { from: f } : {}), ...(t !== undefined ? { to: t } : {}) };
}

/** What separates two compared pieces: line breaks with any blank lines and, in prose, the space between sentences. */
const GAP = {
  code: /(\n(?:[^\S\n]*\n)*)/,
  prose: /(\n(?:[^\S\n]*\n)*|(?<=[.!?])[^\S\n]+(?=\S)|(?<=[。！？])(?=[^\n]))/,
};
/** `gaps[i]` is the blank space before `units[i]`; the last gap follows the last unit. */
interface Cut { units: string[]; gaps: string[] }

/** Line by line; prose lines are cut into sentences too, as an instruction is often one long paragraph. */
function cutText(s: string, kind: "prose" | "code"): Cut {
  const units: string[] = [];
  const gaps = [""];
  s.split(GAP[kind]).forEach((part, i) => {
    if (i % 2 === 0 && part.trim() !== "") { units.push(part); gaps.push(""); }
    else gaps[gaps.length - 1] += part;
  });
  return { units, gaps };
}

/** Whether the gaps differ beyond what the listed units bring along. In doubt, yes: "Nothing else changes." must hold. */
function gapsChanged(a: Cut, b: Cut, d: { removed: number[]; added: number[] }, kind: "prose" | "code"): boolean {
  const kept = (c: Cut, gone: number[]): number[] => { const out = new Set(gone); return c.units.flatMap((_, i) => (out.has(i) ? [] : [i])); };
  const [ka, kb] = [kept(a, d.removed), kept(b, d.added)];
  // A huge rewrite is compared by counts, so its kept units may not line up.
  if (ka.length !== kb.length || ka.some((i, k) => a.units[i] !== b.units[kb[k]!])) return true;
  const breaks = (g: string): number => g.split("\n").length;
  const wide = (g: string): boolean => (kind === "prose" ? g.includes("\n") : g !== "\n");
  // The gaps between one kept unit and the next, on both sides.
  const between = (c: Cut, k: number[], n: number): string[] => c.gaps.slice((k[n - 1] ?? -1) + 1, (k[n] ?? c.units.length) + 1);
  return Array.from({ length: ka.length + 1 }, (_, n) => n).some((n) => {
    const [x, y] = [between(a, ka, n), between(b, kb, n)];
    const [few, many] = x.length <= y.length ? [x, y] : [y, x];
    const [atStart, atEnd] = [n === 0, n === ka.length];
    if (few.length === 1 && many.length > 1) {
      // Units only added or only removed: one of the gaps around them is theirs, the widest one was there without them.
      if (atStart || atEnd) return (atStart && many[0] !== few[0]) || (atEnd && many.at(-1) !== few[0]);
      return !many.includes(few[0]!) || many.some((g) => breaks(g) > breaks(few[0]!));
    }
    if (x[0] !== y[0] || x.at(-1) !== y.at(-1)) return true;
    const [p, q] = [x.slice(1, -1), y.slice(1, -1)];
    // Reworded into more or fewer units: nothing says which gaps match, so any wide one may be a split, merged or moved break.
    return x.length === y.length ? !isDeepStrictEqual(p, q) : [...p, ...q].some(wide);
  });
}

function textChange(label: string, a: string | undefined, b: string | undefined, kind: "prose" | "code"): SproutChange {
  const whole = (s: string | undefined): string[] => (s === undefined ? [] : s.split("\n"));
  const [x, y] = [cutText(a ?? "", kind), cutText(b ?? "", kind)];
  const d = a === undefined || b === undefined ? { removed: [], added: [] } : lineDiffIndexes(x.units, y.units);
  const listed = { removed: d.removed.map((i) => x.units[i]!), added: d.added.map((j) => y.units[j]!) };
  // Moved text is on both sides, and the lines alone don't say where it went: show both texts whole.
  const moved = listed.removed.some((l) => listed.added.some((m) => squash(m) === squash(l)));
  const short = d.removed.length + d.added.length > 0 && !moved;
  const { removed, added } = short ? listed : { removed: whole(a), added: whole(b) };
  const spacing = a !== undefined && b !== undefined && a.replace(/\s+/g, "") === b.replace(/\s+/g, "");
  const note = spacing ? " (only spacing)" : short && gapsChanged(x, y, d, kind) ? " (spacing changed too)" : "";
  return {
    label: label + note,
    ...(removed.length > 0 ? { removed } : {}), ...(added.length > 0 ? { added } : {}),
  };
}

/** Every differing key of `a` and `b`: the known ones in table order, then any other. */
function fieldChanges(a: Obj, b: Obj, fields: Fields, prefix = ""): SproutChange[] {
  return [...new Set([...Object.keys(fields), ...Object.keys(a), ...Object.keys(b)])].flatMap((key) => {
    const [x, y] = [a, b].map((o) => (Object.hasOwn(o, key) ? o[key] : undefined));
    if (isDeepStrictEqual(x, y)) return [];
    const f: Field = Object.hasOwn(fields, key) ? fields[key]! : { label: key };
    const label = prefix + f.label;
    const isText = (v: unknown): v is string | undefined => v === undefined || typeof v === "string";
    if (f.text && isText(x) && isText(y)) return [textChange(label, x, y, f.text)];
    const words = (v: unknown): string | undefined => (v === undefined ? f.absent : (f.words ?? plain)(v));
    return [valueChange(label, x, y, words(x), words(y))];
  });
}

/** What starts it. A watch's other settings (command, interval, hours) get their own lines. */
function whenChange(a: Routine, b: Routine): SproutChange[] {
  const trigger = ({ cron, triggered, watch: w }: Routine): Obj =>
    JSON.parse(JSON.stringify({ cron, triggered, watch: w && { kind: w.kind, url: w.kind === "feed" ? w.url : undefined } })) as Obj;
  const [x, y] = [trigger(a), trigger(b)];
  if (isDeepStrictEqual(x, y)) return [];
  // describeSchedule ignores a `triggered` beside another trigger (a broken hand edit).
  const words = (r: Routine): string =>
    describeSchedule(r) + (r.triggered !== undefined && (r.cron !== undefined || r.watch) ? ` · triggered: ${plain(r.triggered)}` : "");
  return [valueChange("When", x, y, words(a), words(b))];
}

const watchRest = ({ watch }: Routine): Obj => {
  if (!watch) return {};
  const { kind, ...rest } = watch as Obj;
  if (kind === "feed") delete rest.url; // in the When line
  return rest;
};

/** An added or removed step in full. */
const stepLines = (s: Obj): string[] =>
  fieldChanges({}, s, STEP).flatMap((c) => c.added?.map((l, i) => (i === 0 ? `${c.label}: ${l}` : l)) ?? [`${c.label}: ${c.to}`]);

/** Steps pair by id, then by equal content, then by position among the rest. */
function stepChanges(a: Obj[], b: Obj[]): SproutChange[] {
  const oldOf = new Map<number, number>(); // new index → old index
  const free = (): number[] => a.flatMap((_, i) => ([...oldOf.values()].includes(i) ? [] : [i]));
  const pair = (match: (o: Obj, n: Obj) => boolean): void => b.forEach((n, j) => {
    const i = oldOf.has(j) ? undefined : free().find((k) => match(a[k]!, n));
    if (i !== undefined) oldOf.set(j, i);
  });
  const content = ({ id: _id, ...rest }: Obj): Obj => rest;
  pair((o, n) => n.id !== undefined && o.id === n.id);
  pair((o, n) => isDeepStrictEqual(content(o), content(n)));
  pair(() => true);
  const kept = b.flatMap((_, j) => oldOf.get(j) ?? []);
  const sorted = [...kept].sort((x, y) => x - y);
  const numbers = (xs: number[]): string => xs.map((i) => i + 1).join(", ");
  return [
    ...(isDeepStrictEqual(kept, sorted) ? [] : [{ label: "Step order (by old number)", from: numbers(sorted), to: numbers(kept) }]),
    ...free().map((i) => ({ label: `Old step ${i + 1} removed`, removed: stepLines(a[i]!) })),
    ...b.flatMap((n, j): SproutChange[] => {
      const i = oldOf.get(j);
      return i === undefined ? [{ label: `Step ${j + 1} added`, added: stepLines(n) }] : fieldChanges(a[i]!, n, STEP, `Step ${j + 1} `);
    }),
  ];
}

/** Everything that differs between two definitions, as a save would write them; [] = nothing. Every
 * differing field gives a line, also one this file doesn't know: don't add a filter here. */
export function sproutChanges(prior: Routine, next: Routine): SproutChange[] {
  const clean = (r: Routine): Routine => JSON.parse(JSON.stringify(normalizeRoutine(r))) as Routine;
  const [a, b] = [clean(prior), clean(next)];
  const rest = ({ cron: _c, triggered: _t, watch: _w, until: _u, steps: _s, sinks: _k, ...others }: Routine): Obj => others;
  return [
    ...whenChange(a, b),
    ...fieldChanges(watchRest(a), watchRest(b), WATCH),
    ...(a.until === b.until ? [] : [valueChange("Stops", a.until, b.until, stopsLabel(a) ?? RUNS_UNTIL_OFF, stopsLabel(b) ?? RUNS_UNTIL_OFF)]),
    ...stepChanges(a.steps as unknown as Obj[], b.steps as unknown as Obj[]),
    ...fieldChanges(a.sinks as Obj, b.sinks as Obj, SINKS),
    ...fieldChanges(rest(a), rest(b), ROUTINE),
  ];
}
