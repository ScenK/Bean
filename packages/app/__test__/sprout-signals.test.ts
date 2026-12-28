// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, test, vi } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import type { GroupHold, HandoffEvent, OwnerSignalMutation, Routine, SignalEntry, SignalRejection } from "@bean/core";
import type { BoardQuery, BoardSetResult, RoutineStateView } from "@bean/host";
import type { CoreStatus, SproutsTarget } from "../src/channels.js";
import { RoutinesPanel } from "../src/renderer/components/routines/RoutinesPanel.js";
import {
  allowTarget, blockedCauses, connectionLines, handoffStatusText, heldSlotText, impactText, isQuietHandoff, ownerChange, rejectionText, signalsBadge,
} from "../src/renderer/components/routines/signals.js";

// #1670: the Sprouts window's Signals view. Generic fixtures only.
const now = new Date("2026-07-10T12:00:00Z");
const utc = { timeZone: "UTC", label: "UTC", unknown: false, differs: false };
const ago = (min: number): string => new Date(Date.now() - min * 60_000).toISOString();
const sprout = (name: string, more: Partial<Routine> = {}): Routine => ({ name, enabled: true, cron: "0 7 * * *", steps: [{ kind: "chat", instruction: "x", id: "s1" }], sinks: {}, ...more });
const red = { mode: "blockIf" as const, key: "ci", is: "red" };
const deploy = sprout("deploy", { requires: [red], then: [{ id: "t", target: "report", action: "start" }] });
const probe = sprout("probe", { writes: [{ key: "ci", values: ["ok", "red"], ttlMinutes: 60, on: "step", stepId: "s1" }] });
const report = sprout("report", { requires: [{ mode: "needs", key: "disk", is: "ok" }] });
const state = (more: Partial<RoutineStateView> = {}): RoutineStateView => ({ history: [], running: false, runningCount: 0, ...more });
const blocked = (heldSlotAt?: string) => ({ kind: "blocked" as const, text: "", runningCount: 0, blocked: [{ guard: red, why: "set" as const }], ...(heldSlotAt ? { heldSlotAt } : {}) });
const entry = (more: Partial<SignalEntry> = {}): SignalEntry => ({ key: "ci", value: "red", setBy: "probe", updatedAt: ago(5), version: 3, ...more });
const refusal: SignalRejection = { id: "r1", routine: "probe", stepId: "s1", op: "set", key: "ci", value: "amber", sourceKind: "chat", count: 14, lastAt: ago(2) };

describe("signals.ts", () => {
  it("groups what's on hold by cause, naming a failing source", () => {
    const states = { deploy: state({ standing: blocked() }), probe: state({ rejectedWrites: 2, history: [{ startedAt: "", finishedAt: "", status: "failed", digest: "", steps: [] }] }) };
    expect(blockedCauses([deploy, probe, report], states)).toMatchObject([{ cause: "ci = red", held: [{ routine: { name: "deploy" }, also: "" }], failing: ["probe"] }]);
    expect(signalsBadge(states)).toBe(3);
  });
  it("names dates only for a weekly or rarer waiting run", () => {
    expect(heldSlotText("0 7 * * *", "2026-07-10T07:00:00Z", now, utc)).toEqual({ text: "today 07:00 run waiting", drop: "Drop this run" });
    expect(heldSlotText("0 7 * * 1", "2026-07-06T07:00:00Z", now, utc)).toEqual({ text: "Mon, Jul 6 07:00 run waiting · the next is Mon, Jul 13", drop: "Drop the Mon, Jul 6 run" });
  });
  it("an edit keeps a pin or an expiry still ahead; a gone signal starts from version 0", () => {
    const later = "2026-07-11T00:00:00.000Z";
    expect(ownerChange("edit", "ci", "ok", "1", entry({ expiresAt: later }), now)).toEqual({ action: "set", key: "ci", version: 3, value: "ok", expiresAt: later });
    expect(ownerChange("edit", "ci", "ok", "1", entry({ expiresAt: "2026-07-10T11:00:00.000Z" }), now)).toEqual({ action: "set", key: "ci", version: 3, value: "ok" });
    expect(ownerChange("edit", "ci", "ok", "1", entry({ pinned: true, pinExpiresAt: later }), now)).toEqual({ action: "pin", key: "ci", version: 3, value: "ok", pinExpiresAt: later });
    expect(ownerChange("pin", "ci", "ok", "1", undefined, now)).toEqual({ action: "pin", key: "ci", version: 0, value: "ok", pinExpiresAt: "2026-07-11T12:00:00.000Z" });
    expect(ownerChange("pin", "ci", "ok", "", undefined, now)).not.toHaveProperty("pinExpiresAt");
  });
  it("counts who a change releases and blocks", () => {
    expect(impactText("ci", null, [deploy, probe], [entry()], new Date())).toBe("Releases 1 (deploy) · blocks 0");
  });
  it("reads refused writes, and drafts only ones a declaration could hold", () => {
    expect(rejectionText(refusal)).toBe("tried to set ci = amber (not allowed) · value suggested by the model");
    expect(allowTarget(refusal)).toEqual({ routine: "probe", tab: "settings", prefillWrite: { key: "ci", value: "amber", sourceKind: "step", stepId: "s1" } });
    expect(allowTarget({ ...refusal, sourceKind: "watch", stepId: undefined }).prefillWrite).toEqual({ key: "ci", value: "amber", sourceKind: "poll" });
    expect(allowTarget({ ...refusal, value: "two words" })).toEqual({ routine: "probe", tab: "settings" });
  });
  it("lists the wiring, ends without a sprout included, and filters it", () => {
    expect(connectionLines([deploy, probe, report])).toEqual([
      { from: "deploy", via: "on ok, starts it", to: "report" }, { from: "probe", via: "holds while ci = red", to: "deploy" }, { via: "runs only when disk = ok", to: "report" },
    ]);
    expect(connectionLines([deploy, probe, report], "disk")).toHaveLength(1);
    const checker = sprout("checker", { steps: [{ kind: "chat", instruction: "x", id: "s1", route: { paths: [{ when: "ship", goto: "end" }] } }], then: [{ id: "c", target: "probe", action: "check", on: { route: "ship", stepId: "s1" } }] });
    expect(connectionLines([deploy, checker, report], "checks its")).toEqual([{ from: "checker", via: "on ship, checks its watch", to: "probe" }]);
  });
  it("a handoff reads in the past tense only once delivered; one that changed nothing is quiet (#1741)", () => {
    const text = (action: HandoffEvent["action"], status: HandoffEvent["status"]): string => handoffStatusText({ action, status });
    expect((["start", "queue", "check"] as const).map((a) => text(a, "delivered"))).toEqual(["started", "queued", "checked"]);
    expect((["pending", "held", "deduped", "refused", "failed", "starting"] as const).map((s) => text("check", s)))
      .toEqual(["check pending", "check held", "check deduped", "check refused", "check failed", "checking"]);
    expect([text("start", "held"), text("queue", "refused"), text("start", "starting")]).toEqual(["start held", "queue refused", "starting"]);
    expect(isQuietHandoff({ action: "start", status: "deduped" })).toBe(true);
    expect(isQuietHandoff({ action: "check", status: "delivered", reason: "nothing new · 3 already seen" })).toBe(true);
    expect(isQuietHandoff({ action: "check", status: "delivered", reason: "2 new, queued" })).toBe(false);
    expect(isQuietHandoff({ action: "check", status: "held", reason: "nothing new" })).toBe(false);
  });
});

(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class { observe(): void {} disconnect(): void {} };
const settle = (ms = 0): Promise<void> => act(async () => { for (let i = 0; i < 4; i++) await new Promise((r) => setTimeout(r, ms / 4)); }) as Promise<void>;
let pushStatus: ((s: CoreStatus) => void) | undefined;
let pending: SproutsTarget | undefined; // a link that opened the window
let link: (t: SproutsTarget) => Promise<void>;
let board: { signals: SignalEntry[]; events: HandoffEvent[]; rejections: SignalRejection[]; groups: GroupHold[]; fail: boolean };
let answer: (m: OwnerSignalMutation) => BoardSetResult;
let bean: Record<string, ReturnType<typeof vi.fn>>;
beforeEach(() => { pending = undefined; board = { signals: [entry()], events: [], rejections: [], groups: [], fail: false }; answer = () => ({ ok: true }); });
afterEach(() => { act(() => pushStatus?.({ kind: "local" })); for (const r of [...document.body.children]) act(() => render(null, r)); document.body.innerHTML = ""; });

const run = { id: "rec-1", startedAt: ago(60), finishedAt: ago(59), status: "ok", digest: "", steps: [{ kind: "chat", ok: true, summary: "one" }] };
const mount = async (routines: Routine[], states: Record<string, RoutineStateView>): Promise<HTMLElement> => {
  bean = {
    availableClis: vi.fn(async () => []), availableModels: vi.fn(async () => []), getPendingSproutsTarget: vi.fn(async () => pending),
    routinesList: vi.fn(async () => routines), routinesState: vi.fn(async () => states),
    onSproutsTarget: vi.fn((fn: (t: SproutsTarget) => void) => { link = async (t) => { await act(async () => fn(t)); await settle(); await settle(); }; }),
    onCoreStatus: vi.fn((fn: typeof pushStatus) => { pushStatus = fn; }), coreStatus: vi.fn(async () => ({ kind: "local" })),
    handshake: vi.fn(async () => ({ contract: 9, core: "1.0.0", platform: "darwin", capabilities: [] })),
    boardList: vi.fn(async ({ section }: BoardQuery) => { if (board.fail) throw new Error("database is locked"); return { section, items: board[section] }; }),
    boardSet: vi.fn(async (m: OwnerSignalMutation) => answer(m)), groupHold: vi.fn(async () => ({ ok: true })), openComponent: vi.fn(async () => {}),
    routinesRunNow: vi.fn(async () => ({ started: true })), routinesDropHeld: vi.fn(async () => true),
  };
  const lists = ["routinesBuilds", "listSkills", "listProjects", "destinationsList"];
  (window as unknown as { bean: unknown }).bean = new Proxy(bean, {
    get: (t, key: string) => t[key] ?? (key.startsWith("on") ? () => () => {} : async () => (lists.includes(key) ? [] : key === "getConfig" || key === "routinesSinkRecipients" ? {} : undefined)),
  });
  const root = document.createElement("div");
  document.body.append(root);
  act(() => render(h(RoutinesPanel, null), root));
  await settle();
  return root;
};
const railRow = (root: HTMLElement): HTMLElement | null => root.querySelector("[data-signals-row]");
const open = async (root: HTMLElement): Promise<void> => { await act(async () => { railRow(root)!.click(); }); await settle(); };
const find = (root: ParentNode, text: string): HTMLButtonElement | undefined => [...root.querySelectorAll("button")].find((b) => b.textContent === text);
const press = async (root: ParentNode, text: string): Promise<void> => { await act(async () => { find(root, text)!.click(); }); await settle(); };
const type = (root: HTMLElement, value: string): Promise<void> => act(async () => {
  const el = root.querySelector<HTMLInputElement>("[data-edit-focus]")!;
  el.value = value;
  el.dispatchEvent(new Event("input", { bubbles: true }));
}) as Promise<void>;

const attach = async (state: string, ops?: string[]): Promise<void> => {
  bean.handshake!.mockResolvedValue({ contract: 9, core: "1.0.0", platform: "linux", capabilities: [], ...(ops ? { ops } : {}) });
  await act(async () => { pushStatus!({ kind: "remote", host: "me@box", state } as CoreStatus); });
  await settle();
};

describe("Signals in Sprouts", () => {
  test("recent handoffs show a queued task and whether it merged (#1672)", async () => {
    const event = { source: "a", target: "b", runId: "r", edgeId: "q", action: "queue" as const, task: "Triage it", hopCount: 1, createdAt: ago(5) };
    board.events = [{ ...event, id: "2", status: "deduped", reason: "the same task was already waiting" }, { ...event, id: "1", status: "delivered" },
      { ...event, id: "0", action: "check", task: undefined, status: "delivered", reason: "2 new, queued" }];
    const root = await mount([sprout("a", { then: [{ id: "q", target: "b", action: "queue", task: "Triage it" }] }), sprout("b")], { a: state({ history: [{ ...run, id: "r" }] as RoutineStateView["history"] }) });
    await settle(40); await open(root);
    const rows = [...root.querySelectorAll("[data-handoff]")].map((el) => el.textContent);
    expect(rows[0]).toMatch(/queue deduped.*Triage it.*already waiting/);
    expect(rows[1]).toMatch(/queued.*Triage it/);
    expect(rows[2]).toMatch(/checked2 new, queued · .*a's run$/);
    expect([...root.querySelectorAll("[data-handoff]")].map((el) => [el.getAttribute("data-handoff"), el.classList.contains("bean-dash-handoff--quiet")]))
      .toEqual([["deduped", true], ["delivered", false], ["delivered", false]]);
    expect(root.querySelector("[data-connection]")!.textContent).toContain("on ok, queues a task");
  });

  test("a paused group resumes from here; one no sprout is in any more is cleared (#1671)", async () => {
    board.signals = [];
    board.groups = [{ group: "Left", pausedAt: ago(9), version: 7 }, { group: "Ops", pausedAt: ago(5), version: 3 }];
    const root = await mount([sprout("a", { group: "ops" })], {});
    await settle(40); await open(root); // the pause alone brings the Signals row
    const hold = (g: string): HTMLElement => root.querySelector(`[data-group-hold="${g}"]`)!;
    expect(hold("Left").textContent).toContain("no sprout is in it");
    await press(hold("Left"), "Clear");
    await press(hold("Ops"), "Resume");
    expect(bean.groupHold!.mock.calls).toEqual([[{ action: "resume", group: "Left", version: 7 }], [{ action: "resume", group: "Ops", version: 3 }]]);
  });

  test("no rail row until something uses signals; then it's never the default, and stays picked across polls", async () => {
    board.signals = [];
    const cold = await mount([sprout("plain")], { plain: state({ history: [run as never] }) });
    expect(railRow(cold)).toBeNull();
    board.signals = [entry()];
    await settle(5200);
    expect(railRow(cold)).not.toBeNull();
    expect(cold.querySelector(".bean-dash-title")).toBeNull();
    await open(cold);
    await settle(5200);
    expect(railRow(cold)!.getAttribute("aria-pressed")).toBe("true");
    expect(cold.querySelector(".bean-dash-title")!.textContent).toBe("Signals");
  }, 15_000);

  test("a refused edit keeps what was typed, across polls too; Set anyway writes against the new version", async () => {
    const root = await mount([deploy, probe], { deploy: state(), probe: state() });
    await open(root);
    await press(root, "Edit");
    expect(document.activeElement).toBe(root.querySelector("[data-edit-focus]"));
    await type(root, "ok");
    expect(root.textContent).toContain("Releases 1 (deploy) · blocks 0");
    expect(root.textContent).toContain("probe can set it too");
    board.signals = [entry({ value: "amber", version: 9 })];
    await settle(5200);
    expect(root.querySelector("[data-signal=ci]")!.textContent).toContain("ci = red");
    answer = (m) => ("version" in m && m.version === 9 ? { ok: true } : { conflict: true, current: board.signals[0]! });
    await press(root, "Save");
    expect(root.querySelector("[role=alert]")!.textContent).toContain("it's amber now");
    expect(root.querySelector<HTMLInputElement>("[data-edit-focus]")!.value).toBe("ok");
    expect(find(root, "Keep current")).toBeDefined();
    await press(root, "Set anyway");
    expect(bean.boardSet!.mock.calls.map(([m]) => (m as { version: number }).version)).toEqual([3, 9]);
    expect(root.querySelector("[data-signals-said]")!.textContent).toBe("ci is now ok");
    expect(document.activeElement).toBe(root.querySelector("[data-signal=ci]"));
  }, 15_000);

  test("a pin shows what the sprout says now, and Unpin & use adopts it; Clear previews first", async () => {
    board.signals = [entry({ value: "ok", setBy: "owner", pinned: true, shadow: { value: "red", by: "probe", at: ago(12) } })];
    const root = await mount([deploy, probe], { deploy: state(), probe: state() });
    await open(root);
    expect(root.textContent).toContain("Pinned ok · probe says red, 12m ago");
    await press(root, "Clear");
    expect(bean.boardSet).not.toHaveBeenCalled();
    expect(root.textContent).toContain("Releases 0 · blocks 0");
    await press(root, "Cancel");
    await press(root, "Unpin & use red");
    expect(bean.boardSet).toHaveBeenCalledWith({ action: "unpin", key: "ci", version: 3, shadowAt: board.signals[0]!.shadow!.at });
  });

  test("a waiting run can be forced or dropped, a refused write allowed or dismissed", async () => {
    board.rejections = [refusal];
    const slot = "2026-07-06T07:00:00.000Z";
    const root = await mount([deploy, probe], { deploy: state({ standing: blocked(slot) }), probe: state({ rejectedWrites: 1 }) });
    expect(railRow(root)!.querySelector(".bean-dash-row-badge")!.textContent).toBe("2");
    await open(root);
    expect(root.textContent).toContain("ci = red · holds 1");
    await press(root, "Run anyway");
    expect(bean.routinesRunNow).toHaveBeenCalledWith("deploy", true);
    await press(root, "Drop this run");
    expect(bean.routinesDropHeld).toHaveBeenCalledWith("deploy", slot);
    await press(root, "Allow…");
    expect(bean.openComponent).toHaveBeenLastCalledWith("routines", allowTarget(refusal));
    await press(root, "Dismiss");
    expect(bean.boardSet).toHaveBeenLastCalledWith({ action: "dismissRejection", id: "r1" });
  });

  test("an unreadable report says why, and can only be dismissed", async () => {
    board.rejections = [{ ...refusal, key: "", value: "record 1 isn't JSON", sourceKind: "command" }];
    const root = await mount([deploy, probe], { deploy: state(), probe: state({ rejectedWrites: 1 }) });
    await open(root);
    const row = root.querySelector("[data-signal-rejections] .bean-routines-coord-row")!;
    expect(row.textContent).toContain("probe sent a signal report Bean couldn't read: record 1 isn't JSON");
    expect([...row.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Dismiss"]);
  });

  test("a deep link highlights its signal; one that was never set opens ready to set", async () => {
    const root = await mount([deploy, report], { deploy: state(), report: state() });
    await link({ view: "signals", signal: "ci" });
    expect(root.querySelector("[data-signal=ci]")!.classList).toContain("bean-dash-signal--lit");
    await link({ view: "signals", signal: "disk" });
    await type(root, "ok");
    await press(root, "Save");
    expect(bean.boardSet).toHaveBeenCalledWith({ action: "set", key: "disk", version: 0, value: "ok" });
  });

  test("a link opens a fresh window on Signals; an open sprout keeps its unsaved edits behind the view", async () => {
    pending = { view: "signals", signal: "ci" };
    const root = await mount([deploy, probe], { deploy: state(), probe: state() });
    await settle();
    expect(root.querySelector("[data-signal=ci]")!.classList).toContain("bean-dash-signal--lit");
    const sproutRow = (): HTMLElement => [...root.querySelectorAll<HTMLElement>(".bean-routines-row")].find((r) => r.textContent!.includes("deploy"))!;
    await act(async () => sproutRow().click());
    await settle();
    expect(root.querySelector("[data-signals-said]")).toBeNull();
    const desc = (): HTMLTextAreaElement => root.querySelector(".bean-routines-desc-text")!;
    await act(async () => { desc().value = "not saved"; desc().dispatchEvent(new Event("input", { bubbles: true })); });
    await link({ view: "signals" });
    expect(root.querySelectorAll(".bean-skills-row--selected")).toHaveLength(1);
    expect(desc()).toBeNull();
    await act(async () => sproutRow().click());
    await settle();
    expect(desc().value).toBe("not saved");
  });

  test("a sprout being described waits behind the view, by the rail and by a link", async () => {
    const root = await mount([deploy, probe], { deploy: state(), probe: state() });
    bean.routinesDraftBrief = vi.fn(async () => ({ brief: { name: "drafted", trigger: "schedule", cron: "0 8 * * *", steps: [], sinks: {}, missing: [] }, tools: [] }));
    await press(root, "+ New sprout");
    const fill = (sel: string, value: string): Promise<void> => act(async () => {
      const el = root.querySelector<HTMLInputElement>(sel)!;
      el.value = value;
      el.dispatchEvent(new Event("input", { bubbles: true }));
    }) as Promise<void>;
    await fill(".bean-rb-sentence", "watch the build");
    await press(root, "Draft ↵");
    await fill(".bean-rb-name", "renamed");
    for (const go of [() => open(root), () => link({ view: "signals", signal: "ci" })]) {
      await go();
      expect(root.querySelector(".bean-dash-title")!.textContent).toBe("Signals");
      expect(root.querySelector<HTMLElement>(".bean-rb")!.parentElement!.style.display).toBe("none");
      expect(root.querySelectorAll(".bean-skills-row--selected")).toHaveLength(1);
      await act(async () => root.querySelector<HTMLElement>("[data-describing-row]")!.click());
      await settle();
      expect(root.querySelector(".bean-dash-title")).toBeNull();
      expect(root.querySelector<HTMLElement>(".bean-rb")!.parentElement!.style.display).toBe("contents");
      expect(root.querySelector<HTMLTextAreaElement>(".bean-rb-sentence")!.value).toBe("watch the build");
      expect(root.querySelector<HTMLInputElement>(".bean-rb-name")!.value).toBe("renamed");
    }
  });

  test("a failed read says so with Retry, never an empty list", async () => {
    board.fail = true;
    const root = await mount([deploy], { deploy: state() });
    await open(root);
    expect(root.querySelector(".bean-read-failed")!.textContent).toContain("database is locked");
    expect(root.textContent).not.toContain("No signal is set");
    board.fail = false;
    await press(root, "Retry");
    expect(root.querySelector(".bean-read-failed")).toBeNull();
  });

  // Last two: they swap the window's cached handshake.
  test("away freezes the last values with their time; an older core gets the wiring and no controls", async () => {
    const root = await mount([deploy, probe], { deploy: state(), probe: state() });
    await attach("reconnecting");
    await attach("attached", ["boardList", "boardSet"]);
    await open(root);
    await attach("reconnecting");
    expect(root.querySelector(".bean-dash-header-sub")!.textContent).toMatch(/as of \d\d:\d\d$/);
    expect(find(root, "Edit")!.disabled).toBe(true);
    expect(root.textContent).toContain("ci = red");
    await attach("attached");
    expect(root.textContent).toContain("This core ignores holds and handoffs");
    expect(["Edit", "Pin", "Clear"].map((b) => find(root, b))).toEqual([undefined, undefined, undefined]);
    expect(root.querySelectorAll("[data-connection]")).toHaveLength(2);
  });

  test("a core that can't pause groups is never asked for them (#1671)", async () => {
    board.groups = [{ group: "Ops", pausedAt: ago(5), version: 3 }];
    const root = await mount([sprout("a", { group: "Ops" })], {});
    await attach("reconnecting"); // each attach reads the ops again
    await attach("attached", ["boardList", "boardSet"]);
    bean.boardList!.mockClear();
    await settle(40);
    await open(root);
    expect(root.querySelector("[data-group-hold]")).toBeNull();
    expect(bean.boardList!.mock.calls.some(([q]) => (q as BoardQuery).section === "groups")).toBe(false);
  });
});
