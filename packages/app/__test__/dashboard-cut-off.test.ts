// @vitest-environment jsdom
import { afterEach, expect, test } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import type { RunRecord } from "@bean/core";
import { DashboardPanel } from "../src/renderer/components/dashboard/DashboardPanel.js";

const at = new Date();
at.setHours(0, 0, 0, 0);
const failed = (minutes: number, extra: Partial<RunRecord> = {}): RunRecord => {
  const iso = new Date(at.getTime() + minutes * 60_000).toISOString();
  return { id: `rec-${minutes}`, startedAt: iso, finishedAt: iso, status: "failed", digest: "cut", steps: [], ...extra };
};

let root: HTMLElement;
const open = async (history: RunRecord[]): Promise<void> => {
  (window as unknown as { bean: unknown }).bean = {
    routinesList: async () => [{ name: "Nightly", enabled: false, steps: [] }],
    routinesState: async () => ({ Nightly: { history } }),
    listMemories: async () => [],
    memoryOwnerIds: async () => [],
    onDashboardTarget: () => {},
    getPendingDashboardTarget: async () => undefined,
    routinesAttempts: async () => [],
    onCoreStatus: () => {},
    coreStatus: async () => ({ kind: "local" }),
    handshake: async () => ({ contract: 9, core: "1.0.0", platform: "darwin", capabilities: [] }),
  };
  root = document.body.appendChild(document.createElement("div"));
  await act(async () => { render(h(DashboardPanel, {}), root); });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
};
const text = (selector: string): string | undefined => root.querySelector(selector)?.textContent ?? undefined;

afterEach(() => { render(null, root); root.remove(); });

test("a cut-off run shows the failed dot, the badge and the day's count, but no card", async () => {
  await open([failed(0)]);
  expect(root.querySelector(".bean-dash-row .bean-dash-dot--failed")).not.toBeNull();
  expect(text(".bean-dash-row-badge")).toBe("1");
  expect(text(".bean-dash-header-sub")).toContain("1 needs your call");
  expect(root.textContent).not.toContain("NEEDS YOU");
});

test("next to a failed step, the card numbering still counts cards only", async () => {
  await open([failed(1), failed(0, { steps: [{ kind: "chat", ok: false, summary: "boom" }] })]);
  expect(text(".bean-dash-row-badge")).toBe("2");
  expect(text(".bean-dash-header-sub")).toContain("2 need your call");
  expect(root.textContent).toContain("NEEDS YOU · 1 OF 1");
});

test("a run the user stopped before any step finished asks for nothing", async () => {
  await open([failed(0, { stopped: true })]);
  expect(root.querySelector(".bean-dash-row .bean-dash-dot--ok")).not.toBeNull();
  expect(root.querySelector(".bean-dash-row-badge")).toBeNull();
  expect(text(".bean-dash-header-sub")).toContain("nothing needs you");
});
