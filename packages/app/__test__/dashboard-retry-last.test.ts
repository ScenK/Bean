// @vitest-environment jsdom
import { afterEach, expect, test, vi } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import type { RunRecord } from "@bean/core";
import type { RoutineStateView } from "@bean/host";
import type { CoreStatus } from "../src/channels.js";
import { DashboardPanel } from "../src/renderer/components/dashboard/DashboardPanel.js";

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
});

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

test("a remote core never shows Retry last step — nor Run from the start, which it doesn't run yet (#1532)", async () => {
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
