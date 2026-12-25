// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import type { ChatShortcutState } from "../src/channels.js";
import { focusComposer } from "../src/renderer/components/chat/focus-composer.js";
import { ChatShortcutRow } from "../src/renderer/components/settings/ChatShortcutRow.js";

// Open chat from anywhere (#1733): the Settings row, and who keeps the keyboard when chat comes up.
// jsdom's navigator.platform is empty, so these run as macOS.

afterEach(() => { for (const r of [...document.body.children]) act(() => render(null, r)); document.body.innerHTML = ""; });

describe("ChatShortcutRow", () => {
  let state: ChatShortcutState;
  const set = vi.fn(async (next: string | null) => (state = { choice: next, registered: next !== null }) as ChatShortcutState & { refused?: true });
  const record = vi.fn();
  let root: HTMLElement;
  const flush = (): Promise<void> => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  const mount = async (): Promise<void> => {
    (window as unknown as { bean: unknown }).bean = { getChatShortcut: async () => state, setChatShortcut: set, recordChatShortcut: record };
    root = document.createElement("div");
    document.body.append(root);
    act(() => render(h(ChatShortcutRow, null), root));
    await flush();
  };
  const buttons = (): HTMLButtonElement[] => [...root.querySelectorAll("button")];
  const on = (): string[] => buttons().filter((b) => b.getAttribute("aria-pressed") === "true").map((b) => b.textContent!);
  const click = async (i: number): Promise<void> => { act(() => { buttons()[i]!.focus(); buttons()[i]!.click(); }); await flush(); };
  const key = async (init: KeyboardEventInit): Promise<void> => {
    act(() => { buttons()[3]!.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init })); });
    await flush();
  };
  beforeEach(() => { state = { choice: null, registered: false }; set.mockClear(); record.mockClear(); });

  it("offers Off, the two presets and Custom…, and a pick applies at once", async () => {
    await mount();
    expect(buttons().map((b) => b.textContent)).toEqual(["Off", "⌥⇧Space", "⌃⌥⌘B", "Custom…"]);
    expect(on()).toEqual(["Off"]);
    await click(1);
    expect(set).toHaveBeenCalledWith("Alt+Shift+Space");
    expect(on()).toEqual(["⌥⇧Space"]);
  });

  it("records the next combination, passing over modifiers and refusing Shift alone", async () => {
    await mount();
    await click(3);
    expect(record.mock.calls).toEqual([[true]]);
    await key({ key: "Shift", code: "ShiftLeft", shiftKey: true });
    expect(root.querySelector('[role="alert"]')).toBeNull();
    await key({ key: "K", code: "KeyK", shiftKey: true });
    expect(root.querySelector('[role="alert"]')).not.toBeNull();
    expect(set).not.toHaveBeenCalled();
    await key({ key: "˚", code: "KeyK", altKey: true });
    expect(set).toHaveBeenCalledWith("Alt+K");
    expect(on()).toEqual(["⌥K"]);
  });

  it("Esc and leaving the field cancel, keeping the choice", async () => {
    state = { choice: "Alt+Shift+Space", registered: true };
    await mount();
    await click(3);
    await key({ key: "Escape", code: "Escape" });
    expect(record.mock.calls).toEqual([[true], [false]]);
    expect(on()).toEqual(["⌥⇧Space"]);
    await click(3);
    await act(async () => { buttons()[3]!.blur(); });
    expect(record.mock.calls.slice(2)).toEqual([[true], [false]]);
    expect(on()).toEqual(["⌥⇧Space"]);
    expect(set).not.toHaveBeenCalled();
  });

  it("says when a combination was refused, or the saved one isn't available", async () => {
    state = { choice: "Control+K", registered: false };
    await mount();
    expect(root.querySelector('[role="alert"]')!.textContent).toContain("⌃K isn't available");
    set.mockImplementationOnce(async () => ({ choice: "Control+K", registered: true, refused: true }));
    await click(1);
    expect(root.querySelector('[role="alert"]')!.textContent).toContain("⌥⇧Space couldn't be set up");
    expect(on()).toEqual(["⌃K"]);
  });
});

describe("focusComposer", () => {
  const show = (extra = "", attrs = ""): HTMLTextAreaElement => {
    document.body.innerHTML = `<div class="bean-chat" hidden><textarea class="bean-input--composer"></textarea></div>
      <div class="bean-chat"><textarea id="box" class="bean-input--composer" ${attrs}></textarea></div>${extra}`;
    return document.querySelector("#box")!;
  };
  it("goes to the shown chat's message box", () => {
    const box = show('<button id="other"></button>');
    document.querySelector<HTMLElement>("#other")!.focus();
    focusComposer();
    expect(document.activeElement).toBe(box);
  });
  it("stays put for a dialog, the terminal, the find bar and a read-only chat", () => {
    for (const cls of ["bean-memory-review", "bean-term", "bean-find"]) {
      show(`<div class="${cls}"><input id="other"></div>`);
      const other = document.querySelector<HTMLElement>("#other")!;
      other.focus();
      focusComposer();
      expect(document.activeElement, cls).toBe(other);
    }
    for (const ro of ["readonly", "disabled"]) {
      show("", ro);
      focusComposer();
      expect(document.activeElement, ro).toBe(document.body);
    }
  });
});
