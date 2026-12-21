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
  const choose = async (sel: HTMLSelectElement, value: string): Promise<void> => {
    act(() => { sel.value = value; sel.dispatchEvent(new Event("change")); });
    await flush();
  };
  afterEach(() => { document.body.innerHTML = ""; calls.length = 0; });

  it("is offered only on an enabled cron sprout", async () => {
    routines = [
      sprout("daily"), sprout("asked", { enabled: false }), sprout("feed", { cron: undefined, watch: { kind: "feed", url: "https://x.test/f" } }),
      sprout("done", { enabled: false, until: "2026-01-01" }),
    ];
    states = { done: view({ ended: { archived: false, text: "Ended Jan 1" } }) };
    const root = await mount();
    expect(row(root, "daily").querySelector('select[aria-label="Pause daily"]')).not.toBeNull();
    for (const n of ["asked", "feed", "done"]) expect(row(root, n).querySelector("select[aria-label^='Pause']"), n).toBeNull();
  });

  it("Until tomorrow pauses to tomorrow, shows the paused row and dot; Resume now clears it", async () => {
    routines = [sprout("daily")];
    states = {};
    const root = await mount();
    await choose(row(root, "daily").querySelector<HTMLSelectElement>('select[aria-label="Pause daily"]')!, "tomorrow");
    expect(calls).toEqual([["daily", { resumeOn: pauseDayRange(new Date()).min }]]);
    expect(row(root, "daily").textContent).toContain("Paused until");
    expect(row(root, "daily").querySelector(".bean-routines-dot--paused")).not.toBeNull();
    const resume = [...row(root, "daily").querySelectorAll("button")].find((b) => b.textContent === "Resume now")!;
    await act(async () => { resume.click(); });
    await flush();
    expect(calls[1]).toEqual(["daily", { resume: true }]);
    expect(row(root, "daily").textContent).not.toContain("Paused until");
    expect(row(root, "daily").querySelector(".bean-routines-dot--enabled")).not.toBeNull();
  });

  it("Pick a day… opens a date picker bounded to tomorrow..a year out; a refusal shows inline", async () => {
    routines = [sprout("daily")];
    states = {};
    const root = await mount();
    await choose(row(root, "daily").querySelector<HTMLSelectElement>('select[aria-label="Pause daily"]')!, "pick");
    const picker = row(root, "daily").querySelector<HTMLInputElement>('input[type="date"]')!;
    expect({ min: picker.min, max: picker.max }).toEqual(pauseDayRange(new Date()));
    await choose(row(root, "daily").querySelector<HTMLSelectElement>('select[aria-label="Pause daily"]')!, "skip");
    expect(calls).toEqual([["daily", { skipNext: true }]]);
    expect(root.querySelector(".bean-status--error")?.textContent).toContain("another Bean process runs sprouts");
  });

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
});
