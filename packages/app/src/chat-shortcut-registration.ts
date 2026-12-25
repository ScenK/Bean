import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ChatShortcutResult, ChatShortcutState } from "./channels.js";
import { isChatShortcut } from "./chat-shortcut.js";

export function chatShortcutFile(userDataDir: string): string {
  return join(userDataDir, "chat-shortcut.json");
}

/** Missing, corrupt or not a usable combination on this platform = Off. */
export function loadChatShortcut(file: string, mac: boolean): string | null {
  try {
    const { shortcut } = JSON.parse(readFileSync(file, "utf8")) as { shortcut?: unknown };
    return isChatShortcut(shortcut, mac) ? shortcut : null;
  } catch {
    return null;
  }
}

export function saveChatShortcut(file: string, shortcut: string | null): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ shortcut }), "utf8");
}

/** The saved combination and the one held system-wide (#1733). Everything is synchronous, so two
 * changes can't interleave. */
export function createChatShortcut(deps: {
  file: string;
  mac: boolean;
  /** Electron's `globalShortcut`: false (or a throw) = this combination can't be held. */
  register: (accelerator: string) => boolean;
  unregister: (accelerator: string) => void;
}) {
  let choice = loadChatShortcut(deps.file, deps.mac);
  let held: string | null = null;
  /** Holds `next` instead of the current one, which stays held if `next` can't be. */
  const hold = (next: string | null): boolean => {
    if (next === held) return true;
    if (next !== null) {
      try { if (!deps.register(next)) return false; } catch { return false; }
    }
    if (held !== null) deps.unregister(held);
    held = next;
    return true;
  };
  const state = (): ChatShortcutState => ({ choice, registered: held !== null });
  return {
    state,
    /** Holds the saved choice: at launch, and once recording ends. */
    restore: (): void => { hold(choice); },
    /** Lets go: while Settings records (so pressing the current one records it) and on quit. */
    release: (): void => { hold(null); },
    set(next: unknown): ChatShortcutResult {
      if (next !== null && !isChatShortcut(next, deps.mac)) throw new Error("That isn't a combination Bean can use.");
      if (!hold(next)) {
        hold(choice);
        return { ...state(), refused: true };
      }
      try {
        saveChatShortcut(deps.file, next);
      } catch (err) {
        hold(null); // never keep an unsaved one, even if the old one can't come back
        hold(choice);
        throw err;
      }
      choice = next;
      return state();
    },
  };
}
