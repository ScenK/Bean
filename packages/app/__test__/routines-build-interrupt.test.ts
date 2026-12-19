// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";

// #1536: a cancelled build's pane stays until the core's list confirms it's gone; a running build
// that vanishes with no routine (the core restarted) says so instead of silently disappearing.

(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class { observe(): void {} disconnect(): void {} };
const flush = async (): Promise<void> => { for (let i = 0; i < 6; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
const brief = { name: "nightly", trigger: "watch", source: "x", steps: [], sinks: { note: true } };
const building = { name: "nightly", brief, status: "building", stage: "command", startedAt: new Date().toISOString() };

const setup = async (answers: Record<string, unknown>): Promise<HTMLElement> => {
  const own = { availableClis: async () => [], availableModels: async () => [] };
  const base: Record<string, unknown> = {
    coreStatus: { kind: "local" }, handshake: { contract: 9, core: "1.0.0", platform: "darwin", capabilities: [] },
    routinesList: [], routinesState: {}, listSkills: [], listProjects: [], getConfig: {}, destinationsList: [], routinesSinkRecipients: {}, todosList: [],
    ...answers,
  };
  (window as unknown as { bean: unknown }).bean = new Proxy(own, {
    get: (t, key: string) => {
      if (key in t) return t[key as keyof typeof t];
      const a = base[key];
      if (typeof a === "function") return a;
      if (key.startsWith("on")) return () => () => {};
      return async () => a;
    },
  });
  vi.resetModules();
  const { RoutinesPanel } = await import("../src/renderer/components/routines/RoutinesPanel.js");
  const root = document.createElement("div");
  document.body.append(root);
  act(() => render(h(RoutinesPanel, null), root));
  await flush();
  act(() => root.querySelector<HTMLElement>(".bean-routines-row--build:not(.bean-skills-row--selected)")?.click());
  await flush();
  return root;
};
afterEach(() => { for (const r of [...document.body.children]) act(() => render(null, r)); document.body.innerHTML = ""; });

describe("RoutinesPanel build pane", () => {
  it("Cancel build keeps the pane until the list no longer has the build, without an interrupted notice", async () => {
    let builds: unknown[] = [building];
    let release!: () => void;
    const root = await setup({
      routinesBuilds: async () => builds,
      routinesCancelBuild: () => new Promise<void>((r) => { release = () => { builds = []; r(); }; }),
    });
    expect(root.textContent).toContain("Building nightly");
    act(() => [...root.querySelectorAll("button")].find((b) => b.textContent === "Cancel build")!.click());
    await flush();
    expect(root.textContent).toContain("Building nightly"); // still in flight
    release();
    await flush();
    expect(root.textContent).not.toContain("Building nightly");
    expect(root.textContent).not.toContain("Build interrupted");
  });

  it("a running build that vanishes with no routine reads as interrupted", async () => {
    let builds: unknown[] = [building];
    const root = await setup({ routinesBuilds: async () => builds });
    expect(root.textContent).toContain("Building nightly");
    builds = []; // the core restarted: its in-memory builds are gone
    await act(async () => { await new Promise((r) => setTimeout(r, 1700)); }); // the 1.5 s build poll
    await flush();
    expect(root.textContent).toContain("Build interrupted (core restarted)");
  });

  it("a build that finished into its routine opens the routine, not an interrupted notice", async () => {
    let builds: unknown[] = [building];
    let list: unknown[] = [];
    const root = await setup({ routinesBuilds: async () => builds, routinesList: async () => list, routinesPreviewWatch: [] });
    builds = [];
    list = [{ name: "nightly", enabled: false, watch: { kind: "command", command: "true" }, steps: [], sinks: { note: true } }];
    await act(async () => { await new Promise((r) => setTimeout(r, 1700)); });
    await flush();
    expect(root.textContent).not.toContain("Build interrupted");
    expect(root.textContent).toContain("nightly");
  });
});
