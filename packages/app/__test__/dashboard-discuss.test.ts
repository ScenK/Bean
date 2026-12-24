// @vitest-environment jsdom
import { afterEach, expect, test, vi } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import type { RunRecord } from "@bean/core";
import type { DroppedImage } from "../src/channels.js";
import { DashboardPanel } from "../src/renderer/components/dashboard/DashboardPanel.js";
import { isReportFile, reportDrop, reportFileName } from "../src/renderer/shared/report-file.js";

const DIGEST = "# 报告\n\n**Option 2** — café ☕";
const at = new Date();
at.setHours(0, 0, 0, 0);
const run = (minutes: number, status: RunRecord["status"], digest: string): RunRecord => {
  const iso = new Date(at.getTime() + minutes * 60_000).toISOString();
  return { id: `rec-${minutes}`, startedAt: iso, finishedAt: iso, status, digest, steps: [{ kind: "chat", ok: status === "ok", summary: "one" }] };
};

afterEach(() => { document.body.innerHTML = ""; });

test("Discuss is on every run with a report, open or folded, and hands the exact report to a chat", async () => {
  const openComponent = vi.fn(async (_kind: string, _drop: DroppedImage[]) => {});
  (window as unknown as { bean: unknown }).bean = {
    routinesList: async () => [{ name: "Nightly", enabled: false, steps: [] }],
    routinesState: async () => ({ Nightly: { history: [run(0, "ok", ""), run(1, "failed", "it broke"), run(2, "needs-attention", "stopped"), run(3, "ok", DIGEST)] } }),
    listMemories: async () => [],
    memoryOwnerIds: async () => [],
    onDashboardTarget: () => {},
    getPendingDashboardTarget: async () => undefined,
    routinesAttempts: async () => [],
    onCoreStatus: () => {},
    coreStatus: async () => ({ kind: "local" }),
    handshake: async () => ({ contract: 9, core: "1.0.0", platform: "darwin", capabilities: [] }),
    openComponent,
  };
  const root = document.body.appendChild(document.createElement("div"));
  await act(async () => { render(h(DashboardPanel, {}), root); });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  const discuss = [...root.querySelectorAll("button")].filter((b) => b.textContent === "Discuss");
  expect(discuss.map((b) => b.getAttribute("aria-label"))).toEqual([4, 3, 2].map((n) => `Discuss run ${n}'s report`));
  expect(new Set([...root.querySelectorAll(".bean-dash-digest-row .bean-dash-digest-head")].map((b) => b.getAttribute("aria-expanded")))).toEqual(new Set(["true", "false"]));
  expect(root.querySelector("button button")).toBeNull();

  discuss[0]!.click();
  await vi.waitFor(() => expect(openComponent).toHaveBeenCalledOnce());
  const [kind, [drop]] = openComponent.mock.calls[0]!;
  expect(kind).toBe("chat");
  const bytes = Buffer.from(DIGEST, "utf8");
  expect(drop).toMatchObject({ path: "", size: bytes.length, data: bytes.toString("base64") });
  expect(drop!.name).toMatch(/^Nightly report \d{4}-\d{2}-\d{2} 00-03\.md$/);
});

test("the report's file name is safe, whatever the sprout is called, and still recognised", () => {
  const iso = new Date(2026, 11, 24, 8, 5).toISOString();
  expect(reportFileName("weekly-research", iso)).toBe("weekly-research report 2026-12-24 08-05.md");
  expect(reportFileName("a/b: c\r\nd\u2028e\\f 周报", iso)).toBe("a-b- c-d-e-f 周报 report 2026-12-24 08-05.md");
  expect(isReportFile(reportFileName("x/y", iso))).toBe(true);
});

test("a report over 1 MB goes without its bytes, never shortened", async () => {
  const drop = await reportDrop("big", new Date().toISOString(), "é".repeat(600_000));
  expect(drop.size).toBe(1_200_000);
  expect(drop.data).toBeUndefined();
});
