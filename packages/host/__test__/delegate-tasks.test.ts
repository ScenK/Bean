import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { createDelegateTasks, resolveDelegateSelection, resolvedPathSpawnFn, type DelegateEvent } from "../src/delegate-tasks.js";
import { createPrivateRuns } from "../src/private-runs.js";
import { COMPLETION_UNCONFIRMED, DelegateUnconfirmedError, HOST_DELEGATE_FINAL_MAX, resumeRefusal, runDelegate, type CliModels, type CliName, type DelegateCallbacks, type DelegateHandle, type DelegateRequest } from "@bean/core";

const CLI_MODELS: CliModels[] = [
  { provider: "claude", models: ["sonnet"] },
  { provider: "codex", models: ["gpt-5.6-sol"] },
];

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "bean-delegate-tasks-"));
}

function harness(opts: { cli?: CliName; dir?: string } = {}) {
  const sent: DelegateEvent[] = [];
  const cancels: string[] = [];
  const cancelCallbacks: ((final?: string) => void)[] = [];
  const captured: DelegateCallbacks[] = [];
  const reqs: DelegateRequest[] = [];
  let nextId = 0;
  const privateRuns = createPrivateRuns();
  const tasks = createDelegateTasks({
    privateRuns,
    projectAllowed: async () => true,
    resolveCli: () => ({ cli: opts.cli ?? "claude" }),
    send: (e) => { sent.push(e); },
    newId: () => `task-${++nextId}`,
    dir: opts.dir ?? tmp(),
    run: (req, cbs) => {
      reqs.push(req);
      captured.push(cbs);
      return { cancel: (onCancelled) => { cancels.push(req.prompt); cancelCallbacks.push(onCancelled); } } satisfies DelegateHandle;
    },
  });
  return { tasks, privateRuns, sent, cancels, cancelCallbacks, captured, reqs, cbs: () => captured.at(-1)!, req: () => reqs.at(-1)! };
}

describe("resolveDelegateSelection", () => {
  it("Auto follows enabled CLI order instead of configured model order", () => {
    expect(resolveDelegateSelection(CLI_MODELS, ["codex", "claude"], "")).toEqual({
      cli: "codex",
      model: "gpt-5.6-sol",
    });
  });

  it("an untouched request honors an enabled configured Codex preference", () => {
    expect(resolveDelegateSelection(CLI_MODELS, ["claude", "codex"], "codex")).toEqual({
      cli: "codex",
      model: "gpt-5.6-sol",
    });
  });

  it("an explicitly selected model may override the configured CLI with a compatible provider", () => {
    expect(resolveDelegateSelection(CLI_MODELS, ["codex", "claude"], "codex", "sonnet")).toEqual({
      cli: "claude",
      model: "sonnet",
    });
  });
});

describe("createDelegateTasks", () => {
  it("says beforehand why a start would be refused, and starts nothing (#1925)", async () => {
    const sent: DelegateEvent[] = [];
    const run = vi.fn();
    const tasks = createDelegateTasks({
      projectAllowed: async (p) => { if (p === "/broken") throw new Error("bad registry"); return p === "/p" || p === "/scratch"; },
      resolveCli: (_m, cli) => (cli === "agy" ? undefined : { cli: "claude" }),
      send: (e) => { sent.push(e); }, newId: () => "t", dir: tmp(), scratchPath: "/scratch", run,
    });
    expect(await tasks.refusal({ projectPath: "/p" })).toBeUndefined();
    expect(await tasks.refusal({ projectPath: "" })).toBeUndefined();
    for (const projectPath of ["/other", "/broken"]) expect(await tasks.refusal({ projectPath })).toBe("That project isn't configured in Bean.");
    expect(await tasks.refusal({ projectPath: "/p", cli: "codex" })).toBe("codex is turned off in Settings — nothing was run.");
    expect(await tasks.refusal({ projectPath: "/p", cli: "agy" })).toContain("No enabled delegate CLI");
    expect(run).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
  });

  it("runs a no-project (\"\") request in the scratch workspace, a real path", async () => {
    const reqs: DelegateRequest[] = [];
    const sent: DelegateEvent[] = [];
    const tasks = createDelegateTasks({
      projectAllowed: async () => true,
      resolveCli: () => ({ cli: "claude" }),
      send: (e) => { sent.push(e); },
      newId: () => "task-scratch",
      dir: tmp(),
      scratchPath: "/home/.bean/workspace",
      run: (req) => { reqs.push(req); return { cancel: () => {} } satisfies DelegateHandle; },
    });
    await tasks.start({ projectPath: "", prompt: "go", instruction: "do it" });
    await tasks.start({ projectPath: "/p", prompt: "go", instruction: "do it" });
    expect(reqs.map((r) => r.projectPath)).toEqual(["/home/.bean/workspace", "/p"]);
    expect(reqs.every((r) => r.fileLinks === true)).toBe(true); // desktop chat → file:// link rule
    expect(sent[0]).toMatchObject({ type: "started", projectPath: "/home/.bean/workspace" });
  });

  it("spawns only in a registered project or the scratch workspace; anything else fails with zero spawns", async () => {
    const reqs: DelegateRequest[] = [];
    const sent: DelegateEvent[] = [];
    const registered = new Set(["/home/.bean/workspace", "/registered"]);
    const tasks = createDelegateTasks({
      projectAllowed: async (path) => registered.has(path),
      resolveCli: () => ({ cli: "claude" }),
      send: (e) => { sent.push(e); },
      newId: (() => { let n = 0; return () => `t-${++n}`; })(),
      dir: tmp(),
      scratchPath: "/home/.bean/workspace",
      run: (req) => { reqs.push(req); return { cancel: () => {} } satisfies DelegateHandle; },
    });
    await tasks.start({ projectPath: "/registered", prompt: "go", instruction: "i" });
    await tasks.start({ projectPath: "", prompt: "go", instruction: "i" });
    await tasks.start({ projectPath: "/etc", prompt: "go", instruction: "i", mountId: "m1" });
    await new Promise((resolve) => setImmediate(resolve));
    expect(reqs.map((r) => r.projectPath)).toEqual(["/registered", "/home/.bean/workspace"]);
    expect(sent.at(-1)).toEqual({ taskId: "t-3", type: "failed", message: "That project isn't configured in Bean.", mountId: "m1" });
  });

  it("a registry read that throws refuses the run", async () => {
    const sent: DelegateEvent[] = [];
    const tasks = createDelegateTasks({
      projectAllowed: async () => { throw new Error("bad json"); },
      resolveCli: () => ({ cli: "claude" }),
      send: (e) => { sent.push(e); },
      newId: () => "t",
      dir: tmp(),
      run: () => { throw new Error("must not spawn"); },
    });
    await tasks.start({ projectPath: "/p", prompt: "go", instruction: "i" });
    await new Promise((resolve) => setImmediate(resolve));
    expect(sent).toEqual([{ taskId: "t", type: "failed", message: "That project isn't configured in Bean." }]);
  });

  it("uses one resolved compatible CLI/model pair for a delegate request", async () => {
    const reqs: DelegateRequest[] = [];
    const tasks = createDelegateTasks({
      projectAllowed: async () => true,
      resolveCli: () => ({ cli: "codex", model: "gpt-5.6-sol" }),
      send: () => {},
      newId: () => "task-pair",
      dir: tmp(),
      run: (req) => {
        reqs.push(req);
        return { cancel: () => {} } satisfies DelegateHandle;
      },
    });

    await tasks.start({ projectPath: "/p", prompt: "go", instruction: "do it", model: "sonnet" });

    expect(reqs).toEqual([{
      cli: "codex",
      projectPath: "/p",
      prompt: "go",
      model: "gpt-5.6-sol",
      fileLinks: true,
    }]);
  });

  it("browser comes only from main's re-resolved skill, never a forged or absent name", async () => {
    const reqs: DelegateRequest[] = [];
    const tasks = createDelegateTasks({
      projectAllowed: async () => true,
      resolveCli: () => ({ cli: "claude" }),
      send: () => {},
      newId: (() => { let n = 0; return () => `t-${++n}`; })(),
      dir: tmp(),
      skillBrowser: async (name) => name === "web-post",
      run: (req) => { reqs.push(req); return { cancel: () => {} } satisfies DelegateHandle; },
    });
    await tasks.start({ projectPath: "/a", prompt: "go", instruction: "i", skillName: "web-post" });
    await tasks.start({ projectPath: "/b", prompt: "go", instruction: "i", skillName: "../forged" });
    await tasks.start({ projectPath: "/c", prompt: "go", instruction: "i" });
    expect(reqs.map((r) => r.browser)).toEqual([true, undefined, undefined]);
  });

  it("start resolves the CLI, spawns via run, and emits started", async () => {
    const h = harness({ cli: "opencode" });
    const id = await h.tasks.start({ projectPath: "/p", prompt: "go", instruction: "do it" });
    expect(id).toBe("task-1");
    expect(h.req()).toEqual({ cli: "opencode", projectPath: "/p", prompt: "go", fileLinks: true });
    expect(h.sent).toEqual([{ taskId: "task-1", type: "started", cli: "opencode", projectPath: "/p", instruction: "do it" }]);
  });

  it("emits a deferred failed event when no CLI is available", async () => {
    const sent: DelegateEvent[] = [];
    const tasks = createDelegateTasks({
      projectAllowed: async () => true,
      resolveCli: () => undefined,
      send: (e) => { sent.push(e); },
      newId: () => "task-x",
      dir: tmp(),
      run: () => { throw new Error("must not spawn"); },
    });
    await tasks.start({ projectPath: "/p", prompt: "go", instruction: "do it" });
    expect(sent).toEqual([]);
    await new Promise((resolve) => setImmediate(resolve));
    expect(sent).toEqual([{ taskId: "task-x", type: "failed", message: "No enabled delegate CLI found — enable one in Settings." }]);
  });

  it("an explicit cli runs exactly that CLI, or fails without spawning", async () => {
    const models: CliModels[] = [...CLI_MODELS, { provider: "opencode", models: ["sonnet"] }];
    let enabled: CliName[] = ["claude", "codex", "opencode"];
    const reqs: DelegateRequest[] = [];
    const sent: DelegateEvent[] = [];
    let n = 0;
    const tasks = createDelegateTasks({
      projectAllowed: async () => true,
      // main.ts's resolver: `cli` replaces the Settings preference ("claude" here).
      resolveCli: (model, cli) => resolveDelegateSelection(models, enabled, cli ?? "claude", model),
      send: (e) => { sent.push(e); },
      newId: () => `task-${++n}`,
      dir: tmp(),
      run: (req) => { reqs.push(req); return { cancel: () => {} }; },
    });
    const go = { projectPath: "/p", prompt: "go", instruction: "do it" };
    await tasks.start({ ...go, cli: "codex" }); // no model: codex's own
    await tasks.start({ ...go, cli: "opencode", model: "sonnet" }); // shared id: the picked CLI wins
    await tasks.start({ ...go, model: "sonnet" }); // omitted: Settings preference, as before
    expect(reqs.map((r) => [r.cli, r.model])).toEqual([["codex", "gpt-5.6-sol"], ["opencode", "sonnet"], ["claude", "sonnet"]]);

    enabled = ["claude", "opencode"]; // codex turned off after the card rendered
    sent.length = 0;
    await tasks.start({ ...go, cli: "codex", model: "gpt-5.6-sol" });
    await new Promise((resolve) => setImmediate(resolve));
    expect(reqs).toHaveLength(3);
    expect(sent).toEqual([expect.objectContaining({ type: "failed", message: "codex is turned off in Settings or doesn't offer gpt-5.6-sol — nothing was run." })]);
  });

  it("forwards output, done, and failed callbacks as events", async () => {
    const h = harness();
    const id = await h.tasks.start({ projectPath: "/p", prompt: "go", instruction: "do it" });
    h.cbs().onOutput("▸ Edit");
    h.cbs().onDone("all done");
    expect(h.sent.slice(1)).toEqual([
      { taskId: id, type: "output", line: "▸ Edit" },
      { taskId: id, type: "done", result: "all done" },
    ]);
  });

  it("done and failed events carry the agent's image paths, and omit the field when there are none (#1408)", async () => {
    const h = harness();
    const a = await h.tasks.start({ projectPath: "/p", prompt: "go", instruction: "do it" });
    h.cbs().onDone("drew it", "sess", ["/g/a.png"]);
    expect(h.sent.at(-1)).toEqual({ taskId: a, type: "done", result: "drew it", images: ["/g/a.png"] });
    const b = await h.tasks.start({ projectPath: "/p", prompt: "go", instruction: "do it" });
    h.cbs().onError(new Error("exited"), "FAILED: half done", ["/g/b.png"]);
    expect(h.sent.at(-1)).toMatchObject({ taskId: b, type: "failed", images: ["/g/b.png"] });
    const c = await h.tasks.start({ projectPath: "/p", prompt: "go", instruction: "do it" });
    h.cbs().onDone("no art", "sess", []);
    expect(h.sent.at(-1)).not.toHaveProperty("images");
  });

  it("an unconfirmed claude completion fails flagged completionUnconfirmed; other failures aren't (#1505)", async () => {
    const h = harness();
    const a = await h.tasks.start({ projectPath: "/p", prompt: "go", instruction: "do it" });
    h.cbs().onError(new DelegateUnconfirmedError(), "Done, PR #12.");
    expect(h.sent.at(-1)).toEqual({ taskId: a, type: "failed", message: COMPLETION_UNCONFIRMED, final: "Done, PR #12.", completionUnconfirmed: true });
    await h.tasks.start({ projectPath: "/p", prompt: "go", instruction: "do it" });
    h.cbs().onError(new Error(COMPLETION_UNCONFIRMED)); // the flag comes from the error's class, not its text
    expect(h.sent.at(-1)).not.toHaveProperty("completionUnconfirmed");
  });

  it("failed and cancelled events carry the agent's final message, trimmed (#1131)", async () => {
    const h = harness();
    const a = await h.tasks.start({ projectPath: "/p", prompt: "go", instruction: "do it" });
    h.cbs().onText?.("working on it");
    h.cbs().onError(new Error("no token"), "  FAILED: no token\n\nFixed the bug; didn't push.  ");
    expect(h.sent.at(-1)).toEqual({ taskId: a, type: "failed", message: "no token", final: "FAILED: no token\n\nFixed the bug; didn't push." });
    const b = await h.tasks.start({ projectPath: "/p", prompt: "go", instruction: "do it" });
    h.cbs().onText?.("latest prose");
    h.cbs().onError(new Error("exited"));
    expect(h.sent.at(-1)).toMatchObject({ taskId: b, type: "failed", final: "latest prose" }); // no final from core: prose fallback
    const c = await h.tasks.start({ projectPath: "/p", prompt: "go", instruction: "do it" });
    h.tasks.cancel(c);
    h.cancelCallbacks.at(-1)!("x".repeat(5000));
    const cancelled = h.sent.at(-1) as Extract<DelegateEvent, { type: "cancelled" }>;
    expect(cancelled.final).toBe("x".repeat(5000)); // within HOST_DELEGATE_FINAL_MAX: whole, no originalLength
    expect(cancelled.originalLength).toBeUndefined();
  });

  it("a final past HOST_DELEGATE_FINAL_MAX keeps its raw 60/40 head+tail (no marker) and its original length (#1507)", async () => {
    const h = harness();
    const a = await h.tasks.start({ projectPath: "/p", prompt: "go", instruction: "do it" });
    const long = `FAILED: ${"y".repeat(23_982)}\nlast line`; // 24,000 chars
    const kept = `${long.slice(0, 12_000)}${long.slice(-8_000)}`;
    h.cbs().onError(new Error("exited"), long);
    const failed = h.sent.at(-1) as Extract<DelegateEvent, { type: "failed" }>;
    expect(failed.final).toBe(kept);
    expect(failed.final!.length).toBe(HOST_DELEGATE_FINAL_MAX);
    expect(failed.final!.endsWith("\nlast line")).toBe(true);
    expect(failed.originalLength).toBe(24_000);
    const b = await h.tasks.start({ projectPath: "/p", prompt: "go", instruction: "do it" });
    h.tasks.cancel(b);
    h.cancelCallbacks.at(-1)!(long);
    expect(h.sent.at(-1)).toMatchObject({ taskId: b, type: "cancelled", final: kept, originalLength: 24_000 });
  });

  it("cancel emits cancelled only after the handle confirms termination; later callbacks are ignored", async () => {
    const h = harness();
    const id = await h.tasks.start({ projectPath: "/p", prompt: "go", instruction: "do it" });
    h.tasks.cancel(id);
    expect(h.cancels).toEqual(["go"]);
    expect(h.sent.at(-1)).toMatchObject({ taskId: id, type: "started" });
    h.cancelCallbacks[0]!();
    expect(h.sent.at(-1)).toEqual({ taskId: id, type: "cancelled" });
    h.cbs().onDone("too late");
    h.cbs().onOutput("too late");
    expect(h.sent.filter((e) => e.type === "done" || e.type === "output")).toEqual([]);
  });

  it("cancel of an unknown or finished task is a no-op", async () => {
    const h = harness();
    const id = await h.tasks.start({ projectPath: "/p", prompt: "go", instruction: "do it" });
    h.cbs().onDone("done");
    const before = h.sent.length;
    h.tasks.cancel(id);
    h.tasks.cancel("nope");
    expect(h.sent.length).toBe(before);
  });

  it("two starts on one project run at once, each recorded and settled on its own", async () => {
    const dir = tmp();
    const h = harness({ dir });
    const idA = await h.tasks.start({ projectPath: "/p", prompt: "one", instruction: "do it" });
    const idB = await h.tasks.start({ projectPath: "/p", prompt: "two", instruction: "do it again" });
    expect(h.reqs.map((r) => r.prompt)).toEqual(["one", "two"]);
    expect(h.sent).toContainEqual({ taskId: idB, type: "started", cli: "claude", projectPath: "/p", instruction: "do it again" });
    expect(readdirSync(join(dir, "runs")).sort()).toEqual([`${idA}.json`, `${idB}.json`]);
    h.captured[0]!.onDone("first");
    expect(h.sent).toContainEqual({ taskId: idA, type: "done", result: "first" });
    expect(readdirSync(join(dir, "runs"))).toEqual([`${idB}.json`]);
    // Another process sharing ~/.bean (a bot, or a relaunch) isn't refused either.
    const h2 = harness({ dir });
    await h2.tasks.start({ projectPath: "/p", prompt: "three", instruction: "again" });
    expect(h2.reqs).toHaveLength(1);
  });

  it("cancelChat cancels a chat's runs, whichever window started them, and emits cancelled for each", async () => {
    const h = harness();
    const a = await h.tasks.start({ projectPath: "/p", prompt: "one", instruction: "do it", mountId: "a", chatId: "c" });
    const b = await h.tasks.start({ projectPath: "/q", prompt: "two", instruction: "do it too", mountId: "b", chatId: "c" });
    await h.tasks.start({ projectPath: "/r", prompt: "three", instruction: "another chat", mountId: "a", chatId: "d" });
    h.tasks.cancelChat("c");
    expect(h.cancels).toEqual(["one", "two"]);
    expect(h.sent.filter((e) => e.type === "cancelled")).toEqual([]);
    h.cancelCallbacks.forEach((cb) => cb());
    expect(h.sent.filter((e) => e.type === "cancelled").map((e) => e.taskId)).toEqual([a, b]);
  });

  it("a chat's run goes on without the window that started it, also while it is still starting (#1926)", async () => {
    const h = harness();
    const starting = h.tasks.start({ projectPath: "/p", prompt: "one", instruction: "do it", mountId: "a", chatId: "c" });
    h.tasks.cancelMount("a");
    const id = await starting;
    h.tasks.cancelMount("a");
    expect(h.cancels).toEqual([]);
    h.cbs().onDone("done");
    expect(h.sent.at(-1)).toMatchObject({ taskId: id, type: "done", result: "done" });
  });

  it("cancelMount cancels only that window's tasks that run for no chat", async () => {
    const h = harness();
    await h.tasks.start({ projectPath: "/p", prompt: "one", instruction: "do it", mountId: "a" });
    await h.tasks.start({ projectPath: "/q", prompt: "two", instruction: "do it too", mountId: "b" });
    await h.tasks.start({ projectPath: "/r", prompt: "three", instruction: "no chat" });
    h.tasks.cancelMount("a");
    h.tasks.cancelMount("a");
    expect(h.cancels).toEqual(["one"]);
  });

  it("tags every event with the chat that started it, so a hidden chat still gets its result", async () => {
    const h = harness();
    await h.tasks.start({ projectPath: "/p", prompt: "one", instruction: "do it", mountId: "a" });
    h.cbs().onOutput("working");
    h.cbs().onDone("done");
    await h.tasks.start({ projectPath: "/r", prompt: "three", instruction: "no chat" });
    expect(h.sent.map((e) => [e.type, e.mountId])).toEqual([["started", "a"], ["output", "a"], ["done", "a"], ["started", undefined]]);
  });

  it("cancelChat skips already-finished tasks and is idempotent", async () => {
    const h = harness();
    await h.tasks.start({ projectPath: "/p", prompt: "one", instruction: "do it", chatId: "c" });
    h.cbs().onDone("done");
    h.tasks.cancelChat("c");
    h.tasks.cancelChat("c");
    expect(h.cancels).toEqual([]);
    expect(h.sent.filter((e) => e.type === "cancelled")).toEqual([]);
  });

  it("interruptAll leaves run records in place, leaves a chat outbox notice per task, and clears in-memory state", async () => {
    const dir = tmp();
    const h = harness({ dir });
    await h.tasks.start({ projectPath: "/p", prompt: "one", instruction: "fix the bug" });
    await h.tasks.start({ projectPath: "/q", prompt: "two", instruction: "add the feature" });
    h.tasks.interruptAll();
    expect(h.cancels).toEqual(["one", "two"]);
    // The records are NOT released: this process is exiting with no confirmation the delegate
    // children actually stopped, so boot cleanup must still find them.
    expect(readdirSync(join(dir, "runs"))).toHaveLength(2);
    const outboxFiles = readdirSync(join(dir, "outbox"));
    expect(outboxFiles).toHaveLength(2);
    expect(outboxFiles.every((f) => f.startsWith("chat-"))).toBe(true);
  });

  it("cancel does not release the run record until the handle confirms the child actually stopped", async () => {
    const dir = tmp();
    const h = harness({ dir });
    await h.tasks.start({ projectPath: "/p", prompt: "one", instruction: "do it" });
    h.tasks.cancel("task-1");
    // SIGTERM sent (via h.cancels), but the confirmation callback hasn't fired yet — crash
    // cleanup must still see the run.
    expect(readdirSync(join(dir, "runs"))).toHaveLength(1);
    expect(h.sent.filter((e) => e.type === "cancelled")).toEqual([]);
    h.cancelCallbacks[0]!();
    expect(h.sent.filter((e) => e.type === "cancelled")).toHaveLength(1);
    expect(readdirSync(join(dir, "runs"))).toEqual([]); // released only now
  });
});

describe("timeout racing Stop (real runDelegate)", () => {
  it("a Stop between the timeout SIGTERM and close still settles the task as failed and releases it", async () => {
    vi.useFakeTimers();
    try {
      const dir = tmp();
      const sent: DelegateEvent[] = [];
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: () => true });
      const tasks = createDelegateTasks({
        projectAllowed: async () => true,
        resolveCli: () => ({ cli: "claude" }),
        send: (e) => { sent.push(e); },
        newId: () => "task-1",
        dir,
        run: (req, cbs) => runDelegate(req, cbs, () => child as unknown as ChildProcess, 60_000),
      });
      const id = await tasks.start({ projectPath: "/p", prompt: "go", instruction: "do it" });
      vi.advanceTimersByTime(60_000); // timeout fires: SIGTERM sent, child not yet closed
      tasks.cancel(id);
      child.emit("close", 143);
      expect(sent.at(-1)).toMatchObject({ taskId: id, type: "failed", message: expect.stringContaining("timed out") });
      expect(readdirSync(join(dir, "runs"))).toEqual([]);
      tasks.cancel(id); // task is gone — no-op
      expect(sent.filter((e) => e.type === "failed" || e.type === "cancelled")).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("delegate session receipts", () => {
  it("a session id reported synchronously during spawn still reaches the failed event; the run is recorded", async () => {
    const dir = tmp();
    const sent: DelegateEvent[] = [];
    let captured: DelegateCallbacks | undefined;
    const tasks = createDelegateTasks({
      projectAllowed: async () => true,
      resolveCli: () => ({ cli: "claude", model: "opus" }),
      send: (e) => { sent.push(e); },
      newId: () => "t1",
      dir,
      run: (_req, cbs) => {
        cbs.onSessionStart?.(1, "sess-1");
        captured = cbs;
        return { cancel: () => {} };
      },
    });
    await tasks.start({ projectPath: "/it's/p", prompt: "composed", instruction: "fix it" });
    captured!.onError(new Error("boom"));
    expect(sent.at(-1)).toEqual({
      taskId: "t1", type: "failed", message: "boom",
      receipt: { label: "claude · sess…", command: "cd '/it'\\''s/p' && claude --resume sess-1", sessionId: "sess-1", agent: "claude" },
    });
    const db = new DatabaseSync(join(dir, "bean.db"));
    const rows = db.prepare("SELECT surface, instruction, model FROM delegate_runs").all();
    db.close();
    // The picked model is recorded so Continue live can reapply it (#613).
    expect(rows.map((r) => ({ ...r }))).toEqual([{ surface: "desktop", instruction: "fix it", model: "opus" }]);
  });

  /** The run log's rows, by session: what was asked. */
  const logged = (dir: string): Record<string, unknown> => {
    if (!existsSync(join(dir, "bean.db"))) return {};
    const db = new DatabaseSync(join(dir, "bean.db"));
    const rows = db.prepare("SELECT session_id, instruction FROM delegate_runs").all();
    db.close();
    return Object.fromEntries(rows.map((r) => [r.session_id as string, r.instruction]));
  };
  const records = (dir: string): string[] => (existsSync(join(dir, "runs")) ? readdirSync(join(dir, "runs")) : []);

  it("an off-the-record run leaves nothing on disk; its session is kept in memory for its own chat (#1971)", async () => {
    const dir = tmp();
    const h = harness({ dir });
    await h.tasks.start({ projectPath: "/p", prompt: "composed secret", instruction: "secret plan", offRecord: true, mountId: "m1", chatId: "c" });
    expect(records(dir)).toEqual([]);
    h.cbs().onSessionStart?.(1, "sess-3");
    h.cbs().onDone("ok");
    expect(h.sent.at(-1)).toMatchObject({ type: "done", receipt: { sessionId: "sess-3" } });
    expect(logged(dir)).toEqual({});
    expect(h.privateRuns.find("c", "sess-3")).toEqual({ surface: "desktop", cli: "claude", sessionId: "sess-3", projectPath: "/p", instruction: "" });
    expect(h.privateRuns.find("d", "sess-3")).toBeUndefined();
  });

  it("a quit cancels an off-the-record run without a notice for the next launch (#1971)", async () => {
    const dir = tmp();
    const h = harness({ dir });
    await h.tasks.start({ projectPath: "/p", prompt: "secret", instruction: "secret plan", offRecord: true, chatId: "c" });
    await h.tasks.start({ projectPath: "/p", prompt: "open", instruction: "open plan", chatId: "d" });
    h.tasks.interruptAll();
    expect(h.cancels).toEqual(["secret", "open"]);
    const notices = readdirSync(join(dir, "outbox")).map((f) => readFileSync(join(dir, "outbox", f), "utf8"));
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("open plan");
  });

  it("a chat that goes off the record silences its runs whose window has left (#1926)", async () => {
    const dir = tmp();
    const h = harness({ dir });
    await h.tasks.start({ projectPath: "/p", prompt: "p", instruction: "secret plan", mountId: "m1", chatId: "c" });
    const mine = h.cbs();
    await h.tasks.start({ projectPath: "/p", prompt: "p", instruction: "another plan", mountId: "m1", chatId: "d" });
    h.tasks.cancelMount("m1");
    h.tasks.forgetChat("c");
    expect(records(dir)).toEqual(["task-2.json"]);
    mine.onSessionStart?.(1, "mine");
    h.cbs().onSessionStart?.(1, "other");
    expect(logged(dir)).toEqual({ other: "another plan" });
  });

  it("off the record switched on later: no row stays, from before or after the session id (#1840)", async () => {
    const dir = tmp();
    const h = harness({ dir });
    const start = (mountId: string) => h.tasks.start({ projectPath: "/p", prompt: "p", instruction: "secret plan", mountId });
    await start("m1");
    h.cbs().onSessionStart?.(1, "finished");
    h.cbs().onDone("ok");
    await start("m1");
    h.cbs().onSessionStart?.(1, "running");
    await start("m1");
    const waiting = h.cbs();
    await start("m2");
    h.cbs().onSessionStart?.(1, "other-chat");
    const checking = start("m1"); // still in its async checks
    h.tasks.forgetChat("mount:m1");
    await checking;
    waiting.onSessionStart?.(1, "waiting");
    h.cbs().onSessionStart?.(1, "checking");
    expect(logged(dir)).toEqual({ "other-chat": "secret plan" });
    for (const id of ["finished", "running", "waiting", "checking"]) expect(h.privateRuns.find("mount:m1", id)).toBeDefined();
  });

  it("a cancelled run carries the receipt; a run with no valid session id has none", async () => {
    const h = harness();
    await h.tasks.start({ projectPath: "/p", prompt: "go", instruction: "go" });
    h.cbs().onSessionStart?.(1, "sess-2");
    h.tasks.cancel("task-1");
    h.cancelCallbacks[0]!();
    expect(h.sent.at(-1)).toMatchObject({ type: "cancelled", receipt: { command: "cd '/p' && claude --resume sess-2" } });
    await h.tasks.start({ projectPath: "/q", prompt: "go", instruction: "go" });
    h.cbs().onSessionStart?.(2, "--help");
    h.cbs().onDone("ok");
    expect(h.sent.at(-1)).toEqual({ taskId: "task-2", type: "done", result: "ok" });
  });
});


// opencode takes its working dir from an inherited PWD over the spawn cwd (#247).
it("the resolved-PATH spawn sets PWD to the spawn cwd", async () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "bean-pwd-")));
  const child = resolvedPathSpawnFn("/usr/bin:/bin")!(process.execPath, ["-e", "process.stdout.write(process.env.PWD ?? '')"], cwd);
  let out = "";
  child.stdout?.on("data", (d) => { out += String(d); });
  await new Promise((resolve) => child.on("close", resolve));
  expect(out).toBe(cwd);
});

describe("createDelegateTasks — cardless continuations (#1113)", () => {
  const SESSION = "3f2a9c1e-0000-4000-8000-000000000001";

  it("a continuation resumes strictly, is busy on its session from the start, and flags a refused resume", async () => {
    const h = harness();
    const ended = vi.fn(() => false);
    const taskId = await h.tasks.start({ projectPath: "/p", prompt: "go on", instruction: "go on" }, { resume: SESSION, onEnd: ended });
    expect(h.req()).toMatchObject({ resume: SESSION, strictResume: true });
    expect(h.tasks.busy(SESSION)).toBe(true);
    h.cbs().onError(new Error(resumeRefusal("claude")));
    expect(h.sent.at(-1)).toMatchObject({ taskId, type: "failed", resumeRefused: true });
    expect(h.sent.at(-1)).not.toHaveProperty("granted");
    expect(ended).toHaveBeenCalledOnce();
    expect(h.tasks.busy(SESSION)).toBe(false);
  });

  it("reports a confirmed run's session and marks its end `granted` when the grant anchors it", async () => {
    const h = harness();
    const onSession = vi.fn();
    await h.tasks.start({ projectPath: "/p", prompt: "go", instruction: "go" }, { onSession, onEnd: () => true });
    expect(h.req().resume).toBeUndefined();
    h.cbs().onSessionStart?.(123, SESSION);
    expect(onSession).toHaveBeenCalledWith({ sessionId: SESSION, cli: "claude", browser: false, projectPath: "/p" });
    expect(h.tasks.busy(SESSION)).toBe(true);
    h.cbs().onDone("ok");
    expect(h.sent.at(-1)).toMatchObject({ type: "done", granted: true });
    // Any other failure is not a refused resume.
    await h.tasks.start({ projectPath: "/p", prompt: "go", instruction: "go" }, { resume: SESSION });
    h.cbs().onError(new Error("boom"));
    expect(h.sent.at(-1)).not.toHaveProperty("resumeRefused");
  });

  it("a continuation holds its session from the call on — before its async checks — and its started push carries its card", async () => {
    let allow!: (ok: boolean) => void;
    const sent: DelegateEvent[] = [];
    const tasks = createDelegateTasks({
      projectAllowed: () => new Promise<boolean>((r) => { allow = r; }), resolveCli: () => ({ cli: "claude" }),
      send: (e) => { sent.push(e); }, newId: () => "t", dir: tmp(),
      run: () => ({ cancel: () => {} }) satisfies DelegateHandle,
    });
    const card = { projectPath: "/p", instruction: "go on", composedPrompt: "go on", cli: "claude" as const };
    const started = tasks.start({ projectPath: "/p", prompt: "go on", instruction: "go on" }, { resume: SESSION, continued: card });
    expect(tasks.busy(SESSION)).toBe(true); // still awaiting projectAllowed
    allow(true);
    await started;
    expect(tasks.busy(SESSION)).toBe(true);
    expect(sent[0]).toMatchObject({ type: "started", continued: card });
    // A refused start frees it.
    const refused = tasks.start({ projectPath: "/x", prompt: "go", instruction: "go" }, { resume: "other" });
    expect(tasks.busy("other")).toBe(true);
    allow(false);
    await refused;
    expect(tasks.busy("other")).toBe(false);
  });

  it("a continuation never widens browser access", async () => {
    const reqs: DelegateRequest[] = [];
    const tasks = createDelegateTasks({
      projectAllowed: async () => true, resolveCli: () => ({ cli: "claude" }), send: () => {}, newId: () => "t", dir: tmp(),
      skillBrowser: async () => true,
      run: (req) => { reqs.push(req); return { cancel: () => {} } satisfies DelegateHandle; },
    });
    await tasks.start({ projectPath: "/p", prompt: "go", instruction: "go", skillName: "web" }, { resume: SESSION, browserAllowed: false });
    await tasks.start({ projectPath: "/p", prompt: "go", instruction: "go", skillName: "web" }, { resume: SESSION, browserAllowed: true });
    expect(reqs.map((r) => r.browser)).toEqual([undefined, true]);
  });
});

describe("createDelegateTasks — hasMount (#1378)", () => {
  it("counts a chat's delegate from the call on — through its async checks — until it settles", async () => {
    const allows: ((ok: boolean) => void)[] = [];
    const captured: DelegateCallbacks[] = [];
    const tasks = createDelegateTasks({
      projectAllowed: () => new Promise<boolean>((r) => { allows.push(r); }), resolveCli: () => ({ cli: "claude" }),
      send: () => {}, newId: () => `t${allows.length}`, dir: tmp(),
      run: (_req, cbs) => { captured.push(cbs); return { cancel: () => {} } satisfies DelegateHandle; },
    });
    const first = tasks.start({ projectPath: "/p", prompt: "go", instruction: "go", mountId: "a" });
    const second = tasks.start({ projectPath: "/p", prompt: "go", instruction: "go", mountId: "a" });
    expect(tasks.hasMount("a")).toBe(true); // both still awaiting projectAllowed
    expect(tasks.hasMount("b")).toBe(false);
    allows[0]!(false); // a refused start…
    await first;
    expect(tasks.hasMount("a")).toBe(true); // …leaves the overlapping one counted
    allows[1]!(true);
    await second;
    expect(tasks.hasMount("a")).toBe(true); // running
    captured[0]!.onDone("ok");
    expect(tasks.hasMount("a")).toBe(false);
  });
});

describe("createDelegateTasks — cancel during the async checks (#1442)", () => {
  function pendingHarness(gate: "project" | "skill") {
    const resolvers: ((ok: boolean) => void)[] = [];
    const deferred = (): Promise<boolean> => new Promise<boolean>((r) => { resolvers.push(r); });
    const sent: DelegateEvent[] = [];
    const run = vi.fn((_req: DelegateRequest, _cbs: DelegateCallbacks) => ({ cancel: () => {} }) satisfies DelegateHandle);
    const dir = tmp();
    let n = 0;
    const tasks = createDelegateTasks({
      projectAllowed: gate === "project" ? deferred : async () => true,
      skillBrowser: gate === "skill" ? deferred : async () => false,
      resolveCli: () => ({ cli: "claude" }), send: (e) => { sent.push(e); }, newId: () => `t${++n}`, dir, run,
    });
    const start = (mountId: string, chatId?: string) => tasks.start({ projectPath: "/p", prompt: "go", instruction: "go", skillName: "web", mountId, chatId });
    // Wait until the start is parked on the gated check (skillBrowser runs after a resolved projectAllowed).
    const parked = async (): Promise<void> => { while (resolvers.length === 0) await new Promise((r) => setImmediate(r)); };
    return { tasks, sent, run, dir, start, parked, resolve: (ok: boolean) => resolvers.shift()!(ok) };
  }

  it("cancelMount while projectAllowed is pending spawns nothing and leaks nothing", async () => {
    const h = pendingHarness("project");
    const started = h.start("m");
    await h.parked();
    h.tasks.cancelMount("m");
    h.resolve(true);
    const taskId = await started;
    await new Promise((r) => setImmediate(r));
    expect(h.run).not.toHaveBeenCalled();
    expect(h.tasks.hasMount("m")).toBe(false);
    expect(h.sent).toEqual([{ taskId, type: "cancelled", teardown: true, mountId: "m" }]);
    expect(readdirSync(h.dir).filter((f) => f.startsWith("run"))).toEqual([]); // no recordRun
  });

  it("cancelChat while skillBrowser is pending spawns nothing", async () => {
    const h = pendingHarness("skill");
    const started = h.start("m", "c");
    await h.parked();
    h.tasks.cancelChat("c");
    h.resolve(true);
    await started;
    expect(h.run).not.toHaveBeenCalled();
    expect(h.tasks.hasMount("m")).toBe(false);
  });

  it("interruptAll while pending spawns nothing", async () => {
    const h = pendingHarness("project");
    const started = h.start("m");
    await h.parked();
    h.tasks.interruptAll();
    h.resolve(true);
    await started;
    expect(h.run).not.toHaveBeenCalled();
  });

  it("cancelling another chat leaves the pending start alone", async () => {
    const h = pendingHarness("project");
    const started = h.start("m");
    await h.parked();
    h.tasks.cancelMount("other");
    h.resolve(true);
    await started;
    expect(h.run).toHaveBeenCalledTimes(1);
    expect(h.tasks.hasMount("m")).toBe(true);
    expect(h.sent[0]).toMatchObject({ type: "started", mountId: "m" });
  });
});
