// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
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
let attention: unknown;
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
      if (key === "routinesState") return async () => ({ ...states }); // a new object each read, as over IPC
      if (key === "deviceAttention") return (shown: unknown) => { attention = shown; };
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
    expect(entries[0]!.querySelector(".bean-dash-digest-body")!.textContent!.trim()).toBe("digest of the 18th");
    expect(entries[0]!.textContent).toContain("4m 12s");
    expect(root.textContent).not.toContain("older run");
  });

  const entries = (root: HTMLElement): HTMLDetailsElement[] => [...root.querySelectorAll<HTMLDetailsElement>(".bean-routines-history-entry")];
  const link = async (t: SproutsTarget): Promise<void> => { await act(async () => push(t)); await flush(); };

  it("a run opens in place, and its Open in Dashboard ↗ goes to its work; one without an id goes by its start", async () => {
    routines = [sprout()];
    states = { nightly: { history: [run(18, "ok"), { ...run(17, "ok"), id: undefined } as never], running: false, runningCount: 0 } };
    const root = await mount("History");
    act(() => entries(root)[1]!.querySelector("summary")!.click());
    expect(entries(root).map((e) => e.open)).toEqual([true, true]);
    for (const b of [...root.querySelectorAll<HTMLButtonElement>("button")].filter((x) => x.textContent === "Open in Dashboard ↗")) act(() => b.click());
    expect(opened).toEqual([["dashboard", { run: { runId: "run-18" } }], ["dashboard", { run: { routine: "nightly", startedAt: "2026-12-17T09:00:00.000Z" } }]]);
    act(() => entries(root)[0]!.querySelector("summary")!.click());
    expect(entries(root).map((e) => e.open)).toEqual([false, true]);
  });

  it("a run cut off before any step is failed, with its digest and no card; the tab says when the next one is", async () => {
    routines = [sprout()];
    states = { nightly: { history: [run(18, "failed")], running: false, runningCount: 0 } };
    const root = await mount("History");
    expect(entries(root)[0]!.className).toContain("--failed");
    expect(entries(root)[0]!.textContent).toContain("digest of the 18th");
    expect(root.querySelector(".bean-dash-card")).toBeNull();
    expect(root.querySelector(".bean-routines-history")!.textContent).toContain("on demand — runs only when you start it");
  });

  it("a link to a run opens its sprout's History on that run alone, and says when it has no work (#1797)", async () => {
    routines = [sprout(), sprout({ name: "zeta" })];
    states = { nightly: { history: [], running: false, runningCount: 0 }, zeta: { history: [run(18, "ok"), run(17, "ok")], running: false, runningCount: 0 } };
    const root = await mount("Recipe");
    await link({ run: { runId: "run-17" }, noWork: true });
    expect(root.querySelector(".bean-routines-name-text")!.textContent).toBe("zeta");
    expect(root.querySelector('[role="tab"][aria-selected="true"]')!.textContent).toBe("History");
    expect(entries(root).map((e) => e.open)).toEqual([false, true]);
    expect(entries(root)[1]!.textContent).toContain("This run has no work.");
    // Already on that tab: the next link opens its run too, without the claim.
    await link({ run: { routine: "zeta", startedAt: "2026-12-18T09:00:00.000Z" } });
    expect(entries(root).map((e) => e.open)).toEqual([true, true]);
    expect(root.textContent).not.toContain("This run has no work.");
    expect(attention).toEqual({ activeReportId: "run-18" });
    // Back to one still open: that is the report being read (#1975).
    await link({ run: { runId: "run-17" } });
    expect(entries(root).map((e) => e.open)).toEqual([true, true]);
    expect(attention).toEqual({ activeReportId: "run-17" });
  });

  it("a link waits two polls for a run that isn't recorded yet, then says it's gone; the owner going elsewhere ends the wait", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const poll = async (): Promise<void> => { await act(async () => { vi.advanceTimersByTime(5000); }); await flush(); };
      const set = (history: RoutineStateView["history"]): void => { states = { nightly: { history, running: false, runningCount: 0 }, zeta: { history: [], running: false, runningCount: 0 } }; };
      routines = [sprout(), sprout({ name: "zeta" })];
      set([run(17, "ok")]);
      const root = await mount("History");
      await link({ run: { runId: "run-18" } });
      expect(root.textContent).not.toContain("isn't in the history");
      set([run(18, "ok"), run(17, "ok")]);
      await poll();
      expect(entries(root).map((e) => e.open)).toEqual([true, true]);

      await link({ run: { runId: "pruned" } });
      await poll();
      await poll();
      expect(root.querySelector('[role="alert"]')!.textContent).toBe("That run isn't in the history anymore.");

      await link({ run: { runId: "run-19" } });
      act(() => [...root.querySelectorAll<HTMLElement>(".bean-routines-row")].find((r) => r.textContent!.includes("zeta"))!.click());
      await flush();
      set([run(19, "ok")]);
      await poll();
      expect(root.querySelector(".bean-routines-name-text")!.textContent).toBe("zeta");
    } finally { vi.useRealTimers(); }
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
