// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";

// #1536: a headless core that can't push to phones (#1979) sends no notification, so a new brief never carries one.

(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class { observe(): void {} disconnect(): void {} };
const flush = async (): Promise<void> => { for (let i = 0; i < 6; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
afterEach(() => { for (const r of [...document.body.children]) act(() => render(null, r)); document.body.innerHTML = ""; });

/** The describe pane with a drafted notify-only watch, on a headless core that has `ops`. */
async function pane(ops: string[]) {
  const answers: Record<string, unknown> = {
    coreStatus: { kind: "remote", host: "me@box", state: "attached" },
    handshake: { contract: 9, core: "1.0.0", platform: "linux", capabilities: [], tz: "UTC", desktopNotify: false, ops },
  };
  (window as unknown as { bean: unknown }).bean = new Proxy({}, {
    get: (_t, key: string) => (key.startsWith("on") ? () => () => {} : async () => answers[key]),
  });
  vi.resetModules();
  const { DescribePane } = await import("../src/renderer/components/routines/RoutineBuilder.js");
  const onBuild = vi.fn(async () => {});
  const brief = { name: "pings", trigger: "watch", source: "https://example.com/feed", sourceKind: "feed", notifyOnly: true, everyMinutes: 15, steps: [], sinks: { notify: true }, missing: [] };
  const root = document.createElement("div");
  document.body.append(root);
  act(() => render(h(DescribePane, {
    initial: brief as never, taken: [], skills: [], projects: [], clis: [], models: [],
    onCancel: () => {}, onBlank: () => {}, onBuild, onOpenEditor: () => {}, onDrafting: () => {},
  }), root));
  await flush();
  const offered = [...root.querySelectorAll("button")].map((b) => b.textContent ?? "").filter((t) => /notification/i.test(t));
  const build = [...root.querySelectorAll("button")].find((b) => /^Build/.test(b.textContent ?? ""));
  expect(build).toBeDefined();
  act(() => build!.click());
  await flush();
  return { root, onBuild, offered };
}

it("drops a drafted notify sink on a core that can't send it and re-checks what's left at Build", async () => {
  const { root, onBuild, offered } = await pane([]);
  expect(offered).toEqual([]);
  expect(onBuild).not.toHaveBeenCalled();
  expect(root.textContent).toContain("pick where to send new items");
});

it("keeps it on one that pushes to phones", async () => {
  const { onBuild, offered } = await pane(["pushStatus"]);
  expect(offered).toEqual(["✓ Phone notification"]);
  expect(onBuild).toHaveBeenCalledWith(expect.objectContaining({ sinks: { notify: true } }));
});
