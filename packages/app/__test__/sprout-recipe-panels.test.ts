// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import type { Routine } from "@bean/core";
import { RoutinesPanel } from "../src/renderer/components/routines/RoutinesPanel.js";

// The Recipe tab (ticket 3): When and Report read first, open in place one at a time with the steps,
// and the Report read summary is the digest line the old footer showed. Generic, offline fixtures only.

const sprout = (extra: Partial<Routine> = {}): Routine => ({
  name: "report", enabled: false, cron: "0 9 * * 1-5", sinks: { note: true },
  steps: [{ kind: "chat", id: "a", instruction: "write it" }, { kind: "command", id: "b", command: "true" }], ...extra,
});
let routines: Routine[] = [];
const stubBean = (): void => {
  const fixed: Record<string, unknown> = {
    routinesState: {}, routinesBuilds: [], listSkills: [], listProjects: [], getConfig: {}, destinationsList: [], todosList: [],
    routinesSinkRecipients: {}, handshake: { capabilities: [] }, coreStatus: { kind: "local" },
  };
  const own = { availableClis: async () => ["claude"], availableModels: async () => [] };
  (window as unknown as { bean: unknown }).bean = new Proxy(own, {
    get: (t, key: string) => {
      if (key in t) return t[key as keyof typeof t];
      if (key === "routinesList") return async () => routines;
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
  act(() => [...root.querySelectorAll<HTMLElement>(".bean-routines-row")].find((r) => r.textContent!.includes("report"))!.click());
  await flush();
  return root;
};
const edit = (root: HTMLElement, which: "when" | "report"): void => act(() => root.querySelector<HTMLButtonElement>(`[data-recipe-edit="${which}"]`)!.click());
const panels = (root: HTMLElement): string[] => [...root.querySelectorAll<HTMLElement>(".bean-routines-panel-edit .bean-field-label")].map((l) => l.textContent!);
const stepOpen = (root: HTMLElement): boolean => root.querySelector(".bean-routines-step--open, .bean-routines-step--editing") !== null;
afterEach(() => { for (const r of [...document.body.children]) act(() => render(null, r)); document.body.innerHTML = ""; });

describe("Recipe tab panels", () => {
  it("When reads as a sentence; Edit opens the composer-shell panel, and Esc closes it", async () => {
    routines = [sprout({ todoDriven: true })];
    const root = await mount();
    expect(root.querySelector(".bean-routines-when .bean-routines-read-sentence")!.textContent).toMatch(/^Every weekday at 9:00 AM in .+, only if the queue has items\.$/);
    edit(root, "when");
    const panel = root.querySelector<HTMLElement>(".bean-routines-when .bean-chat-input-shell")!;
    expect(panel).not.toBeNull();
    expect([...panel.querySelectorAll("button")].map((b) => b.textContent)).toEqual(expect.arrayContaining(["Schedule", "Watch", "Custom cron…", "Done"]));
    act(() => { panel.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(panels(root)).toEqual([]);
  });

  it("one panel is open at a time across When, Report and the steps", async () => {
    routines = [sprout()];
    const root = await mount();
    edit(root, "when");
    expect(panels(root)).toEqual(["WHEN"]);
    edit(root, "report");
    expect(panels(root)).toEqual(["REPORT"]);
    // Opening a step closes Report…
    act(() => root.querySelector<HTMLElement>(".bean-routines-step-row")!.click());
    await flush();
    expect(stepOpen(root)).toBe(true);
    expect(panels(root)).toEqual([]);
    // …and opening When collapses the step.
    edit(root, "when");
    await flush();
    expect(panels(root)).toEqual(["WHEN"]);
    expect(stepOpen(root)).toBe(false);
  });

  it("a step opening while When or Report is open keeps its focus; Done returns focus to the panel's Edit", async () => {
    routines = [sprout()];
    const root = await mount();
    edit(root, "report");
    await flush();
    // Expand step 1 while Report is open: the panel closes, focus stays on the step's row.
    act(() => root.querySelector<HTMLElement>(".bean-routines-step-row")!.click());
    await flush();
    expect(panels(root)).toEqual([]);
    expect(document.activeElement?.closest("[data-recipe-edit]")).toBeNull();
    expect(document.activeElement?.getAttribute("data-step-row")).toBe("0");
    // Edit the step while When is open: focus lands in the step's text, not back on When's Edit.
    edit(root, "when");
    await flush();
    act(() => root.querySelector<HTMLElement>(".bean-routines-step-row")!.click());
    await flush();
    act(() => root.querySelector<HTMLButtonElement>(".bean-routines-step .bean-routines-step-editlink")!.click());
    await flush();
    expect(document.activeElement?.getAttribute("data-step-text")).toBe("0");
    // Closing a panel itself (Done) hands focus back to its Edit link.
    edit(root, "report");
    await flush();
    act(() => [...root.querySelectorAll<HTMLButtonElement>(".bean-routines-panel-edit button")].find((b) => b.textContent === "Done")!.click());
    await flush();
    expect(document.activeElement?.getAttribute("data-recipe-edit")).toBe("report");
  });

  it("the Report read summary is today's digest line, and the edit panel repeats it live", async () => {
    routines = [sprout({ sinks: { note: true, chatops: [{ transport: "discord", channel: "111" }] } })];
    const root = await mount();
    const line = (): string => root.querySelector(".bean-routines-report .bean-routines-digest-line")!.textContent!;
    expect(line()).toBe("Posts a brief to 1 Discord channel and a digest to your Daily Dashboard");
    edit(root, "report");
    const brief = root.querySelector<HTMLInputElement>(".bean-routines-chat-brief input")!;
    act(() => { brief.checked = false; brief.dispatchEvent(new Event("change")); });
    expect(root.querySelectorAll(".bean-routines-digest-line")).toHaveLength(1);
    expect(line()).toBe("Posts a digest to your Daily Dashboard, 1 Discord channel");
  });

  it("with no sink the read view says results stay in the Dashboard", async () => {
    routines = [sprout({ sinks: {} })];
    const root = await mount();
    expect(root.querySelector(".bean-routines-report .bean-routines-digest-line")!.textContent).toBe("No digest sink — results stay in the Dashboard.");
  });
});

describe("After another sprout, and guards (#1669)", () => {
  const press = (root: HTMLElement, text: string): void => act(() => [...root.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === text)!.click());
  const type = (root: HTMLElement, label: string, value: string): void => act(() => {
    const el = root.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!;
    el.value = value;
    el.dispatchEvent(new Event("input"));
  });

  it("cold start: the read view adds nothing, and edit mode only the + links", async () => {
    routines = [sprout()];
    const root = await mount();
    expect(root.querySelector(".bean-routines-hold, .bean-routines-coord, .bean-routines-handoff-line, .bean-routines-guards-read, .bean-routines-row-standing")).toBeNull();
    edit(root, "when");
    expect(root.querySelector(".bean-routines-coord")!.textContent).toBe("+ Hold while…/Only run when…");
    edit(root, "report");
    expect(root.querySelector(".bean-routines-coord")!.textContent).toBe("+ Then start another sprout…");
  });

  it("switching the trigger and back keeps the schedule and reads as unchanged", async () => {
    routines = [sprout({ cron: "15 7 * * 2" })];
    const root = await mount();
    edit(root, "when");
    press(root, "After another sprout");
    expect(root.textContent).toContain("Unsaved changes");
    expect(root.querySelector(".bean-routines-head")!.textContent).toContain("Nothing starts this yet");
    press(root, "Watch");
    press(root, "Schedule");
    expect(root.querySelector(".bean-routines-cron-cap")!.textContent).toContain("15 7 * * 2");
    expect(root.textContent).not.toContain("Unsaved changes");
  });

  it("a notify-only watch comes back notify-only after a switch and back", async () => {
    routines = [sprout({ cron: undefined, watch: { kind: "feed", url: "https://example.invalid/feed.xml" }, steps: [], sinks: { notify: true } })];
    const root = await mount();
    edit(root, "when");
    press(root, "After another sprout");
    press(root, "Schedule");
    expect(root.textContent).toContain("Unsaved changes");
    press(root, "Watch");
    expect(root.textContent).not.toContain("Unsaved changes");
    expect(root.querySelectorAll(".bean-routines-step")).toHaveLength(0);
  });

  it("a guard reads back in words, offers declared signals and warns when nothing sets one", async () => {
    routines = [sprout(), {
      ...sprout({ name: "probe", cron: undefined }), watch: { kind: "command", command: "true" }, todoDriven: true,
      writes: [{ key: "quota", values: ["ok", "low"], ttlMinutes: 60, on: "poll" }],
    }];
    const root = await mount();
    edit(root, "when");
    press(root, "+ Hold while…");
    expect([...root.querySelectorAll("#bean-signal-keys option")].map((o) => (o as HTMLOptionElement).value)).toEqual(["quota"]);
    type(root, "Condition 1 signal", "quota");
    type(root, "Condition 1 value", "low");
    expect(root.querySelector(".bean-routines-guards-read")!.textContent).toBe("Holds while quota = low.");
    expect(root.textContent).not.toContain("Nothing sets this yet");
    press(root, "Only run when…");
    type(root, "Condition 2 signal", "deploy");
    expect(root.querySelector(".bean-routines-when")!.textContent).toContain("Nothing sets this yet · Set it now");
  });
});
