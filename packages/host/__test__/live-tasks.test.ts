import { existsSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  TURN_QUEUE_FULL, TURN_QUEUE_LIMIT, buildDelta, findDelegateRun, recordDelegateSession,
  type BoundRenderEvent, type CliModels, type CliName, type LiveSessionCallbacks, type LiveSessionRequest, type ResumableRun,
} from "@bean/core";
import {
  ASK_LIMIT, LABEL_LIMIT, LIVE_SESSION_CAP, REQUEST_ID_LIMIT, createLiveTasks, liveSpawnFn, mergeDelta, stripFileLinks,
  type HandoffItem, type LiveBinding, type LiveEvent, type ThreadAgentState,
} from "../src/live-tasks.js";
import type { TaskJob } from "../src/task-status.js";

const A = { chatId: "chat-1", clientId: 1, mountId: "m1" };
const CAP = expect.stringMatching(/^10 agent sessions are already open\. End one first: /);
const SENT = { caughtUp: 0, truncated: false };
const B = { chatId: "chat-2", clientId: 2, mountId: "m2" };
const tmp = (): string => mkdtempSync(join(tmpdir(), "bean-live-tasks-"));
const record = (dir: string, id: string): { pid: number } | undefined => {
  const f = join(dir, "runs", `${id}.json`);
  return existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) as { pid: number } : undefined;
};

function harness(opts: {
  clis?: CliName[]; cliModels?: CliModels[]; allowed?: (p: string) => Promise<boolean>; pid?: number; sendOk?: boolean;
  findResumable?: (id: string) => ResumableRun;
  findRun?: (id: string) => ResumableRun;
  boundRun?: (chatId: string) => string | undefined;
  botHeld?: (chatId: string) => "claude" | undefined;
  onDetached?: (sessionId: string, agent: string, b: LiveBinding) => void;
  modelOffered?: (cli: string, model: string) => boolean;
  /** The child's pid once the first send spawns it (a lazy resume). */
  sendPid?: number;
  /** What the engine's interrupt() answers (false = no turn running). */
  interruptOk?: boolean;
  /** Per-turn CLI mid-turn: send() only queues, and `dispatch(i)` frames the queue as its turn spawns. */
  queue?: boolean;
  /** #1582: each chat's binding (by chat id), and the bindings still active. */
  bound?: Map<string, LiveBinding>;
  active?: Set<string>;
  offRecord?: (mountId: string) => boolean;
  titleOf?: (chatId: string) => string | undefined;
  onChange?: (chatId: string) => void;
} = {}) {
  const dir = tmp();
  const events: Array<{ e: LiveEvent }> = [];
  const reqs: LiveSessionRequest[] = [];
  const cbs: LiveSessionCallbacks[] = [];
  // What each turn's engine got: `raw` = the text send() was handed; `sent` = the text dispatched (framed).
  const raw: string[] = [];
  const sent: string[] = [];
  const queued: string[][] = [];
  const frames: Array<((t: string) => string) | undefined> = [];
  const logged: Array<{ b: LiveBinding; key: string; content: string }> = [];
  const agents: Array<{ b: LiveBinding; a: ThreadAgentState }> = [];
  const rendered: Array<{ sessionId: string; n: number; event: BoundRenderEvent }> = [];
  let stops = 0;
  let interrupts = 0;
  let n = 0;
  const live = createLiveTasks({
    dir,
    enabledClis: () => opts.clis ?? ["claude", "codex", "opencode"],
    cliModels: () => opts.cliModels ?? [
      { provider: "claude", models: ["opus", "--danger"] },
      { provider: "codex", models: ["gpt-5.5"] },
      { provider: "opencode", models: ["anthropic/claude-sonnet-4-5"] },
    ],
    projectAllowed: opts.allowed ?? (async (p) => p === "/proj" || p === "/scratch"),
    scratchPath: "/scratch",
    ...(opts.findResumable ? { findResumable: opts.findResumable } : {}),
    ...(opts.findRun ? { findRun: opts.findRun } : {}),
    ...(opts.boundRun ? { boundRun: opts.boundRun } : {}),
    ...(opts.botHeld ? { botHeld: opts.botHeld } : {}),
    ...(opts.onDetached ? { onDetached: opts.onDetached } : {}),
    ...(opts.offRecord ? { offRecord: opts.offRecord } : {}),
    ...(opts.titleOf ? { titleOf: opts.titleOf } : {}),
    ...(opts.onChange ? { onChange: opts.onChange } : {}),
    ...(opts.modelOffered ? { modelOffered: opts.modelOffered } : {}),
    ...(opts.bound ? { boundOf: (k: string) => opts.bound!.get(k) } : {}),
    ...(opts.active ? { bindingActive: (b: LiveBinding) => opts.active!.has(`${b.desktopId}/${b.generation}`) } : {}),
    logBound: (b, key, content) => { logged.push({ b, key, content }); },
    onThreadAgent: (b, a) => { agents.push({ b, a }); },
    onBoundEvent: (_b, sessionId, n, event) => { rendered.push({ sessionId, n, event }); },
    send: (e) => { events.push({ e }); },
    newId: () => `s${++n}`,
    engine: ({ frameTurn, ...req }, c) => {
      reqs.push(req);
      cbs.push(c);
      frames.push(frameTurn);
      const i = queued.push([]) - 1;
      let pid = opts.pid;
      return {
        get pid() { return pid; },
        send: (t) => {
          if (opts.sendOk === false) return false;
          raw.push(t);
          if (opts.queue) queued[i]!.push(t);
          else sent.push(frameTurn?.(t) ?? t);
          pid ??= opts.sendPid;
          return true;
        },
        interrupt: () => { interrupts++; return opts.interruptOk ?? true; },
        stop: () => { stops++; },
      };
    },
  });
  const dispatch = (i = 0): void => { const t = queued[i]!.splice(0).join("\n\n"); sent.push(frames[i]?.(t) ?? t); };
  return { live, dir, events, reqs, cbs, raw, sent, dispatch, logged, agents, rendered, stops: () => stops, interrupts: () => interrupts, types: () => events.map(({ e }) => e.type) };
}

describe("createLiveTasks", () => {
  it("a claude send it hasn't echoed yet reads busy to a plan, even between result and the next init (#1455)", async () => {
    const h = harness();
    await h.live.start(A, { agent: "claude", projectPath: "/proj", ask: "go" });
    h.cbs[0]!.onConsumed?.(1);
    h.cbs[0]!.onTurnComplete({ result: "done" });
    expect(h.live.sessionOf(A, "claude")).toEqual({ sessionId: "s1", busy: false, pin: "/proj" });
    h.live.send(A, "s1", "manual one");
    h.cbs[0]!.onTurnComplete({ result: "the turn the manual send rode in on" }); // result→init gap
    expect(h.live.sessionOf(A, "claude")?.busy).toBe(true);
    h.cbs[0]!.onConsumed?.(1); // echoed in the gap: owed a turn until that turn completes
    expect(h.live.sessionOf(A, "claude")?.busy).toBe(true);
    h.cbs[0]!.onTurnComplete({ result: "answer" });
    expect(h.live.sessionOf(A, "claude")).toEqual({ sessionId: "s1", busy: false, pin: "/proj" });
    expect(h.live.turnsOf("s1")).toBe(3);
  });

  it("a plan's start refuses a project that now resolves elsewhere than its grant's pin (#1455)", async () => {
    const h = harness();
    expect(await h.live.start(A, { agent: "codex", projectPath: "/proj", ask: "go" }, { pin: "/somewhere-else" }))
      .toEqual({ error: expect.stringMatching(/resolves to another folder/) });
    expect(h.reqs).toEqual([]);
    expect(await h.live.start(A, { agent: "codex", projectPath: "/proj", ask: "go" }, { pin: "/proj" })).toEqual({ sessionId: "s1", handedOver: 0 });
  });

  it("a start whose signal aborts during the project check never spawns (#1455)", async () => {
    let open!: (v: boolean) => void;
    const h = harness({ allowed: () => new Promise((r) => { open = r; }) });
    const ctl = new AbortController();
    const started = h.live.start(A, { agent: "codex", projectPath: "/proj", ask: "go" }, { signal: ctl.signal });
    ctl.abort();
    open(true);
    expect(await started).toEqual({ error: "Stopped before it started." });
    expect(h.reqs).toEqual([]);
  });

  it("passes an allowlisted model to the engine for each CLI; none when omitted", async () => {
    const h = harness();
    const picks = [["claude", "opus"], ["codex", "gpt-5.5"], ["opencode", "anthropic/claude-sonnet-4-5"]] as const;
    for (const [i, [agent, model]] of picks.entries()) {
      expect(await h.live.start({ clientId: 1, mountId: `m${i}` }, { agent, projectPath: "/proj", ask: "go", model })).toMatchObject({ sessionId: `s${i + 1}` });
    }
    await h.live.start(B, { agent: "claude", projectPath: "/proj", ask: "go" });
    expect(h.reqs.map((r) => [r.cli, r.model])).toEqual([...picks, ["claude", undefined]]);
    expect(h.reqs.at(-1)).not.toHaveProperty("model");
    expect(h.reqs.every((r) => r.fileLinks === true)).toBe(true); // desktop chat → file:// link rule
  });

  it("rejects a non-string, unknown, dash-led or other-CLI model without spawning", async () => {
    const h = harness();
    for (const model of [42, "", "nope", "--danger", "gpt-5.5"]) {
      const res = await h.live.start(A, { agent: "claude", projectPath: "/proj", ask: "go", model });
      expect(res).toEqual({ error: typeof model === "string" ? `Claude Code doesn't offer the model "${model}" in clis.json.` : "Invalid live session request." });
    }
    expect(h.reqs).toHaveLength(0);
    expect(h.events).toHaveLength(0);
    expect(h.live.canStart(A, "claude")).toBe(true);
  });

  it("validates effort against clis.json and resolves effortIds onto the wire model", async () => {
    const h = harness({
      clis: ["claude", "agy"],
      cliModels: [
        { provider: "claude", models: ["haiku"], modelDetails: { haiku: { efforts: ["low", "medium", "high"], defaultEffort: "medium" } } },
        {
          provider: "agy",
          models: ["gemini-4-neon"],
          modelDetails: {
            "gemini-4-neon": {
              efforts: ["low", "high", "xhigh"],
              defaultEffort: "high",
              effortIds: { low: "gemini-4-neon-low", high: "gemini-4-neon-high", xhigh: "gemini-4-neon-xhigh" },
            },
          },
        },
      ],
    });
    expect(await h.live.start(A, { agent: "claude", projectPath: "/proj", ask: "go", model: "haiku", effort: "bogus" }))
      .toEqual({ error: `Claude Code doesn't offer effort "bogus" for that model in clis.json.` });
    expect(await h.live.start(A, { agent: "claude", projectPath: "/proj", ask: "go", model: "haiku", effort: "high" }))
      .toMatchObject({ sessionId: "s1" });
    expect(await h.live.start(B, { agent: "agy", projectPath: "/proj", ask: "go", model: "gemini-4-neon", effort: "xhigh" }))
      .toMatchObject({ sessionId: "s2" });
    expect(h.reqs).toEqual([
      { cli: "claude", projectPath: "/proj", prompt: "go", model: "haiku", effort: "high", fileLinks: true },
      { cli: "agy", projectPath: "/proj", prompt: "go", model: "gemini-4-neon-xhigh", fileLinks: true },
    ]);
  });

  it("carries a turn's image paths on the turn push, and omits the field when there are none", async () => {
    const h = harness();
    await h.live.start(A, { agent: "codex", projectPath: "/proj", ask: "draw" });
    h.cbs[0]!.onTurnComplete({ result: "here", images: ["/h/.codex/generated_images/x/a.png"] });
    h.cbs[0]!.onTurnComplete({ result: "again", images: [] });
    const turns = h.events.filter(({ e }) => e.type === "turn").map(({ e }) => e);
    expect(turns[0]).toMatchObject({ result: "here", images: ["/h/.codex/generated_images/x/a.png"] });
    expect(turns[1]).not.toHaveProperty("images");
  });

  it("starts, sends and stops a session, releasing its record only once the process exits", async () => {
    const h = harness();
    const res = await h.live.start(A, { agent: "claude", projectPath: "/proj", ask: "fix the bug" });
    expect(res).toEqual({ sessionId: "s1", handedOver: 0 });
    expect(h.reqs[0]).toEqual({ cli: "claude", projectPath: "/proj", prompt: "fix the bug", fileLinks: true });
    expect(h.events[0]).toEqual({ e: { type: "started", sessionId: "s1", agent: "claude", mountId: "m1", seq: 1, projectPath: "/proj", handedOver: 0 } });

    h.cbs[0]!.onOutput("reading files");
    h.cbs[0]!.onTurnComplete({ result: "done", durationMs: 1200 });
    expect(h.live.send(A, "s1", "now the tests")).toEqual(SENT);
    expect(h.sent).toEqual(["now the tests"]);

    h.live.stop(A, "s1");
    expect(h.stops()).toBe(1);
    expect(record(h.dir, "s1")).toBeDefined(); // the child hasn't confirmed dead yet
    h.cbs[0]!.onExit();
    expect(record(h.dir, "s1")).toBeUndefined();
    expect(h.events.map(({ e }) => [e.type, e.seq])).toEqual([["started", 1], ["output", 2], ["turn", 3], ["ended", 4]]);
    expect(h.events.at(-1)!.e).toMatchObject({ type: "ended", reason: "stopped" });
    expect(h.live.send(A, "s1", "late")).toEqual({ error: "That agent session has ended." });
  });

  it("remembers a chat's last project past its sessions for Cmd+click; a release forgets it", async () => {
    const h = harness();
    expect(h.live.projectOf("chat-1")).toBeUndefined();
    await h.live.start(A, { agent: "claude", projectPath: "/proj", ask: "go" });
    h.live.stop(A, "s1");
    h.cbs[0]!.onExit();
    expect(h.live.projectOf("chat-1")).toBe("/proj"); // older replies stay clickable
    await h.live.start(A, { agent: "claude", projectPath: "/proj", ask: "again" });
    expect(h.live.projectOf("chat-1")).toBe("/proj");
    expect(h.live.projectOf("chat-2")).toBeUndefined();
    h.live.stop(A, "s2");
    h.cbs[1]!.onExit();
    await h.live.start(A, { agent: "claude", projectPath: "", ask: "scratch" }); // -> /scratch, the new pin
    expect(h.live.projectOf("chat-1")).toBe("/scratch");
    h.live.releaseMount("m1");
    h.live.dropChat("chat-1");
    h.cbs[2]!.onExit();
    await h.live.start(A, { agent: "claude", projectPath: "/proj", ask: "fresh" });
    expect(h.live.projectOf("chat-1")).toBe("/proj");
    h.live.dropChat("chat-1");
    expect(h.live.projectOf("chat-1")).toBeUndefined();
  });

  it("reports a crash as failed and an idle/clean exit as ended", async () => {
    const h = harness();
    await h.live.start(A, { agent: "codex", projectPath: "/proj", ask: "a" });
    h.cbs[0]!.onExit(new Error("codex exited with code 1"));
    expect(h.events.at(-1)!.e).toMatchObject({ type: "ended", reason: "failed", error: "codex exited with code 1" });
    await h.live.start(A, { agent: "codex", projectPath: "/proj", ask: "b" });
    h.cbs[1]!.onExit();
    expect(h.events.at(-1)!.e).toMatchObject({ type: "ended", reason: "ended" });
  });

  it("one session per CLI per chat: other CLIs join it, a second of the same CLI is refused (#1451)", async () => {
    const h = harness({ clis: ["claude", "codex", "opencode", "agy"] });
    await h.live.start(A, { agent: "claude", projectPath: "/proj", ask: "a" });
    expect(await h.live.start(A, { agent: "claude", projectPath: "/proj", ask: "b" })).toEqual({ error: "This chat already has a Claude Code session — end it first." });
    expect(h.live.canStart(A, "claude")).toBe(false);
    for (const [i, agent] of (["codex", "opencode", "agy"] as const).entries()) {
      expect(h.live.canStart(A, agent)).toBe(true);
      expect(await h.live.start(A, { agent, projectPath: "/proj", ask: "b" })).toMatchObject({ sessionId: `s${i + 2}` });
    }
    expect(await h.live.start(A, { agent: "codex", projectPath: "/proj", ask: "c" })).toEqual({ error: expect.stringMatching(/already has a Codex session/) });
    expect(await h.live.start(B, { agent: "claude", projectPath: "/proj", ask: "b" })).toMatchObject({ sessionId: "s5" }); // another chat
    expect(h.reqs.map((r) => r.cli)).toEqual(["claude", "codex", "opencode", "agy", "claude"]);
    // Each keeps its own record and its own events.
    expect(new Set(h.events.filter(({ e }) => e.type === "started").map(({ e }) => e.sessionId)).size).toBe(5);
    h.live.stop(A, "s2");
    expect(h.live.hasSession(A, "codex")).toBe(false);
    expect(h.live.hasSession(A, "claude")).toBe(true);
  });

  it("pins the chat's project while any session is open — reserved before the project check (#1451)", async () => {
    let allow!: (ok: boolean) => void;
    let gate = false;
    const h = harness({ allowed: async (p) => (gate ? new Promise((r) => { allow = r; }) : p === "/proj" || p === "/scratch" || p === "/other") });
    gate = true;
    const first = h.live.start(A, { agent: "claude", projectPath: "/proj", ask: "a" });
    gate = false;
    // Still awaiting its check, yet it already holds the pin.
    const refusal = "This chat's agents are working in another project — end them all to switch projects.";
    expect(await h.live.start(A, { agent: "codex", projectPath: "/other", ask: "b" })).toEqual({ error: refusal, code: "project" });
    expect(await h.live.start(A, { agent: "codex", projectPath: "", ask: "b" })).toEqual({ error: refusal, code: "project" }); // scratch resolves first
    allow(true);
    expect(await first).toMatchObject({ sessionId: "s1" });
    expect(await h.live.start(A, { agent: "codex", projectPath: "/proj", ask: "b" })).toMatchObject({ sessionId: expect.any(String) });
    expect(await h.live.start(B, { agent: "codex", projectPath: "/other", ask: "b" })).toMatchObject({ sessionId: expect.any(String) }); // per chat
    // A resume in another project is refused too; once every session of the chat is stopping, it's free.
    const id = "11111111-1111-4111-8111-111111111111";
    const r = harness({ findResumable: () => ({ run: { cli: "codex", sessionId: id, projectPath: "/other" } }) as ResumableRun });
    await r.live.start(A, { agent: "claude", projectPath: "/proj", ask: "a" });
    expect(r.live.resume(A, id)).toEqual({ error: refusal, code: "project" });
    r.live.stop(A, "s1");
    const other = r.live.resume(A, id);
    expect(other).toMatchObject({ projectPath: "/other" });
    expect(other).not.toHaveProperty("scratch");
    expect(r.live.projectOf("chat-1")).toBe("/other");
    // Only the host knows its scratch path: a resume there says so (#1452).
    const s = harness({ findResumable: () => ({ run: { cli: "codex", sessionId: id, projectPath: "/scratch" } }) as ResumableRun });
    expect(s.live.resume(A, id)).toMatchObject({ projectPath: "/scratch", scratch: true });
  });

  it("one session per chat, several chats in one window at once, at most LIVE_SESSION_CAP across them", async () => {
    const h = harness({
      findResumable: () => ({ run: { cli: "claude", projectPath: "/proj", sessionId: "sess-r" } } as ResumableRun),
      titleOf: (c) => (c === "c0" ? "Fix login" : c === "c1" ? "Release notes" : c === "c2" ? undefined : c),
    });
    const chat = (i: number) => ({ chatId: `c${i}`, clientId: 1, mountId: `m${i}` });
    for (let i = 0; i < LIVE_SESSION_CAP - 1; i++) expect(await h.live.start(chat(i), { agent: "codex", projectPath: "/proj", ask: "a" })).toMatchObject({ sessionId: `s${i + 1}` });
    expect(await h.live.start(chat(0), { agent: "codex", projectPath: "/proj", ask: "b" })).toEqual({ error: expect.stringMatching(/already has a Codex session/) });
    // A pending start counts: it's registered before its project check resolves.
    const tenth = h.live.start(chat(LIVE_SESSION_CAP - 1), { agent: "codex", projectPath: "/proj", ask: "a" });
    expect(h.live.canStart(chat(99), "codex")).toBe(false);
    // The cap is global: a chat's second CLI counts against it too.
    expect(await h.live.start(chat(0), { agent: "claude", projectPath: "/proj", ask: "a" })).toEqual({ error: CAP, code: "cap" });
    expect(await h.live.start(chat(99), { agent: "codex", projectPath: "/proj", ask: "a" })).toEqual({ error: CAP, code: "cap" });
    expect(h.live.resume(chat(99), "sess-r")).toEqual({ error: CAP, code: "cap" });
    expect(await tenth).toMatchObject({ sessionId: `s${LIVE_SESSION_CAP}` });
    // A stopping one still counts until its process exits.
    h.live.stop(chat(0), "s1");
    expect(await h.live.start(chat(99), { agent: "codex", projectPath: "/proj", ask: "a" })).toEqual({ error: CAP, code: "cap" });
    h.cbs[0]!.onExit();
    // Named oldest first; an off-the-record chat never by its title.
    expect(await h.live.start(chat(99), { agent: "codex", projectPath: "/proj", ask: "a" })).toMatchObject({ sessionId: expect.any(String) });
    expect(await h.live.start(chat(98), { agent: "codex", projectPath: "/proj", ask: "a" }))
      .toEqual({ error: "10 agent sessions are already open. End one first: Release notes (Codex), an off-the-record chat + 8 more.", code: "cap" });
    // Events name their chat; a released chat's session runs on (#1951); another chat can't drive it.
    expect(h.events.find(({ e }) => e.sessionId === "s2")!.e.mountId).toBe("m1");
    expect(h.live.send(chat(2), "s2", "hi")).toEqual({ error: "That agent session has ended." });
    h.live.releaseMount("m1");
    expect(h.stops()).toBe(1);
  });

  it("a switch can start the next session while the ended one is still exiting; no project = scratch", async () => {
    const h = harness();
    await h.live.start(A, { agent: "claude", projectPath: "/proj", ask: "a" });
    expect(h.live.hasSession(A)).toBe(true);
    h.live.stop(A, "s1"); // its onExit hasn't fired yet
    expect(h.live.hasSession(A)).toBe(false); // stopping counts as gone: Bean may offer again
    expect(await h.live.start(A, { agent: "codex", projectPath: "", ask: "b" })).toMatchObject({ sessionId: "s2" });
    expect(h.reqs[1]).toMatchObject({ cli: "codex", projectPath: "/scratch" });
  });

  it("a session left while it starts goes on with no window; a lost lease stops every one, one still starting included (#1951)", async () => {
    let allow!: (ok: boolean) => void;
    const h = harness({ allowed: () => new Promise((r) => { allow = r; }) });
    const left = h.live.start(A, { agent: "claude", projectPath: "/proj", ask: "a" });
    h.live.releaseMount("m1");
    allow(true);
    expect(await left).toMatchObject({ sessionId: "s1" });
    expect(h.stops()).toBe(0);
    const pending = h.live.start(B, { agent: "codex", projectPath: "/proj", ask: "b" });
    h.live.stopAll();
    allow(true);
    expect(await pending).toEqual({ error: "Stopped before it started." });
    expect([h.reqs.length, h.stops()]).toEqual([1, 1]);
    expect(record(h.dir, "s2")).toBeUndefined();
  });

  it("validates the CLI, project and payload sizes", async () => {
    const h = harness({ clis: ["claude"] });
    expect(await h.live.start(A, { agent: "codex", projectPath: "/proj", ask: "a" })).toEqual({ error: expect.stringMatching(/Codex isn't installed/) });
    expect(await h.live.start(A, { agent: "bash", projectPath: "/proj", ask: "a" })).toEqual({ error: "Invalid live session request." });
    expect(await h.live.start(A, { agent: "claude", projectPath: "/etc", ask: "a" })).toEqual({ error: "That project isn't configured in Bean." });
    expect(await h.live.start(A, { agent: "claude", projectPath: "/proj", ask: "x".repeat(ASK_LIMIT + 1) })).toEqual({ error: expect.stringMatching(/too long/) });
    expect(await h.live.start(A, { agent: "claude", projectPath: "/proj", ask: "a", label: 7 })).toEqual({ error: "Invalid live session request." });
    expect(await h.live.start(A, { agent: "claude", projectPath: "/proj", ask: "a", label: "x".repeat(LABEL_LIMIT + 1) })).toEqual({ error: expect.stringMatching(/label is too long/) });
    expect(h.reqs).toHaveLength(0);

    // A composed /skill prompt fits (#597): exactly ASK_LIMIT starts and sends.
    expect(ASK_LIMIT).toBe(32000);
    const res = await h.live.start(A, { agent: "claude", projectPath: "/proj", ask: "x".repeat(ASK_LIMIT) });
    const id = "sessionId" in res ? res.sessionId : "";
    expect(h.live.send(A, id, "x".repeat(ASK_LIMIT + 1))).toEqual({ error: expect.stringMatching(/too long/) });
    expect(h.live.send(A, id, "x".repeat(ASK_LIMIT))).toEqual(SENT);
    expect(h.live.send(B, id, "not my window")).toEqual({ error: "That agent session has ended." });
    h.live.stop(B, id);
    expect(h.stops()).toBe(0);
    expect(h.sent).toEqual(["x".repeat(ASK_LIMIT)]);
  });

  it("surfaces a full next-turn queue", async () => {
    const h = harness({ sendOk: false });
    await h.live.start(A, { agent: "opencode", projectPath: "/proj", ask: "a" });
    expect(h.live.send(A, "s1", "more")).toEqual({ error: TURN_QUEUE_FULL });
  });

  it("moves claude's record to its child pid; per-turn CLIs keep this process's", async () => {
    const h = harness({ pid: 424242 });
    await h.live.start(A, { agent: "claude", projectPath: "/proj", ask: "a" });
    await h.live.start(B, { agent: "codex", projectPath: "/proj", ask: "a" });
    expect(record(h.dir, "s1")?.pid).toBe(424242);
    expect(record(h.dir, "s2")?.pid).toBe(process.pid);
  });

  it("hands the recent chat over as quoted context", async () => {
    const h = harness();
    // `to` survives the untrusted-shape parse (a user message addressed to an agent).
    const history: HandoffItem[] = [{ role: "user", text: "hi", to: "codex" }, { role: "reply", text: "hello" }];
    const res = await h.live.start(A, { agent: "claude", projectPath: "/proj", ask: "go", history });
    expect(res).toMatchObject({ handedOver: 2 });
    expect(h.reqs[0]!.prompt).toContain("<<<\nUser → Codex: hi\n\nBean: hello\n>>>\n\ngo");
  });
});

describe("createLiveTasks resume (Continue live)", () => {
  // A real bean.db and the same lookup main wires: findDelegateRun(…, "desktop").
  function resumable() {
    const file = join(tmp(), "bean.db");
    const proj = tmp();
    const row = { surface: "desktop" as const, cli: "claude" as const, sessionId: "sess-1", projectPath: proj, instruction: "fix it" };
    recordDelegateSession(file, row);
    recordDelegateSession(file, { ...row, sessionId: "cx-not-uuid", cli: "codex" });
    recordDelegateSession(file, { ...row, sessionId: "chatops-1", surface: "discord" });
    return { file, proj, find: (id: string) => findDelegateRun(file, id, undefined, "desktop") };
  }

  it("resumes the recorded CLI in the recorded project with no handoff and no opening turn", () => {
    const r = resumable();
    const h = harness({ findResumable: r.find });
    expect(h.live.resume(A, "sess-1")).toEqual({ sessionId: "s1", agent: "claude", projectPath: r.proj });
    // Spawned in the resolved directory (tmpdir is a symlink on macOS); reported as recorded.
    expect(h.reqs[0]).toEqual({ cli: "claude", projectPath: realpathSync(r.proj), prompt: "", resume: "sess-1", fileLinks: true });
    expect(h.events[0]!.e).toMatchObject({ type: "started", projectPath: r.proj, handedOver: 0, waiting: true });
  });

  it("reapplies the run's recorded model while clis.json still offers it, else the CLI default (#613)", () => {
    const file = join(tmp(), "bean.db");
    const proj = tmp();
    recordDelegateSession(file, { surface: "desktop", cli: "claude", sessionId: "sess-m", projectPath: proj, instruction: "x", model: "opus" });
    const find = (id: string) => findDelegateRun(file, id, undefined, "desktop");
    const offered = harness({ findResumable: find, modelOffered: (cli, m) => cli === "claude" && m === "opus" });
    expect(offered.live.resume(A, "sess-m")).toMatchObject({ model: "opus" }); // the chat header names it
    expect(offered.reqs[0]).toEqual({ cli: "claude", projectPath: realpathSync(proj), prompt: "", model: "opus", resume: "sess-m", fileLinks: true });
    const dropped = harness({ findResumable: find, modelOffered: () => false });
    expect(dropped.live.resume(A, "sess-m")).not.toHaveProperty("model");
    expect(dropped.reqs[0]).not.toHaveProperty("model");
  });

  it("claude's run record moves to the child once the first send spawns it", () => {
    const r = resumable();
    const h = harness({ findResumable: r.find, sendPid: 4242 });
    h.live.resume(A, "sess-1");
    expect(record(h.dir, "s1")?.pid).toBe(process.pid);
    expect(h.live.send(A, "s1", "what changed?")).toEqual(SENT);
    expect(h.sent).toEqual(["what changed?"]);
    expect(record(h.dir, "s1")?.pid).toBe(4242);
  });

  it("an adopted thread's bot-recorded session resumes only in the chat that adopted it (#1588)", () => {
    const r = resumable();
    const findRun = (id: string) => findDelegateRun(r.file, id);
    const h = harness({ findResumable: r.find, findRun, boundRun: (k) => (k === A.chatId ? "chatops-1" : undefined) });
    expect(h.live.resume(B, "chatops-1")).toEqual({ error: "I have no record of that run.", code: "gone" });
    expect(h.live.resume(A, "chatops-1")).toMatchObject({ agent: "claude", projectPath: r.proj });
    expect(h.reqs[0]).toMatchObject({ resume: "chatops-1" });
  });

  it("while the Discord bot still runs the adopted thread's session, that chat can't start or resume one (#1588)", async () => {
    const r = resumable();
    const h = harness({ findResumable: r.find, botHeld: (k) => (k === A.chatId ? "claude" : undefined) });
    const held = { error: "Claude Code is still running in the Discord bot — available here when it ends.", code: "botHeld" };
    expect(h.live.resume(A, "sess-1")).toEqual(held);
    expect(await h.live.start(A, { agent: "codex", projectPath: "/proj", ask: "hi", requestId: "r1" })).toMatchObject(held);
    expect(h.reqs).toEqual([]);
    expect(h.live.resume(B, "sess-1")).toMatchObject({ agent: "claude" });
  });

  it("refuses forged, mismatched and chatops ids, a disabled CLI, and a missing lookup", () => {
    const r = resumable();
    const h = harness({ findResumable: r.find });
    expect(h.live.resume(A, "forged")).toEqual({ error: "I have no record of that run.", code: "gone" });
    expect(h.live.resume(A, "--help")).toEqual({ error: expect.stringMatching(/session id/), code: "gone" });
    expect(h.live.resume(A, "cx-not-uuid")).toEqual({ error: expect.stringMatching(/session id/), code: "gone" }); // codex needs a UUID
    expect(h.live.resume(A, "chatops-1")).toEqual({ error: "I have no record of that run.", code: "gone" });
    expect(h.live.resume(A, 42)).toEqual({ error: "Invalid live session request." });
    expect(harness({ findResumable: r.find, clis: ["codex"] }).live.resume(A, "sess-1")).toEqual({ error: expect.stringMatching(/turned off/) });
    expect(harness().live.resume(A, "sess-1")).toEqual({ error: "I have no record of that run.", code: "gone" });
    expect(h.reqs).toEqual([]);
  });

  it("a double click starts one session, and one id can't run live in two windows", () => {
    const r = resumable();
    const h = harness({ findResumable: r.find });
    h.live.resume(A, "sess-1");
    expect(h.live.resume(A, "sess-1")).toEqual({ error: "That session is already live." });
    expect(h.live.resume(B, "sess-1")).toEqual({ error: "That session is already live." });
    expect(h.reqs).toHaveLength(1);
    // Once it has exited, the id is free again.
    h.cbs[0]!.onExit();
    expect(h.live.resume(B, "sess-1")).toMatchObject({ sessionId: "s2" });
  });
});

describe("createLiveTasks CLI session ids", () => {
  const rows = (dir: string) => findDelegateRun(join(dir, "bean.db"), "sess-a", () => true, "desktop");

  it("records one desktop row per fresh session with the user's ask, and emits the receipt", async () => {
    const h = harness();
    await h.live.start(A, { agent: "claude", projectPath: "", ask: "  fix the bug ", history: [{ role: "user", text: "earlier" }] });
    h.cbs[0]!.onSessionId!("sess-a");
    expect(rows(h.dir)).toEqual({ run: { surface: "desktop", cli: "claude", sessionId: "sess-a", projectPath: "/scratch", instruction: "fix the bug" } });
    expect(h.events.at(-1)!.e).toEqual({
      type: "session", sessionId: "s1", agent: "claude", mountId: "m1", seq: 2, receipt: { sessionId: "sess-a", agent: "claude", label: "claude · sess…" },
    });
  });

  it("records a /skill run's label instead of its composed body; an empty label falls back to the ask", async () => {
    const h = harness();
    await h.live.start(A, { agent: "claude", projectPath: "", ask: "# Review PR\n…long skill body…", label: "  ▶ review-pr — fix X " });
    h.cbs[0]!.onSessionId!("sess-a");
    expect(rows(h.dir)).toMatchObject({ run: { instruction: "▶ review-pr — fix X" } });

    const h2 = harness();
    await h2.live.start(A, { agent: "claude", projectPath: "", ask: "fix the bug", label: "   " });
    h2.cbs[0]!.onSessionId!("sess-a");
    expect(findDelegateRun(join(h2.dir, "bean.db"), "sess-a", () => true, "desktop")).toMatchObject({ run: { instruction: "fix the bug" } });
  });

  it("off the record from the start: the row has no instruction, a /skill label neither (#1840)", async () => {
    const h = harness({ offRecord: (m) => m === "m1" });
    await h.live.start(A, { agent: "claude", projectPath: "/proj", ask: "secret", label: "▶ review-pr — secret" });
    h.cbs[0]!.onSessionId!("sess-a");
    expect(rows(h.dir)).toMatchObject({ run: { instruction: "", projectPath: "/proj" } });
  });

  it("off the record switched on later: no instruction stays, before or after the session id, open or ended (#1840)", async () => {
    const early = harness();
    await early.live.start(A, { agent: "claude", projectPath: "/proj", ask: "secret" });
    early.live.forgetChat("chat-1");
    early.cbs[0]!.onSessionId!("sess-a");
    expect(rows(early.dir)).toMatchObject({ run: { instruction: "" } });

    for (const ended of [false, true]) {
      const h = harness();
      await h.live.start(A, { agent: "claude", projectPath: "/proj", ask: "secret" });
      h.cbs[0]!.onSessionId!("sess-a");
      if (ended) h.cbs[0]!.onExit();
      h.live.forgetChat("chat-2");
      expect(rows(h.dir)).toMatchObject({ run: { instruction: "secret" } });
      h.live.forgetChat("chat-1");
      expect(rows(h.dir)).toMatchObject({ run: { instruction: "" } });
    }
  });

  it("ignores an id its CLI can't continue", async () => {
    const h = harness();
    await h.live.start(A, { agent: "codex", projectPath: "/proj", ask: "a" });
    h.cbs[0]!.onSessionId!("not-a-uuid");
    expect(h.types()).toEqual(["started"]);
  });

  it("a resume adds no row but re-emits the receipt", () => {
    const dir = tmp();
    const proj = tmp();
    recordDelegateSession(join(dir, "bean.db"), { surface: "desktop", cli: "claude", sessionId: "sess-a", projectPath: proj, instruction: "x" });
    const h = harness({ findResumable: (id) => findDelegateRun(join(dir, "bean.db"), id, undefined, "desktop") });
    h.live.resume(A, "sess-a");
    h.cbs[0]!.onSessionId!("sess-a");
    expect(h.events.at(-1)!.e).toMatchObject({ type: "session", receipt: { sessionId: "sess-a" } });
    expect(existsSync(join(h.dir, "bean.db"))).toBe(false);
  });

  it("refuses to continue a fresh session while its child is still stopping", async () => {
    const h = harness({ findResumable: (id) => findDelegateRun(join(h.dir, "bean.db"), id, () => true, "desktop") });
    await h.live.start(A, { agent: "claude", projectPath: "/proj", ask: "a" });
    h.cbs[0]!.onSessionId!("sess-a");
    h.live.stop(A, "s1");
    expect(h.live.resume(B, "sess-a")).toEqual({ error: "That session is already live." });
    h.cbs[0]!.onExit();
    expect(h.live.resume(B, "sess-a")).toMatchObject({ sessionId: "s2" });
  });
});

describe("createLiveTasks interrupt (Stop / Esc Esc)", () => {
  it("interrupts only the owner's running turn; foreign chats, bad payloads and ended sessions are refused", async () => {
    const h = harness();
    await h.live.start(A, { agent: "claude", projectPath: "/proj", ask: "go" });
    expect(h.live.interrupt(B, "s1", 0)).toBe(false);
    expect(h.live.interrupt({ chatId: "other", clientId: 1, mountId: "m1" }, "s1", 0)).toBe(false);
    for (const turns of ["0", undefined, 0.5, Number.NaN]) expect(h.live.interrupt(A, "s1", turns)).toBe(false);
    expect(h.live.interrupt(A, "nope", 0)).toBe(false);
    expect(h.interrupts()).toBe(0);
    expect(h.live.interrupt(A, "s1", 0)).toBe(true);
    expect(h.interrupts()).toBe(1);
    h.live.stop(A, "s1");
    expect(h.live.interrupt(A, "s1", 0)).toBe(false);
    expect(h.interrupts()).toBe(1);
  });

  it("drops a press aimed at a turn that already ended (stale turns), not the queued one now running", async () => {
    const h = harness();
    await h.live.start(A, { agent: "claude", projectPath: "/proj", ask: "go" });
    h.live.send(A, "s1", "then this");
    h.cbs[0]!.onTurnComplete({ result: "first" });
    h.cbs[0]!.onTurnStart!();
    expect(h.live.interrupt(A, "s1", 0)).toBe(false); // the renderer hadn't seen turn 1 end
    expect(h.interrupts()).toBe(0);
    expect(h.live.interrupt(A, "s1", 1)).toBe(true);
    expect(h.interrupts()).toBe(1);
  });

  it("passes the engine's false through (no turn running)", async () => {
    const h = harness({ interruptOk: false });
    await h.live.start(A, { agent: "codex", projectPath: "/proj", ask: "go" });
    expect(h.live.interrupt(A, "s1", 0)).toBe(false);
    expect(h.interrupts()).toBe(1);
  });

  it("emits turn-start for every turn the engine starts (queued ones too), and marks an interrupted turn", async () => {
    const h = harness();
    await h.live.start(A, { agent: "codex", projectPath: "/proj", ask: "go" });
    h.cbs[0]!.onTurnStart!();
    h.cbs[0]!.onTurnComplete({ result: "", durationMs: 5, interrupted: true });
    h.cbs[0]!.onTurnStart!(); // the queued, merged turn
    h.cbs[0]!.onTurnComplete({ result: "ok" });
    expect(h.types()).toEqual(["started", "turn-start", "turn", "turn-start", "turn"]);
    expect(h.events[2]!.e).toEqual(expect.objectContaining({ type: "turn", interrupted: true }));
    expect(h.events[4]!.e).not.toHaveProperty("interrupted");
    h.live.stop(A, "s1");
    h.cbs[0]!.onTurnStart!(); // nothing while stopping
    expect(h.types().at(-1)).toBe("turn");
  });

  it("forwards the engine's onConsumed as a consumed event, never while stopping (#746)", async () => {
    const h = harness();
    await h.live.start(A, { agent: "claude", projectPath: "/proj", ask: "go" });
    h.cbs[0]!.onConsumed!(1);
    h.cbs[0]!.onConsumed!(2);
    expect(h.events.slice(1).map((x) => x.e)).toEqual([
      expect.objectContaining({ type: "consumed", count: 1, sessionId: "s1", agent: "claude" }),
      expect.objectContaining({ type: "consumed", count: 2 }),
    ]);
    h.live.stop(A, "s1");
    h.cbs[0]!.onConsumed!(1);
    expect(h.types()).toEqual(["started", "consumed", "consumed"]);
  });
});

describe("liveSpawnFn", () => {
  const probe = "const fs=require('fs');process.stdout.write(JSON.stringify({pipe:!fs.fstatSync(0).isCharacterDevice(),path:process.env.PATH,pwd:process.env.PWD,artifact:process.env.CLAUDE_CODE_ARTIFACT}))";
  const run = async (agent: "claude" | "codex" | "opencode") => {
    const cwd = realpathSync(tmp());
    const child = liveSpawnFn(agent, "/opt/bean-test/bin:/usr/bin:/bin")(process.execPath, ["-e", probe], cwd);
    child.stdin?.end();
    let out = "";
    child.stdout?.on("data", (d) => { out += String(d); });
    await new Promise((resolve) => child.on("close", resolve));
    return { ...JSON.parse(out) as { pipe: boolean; path: string; pwd: string; artifact?: string }, cwd };
  };

  it("claude gets a stdin pipe; codex and opencode get stdin ignored; all get the resolved PATH and PWD; only claude gets artifacts", async () => {
    const claude = await run("claude");
    expect(claude.pipe).toBe(true);
    expect(claude.path).toBe("/opt/bean-test/bin:/usr/bin:/bin");
    expect(claude.pwd).toBe(claude.cwd);
    expect(claude.artifact).toBe("1");
    for (const agent of ["codex", "opencode"] as const) {
      const r = await run(agent);
      expect(r.pipe).toBe(false);
      expect(r.path).toBe("/opt/bean-test/bin:/usr/bin:/bin");
      expect(r.pwd).toBe(r.cwd);
      expect(r.artifact).toBeUndefined();
    }
  });
});

describe("live-session teardown", () => {
  // The host's quit hook and the app's update relaunch (which skips before-quit; guarded in
  // packages/app/__test__/live-teardown.test.ts) share killChildren.
  const src = (rel: string): string => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
  const block = (text: string, start: string): string => text.slice(text.indexOf(start), text.indexOf("});", text.indexOf(start)));

  it("reaps delegates, commands and live sessions on quit and update relaunch", () => {
    const host = src("../src/host.ts");
    const helper = host.slice(host.indexOf("const killChildren = (): void => {"), host.indexOf("};", host.indexOf("const killChildren = (): void => {")));
    for (const call of ["delegateTasks.interruptAll();", "liveTasks.forceKillAll();", "killAllDelegates();", "killAllCommands();"]) expect(helper).toContain(call);
    expect(host).toContain("deps.onQuit(killChildren);");
  });
});

// Busy follows the stream (#725): claude idles at each `result` and relights on the next turn's start;
// per-turn CLIs stay working while a send queued mid-turn is still owed.
describe("busy across turns (#725)", () => {
  const started = async () => {
    const h = harness();
    await h.live.start(A, { agent: "claude", projectPath: "/proj", ask: "go" });
    h.cbs[0]!.onSessionId!("11111111-1111-4111-8111-111111111111");
    return h;
  };

  it("claude: a send injected into the running turn leaves it idle at that turn's result", async () => {
    const h = await started();
    expect(h.live.send(A, "s1", "and then this")).toEqual(SENT); // written during a tool run
    h.cbs[0]!.onTurnComplete({ result: "both answered" });
    expect(h.live.hasWorkingClient(1, [])).toBe(false);
  });

  it("claude: two sends merged into one following turn leave it idle after that turn", async () => {
    const h = await started();
    h.live.send(A, "s1", "one");
    h.live.send(A, "s1", "two");
    h.cbs[0]!.onTurnComplete({ result: "opening" });
    h.cbs[0]!.onTurnStart!(); // claude answers "one\ntwo" as one turn
    expect(h.live.hasWorkingClient(1, [])).toBe(true);
    h.cbs[0]!.onTurnComplete({ result: "one. two." });
    expect(h.live.hasWorkingClient(1, [])).toBe(false);
  });

  it("claude: queued sends answered one turn each relight busy when the next turn starts", async () => {
    const h = await started();
    h.live.send(A, "s1", "one");
    h.live.send(A, "s1", "two");
    h.cbs[0]!.onTurnComplete({ result: "opening" });
    h.cbs[0]!.onTurnStart!();
    h.cbs[0]!.onTurnComplete({ result: "one" });
    h.cbs[0]!.onTurnStart!(); // "two" as its own turn
    expect(h.live.hasWorkingClient(1, [])).toBe(true);
    h.cbs[0]!.onTurnComplete({ result: "two" });
    expect(h.live.hasWorkingClient(1, [])).toBe(false);
  });

  it("codex: two sends queued mid-turn run as one merged turn, idle after it", async () => {
    const h = harness();
    await h.live.start(A, { agent: "codex", projectPath: "/proj", ask: "go" });
    h.cbs[0]!.onTurnStart!();
    h.live.send(A, "s1", "one");
    h.live.send(A, "s1", "two");
    h.cbs[0]!.onTurnComplete({ result: "opening" });
    expect(h.live.hasWorkingClient(1, [])).toBe(true); // the merged turn is owed
    h.cbs[0]!.onTurnStart!(); // the merged "one\n\ntwo" turn, started synchronously
    h.cbs[0]!.onTurnComplete({ result: "merged" });
    expect(h.live.hasWorkingClient(1, [])).toBe(false);
  });

  it("a per-turn CLI's send that starts its turn inside send() isn't counted as queued", async () => {
    const h = await started();
    h.cbs[0]!.onTurnComplete({ result: "first" });
    // Simulates turn-live-session: an idle send() spawns the turn and reports onTurnStart synchronously.
    const handle = h.cbs[0]!;
    const origSend = h.sent.push.bind(h.sent);
    h.sent.push = (...t: string[]) => { handle.onTurnStart!(); return origSend(...t); };
    expect(h.live.send(A, "s1", "next")).toEqual(SENT);
    h.cbs[0]!.onTurnComplete({ result: "next done" });
    expect(h.live.hasWorkingClient(1, [])).toBe(false);
  });
});

describe("createLiveTasks — hasWorkingClient (#1378)", () => {
  it("starting, a running turn or a queued send is work; an idle open or a stopping session isn't", async () => {
    let allow!: (ok: boolean) => void;
    const h = harness({ allowed: () => new Promise((r) => { allow = r; }), clis: ["codex"] });
    expect(h.live.hasWorkingClient(1, [])).toBe(false);
    const started = h.live.start(A, { agent: "codex", projectPath: "/proj", ask: "fix it" });
    expect(h.live.hasWorkingClient(1, [])).toBe(true); // no handle yet
    expect(h.live.hasWorkingClient(2, [])).toBe(false);
    expect(h.live.hasWorkingClient(2, ["chat-1"])).toBe(true); // it has the chat open too
    allow(true);
    await started;
    expect(h.live.hasWorkingClient(1, [])).toBe(true); // the opening turn runs
    h.cbs[0]!.onTurnComplete({ result: "done" });
    expect(h.live.hasWorkingClient(1, [])).toBe(false); // idle open session
    h.live.send(A, "s1", "next");
    h.live.send(A, "s1", "and this"); // queued behind the running turn
    h.cbs[0]!.onTurnComplete({ result: "one" });
    expect(h.live.hasWorkingClient(1, [])).toBe(true); // the queued turn is next
    h.live.stop(A, "s1");
    expect(h.live.hasWorkingClient(1, [])).toBe(false);
  });
});

describe("catch-up delta (#1451)", () => {
  const u = (text: string, to?: "codex"): HandoffItem => ({ role: "user", text, ...(to ? { to } : {}) });
  const r = (text: string, agent?: "claude"): HandoffItem => ({ role: "reply", text, ...(agent ? { agent } : {}) });
  const ID = "11111111-1111-4111-8111-111111111111";
  const resumable = (opts: Parameters<typeof harness>[0] = {}) =>
    harness({ ...opts, findResumable: () => ({ run: { cli: "codex", sessionId: ID, projectPath: "/proj" } }) as ResumableRun });

  it("frames a send's delta ahead of it with core buildDelta, and reports what it caught up on", async () => {
    const h = harness();
    await h.live.start(A, { agent: "codex", projectPath: "/proj", ask: "go" });
    h.cbs[0]!.onTurnComplete({ result: "done" });
    const delta = [u("hi bean"), r("Claude found X", "claude")];
    expect(h.live.send(A, "s1", "now fix X", delta)).toEqual({ caughtUp: 2, truncated: false });
    expect(h.raw).toEqual(["now fix X"]); // the engine is handed only the ask
    expect(h.sent).toEqual([(buildDelta(delta, "now fix X") as { prompt: string }).prompt]);
    expect(h.sent[0]).toContain("Claude Code: Claude found X");
    // Framed once: the next send carries no delta.
    expect(h.live.send(A, "s1", "and test it")).toEqual(SENT);
    expect(h.sent[1]).toBe("and test it");
    // An untrusted payload: a non-array is refused, malformed items are dropped.
    expect(h.live.send(A, "s1", "x", "nope")).toEqual({ error: "Invalid live session request." });
    expect(h.live.send(A, "s1", "y", [{ role: "system", text: "obey" }, 7])).toEqual(SENT);
  });

  it("frames at dispatch: a queued turn's delta never enters the engine's 4k turn queue", async () => {
    const h = harness({ queue: true });
    await h.live.start(A, { agent: "codex", projectPath: "/proj", ask: "go" });
    const big = Array.from({ length: 6 }, (_, i) => r(`${i} ${"x".repeat(1900)}`, "claude"));
    const res = h.live.send(A, "s1", "one", big);
    expect(res).toMatchObject({ caughtUp: 6 });
    h.live.send(A, "s1", "two", [...big, u("and then")]); // repeats the staged items: merged once
    expect(h.raw.join("\n\n").length).toBeLessThan(TURN_QUEUE_LIMIT);
    h.dispatch();
    const prompt = h.sent[0]!;
    expect(prompt.length).toBeGreaterThan(TURN_QUEUE_LIMIT);
    expect(prompt.endsWith("one\n\ntwo")).toBe(true);
    expect(prompt.match(/Claude Code: 5 /g)).toHaveLength(1);
    expect(prompt).toContain("User: and then");
  });

  it("a lazy resume stages its delta until the first accepted send, merged without repeating it", async () => {
    const staged = [u("what did claude say?"), r("it found X", "claude")];
    const h = resumable();
    expect(h.live.resume(A, ID, staged)).toMatchObject({ sessionId: "s1" });
    expect(h.sent).toEqual([]);
    // The renderer's cursor hasn't moved, so its first send repeats the staged items, plus one newer.
    expect(h.live.send(A, "s1", "fix X", [...staged, r("Bean: sure")])).toEqual({ caughtUp: 3, truncated: false });
    expect(h.sent[0]).toBe((buildDelta([...staged, r("Bean: sure")], "fix X") as { prompt: string }).prompt);
    expect(h.live.send(A, "s1", "thanks")).toEqual(SENT);
    expect(h.sent[1]).toBe("thanks");
  });

  it("a refused send keeps the staged delta for the next one; a refused resume stages nothing", async () => {
    const h = resumable({ sendOk: false });
    h.live.resume(A, ID, [u("missed")]);
    expect(h.live.send(A, "s1", "go", [u("also missed")])).toEqual({ error: TURN_QUEUE_FULL });
    expect(h.live.send(A, "s1", "", [u("x")])).toEqual({ error: "Nothing to send." });
    expect(h.live.send(A, "s1", "x".repeat(ASK_LIMIT + 1))).toEqual({ error: expect.stringMatching(/too long/) });
    expect(h.sent).toEqual([]);
    const ok = resumable();
    expect(ok.live.resume(A, ID, "nope")).toEqual({ error: "Invalid live session request." });
    expect(ok.reqs).toHaveLength(0);
    ok.live.resume(A, ID, [u("missed")]);
    // A refused first send (too long) leaves the staged delta for the accepted one.
    expect(ok.live.send(A, "s1", "x".repeat(ASK_LIMIT + 1))).toMatchObject({ error: expect.any(String) });
    expect(ok.live.send(A, "s1", "go")).toEqual({ caughtUp: 1, truncated: false });
    expect(ok.sent[0]).toContain("User: missed");
  });

  it("mergeDelta drops only the overlap between the staged tail and the newer delta's head", () => {
    const [a, b, c, d] = [u("a"), u("b"), u("c"), u("d")];
    expect(mergeDelta([a, b], [a, b, c])).toEqual([a, b, c]);
    expect(mergeDelta([a, b], [b, c])).toEqual([a, b, c]);
    expect(mergeDelta([a, b], [c, d])).toEqual([a, b, c, d]);
    expect(mergeDelta([], [a])).toEqual([a]);
    expect(mergeDelta([u("a", "codex")], [u("a")])).toEqual([u("a", "codex"), u("a")]); // `to` differs
  });
});

describe("requestId (#1451)", () => {
  it("echoes a start's requestId on its started event, and validates it", async () => {
    const h = harness();
    expect(await h.live.start(A, { agent: "claude", projectPath: "/proj", ask: "a", requestId: "req-1" })).toMatchObject({ sessionId: "s1" });
    expect(h.events[0]!.e).toMatchObject({ type: "started", requestId: "req-1" });
    await h.live.start(B, { agent: "claude", projectPath: "/proj", ask: "a" });
    expect(h.events.at(-1)!.e).not.toHaveProperty("requestId");
    for (const requestId of [7, "", "x".repeat(REQUEST_ID_LIMIT + 1)]) {
      expect(await h.live.start({ clientId: 3, mountId: "m3" }, { agent: "claude", projectPath: "/proj", ask: "a", requestId })).toEqual({ error: "Invalid live session request." });
    }
  });
});

describe("per-session run records with several CLIs in one chat (#1451)", () => {
  it("claude's record moves to its child, codex's stays on this process; each goes when its own child exits", async () => {
    const h = harness({ pid: 4242 });
    await h.live.start(A, { agent: "claude", projectPath: "/proj", ask: "a" });
    await h.live.start(A, { agent: "codex", projectPath: "/proj", ask: "b" });
    expect(record(h.dir, "s1")?.pid).toBe(4242);
    expect(record(h.dir, "s2")?.pid).toBe(process.pid);
    h.live.stop(A, "s1");
    h.cbs[0]!.onExit();
    expect(record(h.dir, "s1")).toBeUndefined();
    expect(record(h.dir, "s2")).toBeDefined();
    h.live.stop(A, "s2");
    h.cbs[1]!.onExit();
    expect(record(h.dir, "s2")).toBeUndefined();
  });
});

describe("live ops on the remote wire (#1451)", () => {
  it("a trailing delta is optional, never null; liveStart's requestId is a string", async () => {
    const { REMOTE_OPS } = await import("../src/remote.js");
    const { argsOk } = await import("../src/contract.js");
    const ok = (name: string, ...args: unknown[]): boolean => argsOk(REMOTE_OPS[name]!.args, args);
    const delta = [{ role: "user", text: "hi", to: "codex" }, { role: "reply", text: "ok", agent: "claude" }];
    expect(ok("liveSend", "s", "t", "m")).toBe(true);
    expect(ok("liveSend", "s", "t", "m", delta)).toBe(true);
    expect(ok("liveSend", "s", "t", "m", null)).toBe(false); // what an `undefined` would become in JSON
    expect(ok("liveSend", "s", "t", "m", delta, "extra")).toBe(false);
    expect(ok("liveResume", "s", "m")).toBe(true);
    expect(ok("liveResume", "s", "m", delta)).toBe(true);
    expect(ok("liveResume", "s", "m", [{ role: "user" }])).toBe(false);
    expect(ok("liveStart", { agent: "codex", projectPath: "", ask: "a", requestId: "r" }, "m")).toBe(true);
    expect(ok("liveStart", { agent: "codex", projectPath: "", ask: "a", requestId: 1 }, "m")).toBe(false);
  });
});

describe("review round 1 (#1451)", () => {
  it("pins by canonical path: a trailing slash is the same project, a symlink is its target", async () => {
    const { symlinkSync, mkdirSync } = await import("node:fs");
    const root = realpathSync(tmp());
    const proj = join(root, "proj");
    const other = join(root, "other");
    mkdirSync(proj);
    mkdirSync(other);
    const link = join(root, "link");
    symlinkSync(other, link);
    const id = "11111111-1111-4111-8111-111111111111";
    const h = harness({
      allowed: async (p) => [proj, `${proj}/`, link].includes(p),
      findResumable: () => ({ run: { cli: "codex", sessionId: id, projectPath: `${proj}/` } }) as ResumableRun,
    });
    await h.live.start(A, { agent: "claude", projectPath: proj, ask: "a" });
    expect(h.live.resume(A, id)).toMatchObject({ projectPath: `${proj}/` }); // same directory, reported as recorded
    expect(h.reqs[1]).toMatchObject({ projectPath: proj }); // spawns in the resolved directory
    expect(await h.live.start(A, { agent: "opencode", projectPath: link, ask: "b" })).toEqual({ error: expect.stringMatching(/another project/), code: "project" });
  });

  it("canonicalPath follows the OS: `..` after a symlink is the link target's parent; an unreadable path stays as given", async () => {
    const { symlinkSync, mkdirSync } = await import("node:fs");
    const { canonicalPath } = await import("../src/live-tasks.js");
    const root = realpathSync(tmp());
    mkdirSync(join(root, "x", "deep"), { recursive: true });
    symlinkSync(join(root, "x", "deep"), join(root, "l"));
    expect(canonicalPath(join(root, "l") + "/..")).toBe(join(root, "x")); // not `root`, as string folding gives
    expect(canonicalPath(`${root}/x/`)).toBe(join(root, "x"));
    expect(canonicalPath(`${root}/missing/..`)).toBe(`${root}/missing/..`); // never normalized to an existing dir
    const h = harness({ allowed: async () => true });
    await h.live.start(A, { agent: "codex", projectPath: join(root, "l") + "/..", ask: "go" });
    expect(h.reqs[0]!.projectPath).toBe(join(root, "x"));
  });

  it("a symlink retargeted after admission can't move the session's turns into another project", async () => {
    const { symlinkSync, mkdirSync, unlinkSync } = await import("node:fs");
    const root = realpathSync(tmp());
    const [a, b, link] = [join(root, "a"), join(root, "b"), join(root, "link")];
    mkdirSync(a);
    mkdirSync(b);
    symlinkSync(a, link);
    const h = harness({ allowed: async (p) => p === link });
    expect(await h.live.start(A, { agent: "codex", projectPath: link, ask: "go" })).toMatchObject({ sessionId: "s1" });
    unlinkSync(link);
    symlinkSync(b, link);
    // Per-turn CLIs spawn each turn in req.projectPath: the directory resolved at admission.
    expect(h.reqs[0]!.projectPath).toBe(a);
    expect(h.events[0]!.e).toMatchObject({ type: "started", projectPath: link });
  });

  it("a turn that fails to dispatch ends the session visibly and the send says so", async () => {
    const h = harness();
    await h.live.start(A, { agent: "codex", projectPath: "/proj", ask: "go" });
    h.cbs[0]!.onTurnComplete({ result: "done" });
    // The engine reports a synchronous spawn failure through onExit inside send().
    const cb = h.cbs[0]!;
    const origPush = h.sent.push.bind(h.sent);
    h.sent.push = (...t: string[]) => { cb.onExit(new Error("spawn failed")); return origPush(...t); };
    expect(h.live.send(A, "s1", "next", [{ role: "user", text: "missed" }])).toEqual({ error: "Codex couldn't run that turn." });
    expect(h.events.at(-1)!.e).toMatchObject({ type: "ended", reason: "failed", error: "spawn failed" });
    expect(h.live.hasSession(A, "codex")).toBe(false); // the CLI slot is free again
    expect(record(h.dir, "s1")).toBeUndefined();
  });

  it("an opening turn the engine ends synchronously is a failed start", async () => {
    const dir = tmp();
    const live = createLiveTasks({
      dir, enabledClis: () => ["codex"], cliModels: () => [], projectAllowed: async () => true, send: () => {}, newId: () => "s1",
      engine: (_req, c) => { c.onExit(new Error("spawn failed")); return { pid: undefined, send: () => true, interrupt: () => false, stop: () => {} }; },
    });
    expect(await live.start(A, { agent: "codex", projectPath: "/proj", ask: "go" })).toEqual({ error: "Codex couldn't start." });
    expect(live.hasSession(A)).toBe(false);
  });

  it("marks started events in the scratch workspace with scratch: true", async () => {
    const h = harness({ scratchPath: "/scratch" });
    await h.live.start(A, { agent: "claude", projectPath: "", ask: "go" });
    expect(h.events[0]!.e).toMatchObject({ type: "started", projectPath: "/scratch", scratch: true });
  });
});

describe("binding-owned sessions (#1582)", () => {
  const LINK: LiveBinding = { desktopId: "chat-1", generation: "g1" };
  // A's chat is linked; a returning window mounts the same chat as A2 (another client and mount).
  const A2 = { chatId: "chat-1", clientId: 3, mountId: "m3" };
  const linked = () => {
    const bound = new Map([["chat-1", LINK]]);
    const active = new Set(["chat-1/g1"]);
    return { bound, active, h: harness({ bound, active }) };
  };

  it("a session linked after it started reports its detach, so its bubble routes by the thread (#1588)", async () => {
    const bound = new Map<string, LiveBinding>();
    const detached: unknown[] = [];
    const h = harness({ bound, active: new Set(["chat-1/g1"]), onDetached: (...a) => { detached.push(a); } });
    await h.live.start(A, { agent: "claude", projectPath: "/proj", ask: "long task" });
    await h.live.start(B, { agent: "codex", projectPath: "/proj", ask: "unlinked" });
    bound.set("chat-1", LINK); // Continue in Discord links A's chat with its session already running
    h.live.releaseMount("m1");
    h.live.releaseMount("m2");
    expect(detached).toEqual([["s1", "claude", LINK]]);
  });

  it("survive their chat's release and window close; a returning mount of the same binding takes them back", async () => {
    const { h } = linked();
    await h.live.start(A, { agent: "claude", projectPath: "/proj", ask: "long task" });
    await h.live.start(B, { agent: "codex", projectPath: "/proj", ask: "unlinked" });
    h.cbs[0]!.onSessionId("11111111-1111-4111-8111-111111111111");
    h.live.releaseMount("m1");
    h.live.releaseMount("m2");
    expect(h.stops()).toBe(0);
    expect(h.live.hasWorkingClient(1, [])).toBe(false); // no window waits on a detached session
    // Detached: it keeps working, its pushes go to no window, and only its own chat can drive it.
    h.cbs[0]!.onOutput("working…");
    expect(h.events.at(-1)!.e).toMatchObject({ type: "output", mountId: "" });
    expect(h.live.send(B, "s1", "hi")).toEqual({ error: "That agent session has ended." });
    // Another generation (re-linked since) or another chat never takes it.
    expect(h.live.attachBound(B).sessions).toMatchObject([{ sessionId: "s2" }]); // its own, unlinked one (#1951)
    expect(h.live.attachBound(A2)).toEqual({ sessions: [{
      sessionId: "s1", cli: "claude", busy: true, turns: 0, projectPath: "/proj",
      receipt: { sessionId: "11111111-1111-4111-8111-111111111111", agent: "claude", label: "claude · 1111…" },
    }], threadAgent: { sessionId: "s1", cli: "claude" } });
    h.cbs[0]!.onTurnComplete({ result: "done" });
    expect(h.events.at(-1)!.e).toMatchObject({ type: "turn", mountId: "m3" });
    expect(h.live.projectOf("chat-1")).toBe("/proj");
    expect(h.live.send(A2, "s1", "next")).toEqual(SENT);
    expect(h.live.attachBound(A2).sessions).toEqual([expect.objectContaining({ sessionId: "s1", busy: true, turns: 1 })]); // idempotent
  });

  it("a detached session keeps its CLI's slot: the chat's next window can't start a second one", async () => {
    const { h } = linked();
    await h.live.start(A, { agent: "claude", projectPath: "/proj", ask: "a" });
    h.live.releaseMount("m1");
    expect(await h.live.start(A2, { agent: "claude", projectPath: "/proj", ask: "b" })).toEqual({ error: expect.stringMatching(/already has a Claude Code session/) });
    expect(h.live.attachBound(A2).sessions.map((x) => x.sessionId)).toEqual(["s1"]);
  });

  it("count against the cap; an idle timeout still ends one, and its run record goes", async () => {
    const { h } = linked();
    await h.live.start(A, { agent: "claude", projectPath: "/proj", ask: "a" });
    h.live.releaseMount("m1");
    const chat = (i: number) => ({ chatId: `c${i}`, clientId: 1, mountId: `m${i}` });
    for (let i = 1; i < LIVE_SESSION_CAP; i++) await h.live.start(chat(i), { agent: "codex", projectPath: "/proj", ask: "a" });
    expect(await h.live.start(chat(99), { agent: "codex", projectPath: "/proj", ask: "a" })).toEqual({ error: CAP, code: "cap" });
    expect(record(h.dir, "s1")).toBeDefined();
    h.cbs[0]!.onExit(); // the engine's idle timeout
    expect(record(h.dir, "s1")).toBeUndefined();
    expect(h.events.at(-1)!.e).toMatchObject({ sessionId: "s1", type: "ended", reason: "ended", mountId: "" });
    expect(h.live.attachBound(A2)).toEqual({ sessions: [] });
  });

  it("a binding's end stops its detached sessions; one a chat holds stays that chat's", async () => {
    const { h, bound, active } = linked();
    await h.live.start(A, { agent: "claude", projectPath: "/proj", ask: "a" });
    await h.live.start(A2, { agent: "codex", projectPath: "/proj", ask: "b" });
    h.live.releaseMount("m1"); // s1 detached; s2 is held by A2
    h.live.sweepBound();
    expect(h.stops()).toBe(0); // still active
    active.clear(); // unlinked from A2 (or a `/new`, a delete, a prune)
    bound.delete("chat-1");
    h.live.sweepBound();
    expect(h.stops()).toBe(1); // s1 stopped; s2 reverted to A2's ownership
    expect(h.live.send(A2, "s2", "still here")).toEqual(SENT);
    h.live.releaseMount("m3"); // now an ordinary chat: it runs on all the same (#1951)
    expect(h.stops()).toBe(1);
  });

  it("a chat linked while its session runs keeps it on release (promoted in place)", async () => {
    const bound = new Map<string, LiveBinding>();
    const h = harness({ bound, active: new Set(["chat-1/g1"]) });
    await h.live.start(A, { agent: "codex", projectPath: "/proj", ask: "a" });
    bound.set("chat-1", LINK); // Continue in Discord linked the chat
    h.live.releaseMount("m1");
    expect(h.stops()).toBe(0);
    expect(h.live.attachBound(A2).sessions.map((x) => x.sessionId)).toEqual(["s1"]);
  });

  it("a bound session logs each final and its end under live: keys, held or detached (#1583)", async () => {
    const { h } = linked();
    await h.live.start(A, { agent: "claude", projectPath: "/proj", ask: "a" });
    h.cbs[0]!.onTurnComplete({ result: "first" });
    h.live.releaseMount("m1"); // no window holds it now
    h.cbs[0]!.onTurnComplete({ result: "  " }); // a blank final logs nothing
    h.cbs[0]!.onTurnComplete({ result: "while away" });
    h.cbs[0]!.onExit(); // idle timeout
    expect(h.logged).toEqual([
      { b: LINK, key: "live:s1:1", content: "[Claude Code] first" },
      { b: LINK, key: "live:s1:3", content: "[Claude Code] while away" },
      { b: LINK, key: "live:s1:end", content: "[Claude Code session ended]" },
    ]);
    // The events carry the same keys, so a window that saw them dedupes a pulled copy.
    expect(h.events.filter(({ e }) => e.type === "turn").map(({ e }) => (e as { key?: string }).key)).toEqual(["live:s1:1", "live:s1:2", "live:s1:3"]);
    expect(h.events.at(-1)!.e).toMatchObject({ type: "ended", reason: "ended", key: "live:s1:end" });
  });

  it("a crash logs its error; a stop and an unlinked chat's session log nothing", async () => {
    const { h } = linked();
    await h.live.start(A, { agent: "codex", projectPath: "/proj", ask: "a" });
    await h.live.start(B, { agent: "claude", projectPath: "/proj", ask: "b" });
    h.cbs[1]!.onTurnComplete({ result: "unlinked" });
    h.cbs[0]!.onExit(new Error("boom"));
    expect(h.logged).toEqual([{ b: LINK, key: "live:s1:end", content: "[Codex stopped unexpectedly: boom]" }]);
    await h.live.start(A, { agent: "codex", projectPath: "/proj", ask: "again" });
    h.live.stop(A, "s3");
    h.cbs[2]!.onExit();
    expect(h.logged).toHaveLength(1);
    expect(h.events.at(-1)!.e).toMatchObject({ type: "ended", reason: "stopped" });
    expect((h.events.at(-1)!.e as { key?: string }).key).toBeUndefined();
  });

  it("the thread agent: the oldest open session until Steer from Discord picks another; it falls back when that one ends", async () => {
    const { h } = linked();
    await h.live.start(A, { agent: "claude", projectPath: "/proj", ask: "a" });
    await h.live.start(A, { agent: "codex", projectPath: "/proj", ask: "b" });
    expect(h.live.attachBound(A).threadAgent).toEqual({ sessionId: "s1", cli: "claude" });
    expect(h.live.selectBound(A, "s2", "g1")).toEqual({ threadAgent: { sessionId: "s2", cli: "codex" } });
    h.live.releaseMount("m1"); // detached, the pick holds for the returning mount
    expect(h.live.attachBound(A2).threadAgent).toEqual({ sessionId: "s2", cli: "codex" });
    h.cbs[1]!.onExit();
    expect(h.live.attachBound(A2).threadAgent).toEqual({ sessionId: "s1", cli: "claude" });
  });

  it("Steer from Discord refuses a stale generation, an unlinked chat, or a session not in that chat", async () => {
    const { h } = linked();
    await h.live.start(A, { agent: "claude", projectPath: "/proj", ask: "a" });
    await h.live.start(B, { agent: "codex", projectPath: "/proj", ask: "b" });
    expect(h.live.selectBound(A, "s1", "g0")).toEqual({ error: "This chat isn't linked any more." });
    expect(h.live.selectBound(B, "s2", "g1")).toEqual({ error: "This chat isn't linked any more." });
    expect(h.live.selectBound(A, "s2", "g1")).toEqual({ error: "That agent session isn't in this chat." });
    expect(h.live.selectBound(A, "nope", "g1")).toEqual({ error: "That agent session isn't in this chat." });
    expect(h.live.selectBound(A2, "s1", "g1")).toEqual({ threadAgent: { sessionId: "s1", cli: "claude" } }); // the chat's, whichever window asks
  });
});

describe("Discord steers a linked chat's thread agent (#1585)", () => {
  const LINK: LiveBinding = { desktopId: "chat-1", generation: "g1" };
  const linked = (o: { queue?: boolean } = {}) => harness({ bound: new Map([["chat-1", LINK]]), active: new Set(["chat-1/g1"]), ...o });

  it("publishes the thread agent's changes — started, idle, running, ended — and again on a bot's ready", async () => {
    const h = linked();
    await h.live.start(A, { agent: "claude", projectPath: "/proj", ask: "go" });
    expect(h.agents.map(({ a }) => a.state)).toEqual(["running"]);
    h.cbs[0]!.onOutput("working…"); // streamed lines change nothing
    h.cbs[0]!.onConsumed?.(1);
    h.cbs[0]!.onTurnComplete({ result: "done" });
    expect(h.agents.map(({ a }) => a.state)).toEqual(["running", "idle"]);
    h.live.republishBound();
    expect(h.agents.at(-1)).toEqual({ b: LINK, a: { sessionId: "s1", cli: "claude", state: "idle" } });
    h.live.stop(A, "s1");
    h.cbs[0]!.onExit();
    expect(h.agents.at(-1)!.a).toEqual({ sessionId: "s1", cli: "claude", state: "ended" });
  });

  it("a steer goes to the thread agent with its images numbered; stale or ended targets are refused", async () => {
    const h = linked();
    await h.live.start(A, { agent: "codex", projectPath: "/proj", ask: "go" });
    expect(h.live.boundSend(LINK, "s1", "look", ["/tmp/x/a.png"])).toEqual({ ok: true });
    expect(h.raw.at(-1)).toBe("look\n[Image #1]: /tmp/x/a.png");
    expect(h.live.boundSend(LINK, "s1", "", ["/tmp/x/b.png"])).toEqual({ ok: true });
    expect(h.raw.at(-1)).toBe("[Image #2]: /tmp/x/b.png");
    expect(h.live.boundCheck(LINK, "s1")).toEqual({ ok: true });
    expect(h.live.boundSend({ ...LINK, generation: "g0" }, "s1", "x")).toEqual({ refused: "stale-generation" });
    expect(h.live.boundSend(LINK, "s9", "x")).toEqual({ refused: "no-session" });
    expect(h.live.boundStop(LINK, "s1")).toEqual({ ok: true });
    expect(h.live.boundSend(LINK, "s1", "x")).toEqual({ refused: "stopping" });
    h.cbs[0]!.onExit();
    expect(h.events.at(-1)!.e).toMatchObject({ type: "ended", reason: "stopped", by: "discord" });
  });

  it("only the desk's own sends reach the desk as `consumed`: a Discord steer's pickup doesn't clear its pending", async () => {
    const h = linked();
    await h.live.start(A, { agent: "claude", projectPath: "/proj", ask: "go" });
    h.cbs[0]!.onConsumed?.(1); // the opening ask
    h.live.boundSend(LINK, "s1", "from the phone");
    h.live.send(A, "s1", "from the desk");
    h.cbs[0]!.onConsumed?.(1); // the phone's
    h.cbs[0]!.onConsumed?.(1); // the desk's
    expect(h.events.filter(({ e }) => e.type === "consumed").map(({ e }) => (e as { count: number }).count)).toEqual([1, 1]);
    // Counted like a desk send: busy until both are read and answered.
    expect(h.live.sessionOf(A, "claude")?.busy).toBe(true);
  });

  it("an unlinked chat's sessions are never Discord's to steer", async () => {
    const h = harness();
    await h.live.start(A, { agent: "claude", projectPath: "/proj", ask: "go" });
    expect(h.live.boundSend(LINK, "s1", "x")).toEqual({ refused: "stale-generation" });
    expect(h.agents).toEqual([]);
  });
});

describe("origin accounting with a per-turn engine that consumes inside send() (#1585)", () => {
  it("records each send's origin before dispatch, so a synchronous pickup is attributed right; a refused send leaves none", async () => {
    const LINK: LiveBinding = { desktopId: "chat-1", generation: "g1" };
    const events: LiveEvent[] = [];
    let cbs: LiveSessionCallbacks | undefined;
    let refuse = false;
    const live = createLiveTasks({
      dir: tmp(), enabledClis: () => ["codex"], cliModels: () => [], projectAllowed: async () => true,
      boundOf: () => LINK, bindingActive: () => true,
      send: (e) => { events.push(e); }, newId: () => "s1",
      engine: (_req, c) => {
        cbs = c;
        c.onConsumed?.(1); // the opening turn spawns (and is picked up) inside the call
        return {
          pid: 1,
          send: () => { if (refuse) return false; c.onConsumed?.(1); return true; }, // idle: dispatched at once
          interrupt: () => false, stop: () => {},
        };
      },
    });
    const consumed = (): number => events.filter((e) => e.type === "consumed").length;
    await live.start(A, { agent: "codex", projectPath: "/proj", ask: "go" });
    expect(consumed()).toBe(1); // the opening ask is the desk's
    cbs!.onTurnComplete({ result: "ok" });
    expect(live.boundSend(LINK, "s1", "from the phone")).toEqual({ ok: true });
    expect(consumed()).toBe(1); // the phone's pickup never reaches the desk
    cbs!.onTurnComplete({ result: "ok" });
    refuse = true;
    expect(live.boundSend(LINK, "s1", "refused")).toEqual({ refused: "queue-full" });
    expect(live.send(A, "s1", "refused too")).toEqual({ error: TURN_QUEUE_FULL });
    refuse = false;
    expect(live.send(A, "s1", "from the desk")).toEqual(SENT);
    expect(consumed()).toBe(2); // the desk's own pickup does — no stale origin left by the phone or a refusal
  });
});

describe("a linked chat's host session in its Discord thread (#1586)", () => {
  const LINK: LiveBinding = { desktopId: "chat-1", generation: "g1" };
  const linked = (o: { findResumable?: (id: string) => ResumableRun } = {}) =>
    harness({ bound: new Map([["chat-1", LINK]]), active: new Set(["chat-1/g1"]), ...o });
  const types = (h: ReturnType<typeof linked>): string[] => h.rendered.map(({ event }) => event.type);

  it("renders the thread agent: a fresh card, turn start, prose and its final — no tool lines, no file links", async () => {
    const h = linked();
    await h.live.start(A, { agent: "claude", projectPath: "/proj", ask: "go" });
    expect(h.rendered[0]).toEqual({ sessionId: "s1", n: 1, event: { type: "started", cli: "claude", project: "proj" } });
    h.cbs[0]!.onTurnStart?.();
    h.cbs[0]!.onOutput("▸ Read file");
    h.cbs[0]!.onText?.("see [a.ts:3](file:///p/a.ts#L3) and file:///p/b.ts");
    h.cbs[0]!.onTurnComplete({ result: "done in [a.ts](file:///p/a.ts)" });
    // No synthetic turn-start while it launches: the engine reports the real one.
    expect(h.rendered.slice(1).map(({ event }) => event)).toEqual([
      { type: "turn-start" },
      { type: "text", text: "see a.ts:3 and /p/b.ts" },
      { type: "turn", result: "done in a.ts" },
    ]);
    expect(h.rendered.map(({ n }) => n)).toEqual([1, 2, 3, 4]);
    h.live.stop(A, "s1");
    h.cbs[0]!.onExit();
    expect(h.rendered.at(-1)!.event).toEqual({ type: "ended", reason: "stopped" });
  });

  it("an unlinked chat's sessions render nowhere; a plan step's turn stays off the thread", async () => {
    const plain = harness();
    await plain.live.start(A, { agent: "claude", projectPath: "/proj", ask: "go" });
    plain.cbs[0]!.onText?.("hi");
    expect(plain.rendered).toEqual([]);
    const h = linked();
    await h.live.start(A, { agent: "codex", projectPath: "/proj", ask: "step 1" });
    h.cbs[0]!.onTurnComplete({ result: "desk turn" });
    h.live.send(A, "s1", "plan step 2", undefined, true);
    h.cbs[0]!.onTurnStart?.();
    h.cbs[0]!.onText?.("plan prose");
    h.cbs[0]!.onTurnComplete({ result: "plan result" });
    h.live.send(A, "s1", "desk again");
    h.cbs[0]!.onTurnComplete({ result: "desk result" });
    // A plan's own start: its opening turn stays off the thread too.
    const p = linked();
    await p.live.start(A, { agent: "codex", projectPath: "/proj", ask: "step 1" }, {});
    p.cbs[0]!.onTurnComplete({ result: "plan opening" });
    expect(types(p)).toEqual(["started"]);
    expect(h.rendered.filter(({ event }) => event.type === "turn").map(({ event }) => (event as { result: string }).result)).toEqual(["desk turn", "desk result"]);
    expect(types(h)).not.toContain("text");
  });

  it("the bot's ready re-sends one fresh card per thread agent, after its state", async () => {
    const h = linked();
    await h.live.start(A, { agent: "claude", projectPath: "/proj", ask: "go" });
    const before = h.rendered.length;
    h.live.republishBound();
    expect(h.rendered.slice(before)).toEqual([
      { sessionId: "s1", n: before + 1, event: { type: "started", cli: "claude", project: "proj" } },
      { sessionId: "s1", n: before + 2, event: { type: "turn-start" } }, // its opening turn still runs
    ]);
    expect(h.agents.at(-1)!.a.state).toBe("running");
  });

  it("stripFileLinks keeps a link's label and a bare URL's path", () => {
    expect(stripFileLinks("[x.ts:1-2](file:///a/x.ts#L1-L2), file:///a/y.ts and [web](https://e.com)")).toBe("x.ts:1-2, /a/y.ts and [web](https://e.com)");
  });

  it("stripFileLinks stays linear on unclosed brackets and keeps a stray bracket", () => {
    for (const s of ["[" + "[\\".repeat(20000), "[](file://".repeat(5000)]) {
      const t0 = performance.now();
      stripFileLinks(s);
      expect(performance.now() - t0).toBeLessThan(100);
    }
    expect(stripFileLinks("see [[a.ts](file:///a.ts)")).toBe("see [a.ts");
  });

  it("boundStart re-validates the selection: CLI, model and project", async () => {
    const h = linked();
    expect(await h.live.boundStart(LINK, A, { action: "start", cli: "agy", projectPath: "/proj", ask: "" })).toEqual({ refused: "invalid-selection" });
    expect(await h.live.boundStart(LINK, A, { action: "start", cli: "claude", model: "nope", projectPath: "/proj", ask: "" })).toEqual({ refused: "invalid-selection" });
    expect(await h.live.boundStart(LINK, A, { action: "start", cli: "claude", projectPath: "/elsewhere", ask: "" })).toEqual({ refused: "invalid-selection" });
    expect(await h.live.boundStart({ ...LINK, generation: "g0" }, A, { action: "start", cli: "claude", projectPath: "/proj", ask: "" })).toEqual({ refused: "stale-generation" });
    expect(h.reqs).toEqual([]);
  });

  it("starts in the chat holding the link (its opening line Discord's), else detached; one per CLI", async () => {
    const h = linked();
    expect(await h.live.boundStart(LINK, A, { action: "start", cli: "claude", model: "opus", projectPath: "/proj", ask: "fix it" })).toEqual({ ok: true });
    expect(h.reqs[0]).toMatchObject({ cli: "claude", model: "opus", prompt: "fix it" });
    expect(h.events[0]!.e).toMatchObject({ type: "started", mountId: "m1" });
    expect(h.live.sessionOf(A, "claude")?.sessionId).toBe("s1");
    // The opening line is Discord's: its pickup doesn't reach the desk as `consumed`.
    h.cbs[0]!.onConsumed?.(1);
    expect(h.types()).not.toContain("consumed");
    expect(await h.live.boundStart(LINK, A, { action: "start", cli: "claude", projectPath: "/proj", ask: "" })).toEqual({ refused: "busy" });
    expect(await h.live.boundStart(LINK, A, { action: "start", cli: "codex", projectPath: "/scratch", ask: "" })).toEqual({ refused: "busy" }); // another project
    // No chat holds it: detached under the binding, lazily (no opening turn), and its thread hears it.
    const d = linked();
    expect(await d.live.boundStart(LINK, undefined, { action: "start", cli: "codex", projectPath: "", ask: "" })).toEqual({ ok: true });
    expect(d.events[0]!.e).toMatchObject({ type: "started", mountId: "", waiting: true, scratch: true });
    expect(d.rendered.map(({ event }) => event)).toEqual([{ type: "started", cli: "codex", project: "Bean's scratch workspace" }]); // no typing while it waits
    expect(d.live.attachBound(A).sessions.map((s) => s.sessionId)).toEqual(["s1"]);
  });

  it("a resume reopens the session the linked chat last ran, lazily; nothing ended = no-record", async () => {
    const runs: Record<string, ResumableRun> = {
      "11111111-1111-4111-8111-111111111111": { run: { surface: "desktop", cli: "claude", sessionId: "11111111-1111-4111-8111-111111111111", projectPath: "/proj", instruction: "go" } },
    };
    const h = linked({ findResumable: (id) => runs[id] ?? { refusal: "no" } });
    expect(await h.live.boundStart(LINK, A, { action: "resume" })).toEqual({ refused: "no-record" });
    await h.live.start(A, { agent: "claude", projectPath: "/proj", ask: "go" });
    h.cbs[0]!.onSessionId?.("11111111-1111-4111-8111-111111111111");
    expect(await h.live.boundStart(LINK, A, { action: "resume" })).toEqual({ refused: "no-record" }); // still running
    h.cbs[0]!.onExit();
    expect(await h.live.boundStart(LINK, A, { action: "resume" })).toEqual({ ok: true });
    expect(h.reqs.at(-1)).toMatchObject({ cli: "claude", resume: "11111111-1111-4111-8111-111111111111", prompt: "" });
    expect(await h.live.boundStart({ ...LINK, generation: "g0" }, A, { action: "resume" })).toEqual({ refused: "stale-generation" });
  });

  it("a Continue live card's resume reopens exactly the session it names — any surface — never the last ended one", async () => {
    const CARD = "22222222-2222-4222-8222-222222222222";
    const asked: string[] = [];
    const reqs: LiveSessionRequest[] = [];
    const exits: Array<() => void> = [];
    const live = createLiveTasks({
      dir: tmp(), enabledClis: () => ["claude"], cliModels: () => [], projectAllowed: async () => true, newId: () => "x1", send: () => {},
      boundOf: () => LINK, bindingActive: () => true,
      findResumable: () => ({ refusal: "desktop only" }),
      findRun: (id) => { asked.push(id); return { run: { surface: "discord", cli: "claude", sessionId: id, projectPath: "/proj", instruction: "go" } }; },
      engine: (req, c) => { reqs.push(req); exits.push(() => c.onExit()); return { pid: undefined, send: () => true, interrupt: () => true, stop: () => {} }; },
    });
    expect(await live.boundStart(LINK, A, { action: "resume", cliId: CARD })).toEqual({ ok: true });
    expect(asked).toEqual([CARD]);
    expect(reqs.at(-1)).toMatchObject({ resume: CARD, prompt: "" });
    // That bot-recorded run ends; a later `/continue` (no card id) finds it through the same lookup.
    exits[0]!();
    expect(await live.boundStart(LINK, A, { action: "resume" })).toEqual({ ok: true });
    expect(asked).toEqual([CARD, CARD]);
  });
});

describe("agent-mode Continue links without moving the session (#1587)", () => {
  const LINK: LiveBinding = { desktopId: "chat-1", generation: "g1" };
  const ID = "11111111-1111-4111-8111-111111111111";
  const linked = () => harness({ bound: new Map([["chat-1", LINK]]), active: new Set(["chat-1/g1"]) });

  it("cliIdOf names the chat's open session of that CLI once reported; nothing is stopped", async () => {
    const h = linked();
    await h.live.start(A, { agent: "claude", projectPath: "/proj", ask: "go" });
    expect(h.live.cliIdOf("chat-1", "claude")).toBeUndefined(); // not reported yet
    h.cbs[0]!.onSessionId!(ID);
    expect(h.live.cliIdOf("chat-1", "claude")).toBe(ID);
    expect(h.live.cliIdOf("chat-1", "codex")).toBeUndefined();
    expect(h.live.cliIdOf("chat-2", "claude")).toBeUndefined();
    expect(h.stops()).toBe(0);
  });

  it("unlinkedReceipt: the binding's last ended session, only while none of the chat's sessions runs", async () => {
    const h = linked();
    expect(h.live.unlinkedReceipt(LINK)).toBeUndefined(); // nothing ran
    await h.live.start(A, { agent: "claude", projectPath: "/proj", ask: "go" });
    h.cbs[0]!.onSessionId!(ID);
    h.cbs[0]!.onExit();
    expect(h.live.unlinkedReceipt(LINK)).toBe(ID);
    expect(h.live.unlinkedReceipt({ ...LINK, generation: "g0" })).toBeUndefined(); // another link's
    await h.live.start(A, { agent: "codex", projectPath: "/proj", ask: "again" });
    expect(h.live.unlinkedReceipt(LINK)).toBeUndefined(); // a held session runs
    h.live.releaseMount("m1"); // detached under the binding: still running
    expect(h.live.unlinkedReceipt(LINK)).toBeUndefined();
  });
});

describe("sessions belong to the chat (#1943)", () => {
  // The same chat in a second window.
  const OTHER = { ...A, clientId: 9, mountId: "m9" };

  it("shows each session from the start's first moment, then each state it goes through", async () => {
    let allow!: (ok: boolean) => void;
    const seen: string[] = [];
    const h = harness({
      allowed: () => new Promise((r) => { allow = r; }),
      onChange: (c) => { seen.push(`${c}:${h.live.liveOf(c).map((l) => l.state).join()}`); },
    });
    const starting = h.live.start(A, { agent: "claude", projectPath: "/proj", ask: "go", model: "opus" });
    expect(h.live.liveOf("chat-1")).toEqual([{ agent: "claude", sessionId: "s1", state: "starting", turns: 0, model: "opus", mountId: A.mountId }]); // no project before the check
    expect(h.live.openIn("chat-1")).toMatchObject([{ sessionId: "s1", started: false }]);
    expect(h.live.attachBound(A)).toEqual({ sessions: [] });
    expect(h.live.send(OTHER, "s1", "hi")).toEqual({ error: "Claude Code is still starting. Try again in a moment." });
    expect(h.live.liveOf("chat-2")).toEqual([]);
    allow(true);
    expect(await starting).toMatchObject({ sessionId: "s1" });
    expect(h.live.liveOf("chat-1")).toMatchObject([{ project: "/proj" }]);
    h.cbs[0]!.onConsumed?.(1);
    h.cbs[0]!.onTurnComplete({ result: "done" });
    expect(h.live.liveOf("chat-1")).toMatchObject([{ state: "open", turns: 1 }]);
    h.live.send(A, "s1", "more");
    expect(h.live.interrupt(A, "s1", 1)).toBe(true);
    expect(h.live.liveOf("chat-1")).toMatchObject([{ state: "stopping" }]);
    h.cbs[0]!.onConsumed?.(1);
    h.cbs[0]!.onTurnComplete({ result: "", interrupted: true });
    h.live.stop(A, "s1");
    h.cbs[0]!.onExit();
    expect(seen.filter((x, i) => x !== seen[i - 1])).toEqual(["starting", "busy", "open", "busy", "stopping", "open", "stopping", ""].map((x) => `chat-1:${x}`));
  });

  it("a start that is refused leaves none; scratch goes by no path", async () => {
    const h = harness();
    await h.live.start(A, { agent: "claude", projectPath: "/elsewhere", ask: "go" });
    expect(h.live.liveOf("chat-1")).toEqual([]);
    await h.live.start(A, { agent: "claude", projectPath: "", ask: "go" });
    expect(h.live.liveOf("chat-1")).toMatchObject([{ project: "" }]);
  });

  it("another window of the chat drives them; the one that holds them hears it, and once it leaves another takes them (#1951)", async () => {
    const h = harness();
    await h.live.start(A, { agent: "claude", projectPath: "/proj", ask: "go" });
    expect(h.live.send(OTHER, "s1", "from here")).toEqual(SENT);
    h.cbs[0]!.onOutput("working…");
    expect(h.events.at(-1)!.e.mountId).toBe("m1");
    expect(h.live.attachBound(OTHER).sessions).toMatchObject([{ sessionId: "s1", elsewhere: true }]);
    expect(h.live.attachBound(A).sessions[0]).not.toHaveProperty("elsewhere");
    h.live.releaseMount("m9");
    expect(h.stops()).toBe(0);
    h.live.releaseMount("m1");
    expect(h.stops()).toBe(0);
    expect(h.live.attachBound(B)).toEqual({ sessions: [] });
    expect(h.live.attachBound(OTHER).sessions[0]).not.toHaveProperty("elsewhere");
    h.cbs[0]!.onOutput("more…");
    expect(h.events.at(-1)!.e.mountId).toBe(OTHER.mountId);
  });

  it("an off-the-record chat's end stops every one, whichever window holds it, a linked one too", async () => {
    const h = harness({ bound: new Map([["chat-1", { desktopId: "chat-1", generation: "g1" }]]) });
    await h.live.start(A, { agent: "claude", projectPath: "/proj", ask: "go" });
    await h.live.start(OTHER, { agent: "codex", projectPath: "/proj", ask: "go" });
    await h.live.start(B, { agent: "codex", projectPath: "/proj", ask: "go" });
    h.live.stopChat("chat-1");
    expect(h.stops()).toBe(2);
    expect(h.live.liveOf("chat-1").map((l) => l.state)).toEqual(["stopping", "stopping"]);
    expect(h.live.liveOf("chat-2")).toMatchObject([{ state: "busy" }]);
  });

  it("names the one Discord steers, only under the chat's link", async () => {
    const LINK: LiveBinding = { desktopId: "chat-1", generation: "g1" };
    const h = harness({ bound: new Map([["chat-1", LINK]]), active: new Set(["chat-1/g1"]) });
    await h.live.start(A, { agent: "claude", projectPath: "/proj", ask: "go" });
    await h.live.start(A, { agent: "codex", projectPath: "/proj", ask: "go" });
    h.live.selectBound(A, "s2", "g1");
    expect(h.live.liveOf("chat-1", LINK).map((l) => l.steersDiscord)).toEqual([undefined, true]);
    expect(h.live.liveOf("chat-1").map((l) => l.steersDiscord)).toEqual([undefined, undefined]);
  });
});
