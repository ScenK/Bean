// @vitest-environment jsdom
import { afterEach, expect, test, vi } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import type { CoreStatus } from "../src/channels.js";
import { DashboardPanel } from "../src/renderer/components/dashboard/DashboardPanel.js";
import { FilePreview } from "../src/renderer/components/chat/FilePreview.js";

const LINK = "file:///Users/me/run%201/report.html";
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
const listeners: ((s: CoreStatus) => void)[] = [];

function setup(extra: Record<string, unknown> = {}) {
  const iso = new Date().toISOString();
  const dashboardOpenPath = vi.fn();
  const bean = {
    routinesList: async () => [{ name: "Nightly", enabled: false, steps: [] }],
    routinesState: async () => ({ Nightly: { history: [{ id: "r1", startedAt: iso, finishedAt: iso, status: "ok", digest: `[report](${LINK}) [web](https://example.com) [mail](mailto:a@b.c)`, steps: [] }] } }),
    listMemories: async () => [],
    memoryOwnerIds: async () => [],
    onDashboardTarget: () => {},
    getPendingDashboardTarget: async () => undefined,
    routinesAttempts: async () => [],
    onCoreStatus: (cb: (s: CoreStatus) => void) => { listeners.push(cb); },
    coreStatus: async () => ({ kind: "local" }),
    handshake: async () => ({ contract: 10, core: "1.0.0", platform: "darwin", capabilities: ["pathOpen"] }),
    dashboardOpenPath,
    ...extra,
  };
  (window as unknown as { bean: unknown }).bean = bean;
  return { bean, dashboardOpenPath, root: document.body.appendChild(document.createElement("div")) };
}
const click = async (root: Element, text: string, init: MouseEventInit = {}): Promise<MouseEvent> => {
  const a = [...root.querySelectorAll(".bean-dash-digest-body a")].find((el) => el.textContent === text)!;
  const ev = new MouseEvent("click", { bubbles: true, cancelable: true, ...init });
  await act(async () => { a.dispatchEvent(ev); });
  return ev;
};

afterEach(() => { document.body.innerHTML = ""; });

test("a local link in a report opens on a local core, and says where the file is on a remote one", async () => {
  const { bean, dashboardOpenPath, root } = setup();
  await act(async () => { render(h(DashboardPanel, {}), root); });
  await flush();
  expect((await click(root, "report")).defaultPrevented).toBe(true);
  expect(dashboardOpenPath.mock.calls).toEqual([[LINK]]);
  await click(root, "report", { metaKey: true });
  await click(root, "mail");
  await click(root, "web");
  expect(dashboardOpenPath.mock.calls).toEqual([[LINK], [LINK]]);
  expect(root.textContent).not.toContain("can't be opened here");

  bean.handshake = async () => ({ contract: 10, core: "1.0.0", platform: "linux", capabilities: [] });
  await act(async () => { for (const cb of listeners) cb({ kind: "remote", host: "me@box", state: "attached" } as CoreStatus); });
  await flush();
  dashboardOpenPath.mockClear();
  await click(root, "mail");
  expect(root.textContent).not.toContain("can't be opened here");
  await click(root, "report");
  expect(dashboardOpenPath).not.toHaveBeenCalled();
  expect(root.querySelector(".bean-dash-digest-body [role=status]")?.textContent).toBe("That file is on me@box — it can't be opened here.");
  await act(async () => { render(null, root); for (const cb of listeners) cb({ kind: "local" }); });
});

test("the preview's Open in Editor asks for the editor, for HTML too", async () => {
  HTMLDialogElement.prototype.showModal ??= function () {};
  const chatOpenPath = vi.fn();
  const { root } = setup({
    chatOpenPath,
    chatPreviewFile: async () => ({ kind: "text", path: "/r.html", name: "r.html", ext: ".html", size: 1, content: "x", truncated: false }),
  });
  await act(async () => { render(h(FilePreview, { raw: LINK, mountId: "m", onClose: () => {} }), root); });
  await flush();
  await act(async () => { [...root.querySelectorAll("button")].find((b) => b.textContent === "Open in Editor")!.click(); });
  expect(chatOpenPath.mock.calls).toEqual([["/r.html", "m", true]]);
});
