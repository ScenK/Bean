// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import type { Routine, WorkDetail, WorkListFilter, WorkPage, WorkRow } from "@bean/core";
import type { RoutineStateView } from "@bean/host";
import type { DashboardTarget } from "../src/channels.js";
import { DashboardWindow } from "../src/renderer/components/dashboard/DashboardWindow.js";
import { checksOf, closedBy, foldText, headingOf, idleText, movingView, recentSince, runOf, showRows, titleOf, trackedText, undrawn, undrawnText, waitingView } from "../src/renderer/components/dashboard/desk.js";

const now = new Date(2026, 11, 27, 14, 32);
const at = (d: number, hour: number, min = 0): string => new Date(2026, 11, d, hour, min).toISOString();
const work = (id: string, extra: Partial<WorkRow> = {}): WorkRow => ({
  id, title: id, state: "waiting", openChildren: [], createdAt: at(27, 9), updatedAt: at(27, 12),
  leg: { id: `${id}-leg`, routine: "Dev", runId: `${id}-run`, startedAt: at(27, 11), finishedAt: at(27, 12, 4) }, ...extra,
});
const sprout = (name: string, extra: Partial<Routine> = {}): Routine => ({ name, enabled: true, sinks: {}, steps: [{ kind: "chat", instruction: "go" }], ...extra });
const state = (extra: Partial<RoutineStateView> = {}): RoutineStateView => ({ history: [], running: false, runningCount: 0, ...extra });
const run = (extra: object): RoutineStateView["history"][number] => ({ startedAt: at(27, 9), finishedAt: at(27, 9, 1), status: "ok", steps: [], ...extra }) as unknown as RoutineStateView["history"][number];

describe("Desk text (#1786)", () => {
  it("the heading never says nothing waits when something does", () => {
    const waiting = [{ project: "Bean", count: 2 }, { count: 1 }];
    expect(headingOf(waiting, undefined)).toEqual({ text: "3 things need you", elsewhere: 0 });
    expect(headingOf(waiting, "Bean")).toEqual({ text: "2 things in Bean need you", elsewhere: 1 });
    expect(headingOf(waiting, "Atlas")).toEqual({ text: "Nothing in Atlas needs you", elsewhere: 3 });
    expect(headingOf([], undefined).text).toBe("Nothing needs you");
    expect(headingOf([{ count: 1 }], undefined).text).toBe("1 thing needs you");
  });

  it("a chat's title loses the agent it was for and shortens GitHub links; any other title stays", () => {
    const chat = { startedAt: at(27, 9) };
    const shown = (title: string): string => titleOf(work("w", { title, chat }));
    expect(shown("@claude https://github.com/ScenK/Bean/discussions/1768 因为我们…")).toBe("#1768 因为我们…");
    expect(shown("@claude @codex看 https://github.com/o/r/pull/12/files#diff-1，对吗")).toBe("看 #12，对吗");
    expect(shown("see https://github.com/o/r/issues/17…")).toBe("see https://github.com/o/r/issues/17…");
    expect(shown("@claude")).toBe("@claude");
    expect(shown("@claude-fan mail")).toBe("@claude-fan mail");
    expect(titleOf(work("w", { title: "@claude https://github.com/o/r/pull/1" }))).toBe("@claude https://github.com/o/r/pull/1");
  });

  it("every waiting state has its word and actions", () => {
    const said = (extra: Partial<WorkRow>): string => { const v = waitingView(work("w", extra), now); return [v.word, ...v.actions].join(" "); };
    expect(said({ ask: "decide", url: "https://x.test/1" })).toBe("Needs your answer ticket");
    expect(said({ ask: "decide" })).toBe("Needs your answer open");
    expect(said({ ask: "decide", url: "https://x.test/1", answerable: true })).toBe("Needs your answer answer");
    expect(said({ ask: "stuck", stuck: "check" })).toBe("Stopped by a check open");
    expect(said({ ask: "stuck", stuck: "cancelled" })).toBe("Cancelled dismiss");
    expect(said({ ask: "stuck", stuck: "handoff" })).toBe("Not handed on dismiss");
    expect(said({ ask: "stuck", stuck: "failed" })).toBe("Failed retry open");
    expect(said({ ask: "stuck", stuck: "interrupted" })).toBe("Interrupted retry open");
    expect(said({ ask: "stuck", stuck: "stopped" })).toBe("Stopped retry dismiss");
    expect(said({ ask: "stuck", stuck: "stalled" })).toBe("Stalled open");
    expect(said({ ask: "accept" })).toBe("Ready to accept review");
    expect(said({ ask: "read" })).toBe("Ready to read read");
    expect(said({ ask: "stuck", stuck: "stalled", leg: undefined })).toBe("Stalled open");
    // A script link is no ticket.
    expect(said({ ask: "decide", url: "javascript:alert(1)" })).toBe("Needs your answer open");
  });

  it("says since when it stalled, what is still open, and that a retry is under way", () => {
    const leg = { id: "l", routine: "Dev", startedAt: at(25, 11), finishedAt: at(25, 12, 4) };
    expect(waitingView(work("w", { ask: "stuck", stuck: "stalled", reason: "Nothing has picked this up for 2 days", leg }), now).line)
      .toBe("Nothing has picked this up for 2 days. Last: Dev finished Dec 25, 12:04.");
    expect(waitingView(work("w", { ask: "accept", openChildren: [{ id: "c", ref: "o/r#1766", title: "c" }] }), now).more).toBe("1 still open: #1766");
    const again = waitingView(work("w", { ask: "stuck", stuck: "failed", queued: true }), now);
    expect(again).toMatchObject({ more: "Queued to run again.", actions: ["open"] });
  });

  it("each state of In progress", () => {
    expect(movingView(work("w", { running: { who: "codex", step: 2, steps: 4, startedAt: at(27, 14, 14) } }), now, "Codex")).toEqual({ line: "Step 2 of 4 · Codex · 18 min", actions: ["stop"] });
    expect(movingView(work("w"), now)).toEqual({ line: "Dev finished at 12:04. Waiting for the next sprout.", actions: [] });
    expect(movingView(work("w", { hold: { text: "Codex quota is low", canForce: true } }), now)).toEqual({ line: "On hold: Codex quota is low", actions: ["runAnyway"] });
    expect(movingView(work("w", { hold: { text: "ci = red", canForce: false, signal: "ci" } }), now).actions).toEqual(["signal"]);
    expect(movingView(work("w", { hold: { text: "Dev is turned off, so this won't start.", canForce: false, off: true } }), now)).toEqual({ line: "Dev is turned off, so this won't start.", actions: [] });
  });

  it("opens the run as its record has it", () => {
    expect(runOf(work("w").leg!, { Dev: state({ history: [run({ id: "w-run", startedAt: "S" })] }) })).toEqual({ routine: "Dev", startedAt: "S" });
    expect(runOf(work("w").leg!, {})).toEqual({ routine: "Dev", startedAt: at(27, 11) });
    expect(runOf({ startedAt: "S" }, {})).toBeUndefined();
  });

  it("counts the sprouts that found nothing, apart from the watches that can't check", () => {
    const watch = { kind: "feed", url: "https://x.test/f" } as const;
    const routines = [sprout("quiet"), sprout("found"), sprout("watch", { watch }), sprout("bad", { watch }), sprout("off", { enabled: false }), sprout("never")];
    const quiet = run({ quiet: "nothing" });
    expect(checksOf(routines, {
      quiet: state({ history: [quiet] }), found: state({ history: [quiet, run({})] }), watch: state({ lastPoll: at(27, 14) }),
      bad: state({ lastPoll: at(27, 14), pollError: "401" } as Partial<RoutineStateView>), off: state({ history: [quiet] }), never: state(),
    }, now)).toEqual({ quiet: 2, failing: ["bad"] });
  });

  it("tracks from the first work, and looks back a day at least", () => {
    expect(trackedText(undefined, now)).toBe("Work is tracked from today, Dec 27. Earlier runs are in each sprout's History.");
    expect(trackedText(at(24, 9), now)).toBe("Work is tracked from Dec 24. Earlier runs are in each sprout's History.");
    expect(recentSince(undefined, now)).toBe(at(26, 14, 32));
    expect(recentSince(at(27, 14), now)).toBe(at(26, 14, 32));
    expect(recentSince(at(20, 8), now)).toBe(at(20, 8));
  });
});

describe("showRows", () => {
  const ids = (rows: ReturnType<typeof showRows>): string[] => rows.map((r) => r.row.id + (r.gone ? " gone" : ""));
  const [a, b, c] = [work("a"), work("b"), work("c")];
  it("held rows keep their place with their newest text; new ones wait", () => {
    const first = showRows([], [a, b], false, new Set());
    const held = showRows(first, [c, { ...b, title: "B2" }], true, new Set());
    expect(ids(held)).toEqual(["a gone", "b"]);
    expect(held[1]!.row.title).toBe("B2");
    expect(ids(showRows(first, [c, b], true, new Set(["a"])))).toEqual(["b"]);
    expect(ids(showRows(held, [c, b], false, new Set()))).toEqual(["c", "b"]);
  });
  it("Show more adds the next page below held rows", () => {
    const first = showRows([], [a, b], false, new Set());
    expect(ids(showRows(first, [b, c], true, new Set(), true))).toEqual(["a gone", "b", "c"]);
  });
  it("counts each work a hold leaves out, once", () => {
    const rows = showRows([], [a, b], false, new Set());
    const none = { rows: [], next: [] };
    expect(undrawn([{ rows, next: [a, b] }, none])).toBe(0);
    expect(undrawn([{ rows: showRows(rows, [b, c], true, new Set()), next: [b, c] }, { rows: [], next: [c] }])).toBe(1);
    // It moved to another held section: its old row says so, its new one waits.
    expect(undrawn([{ rows: showRows(rows, [b], true, new Set()), next: [b] }, { rows: [], next: [a] }])).toBe(1);
    expect([1, 2].map(undrawnText)).toEqual(["1 new. It shows when you leave the list.", "2 new. They show when you leave the list."]);
  });
  it("folds more than three reports", () => {
    const reads = [19, 20, 21, 22].map((d) => work(`r${d}`, { ask: "read", leg: { id: "l", startedAt: at(d, 8), finishedAt: at(d, 9) } }));
    expect(showRows([], [a, ...reads.slice(1)], false, new Set()).some((r) => r.folded)).toBe(false);
    expect(showRows([], [a, ...reads], false, new Set()).map((r) => r.folded ?? false)).toEqual([false, true, true, true, true]);
    expect(foldText(reads)).toBe("4 reports to read, oldest Dec 19");
  });
});

describe("a chat's work (#1792)", () => {
  const chat = (id: string, extra: Partial<WorkRow> = {}, running = false): WorkRow =>
    work(id, { leg: undefined, chat: { threadId: `${id}-chat`, agent: "codex", startedAt: at(27, 14, 27), ...(running ? { running: true as const } : {}) }, ...extra });

  it("offers its chat, and Done while no agent works in it", () => {
    expect(waitingView(chat("a", { ask: "read", reason: "Codex finished" }), now)).toEqual({ word: "Ready to read", line: "Codex finished", actions: ["openChat", "done"] });
    expect(waitingView(chat("a", { ask: "stuck", stuck: "interrupted", reason: "Bean stopped" }), now)).toMatchObject({ word: "Interrupted", actions: ["openChat", "done"] });
    expect(waitingView(chat("a", { ask: "decide", reason: "Plan is waiting for your OK at step 3 of 5" }, true), now)).toEqual({ word: "Waiting for you", line: "Plan is waiting for your OK at step 3 of 5", actions: ["openChat"] });
    expect(movingView(chat("a", { state: "moving", reason: "Codex is working" }, true), now)).toEqual({ line: "Codex is working · 5 min", actions: ["openChat"] });
    expect(movingView(chat("a", { state: "moving", reason: "Your turn" }), now)).toEqual({ line: "Your turn", actions: ["openChat", "done"] });
    expect(closedBy(chat("a", { state: "closed", closeReason: "accepted" }))).toBe("Done");
  });

  it("folds after an idle day, never while an agent works, and its answers aren't reports", () => {
    const old = { state: "moving" as const, updatedAt: at(26, 14, 32) };
    const folded = (rows: WorkRow[]) => showRows([], rows, false, new Set(), false, now).filter((r) => r.folded).map((r) => r.row.id);
    expect(folded([chat("idle", old), chat("busy", old, true), chat("fresh", { state: "moving" }), work("sprout", old)])).toEqual(["idle"]);
    expect(folded(["a", "b", "c", "d"].map((id) => chat(id, { ask: "read" })))).toEqual([]);
    expect([idleText(1), idleText(9)]).toEqual(["1 idle chat", "9 idle chats"]);
  });
});

describe("Dashboard window", () => {
  const hits: unknown[][] = [];
  let lists: Record<WorkListFilter["section"] & string, WorkRow[]>;
  let extra: Partial<WorkPage> = {};
  let fail = false;
  let answer: unknown;
  let details: Record<string, WorkDetail> = {};
  let history: RoutineStateView["history"] = [];
  let handshake: object;
  let status: (s: unknown) => void = () => {};
  let push: (t: DashboardTarget) => void = () => {};
  let root: HTMLElement;
  const flush = async (): Promise<void> => { for (let i = 0; i < 10; i++) await act(async () => { await Promise.resolve(); }); };
  const poll = async (): Promise<void> => { await act(async () => { vi.advanceTimersByTime(5000); }); await flush(); };
  const find = (text: string): HTMLElement => [...root.querySelectorAll<HTMLElement>(".bean-desk-app button")].find((b) => b.getAttribute("aria-label") === text || b.textContent!.trim().startsWith(text))!;
  const click = async (text: string): Promise<void> => { await act(async () => { find(text).click(); }); await flush(); };
  const rows = (section: string): (string | undefined)[] => [...root.querySelectorAll<HTMLElement>(`[data-section=${section}] [data-row]`)].map((r) => r.dataset.row);
  const text = (sel: string): string => root.querySelector(sel)?.textContent ?? "";

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
    (globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class { observe(): void {} disconnect(): void {} };
    localStorage.clear();
    hits.length = 0; history = []; handshake = { capabilities: [], ops: ["workList"], workRows: true }; extra = {}; fail = false; answer = { ok: true }; details = {};
    lists = { waiting: [], moving: [], recent: [], run: [] } as unknown as typeof lists;
    const fixed: Record<string, unknown> = {
      getTheme: "hearth", coreStatus: { kind: "local" }, routinesList: [sprout("Dev")],
      listProjects: [{ name: "Bean", path: "/b" }, { name: "Atlas", path: "/a" }], listMemories: [], memoryOwnerIds: [], boardList: { section: "signals", items: [] },
    };
    (window as unknown as { bean: unknown }).bean = new Proxy({}, {
      get: (_t, key: string) => {
        if (key === "workList") return async (f: WorkListFilter): Promise<WorkPage> => {
          if (f.section === "run") hits.push(["run", f.run]);
          if (fail) throw new Error("disk is busy");
          const all = lists.waiting;
          const items = (lists[f.section as keyof typeof lists] ?? []).filter((w) => f.project === undefined || w.project === f.project);
          const waiting = [...new Set(all.map((w) => w.project))].map((project) => ({ ...(project ? { project } : {}), count: all.filter((w) => w.project === project).length }));
          return { items, waiting, queued: [], undeclared: [], hidden: 0, bytes: 0, ...extra };
        };
        if (key === "workAct" || key === "openComponent") return async (...args: unknown[]) => { hits.push([key, ...args]); return answer; };
        if (key === "workGet") return async (id: string) => details[id] ?? { gone: true };
        if (key === "handshake") return async () => handshake;
        if (key === "routinesState") return async () => ({ Dev: state({ history }) });
        if (key === "onCoreStatus") return (fn: (s: unknown) => void) => { status = fn; };
        if (key === "onDashboardTarget") return (fn: typeof push) => { push = fn; };
        if (key.startsWith("on")) return () => () => {};
        return async () => fixed[key];
      },
    });
    root = document.createElement("div");
    document.body.append(root);
  });
  afterEach(async () => {
    await act(async () => status({ kind: "local" }));
    act(() => render(null, root));
    document.body.innerHTML = "";
    vi.useRealTimers();
  });
  const mount = async (): Promise<void> => { act(() => render(h(DashboardWindow, null), root)); await flush(); };

  it("opens on the Desk, and a filter still says what waits elsewhere", async () => {
    lists.waiting = [work("a", { ask: "stuck", stuck: "check", project: "Bean" })];
    act(() => render(h(DashboardWindow, null), root));
    await flush();
    expect(find("Desk").getAttribute("aria-current")).toBe("page");
    expect(text(".bean-desk-heading")).toBe("1 thing needs you");
    await click("Atlas");
    expect(text(".bean-desk-heading") + text(".bean-desk-sub")).toBe("Nothing in Atlas needs you.1 in other projects. Show all");
    await click("Show all");
    expect(rows("waiting")).toEqual(["a"]);
  });

  it("a chat's row opens its chat by id and closes with Done; idle ones open from one line (#1792)", async () => {
    const chat = { threadId: "t1", agent: "codex" as const, startedAt: at(27, 11) };
    lists.waiting = [work("a", { ask: "read", entryId: "a-leg", leg: undefined, chat })];
    lists.moving = [work("b", { state: "moving", leg: undefined, chat, updatedAt: "2026-01-01T00:00:00.000Z" })];
    const opened: unknown[][] = [];
    const bean = window.bean;
    (window as unknown as { bean: unknown }).bean = new Proxy({}, { get: (_t, k: string) => (k === "openChatSynced" ? (...args: unknown[]) => { opened.push(args); } : bean[k as keyof typeof bean]) });
    await mount();
    await click("Open chat: a");
    expect(opened).toEqual([["desktop", "t1"]]);
    await click("Done: a");
    expect(rows("moving")).toEqual(["idle"]);
    await click("▸ 1 idle chat");
    expect(rows("moving")).toEqual(["idle", "b"]);
    await click("Done: b");
    expect(hits).toEqual([["workAct", "a", { kind: "done", entryId: "a-leg" }], ["workAct", "b", { kind: "done" }]]);
  });

  it("a refresh under the pointer moves no row, and the heading stays true", async () => {
    const [a, b, c] = ["a", "b", "c"].map((id) => work(id, { ask: "stuck", stuck: "cancelled" }));
    lists.waiting = [b!, c!];
    await mount();
    const section = root.querySelector("[data-section=waiting]")!;
    act(() => { section.dispatchEvent(new MouseEvent("mouseenter")); });
    lists.waiting = [a!, c!, work("d", { ask: "stuck", stuck: "cancelled" })];
    await poll();
    expect(rows("waiting")).toEqual(["b", "c"]);
    expect(text(".bean-desk-heading")).toBe("3 things need you");
    expect(text(".bean-desk-sub")).toBe("2 new. They show when you leave the list.");
    expect(text("[role=status]")).toBe("");
    await click("Close without finishing: b"); // gone: nothing to act on
    expect(hits).toEqual([]);
    act(() => { section.dispatchEvent(new MouseEvent("mouseleave")); });
    expect(rows("waiting")).toEqual(["a", "c", "d"]);
    expect(text(".bean-desk-sub")).not.toContain("new");
  });

  it("the pointer on In progress holds the empty list above it, and the line says what waits", async () => {
    await mount();
    expect(text(".bean-desk-sub")).toContain("Work is tracked from");
    const section = root.querySelector("[data-section=moving]")!;
    act(() => { section.dispatchEvent(new MouseEvent("mouseenter")); });
    lists.waiting = [work("a", { ask: "stuck", stuck: "cancelled" })];
    lists.recent = [work("done", { state: "closed", closeReason: "auto" })]; // below the pointer: drawn, not counted
    await poll();
    expect([rows("waiting"), rows("recent")]).toEqual([[], ["done"]]);
    expect(text(".bean-desk-heading")).toBe("1 thing needs you");
    expect(text(".bean-desk-sub")).toBe("1 new. It shows when you leave the list.");
    fail = true;
    await poll();
    expect(text(".bean-desk-sub")).toMatch(/^Couldn't refresh\./);
    await act(async () => status({ kind: "remote", state: "reconnecting", host: "devbox" }));
    expect(text(".bean-desk-sub")).toMatch(/^Reconnecting to devbox/);
    act(() => { section.dispatchEvent(new MouseEvent("mouseleave")); });
    expect(rows("waiting")).toEqual(["a"]);
  });

  it("with a filter on, the line says both what is new and what waits elsewhere", async () => {
    const stuck = { ask: "stuck", stuck: "cancelled" } as const;
    lists.waiting = [work("x", { ...stuck, project: "Atlas" })];
    await mount();
    await click("Bean");
    act(() => { root.querySelector("[data-section=waiting]")!.dispatchEvent(new MouseEvent("mouseenter")); });
    lists.waiting = [...lists.waiting, work("a", { ...stuck, project: "Bean" })];
    await poll();
    expect(text(".bean-desk-sub")).toBe("1 new · 1 in other projects. Show all");
  });

  it("asks before a stop that ends other work too", async () => {
    lists.moving = [work("a", { state: "moving", running: { who: "codex", step: 1, steps: 1, startedAt: at(27, 14) } })];
    await mount();
    answer = { refused: "This run works on others", others: [{ id: "x", title: "Other" }] };
    await click("Stop: a");
    expect(text(".bean-desk-confirm")).toContain("This run also works on Other.");
    answer = { ok: true };
    await click("Stop all 2");
    expect(hits.map((x) => x[2])).toEqual([{ kind: "stop", entryId: "a-leg" }, { kind: "stop", entryId: "a-leg", all: true }]);
    expect(text("[role=status]")).toBe("Stopping it.");
  });

  it("keeps the rows when a refresh fails, and turns actions off while the core is away", async () => {
    lists.waiting = [work("a", { ask: "stuck", stuck: "cancelled" })];
    await mount();
    fail = true;
    await poll();
    expect(text(".bean-desk-sub")).toMatch(/^Couldn't refresh\. Showing \d\d:\d\d\. Retry$/);
    expect(rows("waiting")).toEqual(["a"]);
    await act(async () => status({ kind: "remote", state: "reconnecting", host: "devbox" }));
    expect(text(".bean-desk-sub")).toMatch(/^Reconnecting to devbox… Showing \d\d:\d\d\.$/);
    await click("Close without finishing: a");
    expect(hits).toEqual([]);
  });

  it("Review opens the work, and Open the run goes to the leg's own in Sprouts, by its record's start", async () => {
    const early = new Date(2026, 11, 26, 9).toISOString();
    history = [run({ id: "a-run", startedAt: early })];
    lists.waiting = [work("a", { ask: "accept" })];
    details = { a: { work: lists.waiting[0]!, entries: [{ id: "a", workId: "a", kind: "leg", status: "ok", routine: "Dev", runId: "a-run", startedAt: at(26, 8), finishedAt: early, payload: {} }], older: 0, children: [], files: [] } };
    await mount();
    await click("Review: a");
    expect(text("h1")).toBe("a");
    await click("DevFinished");
    await click("Open the run");
    expect(hits).toEqual([["openComponent", "routines", { run: { routine: "Dev", startedAt: early } }]]);
    expect(text("h1")).toBe("a");
  });

  it("a link opens the work of its run, a list when it did several, else the run in Sprouts (#1795, #1797)", async () => {
    const accepted = work("done", { state: "closed", closeReason: "accepted", closedAt: at(27, 13) });
    const page = (w: WorkRow): WorkDetail => ({ work: w, entries: [], older: 0, children: [], files: [] });
    details = { done: page(accepted), w1: page(work("w1", { ask: "read" })) };
    await mount();
    const go = async (t: DashboardTarget): Promise<void> => { await act(async () => push(t)); await flush(); };
    // Accepted since the notification was shown.
    lists.run = [accepted];
    await go({ run: { runId: "r1" } });
    expect(hits).toEqual([["run", { runId: "r1" }]]);
    expect([text("h1"), text(".bean-desk-word")]).toEqual(["done", "You accepted it"]);

    lists.run = [1, 2, 3, 4, 5].map((n) => work(`w${n}`, { ask: "read" }));
    await go({ run: { runId: "r5" } });
    expect(text("h1")).toBe("This run worked on 5 things");
    expect(document.activeElement?.tagName).toBe("H1");
    await click("w1");
    expect(text("h1")).toBe("w1");
    await click("Back to This run");
    expect(text("h1")).toBe("This run worked on 5 things");
    await go({ work: "done" });
    expect(text("h1")).toBe("done");

    lists.run = [];
    hits.length = 0;
    await go({ run: { runId: "quiet-run" } });
    expect(hits.at(-1)).toEqual(["openComponent", "routines", { run: { runId: "quiet-run" }, noWork: true }]);

    // An older core refuses the lookup: the run itself, without a claim about its work.
    fail = true;
    await go({ run: { runId: "r1" } });
    expect(hits.at(-1)).toEqual(["openComponent", "routines", { run: { runId: "r1" } }]);
  });

  it("a slow lookup doesn't pull the owner back from where they went", async () => {
    await mount();
    lists.run = [work("late")];
    act(() => { push({ run: { runId: "r1" } }); });
    act(() => { find("Library").click(); });
    await flush();
    expect(text("h1")).toBe("Library");
  });

  it("a core whose rows don't name their run gets no Desk: it says so, and links and runs go to Sprouts", async () => {
    await act(async () => status({ kind: "remote", state: "reconnecting", host: "devbox" }));
    handshake = { capabilities: [], ops: ["workList"] };
    await act(async () => status({ kind: "remote", state: "attached", host: "devbox" }));
    act(() => render(h(DashboardWindow, null), root));
    await flush();
    expect((find("Desk") as HTMLButtonElement).disabled).toBe(true);
    expect(root.querySelector("[aria-current]")).toBeNull();
    expect(text("main")).toContain("That isn't available on remote cores");
    await click("Open Sprouts");
    await act(async () => push({ run: { runId: "r1" } }));
    await act(async () => push({ work: "w1" }));
    await flush();
    expect(hits).toEqual([["openComponent", "routines"], ["openComponent", "routines", { run: { runId: "r1" } }]]);
  });

  it("a work on hold opens the signal it waits on, from its row and its page (#1796)", async () => {
    const held = work("w", { state: "moving", hold: { text: "ci = red", canForce: false, signal: "ci" } });
    lists.moving = [held];
    details.w = { work: held, entries: [], older: 0, children: [], files: [] };
    await mount();
    await click("See the signal: w");
    const opened = ["openComponent", "routines", { view: "signals", signal: "ci" }];
    expect(hits).toEqual([opened]);
    await click("w");
    await click("See the signal");
    expect(hits).toEqual([opened, opened]);
  });

  it("Set ending opens the sprout's Recipe tab", async () => {
    extra = { undeclared: [{ routine: "Dev", count: 12 }] };
    await mount();
    expect(text("[data-section=recent]")).toContain("Dev finished 12 times · no ending set");
    await click("Set ending: Dev");
    expect(hits).toEqual([["openComponent", "routines", { routine: "Dev", tab: "recipe" }]]);
  });
});
