// The owner's confirm-first cards for a signal or a group pause (#1673). Bean proposes, code works out
// exactly what the change does, and only the card's own tap applies it. Everything here names signals and
// groups: the desktop and the owner's own DM only.
import { randomUUID } from "node:crypto";
import { COORDINATION_WORDS } from "./card-record.js";
import { applyGroupHold, applyOwnerSignalMutation } from "./coordination-store.js";
import { coordinationOf, describeCoordinationErrors, groupProblem, MAX_TTL_MINUTES, SIGNAL_KEY_RE, SIGNAL_TOKEN_RE } from "./coordination-types.js";
import type { Routine } from "./routine-store.js";
import { hasEnded, untilTime } from "./routine-until.js";
import { SIGNAL_NOTE_MAX } from "./signal-writes.js";
import { readStandings, type StandingSnapshot } from "./sprout-awareness.js";
import { evaluateGuards, groupKey, groupOf, sameGroup, signalImpact, signalValue, whenText } from "./standing.js";
import { pendingTodoCount } from "./todo-store.js";

export type ProposedSignal =
  | { action: "set"; key: string; value: string; ttlMinutes: number | null; note?: string }
  | { action: "clear"; key: string };
/** `until` ISO; absent = until resumed. */
export type ProposedGroupPause =
  | { action: "pause"; group: string; until?: string; reason?: string }
  | { action: "resume"; group: string };
export type CoordinationProposal = ({ kind: "signal" } & ProposedSignal) | ({ kind: "group" } & ProposedGroupPause);

/** What a card shows. `change` = old → new; `lines` = everything it does. */
export interface CoordinationCard {
  id: string; kind: "signal" | "group"; action: "set" | "clear" | "pause" | "resume";
  title: string; change: string; lines: string[];
}
/** `changed` = nothing was applied: the facts moved since the card, and this is the card for them now. */
export type CoordinationAnswer = { done: true } | { changed: CoordinationCard } | { problem: string };

const GONE = "This card isn't open any more — ask me again";

const args = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null ? v as Record<string, unknown> : {});
const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

/** The model's propose_signal arguments, or what's wrong with them. */
export function parseProposedSignal(raw: unknown): ProposedSignal | string {
  const a = args(raw);
  const key = text(a.key);
  if (!SIGNAL_KEY_RE.test(key)) return "that isn't a valid signal key.";
  if (a.action === "clear") return { action: "clear", key };
  if (a.action !== "set") return 'action must be "set" or "clear".';
  const value = text(a.value);
  if (!SIGNAL_TOKEN_RE.test(value)) return "a signal's value is one word: letters, digits, \".\", \"_\" or \"-\", up to 40.";
  const ttl = a.ttlMinutes;
  if (ttl !== null && !(Number.isInteger(ttl) && (ttl as number) >= 1 && (ttl as number) <= MAX_TTL_MINUTES)) {
    return `ttlMinutes must be given: a whole number from 1 to ${MAX_TTL_MINUTES}, or null for until cleared.`;
  }
  const note = text(a.note);
  if (note.length > SIGNAL_NOTE_MAX) return `a note can have up to ${SIGNAL_NOTE_MAX} characters.`;
  return { action: "set", key, value, ttlMinutes: ttl as number | null, ...(note ? { note } : {}) };
}

/** The model's propose_group_pause arguments, or what's wrong with them. A bare date = the start of that day. */
export function parseProposedGroupPause(raw: unknown, now: Date): ProposedGroupPause | string {
  const a = args(raw);
  const group = text(a.group);
  const bad = groupProblem(group);
  if (bad) return `${bad}.`;
  if (a.action === "resume") return { action: "resume", group };
  if (a.action !== "pause") return 'action must be "pause" or "resume".';
  const until = text(a.until);
  let end: Date | undefined;
  if (until) {
    // untilTime checks the date exists; a bare one ends that day, and this resumes as it starts.
    if (untilTime(until) === undefined) return "until must be a date (YYYY-MM-DD) or an ISO date-time.";
    end = new Date(/^\d{4}-\d{2}-\d{2}$/.test(until) ? `${until}T00:00:00` : until);
    if (end.getTime() <= now.getTime()) return "until must be in the future.";
  }
  const reason = text(a.reason);
  if (reason.length > SIGNAL_NOTE_MAX) return `a reason can have up to ${SIGNAL_NOTE_MAX} characters.`;
  return { action: "pause", group, ...(end ? { until: end.toISOString() } : {}), ...(reason ? { reason } : {}) };
}

const SHOWN = 8;
const names = (list: readonly string[]): string =>
  `${list.slice(0, SHOWN).join(", ")}${list.length > SHOWN ? ` and ${list.length - SHOWN} more` : ""}`;
const count = (n: number, one: string): string => `${n} ${one}${n === 1 ? "" : "s"}`;
const forText = (minutes: number | null): string =>
  minutes === null ? "until cleared"
    : minutes % 1440 === 0 ? `for ${count(minutes / 1440, "day")}`
      : minutes % 60 === 0 ? `for ${count(minutes / 60, "hour")}` : `for ${count(minutes, "minute")}`;

/** `facts` = everything the card was decided on, names uncut: a confirm applies only if it still reads the same. */
interface Effect { version: number; change: string; lines: string[]; facts: unknown }

function signalEffect(p: ProposedSignal, s: StandingSnapshot, dbFile: string): Effect | string {
  const entry = s.signals.find((x) => x.key === p.key);
  const was = signalValue(entry, s.now);
  if (p.action === "clear" && was === undefined) return `${p.key} isn't set, so there's nothing to clear.`;
  const impact = signalImpact(p.key, p.action === "set" ? p.value : null, s.routines, s.signals, s.now);
  const kind = (name: string): string | undefined => s.standings.get(name)?.kind;
  // One in a paused group (or itself paused) stays held whatever the signal says.
  const releases = impact.releases.filter((n) => kind(n) === "blocked");
  const blocks = impact.blocks.filter((n) => kind(n) !== "group" && kind(n) !== "paused");
  const queued = (of: string[]): number => of.reduce((n, name) => n + (s.routines.find((r) => r.name === name)?.todoDriven ? pendingTodoCount(dbFile, name) : 0), 0);
  const waiting = releases.filter((n) => s.standings.get(n)?.heldSlotAt !== undefined);
  const [freed, held] = [queued(releases), queued(blocks)];
  const read = s.routines.some((r) => coordinationOf(r).requires.some((g) => g.key === p.key));
  const change = p.action === "set" ? `${was ?? "not set"} → ${p.value}, ${forText(p.ttlMinutes)}` : `${was} → not set`;
  return {
    version: entry && entry.clearedAt === undefined ? entry.version : 0, change,
    facts: { releases, blocks, waiting, freed, held, pinned: entry?.pinned === true, read },
    lines: [
      ...(releases.length > 0 ? [`Lets ${count(releases.length, "sprout")} run: ${names(releases)}`] : []),
      ...(waiting.length > 0 ? [`Starts ${count(waiting.length, "waiting run")}: ${names(waiting)}`] : []),
      ...(freed > 0 ? [`${count(freed, "queued task")} can run`] : []),
      ...(blocks.length > 0 ? [`Holds ${count(blocks.length, "sprout")}: ${names(blocks)}`] : []),
      ...(held > 0 ? [`${count(held, "queued task")} will wait`] : []),
      ...(releases.length + blocks.length === 0 ? [read ? "No sprout starts or stops because of it now" : "No sprout checks this signal"] : []),
      ...(entry?.pinned ? ["Ends its pin"] : []),
      ...(p.action === "set" && p.note ? [`Note: ${p.note}`] : []),
    ],
  };
}

function groupEffect(p: ProposedGroupPause, s: StandingSnapshot, dbFile: string): Effect | string {
  const members = s.routines.filter((r) => { const g = groupOf(r); return g !== undefined && sameGroup(g, p.group); });
  const hold = s.groupHolds.find((h) => sameGroup(h.group, p.group));
  if (members.length === 0 && !hold) {
    const groups = [...new Map(s.routines.flatMap((r) => { const g = groupOf(r); return g ? [[groupKey(g), g] as const] : []; })).values()];
    return `There's no sprout group called ${p.group}.${groups.length > 0 ? ` You have: ${names(groups)}.` : ""}`;
  }
  const until = (iso?: string): string => (iso ? `paused until ${whenText(new Date(iso))}` : "paused until resumed");
  if (p.action === "resume" && !hold) return `${p.group} isn't paused.`;
  if (p.action === "pause" && hold && hold.pausedUntil === p.until && hold.reason === p.reason) return `${hold.group} is already ${until(p.until)}.`;
  const all = members.map((r) => r.name);
  const queued = (of: Routine[]): number => of.reduce((n, r) => n + (r.todoDriven ? pendingTodoCount(dbFile, r.name) : 0), 0);
  // The standing of a paused member says "group", so read what a resume leaves waiting from its guards.
  const still = p.action === "resume" ? members.filter((r) => evaluateGuards(coordinationOf(r).requires, s.signals, s.now).blocked.length > 0).map((r) => r.name) : [];
  // Its own pause outlasts the group's (its standing says "group" here too).
  const paused = (r: Routine): boolean => r.cron !== undefined && Date.parse(s.states[r.name]?.pausedUntil ?? "") > s.now.getTime();
  // One that's off, ended or broken doesn't run its queue either.
  const runnable = p.action === "resume" ? queued(members.filter((r) => r.enabled && !hasEnded(r, s.now) && describeCoordinationErrors(r).length === 0 && !paused(r) && !still.includes(r.name))) : 0;
  const waiting = queued(members) - runnable;
  const dropped = p.action === "pause" ? all.filter((n) => s.standings.get(n)?.heldSlotAt !== undefined) : [];
  return {
    version: hold?.version ?? 0,
    change: `${hold ? until(hold.pausedUntil) : "running"} → ${p.action === "pause" ? until(p.until) : "running"}`,
    facts: { all, runnable, waiting, still, dropped },
    lines: [
      `${p.action === "pause" ? "Pauses" : "Resumes"} ${count(all.length, "sprout")}${all.length > 0 ? `: ${names(all)}` : ""}`,
      ...(dropped.length > 0 ? [`Drops ${count(dropped.length, "waiting run")}: ${names(dropped)}`] : []),
      ...(runnable > 0 ? [`${count(runnable, "queued task")} can run`] : []),
      ...(waiting > 0 ? [`${count(waiting, "queued task")} will ${p.action === "pause" ? "" : "still "}wait`] : []),
      ...(still.length > 0 ? [`Still held by a signal: ${names(still)}`] : []),
      ...(p.action === "pause" && p.reason ? [`Reason: ${p.reason}`] : []),
    ],
  };
}

export interface CoordinationCards {
  /** `owner` = who may answer it and where: a chat mount, or a bot's conversation and person. */
  propose(p: CoordinationProposal, owner: string): Promise<{ card: CoordinationCard } | { problem: string }>;
  confirm(id: string, kind: CoordinationCard["kind"], owner: string): Promise<CoordinationAnswer>;
  /** False = it wasn't open. */
  cancel(id: string, kind: CoordinationCard["kind"], owner: string): boolean;
  /** The chat goes on in another mount: only that one may answer its cards from here on. */
  move(from: string, to: string): void;
  /** Its owner is gone (a closed chat): their cards are too. */
  release(owner: string): void;
}

/** Open cards kept: the oldest goes first. */
const MAX_OPEN = 200;

/** One-shot: a confirm or a cancel uses the card up. In memory, like every other card's claim store. */
export function createCoordinationCards(deps: {
  dbFile: string; stateFile: string; routines: () => Promise<Routine[]>;
  now?: () => Date; newId?: () => string; expiryMs?: number;
}): CoordinationCards {
  const now = deps.now ?? (() => new Date());
  const newId = deps.newId ?? randomUUID;
  const open = new Map<string, { p: CoordinationProposal; owner: string; at: number; version: number; seen: string }>();

  const effect = async (p: CoordinationProposal): Promise<{ e: Effect; seen: string; at: Date } | string> => {
    const s = await readStandings(await deps.routines(), deps, now());
    const e = p.kind === "signal" ? signalEffect(p, s, deps.dbFile) : groupEffect(p, s, deps.dbFile);
    return typeof e === "string" ? e : { e, seen: JSON.stringify([e.version, e.change, e.facts]), at: s.now };
  };
  const put = (p: CoordinationProposal, owner: string, { e, seen }: { e: Effect; seen: string }): CoordinationCard => {
    const id = newId();
    open.set(id, { p, owner, at: now().getTime(), version: e.version, seen });
    if (open.size > MAX_OPEN) open.delete(open.keys().next().value!);
    return { id, kind: p.kind, action: p.action, title: `${COORDINATION_WORDS[p.action].verb} ${p.kind === "signal" ? p.key : p.group}`, change: e.change, lines: e.lines };
  };
  const claim = (id: string, kind: CoordinationCard["kind"], owner: string) => {
    const c = open.get(id);
    if (!c || c.owner !== owner || c.p.kind !== kind) return undefined;
    open.delete(id);
    return deps.expiryMs !== undefined && now().getTime() - c.at > deps.expiryMs ? undefined : c;
  };

  return {
    async propose(p, owner) {
      const e = await effect(p);
      return typeof e === "string" ? { problem: e } : { card: put(p, owner, e) };
    },
    async confirm(id, kind, owner) {
      const c = claim(id, kind, owner);
      if (!c) return { problem: GONE };
      const e = await effect(c.p);
      if (typeof e === "string") return { problem: e };
      if (e.seen !== c.seen) return { changed: put(c.p, owner, e) };
      // Nothing is awaited from here on, and the store checks the version again as it writes.
      const { p } = c;
      const r = p.kind === "group"
        ? applyGroupHold(deps.dbFile, p.action === "pause" ? { ...p, version: c.version, until: p.until ?? null } : { ...p, version: c.version }, e.at)
        : applyOwnerSignalMutation(deps.dbFile, p.action === "clear" ? { ...p, version: c.version } : {
          action: "set", key: p.key, value: p.value, version: c.version, ...(p.note ? { note: p.note } : {}),
          ...(p.ttlMinutes !== null ? { expiresAt: new Date(e.at.getTime() + p.ttlMinutes * 60_000).toISOString() } : {}),
        }, e.at);
      if (r.ok) return { done: true };
      const again = await effect(c.p);
      return typeof again === "string" ? { problem: again } : { changed: put(c.p, owner, again) };
    },
    cancel: (id, kind, owner) => claim(id, kind, owner) !== undefined,
    move(from, to) {
      for (const c of open.values()) if (c.owner === from) c.owner = to;
    },
    release(owner) {
      for (const [id, c] of open) if (c.owner === owner) open.delete(id);
    },
  };
}
