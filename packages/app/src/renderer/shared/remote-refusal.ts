import { APP_CORE } from "../../channels.js";

// A remote core refusing an op it doesn't run (#1531): the core's own "<op> is not allowed over a
// remote attach" (an older core), or this shell's refusal from the live handshake (remote-core.ts).
const UNSUPPORTED = /is not allowed over a remote attach|isn't available on remote cores yet|needs a newer core/;

/** The message without Electron's "Error invoking remote method '…': Error: " wrapper. */
export const stripIpcPrefix = (err: unknown): string =>
  (err instanceof Error ? err.message : String(err)).replace(/^Error invoking remote method '[^']*': (Error: )?/, "");

export const isRemoteUnsupported = (err: unknown): boolean => UNSUPPORTED.test(stripIpcPrefix(err));

/** A refusal an update of the core can fix: the older core's own refusal, or this shell's "needs a newer
 * core" — not its "isn't available on remote cores yet" for a core that's as new as this shell. */
export const coreTooOld = (err: unknown): boolean => isRemoteUnsupported(err) && !stripIpcPrefix(err).includes("isn't available on remote cores yet");

/** What to tell the user about a feature the core doesn't run: update it when it's the older one. */
export const unsupportedCopy = (caps: { coreBehind: boolean; app?: boolean }): string =>
  (caps.coreBehind ? caps.app ? APP_CORE : "This core is too old for that — update it in About." : "That isn't available on remote cores yet.");

/** The connection dropped with the call already out (remote-core.ts `failPending`): it may have run on
 * the core, so a confirm card says "may have gone through" rather than offering the tap again (#1540). */
export const isConnectionLost = (err: unknown): boolean => /^Lost the connection to /.test(stripIpcPrefix(err));
