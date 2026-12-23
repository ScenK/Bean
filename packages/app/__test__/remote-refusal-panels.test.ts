// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import type { Routine } from "@bean/core";
import type { SkillProposalView, StepAttemptView } from "@bean/host";
import { RoutinesPanel } from "../src/renderer/components/routines/RoutinesPanel.js";
import { DashboardPanel } from "../src/renderer/components/dashboard/DashboardPanel.js";
import { ProposalsInbox } from "../src/renderer/components/skills/ProposalsInbox.js";

// #1532: a failed or refused core read never leaves a panel stuck, empty-looking or misfiled.
// Generic, offline fixtures only.

(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class { observe(): void {} disconnect(): void {} };
const flush = async (): Promise<void> => { for (let i = 0; i < 6; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
const ipcError = (m: string): Error => new Error(`Error invoking remote method 'x': Error: ${m}`);
const button = (root: HTMLElement, text: string): HTMLButtonElement | undefined =>
  [...root.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === text);

/** `window.bean` from a table of answers: a function is called, anything else is resolved. */
const stub = (answers: Record<string, unknown>): void => {
  const own = { availableClis: async () => [], availableModels: async () => [] };
  (window as unknown as { bean: unknown }).bean = new Proxy(own, {
    get: (t, key: string) => {
      if (key in t) return t[key as keyof typeof t];
      const a = answers[key];
      if (typeof a === "function") return a;
      if (key.startsWith("on")) return () => () => {};
      return async () => a;
    },
  });
};
const mount = async (vnode: ReturnType<typeof h>): Promise<HTMLElement> => {
  const root = document.createElement("div");
  document.body.append(root);
  act(() => render(vnode, root));
  await flush();
  return root;
};
afterEach(() => { for (const r of [...document.body.children]) act(() => render(null, r)); document.body.innerHTML = ""; });

const local = { coreStatus: { kind: "local" }, handshake: { contract: 9, core: "1.0.0", platform: "darwin", capabilities: [] } };

describe("RoutinesPanel", () => {
  const sprout: Routine = { name: "nightly", enabled: true, cron: "0 6 * * *", sinks: { note: true }, steps: [{ kind: "command", command: "true", project: "/srv/app" }] };
  const base = { ...local, routinesList: [sprout], routinesBuilds: [], listSkills: [], getConfig: {}, destinationsList: [], todosList: [], routinesSinkRecipients: {} };

  it("a refused Stop comes back as Stop with the reason, never stuck on Stopping…", async () => {
    stub({
      ...base, listProjects: [{ name: "app", path: "/srv/app" }],
      routinesState: { nightly: { history: [], running: true, runningCount: 1 } },
      routineStop: async () => { throw ipcError("routineStop isn't available on remote cores yet."); },
    });
    const root = await mount(h(RoutinesPanel, null));
    act(() => [...root.querySelectorAll<HTMLElement>(".bean-routines-row")].find((r) => r.textContent!.includes("nightly"))!.click());
    await flush();
    await act(async () => { button(root, "Stop")!.click(); });
    await flush();
    expect(button(root, "Stopping…")).toBeUndefined();
    expect(button(root, "Stop")!.disabled).toBe(false);
    expect(root.querySelector(".bean-status--error")!.textContent).toBe("routineStop isn't available on remote cores yet.");
  });

  it("a failed project read says so with Retry instead of filing healthy sprouts under Needs fixing", async () => {
    let fail = true;
    stub({
      ...base, routinesState: {},
      listProjects: async () => { if (fail) throw ipcError("registry unreadable"); return [{ name: "app", path: "/srv/app" }]; },
    });
    const root = await mount(h(RoutinesPanel, null));
    const sections = (): string[] => [...root.querySelectorAll<HTMLElement>(".bean-routines-section")].map((s) => s.dataset.section ?? "");
    expect(sections()).toEqual(["!unchecked"]);
    expect(root.querySelector(".bean-routines-catalog-error")!.textContent).toContain("registry unreadable");
    fail = false;
    await act(async () => { button(root, "Retry")!.click(); });
    await flush();
    expect(sections()).toEqual(["/srv/app"]);
    expect(root.querySelector(".bean-routines-catalog-error")).toBeNull();
  });
});

describe("RoutinesPanel queue and writes", () => {
  const todoSprout = (name: string): Routine => ({ name, enabled: false, cron: "0 6 * * *", todoDriven: true, sinks: { note: true }, steps: [{ kind: "chat", instruction: "do it" }] });
  const base = { routinesBuilds: [], listSkills: [], listProjects: [], getConfig: {}, destinationsList: [], routinesSinkRecipients: {}, routinesState: {} };
  const openRow = async (root: HTMLElement, name: string): Promise<void> => {
    act(() => [...root.querySelectorAll<HTMLElement>(".bean-routines-row")].find((r) => r.querySelector(".bean-skills-row-name")!.textContent === name)!.click());
    await flush();
  };
  // The queue and Settings live in their own tabs (the sprout page's tab bar).
  const openTab = async (root: HTMLElement, label: string): Promise<void> => {
    act(() => [...root.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((t) => t.textContent!.startsWith(label))!.click());
    await flush();
  };
  const editDescription = async (root: HTMLElement, text: string): Promise<void> => {
    const desc = root.querySelector<HTMLTextAreaElement>(".bean-routines-desc-text")!;
    act(() => { desc.value = text; desc.dispatchEvent(new Event("input")); });
    await flush();
  };

  it("a failed queue read for another sprout never shows (or acts on) the last sprout's todos", async () => {
    const removed: string[] = [];
    stub({
      ...local, ...base, routinesList: [todoSprout("alpha"), todoSprout("beta")],
      todosList: async (name: string) => {
        if (name === "beta") throw ipcError("database is locked");
        return [{ id: "todo-a", routine: "alpha", text: "alpha's job", status: "pending", order: 1 }];
      },
      todosDelete: async (id: string) => { removed.push(id); },
    });
    const root = await mount(h(RoutinesPanel, null));
    await openRow(root, "alpha");
    await openTab(root, "Queue");
    expect(root.textContent).toContain("alpha's job");
    await openRow(root, "beta");
    await openTab(root, "Queue");
    expect(root.textContent).not.toContain("alpha's job");
    expect(root.querySelectorAll(".bean-routines-todo")).toHaveLength(0); // no row, so no Remove to submit alpha's id
    expect(root.textContent).toContain("database is locked");
    expect(removed).toEqual([]);
  });

  it("an attached v9 core that doesn't run the writes leaves Save, Run now, Delete and the toggles disabled", async () => {
    stub({ ...local, ...base, coreStatus: { kind: "remote", host: "me@box", state: "attached" }, routinesList: [todoSprout("alpha")], todosList: [] });
    vi.resetModules(); // a fresh core status for a remote core
    const { RoutinesPanel: RemotePanel } = await import("../src/renderer/components/routines/RoutinesPanel.js");
    const root = await mount(h(RemotePanel, null));
    await openRow(root, "alpha");
    // Run now and the switch are in the header; Save sprout is in the save bar once there's an edit.
    expect(button(root, "Save sprout")).toBeUndefined();
    await editDescription(root, "an unsaved edit");
    for (const text of ["Save sprout", "Run now"]) expect(button(root, text)?.disabled, text).toBe(true);
    expect(root.querySelector<HTMLButtonElement>('[role="switch"]')!.disabled).toBe(true);
    // Delete and Type are in the Settings tab.
    await openTab(root, "Settings");
    for (const text of ["Save sprout", "Delete sprout…", "Always runs", "⚡ Todo-driven"]) expect(button(root, text)?.disabled, text).toBe(true);
    expect(root.querySelector<HTMLButtonElement>(".bean-routines-row .bean-skills-pill")!.disabled).toBe(true);
  });
});

describe("RoutinesPanel review and build panes on a v9 core", () => {
  it("Enable, Discard, Retry build, Edit brief and Dismiss are disabled; nothing is sent", async () => {
    const sent: string[] = [];
    const write = (op: string) => async () => { sent.push(op); return { count: 0 }; };
    const watch: Routine = { name: "feed", enabled: false, watch: { kind: "command", command: "true", everyMinutes: 15 }, sinks: { note: true }, steps: [] };
    const brief = { name: "broken", trigger: "schedule", cron: "0 8 * * *", steps: [{ kind: "chat", instruction: "x" }], sinks: { note: true } };
    stub({
      ...local, coreStatus: { kind: "remote", host: "me@box", state: "attached" },
      routinesList: [watch], routinesState: { feed: { history: [], seeded: false } },
      routinesBuilds: [{ name: "broken", brief, status: "failed", stage: "drafting", startedAt: new Date().toISOString(), error: "boom" }],
      listSkills: [], listProjects: [], getConfig: {}, destinationsList: [], routinesSinkRecipients: {}, todosList: [], routinesPreviewWatch: [],
      routinesEnableWatch: write("routinesEnableWatch"), routinesDelete: write("routinesDelete"),
      routinesBuild: write("routinesBuild"), routinesDismissBuild: write("routinesDismissBuild"),
    });
    vi.resetModules(); // a fresh core status for a remote core
    const { RoutinesPanel: RemotePanel } = await import("../src/renderer/components/routines/RoutinesPanel.js");
    const root = await mount(h(RemotePanel, null));
    const row = (name: string): HTMLElement => [...root.querySelectorAll<HTMLElement>(".bean-routines-row")].find((r) => r.querySelector(".bean-skills-row-name")!.textContent === name)!;
    act(() => row("feed").click());
    await flush();
    for (const text of ["Enable", "Discard"]) expect(button(root, text)?.disabled, text).toBe(true);
    act(() => row("broken").click());
    await flush();
    for (const text of ["Retry build", "Edit brief", "Dismiss"]) expect(button(root, text)?.disabled, text).toBe(true);
    for (const text of ["Enable", "Discard", "Retry build", "Edit brief", "Dismiss"]) act(() => button(root, text)?.click());
    await flush();
    expect(sent).toEqual([]);
  });
});

describe("DashboardPanel full output", () => {
  const started = new Date(Date.now() - 60_000).toISOString();
  const record = { id: "rec-1", startedAt: started, finishedAt: started, status: "ok", digest: "", steps: [{ kind: "chat", ok: true, summary: "one" }] };
  const attempt: StepAttemptView = { runId: "rec-1", stepIndex: 0, round: 1, kind: "chat", ok: true, output: "the whole output" } as StepAttemptView;

  it("a failed attempts read shows the error with Retry — never cached as no output kept", async () => {
    let fail = true;
    stub({
      ...local, routinesList: [{ name: "Nightly", enabled: false, steps: [] }], routinesState: { Nightly: { history: [record] } },
      listMemories: [], memoryOwnerIds: [], getPendingDashboardTarget: undefined,
      routinesAttempts: async () => { if (fail) throw ipcError("database is locked"); return [attempt]; },
    });
    const root = await mount(h(DashboardPanel, {}));
    const head = [...root.querySelectorAll<HTMLButtonElement>(".bean-dash-digest-head")].find((b) => b.textContent!.includes("FULL OUTPUT"))!;
    await act(async () => { head.click(); });
    await flush();
    expect(root.textContent).not.toContain("No step output was kept");
    expect(root.querySelector(".bean-dash-output-error")!.textContent).toContain("database is locked");
    fail = false;
    await act(async () => { button(root, "Retry")!.click(); });
    await flush();
    expect(root.querySelector(".bean-dash-output-error")).toBeNull();
    expect(root.querySelector(".bean-dash-attempt-out")!.textContent).toBe("the whole output");
  });
});

describe("ProposalsInbox evidence", () => {
  const proposal = { id: "p1", skill: "tidy", routine: "retro", createdAt: new Date().toISOString(), rationale: "why", evidence: ["run-12345678"], body: "new", current: "old", stale: false } as unknown as SkillProposalView;

  it("a failed evidence read clears Loading… and Retry reads it again", async () => {
    let fail = true;
    stub({ ...local, routinesAttempts: async () => { if (fail) throw ipcError("database is locked"); return [{ stepIndex: 0, round: 1, kind: "chat", ok: true, output: "did it" }]; } });
    const root = await mount(h(ProposalsInbox, { proposals: { pending: [proposal], applied: [] }, onChanged: async () => {} }));
    await act(async () => { root.querySelector<HTMLButtonElement>(".bean-proposal-evidence")!.click(); });
    await flush();
    expect(root.textContent).not.toContain("Loading…");
    expect(root.querySelector(".bean-proposal-evidence-error")!.textContent).toContain("database is locked");
    fail = false;
    await act(async () => { button(root, "Retry")!.click(); });
    await flush();
    expect(root.querySelector(".bean-proposal-evidence-error")).toBeNull();
    expect(root.textContent).toContain("did it");
  });

  it("Regenerate answers on admission (#1534): a notice until the polled run ends, then the lists reload", async () => {
    let running = true;
    const runNow = vi.fn(async () => ({ started: true }));
    stub({ ...local, skillProposalsReject: { ok: true }, routinesRunNow: runNow, routinesState: async () => ({ retro: { running, history: [] } }) });
    const onChanged = vi.fn(async () => {});
    const root = await mount(h(ProposalsInbox, { proposals: { pending: [{ ...proposal, stale: true }], applied: [] }, onChanged }));
    await act(async () => { button(root, "Regenerate")!.click(); });
    await flush();
    expect(runNow).toHaveBeenCalledWith("retro");
    expect(root.textContent).toContain("Rejected — regenerating tidy in background.");
    const reloads = onChanged.mock.calls.length;
    await act(async () => { await new Promise((r) => setTimeout(r, 5100)); });
    expect(root.textContent).toContain("regenerating"); // still running
    running = false;
    await act(async () => { await new Promise((r) => setTimeout(r, 5100)); });
    await flush();
    expect(root.textContent).not.toContain("regenerating");
    expect(onChanged.mock.calls.length).toBeGreaterThan(reloads);
  }, 15_000);

  it("an older core's refusal reads as unsupported, with no Retry; a stale draft offers no Regenerate it can't run", async () => {
    stub({
      ...local, coreStatus: { kind: "remote", host: "me@box", state: "attached" },
      routinesAttempts: async () => { throw ipcError("routinesAttempts is not allowed over a remote attach."); },
    });
    vi.resetModules(); // the core status is read once per window: a fresh one for a remote core
    const { ProposalsInbox: RemoteInbox } = await import("../src/renderer/components/skills/ProposalsInbox.js");
    const root = await mount(h(RemoteInbox, { proposals: { pending: [{ ...proposal, stale: true }], applied: [] }, onChanged: async () => {} }));
    await act(async () => { root.querySelector<HTMLButtonElement>(".bean-proposal-evidence")!.click(); });
    await flush();
    expect(root.querySelector(".bean-proposal-evidence-error")!.textContent).toMatch(/update it in About|isn't available on remote cores yet/);
    expect(button(root, "Retry")).toBeUndefined();
    expect(button(root, "Regenerate")).toBeUndefined();
    expect(button(root, "Reject")).toBeDefined();
  });

  it("Regenerate keeps the draft when the sprout can't start (#1669)", async () => {
    const reject = vi.fn(async () => ({ ok: true }));
    stub({ ...local, skillProposalsReject: reject, routinesRunNow: async () => ({ started: false, reason: "on hold", blocked: { text: "quota = low", canForce: true } }) });
    const root = await mount(h(ProposalsInbox, { proposals: { pending: [{ ...proposal, stale: true }], applied: [] }, onChanged: async () => {} }));
    await act(async () => { button(root, "Regenerate")!.click(); });
    await flush();
    expect(reject).not.toHaveBeenCalled();
    expect(root.querySelector(".bean-skills-error")!.textContent).toBe("Kept — couldn't re-run \"retro\": it's on hold (quota = low)");
  });
});

describe("RoutinesPanel on a core without signals (#1669)", () => {
  const wired: Routine = {
    name: "wired", enabled: true, cron: "0 6 * * *", sinks: {}, steps: [{ kind: "chat", id: "a", instruction: "x" }],
    requires: [{ mode: "blockIf", key: "quota", is: "low" }], then: [{ id: "t", target: "next", action: "start" }],
    writes: [{ key: "done", values: ["yes"], ttlMinutes: null, on: "step", stepId: "a" }],
  };
  it("shows the wiring read-only with the warning, offers no controls and never sends force", async () => {
    const run = vi.fn(async (..._args: unknown[]) => ({ started: true }));
    stub({
      coreStatus: { kind: "remote", host: "me@box", state: "attached" },
      handshake: { ...local.handshake, ops: ["routinesList", "routinesState", "routinesSave", "routinesRunNow", "routinesDelete"] },
      routinesList: [wired], routinesState: {}, routinesBuilds: [], listSkills: [], listProjects: [], getConfig: {}, destinationsList: [], todosList: [], routinesSinkRecipients: {},
      routinesRunNow: run,
    });
    vi.resetModules(); // a fresh core status for a remote core
    const { RoutinesPanel: RemotePanel } = await import("../src/renderer/components/routines/RoutinesPanel.js");
    const root = await mount(h(RemotePanel, null));
    act(() => root.querySelector<HTMLElement>(".bean-routines-row")!.click());
    await flush();
    const notice = "This core ignores holds and handoffs — these sprouts run regardless. Update it in About.";
    for (const which of ["when", "report"]) {
      const section = (): string => root.querySelector(`.bean-routines-${which}`)!.textContent!;
      expect(section(), which).toContain(notice);
      act(() => root.querySelector<HTMLButtonElement>(`[data-recipe-edit="${which}"]`)!.click());
      expect(section(), which).toContain(notice);
      expect(root.querySelector(".bean-routines-coord"), which).toBeNull();
    }
    expect(button(root, "After another sprout")).toBeUndefined();
    act(() => [...root.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((t) => t.textContent === "Settings")!.click());
    expect(root.querySelector(".bean-routines-writes")!.textContent).toContain(`done = yes · step 1${notice}`);
    expect(root.querySelector(".bean-routines-writes input")).toBeNull();
    await act(async () => { button(root, "Run now")!.click(); });
    await flush();
    expect(run.mock.calls).toEqual([["wired"]]);
  });
});
