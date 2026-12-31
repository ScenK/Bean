import { useEffect, useState } from "preact/hooks";
import type { CoreStatus } from "../../channels.js";

// The shell's attachment state (#811), shared by every component in a window: pulled once, then pushed.
// The preload's bridges can't unsubscribe, so one listener per window feeds every hook.
let current: CoreStatus = { kind: "local" };
/** False until the first real status lands (#1531): before it, `current` is only a placeholder. */
let known = false;
const subs = new Set<(s: CoreStatus) => void>();
let started = false;
const set = (s: CoreStatus | undefined): void => {
  if (typeof s !== "object" || s === null) return; // a window with no answer stays as it was
  current = s;
  known = true;
  for (const fn of subs) fn(s);
};
function start(): void {
  if (started) return;
  started = true;
  window.bean?.onCoreStatus?.(set);
  window.bean?.coreStatus?.().then(set, () => {});
}

/** Every status as it lands, batched renders or not (#1531: capabilities re-read the handshake per attach).
 * Returns the unsubscribe. */
export function onCoreStatusChange(fn: (s: CoreStatus) => void): () => void {
  subs.add(fn);
  start();
  return () => { subs.delete(fn); };
}

export function useCoreStatus(): CoreStatus {
  const [s, setS] = useState(current);
  useEffect(() => {
    start();
    setS(current);
    subs.add(setS);
    return () => { subs.delete(setS); };
  }, []);
  return s;
}

/** Whether a real status has landed yet (the initial `local` is a placeholder until then). */
export const coreStatusKnown = (): boolean => known;

/** The latest status, read synchronously (a hook's copy lags until its next render). */
export const coreStatusNow = (): CoreStatus => current;

/** A remote core that can't take a turn right now: the composer is read-only. */
export const coreOffline = (s: CoreStatus): boolean => s.kind === "remote" && s.state !== "attached";

/** What to call the computer the core runs on. */
export const coreNameOf = (s: CoreStatus): string => (s.kind === "remote" ? s.host : "this Mac");
