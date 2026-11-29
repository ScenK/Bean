import {
  PULSE_CADENCE_MINUTES, PULSE_POST_COOLDOWN_MINUTES, homePostBody, insertHomePost, isQuietHours, loadPulseState, notePulsePosted,
  outboxErrorLine, postTurnKey, type OutboxMessage, type Proactivity, type PulseResult,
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
  /** A post landed: the host recounts the avatar's Home bubble. */
  onHomePost: () => void;
  /** Config `homeDiscordDm` / `homeTeamsDm`, read per delivery. */
  homeDms: () => { discord: boolean; teams: boolean };
  /** core `sinkRecipients`: which owner DMs are reachable (0 / absent = not). */
  reach: () => Promise<{ discord?: number; teams?: number }>;
  enqueue: (msg: Omit<OutboxMessage, "id" | "createdAt">) => Promise<string>;
}

/** Bean's check-in as a Home post (`kind: "pulse"`) and its owner-DM copies: no `Sprout:` title, the
 * same `post:<id>` main-log key as the drain, logged as Bean's turn on either path. Returns the post id. */
export async function deliverPulsePost(d: PulseDelivery, text: string): Promise<string> {
  const id = insertHomePost(d.dbFile, { sprout: d.name(), body: text, kind: "pulse" });
  d.onHomePost();
  const dms = d.homeDms();
  const phone = (["discord", "teams"] as const).filter((t) => dms[t]);
  const reach = phone.length > 0 ? await d.reach() : {};
  for (const transport of phone) {
    // Unreachable (no owner set / owner's chat unknown) = nothing enqueued, never a retry pile.
    if (!reach[transport]) continue;
    try {
      await d.enqueue({ transport, body: homePostBody(text), context: true, mainTurnKey: postTurnKey(id), kind: "pulse" });
    } catch (err) {
      // One DM failing must not cost the other its copy; Home already has the post.
      console.error(`bean: pulse DM copy enqueue failed (${transport}):`, outboxErrorLine(err));
    }
  }
  return id;
}

export interface PulseLoopDeps extends PulseDelivery {
  /** The scheduler lease (and no core update in progress): a host without it runs nothing. */
  canRun: () => boolean;
  /** The Settings dial, read per check; unreadable = off. */
  proactivity: () => Promise<Proactivity>;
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

/** Runs a pass when one is due (or forced by a `feedBrain` sprout finishing) and delivers what it
 * says. `memo.lastFail` spaces a failing pass out so retries and event wakes never tight-loop. */
export async function runPulseIfDue(
  deps: PulseLoopDeps,
  memo: PulseMemo,
  signal: AbortSignal,
  opts?: { force?: boolean },
): Promise<PulseCheck> {
  const now = (): Date => deps.now?.() ?? new Date();
  if (!deps.canRun()) return "standby";
  const dial = await deps.proactivity();
  if (dial === "off") return "off";
  // No pass overnight: nothing could be posted, and a step-down notice would be lost with it.
  if (isQuietHours(now())) return "quiet-hours";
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
  if (result.post && !blockedNow) {
    await deliverPulsePost(deps, result.post);
    notePulsePosted(deps.dbFile, now());
  }
  return result;
}

export interface PulseHandle { stop: () => void; wake: () => void }

/** Checks now and every minute after, one pass at a time, plus `wake()` for event-driven passes
 * right after a `feedBrain` sprout finishes. Returns `{ stop, wake }`. */
export function startPulse(deps: PulseLoopDeps): PulseHandle {
  const memo: PulseMemo = { lastTry: 0 };
  const ctl = new AbortController();
  const debounceMs = deps.wakeDebounceMs ?? WAKE_DEBOUNCE_MS;
  const minSpaceMs = deps.minWakeSpacingMs ?? MIN_WAKE_SPACING_MS;
  let running = false;
  let pendingWake = false;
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
      run(true);
    }, Math.min(waitMs, 24 * 60 * 60_000));
  };
  const run = (force: boolean): void => {
    if (ctl.signal.aborted) return;
    if (running) {
      if (force) pendingWake = true;
      return;
    }
    running = true;
    runPulseIfDue(deps, memo, ctl.signal, force ? { force: true } : undefined)
      .then((res) => { if (!ctl.signal.aborted) scheduleCooldownCatchup(res); })
      .catch((err: unknown) => { if (!ctl.signal.aborted) console.error("bean: proactive pulse failed", err); })
      .finally(() => {
        running = false;
        if (pendingWake && !ctl.signal.aborted) {
          pendingWake = false;
          wake();
        }
      });
  };
  const wake = (): void => {
    if (ctl.signal.aborted) return;
    const waitMs = memo.lastTry > 0
      ? Math.max(debounceMs, memo.lastTry + minSpaceMs - now().getTime())
      : debounceMs;
    if (wakeTimer) clearTimeout(wakeTimer);
    wakeTimer = setTimeout(() => {
      wakeTimer = undefined;
      run(true);
    }, waitMs);
  };
  run(false);
  const timer = setInterval(() => run(false), CHECK_EVERY_MS);
  return {
    wake,
    stop: () => {
      clearInterval(timer);
      if (wakeTimer) clearTimeout(wakeTimer);
      if (cooldownTimer) clearTimeout(cooldownTimer);
      ctl.abort();
    },
  };
}
