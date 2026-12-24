// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import type { GroupHold, Routine } from "@bean/core";
import type { RoutineStateView } from "@bean/host";
import { dotKind, RoutinesPanel } from "../src/renderer/components/routines/RoutinesPanel.js";
import { adoptGroup, groupLine, holdText, pauseChange, pauseNotes, resumeNote } from "../src/renderer/components/routines/group-text.js";

// Sprout groups in the panel (#1671). Generic fixtures only.
const sprout = (name: string, extra: Partial<Routine> = {}): Routine => ({ name, enabled: true, cron: "0 8 * * *", sinks: {}, steps: [{ kind: "chat", instruction: "go" }], ...extra });
const view = (extra: Partial<RoutineStateView> = {}): RoutineStateView => ({ history: [], running: false, runningCount: 0, ...extra });
const now = new Date("2026-07-10T12:00:00Z");
const utc = { timeZone: "UTC", label: "UTC", unknown: false, differs: false };
const paused: GroupHold = { group: "Ops", pausedAt: "2026-07-10T11:00:00.000Z", version: 4 };

let routines: Routine[];
let states: Record<string, RoutineStateView>;
let holds: GroupHold[];
let calls: unknown[];
let answer: unknown;
(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class { observe(): void {} disconnect(): void {} };
const flush = async (): Promise<void> => { for (let i = 0; i < 8; i++) await act(async () => { await Promise.resolve(); }); };
const mount = async (): Promise<HTMLElement> => {
  const fixed: Record<string, unknown> = {
    routinesBuilds: [], listSkills: [], listProjects: [], getConfig: {}, destinationsList: [], todosList: [], availableClis: ["claude"], availableModels: [],
    routinesSinkRecipients: {}, handshake: { capabilities: [] }, coreStatus: { kind: "local" },
  };
  const own = {
    ...Object.fromEntries(Object.entries(fixed).map(([k, v]) => [k, async () => v])),
    routinesList: async () => routines, routinesState: async () => states,
    boardList: async ({ section }: { section: string }) => ({ section, items: section === "groups" ? holds : [] }),
    groupHold: async (m: unknown) => { calls.push(m); return answer; },
  };
  (window as unknown as { bean: unknown }).bean = new Proxy(own, {
    get: (t, key: string) => (t as Record<string, unknown>)[key] ?? (key.startsWith("on") ? () => () => {} : async () => undefined),
  });
  const root = document.createElement("div");
  document.body.append(root);
  act(() => render(h(RoutinesPanel, null), root));
  await flush();
  return root;
};
const button = (root: ParentNode, name: string): HTMLButtonElement | undefined =>
  [...root.querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") ?? b.textContent) === name);
const press = async (root: ParentNode, name: string): Promise<void> => { act(() => button(root, name)!.click()); await flush(); };
const keys = (root: HTMLElement): (string | null)[] => [...root.querySelectorAll("[data-section]")].map((s) => s.getAttribute("data-section"));

beforeEach(() => { routines = [sprout("a", { group: "Ops" }), sprout("b")]; states = {}; holds = []; calls = []; answer = { ok: true }; });
afterEach(() => { for (const r of [...document.body.children]) act(() => render(null, r)); document.body.innerHTML = ""; localStorage.clear(); });

it("words a group's pause, what it costs and what resuming starts", () => {
  expect(holdText({ ...paused, pausedUntil: "2026-07-11T09:00:00Z" }, now, utc)).toMatch(/^Paused until tomorrow 09:00/);
  expect(holdText({ ...paused, pausedUntil: "2026-07-17T12:00:00Z" }, now, utc)).toMatch(/^Paused until Jul 17, Fri 12:00/);
  const members = [sprout("a"), sprout("w", { watch: { kind: "feed", url: "https://x.test" }, cron: undefined })];
  const st = { a: view({ standing: { kind: "blocked", text: "", runningCount: 0, heldSlotAt: "x" } }), w: view({ standing: { kind: "group", text: "", runningCount: 0 }, queue: { pending: 2, running: 0 } }) };
  expect(groupLine(members, st, undefined, now, utc)).toBe("1 blocked · 1 paused");
  expect(pauseNotes(members, st)).toEqual(["Runs during the pause are skipped.", "Drops 1 waiting run."]);
  expect(resumeNote(members, st)).toBe("2 queued tasks will start.");
  expect(pauseChange("Ops", undefined, 1, now)).toEqual({ action: "pause", group: "Ops", version: 0, until: "2026-07-11T12:00:00.000Z" });
  expect([adoptGroup(" OPS ", ["Ops"]), adoptGroup(" New ", ["Ops"]), adoptGroup("  ", ["Ops"])]).toEqual(["Ops", "New", undefined]);
  expect(dotKind(sprout("a"), st.w)).toBe("paused");
});

it("the view switch shows only while a sprout has a group, is remembered, and falls back without one", async () => {
  const root = await mount();
  expect(keys(root)).toEqual([""]);
  await press(root, "By group");
  expect(keys(root)).toEqual(["group:ops", "!no-group"]);
  act(() => render(null, root));
  expect(keys(await mount())).toEqual(["group:ops", "!no-group"]);
  routines = [sprout("a"), sprout("b")];
  const none = await mount();
  expect(button(none, "By group")).toBeUndefined();
  expect(keys(none)).toEqual([""]);
});

it("pauses and resumes from the head, beside the fold button, and says when it changed meanwhile", async () => {
  localStorage.setItem("bean.routines.railView", "group");
  const root = await mount();
  const pause = button(root, "Pause group Ops")!;
  expect(pause.parentElement!.closest("button")).toBeNull();
  expect(root.querySelector("button button")).toBeNull();
  await press(root, "Pause group Ops");
  await press(root, "Until I resume it");
  expect(calls).toEqual([{ action: "pause", group: "Ops", version: 0, until: null }]);
  holds = [paused];
  answer = { conflict: true };
  const again = await mount();
  expect(again.querySelector(".bean-routines-group-line")!.textContent).toBe("Paused until you resume it");
  await press(again, "Resume group Ops");
  await press(again, "Resume now");
  expect(calls[1]).toEqual({ action: "resume", group: "Ops", version: 4 });
  expect(again.querySelector(".bean-routines-group-error")!.textContent).toContain("changed since you looked");
});

it("search finds a sprout by its group", async () => {
  const root = await mount();
  const search = root.querySelector<HTMLInputElement>(".bean-skills-search-input")!;
  act(() => { search.value = "ops"; search.dispatchEvent(new Event("input", { bubbles: true })); });
  await flush();
  expect([...root.querySelectorAll(".bean-skills-row-name")].map((n) => n.textContent)).toEqual(["a"]);
});

it("Settings warns before joining a paused group, not for one it's already in", async () => {
  holds = [paused];
  const root = await mount();
  const openSettings = async (name: string): Promise<HTMLInputElement> => {
    act(() => [...root.querySelectorAll<HTMLElement>(".bean-routines-row")].find((r) => r.textContent!.startsWith(name))!.click());
    await flush();
    act(() => [...root.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((t) => t.textContent === "Settings")!.click());
    await flush();
    return root.querySelector<HTMLInputElement>('[aria-label="Group"]')!;
  };
  expect((await openSettings("a")).value).toBe("Ops");
  expect(root.textContent).not.toContain("saving pauses this sprout");
  const input = await openSettings("b");
  act(() => { input.value = "ops"; input.dispatchEvent(new Event("input", { bubbles: true })); });
  await flush();
  expect(root.textContent).toContain("This group is paused — saving pauses this sprout");
});
