import { useEffect, useState } from "preact/hooks";
import { compareVersions } from "@bean/core/version";
import type { Capability, Handshake } from "@bean/host";
import { coreSupportsOp, SHELL_REMOTE_OPS } from "@bean/host/legacy-ops";
import type { CoreStatus } from "../../channels.js";
import { coreStatusKnown, coreStatusNow, onCoreStatusChange, useCoreStatus } from "./core-status.js";

// What the attached core's machine can do for this shell (#812), from its handshake — fetched per window
// on every attach seen by the status listener (#1531: a core updated mid-session answers with its new ops), the last one kept through a
// brief reconnect. A remote core never offers a host-bound control here (the remote adapter refuses every
// one: no pty, path opens or Terminal hand-off across machines); until a local core answers, it is
// assumed to have them all.
let handshake: Handshake | undefined;
let shellVersion: string | undefined;
/** Bumped per fetch: only the latest one's answer is kept. */
let seq = 0;
const subs = new Set<() => void>();
const notify = (): void => { for (const fn of subs) fn(); };
function fetchHandshake(): void {
  if (typeof window.bean.handshake !== "function") return;
  const mine = ++seq;
  window.bean.handshake().then((h) => {
    if (mine !== seq || !h) return;
    handshake = h;
    notify();
  }, () => {});
  if (shellVersion === undefined && typeof window.bean.getAppInfo === "function") {
    window.bean.getAppInfo().then((i) => { shellVersion = i?.version; notify(); }, () => {});
  }
}
/** Whether the last status was a usable core (local, or remote and attached). */
let usable = false;
let listening = false;
const onStatus = (s: CoreStatus): void => {
  const now = s.kind === "local" || (s.kind === "remote" && s.state === "attached");
  if (now && !usable) fetchHandshake(); // every (re)attach, seen per status — not per render
  usable = now;
};
/** Module-wide, once per window: a reconnect is caught even with no capability consumer mounted. */
function listen(): void {
  if (listening) return;
  listening = true;
  onCoreStatusChange(onStatus);
  if (coreStatusKnown()) onStatus(coreStatusNow());
}

const SHELL_OPS: ReadonlySet<string> = new Set(SHELL_REMOTE_OPS);

/** Whether the core runs a remote op: "unknown" until the status and its handshake are in. */
export type Support = "yes" | "no" | "unknown";

export interface Capabilities {
  has: (c: Capability) => boolean;
  /** Whether a remote op works here: a local core runs everything; a remote one what its handshake lists
   * (or the legacy v9 set) that this shell can also send. */
  support: (op: string) => Support;
  /** The core is an older build than this shell (an update in About may bring a missing op). */
  coreBehind: boolean;
  /** The core is Bean's Mac app on another Mac (#1977): it updates itself there, and keeps its Mac-only settings to itself. */
  app: boolean;
  /** The core machine's `process.platform`, once its handshake answered. */
  platform: string | undefined;
  /** The core machine's time zone, when its handshake says. */
  tz: string | undefined;
  /** Whether the core raises desktop notifications on this machine (a local core). */
  desktopNotify: boolean | undefined;
  /** Whether the core reads text files attached to a chat: a local core does, a remote one says so in its handshake. */
  textDocuments: Support;
  /** Whether a sprout can check a watch when it ends (`then` with `action: "check"`): a local core does, a remote one says so in its handshake. */
  handoffCheck: Support;
  /** Whether the core's work rows carry what the Desk needs: a local core's do, a remote one says so in its handshake. */
  workRows: Support;
  /** The remote core's host (`user@host`); undefined for a local core. */
  host: string | undefined;
}

/** `support(op)` for `core` from the last handshake — shared by the hook and `supportNow`. */
function supportFor(core: CoreStatus, op: string): Support {
  if (!coreStatusKnown()) return "unknown";
  if (core.kind === "none") return "no";
  if (!handshake) return "unknown";
  if (core.kind !== "remote") return "yes"; // the local core runs every core channel
  return coreSupportsOp(handshake, op, SHELL_OPS) ? "yes" : "no";
}

/** `support(op)` outside a component (the avatar's plain-DOM menu): what's known right now. */
export function supportNow(op: string): Support {
  listen();
  return supportFor(coreStatusNow(), op);
}

/** An optional feature the handshake announces; a local core has them all. */
function announced(core: CoreStatus, feature: "textDocuments" | "handoffCheck" | "workRows"): Support {
  const remote = core.kind === "remote";
  return !coreStatusKnown() || (remote && !handshake) ? "unknown" : !remote || handshake?.[feature] ? "yes" : "no";
}

export function useCapabilities(): Capabilities {
  const core = useCoreStatus();
  const [, rerender] = useState(0);
  useEffect(() => {
    const fn = (): void => rerender((n) => n + 1);
    subs.add(fn);
    return () => { subs.delete(fn); };
  }, []);
  useEffect(listen, []);
  const remote = core.kind === "remote";
  return {
    has: (c) => !remote && (handshake ? handshake.capabilities.includes(c) : core.kind === "local"),
    support: (op) => supportFor(core, op),
    coreBehind: remote && handshake !== undefined && shellVersion !== undefined && compareVersions(handshake.core, shellVersion) < 0,
    app: remote && handshake?.app === true,
    platform: handshake?.platform,
    tz: handshake?.tz,
    desktopNotify: handshake?.desktopNotify,
    textDocuments: announced(core, "textDocuments"),
    handoffCheck: announced(core, "handoffCheck"),
    workRows: announced(core, "workRows"),
    host: remote ? core.host : undefined,
  };
}

/** Copies a path to the clipboard — what a remote core's file paths get instead of an open. */
export const copyPath = (path: string): Promise<void> => navigator.clipboard.writeText(path);
