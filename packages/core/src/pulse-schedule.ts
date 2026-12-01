import { localDay } from "./chatops/turn-cap.js";
import { openDb } from "./db.js";

// Pulse's timed-event track (#1207): calendar events a feedBrain sprout reported, kept apart from Seeds
// (no MIND_ACTIVE_CAP, no check-in cooldown) so the host can nudge 10 minutes before each block of
// back-to-back events. The model only extracts; merging, due times and nudge copy are computed here.

/** 22:00–07:00 local time: no check-in is posted (seeds may still change). */
export const isQuietHours = (d: Date): boolean => d.getHours() >= 22 || d.getHours() < 7;

export type Participation = "accepted" | "organizer" | "tentative";

export interface ScheduleEvent {
  /** `${sprout}:${key}` — a reschedule from the same sprout updates this entry. */
  id: string;
  sprout: string;
  /** The run it came from (provenance; an older run never overwrites a newer one's data). */
  startedAt: string;
  start: string;
  end: string;
  title: string;
  participation: Participation;
  context?: string;
  /** When this `start` was first seen — added or moved. Within 30 min of `start` = nudge right away. */
  seenAt: string;
  /** The `start` a nudge (or a check-in that covered it) already went out for. */
  nudgedForStartAt?: string;
}

export interface PulseSchedule {
  events: ScheduleEvent[];
  /** Local day (YYYY-MM-DD) today's schedule overview was posted. */
  briefedDay?: string;
  /** Overnight nudges claimed, keyed by the night (the local day it started). */
  overnight?: { night: string; count: number };
}

/** A validated event from the pulse reply, or a removal (cancelled / needs-action). */
export type ScheduleInput =
  | { id: string; sprout: string; startedAt: string; remove: true }
  | (Omit<ScheduleEvent, "seenAt" | "nudgedForStartAt"> & { remove?: undefined });

export interface ScheduleNudge {
  title: string;
  body: string;
  /** Until the block ends, at least 15 minutes. */
  ttlMinutes: number;
  eventIds: string[];
}

const KEY = "pulseSchedule";
const MIN = 60_000;
export const SCHEDULE_LEAD_MINUTES = 10;
export const SCHEDULE_MERGE_GAP_MINUTES = 15;
export const SCHEDULE_URGENT_MINUTES = 30;
export const SCHEDULE_IMMINENT_MINUTES = 15;
export const SCHEDULE_EVENTS_PER_PASS = 20;
export const OVERNIGHT_NUDGE_CAP = 3;
const HORIZON_PAST_MS = 60 * MIN;
const HORIZON_AHEAD_MS = 24 * 60 * MIN;
/** An all-day item turned into midnight-to-midnight times is a deadline, not a block to nudge before. */
const ALL_DAY_SPAN_MS = 23 * 60 * MIN;
/** Past events are dropped an hour after they end. */
const RETENTION_MS = 60 * MIN;
const STORED_MAX = 100;
const KEY_MAX = 200;
const TITLE_MAX = 120;
const CONTEXT_MAX = 200;
const PARTICIPATION = new Set<string>(["accepted", "organizer", "tentative"]);
/** ISO 8601 date-time with an explicit offset — a bare local time is ambiguous across hosts. */
const ISO_WITH_OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/;

const ms = (iso: string): number => Date.parse(iso);
const pad = (n: number): string => String(n).padStart(2, "0");
/** The night a quiet-hours moment belongs to: 01:00 on the 2nd is the night of the 1st. */
const nightOf = (d: Date): string => localDay(d.getHours() < 7 ? new Date(d.getTime() - 12 * 60 * MIN) : d);
const hhmm = (iso: string): string => { const d = new Date(iso); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const clip = (s: string, max: number): string => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
};
const str = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";

/** Validate the reply's `events`. `runOf` returns the run's startedAt only for a fresh feedBrain run
 * shown in this pass; anything else (bad times, past the 24h horizon, unknown participation) is dropped. */
export function parseScheduleEvents(
  raw: unknown, runOf: (sprout: unknown, startedAt: unknown) => { sprout: string; startedAt: string } | undefined, now: Date,
): ScheduleInput[] {
  if (!Array.isArray(raw)) return [];
  const out: ScheduleInput[] = [];
  for (const e of raw) {
    if (out.length >= SCHEDULE_EVENTS_PER_PASS) break;
    if (typeof e !== "object" || e === null) continue;
    const v = e as Record<string, unknown>;
    const src = runOf(v.sprout, v.startedAt);
    // The key is the event's identity: an over-long one is dropped, not clipped into a collision.
    if (!src || !str(v.key) || v.key.trim().length > KEY_MAX) continue;
    // The digest shows stored ids (`sprout:key`); a key echoed back with that prefix is the same event.
    let key = v.key.trim();
    while (key.startsWith(`${src.sprout}:`)) key = key.slice(src.sprout.length + 1);
    if (!key) continue;
    const id = `${src.sprout}:${key}`;
    const participation = typeof v.participation === "string" ? v.participation.trim().toLowerCase() : "";
    const status = typeof v.status === "string" ? v.status.trim().toLowerCase() : "scheduled";
    if (status === "cancelled" || status === "canceled" || participation === "needs-action") {
      out.push({ id, sprout: src.sprout, startedAt: src.startedAt, remove: true });
      continue;
    }
    if (!PARTICIPATION.has(participation) || !str(v.title)) continue;
    if (!str(v.start) || !str(v.end) || !ISO_WITH_OFFSET.test(v.start.trim()) || !ISO_WITH_OFFSET.test(v.end.trim())) continue;
    const start = ms(v.start.trim());
    const end = ms(v.end.trim());
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start || end - start >= ALL_DAY_SPAN_MS) continue;
    if (start < now.getTime() - HORIZON_PAST_MS || start > now.getTime() + HORIZON_AHEAD_MS) continue;
    out.push({
      id, sprout: src.sprout, startedAt: src.startedAt,
      start: new Date(start).toISOString(), end: new Date(end).toISOString(),
      title: clip(v.title, TITLE_MAX), participation: participation as Participation,
      ...(str(v.context) ? { context: clip(v.context, CONTEXT_MAX) } : {}),
    });
  }
  return out;
}

function parseStored(value: string | undefined): PulseSchedule {
  if (!value) return { events: [] };
  try {
    const v = JSON.parse(value) as Partial<PulseSchedule>;
    const events = Array.isArray(v.events)
      ? v.events.filter((e): e is ScheduleEvent => typeof e === "object" && e !== null &&
        str(e.id) && str(e.sprout) && str(e.startedAt) && str(e.start) && str(e.end) && str(e.seenAt) && str(e.title) && PARTICIPATION.has(e.participation))
      : [];
    const o = v.overnight;
    return {
      events,
      ...(str(v.briefedDay) ? { briefedDay: v.briefedDay } : {}),
      ...(o && str(o.night) && typeof o.count === "number" ? { overnight: { night: o.night, count: o.count } } : {}),
    };
  } catch {
    return { events: [] };
  }
}

export function loadPulseSchedule(file: string): PulseSchedule {
  const row = openDb(file).prepare("SELECT value FROM memory_meta WHERE key = ?").get(KEY) as { value: string } | undefined;
  return parseStored(row?.value);
}

/** Read-modify-write under BEGIN IMMEDIATE, so a claim and a reconcile can't lose each other's change. */
function updateSchedule<T>(file: string, fn: (s: PulseSchedule) => { next: PulseSchedule; result: T }): T {
  const db = openDb(file);
  db.exec("BEGIN IMMEDIATE");
  try {
    const { next, result } = fn(loadPulseSchedule(file));
    db.prepare("INSERT INTO memory_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
      .run(KEY, JSON.stringify(next));
    db.exec("COMMIT");
    return result;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

/** Fold one pass's validated events into the schedule: add, update (a moved `start` resets its nudge
 * receipt), remove cancelled / needs-action ones, and drop events an hour past their end. */
export function reconcilePulseSchedule(file: string, inputs: ScheduleInput[], now: Date = new Date()): PulseSchedule {
  return updateSchedule(file, (s) => {
    const byId = new Map(s.events.map((e) => [e.id, e]));
    // Oldest run first, so a newer run's version of the same event wins within one pass.
    for (const inp of [...inputs].sort((a, b) => a.startedAt.localeCompare(b.startedAt))) {
      const prior = byId.get(inp.id);
      if (prior && prior.startedAt > inp.startedAt) continue;
      if (inp.remove) { byId.delete(inp.id); continue; }
      const { remove: _r, ...ev } = inp;
      const moved = !prior || prior.start !== ev.start;
      byId.set(inp.id, {
        ...ev,
        seenAt: moved ? now.toISOString() : prior.seenAt,
        ...(!moved && prior.nudgedForStartAt ? { nudgedForStartAt: prior.nudgedForStartAt } : {}),
      });
    }
    const events = [...byId.values()]
      .filter((e) => ms(e.end) + RETENTION_MS > now.getTime())
      .sort((a, b) => ms(a.start) - ms(b.start))
      .slice(0, STORED_MAX);
    const next = { ...s, events };
    return { next, result: next };
  });
}

/** Unstarted events eligible now (accepted/organizer only during quiet hours), merged into blocks when
 * the next one starts within 15 minutes of the block's latest end. */
export function scheduleBlocks(events: ScheduleEvent[], now: Date): ScheduleEvent[][] {
  const quiet = isQuietHours(now);
  const eligible = events
    .filter((e) => ms(e.start) > now.getTime() && (!quiet || e.participation !== "tentative"))
    .sort((a, b) => ms(a.start) - ms(b.start));
  const blocks: ScheduleEvent[][] = [];
  let maxEnd = -Infinity;
  for (const e of eligible) {
    const last = blocks[blocks.length - 1];
    if (last && ms(e.start) - maxEnd <= SCHEDULE_MERGE_GAP_MINUTES * MIN) {
      last.push(e);
      maxEnd = Math.max(maxEnd, ms(e.end));
    } else {
      blocks.push([e]);
      maxEnd = ms(e.end);
    }
  }
  return blocks;
}

function formatNudge(block: ScheduleEvent[], now: Date): ScheduleNudge {
  const first = block[0]!;
  const end = Math.max(...block.map((e) => ms(e.end)));
  const mins = Math.max(1, Math.round((ms(first.start) - now.getTime()) / MIN));
  const title = block.length === 1
    ? `In ${mins} min: ${first.title}`
    : `In ${mins} min: ${block.length} back-to-back, ${hhmm(first.start)}–${hhmm(new Date(end).toISOString())}`;
  const body = block.map((e) =>
    `${hhmm(e.start)}–${hhmm(e.end)} ${e.title}${e.participation === "tentative" ? " (tentative)" : ""}${e.context ? ` — ${e.context}` : ""}`,
  ).join("\n");
  return { title, body, ttlMinutes: Math.max(15, Math.ceil((end - now.getTime()) / MIN)), eventIds: block.map((e) => e.id) };
}

const pending = (block: ScheduleEvent[]): ScheduleEvent[] => block.filter((e) => e.nudgedForStartAt !== e.start);
const markBlock = (events: ScheduleEvent[], block: ScheduleEvent[]): ScheduleEvent[] => {
  const ids = new Set(block.map((e) => e.id));
  return events.map((e) => (ids.has(e.id) ? { ...e, nudgedForStartAt: e.start } : e));
};

/** Claim the earliest due block nudge, once: due at T−10 of its first event, or right away when an
 * event in it was added or moved within 30 minutes of its start. Started events never fire (a late
 * wake skips them); overnight claims stop at 3 per night. Nothing due = undefined. */
export function claimDueScheduleNudge(file: string, now: Date = new Date()): ScheduleNudge | undefined {
  return updateSchedule(file, (s) => {
    const quiet = isQuietHours(now);
    const night = nightOf(now);
    const used = quiet && s.overnight?.night === night ? s.overnight.count : 0;
    if (quiet && used >= OVERNIGHT_NUDGE_CAP) return { next: s, result: undefined };
    const block = scheduleBlocks(s.events, now).find((b) => {
      const open = pending(b);
      if (open.length === 0) return false;
      return now.getTime() >= ms(b[0]!.start) - SCHEDULE_LEAD_MINUTES * MIN ||
        open.some((e) => ms(e.start) - ms(e.seenAt) <= SCHEDULE_URGENT_MINUTES * MIN);
    });
    if (!block) return { next: s, result: undefined };
    const next: PulseSchedule = {
      ...s, events: markBlock(s.events, block),
      ...(quiet ? { overnight: { night, count: used + 1 } } : {}),
    };
    return { next, result: formatNudge(block, now) };
  });
}

/** Blocks starting within 15 minutes that a delivered check-in just covered: mark them nudged so the
 * chat nudge doesn't repeat it; returns them so the host can still raise its local notification. */
export function markImminentBlocksCovered(file: string, now: Date = new Date()): ScheduleNudge[] {
  return updateSchedule(file, (s) => {
    const blocks = scheduleBlocks(s.events, now)
      .filter((b) => pending(b).length > 0 && ms(b[0]!.start) - now.getTime() <= SCHEDULE_IMMINENT_MINUTES * MIN);
    const events = blocks.reduce(markBlock, s.events);
    return { next: { ...s, events }, result: blocks.map((b) => formatNudge(b, now)) };
  });
}

/** Today's schedule overview went out. */
export function markMorningBriefPosted(file: string, now: Date = new Date()): void {
  updateSchedule(file, (s) => ({ next: { ...s, briefedDay: localDay(now) }, result: undefined }));
}

/** The schedule as Pulse sees it: upcoming blocks with local times, imminent / already-nudged marked. */
export function scheduleDigest(s: PulseSchedule, now: Date): string {
  const blocks = scheduleBlocks(s.events, now);
  return blocks.map((b) => {
    const soon = ms(b[0]!.start) - now.getTime() <= SCHEDULE_IMMINENT_MINUTES * MIN;
    const note = pending(b).length === 0 ? " (heads-up already sent)" : soon ? " (starts within 15 min — fold it into any check-in)" : "";
    return [`[block ${new Date(b[0]!.start).toString()}]${note}`,
      ...b.map((e) => `- ${hhmm(e.start)}–${hhmm(e.end)} ${e.title} (${e.participation}; key=${e.id})${e.context ? ` — ${e.context}` : ""}`)].join("\n");
  }).join("\n") || "(no timed events tracked in the next 24 hours)";
}
