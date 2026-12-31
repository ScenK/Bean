// packages/core/__test__/routine-host.test.ts
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoutineHost, NOTIFY_SKIPPED, type RoutineHostDeps, type RoutineHostStatus } from "../src/routine-host.js";
import type { Routine, RoutineStep } from "../src/routine-store.js";
import type { DelegateStepRequest } from "../src/routine-runner.js";
import type { ToolSpec } from "../src/converse.js";
import { dbFile, outboxDir } from "../src/config.js";
import { claimOutbox } from "../src/outbox.js";
import { loadNotes } from "../src/note-store.js";
import { listStepAttempts } from "../src/step-attempts.js";
import { saveSkillProposals } from "../src/retro.js";
import { addTodo, claimTodo, listTodos } from "../src/todo-store.js";
import { openDispatch } from "../src/dispatch-store.js";
import { listPendingHomePosts } from "../src/home-posts.js";
import { postTurn } from "../src/prompt.js";
import { recordDestination } from "../src/destinations.js";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "bean-host-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const routine = (steps: RoutineStep[], over: Partial<Routine> = {}): Routine =>
  ({ name: "r", enabled: true, cron: "0 6 * * *", steps, sinks: {}, ...over });

function host(over: Partial<RoutineHostDeps> = {}) {
  const status: RoutineHostStatus[] = [];
  const toolNames: string[][] = [];
  const deps: RoutineHostDeps = {
    dir,
    converse: async (a) => { toolNames.push(a.tools.map((t: ToolSpec) => t.name)); return { content: "the digest", toolCalls: [] }; },
    getModel: () => "gpt-test",
    delegateStep: async () => ({ output: "delegate output", cli: "claude", sessionId: "11111111-2222-3333-4444-555555555555" }),
    commandStep: async () => ({ exitCode: 0, output: "cmd ok" }),
    tools: [],
    loadSkills: async () => [],
    memories: async () => [],
    onStatus: (e) => status.push(e),
    newId: () => "id-1",
    ...over,
  };
  return { ...createRoutineHost(deps), status, toolNames };
}

describe("createRoutineHost", () => {
  it("a claimed todo runs as its own bubble (routine:<name>:<todoId>, todo text label) in its own scratch dir", async () => {
    const reqs: DelegateStepRequest[] = [];
    const h = host({ delegateStep: async (req) => { reqs.push(req); return { output: "fixed", cli: "claude" }; } });
    await addTodo(dbFile(dir), "r", "fix the login bug");
    const todo = (await claimTodo(dbFile(dir), "r"))!;
    const res = await h.runOneRoutine(routine([{ kind: "delegate", instruction: "work" }], { todoDriven: true, maxParallel: 2 }), todo);
    expect(res.record.status).toBe("ok");
    expect(h.status[0]).toMatchObject({ type: "start", id: `routine:r:${todo.id}`, name: "fix the login bug", routine: "r", detail: "Sprout: r" });
    expect(h.status.at(-1)).toMatchObject({ type: "finish", id: `routine:r:${todo.id}`, state: "done" });
    expect(reqs[0]?.todoId).toBe(todo.id);
    expect((await listTodos(dbFile(dir), "r"))[0]?.status).toBe("done");
    expect(res.todoIds).toEqual([todo.id]); // what a drain's sink skip checks (#920)
  });

  it("a claimed todo ends failed when the skills can't load", async () => {
    const h = host({ loadSkills: async () => { throw new Error("skills dir unreadable"); } });
    await addTodo(dbFile(dir), "r", "t");
    const todo = (await claimTodo(dbFile(dir), "r"))!;
    await expect(h.runOneRoutine(routine([{ kind: "chat", instruction: "x" }], { todoDriven: true, maxParallel: 2 }), todo)).rejects.toThrow("unreadable");
    expect((await listTodos(dbFile(dir), "r"))[0]).toMatchObject({ status: "failed", resultSummary: "skills dir unreadable" });
    expect(h.status.at(-1)).toMatchObject({ type: "finish", state: "failed" });
  });

  it("labels bubble steps by their hand-chosen id, so steps sharing a skill read apart", async () => {
    const h = host();
    await h.runOneRoutine(routine([
      { kind: "delegate", id: "implement", skill: "dev", instruction: "a" },
      { kind: "delegate", id: "dev-2", skill: "dev", instruction: "b" },
      { kind: "command", command: "true" },
    ])).catch(() => {});
    expect(h.status[0]).toMatchObject({ type: "start", steps: ["implement", "dev", "true"] });
  });

  it("runs a lone delegate step: verbatim digest with no session footer, status start/step/finish, attempt recorded", async () => {
    const h = host();
    const res = await h.runOneRoutine(routine([{ kind: "delegate", instruction: "check the build please" }]));
    expect(res.record.status).toBe("ok");
    // Session ids stay out of what sinks receive; the Dashboard reads them from the attempt.
    expect(res.digest).toBe("delegate output");
    expect(res.record.digest).toBe("delegate output");
    expect(h.status).toEqual([
      { type: "start", id: "routine:r", runId: expect.any(String), name: "r", routine: "r", detail: "", steps: ["check the build please"], startedAt: expect.any(Number) },
      { type: "step", id: "routine:r", step: 0, line: "check the build please" },
      { type: "finish", id: "routine:r", state: "done", line: "Done · 1 step" },
    ]);
    expect(listStepAttempts(dbFile(dir), res.record.id!)).toMatchObject([{ sessionId: "11111111-2222-3333-4444-555555555555" }]);
  });

  it("reports a failed step", async () => {
    const h = host({
      delegateStep: async () => { throw new Error("boom"); },
    });
    const res = await h.runOneRoutine(routine([{ kind: "delegate", project: "/work/proj", instruction: "x" }]));
    expect(res.record.status).toBe("failed");
    expect(h.status.at(-1)).toEqual({ type: "finish", id: "routine:r", state: "failed", line: "Finished with a failed step" });
  });

  // The Dashboard keys a run by its record's startedAt; with no record there's nothing to name.
  it("finish carries no startedAt when the run threw", async () => {
    const threw = host({ getModel: () => { throw new Error("no model"); } });
    await expect(threw.runOneRoutine(routine([{ kind: "chat", instruction: "hi" }]))).rejects.toThrow("no model");
    expect(threw.status.at(-1)).toEqual({ type: "finish", id: "routine:r", state: "failed", line: "Run failed" });
  });

  it("gives chat steps the host tools plus save_note", async () => {
    const extra = { spec: { name: "fetch_url", description: "", parameters: {} }, run: async () => "" };
    const h = host({ tools: [extra] });
    await h.runOneRoutine(routine([{ kind: "chat", instruction: "hi" }]));
    expect(h.toolNames[0]).toEqual(["fetch_url", "save_note"]);
  });

  it("gated run: holds scratch across rounds, removes it at the end, labels rounds", async () => {
    const project = join(dir, "proj");
    const scratch = join(dir, "scratch-todo");
    const holds: unknown[] = [];
    let reviews = 0;
    const delegateStep = vi.fn(async (req: DelegateStepRequest, hold) => {
      holds.push(hold);
      if (hold) { mkdirSync(scratch, { recursive: true }); hold.scratch.add(scratch); }
      const isReview = req.instruction.startsWith("review");
      return { output: isReview ? (++reviews === 1 ? "bad\nVERDICT: FAIL" : "good\nVERDICT: PASS") : "built", cli: "claude" as const };
    }) as RoutineHostDeps["delegateStep"];
    const h = host({ delegateStep });
    const res = await h.runOneRoutine(routine([
      { kind: "delegate", id: "build", project, instruction: "build it" },
      { kind: "delegate", id: "review", project, instruction: "review it", gate: { onFail: { goto: "build", maxRounds: 3 } } },
    ]));
    expect(res.record.status).toBe("ok");
    expect(holds.every((x) => x && x === holds[0])).toBe(true);
    expect(existsSync(scratch)).toBe(false);
    expect(h.status.some((e) => e.type === "step" && e.line.includes("round 2/3"))).toBe(true);
  });

  it("appends the waiting-proposals footer to retro routines only", async () => {
    saveSkillProposals(dbFile(dir), [{
      id: "p1", routine: "r", skill: "s", baseHash: "h", body: "b", rationale: "why", evidence: [], createdAt: new Date().toISOString(),
    }]);
    const plain = await host().runOneRoutine(routine([{ kind: "chat", instruction: "hi" }]));
    expect(plain.digest).not.toContain("skill proposal");
    const retro = await host().runOneRoutine(routine([{ kind: "chat", skill: "retro", instruction: "look back" }]));
    expect(retro.digest).toContain("1 skill proposal waiting in Bean → Skills");
  });

  it("delivers a digest to the note, chatops outbox and notify sinks", async () => {
    const notify = vi.fn(async () => {});
    const h = host({ notify });
    const r = routine([], { sinks: { note: true, notify: true, chatops: [{ transport: "discord", channel: "c1" }] } });
    await h.deliverDigest(r, { digest: "hello", results: [], record: { id: "run-1", startedAt: "2026-10-23T06:00:00.000Z" } as never });
    const notes = await loadNotes(dbFile(dir));
    expect(notes.map((n) => [n.slug, n.title, n.body])).toEqual([["routine-r", "sprout: r", "hello"]]);
    const out = await claimOutbox(outboxDir(dir), "discord");
    expect(out).toEqual([expect.objectContaining({ id: "id-1", transport: "discord", channel: "c1", title: "Sprout: r", sprout: "r", body: "hello", context: true })]);
    expect(notify).toHaveBeenCalledWith({
      title: "Sprout: r", body: "hello", target: { runId: "run-1" },
    });
  });

  it("a quiet run is recorded only: no note, Home post, outbox entry or notification; a requested brief gets its line", async () => {
    const notify = vi.fn(async () => {});
    const onDigest = vi.fn();
    const onQuiet = vi.fn();
    const h = host({ notify, onDigest, onQuiet, delegateStep: async () => ({ output: "Nothing new upstream.\nROUTE: nothing" }) });
    const r = routine([
      { kind: "delegate", id: "d", instruction: "look", route: { paths: [{ when: "news", goto: "end" }, { when: "nothing", goto: "quiet" }] } },
    ], { sinks: { note: true, notify: true, home: {}, chatops: [{ transport: "discord", channel: "c1" }] } });
    const res = await h.runOneRoutine(r);
    expect(res.record.quiet).toBe("Nothing new upstream.");
    expect(h.status.at(-1)).toMatchObject({ type: "finish", state: "done", line: "Checked · nothing new" });
    await expect(h.deliverDigest(r, res)).resolves.toBeUndefined();
    expect(onQuiet).toHaveBeenCalledExactlyOnceWith(res.record.id);
    await expect(h.deliverDigest(r, res, true)).resolves.toBe(res.digest);
    expect(await loadNotes(dbFile(dir))).toEqual([]);
    expect(listPendingHomePosts(dbFile(dir))).toEqual([]);
    expect(await claimOutbox(outboxDir(dir), "discord")).toEqual([]);
    expect(notify).not.toHaveBeenCalled();
    expect(onDigest).not.toHaveBeenCalled();
  });

  it("an ending (done / expiry) is chat context and isn't muted by only-on-problems; a done brief keeps the next-step line", async () => {
    let n = 0;
    const h = host({
      newId: () => `id-${++n}`,
      delegateStep: async () => ({ output: "It's out at $499.\nROUTE: found" }),
      converse: async () => ({ content: "Heads up: it's out at $499.", toolCalls: [] }),
    });
    const r = routine([
      { kind: "delegate", id: "d", instruction: "look", route: { paths: [{ when: "found", goto: "done" }, { when: "nothing", goto: "quiet" }] } },
    ], { sinks: { chatopsOnlyOnProblems: true, chatops: [{ transport: "discord", channel: "c1" }] } });
    const res = await h.runOneRoutine(r);
    await h.deliverDigest(r, res);
    const expired = { digest: "Nothing by Dec 20, 2026 — extend?", results: [], ending: "expired" as const, record: { startedAt: "x", finishedAt: "x", status: "ok" as const, digest: "", steps: [] } };
    await h.deliverDigest(r, expired);
    const out = await claimOutbox(outboxDir(dir), "discord");
    expect(out.map((m) => [m.body, m.context])).toEqual([
      [expect.stringMatching(/^Heads up: it's out at \$499\.\n\nWant me to keep watching\?/), true],
      ["Nothing by Dec 20, 2026 — extend?", true],
    ]);
    // The asking chat isn't skipped for an ending: its dispatch notice doesn't carry the question.
    await h.deliverDigest(r, res, false, { transport: "discord", channel: "c1" });
    expect((await claimOutbox(outboxDir(dir), "discord")).map((m) => m.body)).toEqual([expect.stringContaining("Want me to keep watching?")]);
    // An ordinary ok run stays muted.
    await h.deliverDigest(r, { ...res, ending: undefined, record: { ...res.record, done: undefined } });
    expect(await claimOutbox(outboxDir(dir), "discord")).toEqual([]);
  });

  it("maps a user sink to outbox userId with a whose-routine footer", async () => {
    const h = host();
    const r = routine([], { sinks: { chatops: [{ transport: "discord", user: "u1" }] } });
    await h.deliverDigest(r, { digest: "hello", results: [], record: { startedAt: "2026-10-23T06:00:00.000Z" } as never });
    const [msg] = await claimOutbox(outboxDir(dir), "discord");
    expect(msg).toMatchObject({ userId: "u1", body: 'hello\n\n_Sent by Bean\'s owner\'s sprout "r"._', context: true });
    expect(msg?.channel).toBeUndefined();
  });

  it("every digest is chat context (#1066) and marked a sprout sink (#1221): channel and member DM alike", async () => {
    let n = 0;
    const h = host({ newId: () => `id-${n++}` });
    const r = routine([], { sinks: { chatops: [{ transport: "discord", channel: "c1" }, { transport: "discord", user: "u1" }] } });
    await h.deliverDigest(r, { digest: "hello", results: [], record: { startedAt: "2026-10-23T06:00:00.000Z", status: "ok" } as never });
    expect((await claimOutbox(outboxDir(dir), "discord")).map((m) => [m.context, m.sproutSink])).toEqual([[true, true], [true, true]]);
  });

  it("never DMs the owner directly (#1221): targetless, owner and DM-destination sinks are skipped and reported", async () => {
    writeFileSync(join(dir, "discord.json"), JSON.stringify({ ownerId: "own" }));
    recordDestination(dbFile(dir), { surface: "discord", conversationId: "dm9", kind: "dm" });
    let n = 0;
    const h = host({ newId: () => `id-${n++}` });
    const r = routine([], { sinks: { home: {}, chatops: [
      { transport: "discord" }, { transport: "discord", user: "own" }, { transport: "discord", channel: "dm9" }, { transport: "discord", channel: "c1" },
    ] } });
    await h.deliverDigest(r, { digest: "hello", results: [], record: { startedAt: "2026-10-23T06:00:00.000Z", status: "ok" } as never });
    expect((await claimOutbox(outboxDir(dir), "discord")).map((m) => m.channel ?? m.userId)).toEqual(["c1"]);
    expect(await h.sinkProblems(r)).toEqual([
      expect.stringMatching(/Home sink is retired/), expect.stringMatching(/DM-to-you sink is retired/),
      expect.stringMatching(/DMs the owner directly/), expect.stringMatching(/dm9 is a DM/),
    ]);
  });

  it("a notify sink with no desktop (headless) is skipped and says so (#1221)", async () => {
    const r = routine([], { sinks: { notify: true } });
    expect(await host().sinkProblems(r)).toEqual([NOTIFY_SKIPPED]);
    expect(await host({ notify: async () => {} }).sinkProblems(r)).toEqual([]);
    let ready = false; // asked each time: a phone can be paired at any moment (#1979)
    const h = host({ phonesReady: () => ready });
    expect(await h.sinkProblems(r)).toEqual([NOTIFY_SKIPPED]);
    ready = true;
    expect(await h.sinkProblems(r)).toEqual([]);
  });

  it("onDigest hears of a notify run by its record id, never a stopped one or one that only goes to a note or channel (#1979)", async () => {
    const onDigest = vi.fn();
    const h = host({ onDigest });
    const record = { id: "run-1", startedAt: "2026-10-23T06:00:00.000Z", status: "ok" } as never;
    await h.deliverDigest(routine([], { sinks: { note: true, chatops: [{ transport: "discord", channel: "c1" }] } }), { digest: "hello", results: [], record });
    await h.deliverDigest(routine([], { sinks: { notify: true } }), { digest: "hello", results: [], record, stopped: true });
    expect(onDigest).not.toHaveBeenCalled();
    await h.deliverDigest(routine([], { sinks: { notify: true } }), { digest: "hello", results: [], record });
    expect(onDigest).toHaveBeenCalledExactlyOnceWith({ sprout: "r", runId: "run-1", at: "2026-10-23T06:00:00.000Z", digest: "hello", todoIds: [] });
    await h.deliverDigest(routine([], { sinks: { notify: true } }), { digest: "hello", results: [], record, todoIds: ["t1"], answerIds: ["a1"] });
    expect(onDigest).toHaveBeenLastCalledWith(expect.objectContaining({ todoIds: ["t1", "a1"] }));
  });

  it("a failed or needs-attention digest asks for a diagnosis turn (#1136) — never an ok, stopped or member-DM one", async () => {
    const r = routine([], { sinks: { chatops: [{ transport: "discord", channel: "c0" }, { transport: "discord", channel: "c1" }, { transport: "discord", user: "u1" }] } });
    const flags = async (status: "ok" | "failed" | "needs-attention", stopped = false) => {
      let n = 0;
      const h = host({ newId: () => `id-${status}-${stopped}-${n++}` });
      await h.deliverDigest(r, { digest: "d", results: [], record: { startedAt: "2026-10-23T06:00:00.000Z", status } as never, ...(stopped ? { stopped: true as const } : {}) });
      return (await claimOutbox(outboxDir(dir), "discord")).map((m) => m.diagnose);
    };
    expect(await flags("ok")).toEqual([undefined, undefined, undefined]);
    expect(await flags("failed")).toEqual([true, true, undefined]);
    expect(await flags("needs-attention")).toEqual([true, true, undefined]);
    expect(await flags("failed", true)).toEqual([undefined, undefined, undefined]);
  });

  it("chatopsOnlyOnProblems: ok posts no chat message; failed / needs-attention post one per sink; note + notify fire for all", async () => {
    const sinks = { note: true, notify: true, chatops: [{ transport: "discord" as const, channel: "d1" }, { transport: "teams" as const, channel: "conv" }] };
    const run = async (status: "ok" | "failed" | "needs-attention", flag?: boolean) => {
      const notify = vi.fn(async () => {});
      let n = 0;
      const h = host({ notify, newId: () => `id-${status}-${n++}` });
      const r = routine([{ kind: "chat", instruction: "x" }], { sinks: { ...sinks, ...(flag === undefined ? {} : { chatopsOnlyOnProblems: flag }) } });
      await h.deliverDigest(r, { digest: `d-${status}`, results: [], record: { startedAt: "2026-10-23T06:00:00.000Z", status } as never });
      const posted = [...await claimOutbox(outboxDir(dir), "discord"), ...await claimOutbox(outboxDir(dir), "teams")];
      const notes = await loadNotes(dbFile(dir));
      return { posted: posted.length, notified: notify.mock.calls.length, note: notes[0]?.body };
    };
    expect(await run("ok", true)).toEqual({ posted: 0, notified: 1, note: "d-ok" });
    expect(await run("failed", true)).toEqual({ posted: 2, notified: 1, note: "d-failed" });
    expect(await run("needs-attention", true)).toEqual({ posted: 2, notified: 1, note: "d-needs-attention" });
    // Without the flag (or with it off) every run posts.
    expect(await run("ok")).toEqual({ posted: 2, notified: 1, note: "d-ok" });
    expect(await run("ok", false)).toEqual({ posted: 2, notified: 1, note: "d-ok" });
  });

  it("skips a chat sink that resolves to the origin; other sinks still get the digest", async () => {
    const notify = vi.fn(async () => {});
    let n = 0;
    const h = host({ notify, newId: () => `id-${n++}` });
    const chatops = [
      { transport: "discord" as const, channel: "c1" }, // the origin: skipped
      { transport: "discord" as const, channel: "c1-thread" }, // a thread isn't its parent channel
      { transport: "teams" as const, channel: "c1" }, // another transport
      { transport: "discord" as const, user: "u2" }, // a member's DM, not the owner's
    ];
    const r = routine([], { sinks: { note: true, notify: true, chatops } });
    const result = { digest: "hello", results: [], record: { startedAt: "2026-10-23T06:00:00.000Z", status: "ok" } as never };
    await h.deliverDigest(r, result, false, { transport: "discord", channel: "c1" });
    const posted = [...await claimOutbox(outboxDir(dir), "discord"), ...await claimOutbox(outboxDir(dir), "teams")];
    expect(posted.map((m) => [m.transport, m.channel ?? m.userId])).toEqual(expect.arrayContaining([["discord", "c1-thread"], ["teams", "c1"], ["discord", "u2"]]));
    expect(posted).toHaveLength(3);
    expect(notify).toHaveBeenCalledTimes(1);
    expect((await loadNotes(dbFile(dir)))[0]?.body).toBe("hello");
  });

  it("a drain skips the origin's sink only when every todo of the run was dispatched from it", async () => {
    const h = host({ newId: (() => { let n = 0; return () => `id-${n++}`; })() });
    const r = routine([], { sinks: { chatops: [{ transport: "teams", channel: "c1" }] } });
    openDispatch(dbFile(dir), { surface: "teams", conversation: "c1", routine: "r", todoId: "t1" });
    const run = (todoIds: string[]) => ({ digest: "d", results: [], todoIds, record: { status: "ok" } as never });
    await h.deliverDigest(r, run(["t1", "t2"]), false, { transport: "teams", channel: "c1" }); // t2 came from elsewhere
    expect(await claimOutbox(outboxDir(dir), "teams")).toHaveLength(1);
    await h.deliverDigest(r, run(["t1"]));
    expect(await claimOutbox(outboxDir(dir), "teams")).toEqual([]);
  });

  it("chatopsOnlyOnProblems doesn't mute a notify-only watch fire (always ok)", async () => {
    const h = host();
    const r = routine([], { cron: undefined, watch: { kind: "feed", url: "https://x" }, sinks: { chatops: [{ transport: "discord", channel: "d1" }], chatopsOnlyOnProblems: true } });
    await h.deliverDigest(r, { digest: "new item", results: [], record: { status: "ok" } as never });
    expect(await claimOutbox(outboxDir(dir), "discord")).toHaveLength(1);
  });

  describe("chat brief", () => {
    const REPORT = "Checked 3 repos. PR #42 is green: https://github.com/x/y/pull/42 — merged at 10:15.";
    const BRIEF = "I checked 3 repos for you. PR #42 is green (https://github.com/x/y/pull/42), and I merged it at 10:15.";
    const sinks = { note: true, notify: true, chatops: [{ transport: "discord" as const, channel: "d1" }, { transport: "teams" as const, channel: "conv" }] };
    /** A converse fake: step calls answer with the report, the brief call (system starts with the persona) with BRIEF. */
    const briefHost = (over: Partial<RoutineHostDeps> = {}, brief = BRIEF) => {
      const calls: { model: string; system: string }[] = [];
      const notify = vi.fn(async () => {});
      let n = 0;
      const h = host({
        notify, newId: () => `id-${n++}`,
        converse: async (a) => {
          const system = String(a.messages[0]?.content ?? "");
          if (system.includes("fidelity rules")) { calls.push({ model: a.model, system }); return { content: brief, toolCalls: [] }; }
          return { content: REPORT, toolCalls: [] };
        },
        ...over,
      });
      return { h, calls, notify };
    };
    const posted = async () => [...await claimOutbox(outboxDir(dir), "discord"), ...await claimOutbox(outboxDir(dir), "teams")];

    it("an ok single-step run posts one brief to every chat sink; record, note and notification keep the digest", async () => {
      const { h, calls, notify } = briefHost({ loadPersona: async () => ({ name: "Pip", tags: ["Playful"] }) });
      const r = routine([{ kind: "chat", instruction: "check" }], { sinks });
      const res = await h.runOneRoutine(r);
      await h.deliverDigest(r, res);
      expect(res.digest).toBe(REPORT);
      expect(res.record.digest).toBe(REPORT);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.model).toBe("gpt-test");
      expect(calls[0]!.system).toContain("You are Pip");
      expect(calls[0]!.system).not.toContain(REPORT);
      expect((await posted()).map((m) => m.body)).toEqual([BRIEF, BRIEF]);
      expect((await loadNotes(dbFile(dir)))[0]?.body).toBe(REPORT);
      expect(notify).toHaveBeenCalledWith(expect.objectContaining({ body: REPORT }));
    });

    it("the brief is written from every step; a skipped brief posts the final step's output, not the digest", async () => {
      const users: string[] = [];
      let reply = "Shipped: PR #7 is open.";
      let n = 0;
      const h = host({ newId: () => `id-${n++}`, converse: async (a) => { users.push(String(a.messages[1]?.content)); return { content: reply, toolCalls: [] }; } });
      const r = routine([{ kind: "chat", instruction: "a" }, { kind: "chat", instruction: "b" }], { sinks: { chatops: [{ transport: "discord", channel: "d1" }] } });
      const step = (index: number, output: string) => ({ index, kind: "chat" as const, ok: true, output });
      const res = { digest: "DIGEST", results: [step(0, "implemented 12 files\nROUTE: ready"), step(1, "PR #7 is open\nVERDICT: PASS")], record: { status: "ok" } as never };
      await h.deliverDigest(r, res);
      expect(users).toEqual([expect.stringContaining("implemented 12 files\n\nPR #7 is open")]);
      reply = "I merged 99 PRs."; // a number the run never reported
      await h.deliverDigest(r, res);
      expect((await claimOutbox(outboxDir(dir), "discord")).map((m) => m.body)).toEqual(["Shipped: PR #7 is open.", "PR #7 is open"]);
    });

    it("code appends every step's image paths to the chat copy, brief or skipped brief — every round and todo", async () => {
      let reply = "Drew pictures.";
      let n = 0;
      const h = host({ newId: () => `id-${n++}`, converse: async () => ({ content: reply, toolCalls: [] }) });
      const r = routine([{ kind: "delegate", instruction: "a" }, { kind: "delegate", instruction: "b" }], { sinks: { chatops: [{ transport: "discord", channel: "d1" }] } });
      const step = (index: number, output: string, images: string[], extra: object = {}) =>
        ({ index, kind: "delegate" as const, ok: true, output: `${output}\n\n${images.map((p) => `🖼 ${p}`).join("\n")}`, images, ...extra });
      const res = { digest: "DIGEST", record: { status: "ok" } as never, results: [
        step(0, "drew", ["/tmp/a.png"]),
        step(1, "drew more", ["/tmp/b.png"], { round: 1 }),
        step(1, "drew again", ["/tmp/c.png"], { round: 2 }), // a later gate round: the brief input keeps only this one
      ] };
      await h.deliverDigest(r, res);
      reply = "I drew 99 pictures."; // guard miss: the final step's output goes instead
      await h.deliverDigest(r, res);
      // A "🖼" line the step merely printed is not an image of the run.
      const printed = { ...res, results: [{ index: 0, kind: "command" as const, ok: true, output: "🖼 /etc/passwd" }] };
      reply = "Ran it.";
      await h.deliverDigest(r, printed);
      expect((await claimOutbox(outboxDir(dir), "discord")).map((m) => m.body)).toEqual([
        "Drew pictures.\n\n🖼 /tmp/a.png\n🖼 /tmp/b.png\n🖼 /tmp/c.png",
        "drew again\n\n🖼 /tmp/c.png\n\n🖼 /tmp/a.png\n🖼 /tmp/b.png",
        "Ran it.",
      ]);
    });

    it("an ok multi-step run is briefed from the step outputs, with one brief call", async () => {
      const { h, calls } = briefHost({}, `${BRIEF}\n\n${BRIEF}`);
      const r = routine([{ kind: "chat", instruction: "a" }, { kind: "chat", instruction: "b" }], { sinks });
      const res = await h.runOneRoutine(r);
      await h.deliverDigest(r, res);
      expect(calls).toHaveLength(1);
      expect(res.digest).toBe(REPORT); // the composed digest (the fake answers every non-brief call alike)
      expect((await posted()).map((m) => m.body)).toEqual([`${BRIEF}\n\n${BRIEF}`, `${BRIEF}\n\n${BRIEF}`]);
    });

    it("briefModel wins when set; the retro footer follows the brief once, unchanged", async () => {
      const { h, calls } = briefHost({ getBriefModel: () => "small-m" });
      const r = routine([{ kind: "chat", instruction: "check" }], { sinks });
      const res = await h.runOneRoutine(r);
      await h.deliverDigest(r, { ...res, digest: `${res.digest}\n\n1 skill proposal waiting in Bean → Skills`, footer: "\n\n1 skill proposal waiting in Bean → Skills" });
      expect(calls[0]!.model).toBe("small-m");
      expect((await posted())[0]?.body).toBe(`${BRIEF}\n\n1 skill proposal waiting in Bean → Skills`);
    });

    it("a reply that fails the guard posts the final step's output as it is", async () => {
      const { h, calls } = briefHost({}, "All good after 99 tries!"); // a number the run never reported
      const r = routine([{ kind: "chat", instruction: "check" }], { sinks });
      await h.deliverDigest(r, await h.runOneRoutine(r));
      expect(calls).toHaveLength(1);
      expect((await posted()).map((m) => m.body)).toEqual([REPORT, REPORT]);
    });

    it("verbatim shapes make no brief call: not ok, stepless, no pending todos, chatopsVerbatim, muted, no chat sink", async () => {
      const { h, calls } = briefHost();
      const okResult = await h.runOneRoutine(routine([{ kind: "chat", instruction: "check" }]));
      calls.length = 0;
      const deliver = (over: Partial<Routine>, res = okResult) => h.deliverDigest(routine([{ kind: "chat", instruction: "check" }], { sinks, ...over }), res);
      await deliver({}, { ...okResult, record: { ...okResult.record, status: "failed" } });
      await deliver({}, { ...okResult, record: { ...okResult.record, status: "needs-attention" } });
      await deliver({}, { ...okResult, results: [] }); // stepless / "No pending todos"
      await deliver({ sinks: { ...sinks, chatopsVerbatim: true } });
      expect(calls).toHaveLength(0);
      expect((await posted()).map((m) => m.body).every((b) => b === REPORT)).toBe(true);
      await deliver({ sinks: { ...sinks, chatopsOnlyOnProblems: true } });
      await deliver({ sinks: { note: true } });
      expect(calls).toHaveLength(0);
    });

    it("never broadcasts sprout posts to Home; wakes Pulse via onFeedBrainRun for feedBrain runs (non-quiet or quiet with SEEDS)", async () => {
      const onFeedBrainRun = vi.fn();
      const { h, calls, notify } = briefHost({ onFeedBrainRun });
      const res = await h.runOneRoutine(routine([{ kind: "chat", instruction: "check" }]));
      await h.deliverDigest(routine([{ kind: "chat", instruction: "check" }], { sinks: { note: true, notify: true } }), res);
      expect(listPendingHomePosts(dbFile(dir))).toEqual([]);
      expect(calls).toHaveLength(0);
      expect(onFeedBrainRun).not.toHaveBeenCalled();
      expect(notify).toHaveBeenLastCalledWith(expect.objectContaining({ body: REPORT }));

      // A feedBrain run wakes Pulse right away, leaves Home posts to Pulse, and still delivers note/notify.
      const brain = routine([{ kind: "chat", instruction: "check" }], { feedBrain: true, sinks: { note: true, notify: true } });
      await h.deliverDigest(brain, res);
      expect(listPendingHomePosts(dbFile(dir))).toEqual([]);
      expect(onFeedBrainRun).toHaveBeenCalledTimes(1);
      expect((await loadNotes(dbFile(dir)))[0]?.body).toBe(REPORT);

      // Quiet run without SEEDS (or an empty SEEDS header) doesn't wake Pulse; quiet run WITH a SEEDS match DOES wake Pulse.
      await h.deliverDigest(brain, { ...res, digest: "Checked · nothing new — quiet", record: { ...res.record, quiet: "quiet", digest: "Checked · nothing new — quiet" } });
      await h.deliverDigest(brain, { ...res, digest: "Checked · nothing new — quiet\nSEEDS:\n   ", record: { ...res.record, quiet: "quiet", digest: "Checked · nothing new — quiet\nSEEDS:\n   " } });
      expect(onFeedBrainRun).toHaveBeenCalledTimes(1);
      await h.deliverDigest(brain, { ...res, digest: "Checked · nothing new — quiet\nSEEDS\n- [pkg] matched", record: { ...res.record, quiet: "quiet", digest: "Checked · nothing new — quiet\nSEEDS\n- [pkg] matched" } });
      expect(onFeedBrainRun).toHaveBeenCalledTimes(2);
    });

    it("a host without the scheduler lease never wakes Pulse on feedBrain runs", async () => {
      const onFeedBrainRun = vi.fn();
      const { h } = briefHost({ holdsLease: () => false, onFeedBrainRun });
      const r = routine([{ kind: "chat", instruction: "check" }], { feedBrain: true, sinks: {} });
      await h.deliverDigest(r, await h.runOneRoutine(r));
      expect(onFeedBrainRun).not.toHaveBeenCalled();
      expect(listPendingHomePosts(dbFile(dir))).toEqual([]);
    });

    it("a requested brief is the chat body, written even with no chat sink and posted nowhere", async () => {
      const { h, calls } = briefHost();
      const r = routine([{ kind: "chat", instruction: "check" }], { sinks: { note: true } });
      const res = await h.runOneRoutine(r);
      await expect(h.deliverDigest(r, res, true)).resolves.toBe(BRIEF);
      expect(calls).toHaveLength(1);
      expect(await posted()).toEqual([]);
      // Not ok: the digest as it is, no model call. Unrequested: nothing returned.
      await expect(h.deliverDigest(r, { ...res, record: { ...res.record, status: "failed" } }, true)).resolves.toBe(res.digest);
      await expect(h.deliverDigest(r, res)).resolves.toBeUndefined();
      expect(calls).toHaveLength(1);
    });
  });

  it("skips the notify sink when the host has no notifier", async () => {
    const h = host();
    await expect(h.deliverDigest(routine([], { sinks: { notify: true } }), { digest: "x", results: [], record: {} as never })).resolves.toBeUndefined();
  });
});
