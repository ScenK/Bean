import { afterEach, expect, it, vi } from "vitest";

// The shell's shortcut key follows the machine the window runs on (#813, #1540): Ctrl on Windows, ⌘ on a Mac.
afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); });

const load = async (platform: string) => {
  vi.stubGlobal("navigator", { platform });
  return import("../src/renderer/shared/mod-key.js");
};

it("Windows: Ctrl is the shortcut key, ⌘ isn't", async () => {
  const { modKey, MOD_LABEL } = await load("Win32");
  expect(modKey({ metaKey: false, ctrlKey: true })).toBe(true);
  expect(modKey({ metaKey: true, ctrlKey: false })).toBe(false);
  expect(MOD_LABEL).toBe("Ctrl");
});

it("macOS: ⌘ is the shortcut key, Ctrl isn't", async () => {
  const { modKey } = await load("MacIntel");
  expect(modKey({ metaKey: true, ctrlKey: false })).toBe(true);
  expect(modKey({ metaKey: false, ctrlKey: true })).toBe(false);
});
