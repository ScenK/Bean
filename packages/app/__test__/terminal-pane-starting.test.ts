// @vitest-environment jsdom
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, it, vi } from "vitest";

// xterm needs a real canvas/layout: a stand-in whose every method is a no-op is enough here.
const fakeTerm = (): object => new Proxy({ options: {}, cols: 80, rows: 24, parser: { registerOscHandler: () => ({ dispose() {} }) }, buffer: { active: { getLine: () => undefined } } }, {
  get: (t, k) => (k in t ? (t as Record<string | symbol, unknown>)[k] : () => ({ dispose() {} })),
  set: (t, k, v) => { (t as Record<string | symbol, unknown>)[k] = v; return true; },
});
vi.mock("@xterm/xterm", () => ({ Terminal: function Terminal() { return fakeTerm(); } }));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: function FitAddon() { return { fit() {} }; } }));
vi.mock("@xterm/addon-web-links", () => ({ WebLinksAddon: function WebLinksAddon() { return {}; } }));
vi.mock("@xterm/addon-webgl", () => ({ WebglAddon: function WebglAddon() { throw new Error("no webgl"); } }));

const { TerminalPane } = await import("../src/renderer/components/chat/TerminalPane.js");

const root = document.createElement("div");
afterEach(() => { render(null, root); });

// #1439: Cmd+W closes the window when no shell is live or starting. A shell that just came up must
// be in the live count before it leaves the starting count — never neither in between.
// A start that answers at once is the tight case: an earlier render's effect, still pending with
// that render's live count of 0, must not be the one to drain the handoff.
it.each([["at once", 0], ["later", 50]])("a shell started %s moves from starting to live with no moment counted as neither", async (_when, ms) => {
  (window as unknown as { bean: unknown }).bean = new Proxy({
    terminalStart: vi.fn(() => new Promise((r) => { setTimeout(() => r({ shell: "zsh" }), ms as number); })),
  } as Record<string, unknown>, { get: (t, k: string) => t[k] ?? (() => undefined) });
  Object.defineProperty(document, "fonts", { configurable: true, value: { ready: Promise.resolve() } });
  window.matchMedia = ((q: string) => ({ matches: q.includes("reduce"), addEventListener() {}, removeEventListener() {} })) as never;

  let starting = 0;
  let live = 0;
  let begun = false;
  let gap = false;
  const check = (): void => { if (begun && starting + live === 0) gap = true; };
  const props = {
    mountId: "m1", open: true, projectPath: "", projects: [], onOpenChange: () => {},
    onShells: (n: number) => { live = n; check(); },
    onStarting: (d: number) => { starting += d; begun = true; check(); },
    shortcutRef: { current: null },
  };
  await act(async () => { render(h(TerminalPane, props), root); });
  // Outside act: preact schedules its passive effects itself, as in the app.
  for (let i = 0; i < 15; i++) await new Promise((r) => setTimeout(r, 20));
  expect([starting, live, gap]).toEqual([0, 1, false]);
});
