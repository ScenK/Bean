import type { DeviceKind, ShellFeature } from "./contract.js";

/** A renderer client. Electron: its webContents id — only the app's adapter knows that. */
export type ClientId = number;
/** The core itself, running a turn in a chat no window has open (#1922). No window's id: those start at 1, remote shells' are negative. */
export const HOST_CLIENT: ClientId = 0;

/** What sent a message, taken once as the core admits it: the turn may run much later, in another device's window or in none. */
export interface TurnOrigin {
  readonly device: DeviceKind | undefined;
  readonly features: ReadonlySet<ShellFeature>;
  /** It didn't come from this computer's own windows. */
  readonly remote?: boolean;
}

/** The shell id of this computer's own chat windows. */
export const LOCAL_SHELL = "local";
/** The shell of a client or mount nobody has: it may reach no room. Never `undefined`, which a `??` would turn into LOCAL_SHELL. */
export const UNKNOWN_SHELL = "";

/** Marks what a mount in no chat holds. Chat ids are UUIDs, so none starts with it. */
export const NO_CHAT = "mount:";

const SCOPE = "room:";
/** What such a turn has in place of a chat window's mount. Mount ids are UUIDs, so a client can't name one. */
export const roomScope = (chatId: string): string => `${SCOPE}${chatId}`;
/** The chat of a `roomScope`; undefined for a mount. */
export const scopedChat = (k: string): string | undefined => (k.startsWith(SCOPE) ? k.slice(SCOPE.length) : undefined);

/** The desktop shell's native operations — dialogs, Finder, the browser, window sizing. The host
 * never imports Electron; the app implements this (`app/src/shell-ops.ts`) and injects it. */
export interface ShellOps {
  /** A folder picker over the client's window; undefined = cancelled. */
  pickFolder: (clientId: ClientId) => Promise<string | undefined>;
  /** An application (`.app`) picker starting in /Applications; undefined = cancelled. */
  pickApp: (clientId: ClientId) => Promise<string | undefined>;
  /** Shows the path in Finder. */
  reveal: (path: string) => void;
  /** Opens the path with its default app; rejects with the OS's error. */
  openPath: (path: string) => Promise<void>;
  openExternal: (url: string) => Promise<void>;
  /** Grows/shrinks the client's window to `height` (width kept), clamped to its display's work area. */
  fitHeight: (clientId: ClientId, height: number) => void;
}

/** A host push to one chat (mount): the shell adapter maps each kind to its channel and routes it
 * to the client that holds (or last held) the mount. */
export type MountPushKind = "delegate" | "live" | "plan";
export type HostPush = (mountId: string, kind: MountPushKind, payload: unknown) => void;
