import { describe, expect, it, test, vi } from "vitest";
import {
  buildThemeHandlers, buildChatopsHandlers, buildLaunchHandler, buildDroppedUrlStore, buildChatPromptStore,
  buildPendingUpdateStore, buildUpdateHandlers, parseDashboardTarget, buildTargetDelivery, openComponentPayload, componentToOpen, notificationOpens, registerIpc, type RegisterDeps,
} from "../src/ipc.js";
import { IPC } from "../src/channels.js";
import type { LaunchSpawnFn } from "@bean/core";
import { buildHandshake } from "@bean/host";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { join } from "node:path";

test("theme handlers read and write through the injected deps", async () => {
  let current: "hearth" | "graphite" = "hearth";
  const setCurrentTheme = vi.fn(async (t: "hearth" | "graphite") => { current = t; });
  const handlers = buildThemeHandlers({ getCurrentTheme: () => current, setCurrentTheme });

  expect(handlers.get()).toBe("hearth");
  await handlers.set("graphite");
  expect(setCurrentTheme).toHaveBeenCalledWith("graphite");
  expect(handlers.get()).toBe("graphite");
});

function fakeChild() {
  return new EventEmitter() as EventEmitter & { kill: () => void };
}

test("launch handler opens the configured editor via `open -a` (open mode, no script)", () => {
  const child = fakeChild();
  const spawnLaunch = vi.fn<LaunchSpawnFn>(() => child as never);
  const handler = buildLaunchHandler({ spawnLaunch, getEditorApp: () => "/Applications/Zed.app" });

  handler({ mode: "open", projectPath: "/p" });

  expect(spawnLaunch).toHaveBeenCalledWith("open", ["-a", "/Applications/Zed.app", "/p"]);
});

test("launch handler reports an error and never spawns when no editor is configured", () => {
  const spawnLaunch = vi.fn<LaunchSpawnFn>();
  const onLaunchError = vi.fn();
  const handler = buildLaunchHandler({ spawnLaunch, onLaunchError });

  handler({ mode: "open", projectPath: "/p" });

  expect(spawnLaunch).not.toHaveBeenCalled();
  expect(onLaunchError).toHaveBeenCalledWith(
    { mode: "open", projectPath: "/p" },
    expect.objectContaining({ message: expect.stringContaining("No editor configured") }),
  );
});

test("launch handler forwards getTerminalApp() into launchInTerminal's terminalApp arg", () => {
  const child = fakeChild();
  const spawnLaunch = vi.fn<LaunchSpawnFn>(() => child as never);
  const handler = buildLaunchHandler({ spawnLaunch, getTerminalApp: () => "/Applications/Warp.app" });

  handler({ mode: "opencode", projectPath: "/p", prompt: "go" });

  // "open" is called with the -a flag naming the configured app.
  expect(spawnLaunch).toHaveBeenCalledWith("open", expect.arrayContaining(["-a", "/Applications/Warp.app"]));
});

test("Show in Finder: main finds the path from the ids, and the renderer only hears whether the file is there (#1787)", () => {
  const handles = new Map<string, (e: unknown, ...a: unknown[]) => unknown>();
  const reveal = vi.fn();
  const locate = vi.fn((_work: string, file: string) => (file === "f" ? "/home/.bean/work/f.html" : undefined));
  const any = (given: object): unknown => new Proxy(given, { get: (t, k) => (k in t ? t[k as keyof typeof t] : any({})) });
  registerIpc({ handle: (c: string, f: never) => { handles.set(c, f); }, on: () => {} } as never,
    any({ host: any({ work: { locate } }), shell: { reveal }, handshake: buildHandshake("t", "darwin", ["pathOpen"]) }) as RegisterDeps);
  const call = (...a: unknown[]): unknown => handles.get(IPC.workFileReveal)!({ sender: { id: 1 } }, ...a);
  expect(call("w", "f")).toBe(true);
  expect(reveal.mock.calls).toEqual([["/home/.bean/work/f.html"]]);
  expect(call("w", "gone")).toBe(false);
  expect(() => call("/etc/passwd")).toThrow(/malformed payload/);
  expect(reveal).toHaveBeenCalledTimes(1);
});

test("a window here can't register for a phone's pushes, only read how they do and test them (#1978)", async () => {
  const handles = new Map<string, (e: unknown, ...a: unknown[]) => unknown>();
  const push = { register: vi.fn(), unregister: vi.fn(), status: () => ({ key: "missing", phoneCount: 0 }), test: async () => ({ sent: 0, total: 0 }) };
  const any = (given: object): unknown => new Proxy(given, { get: (t, k) => (k in t ? t[k as keyof typeof t] : any({})) });
  registerIpc({ handle: (c: string, f: never) => { handles.set(c, f); }, on: () => {} } as never,
    any({ host: any({ push }), handshake: buildHandshake("t", "darwin", []) }) as RegisterDeps);
  const call = (channel: string, ...a: unknown[]): unknown => handles.get(channel)!({ sender: { id: 1 } }, ...a);
  expect(() => call(IPC.pushRegister, { token: "ab".repeat(32), mac: "a0000000-0000-4000-8000-000000000001" })).toThrow(/Only a paired iPhone or iPad/);
  expect(() => call(IPC.pushUnregister)).toThrow(/Only a paired iPhone or iPad/);
  expect([push.register, push.unregister].flatMap((f) => f.mock.calls)).toEqual([]);
  expect(call(IPC.pushStatus)).toEqual({ key: "missing", phoneCount: 0 });
  expect(await call(IPC.pushTest)).toEqual({ sent: 0, total: 0 });
  const preload = readFileSync(join(import.meta.dirname, "../src/preload.ts"), "utf8");
  expect(preload).toContain("IPC.pushTest");
  expect(preload).not.toMatch(/IPC\.push(Unr|R)egister/);
});

test("dropped-url store lets a late subscriber pull the pending drop (drop race fix)", () => {
  const store = buildDroppedUrlStore();

  // No drop yet: a window that opens first sees nothing.
  expect(store.get()).toBeUndefined();

  // main stores the url the instant a drop lands, before a fresh chat window's renderer has
  // mounted and subscribed — the exact timing that silently dropped the push message.
  store.set("/Users/x/photo.png");

  // The renderer mounts later and pulls it: no race, it's there.
  expect(store.get()).toBe("/Users/x/photo.png");
  // Consumed once so a later reopen can't replay a stale drop.
  expect(store.get()).toBeUndefined();
});

test("chat-prompt store lets a late-mounting chat window pull the pending prompt (same race fix)", () => {
  const store = buildChatPromptStore();
  expect(store.get()).toBeUndefined();
  store.set({ prompt: "## Skill\nsummarize…", label: "summarize" });
  expect(store.get()).toEqual({ prompt: "## Skill\nsummarize…", label: "summarize" });
  // Consumed once so a reopened chat can't replay a stale run.
  expect(store.get()).toBeUndefined();
});

test("launch handler with a real projectPath fires synchronously (no scratch-workspace detour)", () => {
  const child = fakeChild();
  const spawnLaunch = vi.fn<LaunchSpawnFn>(() => child as never);
  const handler = buildLaunchHandler({ spawnLaunch });

  handler({ mode: "opencode", projectPath: "/dev/acme", prompt: "go" });

  // Synchronous: no awaited microtask needed before the spawn happens.
  expect(spawnLaunch).toHaveBeenCalledWith("open", expect.anything());
});

test("launch handler rejects a stale request for a disabled CLI", () => {
  const child = fakeChild();
  const spawnLaunch = vi.fn<LaunchSpawnFn>(() => child as never);
  const onLaunchError = vi.fn();
  const handler = buildLaunchHandler({
    spawnLaunch,
    onLaunchError,
    getAvailableClis: () => ["claude"],
    getCliModels: () => [
      { provider: "claude", models: ["sonnet"] },
      { provider: "codex", models: ["gpt-5.6-sol"] },
    ],
  });

  handler({ mode: "codex", projectPath: "/dev/acme", prompt: "go", model: "gpt-5.6-sol" });

  expect(spawnLaunch).not.toHaveBeenCalled();
  expect(onLaunchError).toHaveBeenCalledWith(
    expect.objectContaining({ mode: "codex" }),
    expect.objectContaining({ message: expect.stringContaining("disabled") }),
  );
});

test("launch handler normalizes an unsupported model to one supported by the valid CLI", () => {
  const child = fakeChild();
  const spawnLaunch = vi.fn<LaunchSpawnFn>(() => child as never);
  const handler = buildLaunchHandler({
    spawnLaunch,
    getAvailableClis: () => ["claude"],
    getCliModels: () => [
      { provider: "claude", models: ["sonnet"] },
      { provider: "codex", models: ["gpt-5.6-sol"] },
    ],
  });

  handler({ mode: "claude", projectPath: "/dev/acme", prompt: "go", model: "gpt-5.6-sol" });

  const scriptPath = spawnLaunch.mock.calls[0]?.[1][0];
  expect(scriptPath).toEqual(expect.stringMatching(/bean-run-.*\.command$/));
  const script = readFileSync(scriptPath!, "utf8");
  expect(script).toContain("'--model' 'sonnet'");
  expect(script).not.toContain("gpt-5.6-sol");
});

test("launch handler keeps open mode available when every terminal CLI is disabled", () => {
  const child = fakeChild();
  const spawnLaunch = vi.fn<LaunchSpawnFn>(() => child as never);
  const handler = buildLaunchHandler({
    spawnLaunch,
    getEditorApp: () => "/Applications/Zed.app",
    getAvailableClis: () => [],
    getCliModels: () => [],
  });

  handler({ mode: "open", projectPath: "/p" });

  expect(spawnLaunch).toHaveBeenCalledWith("open", ["-a", "/Applications/Zed.app", "/p"]);
});

test("launch handler with no project resolves via a bare scratch dir before launching", async () => {
  const child = fakeChild();
  const spawnLaunch = vi.fn<LaunchSpawnFn>(() => child as never);
  const ensureDir = vi.fn(async () => {});
  const handler = buildLaunchHandler({ spawnLaunch, beanDirPath: "/b", ensureDir });

  handler({ mode: "opencode", projectPath: "", prompt: "go" });
  await new Promise((resolve) => setTimeout(resolve, 0));

  expect(ensureDir).toHaveBeenCalledWith("/b/workspace");
  // launchInTerminal writes a real .command script and opens it via `open` — same shape
  // launcher.test.ts already covers; here we're only proving the async resolution ran first.
  expect(spawnLaunch).toHaveBeenCalledWith("open", [expect.stringMatching(/bean-run-.*\.command$/)]);
});

test("buildPendingUpdateStore returns undefined until set, then the same value on repeated get (not consumed)", () => {
  const store = buildPendingUpdateStore();
  expect(store.get()).toBeUndefined();
  store.set("/tmp/bean-update-xyz/Bean.app");
  expect(store.get()).toBe("/tmp/bean-update-xyz/Bean.app");
  expect(store.get()).toBe("/tmp/bean-update-xyz/Bean.app");
});

test("buildUpdateHandlers.check strips stagedUpdatePath/URLs before returning to the renderer, and stores the path for install", async () => {
  const store = buildPendingUpdateStore();
  const handlers = buildUpdateHandlers({
    currentVersion: "0.8.12",
    isPackaged: true,
    checkAndDownloadUpdate: async () => ({
      result: { status: "available", version: "0.8.13", notes: "notes", assetUrl: "https://x/zip", sigUrl: "https://x/sig" },
      stagedUpdatePath: "/tmp/bean-update-xyz/Bean.app",
    }),
    installUpdate: async () => {},
    pendingUpdateStore: store,
    openReleasesPage: () => {},
    cleanupStagedUpdate: async () => {},
  });
  const status = await handlers.check();
  expect(status).toEqual({ status: "available", version: "0.8.13", notes: "notes" });
  expect(store.get()).toBe("/tmp/bean-update-xyz/Bean.app");
});

test("buildUpdateHandlers.check passes up-to-date/error results through unchanged", async () => {
  const handlers = buildUpdateHandlers({
    currentVersion: "0.8.12",
    isPackaged: true,
    checkAndDownloadUpdate: async () => ({ result: { status: "up-to-date" } }),
    installUpdate: async () => {},
    pendingUpdateStore: buildPendingUpdateStore(),
    openReleasesPage: () => {},
    cleanupStagedUpdate: async () => {},
  });
  expect(await handlers.check()).toEqual({ status: "up-to-date" });
});

test("buildUpdateHandlers.install errors when nothing has been checked/downloaded yet", async () => {
  const installed: string[] = [];
  const handlers = buildUpdateHandlers({
    currentVersion: "0.8.12",
    isPackaged: true,
    checkAndDownloadUpdate: async () => ({ result: { status: "up-to-date" } }),
    installUpdate: async (path: string) => { installed.push(path); },
    pendingUpdateStore: buildPendingUpdateStore(),
    openReleasesPage: () => {},
    cleanupStagedUpdate: async () => {},
  });
  expect(await handlers.install()).toEqual({
    status: "error",
    message: "No update is ready to install — check for updates again.",
  });
  expect(installed).toEqual([]);
});

test("buildUpdateHandlers.install calls installUpdate with the stored path", async () => {
  const installed: string[] = [];
  const store = buildPendingUpdateStore();
  const handlers = buildUpdateHandlers({
    currentVersion: "0.8.12",
    isPackaged: true,
    checkAndDownloadUpdate: async () => ({
      result: { status: "available", version: "0.8.13", notes: "notes", assetUrl: "https://x/zip", sigUrl: "https://x/sig" },
      stagedUpdatePath: "/tmp/bean-update-xyz/Bean.app",
    }),
    installUpdate: async (path: string) => { installed.push(path); },
    pendingUpdateStore: store,
    openReleasesPage: () => {},
    cleanupStagedUpdate: async () => {},
  });
  await handlers.check();
  const outcome = await handlers.install();
  expect(installed).toEqual(["/tmp/bean-update-xyz/Bean.app"]);
  expect(outcome).toBeUndefined();
});

test("buildUpdateHandlers.install surfaces an error from installUpdate instead of throwing", async () => {
  const store = buildPendingUpdateStore();
  store.set("/tmp/bean-update-xyz/Bean.app");
  const handlers = buildUpdateHandlers({
    currentVersion: "0.8.12",
    isPackaged: true,
    checkAndDownloadUpdate: async () => ({ result: { status: "up-to-date" } }),
    installUpdate: async () => { throw new Error("EACCES"); },
    pendingUpdateStore: store,
    openReleasesPage: () => {},
    cleanupStagedUpdate: async () => {},
  });
  expect(await handlers.install()).toEqual({ status: "error", message: "EACCES" });
});

test("buildUpdateHandlers.openReleasesPage delegates to the injected opener", () => {
  const opened: boolean[] = [];
  const handlers = buildUpdateHandlers({
    currentVersion: "0.8.12",
    isPackaged: true,
    checkAndDownloadUpdate: async () => ({ result: { status: "up-to-date" } }),
    installUpdate: async () => {},
    pendingUpdateStore: buildPendingUpdateStore(),
    openReleasesPage: () => { opened.push(true); },
    cleanupStagedUpdate: async () => {},
  });
  handlers.openReleasesPage();
  expect(opened).toEqual([true]);
});

test("buildUpdateHandlers.check refuses in a dev build without calling checkAndDownloadUpdate", async () => {
  const checked: string[] = [];
  const handlers = buildUpdateHandlers({
    currentVersion: "0.8.12",
    isPackaged: false,
    checkAndDownloadUpdate: async (v: string) => { checked.push(v); return { result: { status: "up-to-date" } }; },
    installUpdate: async () => {},
    pendingUpdateStore: buildPendingUpdateStore(),
    openReleasesPage: () => {},
    cleanupStagedUpdate: async () => {},
  });
  expect(await handlers.check()).toEqual({ status: "error", message: "Updates aren't available in a dev build." });
  expect(checked).toEqual([]);
});

test("buildUpdateHandlers.install refuses in a dev build without calling installUpdate, even with a pending path", async () => {
  const installed: string[] = [];
  const store = buildPendingUpdateStore();
  store.set("/tmp/bean-update-xyz/Bean.app");
  const handlers = buildUpdateHandlers({
    currentVersion: "0.8.12",
    isPackaged: false,
    checkAndDownloadUpdate: async () => ({ result: { status: "up-to-date" } }),
    installUpdate: async (path: string) => { installed.push(path); },
    pendingUpdateStore: store,
    openReleasesPage: () => {},
    cleanupStagedUpdate: async () => {},
  });
  expect(await handlers.install()).toEqual({ status: "error", message: "Updates aren't available in a dev build." });
  expect(installed).toEqual([]);
});

test("buildUpdateHandlers.check cleans up the previous extracted bundle when a second check supersedes it", async () => {
  const store = buildPendingUpdateStore();
  const cleanedUp: string[] = [];
  let call = 0;
  const handlers = buildUpdateHandlers({
    currentVersion: "0.8.12",
    isPackaged: true,
    checkAndDownloadUpdate: async () => {
      call += 1;
      return {
        result: { status: "available", version: `0.8.1${call + 2}`, notes: "notes", assetUrl: "https://x/zip", sigUrl: "https://x/sig" },
        stagedUpdatePath: `/tmp/bean-update-${call}/Bean.app`,
      };
    },
    installUpdate: async () => {},
    pendingUpdateStore: store,
    openReleasesPage: () => {},
    cleanupStagedUpdate: async (path: string) => { cleanedUp.push(path); },
  });

  await handlers.check();
  expect(cleanedUp).toEqual([]);

  await handlers.check();
  expect(cleanedUp).toEqual(["/tmp/bean-update-1/Bean.app"]);
  expect(store.get()).toBe("/tmp/bean-update-2/Bean.app");
});

test("buildUpdateHandlers.check does not clean up when the new result has no extracted bundle (up-to-date/error)", async () => {
  const store = buildPendingUpdateStore();
  store.set("/tmp/bean-update-1/Bean.app");
  const cleanedUp: string[] = [];
  const handlers = buildUpdateHandlers({
    currentVersion: "0.8.12",
    isPackaged: true,
    checkAndDownloadUpdate: async () => ({ result: { status: "up-to-date" } }),
    installUpdate: async () => {},
    pendingUpdateStore: store,
    openReleasesPage: () => {},
    cleanupStagedUpdate: async (path: string) => { cleanedUp.push(path); },
  });

  await handlers.check();
  expect(cleanedUp).toEqual([]);
  expect(store.get()).toBe("/tmp/bean-update-1/Bean.app");
});

// Dashboard deep links cross renderer → main (bubble click) and ride notification `meta`: both are
// validated before main acts on them.
describe("dashboard targets", () => {
  const at = "2026-10-23T06:00:00.000Z";
  test("keeps only a work, or a run by its id or its start; an invalid part rejects the target", () => {
    expect(parseDashboardTarget({ work: "w1", extra: "x" })).toEqual({ work: "w1" });
    expect(parseDashboardTarget({ run: { runId: "r1", extra: "x" } })).toEqual({ run: { runId: "r1" } });
    expect(parseDashboardTarget({ run: { routine: "nightly", startedAt: at, extra: "x" } })).toEqual({ run: { routine: "nightly", startedAt: at } });
    for (const bad of [
      { work: "" }, { work: 1 }, { run: null }, { run: "r1" }, { run: {} }, { run: { runId: "" } }, { run: { runId: 1, routine: "nightly", startedAt: at } },
      { run: { routine: "nightly" } }, { run: { routine: "nightly", startedAt: "yesterday" } }, { run: { routine: "nightly", startedAt: "2026-13-45T99:99" } },
      { run: { routine: "nightly", startedAt: 0 } }, { run: { routine: "", startedAt: at } }, { routine: "nightly", startedAt: at }, "nightly", null,
    ]) expect(parseDashboardTarget(bad), JSON.stringify(bad)).toBeUndefined();
  });

  test("openComponent payload pairs by kind: URL for chat, target for dashboard, else dropped", () => {
    expect(openComponentPayload("chat", "https://x.test")).toBe("https://x.test");
    expect(openComponentPayload("chat", { routine: "r" })).toBeUndefined();
    expect(openComponentPayload("dashboard", { run: { runId: "r1" } })).toEqual({ run: { runId: "r1" } });
    expect(openComponentPayload("dashboard", "https://x.test")).toBeUndefined();
    expect(openComponentPayload("routines", "https://x.test")).toBeUndefined();
    expect(openComponentPayload("notes", { routine: "r" })).toBeUndefined();
  });

  test("the Signals view of Sprouts and a sprout's prefilled write (#1668); one bad part rejects the target", () => {
    expect(openComponentPayload("routines", { view: "signals", extra: 1 })).toEqual({ view: "signals" });
    expect(openComponentPayload("routines", { view: "signals", signal: "ci.main" })).toEqual({ view: "signals", signal: "ci.main" });
    expect(openComponentPayload("routines", { view: "signals", signal: "Not a key" })).toBeUndefined();
    const prefillWrite = { key: "ci.main", value: "red", sourceKind: "step", stepId: "s1" };
    const open = (v: unknown) => openComponentPayload("routines", v);
    expect(open({ routine: "r", extra: 1 })).toEqual({ routine: "r" });
    expect(open({ routine: "r", tab: "settings", prefillWrite: { ...prefillWrite, extra: 1 } })).toEqual({ routine: "r", tab: "settings", prefillWrite });
    for (const bad of [
      { tab: "settings" }, { routine: "" }, { routine: "r", tab: "steps" }, { routine: "r", prefillWrite: "x" },
      { routine: "r", prefillWrite: { ...prefillWrite, key: "NO" } }, { routine: "r", prefillWrite: { ...prefillWrite, value: "a b" } },
      { routine: "r", prefillWrite: { ...prefillWrite, sourceKind: "chat" } }, { routine: "r", prefillWrite: { ...prefillWrite, stepId: 1 } },
    ]) expect(open(bad), JSON.stringify(bad)).toBeUndefined();
  });

  test("the Dashboard's old signals target opens Sprouts, from a renderer and a notification (#1796)", () => {
    const target = { view: "signals", signal: "ci.main" };
    expect(componentToOpen("dashboard", target)).toEqual({ kind: "routines", target });
    expect(notificationOpens({ open: "dashboard", target })).toEqual({ kind: "routines", target });
    expect(componentToOpen("dashboard", { view: "signals", signal: "Not a key" })).toEqual({ kind: "dashboard" });
    expect(componentToOpen("dashboard", { routine: "r" })).toEqual({ kind: "dashboard" });
    expect(componentToOpen("dashboard", { work: "w1" })).toEqual({ kind: "dashboard", target: { work: "w1" } });
    // A run to show in Sprouts (#1797): the same run key, and only a true `noWork`.
    expect(componentToOpen("routines", { run: { runId: "r1", x: 1 }, noWork: true })).toEqual({ kind: "routines", target: { run: { runId: "r1" }, noWork: true } });
    expect(componentToOpen("routines", { run: { runId: "r1" }, noWork: "yes" })).toEqual({ kind: "routines", target: { run: { runId: "r1" } } });
    expect(componentToOpen("routines", { run: { runId: 1 }, routine: "r" })).toEqual({ kind: "routines" });
    expect(componentToOpen("routines", target)).toEqual({ kind: "routines", target });
  });

  test("a target waits for a fresh or loading window, once; a mounted one only gets the push", () => {
    const t = buildTargetDelivery();
    const signals = { view: "signals" as const, signal: "ci" };
    const sprout = { routine: "r", tab: "settings" as const };
    const work = { work: "w1" };
    t.deliver("dashboard", work);
    t.deliver("routines", signals); // Sprouts isn't open yet
    expect([t.takeDashboard(), t.takeDashboard()]).toEqual([work, undefined]);
    expect([t.takeSprouts(), t.takeSprouts()]).toEqual([signals, undefined]);
    const push = vi.fn();
    t.deliver("routines", sprout, { loading: false, push });
    expect(push).toHaveBeenCalledExactlyOnceWith(IPC.sproutsTarget, sprout);
    expect(t.takeSprouts()).toBeUndefined();
    t.deliver("dashboard", work, { loading: true, push });
    expect(push).toHaveBeenLastCalledWith(IPC.dashboardTarget, work);
    expect(t.takeDashboard()).toEqual(work);
    push.mockClear();
    t.deliver("chat", "https://x.test", { loading: true, push });
    t.deliver("routines", undefined, { loading: true, push });
    expect(push).not.toHaveBeenCalled();
  });

  test("openComponent chat payload accepts avatar-dropped images, rejects malformed ones", () => {
    const img = { path: "/tmp/a.png", mimeType: "image/png", size: 3, data: "AAAA" };
    // data must be exactly `size` bytes of base64, so a lied-about size can't dodge the 10 MB guard.
    expect(openComponentPayload("chat", [{ ...img, size: 0 }])).toBeUndefined();
    expect(openComponentPayload("chat", [{ ...img, data: "AAAAAAAA" }])).toBeUndefined();
    expect(openComponentPayload("chat", [{ ...img, size: -1, data: undefined }])).toBeUndefined();
    const unread = { path: "/tmp/b.gif", mimeType: "image/gif", size: 3 };
    expect(openComponentPayload("chat", [img, unread])).toEqual([img, unread]);
    expect(openComponentPayload("chat", [])).toBeUndefined();
    expect(openComponentPayload("chat", [{ ...img, size: "3" }])).toBeUndefined();
    expect(openComponentPayload("chat", [{ ...img, data: 1 }])).toBeUndefined();
    expect(openComponentPayload("dashboard", [img])).toBeUndefined();
  });

  test("openComponent chat payload accepts a sprout report with no file on disk, rejects malformed ones (#1715)", () => {
    const report = { path: "", name: "weekly report 2026-12-24 08-00.md", mimeType: "text/markdown", size: 3, data: "AAAA" };
    expect(openComponentPayload("chat", [report])).toEqual([report]);
    for (const bad of [{ path: "/tmp/a.md" }, { name: "" }, { name: 1 }, { name: "../a.md" }, { name: "a\\b.md" }, { name: "a.png" }, { size: 9 }]) {
      expect(openComponentPayload("chat", [{ ...report, ...bad }])).toBeUndefined();
    }
  });

  test("openComponent chat payload accepts a skill drop, rejects malformed ones", () => {
    expect(openComponentPayload("chat", { kind: "skill", skill: "deploy" })).toEqual({ kind: "skill", skill: "deploy" });
    expect(openComponentPayload("chat", { kind: "skill", skill: "deploy", param: "https://x.test", extra: 1 }))
      .toEqual({ kind: "skill", skill: "deploy", param: "https://x.test" });
    expect(openComponentPayload("chat", { kind: "skill", skill: "" })).toBeUndefined();
    expect(openComponentPayload("chat", { kind: "skill", skill: "  " })).toBeUndefined();
    expect(openComponentPayload("chat", { kind: "skill", skill: 1 })).toBeUndefined();
    expect(openComponentPayload("chat", { kind: "skill", skill: "deploy", param: 1 })).toBeUndefined();
    expect(openComponentPayload("chat", { kind: "note", skill: "deploy" })).toBeUndefined();
    expect(openComponentPayload("chat", null)).toBeUndefined();
    expect(openComponentPayload("dashboard", { kind: "skill", skill: "deploy" })).toBeUndefined();
  });

  test("a notification click opens what its run did, the Routines panel, or Chat", () => {
    expect(notificationOpens({ open: "dashboard", target: { run: { runId: "r1" } } })).toEqual({ kind: "dashboard", target: { run: { runId: "r1" } } });
    expect(notificationOpens({ open: "dashboard", target: { run: { runId: 1 } } })).toEqual({ kind: "dashboard" });
    expect(notificationOpens({ open: "routines" })).toEqual({ kind: "routines" });
    expect(notificationOpens({ open: "home" })).toEqual({ kind: "chat", home: true }); // #961
    expect(notificationOpens(undefined)).toEqual({ kind: "chat" });
  });
});


describe("chatops handlers (#1538)", () => {
  it("Start/Stop hand back the host's promise, so a refusal reaches the click", async () => {
    const chatopsStart = vi.fn(async () => { throw new Error("Bean is updating"); });
    const chatopsStop = vi.fn(async () => {});
    const h = buildChatopsHandlers({ chatopsStatus: vi.fn(), chatopsStart, chatopsStop });
    await expect(h.start("discord")).rejects.toThrow(/updating/);
    await expect(h.stop("teams")).resolves.toBeUndefined();
    expect(chatopsStop).toHaveBeenCalledWith("teams");
  });

  it("registers Start/Stop as invokes, not sends", () => {
    const ipc = readFileSync(join(__dirname, "../src/ipc.ts"), "utf8");
    const preload = readFileSync(join(__dirname, "../src/preload.ts"), "utf8");
    for (const k of ["chatopsStart", "chatopsStop"]) {
      expect(ipc).toContain(`ipcMain.handle(IPC.${k},`);
      expect(preload).toContain(`ipcRenderer.invoke(IPC.${k},`);
    }
  });
});
