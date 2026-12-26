// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import type { Routine, SproutRunOnceResult } from "@bean/core";
import type { RoutineStateView } from "@bean/host";
import { runOnceText, scheduleZone } from "../src/renderer/components/routines/core-zone.js";

const sprout = (name: string, extra: Partial<Routine> = {}): Routine => ({
  name, enabled: true, cron: "0 8 * * *", sinks: {}, steps: [{ kind: "chat", instruction: "go" }], ...extra,
});
const view = (extra: Partial<RoutineStateView> = {}): RoutineStateView => ({ history: [], running: false, runningCount: 0, ...extra });

describe("runOnceText (#1761)", () => {
  const now = new Date("2026-12-20T01:00:00Z"); // 10:00 in Tokyo
  const local = scheduleZone({ host: undefined, tz: undefined });
  it("today, on this computer's clock; an on-demand sprout drops \"Also\"", () => {
    const at = new Date(2026, 11, 20, 22, 0);
    const morning = new Date(2026, 11, 20, 9, 0);
    expect(runOnceText(at.toISOString(), true, morning, local)).toBe("Also runs once today 22:00");
    expect(runOnceText(at.toISOString(), false, morning, local)).toBe("Runs once today 22:00");
  });
  it("carries the date from six days out", () => {
    const at = new Date(2026, 11, 28, 22, 0);
    expect(runOnceText(at.toISOString(), true, new Date(2026, 11, 20, 9, 0), local)).toBe("Also runs once Dec 28, Mon 22:00");
  });
  it("a core in another zone: its clock, with this computer's time after it", () => {
    const zone = scheduleZone({ host: "devbox", tz: "Asia/Tokyo" }, "Etc/Elsewhere");
    const at = new Date("2026-12-20T13:00:00Z");
    const here = `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
    expect(runOnceText(at.toISOString(), true, now, zone)).toBe(`Also runs once today 22:00 devbox time (Asia/Tokyo) (${here} here)`);
  });
});

describe("Sprouts panel: a pending one-time run (#1761)", () => {
  const at = new Date(Date.now() + 3_600_000).toISOString();
  const later = new Date(Date.now() + 7_200_000).toISOString();
  const local = scheduleZone({ host: undefined, tz: undefined });
  const text = (t: string, also = true): string => runOnceText(t, also, new Date(), local);
  let routines: Routine[] = [];
  let states: Record<string, RoutineStateView> = {};
  let answer: () => SproutRunOnceResult;
  let core: unknown = { kind: "local" };
  let handshake: unknown = { capabilities: [] };
  let pushStatus: ((s: unknown) => void)[] = [];
  const calls: unknown[][] = [];
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class { observe(): void {} disconnect(): void {} };
  const flush = async (): Promise<void> => { for (let i = 0; i < 5; i++) await act(async () => { await Promise.resolve(); }); };
  // A fresh module graph per mount: the capabilities store is module-wide.
  const mount = async (): Promise<HTMLElement> => {
    vi.resetModules();
    const fixed: Record<string, unknown> = {
      routinesBuilds: [], listSkills: [], listProjects: [], getConfig: {}, destinationsList: [], todosList: [],
      routinesSinkRecipients: {},
    };
    const own = { availableClis: async () => ["claude"], availableModels: async () => [] }; // spread by the panel
    (window as unknown as { bean: unknown }).bean = new Proxy(own, {
      get: (t, key: string) => {
        if (key in t) return t[key as keyof typeof t];
        if (key === "routinesList") return async () => routines;
        if (key === "routinesState") return async () => states;
        if (key === "handshake") return async () => handshake;
        if (key === "coreStatus") return async () => core;
        if (key === "routinesRunOnce") return async (...args: unknown[]) => { calls.push(args); return answer(); };
        if (key === "onCoreStatus") return (fn: (s: unknown) => void) => { pushStatus.push(fn); return () => {}; };
        if (key.startsWith("on")) return () => () => {};
        return async () => fixed[key];
      },
    });
    const { RoutinesPanel } = await import("../src/renderer/components/routines/RoutinesPanel.js");
    const root = document.createElement("div");
    document.body.append(root);
    act(() => render(h(RoutinesPanel, null), root));
    await flush();
    return root;
  };
  const row = (root: HTMLElement, name: string): HTMLElement =>
    [...root.querySelectorAll<HTMLElement>(".bean-routines-row")].find((r) => r.querySelector(".bean-skills-row-name")?.textContent === name)!;
  const open = async (root: HTMLElement, name: string): Promise<void> => { act(() => row(root, name).click()); await flush(); };
  const line = (root: HTMLElement): string => root.querySelector(".bean-routines-status-line")!.textContent!;
  const cancelBtn = (root: HTMLElement): HTMLButtonElement | null => root.querySelector(".bean-routines-runonce button");
  const cancel = async (root: HTMLElement): Promise<void> => { await act(async () => { cancelBtn(root)!.click(); }); await flush(); };
  const error = (root: HTMLElement): string | undefined => root.querySelector(".bean-routines-head .bean-status--error")?.textContent ?? undefined;
  afterEach(() => {
    for (const el of [...document.body.children]) render(null, el);
    document.body.innerHTML = ""; calls.length = 0; pushStatus = [];
    core = { kind: "local" }; handshake = { capabilities: [] };
  });

  it("shows beside the schedule, the pause and \"On demand\", in the row and the header; the dot stays", async () => {
    routines = [sprout("daily"), sprout("asked", { enabled: false }), sprout("paused")];
    states = {
      daily: view({ runOnce: { at } }), asked: view({ runOnce: { at } }),
      paused: view({ runOnce: { at }, pausedUntil: new Date(Date.now() + 86_400_000).toISOString() }),
    };
    const root = await mount();
    const sub = (n: string): string => row(root, n).querySelector(".bean-routines-row-sub")!.textContent!;
    const once = (n: string): string => row(root, n).querySelector(".bean-routines-row-runonce")!.textContent!;
    expect([once("daily"), once("asked"), once("paused")]).toEqual([text(at), text(at, false), text(at)]);
    expect(sub("daily")).toContain("1 step");
    expect(sub("asked")).toContain("On demand");
    expect(sub("paused")).toContain("Paused until");
    expect(row(root, "daily").querySelector(".bean-routines-dot--enabled")).not.toBeNull();
    expect(row(root, "daily").textContent).not.toContain("Cancel");
    await open(root, "paused");
    expect(line(root)).toContain("Paused until");
    expect(line(root)).toContain(`${text(at)} · Cancel`);
    await open(root, "asked");
    expect(line(root)).toContain("On demand");
    expect(line(root)).toContain(text(at, false));
    expect(line(root)).not.toContain("Also");
  });

  it("Cancel names the sprout, sends the time shown, and the line goes", async () => {
    routines = [sprout("daily")];
    states = { daily: view({ runOnce: { at } }) };
    answer = () => { states = {}; return { status: "cancelled", name: "daily", at }; };
    const root = await mount();
    await open(root, "daily");
    expect(cancelBtn(root)!.getAttribute("aria-label")).toBe("Cancel the one-time run of daily");
    await cancel(root);
    expect(calls).toEqual([["daily", { cancel: at }]]);
    expect(root.textContent).not.toContain("runs once");
    expect(error(root)).toBeUndefined();
  });

  it("changed: says so and shows the new time, or that it's gone; another refusal reads like a pause's", async () => {
    routines = [sprout("daily")];
    states = { daily: view({ runOnce: { at } }) };
    const root = await mount();
    await open(root, "daily");
    answer = () => { states = { daily: view({ runOnce: { at: later } }) }; return { status: "refused", reason: "changed" }; };
    await cancel(root);
    expect(error(root)).toBe(`Couldn't cancel it: its time changed. ${text(later)}`);
    expect(line(root)).toContain(text(later));
    answer = () => ({ status: "refused", reason: "standby" });
    await cancel(root);
    expect(error(root)).toContain("another Bean process runs sprouts");
    expect(cancelBtn(root)!.disabled).toBe(false);
    answer = () => { states = {}; return { status: "refused", reason: "changed" }; };
    await cancel(root);
    expect(error(root)).toBe("Couldn't cancel it: it already started or was cancelled");
  });

  it("an older core without routinesRunOnce: no Cancel; a core that's away: Cancel is disabled", async () => {
    routines = [sprout("daily")];
    states = { daily: view({ runOnce: { at } }) };
    core = { kind: "remote", host: "devbox", state: "attached" };
    handshake = { capabilities: [], ops: ["routinesList", "routinesState", "routinesPause"] };
    const old = await mount();
    await open(old, "daily");
    expect(line(old)).toContain("runs once");
    expect(cancelBtn(old)).toBeNull();
    render(null, old); old.remove();

    handshake = { capabilities: [], ops: ["routinesList", "routinesState", "routinesRunOnce"] };
    const root = await mount();
    await open(root, "daily");
    expect(cancelBtn(root)!.disabled).toBe(false);
    act(() => { for (const fn of pushStatus) fn({ kind: "remote", host: "devbox", state: "reconnecting" }); });
    await flush();
    expect(cancelBtn(root)!.disabled).toBe(true);
  });
});
