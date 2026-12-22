// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import type { Routine } from "@bean/core";
import { RoutinesPanel } from "../src/renderer/components/routines/RoutinesPanel.js";

// The sprout page shell (ticket 1): header tabs, and the save bar with Discard / Cancel.
// Generic, offline fixtures only.

const sprout = (name: string, extra: Partial<Routine> = {}): Routine => ({
  name, enabled: false, cron: "0 8 * * *", sinks: { note: true }, steps: [{ kind: "chat", id: "a", instruction: "go" }], ...extra,
});
let routines: Routine[] = [];
let states: Record<string, unknown> = {};
const saves: Routine[] = [];
const stubBean = (): void => {
  const fixed: Record<string, unknown> = {
    routinesBuilds: [], listSkills: [], listProjects: [], getConfig: {}, destinationsList: [], todosList: [],
    routinesSinkRecipients: {}, handshake: { capabilities: [] },
  };
  const own = { availableClis: async () => ["claude"], availableModels: async () => [] };
  (window as unknown as { bean: unknown }).bean = new Proxy(own, {
    get: (t, key: string) => {
      if (key in t) return t[key as keyof typeof t];
      if (key === "routinesList") return async () => routines;
      if (key === "routinesState") return async () => states;
      if (key === "routinesSave") return async (r: Routine) => { saves.push(r); routines = [...routines.filter((x) => x.name !== r.name), r]; };
      if (key.startsWith("on")) return () => () => {};
      return async () => fixed[key];
    },
  });
};
(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class { observe(): void {} disconnect(): void {} };
const flush = async (): Promise<void> => { for (let i = 0; i < 5; i++) await act(async () => { await Promise.resolve(); }); };
const mount = async (): Promise<HTMLElement> => {
  stubBean();
  const root = document.createElement("div");
  document.body.append(root);
  act(() => render(h(RoutinesPanel, null), root));
  await flush();
  return root;
};
const openRow = async (root: HTMLElement, name: string): Promise<void> => {
  act(() => [...root.querySelectorAll<HTMLElement>(".bean-routines-row")].find((r) => r.querySelector(".bean-skills-row-name")?.textContent === name)!.click());
  await flush();
};
const tabs = (root: HTMLElement): string[] => [...root.querySelectorAll<HTMLElement>('[role="tab"]')].map((t) => t.textContent ?? "");
const button = (root: HTMLElement, text: string): HTMLButtonElement | undefined =>
  [...root.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === text);
const editDescription = async (root: HTMLElement, text: string): Promise<void> => {
  const desc = root.querySelector<HTMLTextAreaElement>(".bean-routines-desc-text")!;
  act(() => { desc.value = text; desc.dispatchEvent(new Event("input")); });
  await flush();
};
afterEach(() => { for (const r of [...document.body.children]) act(() => render(null, r)); document.body.innerHTML = ""; saves.length = 0; states = {}; });

describe("sprout page tabs", () => {
  it("a saved sprout shows Recipe · History · Settings; Queue only when it's todo-driven", async () => {
    routines = [sprout("plain"), sprout("queued", { todoDriven: true })];
    const root = await mount();
    await openRow(root, "plain");
    expect(tabs(root)).toEqual(["Recipe", "History", "Settings"]);
    await openRow(root, "queued");
    expect(tabs(root)).toEqual(["Recipe", "Queue", "History", "Settings"]);
  });

  it("Check now's result shows once, not also in the status line and the Recipe tab", async () => {
    routines = [sprout("feed", { enabled: true, cron: undefined, todoDriven: true, watch: { kind: "feed", url: "https://x.test/f" } })];
    const root = await mount();
    (window as unknown as { bean: Record<string, unknown> }).bean.routinesCheckNow = async () => ({ newItems: 1 });
    await openRow(root, "feed");
    await act(async () => { root.querySelector<HTMLButtonElement>(".bean-routines-run")!.click(); });
    await flush();
    expect(root.querySelector(".bean-routines-banner--notice")!.textContent).toBe("Last manual check: 1 new");
    expect(root.textContent!.match(/1 new/g)).toHaveLength(1);
    expect(root.querySelector(".bean-routines-run-note")!.textContent).toBe("checks the watch now");
    expect(root.textContent).not.toContain("nothing new"); // the empty queue never contradicts it
  });

  it("a new sprout gets Recipe and Settings only", async () => {
    routines = [];
    const root = await mount();
    act(() => button(root, "Blank")!.click());
    await flush();
    expect(root.querySelector(".bean-routines-name-input")).not.toBeNull();
    expect(tabs(root)).toEqual(["Recipe", "Settings"]);
  });

  it("is a real tablist: arrow keys move the selection, and another sprout opens on Recipe", async () => {
    routines = [sprout("one"), sprout("two")];
    const root = await mount();
    await openRow(root, "one");
    const list = root.querySelector<HTMLElement>('[role="tablist"]')!;
    act(() => { list.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })); });
    await flush();
    const selected = (): string => root.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')!.textContent!;
    expect(selected()).toBe("History");
    expect(root.querySelector('[role="tabpanel"]')!.getAttribute("aria-labelledby")).toBe("bean-routines-tab-history");
    act(() => { list.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })); });
    act(() => { list.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })); });
    await flush();
    expect(selected()).toBe("Settings");
    await openRow(root, "two");
    expect(selected()).toBe("Recipe");
  });

  it("Restore on an archived row opens its Settings tab, where Ends is, with the draft back on", async () => {
    routines = [sprout("old", { until: "2020-01-02" })];
    states = { old: { history: [], running: false, runningCount: 0, ended: { archived: true, text: "Ended Jan 2" } } };
    const root = await mount();
    act(() => root.querySelector<HTMLButtonElement>('.bean-routines-section[data-section="!archived"] button')!.click()); // unfold Archived
    await flush();
    act(() => button(root, "Restore")!.click());
    await flush();
    expect(root.querySelector('[role="tab"][aria-selected="true"]')!.textContent).toBe("Settings");
    expect(root.querySelector<HTMLInputElement>('input[aria-label="End date"]')!.value).toBe("");
    expect(root.querySelector(".bean-routines-savebar")!.textContent).toContain("Unsaved changes");
  });
});

describe("sprout page save bar", () => {
  it("is hidden while the draft matches the saved sprout and shows once it differs", async () => {
    routines = [sprout("plain")];
    const root = await mount();
    await openRow(root, "plain");
    expect(root.querySelector(".bean-routines-savebar")).toBeNull();
    await editDescription(root, "something new");
    expect(root.querySelector(".bean-routines-savebar")!.textContent).toContain("Unsaved changes");
    expect(button(root, "Save sprout")).toBeDefined();
  });

  it("Discard puts the draft back to the saved sprout and hides the bar, without saving", async () => {
    routines = [sprout("plain", { description: "the saved one" })];
    const root = await mount();
    await openRow(root, "plain");
    await editDescription(root, "an edit to throw away");
    act(() => button(root, "Discard")!.click());
    await flush();
    expect(root.querySelector<HTMLTextAreaElement>(".bean-routines-desc-text")!.value).toBe("the saved one");
    expect(root.querySelector(".bean-routines-savebar")).toBeNull();
    expect(saves).toEqual([]);
  });

  it("Save sprout saves the draft, shows Saved ✓, then the clean bar goes away", async () => {
    routines = [sprout("plain")];
    const root = await mount();
    await openRow(root, "plain");
    await editDescription(root, "kept");
    await act(async () => { button(root, "Save sprout")!.click(); });
    await flush();
    expect(saves.at(-1)).toMatchObject({ name: "plain", description: "kept" });
    expect(root.querySelector(".bean-routines-savebar")!.textContent).toBe("Saved ✓");
    await act(async () => { await new Promise((r) => setTimeout(r, 2100)); });
    expect(root.querySelector(".bean-routines-savebar")).toBeNull();
  });

  it("a new sprout's bar says Cancel, which leaves creating", async () => {
    routines = [];
    const root = await mount();
    act(() => button(root, "Blank")!.click());
    await flush();
    expect(root.querySelector(".bean-routines-savebar")).not.toBeNull();
    act(() => button(root, "Cancel")!.click());
    await flush();
    expect(root.querySelector(".bean-routines-name-input")).toBeNull();
    expect(root.querySelector(".bean-routines-savebar")).toBeNull();
  });
});
