import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import type { ProposedRoutine } from "../converse.js";
import { parseCron } from "../cron.js";
import { DEFAULT_PERSONA } from "../persona.js";
import { ASK_LABELS, asksOf, coordinationOf, describeCoordinationErrors } from "../coordination-types.js";
import { isArchived, isCoordinated, memberTodoEligible, ownerApproved, routesToDone, stopsLabel, watchEveryMinutes, type NotifyVia, type Routine, type RoutineStep } from "../routine-store.js";
import { clock, weekdaysLabel } from "../schedule-words.js";
import { pauseLabel } from "../sprout-switch.js";
import { sproutChanges, type SproutChange } from "../sprout-changes.js";
import { homeDestination } from "../sprout-trigger.js";
import type { Project } from "../types.js";
import { isFolderProblem, sproutProblems, sproutProjects, type SproutProblem } from "../usage-sections.js";
import type { RoutineProposalCardInput } from "./cards-api.js";
import { localTimeZone } from "./turn-cap.js";

/** A pending confirm-first routine draft awaiting Save/Cancel (and the enabled toggle). */
export interface PendingRoutine {
  id: string;
  proposal: ProposedRoutine;
  conversationId: string;
  /** The server channel it was drafted in — the only channel sink it may save with. */
  channelId?: string;
  proposedBy: string;
  /** Platform id of the proposer: only they or the owner may tap Save/Cancel/toggle (#322). */
  proposedById: string;
  /** false = an admin's draft: it saves switched off, create-only, and the owner gets a DM. */
  byOwner: boolean;
  /** Drafted in a 1:1 with Bean: only there may the card compare it with the saved sprout. */
  direct?: true;
  /** Where it was drafted (the conversation's display name), for the owner notice. */
  where?: string;
  /** How the card names a Home sink: `homeDestination` (#1069). */
  home?: string;
  /** What the card says about the owner's settings, read when it was posted (#1222). */
  context?: SinkCardContext;
  cardActivityId?: string;
  createdAt: number;
}

const EXPIRY_MS = 10 * 60_000;

/** Pending routine proposals — the routine counterpart to SkillProposalStore. claim() is one-shot
 * so a double tap can't double-save; get() leaves the draft in place for the enabled toggle. */
export class RoutineProposalStore {
  private byId = new Map<string, PendingRoutine>();
  private seq = 0;
  // Per-process prefix: after a restart, a stale card's id must not land on a new draft.
  private readonly prefix = randomUUID().slice(0, 8);

  constructor(private nowMs: () => number = () => Date.now()) {}

  add(p: Omit<PendingRoutine, "id" | "createdAt">): PendingRoutine {
    const full: PendingRoutine = { ...p, id: `routine-${this.prefix}-${++this.seq}`, createdAt: this.nowMs() };
    this.byId.set(full.id, full);
    return full;
  }

  setCardActivityId(id: string, activityId: string): void {
    const p = this.byId.get(id);
    if (p) p.cardActivityId = activityId;
  }

  /** Raw read (expired entries included, nothing claimed) — for checks that must leave a refused
   * card usable. */
  peek(id: string): PendingRoutine | undefined {
    return this.byId.get(id);
  }

  get(id: string): PendingRoutine | undefined {
    const p = this.byId.get(id);
    if (!p) return undefined;
    if (this.nowMs() - p.createdAt > EXPIRY_MS) {
      this.byId.delete(id);
      return undefined;
    }
    return p;
  }

  claim(id: string): PendingRoutine | undefined {
    const p = this.get(id);
    this.byId.delete(id);
    return p;
  }
}

/** "Weekdays at 7:00 AM (America/Toronto)"; anything richer than one daily time shows the raw cron. */
export function describeSchedule(r: Routine, tz: string = localTimeZone()): string {
  if (r.watch) {
    const what = r.watch.kind === "feed" ? `${r.watch.url} has new items` : "its watch command finds new items";
    return `When ${what} (checked every ${watchEveryMinutes(r.watch)} min)`;
  }
  if (r.triggered && r.cron === undefined) return "After another sprout";
  const cron = r.cron ?? "";
  try {
    const spec = parseCron(cron);
    const hour = spec.hours.size === 1 ? [...spec.hours][0] : undefined;
    const minute = spec.minutes.size === 1 ? [...spec.minutes][0] : undefined;
    if (hour !== undefined && minute !== undefined && !spec.dayRestricted && spec.months.size === 12) {
      const days = spec.weekdayRestricted ? weekdaysLabel([...spec.weekdays]) : "Every day";
      return `${days} at ${clock(hour, minute)} (${tz})`;
    }
  } catch {
    // fall through to the raw expression
  }
  return `cron \`${cron}\` (${tz})`;
}

const clip = (s: string, n = 120): string => {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length <= n ? one : `${one.slice(0, n - 1)}…`;
};

export function describeStep(s: RoutineStep, i: number): string {
  const what = s.kind === "command"
    ? `command \`${clip(s.command, 80)}\``
    : s.kind === "delegate"
      ? `agent${s.skill || s.project ? ` (${[s.skill, s.project && `in ${basename(s.project)}`].filter(Boolean).join(" ")})` : ""}: ${clip(s.instruction)}`
      : `chat${s.skill ? ` (${s.skill})` : ""}: ${clip(s.instruction)}`;
  return `${i + 1}. ${what}`;
}

/** Card-only facts about this core (#1222) — never in propose_routine's text (prefix caching). */
export interface SinkCardContext {
  /** Settings' proactivity is "off": a feedBrain sprout's runs plant no Seeds and nobody checks in. */
  checkInsOff?: boolean;
  /** "phone" = this core has no desktop: a notify sink goes to the registered phones (#1979). */
  notify?: NotifyVia;
  /** Nothing delivers a notify sink now. */
  noNotify?: boolean;
}

/** A draft that moves an after-another-sprout sprout onto its own schedule or watch. */
const CONVERTS_TRIGGER = "No longer starts after another sprout";

/** What the draft's successful run asks for, when it says. */
const askLines = (r: Routine): string[] => {
  const { asks } = asksOf(r);
  return asks ? [`When a run succeeds: ${ASK_LABELS[asks.for]}`] : [];
};

/** What a draft keeps from the sprout it replaces, for the owner's own desktop card. */
function coordinationLines(r: Routine): string[] {
  const { writes, requires, then } = coordinationOf(r);
  const names = (xs: string[]): string => [...new Set(xs)].join(", ");
  return [
    ...(r.group ? [`In group ${r.group}`] : []),
    ...requires.map((g) => `${g.mode === "blockIf" ? "Holds while" : "Only runs when"} ${g.key} = ${g.is}`),
    ...(writes.length > 0 ? [`Can set ${names(writes.map((w) => w.key))}`] : []),
    ...([["start", "Then starts"], ["check", "Then checks"], ["queue", "Then queues in"]] as const).flatMap(([action, label]) => {
      const targets = then.filter((e) => e.action === action).map((e) => e.target);
      return targets.length > 0 ? [`${label} ${names(targets)}`] : [];
    }),
  ];
}

/** The Stops line of a draft with no `until` (#1222). */
export const RUNS_UNTIL_OFF = "Runs until you turn it off";

/** Destinations by name: a user sink resolves through `people`; the drafting channel reads as
 * "This channel"/"This chat"; another channel is a Discord mention, or the plain id on Teams.
 * `home` = how a Home sink reads (`homeDestination`). */
export function describeSinks(
  r: Routine, people: { id: string; name: string }[], channelId?: string, home = homeDestination(DEFAULT_PERSONA.name),
  ctx: SinkCardContext = {},
): string[] {
  // A targetless sink delivers nowhere (#1221 refuses it), so it names no destination here.
  const out = (r.sinks.chatops ?? []).flatMap((s) =>
    s.alias !== undefined ? [s.alias]
      : s.user ? [`DM ${people.find((p) => p.id === s.user)?.name ?? s.user}`]
        : s.channel === undefined ? []
          : [s.channel === channelId ? (s.transport === "teams" ? "This chat" : "This channel")
            : s.transport === "teams" ? s.channel : `<#${s.channel}>`]);
  if (r.feedBrain || r.sinks.home) {
    out.unshift(`Seeds & check-ins (${home})${r.feedBrain && ctx.checkInsOff ? " — check-ins are off in Settings" : ""}`);
  }
  if (r.sinks.note) out.push("Saved as a note");
  if (r.sinks.notify) {
    const none = !ctx.noNotify ? "" : ctx.notify === "phone" ? " — no phone gets them yet (see Settings)" : " — not available on this core";
    out.push(`${ctx.notify === "phone" ? "Phone" : "Desktop"} notification${none}`);
  }
  return out.length > 0 ? out : ["Sprouts only (run history)"];
}

/** Schedule pitfalls worth a heads-up on the card: a day-of-month step (e.g. every 3rd day) restarts on
 * the 1st, so "every 3 days" fires on the 31st and again on the 1st. */
export function scheduleWarnings(r: Routine): string[] {
  if (!r.cron) return [];
  try {
    if (!parseCron(r.cron).dayRestricted) return [];
  } catch {
    return [];
  }
  const day = r.cron.trim().split(/\s+/)[2] ?? "";
  return day.includes("/")
    ? [`The day-of-month step "${day}" restarts every month on the 1st, so the gap isn't always the same — pick weekdays for an even rhythm.`]
    : [];
}

/** Changes in a chat card fit in this many characters, escapes and line breaks included (a Discord field holds 1,024). */
export const CHANGE_LINES_MAX = 1_000;
const CHANGES_CUT = "Some changes are cut to fit — ask me on the desktop to see them in full.";
const changesLeftOut = (n: number): string => `Some changes are cut to fit, ${n} of them not listed — ask me on the desktop to see them in full.`;

/** Any text as literal one-line chat text: no markdown, entity, link or mention. */
const literal = (s: string): string =>
  unmarked(s.replace(/[\r\n]+/g, " ")).replace(/&(?=#?\w+;)/g, "\\&").replace(/:\/\//g, ":\u200b//").replace(/\bwww\./gi, "$&\u200b");

/** At most `max` characters of escaped text, never ending inside an escape or a surrogate pair. */
function cutEscaped(s: string, max: number): string {
  if (s.length <= max) return s;
  let out = "";
  for (const [token] of s.matchAll(/\\.|[^]/gu)) {
    if (out.length + token.length > max - 1) break;
    out += token;
  }
  return `${out}…`;
}

/** The card's What changes lines, within `CHANGE_LINES_MAX`. When they don't all fit, every changed field
 * is named first, the changes share the rest of the room, and the last line says so. */
export function changeCardLines(changes: SproutChange[]): string[] {
  if (changes.length === 0) return ["Nothing changes."];
  const items = changes.map((c) => {
    const rows = (mark: string, ls: string[] = []): string => ls.map((l) => `\n${mark} ${literal(l)}`).join("");
    const [before, after] = c.removed || c.added
      ? [rows("➖", c.removed), rows("➕", c.added)]
      : [` ${literal(c.from ?? "not set")}`, ` → ${literal(c.to ?? "removed")}`];
    return { name: `• ${literal(c.label)}:`, before, after };
  });
  const full = [...items.map((i) => i.name + i.before + i.after), "Nothing else changes."];
  if (full.join("\n").length <= CHANGE_LINES_MAX) return full;

  const cutName = (i: { name: string }): string => `${i.name} …`;
  const names = items.map(cutName);
  if ([...names, CHANGES_CUT].join("\n").length > CHANGE_LINES_MAX) {
    let shown = names.length - 1;
    while (shown > 0 && [...names.slice(0, shown), changesLeftOut(names.length - shown)].join("\n").length > CHANGE_LINES_MAX) shown--;
    return [...names.slice(0, shown), changesLeftOut(names.length - shown)];
  }
  const lines = [...names];
  const size = (i: number): number => items[i]!.before.length + items[i]!.after.length;
  for (const [done, i] of items.map((_, n) => n).sort((a, b) => size(a) - size(b)).entries()) {
    const { name, before, after } = items[i]!;
    // An equal share of the room left (short changes leave more to the long ones), plus the " …" it replaces.
    const room = Math.floor((CHANGE_LINES_MAX - [...lines, CHANGES_CUT].join("\n").length) / (items.length - done)) + 2;
    if (room < Math.min(size(i), 40)) continue;
    // Both sides stay visible: a removal shown without what replaced it would mislead.
    const cutAfter = cutEscaped(after, Math.max(Math.floor(room / 2), room - before.length));
    lines[i] = name + cutEscaped(before, room - cutAfter.length) + cutAfter;
  }
  return [...lines, CHANGES_CUT];
}

export function routineCardInput(
  p: PendingRoutine, people: { id: string; name: string }[], ownerName: string,
): RoutineProposalCardInput {
  const { routine: r, updating, problem } = p.proposal;
  const base = {
    proposalId: p.id, name: String(r.name), updating, enabled: r.enabled === true,
    ...(p.byOwner ? {} : { ownerEnables: ownerName }),
  };
  // An invalid draft can be any shape: show only its name and the reason.
  if (problem) return { ...base, schedule: "", steps: [], sinks: [], problem };
  const shared = (r.sinks.chatops?.length ?? 0) > 0;
  // Signal names stay off this card: it may sit in a shared channel.
  const warnings = [
    ...scheduleWarnings(r), ...(p.proposal.convertsTrigger ? [CONVERTS_TRIGGER] : []),
    ...(isCoordinated({ ...r, triggered: undefined }) ? ["Keeps its group, signals, guards and handoffs — see them in its Sprouts file."] : []),
    ...askLines(r),
  ];
  const stops = stopsLabel(r);
  // The comparison can hold instructions and signal names: only the owner's own DM shows it.
  // `ownerApproved`: what this card's Save writes.
  const changes = p.byOwner && p.direct && p.proposal.prior !== undefined
    ? changeCardLines(sproutChanges(JSON.parse(p.proposal.prior) as Routine, ownerApproved(r))) : undefined;
  return {
    ...base,
    ...(changes ? { changes } : {}),
    ...(r.description ? { description: r.description } : {}),
    schedule: `${describeSchedule(r)} · ${stops ? `stops ${stops}` : RUNS_UNTIL_OFF.toLowerCase()}`,
    steps: r.steps.map(describeStep),
    sinks: describeSinks(r, people, p.channelId, p.home, p.context),
    ...(memberTodoEligible(r) && shared
      ? { todoNote: "Members can queue todos on this — one digest covers everyone's todos and goes to every destination above." }
      : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

/** How a desktop draft relates to the saved sprout of its name (#982): absent = a new sprout. */
export type DraftReplaces = "live" | "paused" | "archived";

/** The desktop's propose_routine card (#982), pre-rendered to plain lines. The host keeps the
 * draft itself: Save hands back only `id`. */
export interface RoutineDraftCard {
  id: string;
  name: string;
  /** The owner's ask and its date, as the draft recorded it (`description`, clipped). */
  ask?: string;
  /** True when it stops on its own once it finds the answer (a `done` route). */
  commitment: boolean;
  /** When it checks, then one line per step. */
  how: string[];
  tellYou: string[];
  /** "Dec 20, 2026, or sooner if found", or RUNS_UNTIL_OFF; absent only on a problem card. */
  stops?: string;
  replaces?: DraftReplaces;
  /** What Save changes in the sprout it replaces ([] = nothing); absent on a new sprout, a problem
   * card, and from an older core. */
  changes?: SproutChange[];
  /** Validation failure: shown instead of Save. */
  problem?: string;
}

/** What saving `name` would replace: the saved sprout of exactly that name, by state. */
export function draftReplaces(name: string, routines: Routine[], now: Date): DraftReplaces | undefined {
  const prior = routines.find((r) => r.name === name);
  if (!prior) return undefined;
  return isArchived(prior, now) ? "archived" : prior.enabled ? "live" : "paused";
}

/** `home` = how a Home sink reads (`homeDestination`). */
export function routineDraftCard(
  id: string, proposal: ProposedRoutine, replaces: DraftReplaces | undefined, home?: string, ctx?: SinkCardContext,
): RoutineDraftCard {
  const { routine: r, problem } = proposal;
  const base = { id, name: String(r.name), ...(replaces ? { replaces } : {}) };
  // An invalid draft can be any shape: show only its name and the reason.
  if (problem) return { ...base, commitment: false, how: [], tellYou: [], problem };
  const stops = stopsLabel(r);
  return {
    ...base,
    ...(r.description ? { ask: clip(r.description, 300) } : {}),
    commitment: routesToDone(r),
    how: [
      describeSchedule(r),
      ...r.steps.map(describeStep),
      ...(r.webSearch ? ["Searches the public web"] : []),
      ...(proposal.convertsTrigger ? [CONVERTS_TRIGGER] : []),
      ...coordinationLines(r),
      ...askLines(r),
    ],
    tellYou: describeSinks(r, [], undefined, home, ctx),
    stops: stops ?? RUNS_UNTIL_OFF,
  };
}

/** The owner's DM after an admin saves a draft: who, what, where, when, the clipped steps (the
 * card's own lines) and the command that turns it on. */
export function ownerDraftNotice(p: PendingRoutine, people: { id: string; name: string }[], ownerName: string): string {
  const c = routineCardInput(p, people, ownerName);
  return [
    `${p.proposedBy} saved a sprout draft "${c.name}"${p.where ? ` in ${p.where}` : ""}. It's off.`,
    `When: ${c.schedule}`,
    ...(c.warnings ?? []).map((w) => `Heads up: ${w}`),
    "Steps:", ...(c.steps.length > 0 ? c.steps : ["None — it only notifies"]),
    `Sends to: ${c.sinks.join(", ")}`,
    `Say \`enable ${c.name}\` to turn it on.`,
  ].join("\n");
}

export type RoutineCommand = { kind: "list" } | { kind: "enable" | "disable"; name: string };

/** Owner text commands `sprouts` (or the old `routines`), `enable <name>`, `disable <name>` (optional leading slash). */
export function parseRoutineCommand(text: string): RoutineCommand | undefined {
  const t = text.trim().replace(/^\/+/, "");
  if (/^(sprouts|routines)$/i.test(t)) return { kind: "list" };
  const m = /^(enable|disable)\s+(\S.*)$/is.exec(t);
  if (!m) return undefined;
  return { kind: m[1]!.toLowerCase() as "enable" | "disable", name: stripQuotes(m[2]!.trim()) };
}

/** Index scan, not `/^["'`]+|["'`]+$/g`: the unanchored tail alternative is quadratic on long quote runs. */
function stripQuotes(s: string): string {
  const quote = (c: string | undefined): boolean => c === '"' || c === "'" || c === "`";
  let start = 0;
  let end = s.length;
  while (start < end && quote(s[start])) start++;
  while (end > start && quote(s[end - 1])) end--;
  return s.slice(start, end);
}

/** Markdown escaped, and no `@` that could mention anyone. */
const unmarked = (s: string): string => s.replace(/[\\`*_~|<>[\]#]/g, "\\$&").replace(/@/g, "@\u200b");

/** Free text (a project/skill name, a folder's basename) as inert chat text: one line, `unmarked`. */
const inert = (s: string): string => unmarked(s.replace(/\s+/g, " ").trim());

/** A short marker for one problem; folders show their basename only (no absolute paths in channels). */
function problemText(p: SproutProblem): string {
  if (p.kind === "missing-skill") return `step ${p.step} skill ${inert(p.skill)} not found`;
  if (p.kind === "disabled-skill") return `step ${p.step} skill ${inert(p.skill)} is switched off`;
  const folder = inert(basename(p.folder) || p.folder);
  return p.kind === "ancestor-folder" ? `step ${p.step} folder ${folder} holds several projects` : `step ${p.step} folder ${folder} isn't a registered project`;
}

/** The owner's `sprouts` reply, sectioned like the desktop Sprouts list (#885): Needs fixing, the
 * registered projects A–Z, Scratch; empty sections dropped. Each sprout is listed once — under
 * Needs fixing if a step folder or its coordination fields need fixing, else its first project in registry order (`· also`
 * names the rest), else Scratch. `skillNames` must be the full catalog (hidden skills included);
 * `disabledSkills` its `enabled: false` names (flagged, never Needs fixing).
 * `runnable` = this bot can run a sprout on request (headless): the list says so. `pausedUntil` = in-force
 * dated pauses (#1565) by name. */
export function routineListText(
  routines: Routine[], projects: readonly Project[], skillNames: ReadonlySet<string>,
  tz: string = localTimeZone(), runnable = false, disabledSkills: ReadonlySet<string> = new Set(),
  pausedUntil: Readonly<Record<string, string>> = {},
): string {
  if (routines.length === 0) return "No sprouts yet — describe one and I'll draft it.";
  const sorted = [...projects].sort((a, b) => a.name.localeCompare(b.name));
  const sections = [
    { label: "Needs fixing", lines: [] as string[] },
    ...sorted.map((p) => ({ label: p.name, lines: [] as string[] })),
    { label: "Scratch", lines: [] as string[] },
  ];
  const at = (p: Project | undefined): number => (p ? 1 + sorted.indexOf(p) : sections.length - 1);
  for (const r of routines) {
    const problems = sproutProblems(r, projects, skillNames, disabledSkills);
    const homes = sproutProjects(r, projects);
    const broken = describeCoordinationErrors(r);
    const needsFixing = problems.some(isFolderProblem) || broken.length > 0;
    const also = (needsFixing ? homes : homes.slice(1)).map((p) => inert(p.name));
    const paused = r.enabled && r.cron ? pausedUntil[r.name] : undefined;
    const status = paused ? `paused until ${pauseLabel(paused)}` : r.enabled ? "on" : r.watch || r.triggered ? "off" : "on demand";
    let line = `• **${r.name}** — ${status} — ${describeSchedule(r, tz).replace(` (${tz})`, "")}`;
    if (also.length > 0) line += ` · also ${also.join(", ")}`;
    const flags = [...problems.map(problemText), ...broken.map(inert)];
    if (flags.length > 0) line += ` · ⚠ ${flags.join("; ")}`;
    sections[needsFixing ? 0 : at(homes[0])]!.lines.push(line);
  }
  return sections.filter((s) => s.lines.length > 0).map((s) => `**${inert(s.label)}**\n${s.lines.join("\n")}`).join("\n")
    + `\nTimes are ${tz}. \`enable <name>\` / \`disable <name>\` to switch one.${runnable ? " Ask me to run one." : ""}`;
}
