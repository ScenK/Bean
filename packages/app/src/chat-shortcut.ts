/** "Open chat from anywhere" (#1733): the key combination as an Electron accelerator. Node- and
 * Electron-free, shared by main (validation) and Settings (presets, recorder, labels). */
const modsFor = (mac: boolean): readonly string[] => (mac ? ["Control", "Alt", "Shift", "Command"] : ["Control", "Alt", "Shift"]);

export const chatShortcutPresets = (mac: boolean): readonly string[] =>
  (mac ? ["Alt+Shift+Space", "Control+Alt+Command+B"] : ["Control+Shift+Space", "Control+Alt+B"]);

/** `KeyboardEvent.code` → accelerator key. */
const KEYS: Record<string, string> = {
  Space: "Space", Tab: "Tab", Enter: "Return", Backspace: "Backspace", Delete: "Delete", Insert: "Insert",
  Home: "Home", End: "End", PageUp: "PageUp", PageDown: "PageDown",
  ArrowUp: "Up", ArrowDown: "Down", ArrowLeft: "Left", ArrowRight: "Right",
  Minus: "-", Equal: "=", BracketLeft: "[", BracketRight: "]", Backslash: "\\", Semicolon: ";",
  Quote: "'", Comma: ",", Period: ".", Slash: "/", Backquote: "`",
};
for (const c of "ABCDEFGHIJKLMNOPQRSTUVWXYZ") KEYS[`Key${c}`] = c;
for (let i = 0; i <= 9; i++) { KEYS[`Digit${i}`] = String(i); KEYS[`Numpad${i}`] = `num${i}`; }
for (let i = 1; i <= 24; i++) KEYS[`F${i}`] = `F${i}`;
const KEY_NAMES = new Set(Object.values(KEYS));

/** One main key, plus at least one modifier other than Shift, spelled as the recorder spells it. */
export function isChatShortcut(v: unknown, mac: boolean): v is string {
  if (typeof v !== "string") return false;
  const mods = v.split("+");
  const key = mods.pop()!;
  return KEY_NAMES.has(key) && mods.some((m) => m !== "Shift")
    && mods.join() === modsFor(mac).filter((m) => mods.includes(m)).join();
}

type Pressed = Pick<KeyboardEvent, "code" | "keyCode" | "ctrlKey" | "altKey" | "shiftKey" | "metaKey">;

/** The combination a keydown makes; undefined when it isn't one Bean can take. Reads `code`, not `key`:
 * Option changes `key` on macOS. */
export function chatShortcutOf(e: Pressed, mac: boolean): string | undefined {
  if (!mac && e.metaKey) return undefined; // the Windows key's combinations belong to the system
  // Windows registers a letter by its place in the layout (AZERTY's A), which only `keyCode` follows.
  // shortcut: punctuation is recorded by its US position, map those keyCodes too if a layout needs it.
  const key = !mac && e.keyCode >= 65 && e.keyCode <= 90 ? String.fromCharCode(e.keyCode) : KEYS[e.code];
  const held: Record<string, boolean> = { Control: e.ctrlKey, Alt: e.altKey, Shift: e.shiftKey, Command: e.metaKey };
  const v = [...modsFor(mac).filter((m) => held[m]), key].join("+");
  return key !== undefined && isChatShortcut(v, mac) ? v : undefined;
}

const MAC_GLYPHS: Record<string, string> = { Control: "⌃", Alt: "⌥", Shift: "⇧", Command: "⌘" };

/** "⌥⇧Space" on macOS, "Ctrl+Shift+Space" elsewhere. */
export const chatShortcutLabel = (v: string, mac: boolean): string =>
  (mac ? v.split("+").map((p) => MAC_GLYPHS[p] ?? p).join("") : v.replace("Control", "Ctrl"));
