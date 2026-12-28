// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import type { QuestionSettlement, Routine, WorkEntry, WorkFile, WorkFileKind, WorkLeg, WorkQuestion, WorkRow } from "@bean/core";
import { deadlineText } from "../src/renderer/components/dashboard/answers.js";
import { WorkPage } from "../src/renderer/components/dashboard/WorkPage.js";
import type { Desk } from "../src/renderer/components/dashboard/use-desk.js";
import { entryView, filesFor, notesOf, onItsWay, refusedText, sentText, sizeText, type Detail } from "../src/renderer/components/dashboard/work-page.js";

const now = new Date(2026, 11, 27, 18);
const at = (hour: number, min = 0, d = 27): string => new Date(2026, 11, d, hour, min).toISOString();
const file = (name: string, entryId = "e1", bytes = 2_500_000): WorkFile => ({ id: `f-${name}`, entryId, name, kind: name.split(".").at(-1) as WorkFileKind, bytes });
const leg = (id: string, extra: Partial<WorkLeg> = {}): WorkLeg => ({ id, workId: "w", kind: "leg", status: "ok", routine: "Check", startedAt: at(9), finishedAt: at(10), payload: {}, ...extra });
const row = (extra: Partial<WorkRow> = {}): WorkRow => ({
  id: "w", title: "Run once", state: "waiting", ask: "accept", entryId: "e1", ref: "o/r#1737", url: "https://x.test/1737", summary: "It holds up.",
  sendTo: { name: "Dev" }, openChildren: [], createdAt: at(8), updatedAt: at(10), leg: { id: "e1", routine: "Check", startedAt: at(9), finishedAt: at(10) }, ...extra,
});
const detail = (extra: Partial<Detail> = {}): Detail => ({ work: row(), entries: [leg("e1")], older: 0, children: [], files: [], deliverable: "e1", ...extra });
const sprout = (name: string, extra: Partial<Routine> = {}): Routine => ({ name, enabled: true, sinks: {}, steps: [], ...extra });

describe("work page text (#1787)", () => {
  it("shows the result's files by kind, and keeps other runs' apart", () => {
    const got = filesFor({ deliverable: "e1", files: [file("a.png"), file("b.md", "e1", 900), file("c.html"), file("d.mp4"), file("big.md"), file("old.png", "e0")] });
    expect(Object.fromEntries(Object.entries(got).map(([k, v]) => [k, v.map((f: WorkFile) => f.name)])))
      .toEqual({ media: ["d.mp4", "a.png"], reports: ["b.md"], listed: ["c.html", "big.md"], earlier: ["old.png"] });
    expect([sizeText(2_500_000), sizeText(900), sizeText(50_000)]).toEqual(["2.4 MB", "1 KB", "49 KB"]);
  });

  it("says where a comment went, and that nothing was sent when the work changed", () => {
    const ok = { ok: true, work: row() } as const;
    expect(sentText("Dev", { ...ok, started: "queued", ahead: 3 })).toBe("Sent to Dev, 3 tasks ahead of it.");
    expect(sentText("Dev", { ...ok, started: "queued", ahead: 0 })).toBe("Sent to Dev.");
    expect(sentText("Dev", { ...ok, started: "started" })).toBe("Sent to Dev. It has started.");
    expect(refusedText("This changed while you were looking")).toBe("This changed while you were looking. Nothing was sent.");
    expect(refusedText("Can't retry: x")).toBe("Can't retry: x.");
  });

  it("knows whether the work is still on its way after an answer (#1820)", () => {
    const stalled = row({ ask: "stuck" });
    delete stalled.entryId;
    const works = [row({ state: "moving" }), row(), row({ entryId: "e2" }), stalled, row({ state: "closed" })];
    expect(works.map((w) => onItsWay(w, "e1"))).toEqual([true, true, false, false, false]);
  });

  it("notes what changed since, a missing ticket and files that weren't kept", () => {
    const watch = { kind: "feed", url: "https://x.test/f" } as const;
    const { ref: _ref, ...noTicket } = row();
    const d = detail({
      work: noTicket, changed: [{ id: "c", name: "o/r#1766", at: at(17, 26) }, { name: "Dev", at: at(9, 5, 26) }],
      entries: [leg("e1", { payload: { notKept: [{ name: "a.zip", reason: "it is a zip" }, { name: "b.mp4", reason: "it is over 10 MB" }] } })],
    });
    expect(notesOf(d, [sprout("Check", { watch })], now)).toEqual([
      "Changed since this was recorded: #1766 finished at 17:26, Dev finished Dec 26, 09:05.",
      "Not linked to a ticket. Its watch doesn't send one.",
      "2 files weren't kept: a.zip (it is a zip), b.mp4 (it is over 10 MB).",
    ]);
    expect(notesOf(detail(), [sprout("Check", { watch })], now)).toEqual([]);
  });

  it("lists who did what, when, with the result", () => {
    const base = { workId: "w", startedAt: at(11), finishedAt: at(11) };
    const said = (e: WorkEntry): string => { const v = entryView(e, now); return [v.when, v.who, v.result, v.summary, v.text].filter(Boolean).join(" | "); };
    expect(said(leg("e", { status: "failed", payload: { summary: "No disk", problem: "Not handed on" } }))).toBe("09:00, 1 h 0 min | Check | failed | No disk | Not handed on");
    expect(said({ ...base, id: "v", kind: "verdict", payload: { action: "sent-back", to: "Dev", text: "Bigger" } })).toBe("11:00 | You | sent it back to Dev | Bigger");
    expect(said({ ...base, id: "q", kind: "question", routine: "Triage", payload: { title: "Size?", questions: [{ text: "?", options: ["a", "b"] }] } })).toBe("11:00 | Triage | asked 1 question | Size?\n?");
    const settled = (by: "ticket" | "replaced"): string => said({ ...base, id: "q", kind: "question", routine: "Triage", payload: { title: "Size?", questions: [{ text: "Which?", options: ["a", "b"] }], settled: { by, at: at(12), ...(by === "ticket" ? { choices: [1] } : {}) } } });
    expect(settled("ticket")).toBe("11:00 | Triage | asked 1 question, answered | Size?\nWhich? b");
    expect(settled("replaced")).toBe("11:00 | Triage | asked 1 question, asked again later | Size?\nWhich?");
  });
});

it("says what the sprout does at its deadline on the core's clock, and when that has passed (#1791)", () => {
  const local = { timeZone: undefined, label: "local time", unknown: false, differs: false };
  expect(deadlineText("Triage", new Date(2027, 0, 2, 9).toISOString(), local, now)).toBe("Triage says it will use its recommended answers on Jan 2, 09:00.");
  expect(deadlineText("Triage", "2027-01-02T00:00:00Z", { timeZone: "Asia/Tokyo", label: "box time (Asia/Tokyo)", unknown: false, differs: false }, now))
    .toBe("Triage says it will use its recommended answers on Jan 2, 09:00 box time (Asia/Tokyo).");
  expect(deadlineText("Triage", at(9), local, now)).toBe("That time has passed. Triage hasn't reported back yet.");
});

describe("WorkPage", () => {
  const hits: unknown[][] = [];
  let open: WorkRow[] = [];
  let got: unknown;
  let answer: unknown;
  let files: Record<string, () => Promise<unknown>>;
  let steps: () => Promise<unknown>;
  let reads: string[] = [];
  let states: Record<string, unknown> = {};
  const ran: unknown[] = [];
  let there = true;
  let coreStatus: object;
  let capabilities: string[];
  let root: HTMLElement;
  let onStatus: (s: unknown) => void = () => {};
  const opened: string[] = [];
  const flush = async (): Promise<void> => { for (let i = 0; i < 10; i++) await act(async () => { await Promise.resolve(); }); };
  const find = (text: string): HTMLElement => [...root.querySelectorAll<HTMLElement>("button, a")].find((b) => b.getAttribute("aria-label") === text || b.textContent!.trim() === text)!;
  const click = async (text: string): Promise<void> => { await act(async () => { find(text).click(); }); await flush(); };
  const poll = async (): Promise<void> => { await act(async () => { vi.advanceTimersByTime(5000); }); await flush(); };
  const type = (value: string): void => act(() => { const t = root.querySelector("textarea")!; t.value = value; t.dispatchEvent(new Event("input", { bubbles: true })); });
  const panel = (): string => root.querySelector(".bean-work-panel")!.textContent!;
  const said = (): string => root.querySelector("[role=status]")!.textContent!;
  const text = (s: string): string => Buffer.from(s).toString("base64");

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    hits.length = 0; opened.length = 0; answer = { ok: true, work: row() }; files = {}; steps = async () => []; reads = []; states = {}; ran.length = 0; there = true; capabilities = ["pathOpen"]; coreStatus = { kind: "local" };
    URL.createObjectURL = vi.fn((b: Blob | MediaSource) => `blob:${(b as Blob).type}`);
    URL.revokeObjectURL = vi.fn();
    (window as unknown as { bean: unknown }).bean = new Proxy({}, {
      get: (_t, key: string) => {
        if (key === "workGet") return async () => ({ ...(got as object) }); // a new object each time, as over IPC
        if (key === "workList") return async (f: { section: string }) => ({ items: f.section === "waiting" ? open : [] });
        if (key === "workFile") return async (_w: string, id: string) => files[id]!();
        if (key === "workAct" || key === "openComponent") return async (...a: unknown[]) => { hits.push([key, ...a]); return answer; };
        if (key === "routinesAttempts") return (runId: string) => { reads.push(runId); return steps(); };
        if (key === "workFileReveal") return async (...a: unknown[]) => { hits.push([key, ...a]); return there; };
        if (key === "handshake") return async () => ({ capabilities, ops: [] });
        if (key === "reportOpenPath") return (...a: unknown[]) => { hits.push([key, ...a]); };
        if (key === "coreStatus") return async () => coreStatus;
        if (key === "onCoreStatus") return (fn: (s: unknown) => void) => { onStatus = fn; };
        if (key.startsWith("on")) return () => () => {};
        return async () => undefined;
      },
    });
    root = document.createElement("div");
    document.body.append(root);
  });
  afterEach(async () => {
    await act(async () => onStatus({ kind: "local" }));
    act(() => render(null, root));
    document.body.innerHTML = "";
    vi.useRealTimers();
  });
  const desk = { data: { routines: [sprout("Check")], get states() { return states; } }, projects: [], refresh: async () => {} } as unknown as Desk;
  const mount = async (d: unknown, id = "w"): Promise<void> => {
    got = d;
    act(() => render(h(WorkPage, { id, desk, from: "Desk", back: () => {}, open: (x: string) => opened.push(x), openRun: (t: unknown) => ran.push(t) }), root));
    await flush();
  };

  it("accepts what was looked at, with Undo; a newer result is refused first", async () => {
    await mount(detail());
    expect(panel()).toContain("Send back undoes nothing: your comment goes to Dev, and this returns here once it has been checked again.");
    // A newer result arrived while the page was open: Accept still names the one that was seen.
    got = detail({ work: row({ entryId: "e2" }) });
    await poll();
    answer = { refused: "This changed while you were looking", work: row({ entryId: "e2" }) };
    await click("Accept");
    expect(said()).toBe("This changed while you were looking. Nothing was sent.");
    answer = { ok: true, work: row({ state: "closed" }) };
    got = detail({ work: row({ state: "closed", ask: undefined, entryId: undefined, closeReason: "accepted" }) });
    await click("Accept");
    expect(hits.map((x) => x[2])).toEqual([{ kind: "accept", entryId: "e1" }, { kind: "accept", entryId: "e2" }]);
    expect(said()).toBe("Accepted. It's in the Library. Undo");
    await click("Undo");
    expect(hits.at(-1)).toEqual(["workAct", "w", { kind: "reopen" }]);
  });

  it("Reopen names the newer work that has the ticket, and opens it (#1789)", async () => {
    await mount(detail({ work: row({ state: "closed", ask: undefined, entryId: undefined, closeReason: "replaced", closedAt: at(12) }) }));
    expect(panel()).toBe("Replaced by Dec 27's · not readReopen");
    answer = { refused: "o/r#1737 is already open in a newer work", work: row({ id: "newer" }) };
    await click("Reopen");
    expect(said()).toBe("#1737 is already open in a newer work. Open it");
    await click("Open it");
    expect(opened).toEqual(["newer"]);
  });

  it("keeps the comment through Escape, a refusal and leaving the page, and drops it once sent", async () => {
    await mount(detail(), "draft");
    await click("Send back");
    type("Make it bigger");
    act(() => { root.querySelector("textarea")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(root.querySelector("textarea")).toBeNull();
    act(() => render(null, root));
    await mount(detail(), "draft");
    await click("Accept, and open a ticket");
    expect(root.querySelector("textarea")!.value).toBe("Make it bigger");
    answer = { refused: "This changed while you were looking" };
    await click("Accept and open the ticket");
    expect(said()).toBe("This changed while you were looking. Nothing was sent.");
    expect(root.querySelector("textarea")!.value).toBe("Make it bigger");
    answer = { ok: true, work: row(), started: "queued", ahead: 1 };
    await click("Accept and open the ticket");
    expect(said()).toBe("Accepted. Dev was asked to open the ticket.");
    await click("Send back");
    expect(root.querySelector("textarea")!.value).toBe("");
    await act(async () => { root.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    expect(said()).toBe("Say what should change first.");
    expect(hits).toHaveLength(2);
  });

  it("drops the line of a send-back or a retry once the work is back, for good (#1820)", async () => {
    const moving = detail({ work: row({ state: "moving", ask: undefined, entryId: undefined }) });
    await mount(detail());
    await click("Send back");
    type("Bigger");
    answer = { ok: true, work: row(), started: "started" };
    await act(async () => { root.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    await flush();
    expect(said()).toBe("Sent to Dev. It has started."); // the row in hand is still the old one
    got = moving;
    await poll();
    expect(said()).toBe("Sent to Dev. It has started.");
    got = detail({ work: row({ ask: "stuck", stuck: "failed", entryId: "e2" }) });
    await poll();
    expect(said()).toBe("");
    got = moving;
    await poll();
    expect(said()).toBe("");
    got = detail({ work: row({ ask: "stuck", stuck: "failed", entryId: "e2" }) });
    await poll();
    await click("Retry");
    await poll();
    expect(said()).toBe("Started.");
    got = detail({ work: row({ entryId: "e3" }) });
    await poll();
    expect(said()).toBe("");
  });

  it("opens a local link in a report, and says where the file is on a remote core", async () => {
    const LINK = "file:///Users/me/run%201/report.html";
    const press = async (): Promise<void> => {
      const e = new MouseEvent("click", { bubbles: true, cancelable: true });
      await act(async () => { root.querySelector(".bean-work-prose a")!.dispatchEvent(e); });
      expect(e.defaultPrevented).toBe(true);
    };
    await mount(detail({ work: row({ summary: `[Full report](${LINK})` }) }));
    await press();
    expect(hits).toEqual([["reportOpenPath", LINK]]);
    capabilities = [];
    await act(async () => onStatus({ kind: "remote", host: "me@box", state: "attached" }));
    await flush();
    await press();
    expect(hits).toHaveLength(1);
    expect(said()).toBe("That file is on me@box. It can't be opened here.");
  });

  it("says when no sprout can take changes, and which work is still open", async () => {
    await mount(detail({ work: row({ sendTo: undefined, openChildren: [{ id: "c", ref: "o/r#1766", title: "Refuse it" }] }) }));
    expect(find("Send back")).toBeUndefined();
    expect(panel()).toContain("Still open: #1766 Refuse it. It carries on by itself if you accept.");
    await click("Choose one");
    expect(hits).toEqual([["openComponent", "routines", { routine: "Check", tab: "recipe" }]]);
    await click("#1766 Refuse it");
    expect(opened).toEqual(["c"]);
    got = detail({ work: row({ sendTo: { name: "Dev", problem: "was deleted" } }) });
    await poll();
    expect(panel()).toContain('Changes go to "Dev", which was deleted. Choose another');
  });

  it("walks how it got here by keyboard from one Tab stop; a child opens its own page (#1788)", async () => {
    const child = (id: string): WorkRow => row({ id, ref: `o/r#${id}`, title: "Part", state: "moving", ask: undefined, createdAt: at(11) });
    const outline = [{ who: "claude", label: "implement", ok: true, step: 1 }, { who: "codex", label: "review", ok: false, step: 2, verdict: "FAIL", round: 2 }];
    await mount(detail({ entries: [leg("e0", { payload: { summary: "**Split** it", outline } }), leg("e2", { routine: "Merge", startedAt: at(12), finishedAt: at(12) })], older: 5, children: ["1", "2", "3"].map(child) }));
    const nodes = (): HTMLButtonElement[] => [...root.querySelectorAll<HTMLButtonElement>(".bean-work-path button")];
    const key = (k: string): number => { act(() => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true })); }); return nodes().indexOf(document.activeElement as HTMLButtonElement); };
    expect(root.textContent).toContain("5 earlier steps aren't shown.");
    expect(nodes().map((n) => n.tabIndex)).toEqual([-1, -1, -1, -1, -1, 0]);
    act(() => nodes()[5]!.focus());
    // Left and right go by column, up and down through every node.
    expect(["ArrowRight", "ArrowLeft", "ArrowLeft", "ArrowDown", "ArrowDown", "ArrowRight", "ArrowUp", "Home", "End", "Home"].map(key)).toEqual([5, 4, 1, 2, 3, 4, 3, 0, 5, 0]);
    expect(nodes().filter((n) => n.tabIndex === 0)).toEqual([nodes()[0]]);
    act(() => nodes()[0]!.click());
    const shown = root.querySelector(".bean-work-leg")!.textContent!;
    for (const part of ["Check finished · Claude and Codex", "Split it", "implement Claude · finished", "review Codex · FAIL · round 2"]) expect(shown).toContain(part);
    expect(root.querySelector(".bean-work-said strong")!.textContent).toBe("Split");
    await poll();
    expect(root.querySelector(".bean-work-leg")!.textContent).toBe(shown);
    act(() => nodes()[2]!.click());
    expect(opened).toEqual(["2"]);
  });

  describe("a run that is going (#1855)", () => {
    const live = leg("e2", { status: "running", runId: "r2", todoId: "t1", startedAt: at(11), finishedAt: undefined });
    const running = { who: "claude", step: 2, steps: 3, startedAt: at(11) };
    const step = (stepId: string, todoId: string, output: string, extra: object = {}) => ({ stepIndex: 0, stepId, round: 1, kind: "delegate", cli: "claude", todoId, ok: true, output, ...extra });
    const moving = (): Detail => detail({ work: row({ state: "moving", ask: undefined, entryId: undefined, running, leg: { id: "e2", startedAt: at(11) } }), entries: [live] });
    const pick = async (i = 0): Promise<void> => { await act(async () => { root.querySelectorAll<HTMLElement>(".bean-work-path button")[i]!.click(); }); await flush(); };
    const shown = (): string => root.querySelector(".bean-work-leg")!.textContent!;
    const outputs = (): string[] => [...root.querySelectorAll(".bean-work-leg pre")].map((p) => p.textContent!);

    it("reads its finished steps once selected and with each poll, only this task's", async () => {
      await mount(moving());
      await poll();
      expect(reads).toEqual([]);
      steps = async () => [step("plan", "t0", "Another task")];
      await pick();
      expect(shown()).toContain("No step is done yet.");
      steps = async () => [step("plan", "t0", "Another task"), step("plan", "t1", "# The plan", { truncated: true })];
      await poll();
      expect([outputs(), reads]).toEqual([["# The plan"], ["r2", "r2"]]);
      expect(shown()).toContain("plan · delegate · claude · ✓");
      expect(shown()).toContain("the start was cut");
      steps = async () => { throw new Error("No answer"); };
      await poll();
      expect(outputs()).toEqual(["# The plan"]);
      steps = async () => [step("plan", "t1", "# The plan"), step("build", "t1", "Broke", { ok: false, round: 2 })];
      await poll();
      expect(outputs()).toEqual(["# The plan", "Broke"]);
      expect(shown()).toContain("build r2 · delegate · claude · ✗");
      expect(shown()).not.toContain("No answer");
    });

    it("offers Retry when the first read fails", async () => {
      steps = async () => { throw new Error("No answer"); };
      await mount(moving());
      await pick();
      expect(shown()).toContain("Couldn't read its finished steps: No answer");
      steps = async () => [step("plan", "t1", "Done")];
      await click("Retry");
      expect([outputs(), root.querySelector(".bean-work-leg [role=alert]")]).toEqual([["Done"], null]);
    });

    it("doesn't ask a core that can't tell", async () => {
      coreStatus = { kind: "remote", host: "me@box", state: "attached" };
      await mount(moving());
      await act(async () => onStatus(coreStatus));
      await flush();
      await pick();
      expect(shown()).toContain("That isn't available on remote cores yet.");
      expect(reads).toEqual([]);
    });

    it("has no link to the run until that is over, also when this task ended first", async () => {
      await mount(moving());
      steps = async () => [step("plan", "t1", "Mine"), step("plan", "t2", "The next task's")];
      await pick();
      expect(shown()).not.toContain("Open the run");
      states = { Check: { running: true, history: [] } };
      got = detail({ entries: [{ ...live, status: "ok", finishedAt: at(12) }] });
      await poll();
      expect(shown()).toContain("finished");
      expect(shown()).not.toContain("Open the run");
      expect(outputs()).toEqual(["Mine"]);
      // Another run is going, and this one was dropped from the history: it isn't taken for the one that is going.
      states = { Check: { running: true, history: [{ id: "r9", startedAt: at(13) }] } };
      const before = reads.length;
      await poll();
      expect([shown().includes("Open the run"), outputs(), reads.length]).toEqual([true, [], before]);
      // Another run is going, but this one has its record.
      states = { Check: { running: true, history: [{ id: "r2", startedAt: at(10, 59) }] } };
      await poll();
      act(() => [...root.querySelectorAll<HTMLElement>(".bean-work-leg button")].find((b) => b.textContent === "Open the run")!.click());
      expect(ran).toEqual([{ routine: "Check", startedAt: at(10, 59) }]);
    });

    it("stops the run, and drops the line once it has ended", async () => {
      await mount(moving());
      expect(panel()).toContain("In progress");
      await click("Stop");
      expect(hits).toEqual([["workAct", "w", { kind: "stop", entryId: "e2" }]]);
      expect(said()).toBe("Stopping it.");
      got = detail({ work: row({ ask: "stuck", stuck: "stopped", entryId: "e2" }), entries: [{ ...live, status: "stopped", finishedAt: at(12) }] });
      await poll();
      expect([said(), find("Stop")]).toEqual(["", undefined]);
    });

    it("on a stuck work that runs again, stops the new run; asks first when that works on others too", async () => {
      await mount(detail({ work: row({ ask: "stuck", stuck: "failed", running }), entries: [leg("e1", { status: "failed", runId: "r1" }), live] }));
      answer = { refused: "This run also works on others", others: [{ id: "o", title: "Other" }] };
      await click("Stop");
      expect(panel()).toContain("This run also works on Other.");
      await act(async () => { await new Promise((r) => setTimeout(r, 50)); }); // effects
      expect(document.activeElement).toBe(find("Keep it running"));
      await click("Keep it running");
      expect(panel()).not.toContain("also works on");
      await click("Stop");
      answer = { ok: true, work: row() };
      await click("Stop all 2");
      expect(hits.map((x) => x[2])).toEqual([{ kind: "stop", entryId: "e2" }, { kind: "stop", entryId: "e2" }, { kind: "stop", entryId: "e2", all: true }]);
      expect(said()).toBe("Stopping it.");
    });

    it("can't be stopped while the core is away", async () => {
      await mount(moving());
      await act(async () => onStatus({ kind: "remote", host: "me@box", state: "reconnecting" }));
      await flush();
      expect(find("Stop").getAttribute("aria-disabled")).toBe("true");
      await click("Stop");
      expect(hits).toEqual([]);
    });
  });

  it("each other ask has its actions", async () => {
    const question = { id: "q", workId: "w", kind: "question", routine: "Triage", startedAt: at(9), payload: { title: "Q", questions: [{ text: "Which?", options: ["A", "B"], recommended: 1 }] } } as const;
    await mount(detail({ work: row({ ask: "decide", entryId: "q", reason: "Triage has 1 question", summary: undefined }), entries: [question] }));
    expect(root.querySelector(".bean-work-result")!.textContent).toBe("Which?AB (recommended)");
    expect(panel()).toBe("Triage has 1 questionOpen the ticketClose without finishing");
    expect(find("Open the ticket").getAttribute("href")).toBe("https://x.test/1737");
    got = detail({ work: row({ ask: "read" }) });
    await poll();
    expect(find("Done reading")).toBeDefined();
    got = detail({ work: row({ ask: "stuck", stuck: "failed", reason: "Build failed" }) });
    await poll();
    expect(panel()).toBe("FailedBuild failedRetryClose without finishingThe last try may already have done some of this.");
    got = detail({ work: row({ ask: "stuck", stuck: "handoff" }) });
    await poll();
    expect(find("Retry")).toBeUndefined();
  });

  describe("answering (#1791)", () => {
    const ask = (id: string, extra: Partial<WorkQuestion["payload"]> = {}): WorkQuestion => ({ id, workId: "w", kind: "question", routine: "Triage", startedAt: at(9), payload: {
      title: "Q", questions: [{ text: "Size?", options: ["S", "L"], recommended: 1 }, { text: "Colour?", options: ["Red", "Blue"], recommended: 0 }], ...extra,
    } });
    const page = (q: WorkQuestion, settled?: Omit<QuestionSettlement, "at">): Detail => detail(settled
      ? { work: row({ state: "moving", ask: undefined, entryId: undefined }), entries: [{ ...q, payload: { ...q.payload, settled: { ...settled, at: new Date().toISOString() } } }] }
      : { work: row({ ask: "decide", entryId: q.id, answerable: true, reason: "Triage has 2 questions" }), entries: [q] });
    const radios = (): HTMLInputElement[] => [...root.querySelectorAll<HTMLInputElement>("input[type=radio]")];
    const picked = (): number[] => radios().flatMap((r, i) => (r.checked ? [i] : []));
    const pick = (i: number): void => act(() => radios()[i]!.click());
    const form = (): string => root.querySelector(".bean-work-answers")!.textContent!;

    it("starts empty, fills in the recommended options without sending, and sends what is picked", async () => {
      await mount(page(ask("a1")));
      expect([picked(), form().includes("0 of 2 answered")]).toEqual([[], true]);
      await click("Send answers");
      expect([hits, said(), document.activeElement === radios()[0]]).toEqual([[], "0 of 2 answered.", true]);
      await click("Use all recommended");
      expect([picked(), hits, said(), document.activeElement === find("Send answers")]).toEqual([[1, 3], [], "Filled in. Nothing is sent yet.", true]);
      pick(5); // something else, for the second
      expect(form()).toContain("1 of 2 answered");
      type(" Green ");
      expect(form()).not.toContain("answered");
      answer = { ok: true, work: row({ state: "moving" }), started: "started" };
      got = page(ask("a1"), { by: "desk", choices: [1, null], note: "Question 2: Green" });
      await click("Send answers");
      expect(hits).toEqual([["workAct", "w", { kind: "answer", entryId: "a1", choices: [1, null], note: "Question 2: Green" }]]);
      expect(said()).toBe("Sent to Triage. It has started.");
      expect(root.querySelector(".bean-work-answers")).toBeNull();
    });

    it("offers no shortcut when a question has no recommendation", async () => {
      await mount(page(ask("a2", { questions: [{ text: "Size?", options: ["S", "L"], recommended: 0 }, { text: "Colour?", options: ["Red", "Blue"] }] })));
      expect(find("Use all recommended")).toBeUndefined();
    });

    it("keeps what was typed over Back, and locks it once the ticket settles the question", async () => {
      const copied: string[] = [];
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (s: string) => { copied.push(s); } } });
      await mount(page(ask("a3")));
      pick(0);
      pick(5);
      type("Green");
      act(() => render(null, root));
      await mount(page(ask("a3")));
      expect([picked(), root.querySelector("textarea")!.value]).toEqual([[0, 5], "Green"]);
      act(() => root.querySelector("textarea")!.focus());
      got = page(ask("a3"), { by: "ticket" });
      await poll();
      expect(form()).toMatch(/Settled on the ticket at \d\d:\d\d, so this wasn't sent\./);
      expect(picked()).toEqual([0, 5]);
      expect([radios().every((r) => r.disabled), root.querySelector("textarea")!.readOnly, root.querySelector("textarea")!.value]).toEqual([true, true, "Green"]);
      expect(document.activeElement!.textContent).toContain("Settled on the ticket");
      expect(find("Send answers")).toBeUndefined();
      await click("Copy my answers");
      expect([copied, said()]).toEqual([["1. Size?\nS\n\n2. Colour?\nGreen"], "Copied your answers."]);
      act(() => render(null, root));
      await mount(got);
      expect(root.querySelector(".bean-work-answers")).toBeNull();
    });

    it("the second of two windows is told, and nothing locks when nothing was picked", async () => {
      await mount(page(ask("a4")));
      await click("Use all recommended");
      answer = { refused: "This was already answered in Bean", work: row({ state: "moving" }) };
      got = page(ask("a4"), { by: "desk", choices: [0, 0] });
      await click("Send answers");
      expect(said()).toBe("This was already answered in Bean.");
      expect(form()).toContain("Already answered in Bean at ");
      await mount(page(ask("a5")), "other");
      got = page(ask("a5"), { by: "ticket" });
      await poll();
      expect(root.querySelector(".bean-work-answers")).toBeNull();
    });
  });

  it("closes a question without finishing, with or without a ticket link (#1816)", async () => {
    const asking = row({ ask: "decide", entryId: "q", reason: "Triage has 1 question" });
    const { url: _url, ...noLink } = asking;
    await mount(detail({ work: noLink }));
    expect(panel()).toBe("Triage has 1 questionClose without finishing");
    got = detail({ work: asking });
    await poll();
    got = detail({ work: row({ state: "closed", ask: undefined, entryId: undefined, closeReason: "dismissed" }) });
    await click("Close without finishing");
    expect(hits).toEqual([["workAct", "w", { kind: "dismiss" }]]);
    expect(said()).toBe("Closed without finishing. Undo");
  });

  it("loads each file on its own, says what is missing, and never runs or fetches what is in one", async () => {
    let fails = true;
    files = {
      "f-a.mp4": async () => ({ mime: "video/mp4", data: text("v") }),
      "f-b.png": async () => { if (fails) throw new Error("busy"); return { mime: "image/png", data: text("p") }; },
      "f-c.webp": async () => ({ missing: true }),
      "f-r.md": async () => ({ mime: "text/markdown", data: text("# Größe\n<script>window.hacked = 1</script><img src=x onerror='window.hacked = 1'>\n\n![shot](https://evil.test/p.png)") }),
    };
    await mount(detail({ files: [file("a.mp4"), file("b.png"), file("c.webp"), file("r.md", "e1", 500), file("page.html"), file("old.mp4", "e0")] }));
    expect(root.querySelector("video")!.getAttribute("src")).toBe("blob:video/mp4");
    expect(root.textContent).toContain("File missing: c.webp");
    expect(root.textContent).toContain("Couldn't load it: b.png");
    fails = false;
    await click("Retry");
    expect(root.querySelector("img.bean-work-media")!.getAttribute("src")).toBe("blob:image/png");
    const report = root.querySelector(".bean-work-prose")!;
    expect(report.querySelector("h1")!.textContent).toBe("Größe");
    expect(report.querySelector("script, img, [onerror]")).toBeNull();
    expect((window as unknown as { hacked?: number }).hacked).toBeUndefined();
    // HTML is only pointed at, by ids; an earlier run's video isn't read until it is asked for.
    expect(root.querySelector("iframe, object, embed")).toBeNull();
    await click("Show in Finder: page.html");
    expect(hits).toEqual([["workFileReveal", "w", "f-page.html"]]);
    there = false;
    await click("Show in Finder: page.html");
    expect(root.querySelector(".bean-work-listed")!.textContent).toContain("File missing: page.html");
    await poll();
    expect(URL.createObjectURL).toHaveBeenCalledTimes(2); // a refresh loads nothing again
    act(() => render(null, root));
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(2);
  });

  it("on a remote core an HTML file only says where it is", async () => {
    coreStatus = { kind: "remote", state: "attached", host: "devbox" };
    await act(async () => onStatus(coreStatus));
    await mount(detail({ files: [file("page.html")] }));
    expect(find("Show in Finder: page.html")).toBeUndefined();
    expect(root.querySelector(".bean-work-listed")!.textContent).toContain("Only on devbox");
  });

  it("renames, and asks before it removes a file", async () => {
    files = { "f-a.png": async () => ({ mime: "image/png", data: "" }) };
    await mount(detail({ files: [file("a.png")] }));
    await click("More actions");
    await click("Remove file: a.png");
    expect(root.textContent).toContain("Bean's copy can't be restored.");
    expect(hits).toEqual([]);
    await click("Remove file");
    await click("More actions");
    await click("Rename");
    await click("Save");
    expect(hits.map((x) => x[2])).toEqual([{ kind: "removeFile", fileId: "f-a.png" }, { kind: "rename", text: "Run once" }]);
  });

  it("combines with the work that is picked, only after asking, and goes on as that one (#1794)", async () => {
    files = { "f-a.png": async () => ({ mime: "image/png", data: "" }) };
    await mount(detail());
    await click("More actions");
    expect(find("Combine with…")).toBeUndefined(); // an older core, or a run is going on
    await click("More actions");
    got = detail({ work: row({ combinable: true }) });
    await poll();
    open = [row({ combinable: true }), row({ id: "busy", title: "Busy" }), row({ id: "t", title: "Ticket", ref: "o/r#5", combinable: true })];
    await click("More actions");
    await click("Combine with…");
    await act(async () => { await new Promise((r) => setTimeout(r, 5)); });
    const picks = [...root.querySelectorAll<HTMLElement>(".bean-work-pick button")];
    expect(picks.map((b) => b.textContent)).toEqual(["#5 TicketNo project · Ready to accept"]);
    await act(async () => picks[0]!.click());
    expect(root.querySelector(".bean-work-inline")!.textContent).toContain('Moves this path into "Ticket". This can\'t be undone.');
    expect(hits).toEqual([]);
    got = detail({ work: row({ id: "t", title: "Ticket" }), files: [file("a.png")] });
    await click("Combine");
    expect(root.querySelector("h1")!.textContent).toBe("Ticket");
    expect(said()).toBe('Combined with "Ticket".');
    await click("Accept");
    expect(hits).toEqual([["workAct", "w", { kind: "combine", into: "t" }], ["workAct", "t", { kind: "accept", entryId: "e1" }]]);
  });
});
