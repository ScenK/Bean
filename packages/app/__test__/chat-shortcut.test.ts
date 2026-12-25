import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chatShortcutLabel, chatShortcutOf, chatShortcutPresets, isChatShortcut } from "../src/chat-shortcut.js";
import { chatShortcutFile, createChatShortcut, loadChatShortcut, saveChatShortcut } from "../src/chat-shortcut-registration.js";

// Open chat from anywhere (#1733).

const press = (code: string, mods = "", keyCode = 0) => ({
  code, keyCode, ctrlKey: mods.includes("c"), altKey: mods.includes("a"), shiftKey: mods.includes("s"), metaKey: mods.includes("m"),
});

describe("combinations", () => {
  it("records keys as accelerators, by position on macOS and by layout letter on Windows", () => {
    expect(chatShortcutOf(press("Space", "as"), true)).toBe("Alt+Shift+Space");
    expect(chatShortcutOf(press("KeyB", "mac"), true)).toBe("Control+Alt+Command+B");
    expect(chatShortcutOf(press("Space", "cs"), false)).toBe("Control+Shift+Space");
    expect(chatShortcutOf(press("ArrowUp", "c"), false)).toBe("Control+Up");
    expect(chatShortcutOf(press("KeyQ", "ca", 65), false)).toBe("Control+Alt+A"); // AZERTY's A
  });

  it("refuses a modifier alone, Shift alone, a bare key, an unknown key and the Windows key", () => {
    expect(chatShortcutOf(press("AltLeft", "a"), true)).toBeUndefined();
    expect(chatShortcutOf(press("KeyA", "s"), true)).toBeUndefined();
    expect(chatShortcutOf(press("KeyA"), true)).toBeUndefined();
    expect(chatShortcutOf(press("AudioVolumeUp", "c"), true)).toBeUndefined();
    expect(chatShortcutOf(press("KeyB", "cm", 66), false)).toBeUndefined();
  });

  it("validates what main is handed", () => {
    for (const mac of [true, false]) for (const p of chatShortcutPresets(mac)) expect(isChatShortcut(p, mac), p).toBe(true);
    for (const bad of [null, 3, "", "B", "Shift+B", "Alt+", "Alt+Alt+B", "Shift+Alt+B", "Alt+Nope", "Alt+B+C"]) expect(isChatShortcut(bad, true), String(bad)).toBe(false);
    expect(isChatShortcut("Command+B", false)).toBe(false);
  });

  it("labels them the platform's way", () => {
    expect(chatShortcutPresets(true).map((p) => chatShortcutLabel(p, true))).toEqual(["⌥⇧Space", "⌃⌥⌘B"]);
    expect(chatShortcutPresets(false).map((p) => chatShortcutLabel(p, false))).toEqual(["Ctrl+Shift+Space", "Ctrl+Alt+B"]);
  });
});

describe("store and registration", () => {
  let dir: string;
  let file: string;
  let held: string[];
  let taken: Set<string>;
  const create = () => createChatShortcut({
    file, mac: true,
    register: (a) => { if (taken.has(a)) return false; held.push(a); return true; },
    unregister: (a) => { held = held.filter((x) => x !== a); },
  });
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "bean-shortcut-")); file = chatShortcutFile(dir); held = []; taken = new Set(); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it("round-trips; a missing, corrupt or invalid file is Off", () => {
    expect(loadChatShortcut(file, true)).toBeNull();
    saveChatShortcut(file, "Alt+Shift+Space");
    expect(loadChatShortcut(file, true)).toBe("Alt+Shift+Space");
    for (const bad of ["{nope", "null", '{"shortcut":"Shift+A"}', '{"shortcut":7}']) {
      writeFileSync(file, bad);
      expect(loadChatShortcut(file, true), bad).toBeNull();
    }
  });

  it("sets, changes and turns off, and the next launch holds the saved one", () => {
    const s = create();
    s.restore();
    expect(held).toEqual([]);
    expect(s.set("Alt+Shift+Space")).toEqual({ choice: "Alt+Shift+Space", registered: true });
    s.set("Control+K");
    expect(held).toEqual(["Control+K"]);
    held = [];
    const next = create();
    next.restore();
    expect(held).toEqual(["Control+K"]);
    expect(next.set(null)).toEqual({ choice: null, registered: false });
    expect(held).toEqual([]);
    expect(loadChatShortcut(file, true)).toBeNull();
  });

  it("a refused change keeps the old one held and saved, also when it ends a recording", () => {
    const s = create();
    s.set("Alt+Shift+Space");
    taken.add("Control+K");
    expect(s.set("Control+K")).toEqual({ choice: "Alt+Shift+Space", registered: true, refused: true });
    s.release();
    expect(held).toEqual([]);
    expect(s.set("Control+K").refused).toBe(true);
    expect(held).toEqual(["Alt+Shift+Space"]);
    expect(loadChatShortcut(file, true)).toBe("Alt+Shift+Space");
    expect(() => s.set("Shift+K")).toThrow();
  });

  it("a failed save keeps the old one", () => {
    const s = create();
    s.set("Alt+Shift+Space");
    rmSync(file);
    mkdirSync(file); // writing now fails
    expect(() => s.set("Control+K")).toThrow();
    expect(held).toEqual(["Alt+Shift+Space"]);
    expect(s.state()).toEqual({ choice: "Alt+Shift+Space", registered: true });
  });

  it("a launch that can't register it keeps the choice and says so", () => {
    saveChatShortcut(file, "Control+K");
    taken.add("Control+K");
    const s = create();
    s.restore();
    expect(s.state()).toEqual({ choice: "Control+K", registered: false });
    expect(existsSync(file)).toBe(true);
  });

  it("recording lets go and a cancel takes it back, however often it's told", () => {
    const s = create();
    s.set("Control+K");
    s.release();
    s.release();
    expect(held).toEqual([]);
    s.restore();
    s.restore();
    expect(held).toEqual(["Control+K"]);
  });
});
