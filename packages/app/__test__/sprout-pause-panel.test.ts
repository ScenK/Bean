// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import type { Routine, SproutPauseRequest } from "@bean/core";
import type { RoutineStateView } from "@bean/host";
import { dotKind, RoutinesPanel } from "../src/renderer/components/routines/RoutinesPanel.js";
import { pauseDayRange, pausedText, scheduleZone } from "../src/renderer/components/routines/core-zone.js";

const sprout = (name: string, extra: Partial<Routine> = {}): Routine => ({
  name, enabled: true, cron: "0 8 * * *", sinks: {}, steps: [{ kind: "chat", instruction: "go" }], ...extra,
});
const view = (extra: Partial<RoutineStateView> = {}): RoutineStateView => ({ history: [], running: false, runningCount: 0, ...extra });
const tokyo = scheduleZone({ host: "devbox", tz: "Asia/Tokyo" }, "Asia/Tokyo");

describe("dotKind (#1566)", () => {
  const future = new Date(Date.now() + 86_400_000).toISOString();
  it("a paused cron sprout gets its own dot, unlike an enabled or on-demand one", () => {
    expect(dotKind(sprout("a"), view({ pausedUntil: future }))).toBe("paused");
    expect(dotKind(sprout("a"), view())).toBe("enabled");
    expect(dotKind(sprout("a", { enabled: false }), view())).toBe("demand");
  });
  it("running and failed still win", () => {
    expect(dotKind(sprout("a"), view({ pausedUntil: future, running: true }))).toBe("running");
    expect(dotKind(sprout("a"), view({ pausedUntil: future, history: [{ status: "failed" } as RoutineStateView["history"][number]] }))).toBe("failed");
  });
});

describe("pause text and day range in the core's zone (#1566)", () => {
  it("a dated pause names its day; a skip names its slot", () => {
    // Tokyo midnight Dec 22 = 15:00 UTC Dec 21.
    expect(pausedText("2026-12-21T15:00:00.000Z", new Date("2026-12-20T01:00:00Z"), tokyo)).toBe("Paused until Tue, Dec 22 devbox time (Asia/Tokyo)");
    // Slot 08:00 Tokyo Dec 21 (+1 ms), now 10:00 Tokyo Dec 20.
    expect(pausedText("2026-12-20T23:00:00.001Z", new Date("2026-12-20T01:00:00Z"), tokyo)).toBe("Skipping tomorrow 08:00 devbox time (Asia/Tokyo)");
  });
  it("offers tomorrow up to the same day a year out, on the core's calendar", () => {
    // 23:30 UTC Dec 19 is already Dec 20 in Tokyo.
    expect(pauseDayRange(new Date("2026-12-19T23:30:00Z"), "Asia/Tokyo")).toEqual({ min: "2026-12-21", max: "2027-12-20" });
    expect(pauseDayRange(new Date("2028-02-29T12:00:00Z"), "UTC")).toEqual({ min: "2028-03-01", max: "2029-03-01" });
  });
});

describe("Sprouts panel Pause… menu (#1566)", () => {
  let routines: Routine[] = [];
  let states: Record<string, RoutineStateView> = {};
  const calls: [string, SproutPauseRequest][] = [];
  const hits: unknown[][] = [];
  let answers: Record<string, unknown> = {};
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
        if (key === "boardList") return async () => ({ section: "signals", items: [{ key: "quota", value: "low", setBy: "probe", updatedAt: new Date(Date.now() - 720_000).toISOString(), version: 3 }] });
        if (["routinesRunNow", "routinesCheckNow", "routinesDropHeld", "openComponent"].includes(key)) return async (...args: unknown[]) => { hits.push([key, ...args]); return answers[key]; };
        if (key === "routinesPause") return async (name: string, req: SproutPauseRequest) => {
          calls.push([name, req]);
          if ("resume" in req) { states = { ...states, [name]: view() }; return { status: "resumed", name }; }
          if ("skipNext" in req) return { status: "refused", reason: "standby" };
          states = { ...states, [name]: view({ pausedUntil: new Date(Date.now() + 86_400_000).toISOString() }) };
          return { status: "paused", name, until: states[name]!.pausedUntil };
        };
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
  const row = (root: HTMLElement, name: string): HTMLElement =>
    [...root.querySelectorAll<HTMLElement>(".bean-routines-row")].find((r) => r.querySelector(".bean-skills-row-name")?.textContent === name)!;
  afterEach(() => { document.body.innerHTML = ""; calls.length = 0; hits.length = 0; answers = {}; });

  // The header's Pause ▾ / Resume ▾ menu (A3): the same pause() requests as the row.
  const openSprout = async (root: HTMLElement, name: string): Promise<void> => {
    act(() => row(root, name).click());
    await flush();
  };
  const headMenu = async (root: HTMLElement): Promise<HTMLButtonElement[]> => {
    act(() => root.querySelector<HTMLButtonElement>(".bean-routines-head .bean-routines-pause-btn")!.click());
    await flush();
    return [...root.querySelectorAll<HTMLButtonElement>(".bean-routines-pause-menu button")];
  };
  const item = (items: HTMLButtonElement[], text: string): HTMLButtonElement => items.find((b) => b.textContent!.startsWith(text))!;

  it("the rail row carries no pause control on any sprout (Pause lives in the header)", async () => {
    routines = [
      sprout("daily"), sprout("asked", { enabled: false }), sprout("feed", { cron: undefined, watch: { kind: "feed", url: "https://x.test/f" } }),
      sprout("done", { enabled: false, until: "2026-01-01" }),
    ];
    states = { done: view({ ended: { archived: false, text: "Ended Jan 1" } }) };
    const root = await mount();
    for (const n of ["daily", "asked", "feed", "done"]) {
      expect(row(root, n).querySelector("select[aria-label^='Pause']"), n).toBeNull();
      expect(row(root, n).querySelector('input[type="date"]'), n).toBeNull();
    }
  });

  it("a paused sprout's row reads \"‖ Paused until …\" with the paused dot and no Resume now; resuming clears it", async () => {
    routines = [sprout("daily")];
    states = {};
    const root = await mount();
    await openSprout(root, "daily");
    const pauseItems = await headMenu(root);
    await act(async () => { item(pauseItems, "Until tomorrow").click(); });
    await flush();
    expect(calls).toEqual([["daily", { resumeOn: pauseDayRange(new Date()).min }]]);
    expect(row(root, "daily").querySelector(".bean-routines-row-sub--paused")!.textContent).toMatch(/^‖ Paused until/);
    expect(row(root, "daily").querySelector(".bean-routines-dot--paused")).not.toBeNull();
    expect([...row(root, "daily").querySelectorAll("button")].some((b) => b.textContent === "Resume now")).toBe(false);
    const resumeItems = await headMenu(root);
    await act(async () => { item(resumeItems, "Resume now").click(); });
    await flush();
    expect(calls[1]).toEqual(["daily", { resume: true }]);
    expect(row(root, "daily").textContent).not.toContain("Paused until");
    expect(row(root, "daily").querySelector(".bean-routines-dot--enabled")).not.toBeNull();
  });

  it("picking a day in the header menu opens no date picker in the row", async () => {
    routines = [sprout("daily")];
    states = {};
    const root = await mount();
    await openSprout(root, "daily");
    const items = await headMenu(root);
    act(() => item(items, "Until a day…").click());
    await flush();
    expect(root.querySelector('.bean-routines-pause-menu input[type="date"]')).not.toBeNull();
    expect(row(root, "daily").querySelector('input[type="date"]')).toBeNull();
  });


  it("the header offers Pause ▾ only on an enabled cron sprout", async () => {
    routines = [sprout("daily"), sprout("asked", { enabled: false }), sprout("feed", { cron: undefined, watch: { kind: "feed", url: "https://x.test/f" } })];
    states = {};
    const root = await mount();
    await openSprout(root, "daily");
    expect(root.querySelector(".bean-routines-head .bean-routines-pause-btn")!.textContent).toContain("Pause");
    for (const n of ["asked", "feed"]) {
      await openSprout(root, n);
      expect(root.querySelector(".bean-routines-head .bean-routines-pause-btn"), n).toBeNull();
    }
  });

  it("header Until tomorrow pauses; the status line says so and Resume ▾ → Resume now clears it", async () => {
    routines = [sprout("daily")];
    states = {};
    const root = await mount();
    await openSprout(root, "daily");
    const items = await headMenu(root);
    expect(items.map((b) => b.textContent)).toEqual(["Skip next run", "Until tomorrow", "Until a day…Pick when it starts again"]);
    await act(async () => { item(items, "Until tomorrow").click(); });
    await flush();
    expect(calls).toEqual([["daily", { resumeOn: pauseDayRange(new Date()).min }]]);
    expect(root.querySelector(".bean-routines-status-line")!.textContent).toContain("Paused until");
    expect(root.querySelector(".bean-routines-head .bean-routines-pause-btn")!.textContent).toContain("Resume");
    const resumeItems = await headMenu(root);
    expect(resumeItems[0]!.textContent).toBe("Resume now");
    await act(async () => { item(resumeItems, "Resume now").click(); });
    await flush();
    expect(calls[1]).toEqual(["daily", { resume: true }]);
    expect(root.querySelector(".bean-routines-status-line")!.textContent).not.toContain("Paused until");
  });

  it("header Until a day… opens a bounded date picker in the menu; a refused skip shows in the header banner", async () => {
    routines = [sprout("daily")];
    states = {};
    const root = await mount();
    await openSprout(root, "daily");
    const items = await headMenu(root);
    act(() => item(items, "Until a day…").click());
    await flush();
    const picker = root.querySelector<HTMLInputElement>('.bean-routines-pause-menu input[type="date"]')!;
    expect({ min: picker.min, max: picker.max }).toEqual(pauseDayRange(new Date()));
    await act(async () => { item([...root.querySelectorAll<HTMLButtonElement>(".bean-routines-pause-menu button")], "Skip next run").click(); });
    await flush();
    expect(calls).toEqual([["daily", { skipNext: true }]]);
    expect(root.querySelector(".bean-routines-head .bean-status--error")?.textContent).toContain("another Bean process runs sprouts");
  });

  // #1669: a hold on a signal, and the ways past it.
  const standing = (extra: object = {}): RoutineStateView["standing"] => ({
    kind: "blocked", text: "", runningCount: 0,
    blocked: [{ guard: { mode: "blockIf", key: "quota", is: "low" }, why: "set", value: "low" }], ...extra,
  });
  const press = async (root: HTMLElement, text: string): Promise<void> => {
    await act(async () => { [...root.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === text)!.click(); });
    await flush();
  };

  it("a held run says what blocks it and who set that; Run anyway, Drop this run and Open signal act on it", async () => {
    const slot = "2026-12-20T07:00:00.000Z";
    routines = [sprout("daily", { requires: [{ mode: "blockIf", key: "quota", is: "low" }] })];
    states = { daily: view({ standing: standing({ heldSlotAt: slot }) }) };
    answers = { routinesRunNow: { started: true }, routinesDropHeld: true };
    const root = await mount();
    expect(row(root, "daily").textContent).toMatch(/\d\d:00 run waiting · quota = low/);
    await openSprout(root, "daily");
    expect(root.querySelector(".bean-routines-hold")!.textContent).toContain("quota = low · set by probe 12m ago · until cleared");
    await press(root, "Run anyway");
    await press(root, "Drop this run");
    await press(root, "Open signal");
    expect(hits).toEqual([["routinesRunNow", "daily", true], ["routinesDropHeld", "daily", slot], ["openComponent", "dashboard", { view: "signals", signal: "quota" }]]);
  });

  it("a queue offers one task; a plain Run now never sends force", async () => {
    routines = [sprout("drain", { todoDriven: true }), sprout("asked", { enabled: false, requires: [{ mode: "blockIf", key: "quota", is: "low" }] })];
    states = { drain: view({ standing: standing() }) };
    answers = { routinesRunNow: { started: false, reason: "it's on hold", blocked: { text: "quota = low", canForce: true } } };
    const root = await mount();
    await openSprout(root, "drain");
    const anyway = [...root.querySelectorAll<HTMLButtonElement>(".bean-routines-hold button")][0]!;
    expect([anyway.textContent, anyway.disabled]).toEqual(["Run 1 task anyway", true]); // nothing queued
    // On demand: its standing doesn't say blocked, so the refused run does.
    await openSprout(root, "asked");
    expect(root.querySelector(".bean-routines-hold")).toBeNull();
    await press(root, "Run now");
    expect(hits).toEqual([["routinesRunNow", "asked"]]);
    expect(root.querySelector(".bean-routines-hold")!.textContent).toContain("quota = low · set by probe 12m ago · until cleared");
    await press(root, "Open signal");
    expect(hits.pop()).toEqual(["openComponent", "dashboard", { view: "signals", signal: "quota" }]);
    await press(root, "Run anyway");
    expect(hits[1]).toEqual(["routinesRunNow", "asked", true]);
  });

  it("one that starts after another has no Pause ▾; failing stays red while blocked", async () => {
    routines = [sprout("next", { cron: undefined, triggered: true })];
    states = {};
    const root = await mount();
    expect(row(root, "next").textContent).toContain("Nothing starts this yet");
    await openSprout(root, "next");
    expect(root.querySelector(".bean-routines-head-actions .bean-routines-pause-btn")).toBeNull();
    expect(dotKind(sprout("a"), view({ standing: standing() }))).toBe("paused");
    expect(dotKind(sprout("a"), view({ standing: standing(), history: [{ status: "failed" } as RoutineStateView["history"][number]] }))).toBe("failed");
    expect(dotKind(sprout("a", { cron: undefined, triggered: true, enabled: false }), view())).toBe("off");
  });
});
