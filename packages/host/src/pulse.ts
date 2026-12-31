import {
  PULSE_CADENCE_MINUTES, PULSE_POST_COOLDOWN_MINUTES, claimDueScheduleNudge, homePostBody, insertHomePost, isQuietHours,
  loadPulseSchedule, loadPulseState, localDay, markImminentBlocksCovered, markMorningBriefPosted, notePulsePosted,
  outboxErrorLine, postTurnKey, updatePulseState, type HomePosted, type OutboxMessage, type Proactivity, type PulseResult, type Transport,
} from "@bean/core";

// The proactive brain's scheduler (#1157): core's `runProactivePulse` on the level's cadence, under
// the scheduler lease, and delivery of what it says as Bean's own Home post (+ owner-DM copies).

/** Live since the Settings dial shipped (#1158): the default level is `medium`, so pulses wait for the
 * owner to be able to see and turn the dial. */
export const PULSE_LIVE = true;

const CHECK_EVERY_MS = 60_000;
/** Short debounce for event-driven wakes (`feedBrain` sprout finished): batches concurrent runs. */
const WAKE_DEBOUNCE_MS = 5_000;
/** Minimum spacing between forced event-driven passes so a bursty watch never fires 20 calls in a row. */
const MIN_WAKE_SPACING_MS = 3 * 60_000;
/** Minimum spacing after a failed pass so an event wake never tight-loops a broken provider. */
const FAIL_BACKOFF_MS = 5 * 60_000;

export interface PulseDelivery {
  dbFile: string;
  /** The persona's name: the post's author label (`home_posts.sprout`). */
  name: () => string;
  /** A post landed: the host recounts the avatar's Home bubble and tells the phones (#1979). */
  homePosted: (p: HomePosted) => void;
  /** core `sinkRecipients`: which owner DMs are reachable (0 / absent = not). */
  reach: () => Promise<{ discord?: number; teams?: number }>;
  enqueue: (msg: Omit<OutboxMessage, "id" | "createdAt">) => Promise<string>;
}

/** Bean's check-in as a Home post (`kind: "pulse"`) and a copy to every reachable owner DM (#1184):
 * no `Sprout:` title, the same `post:<id>` main-log key as the drain, logged as Bean's turn on either
 * path. `seed` rides on both, so ✅ on Home or a DM copy crosses off that one Seed (#1284, #1286). Returns the post id and how many DM copies were enqueued. */
export async function deliverPulsePost(
  d: PulseDelivery, text: string, opts?: { ttlMinutes?: number; seed?: PulseResult["seed"] },
): Promise<{ id: string; dms: number }> {
  const id = insertHomePost(d.dbFile, { sprout: d.name(), body: text, kind: "pulse", ...(opts?.ttlMinutes !== undefined ? { ttlMinutes: opts.ttlMinutes } : {}), ...(opts?.seed ? { seed: opts.seed } : {}) });
  d.homePosted({ postId: id, kind: "pulse", title: d.name(), preview: text });
  const reach = await d.reach().catch(() => ({} as { discord?: number; teams?: number }));
  let dms = 0;
  for (const transport of ["discord", "teams"] as const) {
    // Unreachable (no owner set / owner's chat unknown) = nothing enqueued, never a retry pile.
    if (!reach[transport]) continue;
    try {
      // `seed` rides along so a ✅ on the DM copy crosses off that one Seed (#1284).
      await d.enqueue({ transport, body: homePostBody(text), context: true, mainTurnKey: postTurnKey(id), kind: "pulse", ...(opts?.seed ? { seed: opts.seed } : {}) });
      dms++;
    } catch (err) {
      // One DM failing must not cost the other its copy; Home already has the post.
      console.error(`bean: pulse DM copy enqueue failed (${transport}):`, outboxErrorLine(err));
    }
  }
  return { id, dms };
}

export interface PulseLoopDeps extends PulseDelivery {
  /** The scheduler lease (and no core update in progress): a host without it runs nothing. */
  canRun: () => boolean;
  /** The Settings dial, read per check; unreadable = off. */
  proactivity: () => Promise<Proactivity>;
  /** Desktop notification for schedule heads-ups; absent = none. */
  notification?: Transport;
  /** Headless: `notification` is itself an owner DM, so it's only the fallback when no DM copy went out. */
  notificationIsDm?: boolean;
  /** One reflection pass at this dial (core `runProactivePulse`). */
  pulse: (dial: Proactivity, signal: AbortSignal) => Promise<PulseResult>;
  now?: () => Date;
  /** Override the event-wake debounce (tests). */
  wakeDebounceMs?: number;
  /** Override the minimum spacing between forced event-driven passes (tests). */
  minWakeSpacingMs?: number;
}

export type PulseCheck = "standby" | "off" | "quiet-hours" | "not-due" | PulseResult;

export interface PulseMemo { lastTry: number; lastFail?: number }

/** What forced a pass: a `feedBrain` sprout finishing (may ingest schedule changes overnight) or a
 * cooldown catch-up (daytime only, like the heartbeat). */
export type WakeReason = "feed-brain" | "catchup";

/** A schedule heads-up's local notification (opens Home), skipped when it would repeat a DM copy. */
async function notifySchedule(deps: PulseLoopDeps, n: { title: string; body: string }, dms: number): Promise<void> {
  const t = deps.notification;
  if (!t || !t.available() || (deps.notificationIsDm && dms > 0)) return;
  try {
    await t.send({ title: n.title, body: n.body, meta: { open: "home" } });
  } catch (err) {
    console.error("bean: schedule notification failed", err);
  }
}

/** Delivers every due schedule heads-up (#1208): claimed once in core, posted to Home + owner DMs with
 * a TTL to the block's end, plus a local notification. Independent of the check-in cooldown and of
 * quiet hours (core limits overnight to accepted/organizer events) — and never advances `lastPostAt`. */
export async function runDueScheduleNudges(deps: PulseLoopDeps): Promise<number> {
  const now = (): Date => deps.now?.() ?? new Date();
  let sent = 0;
  while (deps.canRun() && (await deps.proactivity()) !== "off") {
    const nudge = claimDueScheduleNudge(deps.dbFile, now());
    if (!nudge) break;
    const { dms } = await deliverPulsePost(deps, `${nudge.title}\n${nudge.body}`, { ttlMinutes: nudge.ttlMinutes });
    await notifySchedule(deps, nudge, dms);
    sent++;
  }
  return sent;
}

/** Runs a pass when one is due (or forced by a `feedBrain` sprout finishing) and delivers what it
 * says. `memo.lastFail` spaces a failing pass out so retries and event wakes never tight-loop. */
export async function runPulseIfDue(
  deps: PulseLoopDeps,
  memo: PulseMemo,
  signal: AbortSignal,
  opts?: { force?: boolean; reason?: WakeReason },
): Promise<PulseCheck> {
  const now = (): Date => deps.now?.() ?? new Date();
  if (!deps.canRun()) return "standby";
  const dial = await deps.proactivity();
  if (dial === "off") return "off";
  // No heartbeat or catch-up pass overnight (nothing could be posted); a feedBrain run still gets read
  // so overnight schedule changes reach the heads-up track — core blocks the check-in itself.
  if (isQuietHours(now()) && !(opts?.force && opts.reason === "feed-brain")) return "quiet-hours";
  const state = loadPulseState(deps.dbFile);
  if (opts?.force) {
    if (memo.lastFail !== undefined && now().getTime() - memo.lastFail < FAIL_BACKOFF_MS) return "not-due";
    const minSpace = deps.minWakeSpacingMs ?? MIN_WAKE_SPACING_MS;
    if (memo.lastTry > 0 && now().getTime() - memo.lastTry < minSpace) return "not-due";
  } else {
    const last = Math.max(state.lastPulseAt ? Date.parse(state.lastPulseAt) : 0, memo.lastTry);
    if (now().getTime() - last < PULSE_CADENCE_MINUTES[dial] * 60_000) return "not-due";
  }
  memo.lastTry = now().getTime();
  let result: PulseResult;
  try {
    result = await deps.pulse(dial, signal);
  } catch (err) {
    memo.lastFail = now().getTime();
    throw err;
  }
  memo.lastFail = undefined;
  // Re-checked after the model call: a lost lease, Off, quiet hours, or a lowered dial's stricter
  // cooldown blocks delivery.
  if (signal.aborted || !deps.canRun()) return result;
  const dialNow = await deps.proactivity();
  if (dialNow === "off" || isQuietHours(now()) || !deps.canRun()) return result;
  const latestPostAt = loadPulseState(deps.dbFile).lastPostAt;
  const latestPostMs = latestPostAt ? Date.parse(latestPostAt) : Number.NaN;
  const blockedNow = Number.isFinite(latestPostMs) && now().getTime() - latestPostMs < PULSE_POST_COOLDOWN_MINUTES[dialNow] * 60_000;
  // Today's schedule overview goes out once per local day even inside the cooldown.
  const morning = result.includesMorningSchedule === true && loadPulseSchedule(deps.dbFile).briefedDay !== localDay(now());
  if (result.post && (!blockedNow || morning)) {
    const { dms } = await deliverPulsePost(deps, result.post, result.seed ? { seed: result.seed } : undefined);
    if (morning) markMorningBriefPosted(deps.dbFile, now());
    const o = result.outcome;
    const ambient = Boolean(o && o.added.length + o.updated.length + o.resolved.length > 0);
    // A schedule-only overview doesn't start the check-in cooldown; anything else does.
    if (!morning || ambient) notePulsePosted(deps.dbFile, now());
    else updatePulseState(deps.dbFile, (s) => ({ ...s, introduced: true }));
    // The check-in covered a block starting within 15 min: no separate chat nudge, one notification.
    for (const n of markImminentBlocksCovered(deps.dbFile, now())) await notifySchedule(deps, n, dms);
  }
  return result;
}

export interface PulseHandle { stop: () => void; wake: () => void }

/** Checks now and every minute after, one pass at a time, plus `wake()` for event-driven passes
 * right after a `feedBrain` sprout finishes. Due schedule heads-ups are checked on every tick and
 * after every pass, never waiting on an in-flight pass. Returns `{ stop, wake }`. */
export function startPulse(deps: PulseLoopDeps): PulseHandle {
  const memo: PulseMemo = { lastTry: 0 };
  const ctl = new AbortController();
  const debounceMs = deps.wakeDebounceMs ?? WAKE_DEBOUNCE_MS;
  const minSpaceMs = deps.minWakeSpacingMs ?? MIN_WAKE_SPACING_MS;
  let running = false;
  let nudging = false;
  let pendingWake: WakeReason | undefined;
  let wakeTimer: ReturnType<typeof setTimeout> | undefined;
  let cooldownTimer: ReturnType<typeof setTimeout> | undefined;
  const now = (): Date => deps.now?.() ?? new Date();
  const scheduleCooldownCatchup = (res: PulseCheck): void => {
    if (typeof res !== "object" || res.postBlocked !== "cooldown" || !res.needsCatchup) return;
    const latest = loadPulseState(deps.dbFile).lastPostAt;
    const lastPostMs = latest ? Date.parse(latest) : Number.NaN;
    if (!Number.isFinite(lastPostMs)) return;
    const waitMs = Math.max(1_000, lastPostMs + PULSE_POST_COOLDOWN_MINUTES[res.level] * 60_000 - now().getTime() + 1_000);
    if (cooldownTimer) clearTimeout(cooldownTimer);
    cooldownTimer = setTimeout(() => {
      cooldownTimer = undefined;
      run("catchup");
    }, Math.min(waitMs, 24 * 60 * 60_000));
  };
  const nudges = (): void => {
    if (ctl.signal.aborted || nudging) return;
    nudging = true;
    runDueScheduleNudges(deps)
      .catch((err: unknown) => { if (!ctl.signal.aborted) console.error("bean: schedule heads-up failed", err); })
      .finally(() => { nudging = false; });
  };
  /** `reason` = a forced pass; absent = the heartbeat. */
  const run = (reason?: WakeReason): void => {
    if (ctl.signal.aborted) return;
    if (running) {
      // A feedBrain wake outranks a catch-up: it may run overnight.
      if (reason && pendingWake !== "feed-brain") pendingWake = reason;
      return;
    }
    running = true;
    runPulseIfDue(deps, memo, ctl.signal, reason ? { force: true, reason } : undefined)
      .then((res) => { if (!ctl.signal.aborted) scheduleCooldownCatchup(res); })
      .catch((err: unknown) => { if (!ctl.signal.aborted) console.error("bean: proactive pulse failed", err); })
      .finally(() => {
        running = false;
        nudges();
        if (pendingWake && !ctl.signal.aborted) {
          const next = pendingWake;
          pendingWake = undefined;
          wakeFor(next);
        }
      });
  };
  let timerReason: WakeReason | undefined;
  const wakeFor = (want: WakeReason): void => {
    if (ctl.signal.aborted) return;
    const reason = wakeTimer && timerReason === "feed-brain" ? "feed-brain" : want;
    timerReason = reason;
    const waitMs = memo.lastTry > 0
      ? Math.max(debounceMs, memo.lastTry + minSpaceMs - now().getTime())
      : debounceMs;
    if (wakeTimer) clearTimeout(wakeTimer);
    wakeTimer = setTimeout(() => {
      wakeTimer = undefined;
      run(reason);
    }, waitMs);
  };
  const tick = (): void => { nudges(); run(); };
  tick();
  const timer = setInterval(tick, CHECK_EVERY_MS);
  return {
    wake: () => wakeFor("feed-brain"),
    stop: () => {
      clearInterval(timer);
      if (wakeTimer) clearTimeout(wakeTimer);
      if (cooldownTimer) clearTimeout(cooldownTimer);
      ctl.abort();
    },
  };
}
