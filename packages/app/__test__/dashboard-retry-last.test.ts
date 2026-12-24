// @vitest-environment jsdom
import { afterEach, expect, test, vi } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import type { RunRecord } from "@bean/core";
import type { RoutineStateView } from "@bean/host";
import type { CoreStatus } from "../src/channels.js";
import { DashboardPanel } from "../src/renderer/components/dashboard/DashboardPanel.js";
import { sshCommand } from "../src/renderer/shared/ssh-command.js";

const started = new Date(Date.now() - 60_000).toISOString();
const run = (summary3: string, extra: Partial<RunRecord> = {}): RunRecord => ({
  id: "rec-1", startedAt: started, finishedAt: started, status: "failed", digest: "",
  steps: [
    { kind: "chat", ok: true, summary: "one" },
    { kind: "chat", ok: true, summary: "two" },
    { kind: "chat", ok: false, summary: summary3 },
  ],
  ...extra,
});

let pushStatus: ((s: CoreStatus) => void) | undefined;
const mount = async (state: Partial<RoutineStateView>, retry = vi.fn()): Promise<{ root: HTMLElement; retry: typeof retry; runNow: ReturnType<typeof vi.fn> }> => {
  const runNow = vi.fn(async () => ({ started: true }));
  (window as unknown as { bean: unknown }).bean = {
    routinesList: async () => [{ name: "Nightly", enabled: false, steps: [] }],
    routinesState: async () => ({ Nightly: { history: [], ...state } }),
    listMemories: async () => [],
    memoryOwnerIds: async () => [],
    onDashboardTarget: () => {},
    getPendingDashboardTarget: async () => undefined,
    routinesAttempts: async () => [],
    routinesRunNow: runNow,
    routinesRetryLast: retry,
    onCoreStatus: (fn: (s: CoreStatus) => void) => { pushStatus = fn; },
    coreStatus: async () => ({ kind: "local" }),
    // #1532: the controls follow the core's op support, which needs its handshake.
    handshake: async () => ({ contract: 9, core: "1.0.0", platform: "darwin", capabilities: [] }),
  };
  const root = document.createElement("div");
  document.body.append(root);
  await act(async () => { render(h(DashboardPanel, {}), root); });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  return { root, retry, runNow };
};
const buttons = (root: HTMLElement): string[] => [...root.querySelectorAll(".bean-dash-card-actions button")].map((b) => b.textContent ?? "");

afterEach(() => { act(() => pushStatus?.({ kind: "local" })); document.body.innerHTML = ""; });

test("a run the core flags gets Retry last step beside Run from the start, busy while it starts", async () => {
  let finish: (v: { started: boolean }) => void = () => {};
  const retry = vi.fn(() => new Promise<{ started: boolean }>((r) => { finish = r; }));
  const { root } = await mount({ history: [run("boom")], retryLast: "rec-1" }, retry);
  expect(buttons(root)).toEqual(["Ask Bean", "Retry last step", "Run from the start"]);
  expect(root.textContent).toContain("The last step may already have done some of its work.");

  const btn = [...root.querySelectorAll("button")].find((b) => b.textContent === "Retry last step")!;
  await act(async () => { btn.click(); });
  expect(retry).toHaveBeenCalledWith("Nightly", "rec-1");
  expect(buttons(root)).toEqual(["Ask Bean", "Starting…", "Starting…"]);
  expect([...root.querySelectorAll<HTMLButtonElement>(".bean-dash-card-actions .bean-btn--ghost")].every((b) => b.disabled)).toBe(true);
  await act(async () => { finish({ started: true }); await new Promise((r) => setTimeout(r, 0)); });
  expect(buttons(root)).toContain("Retry last step");
  // #1534: the answer is the admission — the run goes on in the core.
  expect(root.querySelector(".bean-dash-notice--ok")?.textContent).toBe("Started — running in background");
});

test("local: once the polled state says the sprout runs, Retry last step and Run from the start wait for it (#1534)", async () => {
  const { root } = await mount({ history: [run("boom")], retryLast: "rec-1" });
  const bean = (window as unknown as { bean: { routinesState: () => Promise<unknown> } }).bean;
  bean.routinesState = async () => ({ Nightly: { history: [run("boom")], retryLast: "rec-1", running: true, runningCount: 1 } });
  const btn = [...root.querySelectorAll("button")].find((b) => b.textContent === "Run from the start")!;
  await act(async () => { btn.click(); await new Promise((r) => setTimeout(r, 0)); });
  expect(root.querySelector(".bean-dash-notice")?.textContent).toBe("Started — running in background");
  const ghosts = [...root.querySelectorAll<HTMLButtonElement>(".bean-dash-card-actions .bean-btn--ghost")];
  expect(ghosts.map((b) => [b.textContent, b.disabled])).toEqual([["Retry last step", true], ["Run from the start", true]]);
  // The run ends: the next poll gives the buttons back.
  bean.routinesState = async () => ({ Nightly: { history: [run("boom")], retryLast: "rec-1", running: false, runningCount: 0 } });
  await act(async () => { await new Promise((r) => setTimeout(r, 5100)); });
  expect([...root.querySelectorAll<HTMLButtonElement>(".bean-dash-card-actions .bean-btn--ghost")].every((b) => !b.disabled)).toBe(true);
  expect(root.querySelector(".bean-dash-notice")).toBeNull(); // the run it started ended: its notice goes
}, 10_000);

test("a refused retry says why on the card", async () => {
  const { root } = await mount({ history: [run("boom")], retryLast: "rec-1" }, vi.fn(async () => ({ started: false, reason: "the sprout's steps changed since that run" })));
  const btn = [...root.querySelectorAll("button")].find((b) => b.textContent === "Retry last step")!;
  await act(async () => { btn.click(); await new Promise((r) => setTimeout(r, 0)); });
  expect(root.querySelector(".bean-dash-notice")?.textContent).toBe("the sprout's steps changed since that run");
});

test("without the core's flag only Run from the start shows; a todo card keeps Retry todo", async () => {
  const plain = await mount({ history: [run("boom")] });
  expect(buttons(plain.root)).toEqual(["Ask Bean", "Run from the start"]);
  expect(plain.root.textContent).not.toContain("may already have done");
  document.body.innerHTML = "";
  // A flag for another run (not this record) shows nothing either.
  expect(buttons((await mount({ history: [run("boom")], retryLast: "rec-0" })).root)).toEqual(["Ask Bean", "Run from the start"]);
  document.body.innerHTML = "";
  const todo = await mount({ history: [run("[todo: ship it] boom")], retryLast: "rec-1" });
  expect(buttons(todo.root)).toEqual(["Ask Bean", "Retry todo"]);
});

test("a re-queued todo reads as success and its button settles on Queued; a refusal stays an error with Retry", async () => {
  const { root } = await mount({ history: [run("[todo: ship it] boom")] });
  const bean = (window as unknown as { bean: Record<string, unknown> }).bean;
  bean.routinesAttempts = async () => [0, 1, 2].map((stepIndex) => ({ stepIndex, round: 0, kind: "chat", ok: stepIndex < 2, output: "out", todoId: "t1" }));
  const todosRetry = vi.fn(async (_id: string) => {}).mockRejectedValueOnce(new Error("only failed todos can be retried"));
  bean.todosRetry = todosRetry;
  const retryBtn = (): HTMLButtonElement => root.querySelector<HTMLButtonElement>(".bean-dash-card-actions .bean-btn--ghost")!;
  const click = (): Promise<void> => act(async () => { retryBtn().click(); await new Promise((r) => setTimeout(r, 0)); }) as Promise<void>;

  await click();
  expect(root.querySelector(".bean-dash-notice")?.textContent).toContain("only failed todos can be retried");
  expect(root.querySelector(".bean-dash-notice")?.classList.contains("bean-dash-notice--ok")).toBe(false);
  expect([retryBtn().textContent, retryBtn().disabled]).toEqual(["Retry todo", false]);

  await click();
  expect(todosRetry).toHaveBeenLastCalledWith("t1");
  expect(root.querySelector(".bean-dash-notice--ok")?.textContent).toBe("Queued again — it runs on the sprout's next pass.");
  expect([retryBtn().textContent, retryBtn().disabled]).toEqual(["Queued", true]);
});

test("re-queueing a todo settles every card of it, not another todo's", async () => {
  const rec = run("[todo: ship it] boom");
  rec.steps = ["ship it", "ship it", "other"].map((t) => ({ kind: "chat", ok: false, summary: `[todo: ${t}] boom` }));
  const { root } = await mount({ history: [rec] });
  const bean = (window as unknown as { bean: Record<string, unknown> }).bean;
  bean.routinesAttempts = async () => ["t1", "t1", "t2"].map((todoId, stepIndex) => ({ stepIndex, round: 0, kind: "chat", ok: false, output: "out", todoId }));
  bean.todosRetry = async () => {};
  const btn = [...root.querySelectorAll("button")].find((b) => b.textContent === "Retry todo")!;
  await act(async () => { btn.click(); await new Promise((r) => setTimeout(r, 0)); });
  expect(buttons(root).filter((b) => b !== "Ask Bean")).toEqual(["Queued", "Queued", "Retry todo"]);
  expect(root.querySelectorAll(".bean-dash-notice--ok")).toHaveLength(2);
});

const press = (root: HTMLElement, text: string): Promise<void> => act(async () => {
  [...root.querySelectorAll("button")].find((b) => b.textContent === text)!.click();
  await new Promise((r) => setTimeout(r, 0));
}) as Promise<void>;
const hold = { started: false, reason: "it's on hold — waiting on a signal", blocked: { text: "ci = red", canForce: true } };

test("a run or a retry a hold refuses says what holds it, and Run anyway forces that same one (#1670)", async () => {
  const retry = vi.fn(async () => hold);
  const { root, runNow } = await mount({ history: [run("boom")], retryLast: "rec-1" }, retry);
  runNow.mockResolvedValueOnce(hold as never);
  await press(root, "Run from the start");
  expect(root.querySelector(".bean-dash-notice")?.textContent).toBe("On hold · ci = red");
  await press(root, "Run anyway");
  expect(runNow.mock.calls).toEqual([["Nightly"], ["Nightly", true]]);
  expect(buttons(root)).not.toContain("Run anyway");
  await press(root, "Retry last step");
  await press(root, "Run anyway");
  expect(retry.mock.calls).toEqual([["Nightly", "rec-1"], ["Nightly", "rec-1", true]]);
  // One the core won't force offers nothing.
  retry.mockResolvedValueOnce({ ...hold, blocked: { text: "ci = red", canForce: false } });
  await press(root, "Retry last step");
  expect(buttons(root)).not.toContain("Run anyway");
});

test("a todo re-queued on a held sprout says it waits, not that the next pass takes it (#1670)", async () => {
  const standing = { kind: "blocked" as const, text: "", runningCount: 0, blocked: [{ guard: { mode: "blockIf" as const, key: "ci", is: "red" }, why: "set" as const }] };
  const { root, runNow } = await mount({ history: [run("[todo: ship it] boom")], standing });
  const bean = (window as unknown as { bean: Record<string, unknown> }).bean;
  bean.routinesAttempts = async () => [0, 1, 2].map((stepIndex) => ({ stepIndex, round: 0, kind: "chat", ok: stepIndex < 2, output: "out", todoId: "t1" }));
  bean.todosRetry = async () => {};
  await press(root, "Retry todo");
  expect(root.querySelector(".bean-dash-notice")?.textContent).toBe("Queued again · Blocked · ci = red");
  await press(root, "Run anyway");
  expect(runNow).toHaveBeenLastCalledWith("Nightly", true);
  expect(root.querySelector(".bean-dash-notice")?.textContent).toBe("Started — running in background");
});

test("an older remote core (no ops in its handshake) never shows Retry last step — nor Run from the start (#1532)", async () => {
  const { root } = await mount({ history: [run("boom")], retryLast: "rec-1" });
  await act(async () => { pushStatus?.({ kind: "remote", host: "me@box", state: "attached" } as CoreStatus); });
  expect(buttons(root)).toEqual(["Ask Bean"]);
});

test("reused steps read Reused from <time> in the resolved list", async () => {
  const prior = new Date(2026, 0, 2, 9, 5).toISOString();
  const rec = run("boom");
  rec.steps[0] = { ...rec.steps[0]!, reusedFrom: prior };
  const { root } = await mount({ history: [rec] });
  const head = root.querySelector<HTMLButtonElement>(".bean-dash-resolved-head")!;
  await act(async () => { head.click(); });
  const items = [...root.querySelectorAll(".bean-dash-resolved-item .bean-dash-meta")].map((e) => e.textContent ?? "");
  expect(items[0]).toMatch(/Reused from .*2.* 09:05$/); // not today: the date rides along
  expect(items[1]).not.toContain("Reused");
});

// Last in the file: it swaps the window's cached handshake for a new core's.
test("a new remote core runs both, with truncated output marked and resume commands copyable as ssh (#1534)", async () => {
  const { root, retry } = await mount({ history: [run("boom")], retryLast: "rec-1" }, vi.fn(async () => ({ started: true })));
  const bean = (window as unknown as { bean: Record<string, unknown> }).bean;
  bean.handshake = async () => ({ contract: 9, core: "1.0.0", platform: "linux", capabilities: [], ops: ["routinesRunNow", "routinesRetryLast", "routinesAttempts", "todosRetry"] });
  bean.routinesAttempts = async () => [
    { stepIndex: 0, round: 0, kind: "delegate", cli: "claude", ok: false, output: "…tail", truncated: true, resume: "claude --resume abc" },
  ];
  const target = { host: "me@box", container: "bean" };
  await act(async () => { pushStatus?.({ kind: "remote", host: "me@box · bean", state: "reconnecting" } as CoreStatus); });
  await act(async () => { pushStatus?.({ kind: "remote", host: "me@box · bean", state: "attached", target } as CoreStatus); await new Promise((r) => setTimeout(r, 0)); });
  expect(buttons(root)).toEqual(["Ask Bean", "Retry last step", "Run from the start"]);
  const btn = [...root.querySelectorAll("button")].find((b) => b.textContent === "Retry last step")!;
  await act(async () => { btn.click(); await new Promise((r) => setTimeout(r, 0)); });
  expect(retry).toHaveBeenCalledWith("Nightly", "rec-1");
  expect(root.querySelector(".bean-dash-notice")?.textContent).toBe("Started — running in background");

  const head = [...root.querySelectorAll<HTMLButtonElement>(".bean-dash-digest-head")].find((b) => /FULL OUTPUT/.test(b.textContent ?? ""))!;
  await act(async () => { head.click(); await new Promise((r) => setTimeout(r, 0)); });
  expect(root.textContent).toContain("Output truncated for remote view");
  const resume = root.querySelector(".bean-dash-resume")!;
  expect(resume.textContent).toContain("On me@box · bean:");
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  const copySsh = [...resume.querySelectorAll("button")].find((b) => b.textContent === "Copy as ssh command")!;
  await act(async () => { copySsh.click(); await new Promise((r) => setTimeout(r, 0)); });
  expect(writeText).toHaveBeenCalledWith(sshCommand(target, "claude --resume abc"));
});
