import { useEffect, useRef, useState } from "preact/hooks";
import type { CoreStatus } from "../../channels.js";
import { useCapabilities } from "./capabilities.js";
import { coreOffline, coreStatusKnown, coreStatusNow, onCoreStatusChange, otherMachineText } from "./core-status.js";
import { isRemoteUnsupported, stripIpcPrefix, unsupportedCopy } from "./remote-refusal.js";

// A panel's core read (#1532): an empty message only on `ready` with nothing in it, an error with Retry
// instead of a fake empty list, the unsupported copy only when the core doesn't run the op.

export type CoreRead<T> =
  | { state: "loading" }
  | { state: "ready"; value: T }
  | { state: "error"; message: string; retry: () => void }
  | { state: "unsupported"; message: string };

const usable = (s: CoreStatus): boolean => s.kind === "local" || (s.kind === "remote" && s.state === "attached");

/** Runs `fn` each time the core becomes usable again after it wasn't (a remote reattach) — not on mount. */
export function useOnAttached(fn: () => void): void {
  const latest = useRef(fn);
  latest.current = fn;
  useEffect(() => {
    let was = coreStatusKnown() ? usable(coreStatusNow()) : undefined;
    return onCoreStatusChange((s) => {
      const now = usable(s);
      if (now && was === false) latest.current();
      was = now;
    });
  }, []);
}

/** What a panel says while its remote core is away; undefined while it's usable. */
export function coreAwayText(s: CoreStatus): string | undefined {
  if (s.kind !== "remote" || !coreOffline(s)) return undefined;
  return otherMachineText(s) ?? (s.state === "mismatch" ? s.message ?? `Can't use ${s.host} from this shell.` : `Reconnecting to ${s.host}…`);
}

/** Reads `op` through `read`: unsupported when the core doesn't run it (nothing sent), the last answer
 * kept through a reload and a reconnect, read again on every reattach and when `reload` is called. */
/** `reload` settles (never rejects) once its answer is in state — a write can await the fresh list.
 * `refreshing` is true while a read is out (a reattach included): a write built from the shown list waits. */
export function useCoreRead<T>(op: string, read: () => Promise<T>): CoreRead<T> & { reload: () => Promise<void>; refreshing: boolean } {
  const caps = useCapabilities();
  const support = caps.support(op);
  const [state, setState] = useState<CoreRead<T>>({ state: "loading" });
  const seq = useRef(0);
  const [out, setOut] = useState(0);
  const latest = useRef({ read, caps });
  latest.current = { read, caps };
  const reload = (): Promise<void> => {
    const mine = ++seq.current;
    setOut((n) => n + 1);
    setState((s) => (s.state === "ready" ? s : { state: "loading" }));
    return latest.current.read().then((value) => {
      setOut((n) => n - 1);
      if (mine === seq.current) setState({ state: "ready", value });
    }, (err: unknown) => {
      setOut((n) => n - 1);
      if (mine !== seq.current) return;
      setState(isRemoteUnsupported(err)
        ? { state: "unsupported", message: unsupportedCopy(latest.current.caps) }
        : { state: "error", message: stripIpcPrefix(err), retry: () => { void reload(); } });
    });
  };
  useEffect(() => { if (support !== "no") void reload(); }, [support === "no"]);
  useOnAttached(() => { if (latest.current.caps.support(op) !== "no") void reload(); });
  if (support === "no") return { state: "unsupported", message: unsupportedCopy(caps), reload, refreshing: false };
  return { ...state, reload, refreshing: out > 0 };
}
