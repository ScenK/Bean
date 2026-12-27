import type { CliName } from "../launcher.js";
import type { AvailableModel } from "../models.js";
import { runAnywayLabel, type SproutRunPlan } from "../sprout-trigger.js";
import type { CoordinationCard } from "../coordination-cards.js";
import type { SkillBrowserChange } from "../frontmatter.js";

export interface ProposalCardInput {
  proposalId: string;
  /** Default of the on-card project picker: a registered project's path, or `__none__` for the
   * scratch workspace. Never displayed — the scratch path is absolute and the card is shared. */
  projectPath: string;
  /** Selectable projects for the on-card project picker. */
  projects: { name: string; path: string }[];
  /** Offer the "no project (scratch)" option (`__none__`): the bot has a scratch workspace. */
  scratch: boolean;
  /** Picked skill name (default in the skill picker); absent = no skill. */
  skillName?: string;
  instruction: string;
  /** Selectable skills for the on-card skill picker; empty = no picker. `browser` marks a
   * `browser: true` skill so the picker can disclose it. */
  skills: { name: string; browser?: boolean }[];
  clis: CliName[];
  models: AvailableModel[];
  defaultCli: CliName;
  defaultModel?: string;
}

// Defined in the node-free frontmatter module so the desktop renderer can share them.
export { BROWSER_SKILL_NOTE, SKILL_BROWSER_NOTES, skillBrowserChange } from "../frontmatter.js";
export type { SkillBrowserChange } from "../frontmatter.js";

export interface RunningCardInput {
  projectName: string;
  instruction: string;
  startedBy: string;
  tail?: string;
  /** RunRegistry id the Cancel button carries. */
  runId: string;
  /** A follow-up continuing the confirmed task's agent session with no card (epic #1111): the
   * compact card. */
  continued?: true;
  /** Bean's own automatic follow-up on the task (#1133): which one of FOLLOW_UP_MAX it is. */
  followUp?: number;
}

/** The delegate proposal card's grant line (epic #1111): what confirming it allows. */
export const DELEGATE_GRANT_LINE =
  "Run it and your follow-ups here continue this agent session without a new card — until /new or 30 idle minutes.";

export interface FinishedCardInput {
  projectName: string;
  instruction: string;
  startedBy: string;
  outcome: "done" | "error" | "cancelled";
  /** Resume command for the run's CLI session (e.g. `claude --resume <id>`), once it started.
   * Never carries a path — this card is posted to a shared channel. */
  resume?: string;
  /** CLI session id for a "Continue live" button (beanAction `resume-live`); absent = no button. */
  resumeLiveId?: string;
  /** The CLI that ran it (claude/codex/opencode). */
  agent?: string;
  /** Where it stopped: the last thing the agent said, one clamped line (`lastSaidLine`). */
  lastLine?: string;
  /** Set when a session exists but no button is offered: the card says why. */
  noContinue?: NoContinueReason;
}

/** Why a finished/ended card with a session carries no Continue live button. `surface` = this
 * surface can't carry the id (Discord's 100-char custom_id) or it isn't a live session id. */
export type NoContinueReason = "disabled" | "cli-missing" | "surface";

/** A finished run card's title (#1296): a status glyph leads, and `error` reads as "failed". */
export const finishedCardTitle = (input: Pick<FinishedCardInput, "outcome" | "projectName" | "startedBy">): string =>
  `${{ done: "✅", error: "❌", cancelled: "⏹" }[input.outcome]} Run ${input.outcome === "error" ? "failed" : input.outcome} in ${input.projectName} (started by ${input.startedBy})`;

/** The Continue live button's one-line explanation, shown beside it. */
export const continueLiveLine = (agent = "agent"): string =>
  `Continue live reopens this ${agent} session with everything it did so far. Messages here go to it until you end it.`;

/** The one line a card shows instead of Continue live. */
export function noContinueLine(reason: NoContinueReason, agent = "the agent"): string {
  return reason === "disabled" ? "No Continue live: live sessions are off."
    : reason === "cli-missing" ? `No Continue live: ${agent} isn't installed here any more.`
      : "No Continue live: it can't be offered on this surface.";
}

/** The last non-blank line of an agent's output, clamped from its end — where it stopped. */
export function lastSaidLine(text: string | undefined, max = 200): string | undefined {
  const line = text?.split("\n").map((l) => l.trim()).filter(Boolean).pop();
  if (!line) return undefined;
  return line.length <= max ? line : "…" + line.slice(-(max - 1));
}

export interface NoteProposalCardInput {
  proposalId: string;
  title: string;
  body: string;
  /** Resolved display name of the note's project; absent = a general note. */
  projectName?: string;
  /** True when this updates an existing linked note in place rather than creating one. */
  updating: boolean;
  /** Chat images that Save will store and append to the note ("N image(s) attached"). */
  imageCount?: number;
  /** An update of a note Bean read this turn (#1429): the card names it and its versions and shows
   * these changed lines instead of the body. */
  change?: NoteChange;
}

/** The target and code-computed line diff of a note update (ProposedNote's baseVersion fields). */
export interface NoteChange { fromTitle: string; fromVersion: number; added: string[]; removed: string[] }

const NOTE_TITLE_MAX = 100;
const clampTitle = (t: string): string => (t.length <= NOTE_TITLE_MAX ? t : t.slice(0, NOTE_TITLE_MAX - 1) + "…");

/** `"Trip" · v3 → v4` — and the new title when the update renames the note (titles clamped). */
export function noteChangeHeader(change: NoteChange, title: string): string {
  const renamed = title !== change.fromTitle ? ` → "${clampTitle(title)}"` : "";
  return `"${clampTitle(change.fromTitle)}"${renamed} · v${change.fromVersion} → v${change.fromVersion + 1}`;
}

/** A note update's changed lines as "- old" / "+ new" rows (removed first), whole lines only, cut to
 * `maxChars` in total and `maxRows` rows; `cut` = rows that didn't fit, which the card must say.
 * `escape` maps each row as the surface will print it, so the budget counts what is sent. */
export function noteChangeRows(
  change: NoteChange, maxChars: number, maxRows = Infinity, escape = (r: string): string => r,
): { rows: string[]; cut: number } {
  const all = [...change.removed.map((l) => `- ${l}`), ...change.added.map((l) => `+ ${l}`)].map(escape);
  const rows: string[] = [];
  let used = 0;
  for (const r of all) {
    if (rows.length >= maxRows || used + r.length + 1 > maxChars) break;
    rows.push(r);
    used += r.length + 1;
  }
  return { rows, cut: all.length - rows.length };
}

export const noteCutLine = (cut: number): string => `…${cut} more changed line(s) not shown`;

export interface NoteResultCardInput {
  title: string;
  savedBy: string;
  /** "stale" = the save was refused: the note changed since Bean read it (#1429). */
  outcome: "saved" | "cancelled" | "stale" | "failed";
  /** On "failed": the draft that wasn't saved, so its text stays readable. */
  draft?: Pick<NoteProposalCardInput, "body" | "change">;
}

export interface NoteArchiveProposalCardInput {
  proposalId: string;
  title: string;
  /** Resolved display name of the note's project; absent = a general note. */
  projectName?: string;
  /** ISO timestamp of the note's last save. */
  updated: string;
  /** First non-blank line of the body, clamped. */
  snippet: string;
}

/** "archived" carries the note id for the receipt's Restore button (beanAction `restore-note`). */
export interface NoteArchiveResultCardInput {
  title: string;
  by: string;
  outcome: "archived" | "cancelled" | "failed";
  noteId?: string;
}

export interface TodoProposalCardInput {
  proposalId: string;
  routine: string;
  text: string;
  /** Pending todos a queued one would wait behind ("N ahead in queue"); absent = unknown. */
  ahead?: number;
  /** Offer Run now (#923): only the owner's card, on a host that runs sprouts. */
  runNow?: boolean;
  /** The owner's answer to a plain sprout's post (#1135): the card passes it to the sprout's next run. */
  answer?: boolean;
  /** When the sprout runs next (todoRunHint), shown by Queue on an answer card. */
  when?: string;
  /** Something holds the sprout (#1673): what the reader may know of it; `force` = Run now runs it anyway. */
  held?: { line: string; force?: true };
}

/** A held sprout's one line for anyone who may not see what holds it. */
export const TODO_HELD_MEMBER = "It's on hold — runs once the owner's hold clears";
/** The same for the owner in a shared chat; the details follow in their DM. */
export const BLOCKED_IN_DM = "Blocked — I'll give details in our DM";
export const todoHeldOwner = (on: string): string => `Queued — waiting on \`${on}\``;

/** The Run now button's words on a todo card. */
export const todoRunLabel = (input: Pick<TodoProposalCardInput, "held">): string =>
  input.held?.force ? runAnywayLabel({ action: "run", todoDriven: true }) : "Run now";

/** A todo card's title. */
export const todoCardTitle = (input: TodoProposalCardInput): string =>
  input.answer ? `Pass your answer to "${input.routine}"` : `Queue a todo on "${input.routine}"`;

/** The lines under a todo card's text: what Run now and Queue each do. */
export function todoCardLines(input: TodoProposalCardInput): string[] {
  if (input.held) return [input.held.line, ...(input.runNow ? [`${todoRunLabel(input)}: runs only this task`] : [])];
  if (input.answer) {
    return [
      ...(input.runNow ? [`Run now: runs ${input.routine} now with your answer`] : []),
      `Queue: ${input.when ? `its next run reads it — ${input.when}` : "its next run reads it"}`,
    ];
  }
  return [...(input.runNow ? [TODO_RUN_NOW_LINE] : []), todoQueueLine(input.ahead)].filter((l) => l !== undefined);
}

/** The Queue button's line on a todo card. */
export const todoQueueLine = (ahead: number | undefined): string | undefined =>
  ahead === undefined ? undefined : ahead === 0 ? "Queue: nothing ahead in queue" : `Queue: ${ahead} ahead in queue`;
/** The Run now button's line on a todo card. */
export const TODO_RUN_NOW_LINE = "Run now: runs only this task";

/** "Run the X sprout" (#636): the desktop card's contents. `result` set = tapped or cancelled —
 * the card is updated in place with it and shows no buttons. */
export interface SproutRunCardInput {
  proposalId: string;
  plan: SproutRunPlan;
  result?: string;
}

/** A sprout-run card's lines under what it does: what holds it, and what it hands off to. */
export const sproutRunLines = (p: SproutRunPlan): string[] => [
  ...(p.notes ?? []),
  ...(p.held ? [`On hold: ${p.held.text}`] : []),
  ...(p.thenTargets ? [`Then hands off to: ${p.thenTargets.join(", ")}`] : []),
];
export const sproutRunLabel = (p: SproutRunPlan): string =>
  p.once ? "Schedule" : p.held?.canForce ? runAnywayLabel(p) : p.action === "check" ? "Check now" : "Run";

/** A signal or group-pause card (#1673), only ever in the owner's DM. `result` set = answered: shown in
 * place with no buttons. */
export interface CoordinationCardInput { card: CoordinationCard; result?: string }
/** Its buttons' beanActions. */
export const coordinationActions = (c: CoordinationCard): { confirm: string; cancel: string } =>
  c.kind === "signal" ? { confirm: "confirm-signal", cancel: "cancel-signal" } : { confirm: "confirm-group-pause", cancel: "cancel-group-pause" };

/** The owner-DM send card (#689): one platform's destinations only. `options` are ordered
 * pick → aliased → most recently seen; `pick` (an option id) is set only for a confident match.
 * `result` set = sent or cancelled — the card shows it and no controls. */
export interface SendCardInput {
  proposalId: string;
  body: string;
  /** `detail` = "platform name · parent · kind" (untrusted names: render as plain text). */
  options: { id: string; label: string; detail: string }[];
  pick?: string;
  result?: string;
}

export interface TodoResultCardInput {
  routine: string;
  queuedBy: string;
  outcome: "queued" | "cancelled" | "failed";
  /** On "failed": the todo that wasn't queued. */
  text?: string;
  /** What happens next (#923): "Running only this task…", "Queued — I'll report here…". */
  note?: string;
}

/** Receipt for a reminder set_reminder saved directly; Cancel carries the reminder id. */
export interface ReminderCardInput {
  reminderId: string;
  text: string;
  at: string; // ISO 8601; a series' next time
  /** A series (#1358): its `describeRepeat` text. The button reads Stop repeating, same action and id. */
  schedule?: string;
}

export interface SkillProposalCardInput {
  proposalId: string;
  name: string;
  body: string;
  /** True when a skill with this name already exists (save replaces/overrides it). */
  updating: boolean;
  /** `skillBrowserChange()` of the body against the existing skill; absent = no browser line. */
  browser?: SkillBrowserChange;
}

export interface SkillResultCardInput {
  name: string;
  savedBy: string;
  outcome: "saved" | "cancelled" | "failed";
  /** On "failed": the draft that wasn't saved. */
  body?: string;
}

/** A drafted routine (#285), pre-rendered to plain lines so every surface shows the same text. */
export interface RoutineProposalCardInput {
  proposalId: string;
  name: string;
  description?: string;
  /** A routine with this name exists: saving replaces it. */
  updating: boolean;
  enabled: boolean;
  /** Plain-English schedule with the time zone, e.g. "Weekdays at 7:00 AM (America/Toronto)". */
  schedule: string;
  /** One line per step. */
  steps: string[];
  /** Where results go, by name. */
  sinks: string[];
  /** Set when members can queue todos and one digest covers several members' todos. */
  todoNote?: string;
  /** What Save changes in the sprout it replaces: escaped, ready-to-show lines (`changeCardLines`), the
   * last one saying whether anything was cut. Only on the owner's own draft in their own DM. */
  changes?: string[];
  /** Schedule pitfalls (e.g. a day-of-month step that restarts monthly) — the draft still saves. */
  warnings?: string[];
  /** Validation failure: shown instead of a Save button. */
  problem?: string;
  /** Set (to the owner's name) on a non-owner's draft: "Save draft" + Cancel, no toggle, and
   * "Starts off — <owner> turns it on". */
  ownerEnables?: string;
}

export interface RoutineResultCardInput {
  name: string;
  by: string;
  outcome: "saved" | "cancelled" | "failed";
  enabled?: boolean;
  problem?: string;
}

export interface LiveSessionProposalCardInput {
  proposalId: string;
  projectName: string;
  instruction: string;
  model?: string;
  /** Picked skill name (default in the skill picker); absent = no skill. */
  skillName?: string;
  /** Current steering mode, drives the on-card toggle label. Absent = "restricted". */
  steering?: "open" | "restricted";
  /** Selectable projects for the on-card project picker; the one matching projectName is default. */
  projects: { name: string; path: string }[];
  /** Every live CLI's configured models, tagged with the CLIs that offer them. Discord shows the
   * selected CLI's; Teams shows all (Start resolves within the CLI). Empty = no picker. */
  models: AvailableModel[];
  /** Selectable skills for the on-card skill picker; empty = no picker. */
  skills: { name: string }[];
  /** The selected engine (a LIVE_CLIS entry). */
  cli: string;
  /** Live-capable detected CLIs for the on-card CLI picker; empty = no picker (a resume). */
  clis: string[];
  /** A resume's frozen engine, shown as an "Agent" fact instead of the CLI picker. */
  agent?: string;
  /** Set when continuing a recorded delegate session: the original run's instruction, shown as
   * "Continues: …". The project is locked — no project picker. */
  continues?: string;
}

export interface LiveSessionResultCardInput {
  projectName: string;
  startedBy: string;
  /** "failed" = refused: a session is already running there. */
  outcome: "started" | "cancelled" | "ended" | "failed";
  /** A fresh session's opening prompt: this card replaces the proposal card that showed it (and a
   * Discord `/live-session` prompt is never a message of its own), so it would vanish otherwise. */
  prompt?: string;
  /** On "ended": offer "Continue live" for this session id. */
  resumeLiveId?: string;
  /** On "ended": the CLI, the turns this session ran, the last thing the agent said, and why no
   * button is offered (see FinishedCardInput). */
  agent?: string;
  turns?: number;
  lastLine?: string;
  noContinue?: NoContinueReason;
}

/** An expired confirm card (#1720): how its title starts, and its last line. */
export const EXPIRED_TITLE = "⌛ Expired · ";
export const EXPIRED_LINE = "Nothing was done. Ask me again if you still want it.";
/** What a confirm card's deadline line starts with (#1722). */
export const OPEN_UNTIL = "Open until";

export interface CardBuilders {
  /** Any confirm card as its expired self: the text kept, no controls, nothing that's only true while it
   * can be answered. Pure; an already expired card comes back unchanged. `lastLine` replaces EXPIRED_LINE;
   * `prompt` replaces what the card's prompt input held (Teams only: Discord's cards have no input). */
  expiredCard: (card: object, lastLine?: string, prompt?: string) => object;
  /** An open confirm card with the time it can still be answered until (epoch ms). `expiredCard` drops it. Pure. */
  withDeadline: (card: object, expiresAt: number) => object;
  proposalCard: (input: ProposalCardInput) => object;
  runningCard: (input: RunningCardInput) => object;
  finishedCard: (input: FinishedCardInput) => object;
  noteProposalCard: (input: NoteProposalCardInput) => object;
  noteResultCard: (input: NoteResultCardInput) => object;
  noteArchiveProposalCard: (input: NoteArchiveProposalCardInput) => object;
  noteArchiveResultCard: (input: NoteArchiveResultCardInput) => object;
  todoProposalCard: (input: TodoProposalCardInput) => object;
  todoResultCard: (input: TodoResultCardInput) => object;
  sproutRunCard: (input: SproutRunCardInput) => object;
  /** Optional: only surfaces that wire `coordination` need it. */
  coordinationCard?: (input: CoordinationCardInput) => object;
  /** Optional: only surfaces that wire `send` need it. */
  sendCard?: (input: SendCardInput) => object;
  /** Optional: only surfaces that wire `reminders` need it. */
  reminderCard?: (input: ReminderCardInput) => object;
  skillProposalCard: (input: SkillProposalCardInput) => object;
  skillResultCard: (input: SkillResultCardInput) => object;
  /** Optional: only surfaces that wire `routines` need them. */
  routineProposalCard?: (input: RoutineProposalCardInput) => object;
  routineResultCard?: (input: RoutineResultCardInput) => object;
  liveSessionProposalCard: (input: LiveSessionProposalCardInput) => object;
  liveSessionResultCard: (input: LiveSessionResultCardInput) => object;
}
