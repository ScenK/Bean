// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import type { Routine } from "@bean/core";
import type { RoutineStateView } from "@bean/host";
import type { SproutsTarget } from "../src/channels.js";
import { RoutinesPanel } from "../src/renderer/components/routines/RoutinesPanel.js";

// History and Settings tabs (ticket 5). Generic, offline fixtures only.

const sprout = (extra: Partial<Routine> = {}): Routine => ({ name: "nightly", enabled: false, cron: "0 6 * * *", sinks: { note: true }, steps: [{ kind: "chat", id: "a", instruction: "go" }], ...extra });
const run = (day: number, status: "ok" | "failed" | "needs-attention"): RoutineStateView["history"][number] => ({
  id: `run-${day}`, startedAt: `2026-12-${String(day).padStart(2, "0")}T09:00:00.000Z`, finishedAt: `2026-12-${String(day).padStart(2, "0")}T09:04:12.000Z`,
  status, digest: `digest of the ${day}th`, steps: [],
});
let routines: Routine[] = [];
let states: Record<string, RoutineStateView> = {};
const opened: unknown[] = [];
const deleted: string[] = [];
const saved: Routine[] = [];
let push: (t: SproutsTarget) => void = () => {};
const stubBean = (): void => {
  const fixed: Record<string, unknown> = {
    routinesBuilds: [], listSkills: [], listProjects: [], getConfig: {}, destinationsList: [], todosList: [],
    routinesSinkRecipients: {}, handshake: { capabilities: [] }, coreStatus: { kind: "local" },
  };
  const own = { availableClis: async () => ["claude"], availableModels: async () => [] };
  (window as unknown as { bean: unknown }).bean = new Proxy(own, {
    get: (t, key: string) => {
      if (key in t) return t[key as keyof typeof t];
      if (key === "routinesList") return async () => routines;
      if (key === "routinesState") return async () => states;
      if (key === "openComponent") return async (kind: string, payload: unknown) => { opened.push([kind, payload]); };
      if (key === "routinesSave") return async (r: Routine) => { saved.push(r); routines = routines.map((x) => (x.name === r.name ? r : x)); };
      if (key === "onSproutsTarget") return (cb: (t: SproutsTarget) => void) => { push = cb; };
      if (key === "routinesDelete") return async (name: string) => { deleted.push(name); routines = []; };
      if (key.startsWith("on")) return () => () => {};
      return async () => fixed[key];
    },
  });
};
(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class { observe(): void {} disconnect(): void {} };
const flush = async (): Promise<void> => { for (let i = 0; i < 6; i++) await act(async () => { await Promise.resolve(); }); };
const mount = async (tab: string): Promise<HTMLElement> => {
  stubBean();
  const root = document.createElement("div");
  document.body.append(root);
  act(() => render(h(RoutinesPanel, null), root));
  await flush();
  act(() => root.querySelector<HTMLElement>(".bean-routines-row")!.click());
  await flush();
  act(() => [...root.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((t) => t.textContent === tab)!.click());
  await flush();
  return root;
};
const button = (root: HTMLElement, text: string): HTMLButtonElement | undefined =>
  [...root.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === text);
afterEach(() => { for (const r of [...document.body.children]) act(() => render(null, r)); document.body.innerHTML = ""; opened.length = 0; deleted.length = 0; saved.length = 0; });

describe("History tab", () => {
  it("shows every kept run newest first (not just 3), the newest open, with its status word and duration", async () => {
    routines = [sprout()];
    states = { nightly: { history: [run(18, "needs-attention"), run(17, "ok"), run(16, "ok"), run(15, "failed"), run(14, "ok")], running: false, runningCount: 0 } };
    const root = await mount("History");
    const entries = [...root.querySelectorAll<HTMLDetailsElement>(".bean-routines-history-entry")];
    expect(entries).toHaveLength(5);
    expect(entries.map((e) => e.querySelector(".bean-routines-history-status")!.textContent)).toEqual(["needs attention", "done", "done", "failed", "done"]);
    expect(entries.map((e) => e.open)).toEqual([true, false, false, false, false]);
    expect(entries[0]!.querySelector(".bean-routines-history-digest")!.textContent).toBe("digest of the 18th");
    expect(entries[0]!.textContent).toContain("4m 12s");
    expect(root.textContent).not.toContain("older run");
  });

  it("Open in Dashboard ↗ opens the newest run's work and a run's time its own; one without an id goes by its start", async () => {
    routines = [sprout()];
    states = { nightly: { history: [run(18, "ok"), { ...run(17, "ok"), id: undefined } as never], running: false, runningCount: 0 } };
    const root = await mount("History");
    act(() => button(root, "Open in Dashboard ↗")!.click());
    for (const time of root.querySelectorAll<HTMLButtonElement>("button.bean-routines-history-time")) act(() => time.click());
    const newest = ["dashboard", { run: { runId: "run-18" } }];
    expect(opened).toEqual([newest, newest, ["dashboard", { run: { routine: "nightly", startedAt: "2026-12-17T09:00:00.000Z" } }]]);
  });

  it("says so when there are no runs yet", async () => {
    routines = [sprout()];
    states = {};
    const root = await mount("History");
    expect(root.textContent).toContain("No runs yet. Its first run will show here with its digest.");
  });
});

describe("Settings tab", () => {
  it("Delete lives in Settings (not the Recipe tab) and keeps remove()'s confirm", async () => {
    routines = [sprout()];
    states = {};
    const root = await mount("Recipe");
    expect(button(root, "Delete sprout…")).toBeUndefined();
    act(() => [...root.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((t) => t.textContent === "Settings")!.click());
    expect(root.querySelector(".bean-routines-danger")!.textContent).toContain("Deletes ~/.bean/routines/nightly.json.");
    const confirms: string[] = [];
    window.confirm = (m?: string): boolean => { confirms.push(m ?? ""); return true; };
    await act(async () => { button(root, "Delete sprout…")!.click(); });
    await flush();
    expect(confirms).toEqual(['Delete sprout "nightly"?']);
    expect(deleted).toEqual(["nightly"]);
  });

  it("Listed under, Type and Ends are Settings rows; an ended sprout shows Restore with its note", async () => {
    routines = [sprout({ until: "2020-01-02" })];
    states = { nightly: { history: [], running: false, runningCount: 0, ended: { archived: false, text: "Ended Jan 2" } } };
    const root = await mount("Settings");
    expect([...root.querySelectorAll(".bean-routines-setting-label")].map((l) => l.textContent)).toEqual(["Group", "Type", "Signals it can set", "Ends"]);
    expect(root.querySelector<HTMLInputElement>('input[aria-label="End date"]')!.disabled).toBe(true);
    expect(root.querySelector(".bean-routines-ends")!.textContent).toContain("Ended Jan 2");
    expect(root.querySelector(".bean-routines-ends")!.textContent).toContain("Restore turns it back on with no end date; Save sprout to keep it.");
    expect(button(root, "Restore")).toBeDefined();
  });
});

describe("Signals it can set (#1669)", () => {
  const field = <T extends HTMLElement>(root: HTMLElement, label: string): T => root.querySelector<T>(`[aria-label="${label}"]`)!;
  const type = (el: HTMLInputElement | HTMLSelectElement, value: string, event: "input" | "change"): void => act(() => { el.value = value; el.dispatchEvent(new Event(event)); });
  const desc = (root: HTMLElement): HTMLTextAreaElement => root.querySelector<HTMLTextAreaElement>(".bean-routines-desc-text")!;

  it("declares a step's signal with values and a 24 h default, warns about another writer, and saves", async () => {
    routines = [sprout(), sprout({ name: "zeta", writes: [{ key: "quota", values: ["ok"], ttlMinutes: null, on: "step", stepId: "a" }] })];
    states = {};
    const root = await mount("Settings");
    act(() => button(root, "+ Add a signal…")!.click());
    expect(field<HTMLSelectElement>(root, "Signal 1 is set by").selectedOptions[0]!.textContent).toBe("step 1");
    expect(field<HTMLSelectElement>(root, "Signal 1 lasts").value).toBe("1440");
    type(field(root, "Signal 1 name"), "quota", "input");
    type(field(root, "Signal 1 values"), "ok, low,", "input");
    expect(field<HTMLInputElement>(root, "Signal 1 values").value).toBe("ok, low,"); // typing isn't rewritten
    expect(root.querySelector(".bean-routines-writes")!.textContent).toContain("Also set by zeta — the last one wins.");
    type(field(root, "Signal 1 lasts"), "null", "change");
    await act(async () => { button(root, "Save sprout")!.click(); });
    await flush();
    expect(saved[0]!.writes).toEqual([{ key: "quota", values: ["ok", "low"], ttlMinutes: null, on: "step", stepId: "a" }]);
  });

  it("a deep link adds the refused write to the open draft, keeps its edits, focuses how long it lasts and saves nothing", async () => {
    routines = [sprout()];
    states = {};
    const root = await mount("Recipe");
    act(() => { desc(root).value = "unsaved note"; desc(root).dispatchEvent(new Event("input")); });
    await act(async () => { push({ routine: "nightly", prefillWrite: { key: "quota", value: "low", sourceKind: "step", stepId: "a" } }); });
    await flush();
    expect(root.querySelector('[role="tab"][aria-selected="true"]')!.textContent).toBe("Settings");
    expect(desc(root).value).toBe("unsaved note");
    expect(field<HTMLInputElement>(root, "Signal 1 values").value).toBe("low");
    expect(document.activeElement).toBe(field(root, "Signal 1 lasts"));
    expect(saved).toEqual([]);
  });

  it("a deep link to another sprout asks before dropping unsaved edits", async () => {
    routines = [sprout(), sprout({ name: "zeta" })];
    states = {};
    const root = await mount("Recipe");
    act(() => { desc(root).value = "unsaved note"; desc(root).dispatchEvent(new Event("input")); });
    window.confirm = () => false;
    await act(async () => { push({ routine: "zeta", tab: "history" }); });
    await flush();
    expect(desc(root).value).toBe("unsaved note");
    window.confirm = () => true;
    await act(async () => { push({ routine: "zeta", tab: "history" }); });
    await flush();
    expect(root.querySelector(".bean-routines-name-text")!.textContent).toBe("zeta");
    expect(root.querySelector('[role="tab"][aria-selected="true"]')!.textContent).toBe("History");
  });

  it("broken wiring can still be switched off from the header, with unsaved edits kept", async () => {
    const broken = sprout({ enabled: true, requires: "oops" as unknown as Routine["requires"] });
    routines = [broken];
    states = { nightly: { history: [], running: false, runningCount: 0, coordinationProblems: [{ severity: "error", text: "requires must be a list" }] } };
    const root = await mount("Recipe");
    expect(root.querySelector('[data-section="!needs-fixing"]')!.textContent).toContain("requires must be a list");
    act(() => { desc(root).value = "unsaved note"; desc(root).dispatchEvent(new Event("input")); });
    await act(async () => { root.querySelector<HTMLButtonElement>('[role="switch"]')!.click(); });
    await flush();
    expect(saved).toEqual([{ ...broken, enabled: false }]);
    expect(desc(root).value).toBe("unsaved note");
  });
});
