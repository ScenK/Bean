import { guard as g, uuidGuard } from "./contract.js";

// What the person at a device looks at (#1975), so a push isn't sent for what is on their screen already. In memory
// only: never logged, saved or told to another shell.

/** What a shell says of itself, on its heartbeat or (this computer's own windows) from main. At most one of the two ids. */
export interface Attention { foreground: boolean; idleS: number; activeChatId?: string; activeReportId?: string }
/** `at` = when it came, on the monotonic clock. */
export interface AttentionSnapshot extends Attention { at: number }

/** Older than this, a snapshot says nothing any more. */
export const ATTENTION_STALE_MS = 30_000;
/** No input for this long = nobody is looking, whatever is on screen. */
export const VIEWING_IDLE_S = 120;

const attentionGuard = g.shape({
  foreground: g.bool, idleS: (v) => g.num(v) && (v as number) >= 0 && (v as number) <= 86_400,
  activeChatId: g.opt(uuidGuard), activeReportId: g.opt(uuidGuard),
});

/** undefined = missing or malformed. Unlisted fields (a heartbeat's own) are left out. */
export function parseAttention(v: unknown): Attention | undefined {
  if (!attentionGuard(v)) return undefined;
  const { foreground, idleS, activeChatId, activeReportId } = v as Attention;
  if (activeChatId !== undefined && activeReportId !== undefined) return undefined;
  return { foreground, idleS, ...(activeChatId !== undefined ? { activeChatId } : {}), ...(activeReportId !== undefined ? { activeReportId } : {}) };
}

/** Whether someone looks at that screen at `now`. */
export function isLooking(a: AttentionSnapshot | undefined, now: number): a is AttentionSnapshot {
  if (!a?.foreground) return false;
  const age = now - a.at;
  return age < ATTENTION_STALE_MS && a.idleS + age / 1000 < VIEWING_IDLE_S;
}
