// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import type { Routine } from "@bean/core";
import type { RoutineStateView } from "@bean/host";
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
      if (key === "openComponent") return async (kind: string, payload: unknown) => { opened.push([kind, payload]); };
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
afterEach(() => { for (const r of [...document.body.children]) act(() => render(null, r)); document.body.innerHTML = ""; opened.length = 0; deleted.length = 0; });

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

  it("Open in Dashboard ↗ and a run's time open the Dashboard on the sprout (and that run)", async () => {
    routines = [sprout()];
    states = { nightly: { history: [run(18, "ok")], running: false, runningCount: 0 } };
    const root = await mount("History");
    act(() => button(root, "Open in Dashboard ↗")!.click());
    act(() => root.querySelector<HTMLButtonElement>("button.bean-routines-history-time")!.click());
    expect(opened).toEqual([["dashboard", { routine: "nightly" }], ["dashboard", { routine: "nightly", startedAt: "2026-12-18T09:00:00.000Z" }]]);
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
    expect([...root.querySelectorAll(".bean-routines-setting-label")].map((l) => l.textContent)).toEqual(["Type", "Ends"]);
    expect(root.querySelector<HTMLInputElement>('input[aria-label="End date"]')!.disabled).toBe(true);
    expect(root.querySelector(".bean-routines-ends")!.textContent).toContain("Ended Jan 2");
    expect(root.querySelector(".bean-routines-ends")!.textContent).toContain("Restore turns it back on with no end date; Save sprout to keep it.");
    expect(button(root, "Restore")).toBeDefined();
  });
});
