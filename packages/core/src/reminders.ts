import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { deliver, type DeliverOutcome, type Transport } from "./deliver.js";
import type { OutboxMessage } from "./outbox.js";
import { homePostBody, insertHomePost, type HomePosted } from "./home-posts.js";
import { postTurnKey } from "./main-conversation.js";
import { localTimeZone } from "./chatops/turn-cap.js";
import { clock, weekdaysLabel } from "./schedule-words.js";

/** Where a chatops reminder goes: Discord — the setter's DM (`userId`) or the channel it was
 * set in; Teams — always the conversation it was set in (1:1, group chat or channel thread),
 * since Teams' outbox ignores `userId`. Stamped from the authenticated ingress, never from
 * model arguments. */
export type ReminderTarget =
  | { transport: "discord"; userId: string }
  | { transport: "discord"; channelId: string }
  | { transport: "teams"; channelId: string };

export interface Reminder {
  id: string;
  text: string;
  at: string; // ISO 8601 timestamp
  firedAt?: string;
  /** Absent = the owner's main channel (set in Home or an owner DM): fires everywhere the owner is
   * (deliverUntargeted). Present = only the conversation it was set in. */
  target?: ReminderTarget;
  /** Platform id of whoever set it (chatops only) — members list and cancel only their own. */
  setBy?: string;
  /** Present = a series: `at` is its next due time, and each firing is a separate fired ping entry. */
  repeat?: ReminderRepeat;
}

/** A reminder series' schedule, in the host's local time (like cron and `reminderPostBody`). */
export interface ReminderRepeat {
  time: string; // "HH:MM"
  /** Weekdays are 0–6, Sunday first. `monthDay` 29–31 falls back to the month's last day. */
  days: "daily" | number[] | { monthDay: number };
  until?: string; // "YYYY-MM-DD", inclusive
}

const pad = (n: number): string => String(n).padStart(2, "0");
// Round-trip rejects 2026-02-30; the NaN check first, since toISOString throws on an invalid date (2026-13-01).
const isDate = (s: string): boolean => {
  const t = Date.parse(`${s}T00:00:00Z`);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(t) && new Date(t).toISOString().startsWith(s);
};
const isInt = (n: unknown, lo: number, hi: number): boolean => Number.isInteger(n) && (n as number) >= lo && (n as number) <= hi;

export function isValidRepeat(value: unknown): value is ReminderRepeat {
  if (typeof value !== "object" || value === null) return false;
  const r = value as Record<string, unknown>;
  const d = r.days;
  return typeof r.time === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(r.time) &&
    (d === "daily" ||
      (Array.isArray(d) && d.length > 0 && d.every((x) => isInt(x, 0, 6))) ||
      (typeof d === "object" && d !== null && !Array.isArray(d) && isInt((d as Record<string, unknown>).monthDay, 1, 31))) &&
    (r.until === undefined || (typeof r.until === "string" && isDate(r.until)));
}

const localDate = (t: Date): string => `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}`;

/** The first occurrence of `repeat` strictly after `after` (host-local), or `undefined` past `until`. */
export function nextOccurrence(repeat: ReminderRepeat, after: Date): Date | undefined {
  const [hh = 0, mm = 0] = repeat.time.split(":").map(Number);
  const { days } = repeat;
  // 62 days covers the longest gap: a monthly series' next month.
  for (let i = 0; i <= 62; i++) {
    const t = new Date(after.getFullYear(), after.getMonth(), after.getDate() + i, hh, mm);
    if (t <= after) continue;
    const match = days === "daily" ? true
      : Array.isArray(days) ? days.includes(t.getDay())
        : t.getDate() === Math.min(days.monthDay, new Date(t.getFullYear(), t.getMonth() + 1, 0).getDate());
    if (!match) continue;
    return repeat.until !== undefined && localDate(t) > repeat.until ? undefined : t;
  }
  return undefined;
}

/** "Weekdays at 8:30 AM (America/Toronto) until Dec 20". */
export function describeRepeat(repeat: ReminderRepeat, tz: string = localTimeZone()): string {
  const [hh = 0, mm = 0] = repeat.time.split(":").map(Number);
  const { days } = repeat;
  const when = days === "daily" ? "Every day"
    : Array.isArray(days) ? weekdaysLabel(days, true)
      : `Day ${days.monthDay} of each month${days.monthDay >= 29 ? " (last day in shorter months)" : ""}`;
  const until = repeat.until === undefined ? ""
    : ` until ${new Date(`${repeat.until}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })}`;
  return `${when} at ${clock(hh, mm)} (${tz})${until}`;
}

const REPEAT_SUPPORTED = "supported: one fixed time a day (`time` \"HH:MM\"); `days` = \"daily\", a list of weekdays " +
  "(0–6, Sunday = 0) or { \"monthDay\": 1–31 }; optional `until` \"YYYY-MM-DD\" (inclusive, not before the first time). " +
  "Several times a day or every N hours/days/weeks are not supported — tell the user that instead of saving something close";
const REPEAT_KEYS = new Set(["time", "days", "until"]);

/** set_reminder's `repeat` parameter schema, shared by the desktop and chatops tools. */
export const REPEAT_PARAMETER = {
  type: "object",
  description: "repeating reminder, in the user's local time",
  properties: {
    time: { type: "string", description: "\"HH:MM\", 24-hour" },
    days: {
      description: "\"daily\"; or weekdays as numbers 0–6 (Sunday = 0), e.g. [1,2,3,4,5] for weekdays; or { \"monthDay\": N } for day N of each month (29–31 fall back to the month's last day)",
      anyOf: [
        { type: "string", enum: ["daily"] },
        { type: "array", items: { type: "integer" } },
        { type: "object", properties: { monthDay: { type: "integer" } }, required: ["monthDay"] },
      ],
    },
    until: { type: "string", description: "optional last date, \"YYYY-MM-DD\", inclusive" },
  },
  required: ["time", "days"],
};

/** When the model should use `repeat` — appended to each surface's set_reminder description. */
export const REPEAT_HINT = "For a one-off, give `at`. For a repeating request (\"every day\", \"each weekday\", \"every Monday\", " +
  "\"on the 1st of each month\", \"every day for 10 days\" → `until` = the 10th day), give `repeat` instead of `at`; " +
  "the first time is the next matching one. If the schedule doesn't fit `repeat`, tell the user what is supported.";

/** set_reminder's `repeat` arg → the series' schedule and first time, or the tool's refusal (nothing to save). */
export function readRepeat(value: unknown, now: Date): { repeat: ReminderRepeat; next: Date } | { error: string } {
  if (!isValidRepeat(value) || !Object.keys(value).every((k) => REPEAT_KEYS.has(k))) {
    return { error: `error: unsupported repeat, nothing was saved — ${REPEAT_SUPPORTED}` };
  }
  const repeat: ReminderRepeat = { time: value.time, days: value.days, ...(value.until === undefined ? {} : { until: value.until }) };
  const next = nextOccurrence(repeat, now);
  if (!next) return { error: `error: the end date is before the first time, nothing was saved — ${REPEAT_SUPPORTED}` };
  return { repeat, next };
}

const dayLabel = (t: Date): string => t.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });

/** "Wed, Dec 24, 8:30 AM", host-local. */
export const reminderTimeLabel = (iso: string): string => {
  const t = new Date(iso);
  return `${dayLabel(t)}, ${clock(t.getHours(), t.getMinutes())}`;
};

/** The tool result for a saved series: `repeating reminder saved: <describeRepeat>, next Mon, Dec 14 (id …)`. */
export function repeatSavedLine(repeat: ReminderRepeat, next: Date, id: string): string {
  return `repeating reminder saved: ${describeRepeat(repeat)}, next ${dayLabel(next)} (id ${id})`;
}

// `target` isn't checked here at all: a malformed one (even null or a string) must survive
// load/save and fail loudly at delivery (reminderOutbox), not vanish silently on the next write.
export function isValidReminder(value: unknown): value is Reminder {
  if (typeof value !== "object" || value === null) return false;
  const r = value as Record<string, unknown>;
  return typeof r.id === "string" && typeof r.text === "string" &&
    typeof r.at === "string" && !Number.isNaN(Date.parse(r.at)) &&
    (r.firedAt === undefined || typeof r.firedAt === "string") &&
    (r.setBy === undefined || typeof r.setBy === "string");
}

export async function loadReminders(file: string): Promise<Reminder[]> {
  try {
    const parsed: unknown = JSON.parse(await readFile(file, "utf8"));
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isValidReminder);
  } catch {
    return [];
  }
}

export async function saveReminders(file: string, reminders: Reminder[]): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  // tmp + rename: a reader in another process never sees a half-written file. The temp name
  // is per-process so two writers can't interleave into one tmp.
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(reminders, null, 2) + "\n", "utf8");
  await rename(tmp, file);
}

export function dueReminders(reminders: Reminder[], now: Date): Reminder[] {
  return reminders.filter((r) => !r.firedAt && Date.parse(r.at) <= now.getTime());
}

const chains = new Map<string, Promise<unknown>>();
const LOCK_STALE_MS = 10_000;

// Cross-process: the desktop app's delivery loop and the Discord bot it spawns both write this
// file. O_EXCL lock file; one left by a crashed process is broken after LOCK_STALE_MS.
async function withFileLock<T>(file: string, fn: () => Promise<T>): Promise<T> {
  const lock = `${file}.lock`;
  await mkdir(dirname(file), { recursive: true });
  for (;;) {
    try {
      await (await open(lock, "wx")).close();
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      const age = await stat(lock).then((s) => Date.now() - s.mtimeMs, () => 0);
      if (age > LOCK_STALE_MS) await rm(lock, { force: true });
      else await new Promise((r) => setTimeout(r, 20));
    }
  }
  try {
    return await fn();
  } finally {
    await rm(lock, { force: true });
  }
}

/** The only way to change reminders.json: load, `fn` mutates the list in place, save — one
 * in-process promise chain per file plus a lock file across processes, so a tool call and the
 * delivery loop can't overwrite each other (a lost reminder, or a re-fired one). */
export function updateReminders<T>(file: string, fn: (reminders: Reminder[]) => T): Promise<T> {
  const run = (chains.get(file) ?? Promise.resolve()).catch(() => {}).then(() => withFileLock(file, async () => {
    const reminders = await loadReminders(file);
    const out = fn(reminders);
    await saveReminders(file, reminders);
    return out;
  }));
  chains.set(file, run);
  return run;
}

const PRUNE_FIRED_MS = 7 * 24 * 60 * 60_000;

/** Marks every due reminder fired and returns them, in one update: the mark is saved before
 * anything is delivered, so a crash mid-delivery skips a reminder rather than firing it twice.
 * A due series adds one fired ping (fresh id, `at` = its latest missed occurrence) and moves on
 * to its next occurrence, or goes past `until`; the ping is what's returned. A malformed `repeat`
 * is marked fired (never retried) and goes to `failed`. Fired entries older than 7 days go. */
export async function claimDueReminders(
  file: string, now: Date,
  failed: ReminderDelivery["failed"] = (r, err) => console.error(`bean: reminder ${r.id} failed`, err),
): Promise<Reminder[]> {
  const bad: Reminder[] = [];
  const fired = await updateReminders(file, (reminders) => {
    const firedAt = now.toISOString();
    const out: Reminder[] = [];
    const pings: Reminder[] = [];
    for (const r of reminders) {
      if (r.firedAt) {
        if (!(now.getTime() - Date.parse(r.firedAt) > PRUNE_FIRED_MS)) out.push(r);
        continue;
      }
      if (r.repeat !== undefined && !isValidRepeat(r.repeat)) {
        r.firedAt = firedAt;
        bad.push(r);
      } else if (Date.parse(r.at) <= now.getTime()) {
        if (r.repeat === undefined) {
          r.firedAt = firedAt;
          pings.push(r);
        } else {
          // One catch-up ping for the latest missed occurrence, never one per missed one.
          let at = new Date(r.at);
          for (let n = nextOccurrence(r.repeat, at); n && n <= now; n = nextOccurrence(r.repeat, n)) at = n;
          const { repeat: _series, ...base } = r;
          if (r.repeat.until === undefined || localDate(at) <= r.repeat.until) {
            const ping = { ...base, id: randomUUID(), at: at.toISOString(), firedAt };
            out.push(ping);
            pings.push(ping);
          }
          const next = nextOccurrence(r.repeat, now);
          if (!next) continue; // past `until`: the series ends
          r.at = next.toISOString();
        }
      }
      out.push(r);
    }
    reminders.splice(0, reminders.length, ...out);
    return pings;
  });
  for (const r of bad) failed(r, new Error(`reminder ${r.id}: malformed repeat`));
  return fired;
}

/** Removes a pending reminder. `setBy` set = only that person's reminder may go (non-owners);
 * absent = any (the owner). Idempotent: an unknown or already-fired id is "missing". */
export function cancelReminder(file: string, id: string, setBy?: string): Promise<{ outcome: "cancelled" | "missing" | "forbidden"; text?: string; target?: ReminderTarget }> {
  return updateReminders(file, (reminders) => {
    const i = reminders.findIndex((r) => r.id === id && !r.firedAt);
    const r = reminders[i];
    if (!r) return { outcome: "missing" as const };
    if (setBy !== undefined && r.setBy !== setBy) return { outcome: "forbidden" as const };
    reminders.splice(i, 1);
    return { outcome: "cancelled" as const, text: r.text, ...(r.target === undefined ? {} : { target: r.target }) };
  });
}

/** A pending reminder as Home's Reminders popover shows it (#1364); `schedule` only on a valid series,
 * `paused` only on a skipped or paused one ({@link isReminderPaused}, on the core's clock). */
export interface ReminderView { id: string; text: string; at: string; schedule?: string; paused?: true }

/** The owner's pending reminders — untargeted ones, set in Home or an owner DM — soonest first.
 * Members' channel/DM reminders (a `target`) never show up here. */
export async function listOwnerReminders(file: string, now: Date = new Date()): Promise<ReminderView[]> {
  return (await loadReminders(file))
    .filter((r) => !r.firedAt && r.target === undefined)
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
    .map((r) => ({
      id: r.id, text: r.text, at: r.at,
      ...(r.repeat !== undefined && isValidRepeat(r.repeat) ? { schedule: describeRepeat(r.repeat) } : {}),
      ...(isReminderPaused(r, now) ? { paused: true as const } : {}),
    }));
}

/** Cancels one of {@link listOwnerReminders}' entries (a series stops as a whole). False = no such
 * pending untargeted reminder: a member's (targeted) id reads the same as a missing one. The check
 * and the removal share one lock. */
export function cancelOwnerReminder(file: string, id: string): Promise<boolean> {
  return updateReminders(file, (reminders) => {
    const i = reminders.findIndex((r) => r.id === id && !r.firedAt && r.target === undefined);
    if (i < 0) return false;
    reminders.splice(i, 1);
    return true;
  });
}

/** A series whose next time was moved past its schedule's own next one (skipped or paused, #1630).
 * Derived, never stored. */
export function isReminderPaused(r: Reminder, now: Date): boolean {
  if (r.firedAt || !isValidRepeat(r.repeat)) return false;
  const next = nextOccurrence(r.repeat, now);
  return next !== undefined && Date.parse(r.at) > next.getTime();
}

export type ReminderShift =
  | { kind: "skip"; at: string } // the next time the caller saw
  | { kind: "skip"; date: string } // the host-local YYYY-MM-DD the user meant
  | { kind: "pause"; until: string } // host-local YYYY-MM-DD
  | { kind: "resume"; at?: string }; // `at` = the next time the caller saw

export type ReminderShiftResult =
  | { outcome: "skipped"; text: string; at: string; skipped: string } // `at` = the new next time, `skipped` = the old one
  | { outcome: "paused" | "resumed"; text: string; at: string }
  | { outcome: "unchanged" | "due" | "moved" | "ends"; text: string; at: string } // nothing changed; `at` = the current next time
  | { outcome: "missing" | "one-off" };

/** Skips, pauses or resumes an owner series (#1630) by moving its `at`; the schedule then carries on by
 * itself. Untargeted only: a member's (targeted) id reads as missing, as in {@link cancelOwnerReminder}.
 * The clock and `signal` (rejects, nothing changed) are read under the lock, which may have been waited for. */
export function shiftReminder(file: string, id: string, shift: ReminderShift, nowArg?: Date, signal?: AbortSignal): Promise<ReminderShiftResult> {
  return updateReminders(file, (reminders): ReminderShiftResult => {
    signal?.throwIfAborted();
    const now = nowArg ?? new Date();
    const r = reminders.find((x) => x.id === id && !x.firedAt && x.target === undefined);
    if (!r) return { outcome: "missing" };
    if (!isValidRepeat(r.repeat)) return { outcome: "one-off" };
    const { text, at } = r;
    const due = new Date(at);
    // Already due, waiting for the delivery loop's next tick: moving it now would swallow it.
    if (due <= now) return { outcome: "due", text, at };
    if (("date" in shift && shift.date !== localDate(due)) ||
      ("at" in shift && shift.at !== undefined && Date.parse(shift.at) !== due.getTime())) return { outcome: "moved", text, at };
    if (shift.kind === "resume" && !isReminderPaused(r, now)) return { outcome: "unchanged", text, at };
    // Pause: 1 ms before that day, so its own midnight counts; never before now.
    const after = shift.kind === "skip" ? due
      : shift.kind === "resume" ? now
        : new Date(Math.max(new Date(`${shift.until}T00:00:00`).getTime() - 1, now.getTime()));
    const next = nextOccurrence(r.repeat, after);
    if (!next) return { outcome: "ends", text, at };
    if (next.getTime() === due.getTime()) return { outcome: "unchanged", text, at };
    r.at = next.toISOString();
    return shift.kind === "skip" ? { outcome: "skipped", text, at: r.at, skipped: at }
      : { outcome: shift.kind === "pause" ? "paused" : "resumed", text, at: r.at };
  });
}

export const SNOOZE_DEFAULT_MS = 60 * 60_000;

/** Snoozes a fired reminder (#1282, the ⏰ reaction): it goes back to pending at `now + delayMs` —
 * `text`, `setBy`, `target` kept, so it fires again where it fired before — under a fresh id, so the
 * old post's binding never matches again (a second ⏰ on it, even after the next firing, is "missing").
 * `actor.owner` may snooze any; anyone else only one whose `setBy` is among `actor.ids`. */
export function snoozeReminder(
  file: string, id: string, delayMs: number = SNOOZE_DEFAULT_MS,
  actor: { ids: readonly string[]; owner: boolean }, now: Date = new Date(),
): Promise<{ outcome: "snoozed"; id: string; at: string } | { outcome: "missing" | "forbidden" }> {
  return updateReminders(file, (reminders) => {
    const r = reminders.find((x) => x.id === id && x.firedAt !== undefined);
    if (!r) return { outcome: "missing" as const };
    if (!actor.owner && (r.setBy === undefined || !actor.ids.includes(r.setBy))) return { outcome: "forbidden" as const };
    r.id = randomUUID();
    r.at = new Date(now.getTime() + delayMs).toISOString();
    delete r.firedAt;
    return { outcome: "snoozed" as const, id: r.id, at: r.at };
  });
}

/** The outbox message for a targeted reminder. Throws on a malformed target — never falls
 * back to the owner's DM. */
export function reminderOutbox(r: Reminder): Omit<OutboxMessage, "id" | "createdAt"> {
  const t = r.target as Record<string, unknown> | undefined;
  const transport = t?.transport;
  if (transport === "teams") {
    if (typeof t?.channelId === "string" && t.channelId && t.userId === undefined) {
      return { transport, channel: t.channelId, title: "⏰ Reminder", body: r.text, reminderId: r.id };
    }
    throw new Error(`reminder ${r.id}: a Teams target needs a channelId and no userId`);
  }
  if (transport !== "discord") throw new Error(`reminder ${r.id}: bad target transport`);
  const base = { transport, title: "⏰ Reminder", body: r.text, reminderId: r.id } as const;
  if (typeof t?.userId === "string" && t.userId && t.channelId === undefined) return { ...base, userId: t.userId };
  if (typeof t?.channelId === "string" && t.channelId && t.userId === undefined) return { ...base, channel: t.channelId };
  throw new Error(`reminder ${r.id}: target needs exactly one of userId / channelId`);
}

export interface ReminderDelivery {
  /** A reminder without a target (desktop: a notification; headless: the owner's DM). */
  untargeted: (r: Reminder) => Promise<unknown> | void;
  enqueue: (msg: Omit<OutboxMessage, "id" | "createdAt">) => Promise<unknown>;
  /** Loud failure: a malformed target or a failed hand-off. The reminder stays fired. */
  failed: (r: Reminder, err: unknown) => void;
}

/** One delivery-loop tick, shared by the desktop app and the headless Discord host. */
export async function fireDueReminders(file: string, now: Date, d: ReminderDelivery): Promise<void> {
  for (const r of await claimDueReminders(file, now, d.failed)) {
    try {
      if (r.target === undefined) await d.untargeted(r);
      else await d.enqueue(reminderOutbox(r));
    } catch (err) {
      d.failed(r, err);
    }
  }
}

/** A fired owner reminder's Home post / DM copy text: `⏰ <text> · due <HH:MM host-local>`. */
export const reminderPostBody = (r: Reminder): string => {
  const at = new Date(r.at);
  return `⏰ ${r.text} · due ${pad(at.getHours())}:${pad(at.getMinutes())}`;
};

interface OwnerPostDeps {
  reach: () => Promise<{ discord?: number; teams?: number }>;
  enqueue: ReminderDelivery["enqueue"];
  /** The Home post: `dbFile` is `bean.db`, `name` the persona (the post's author label), `homePosted` hears of a post once it is in. */
  home: { dbFile: string; name: () => string; homePosted: (p: HomePosted) => void };
}

/** Posts `text` in Home as Bean's own words and answers one transport per reachable owner DM for its
 * copy. The copies share the post's `post:<id>` main-log key, so the main history holds one Bean turn
 * for it; when the Home insert failed (`failed`) they go out unkeyed, as `unkeyed`. An unreadable
 * reach is no DMs. */
async function postToOwner(text: string, d: OwnerPostDeps, unkeyed: { title?: string; body: string }, reminderId?: string): Promise<{ failed: DeliverOutcome[]; dms: Transport[] }> {
  const body = homePostBody(text);
  const ref = reminderId !== undefined ? { reminderId } : {};
  const failed: DeliverOutcome[] = [];
  let mainTurnKey: string | undefined;
  try {
    const postId = insertHomePost(d.home.dbFile, { sprout: d.home.name(), body, kind: "reminder", ...ref });
    mainTurnKey = postTurnKey(postId);
    d.home.homePosted({ postId, kind: "reminder", title: unkeyed.title ?? d.home.name(), preview: unkeyed.body });
  } catch (err) {
    failed.push({ name: "home", ok: false, error: err });
  }
  const reach = await d.reach().catch(() => ({} as { discord?: number; teams?: number }));
  const dms = (["discord", "teams"] as const).filter((t) => reach[t]).map((transport): Transport => ({
    name: transport, available: () => true,
    send: async () => {
      await d.enqueue(mainTurnKey ? { transport, body, context: true, mainTurnKey, kind: "reminder", ...ref } : { transport, ...unkeyed, ...ref });
    },
  }));
  return { failed, dms };
}

/** A notice in Bean's own words to Home and every reachable owner DM. */
export async function deliverOwnerNotice(text: string, d: OwnerPostDeps): Promise<DeliverOutcome[]> {
  const { failed, dms } = await postToOwner(text, d, { body: text });
  return [...failed, ...await deliver({ body: text }, dms)];
}

/** An untargeted reminder: the owner's main channel — desktop Home and every chatops DM are one
 * channel, so it fires as a lasting Home post (`kind: "reminder"`, #1344), the desktop
 * `notification` (a click opens Home) plus a DM on each reachable owner DM. A failed Home
 * insert still sends the notification and DMs (unkeyed, as before), reported as a `home` outcome.
 * `notificationIsDm` (headless: `notification` is itself an owner DM) = only the fallback when no
 * DM copy goes out. An unreadable reach is no DMs, never a lost notification. */
export async function deliverUntargeted(r: Reminder, d: OwnerPostDeps & { notification: Transport; notificationIsDm: boolean }): Promise<DeliverOutcome[]> {
  const msg = { title: "⏰ Reminder", body: r.text };
  const { failed, dms } = await postToOwner(reminderPostBody(r), d, msg, r.id);
  const transports = [...dms, ...(d.notificationIsDm && dms.length > 0 ? [] : [d.notification])];
  return [...failed, ...await deliver({ ...msg, meta: { open: "home" } }, transports)];
}
