import { chmodSync, lstatSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { connect, createServer, type Socket } from "node:net";
import { PassThrough, Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAttachments, MAX_REMOTE_SHELLS } from "../src/attachments.js";
import { argsOk, buildHandshake, CONTRACT_VERSION, guard, type Bridge } from "../src/contract.js";
import type { HostHandlers } from "../src/host.js";
import { attachStdio, pairedBridge, sshCommand } from "../src/attach-stdio.js";
import { boundAttempts, createRemoteListener, decodeNoteImage, encodeFrame, frameReader, HANDSHAKE_TIMEOUT_MS, listenRemote, MAX_FRAME_BYTES, MAX_OUTBOX_BYTES, MAX_PRE_ATTACH, NOT_HELD, NOTE_IMAGE_B64_MAX, REMOTE_OPS, requestUpdate, serveConnection, type RemoteDeps } from "../src/remote.js";
import type { StepAttemptView } from "../src/routines.js";
import type { CoreUpdateResult } from "../src/core-update.js";
import { buildDeleteSkillHandler, buildListSkillsHandler, buildSaveSkillHandler } from "../src/handlers.js";
import { buildDestinationHandlers } from "../src/destinations.js";
import { deleteSkill, saveSkill } from "@bean/core";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

const SHELL = "3f1c2b4a-5d6e-4f70-8a9b-0c1d2e3f4a5b";
const SAID = { chatId: "5e6f7a8b-9c0d-4e1f-8a2b-3c4d5e6f7a8b", mountId: "m1", clientMsgId: "6f7a8b9c-0d1e-4f2a-9b3c-4d5e6f7a8b9c", message: "hi", source: "typed" };
const OTHER = "4e2d3c5b-6e7f-4a81-9b0c-1d2e3f4a5b6c";

describe("frames", () => {
  it("splits a stream into frames across any chunking", () => {
    const got: unknown[] = [];
    const read = frameReader((m) => got.push(m), () => { throw new Error("no error expected"); });
    const bytes = Buffer.concat([encodeFrame({ a: 1 })!, encodeFrame("two")!, encodeFrame([3])!]);
    for (const b of bytes) read(Buffer.from([b]));
    read(Buffer.concat([encodeFrame(4)!, encodeFrame(null)!]));
    expect(got).toEqual([{ a: 1 }, "two", [3], 4, null]);
  });

  it("refuses an oversized frame on its header, before buffering the body", () => {
    const onFrame = vi.fn();
    const onError = vi.fn();
    const read = frameReader(onFrame, onError);
    const head = Buffer.alloc(4);
    head.writeUInt32BE(MAX_FRAME_BYTES + 1);
    read(head);
    expect(onError).toHaveBeenCalledWith(expect.stringMatching(/over the .* cap/));
    read(encodeFrame({ later: true })!); // dead after a failure
    expect(onFrame).not.toHaveBeenCalled();
    expect(encodeFrame("x".repeat(MAX_FRAME_BYTES))).toBeUndefined();
  });

  it("refuses a malformed body", () => {
    const onError = vi.fn();
    const body = Buffer.from("{nope");
    const head = Buffer.alloc(4);
    head.writeUInt32BE(body.length);
    frameReader(() => {}, onError)(Buffer.concat([head, body]));
    expect(onError).toHaveBeenCalledWith("malformed frame");
  });
});

// A shell on the other end of `bean-core attach`: frames in through the bridge's stdin, out of its stdout.
function shellOverBridge(path: string, preface?: Bridge) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const frames: Record<string, unknown>[] = [];
  const waiters: (() => void)[] = [];
  stdout.on("data", frameReader((m) => {
    frames.push(m as Record<string, unknown>);
    for (const w of waiters.splice(0)) w();
  }, (why) => { throw new Error(why); }));
  const closed = attachStdio(path, stdin, stdout, preface);
  const next = async (pred: (m: Record<string, unknown>) => boolean): Promise<Record<string, unknown>> => {
    for (;;) {
      const i = frames.findIndex(pred);
      if (i >= 0) return frames.splice(i, 1)[0]!;
      await new Promise<void>((r) => waiters.push(r));
    }
  };
  let id = 0;
  return {
    send: (m: unknown) => stdin.write(encodeFrame(m)!),
    write: (bytes: Buffer) => stdin.write(bytes),
    next,
    call: async (op: string, ...args: unknown[]) => {
      const n = ++id;
      stdin.write(encodeFrame({ type: "call", id: n, op, args })!);
      return next((m) => m.type === "result" && m.id === n);
    },
    end: () => stdin.end(),
    closed,
  };
}

describe("routinesAttempts over the wire (#1534)", () => {
  const row = (i: number, output: string, extra: Partial<StepAttemptView> = {}): StepAttemptView =>
    ({ stepIndex: i, round: 0, kind: "delegate", ok: true, output, ...extra });
  const size = (v: unknown): number => Buffer.byteLength(JSON.stringify(v), "utf8");

  it("leaves a list under the budget untouched", () => {
    const list = [row(0, "short"), row(1, "also short")];
    expect(boundAttempts(list, 4096)).toBe(list);
  });

  it("cuts only outputs, largest first, to their tails — every row, todoId and resume kept", () => {
    const big = `${"a".repeat(20_000)}THE-END`;
    const list = [row(0, "keep me", { todoId: "t-0" }), row(1, big, { todoId: "t-1", resume: "claude --resume abc" }), row(2, "é".repeat(9_000), { stepId: "s" })];
    const out = boundAttempts(list, 16_000);
    expect(size(out) + 1024).toBeLessThanOrEqual(16_000);
    expect(out.map((a) => [a.stepIndex, a.todoId, a.resume, a.stepId])).toEqual(list.map((a) => [a.stepIndex, a.todoId, a.resume, a.stepId]));
    expect(out[0]).toEqual(list[0]); // the small one isn't touched
    expect(out[1]).toMatchObject({ truncated: true, output: expect.stringMatching(/THE-END$/) });
    expect(out[1]!.output.length).toBeLessThan(big.length);
  });

  it("the real 12 MiB cap: a run past the frame cap still answers, under MAX_FRAME_BYTES", () => {
    const list = [row(0, "x".repeat(10 * 1024 * 1024), { todoId: "t" }), row(1, "y".repeat(10 * 1024 * 1024))];
    const out = boundAttempts(list);
    expect(encodeFrame({ type: "result", id: "x".repeat(64), ok: true, value: out })).toBeDefined();
    expect(out.every((a) => a.truncated)).toBe(true);
    expect(out[0]!.todoId).toBe("t");
  });

  it("rows alone over the budget fail with a reason", () => {
    const list = Array.from({ length: 50 }, (_, i) => row(i, "z", { verdict: "v".repeat(200) }));
    expect(() => boundAttempts(list, 4096)).toThrow(/too many steps/);
  });

  it("the op bounds the handler's list", async () => {
    const h = { routines: { attempts: () => [row(0, "q".repeat(13 * 1024 * 1024))] } } as unknown as HostHandlers;
    const value = await REMOTE_OPS.routinesAttempts!.run({ handlers: h } as RemoteDeps, "c" as never, "run-1") as StepAttemptView[];
    expect(value[0]!.truncated).toBe(true);
  });
});

describe("Sprouts authoring over a remote attach (#1535)", () => {
  const legacy = "/gone/legacy-repo";
  const saved = { name: "nightly", enabled: true, cron: "0 1 * * *", sinks: {}, steps: [
    { kind: "delegate", project: legacy, instruction: "go" }, { kind: "command", command: "ls" },
  ] };
  const stub = (dir: string) => {
    const save = vi.fn(async () => {});
    const build = vi.fn(async () => {});
    const previewWatch = vi.fn(async () => []);
    const h = {
      listProjects: async () => [{ name: "app", path: "/registered/app" }],
      routines: { list: async () => [saved], save, build, previewWatch },
    } as unknown as HostHandlers;
    const run = async (op: string, ...args: unknown[]): Promise<unknown> => {
      const remote = REMOTE_OPS[op]!;
      if (!remote.args.every((g, i) => g(args[i]))) throw new Error(`Malformed arguments for ${op}.`);
      return remote.run({ handlers: h } as RemoteDeps, "c" as never, ...args);
    };
    return { run, save, build, previewWatch, dir };
  };
  const step = (project?: string, kind = "delegate") => (kind === "command" ? { kind, command: "ls", ...(project !== undefined ? { project } : {}) }
    : { kind, instruction: "go", ...(project !== undefined ? { project } : {}) });

  it("routinesSave checks a new or changed step folder on the core; an unchanged legacy path, Scratch and a registered project pass", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bean-remote-step-"));
    const t = stub(dir);
    const routine = (...steps: object[]) => ({ ...saved, steps });
    await t.run("routinesSave", routine(step(legacy), step(), step(""), step("/registered/app", "command"), step(dir)));
    expect(t.save).toHaveBeenCalledTimes(1);
    for (const bad of ["/no/such/dir", "relative/dir"]) {
      await expect(t.run("routinesSave", routine(step(bad, "command")))).rejects.toThrow(/No folder at/);
    }
    // Another sprout doesn't inherit nightly's legacy folder, nor does another step of nightly's.
    await expect(t.run("routinesSave", { ...routine(step(legacy)), name: "other" })).rejects.toThrow(/No folder at/);
    await expect(t.run("routinesSave", routine(step(), step(legacy, "command")))).rejects.toThrow(/No folder at/);
    // A chat step's stray project isn't a folder anything runs in.
    await t.run("routinesSave", routine({ kind: "chat", instruction: "hi", project: "/no/such/dir" }));
    expect(t.save).toHaveBeenCalledTimes(2);
    await expect(t.run("routinesSave", { ...saved, steps: "x" })).rejects.toThrow(/Malformed/);
    rmSync(dir, { recursive: true, force: true });
  });

  it("routinesBuild validates its steps and folders, and refuses an unknown sourceKind at the guard", async () => {
    const t = stub("");
    const brief = (over: object = {}) => ({ name: "watcher", trigger: "watch", source: "PRs", sourceKind: "command", steps: [step()], sinks: {}, missing: [], ...over });
    await t.run("routinesBuild", brief());
    expect(t.build).toHaveBeenCalledTimes(1);
    await expect(t.run("routinesBuild", brief({ steps: [step("/no/such/dir")] }))).rejects.toThrow(/No folder at/);
    await expect(t.run("routinesBuild", brief({ steps: [{ kind: "delegate" }] }))).rejects.toThrow(/step 1/);
    await expect(t.run("routinesBuild", brief({ sourceKind: "shell" }))).rejects.toThrow(/Malformed/);
    // Notify-only drops its steps (briefToRoutine): hidden leftovers from "Run steps" aren't checked.
    await t.run("routinesBuild", brief({ notifyOnly: true, steps: [{ kind: "delegate" }, step("/no/such/dir")] }));
    expect(t.build).toHaveBeenCalledTimes(2);
  });

  it("routinesPreviewWatch validates the watch before it's polled", async () => {
    const t = stub("");
    await t.run("routinesPreviewWatch", { kind: "feed", url: "https://example.com/feed" });
    await expect(t.run("routinesPreviewWatch", { kind: "feed", url: "file:///etc/passwd" })).rejects.toThrow(/http\(s\) URL/);
    await expect(t.run("routinesPreviewWatch", { kind: "command", command: "  " })).rejects.toThrow(/command to run/);
    await expect(t.run("routinesPreviewWatch", { kind: "command", command: "ls", everyMinutes: 0.5 })).rejects.toThrow(/whole number/);
    expect(t.previewWatch).toHaveBeenCalledTimes(1);
  });
});

describe("chat bot Start/Stop over a remote attach (#1538)", () => {
  it("passes a bot through to the handler and refuses anything else at the guard", async () => {
    const chatopsStart = vi.fn(async () => {});
    const chatopsStop = vi.fn(async () => {});
    const h = { chatopsStart, chatopsStop } as unknown as HostHandlers;
    for (const [op, fn] of [["chatopsStart", chatopsStart], ["chatopsStop", chatopsStop]] as const) {
      const remote = REMOTE_OPS[op]!;
      for (const bad of [["slack"], [1], []]) expect(remote.args.length === bad.length && remote.args.every((g, i) => g(bad[i])), JSON.stringify(bad)).toBe(false);
      expect(remote.args.every((g) => g("teams"))).toBe(true);
      await remote.run({ handlers: h } as RemoteDeps, "c" as never, "teams");
      expect(fn).toHaveBeenCalledWith("teams");
    }
  });
});

describe("chat history, model preferences over a remote attach (#1539)", () => {
  const ok = (op: string, ...args: unknown[]): boolean =>
    REMOTE_OPS[op]!.args.length === args.length && REMOTE_OPS[op]!.args.every((g, i) => g(args[i]));
  const run = async (h: HostHandlers, op: string, ...args: unknown[]): Promise<unknown> => {
    if (!ok(op, ...args)) throw new Error(`Malformed arguments for ${op}.`);
    return REMOTE_OPS[op]!.run({ handlers: h } as RemoteDeps, -1 as never, ...args);
  };

  it("the history sidebar goes through the host's chat-window check", async () => {
    const threads = { list: vi.fn(), search: vi.fn(), delete: vi.fn(), star: vi.fn(), rename: vi.fn(), group: vi.fn(), groupRename: vi.fn() };
    const history = vi.fn(() => threads);
    const h = { chat: { history } } as unknown as HostHandlers;
    await run(h, "chatThreadList");
    await run(h, "chatThreadGroup", ["t1"], null);
    await run(h, "chatThreadStar", "t1", true);
    expect(history).toHaveBeenCalledWith(-1);
    expect(threads.group).toHaveBeenCalledWith(["t1"], null);
    expect(ok("chatThreadGroup", ["t1"], 3)).toBe(false);
    expect(ok("chatThreadStar", "t1", "yes")).toBe(false);
  });

  it("model memory: bounded keys and values, and a remembered agent folder must be on the core", async () => {
    const root = mkdtempSync(join(tmpdir(), "bean-remote-mm-"));
    const modelMemory = { get: vi.fn(async () => "m"), set: vi.fn(async () => {}) };
    const h = { modelMemory, listProjects: async () => [{ name: "p", path: "/saved/elsewhere" }] } as unknown as HostHandlers;
    expect(await run(h, "getModelMemory", "fix")).toBe("m");
    await run(h, "setModelMemory", "live:model:claude", "opus");
    await run(h, "setModelMemory", "desktop:live:project:claude", root);
    await run(h, "setModelMemory", "desktop:live:project:claude", "/saved/elsewhere"); // registered: passes even if gone
    await run(h, "setModelMemory", "desktop:live:project:claude", "");
    expect(modelMemory.set).toHaveBeenCalledTimes(4);
    await expect(run(h, "setModelMemory", "desktop:live:project:claude", "/no/such/dir")).rejects.toThrow(/No folder/);
    await expect(run(h, "setModelMemory", "desktop:live:project:claude", "relative")).rejects.toThrow(/No folder/);
    await expect(run(h, "getModelMemory", "x".repeat(257))).rejects.toThrow(/malformed/);
    await expect(run(h, "setModelMemory", "", "m")).rejects.toThrow(/malformed/);
    await expect(run(h, "setModelMemory", "__proto__", "m")).rejects.toThrow(/malformed/);
    await expect(run(h, "setModelMemory", "fix", "m".repeat(4097))).rejects.toThrow(/too long/);
    expect(modelMemory.set).toHaveBeenCalledTimes(4);
    rmSync(root, { recursive: true, force: true });
  });
});

describe("Persona, memories and notes over a remote attach (#1541)", () => {
  const ok = (op: string, ...args: unknown[]): boolean => argsOk(REMOTE_OPS[op]!.args, args);
  const run = async (h: HostHandlers, op: string, ...args: unknown[]): Promise<unknown> => {
    if (!ok(op, ...args)) throw new Error(`Malformed arguments for ${op}.`);
    return REMOTE_OPS[op]!.run({ handlers: h } as RemoteDeps, -1 as never, ...args);
  };
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

  it("routes all 22 ops to the same handlers as the local IPC", async () => {
    const memory = Object.fromEntries(["list", "append", "update", "delete", "updateCategory", "renameCategory", "ownerIds", "batch",
      "undoBatch", "lastDream", "undoLastDream", "dreamDetails"].map((k) => [k, vi.fn(async () => k)]));
    const notes = Object.fromEntries(["list", "save", "archive", "restore", "purge", "star", "history", "saveImage", "image"]
      .map((k) => [k, vi.fn(async () => k)]));
    const persona = { get: vi.fn(), save: vi.fn(async () => {}) };
    const h = { memory, notes, persona } as unknown as HostHandlers;
    await run(h, "savePersona", { name: "Pip", tags: ["calm"] });
    expect(persona.save).toHaveBeenCalledWith({ name: "Pip", tags: ["calm"] });
    // Undo re-adds a deleted row with its optional fields: shape() lets them through untouched.
    const row = { id: "m1", text: "t", createdAt: "2026-01-01", kind: "fact", expiresAt: "2027-01-01", context: "c", evidence: ["e"] };
    await run(h, "appendMemories", [row]);
    expect(memory.append).toHaveBeenCalledWith([row]);
    await run(h, "updateMemory", "m1", "new");
    await run(h, "deleteMemories", ["m1"]);
    await run(h, "updateMemoryCategory", "m1", null);
    await run(h, "renameMemoryCategory", "a", "b");
    for (const k of ["listMemories", "memoryOwnerIds", "getMemoryBatch", "undoMemoryBatch", "getLastDream", "undoLastDream", "dreamDetails"]) await run(h, k);
    for (const fn of Object.values(memory)) expect(fn).toHaveBeenCalledTimes(1);
    const draft = { title: "T", body: "B", slug: "s1", expectedVersion: 3, source: "manual" };
    await run(h, "listNotes", { includeArchived: true });
    await run(h, "saveNote", draft);
    expect(notes.save).toHaveBeenCalledWith(draft, undefined, undefined, -1);
    await run(h, "archiveNote", "s1");
    await run(h, "restoreNote", "s1");
    await run(h, "purgeNote", "s1");
    await run(h, "starNote", "s1", true);
    await run(h, "noteHistory", "s1");
    await run(h, "noteImage", "id");
    await run(h, "saveNoteImage", PNG.toString("base64"));
    expect(notes.saveImage).toHaveBeenCalledWith(PNG);
    for (const fn of Object.values(notes)) expect(fn).toHaveBeenCalledTimes(1);
    expect(ok("savePersona", { name: "Pip" })).toBe(false);
    expect(ok("starNote", "s1", "yes")).toBe(false);
    expect(ok("saveNote", { ...draft, expectedVersion: "3" })).toBe(false);
    expect(ok("saveNoteImage", new Uint8Array(PNG))).toBe(false);
  });

  it("saveNoteImage takes only canonical padded base64 of 1..10 MiB, checked in one linear pass", () => {
    expect(decodeNoteImage(PNG.toString("base64"))).toEqual(PNG);
    const max = Buffer.alloc(10 * 1024 * 1024, 1);
    expect(NOTE_IMAGE_B64_MAX).toBe(13_981_016);
    expect(decodeNoteImage(max.toString("base64")).length).toBe(max.length);
    const bad = [
      "", "QQ", "QQ=", "QQ==QQ==", "QR==", "Q===", "QUJD\n", "QUJ-", "QUJ_", " QUJD", "QUJD=", "=QUJ",
      Buffer.alloc(10 * 1024 * 1024 + 1).toString("base64"), "A".repeat(NOTE_IMAGE_B64_MAX + 4),
    ];
    for (const s of bad) expect(() => decodeNoteImage(s), s.slice(0, 20)).toThrow(/canonical base64/);
    // A long run of near-valid input stays linear (no regex backtracking): well under a second.
    const t = Date.now();
    expect(() => decodeNoteImage(`${"A".repeat(NOTE_IMAGE_B64_MAX - 4)}A=A=`)).toThrow();
    expect(Date.now() - t).toBeLessThan(1000);
  });
});

describe("Skills, proposals and Settings destinations over a remote attach (#1537)", () => {
  const run = async (h: HostHandlers, op: string, ...args: unknown[]): Promise<unknown> => {
    const remote = REMOTE_OPS[op]!;
    if (!remote.args.every((g, i) => g(args[i]))) throw new Error(`Malformed arguments for ${op}.`);
    return remote.run({ handlers: h } as RemoteDeps, "c" as never, ...args);
  };

  it("saveSkill / deleteSkill: the user layer only — traversal refused, a built-in never deleted", async () => {
    const root = mkdtempSync(join(tmpdir(), "bean-remote-skills-"));
    const user = join(root, "user");
    const builtin = join(root, "builtin");
    mkdirSync(user);
    mkdirSync(builtin);
    writeFileSync(join(builtin, "fix.md"), "# Fix\n");
    const h = {
      saveSkill: buildSaveSkillHandler({ saveSkill, skillsDir: user, projectSkillsDir: builtin }),
      deleteSkill: buildDeleteSkillHandler({ deleteSkill, skillsDir: user }),
    } as unknown as HostHandlers;
    await run(h, "saveSkill", "mine", "# Mine\n");
    expect(readFileSync(join(user, "mine.md"), "utf8")).toContain("# Mine");
    for (const bad of ["../escape", "a/b", "..\\x"]) {
      await expect(run(h, "saveSkill", bad, "# x\n")).rejects.toThrow(/invalid skill name/);
      await expect(run(h, "deleteSkill", bad)).rejects.toThrow(/invalid skill name/);
    }
    expect(existsSync(join(root, "escape.md"))).toBe(false);
    await run(h, "deleteSkill", "fix");
    expect(existsSync(join(builtin, "fix.md"))).toBe(true);
    await run(h, "deleteSkill", "mine");
    expect(existsSync(join(user, "mine.md"))).toBe(false);
    await expect(run(h, "saveSkill", "mine")).rejects.toThrow(/Malformed/);
    await expect(run(h, "deleteSkill", 1)).rejects.toThrow(/Malformed/);
    rmSync(root, { recursive: true, force: true });
  });

  it("skillProposals*: ids pass through to the handlers, anything else is refused at the guard", async () => {
    const outcome = { ok: true };
    const skillProposals = { list: vi.fn(async () => ({ pending: [], applied: [] })), approve: vi.fn(async () => outcome), reject: vi.fn(async () => outcome), undo: vi.fn(async () => outcome) };
    const h = { skillProposals } as unknown as HostHandlers;
    expect(await run(h, "skillProposalsList")).toEqual({ pending: [], applied: [] });
    for (const [op, fn] of [["skillProposalsApprove", skillProposals.approve], ["skillProposalsReject", skillProposals.reject], ["skillProposalsUndo", skillProposals.undo]] as const) {
      expect(await run(h, op, "p1")).toBe(outcome);
      expect(fn).toHaveBeenCalledWith("p1");
      await expect(run(h, op, { id: "p1" })).rejects.toThrow(/Malformed/);
    }
  });

  it("destinations*: Retarget keeps (alias, surface, conversationId); the surface is checked; non-strings refused", async () => {
    const ok = { ok: true } as const;
    const setAlias = vi.fn(() => ok);
    const clearAlias = vi.fn(() => ok);
    const retargetAlias = vi.fn(() => ok);
    const destinations = buildDestinationHandlers({
      dbFile: "db", loadRoutines: async () => [], saveRoutine: async () => {}, owners: async () => [],
      listDestinations: () => [{ surface: "discord", conversationId: "c1", kind: "channel", alias: "ops", lastSeen: "" }] as never,
      destinationLabel: () => undefined, ambientSpeakers: () => [], setAlias, clearAlias, retargetAlias,
    });
    const h = { destinations } as unknown as HostHandlers;
    const key = { surface: "discord", conversationId: "c1" };
    await run(h, "destinationsRetarget", "ops", "discord", "c1");
    expect(retargetAlias).toHaveBeenCalledWith("db", "ops", key, expect.any(Function));
    await run(h, "destinationsName", "discord", "c1", "ops");
    expect(setAlias).toHaveBeenCalledWith("db", key, "ops", expect.any(Function));
    await run(h, "destinationsClear", "discord", "c1");
    expect(clearAlias).toHaveBeenCalledWith("db", key, expect.any(Function));
    expect(await run(h, "destinationsNameRaw", "discord", "c1", "ops")).toEqual({ ok: true, alias: "ops", sprouts: [] });
    // Swapped order: "ops" isn't a surface.
    await expect(run(h, "destinationsRetarget", "discord", "c1", "ops")).rejects.toThrow(/malformed destination/);
    await expect(run(h, "destinationsName", "slack", "c1", "ops")).rejects.toThrow(/malformed destination/);
    await expect(run(h, "destinationsClear", "discord", "")).rejects.toThrow(/malformed destination/);
    await expect(run(h, "destinationsName", "discord", "c1", 5)).rejects.toThrow(/Malformed/);
    await expect(run(h, "destinationsRetarget", "ops", "discord")).rejects.toThrow(/Malformed/);
    expect(retargetAlias).toHaveBeenCalledTimes(1);
  });
});

describe("remote attach over the unix socket", () => {
  let dir: string;
  let close: (() => void) | undefined;
  afterEach(() => {
    close?.();
    close = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  async function serve(extra: Partial<RemoteDeps> = {}) {
    dir = mkdtempSync(join(tmpdir(), "bean-remote-"));
    chmodSync(dir, 0o700);
    // A stand-in host: one chat per client, a turn that pushes an event before it answers.
    const mounts = new Map<string, number>();
    const getConfig = vi.fn(() => ({ openaiApiKey: "sk-secret", model: "m", apiKeySet: true }));
    const applyConfig = vi.fn(async () => {});
    const projectDir = mkdtempSync(join(tmpdir(), "bean-remote-proj-"));
    const listProjects = vi.fn(async () => [{ name: "old", path: "/gone/elsewhere" }]);
    const saveProjects = vi.fn(async () => {});
    let push: (mountId: string, kind: "delegate", payload: unknown) => void = () => {};
    const attachments = createAttachments({
      holder: (id) => mounts.get(id), clientOf: (id) => mounts.get(id),
      ofClient: (c) => [...mounts].filter(([, v]) => v === c).map(([k]) => k),
      expire: () => {}, release: (c) => { for (const [k, v] of mounts) if (v === c) mounts.delete(k); },
      mayView: () => true,
    });
    const send = attachments.push(() => {});
    push = send;
    const getModel = vi.fn(() => "gpt-test");
    const handlers = {
      chat: {
        attach: (c: number, m: string) => { mounts.set(m, c); },
        threadGet: (c: number, m: string, id: string) => {
          if (mounts.get(m) !== c) throw new Error("not your chat");
          return { id: id === "home" ? "home-id" : id, title: "Home" };
        },
      },
      rooms: {
        send: (c: number, req: { mountId: string }) => {
          if (mounts.get(req.mountId) !== c) throw new Error("not your chat");
          push(req.mountId, "delegate", { taskId: "t1", type: "started", mountId: req.mountId });
          return { state: "running" };
        },
      },
      getConfig,
      applyConfig,
      listProjects,
      saveProjects,
      getModel,
      listSkills: buildListSkillsHandler({
        projectSkillsDir: "/p", skillsDir: "/u",
        loadSkills: async () => [{ name: "fix", description: "", body: "" }, { name: "intro", description: "", body: "", hidden: true }],
        loadRoutines: async () => [{ name: "nightly", enabled: true, cron: "0 1 * * *", steps: [
          { kind: "delegate", skill: "fix", instruction: "go" }, { kind: "chat", skill: "intro", instruction: "hi" },
        ], sinks: {} }],
      }),
    } as unknown as HostHandlers;
    const server = await listenRemote(dir, { handshake: buildHandshake("1.0.0", "linux", []), attachments, handlers, ...extra });
    close = server.close;
    return { path: server.path, getConfig, applyConfig, saveProjects, projectDir, getModel, attachments, server, push: send };
  }

  const attachAs = async (path: string, shellId: string, more: object = {}, preface?: Bridge) => {
    const shell = shellOverBridge(path, preface);
    shell.send({ type: "attach", shellId, contract: CONTRACT_VERSION, ...more });
    return { shell, hello: await shell.next((m) => m.type === "attached" || m.type === "error") };
  };
  const nth = (n: number): string => `5c000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

  it("ten shells are attached at once, an older app's takeover fields change nothing, and an 11th is told the limit (#1972)", async () => {
    const { path, attachments } = await serve();
    const all = [];
    for (let i = 0; i < MAX_REMOTE_SHELLS; i++) all.push(await attachAs(path, nth(i), [{}, { ifFree: true }, { ifFree: false, takeoverGeneration: 1 }, { ifFree: "yes" }][i % 4]));
    expect(all.map((s) => s.hello.type)).toEqual(all.map(() => "attached"));
    const refused = await attachAs(path, OTHER, { ifFree: false, takeoverGeneration: all[0]!.hello.generation });
    expect(refused.hello).toEqual({ type: "error", code: "shell_limit", message: "10 devices are already connected." });
    await refused.shell.closed;
    attachments.event("threads", { kind: "refresh" });
    for (const { shell } of all) {
      expect(await shell.next((m) => m.type === "event")).toMatchObject({ kind: "threads" });
      expect(await shell.call("getModel")).toMatchObject({ ok: true }); // nobody was displaced
    }
    // The same install again: its old socket closes, with no word about why.
    const again = await attachAs(path, nth(0));
    expect(again.hello.clientId).toBe(all[0]!.hello.clientId);
    await all[0]!.shell.closed;
    expect(await again.shell.call("getModel")).toMatchObject({ ok: true });
    // One leaves without a word: its place is free as its socket closes, not a heartbeat later.
    all[1]!.shell.end();
    await all[1]!.shell.closed;
    await vi.waitFor(async () => expect((await attachAs(path, OTHER)).hello.type).toBe("attached"));
  });

  it("a socket that closes starts its own shell's grace at once; one that was replaced starts none (#1972)", async () => {
    const { path, attachments } = await serve();
    const a1 = await attachAs(path, SHELL);
    const b = await attachAs(path, OTHER);
    await a1.shell.call("chatAttach", "m1");
    await b.shell.call("chatAttach", "m2");
    const a2 = await attachAs(path, SHELL);
    await a1.shell.closed;
    expect([attachments.connected("m1"), attachments.connected("m2")]).toEqual([true, true]);
    a2.shell.end();
    await vi.waitFor(() => expect(attachments.connected("m1")).toBe(false));
    expect(attachments.connected("m2")).toBe(true);
    expect(await b.shell.call("getModel")).toMatchObject({ ok: true });
  });

  it("a call id is a whole number, and one still running can't be used again (#1972)", async () => {
    const { path, getModel } = await serve();
    for (const id of ["1", 1.5, 2 ** 53, null]) {
      const { shell } = await attachAs(path, SHELL);
      shell.send({ type: "call", id, op: "getModel", args: [] });
      expect(await shell.next((m) => m.type === "error")).toMatchObject({ message: "malformed call id" });
      await shell.closed;
    }
    expect(getModel).not.toHaveBeenCalled();
    getModel.mockReturnValue(new Promise(() => {}) as never);
    const { shell } = await attachAs(path, SHELL);
    for (let i = 0; i < 2; i++) shell.send({ type: "call", id: 7, op: "getModel", args: [] });
    expect(await shell.next((m) => m.type === "error")).toMatchObject({ message: "malformed call id" });
    await shell.closed;
    expect(getModel).toHaveBeenCalledTimes(1);
  });

  it("takes nobody in and runs nothing while the scheduler lease isn't held (#1972)", async () => {
    let held = true;
    const { path, getModel } = await serve({ held: () => held });
    const { shell } = await attachAs(path, SHELL);
    held = false;
    expect(await shell.call("getModel")).toMatchObject({ ok: false, error: expect.stringMatching(/Another Bean/) });
    expect(getModel).not.toHaveBeenCalled();
    expect((await attachAs(path, OTHER)).hello).toMatchObject({ type: "error", message: expect.stringMatching(/Another Bean/) });
    held = true; // renewed
    expect(await shell.call("getModel")).toMatchObject({ ok: true });
  });

  const raw = async (path: string) => {
    const sock = connect(path);
    let over = false;
    const closed = new Promise<void>((r) => { sock.once("close", () => { over = true; r(); }); });
    sock.on("error", () => {});
    sock.resume();
    await new Promise<void>((r) => { sock.once("connect", r); sock.once("close", () => r()); });
    return { sock, closed, over: () => over };
  };

  it("connections that don't attach are few and dropped after a while; an update that takes long isn't (#1972)", async () => {
    let answer = (_r: CoreUpdateResult): void => {};
    const { path } = await serve({ update: () => new Promise((r) => { answer = r; }), updateStatus: vi.fn() });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const updating = requestUpdate(path, false);
      const { shell } = await attachAs(path, SHELL);
      const idle = [];
      for (let i = 0; i < MAX_PRE_ATTACH; i++) idle.push(await raw(path));
      await (await raw(path)).closed; // one too many
      expect(idle.some((s) => s.over())).toBe(false);
      shell.send({ type: "heartbeat", acks: {} });
      expect(await shell.call("getModel")).toMatchObject({ ok: true });
      vi.advanceTimersByTime(HANDSHAKE_TIMEOUT_MS - 1);
      shell.send({ type: "heartbeat", acks: {} });
      expect(await shell.call("getModel")).toMatchObject({ ok: true });
      vi.advanceTimersByTime(1);
      await Promise.all(idle.map((s) => s.closed));
      expect(await shell.call("getModel")).toMatchObject({ ok: true });
      answer({ status: "up-to-date", version: "1.0.0" });
      expect(await updating).toEqual({ status: "up-to-date", version: "1.0.0" });
      expect((await attachAs(path, OTHER)).hello.type).toBe("attached"); // room again
    } finally { vi.useRealTimers(); }
  });

  it("a heartbeat says what is on screen (#1975); a malformed one keeps the connection", async () => {
    const { path, attachments } = await serve();
    const { shell } = await attachAs(path, SHELL);
    const chat = "c0000000-0000-4000-8000-000000000001";
    shell.send({ type: "heartbeat", acks: {}, idleS: 10, foreground: true, activeChatId: chat });
    await shell.call("getModel");
    expect(attachments.isViewingChat(chat)).toBe(true);
    shell.send({ type: "heartbeat", acks: {}, idleS: "10", foreground: true, activeChatId: chat });
    expect(await shell.call("getModel")).toMatchObject({ ok: true });
    expect(attachments.isViewingChat(chat)).toBe(false);
  });

  it("close drops every connection, attached or not, once, and leaves a successor's socket alone (#1972)", async () => {
    const { path, attachments, server } = await serve();
    const { shell } = await attachAs(path, SHELL);
    await shell.call("chatAttach", "m1");
    const idle = await raw(path);
    server.close();
    expect(attachments.connected("m1")).toBe(false); // at once
    expect(existsSync(path)).toBe(false);
    await Promise.all([shell.closed, idle.closed]);
    const next = await listenRemote(dir, { handshake: buildHandshake("1", "linux", []), attachments, handlers: {} as never });
    server.close();
    expect(lstatSync(path).isSocket()).toBe(true);
    next.close();
  });

  it("replaces a dead core's socket only while it holds the lease, and never what isn't one (#1972)", async () => {
    dir = mkdtempSync(join(tmpdir(), "bean-remote-"));
    const path = join(dir, "core.sock");
    spawnSync(process.execPath, ["-e", `require("net").createServer().listen(${JSON.stringify(path)}, () => process.kill(process.pid, "SIGKILL"))`]);
    const was = lstatSync(path).ino;
    const listen = (held: boolean) => listenRemote(dir, { handshake: buildHandshake("1", "linux", []), attachments: {} as never, handlers: {} as never, held: () => held });
    await expect(listen(false)).rejects.toThrow();
    expect(lstatSync(path).ino).toBe(was);
    (await listen(true)).close();
    expect(existsSync(path)).toBe(false);
    writeFileSync(path, "mine");
    await expect(listen(true)).rejects.toThrow(/not a socket/);
    expect(readFileSync(path, "utf8")).toBe("mine");
  });

  it("the listener opens once the lease is held, waits for a departing core's socket, and closes for good (#1972)", async () => {
    dir = mkdtempSync(join(tmpdir(), "bean-remote-"));
    const path = join(dir, "core.sock");
    let held = false;
    const onError = vi.fn();
    const make = () => createRemoteListener({
      held: () => held, onError, retryMs: 5,
      listen: () => listenRemote(dir, { handshake: buildHandshake("1", "linux", []), attachments: {} as never, handlers: {} as never, held: () => held }),
    });
    const departing = createServer();
    await new Promise<void>((r) => departing.listen(path, r));
    held = true;
    const mine = make();
    await mine.open();
    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
    expect(onError.mock.calls[0]![0]).toMatchObject({ message: expect.stringMatching(/already serving/) });
    departing.close();
    await vi.waitFor(() => expect(existsSync(path)).toBe(true));
    expect((await attachAs(path, "nope")).hello).toMatchObject({ type: "error" });
    expect(onError).toHaveBeenCalledTimes(1); // said once
    mine.close();
    expect(existsSync(path)).toBe(false);
    await mine.open();
    expect(existsSync(path)).toBe(false);
    // Lost while it was opening: nothing stays open.
    const late = make();
    const opening = late.open();
    late.close();
    await opening;
    expect(existsSync(path)).toBe(false);
  });

  // #1531: `attach.features` — checked before the attach, replaced on every one.
  it("attach features: validated before the attach, replaced on every reattach", async () => {
    const { path, attachments } = await serve();
    const a1 = shellOverBridge(path);
    a1.send({ type: "attach", shellId: SHELL, contract: CONTRACT_VERSION, features: ["routineDrafts", "teleport", "routineDrafts"] });
    const hello = await a1.next((m) => m.type === "attached");
    const client = hello.clientId as number;
    expect(attachments.hasFeature(client, "routineDrafts")).toBe(true);
    expect(attachments.hasFeature(client, "noteLink")).toBe(false);
    for (const bad of ["routineDrafts", [""], ["x".repeat(65)], Array.from({ length: 33 }, (_, i) => `f${i}`), [7]]) {
      const x = shellOverBridge(path);
      x.send({ type: "attach", shellId: OTHER, contract: CONTRACT_VERSION, features: bad });
      expect(await x.next((m) => m.type === "error")).toMatchObject({ message: "malformed features" });
      await x.closed;
    }
    // The same install upgraded, then downgraded: each attach's own list wins.
    const a2 = shellOverBridge(path);
    a2.send({ type: "attach", shellId: SHELL, contract: CONTRACT_VERSION, ifFree: true, features: ["noteLink"] });
    expect((await a2.next((m) => m.type === "attached")).clientId).toBe(client);
    await a1.closed;
    expect(attachments.hasFeature(client, "routineDrafts")).toBe(false);
    expect(attachments.hasFeature(client, "noteLink")).toBe(true);
    const a3 = shellOverBridge(path);
    a3.send({ type: "attach", shellId: SHELL, contract: CONTRACT_VERSION, ifFree: true });
    await a3.next((m) => m.type === "attached");
    await a2.closed;
    expect(attachments.hasFeature(client, "noteLink")).toBe(false);
    a3.end();
    await a3.closed;
  });

  it("attach device: malformed is refused; an older shell says none (#1920)", async () => {
    const { path, attachments } = await serve();
    const a = shellOverBridge(path);
    a.send({ type: "attach", shellId: SHELL, contract: CONTRACT_VERSION, device: { kind: "windows" } });
    const { generation } = await a.next((m) => m.type === "attached");
    expect(attachments.deviceOf(SHELL)).toBe("windows");
    for (const device of ["mac", null, {}, { kind: "toaster" }, { kind: "mac", name: "Studio" }]) {
      const x = shellOverBridge(path);
      x.send({ type: "attach", shellId: OTHER, contract: CONTRACT_VERSION, device });
      expect(await x.next((m) => m.type === "error")).toMatchObject({ message: "malformed device" });
      await x.closed;
    }
    expect(() => attachments.check(generation)).not.toThrow();
    expect(attachments.deviceOf(OTHER)).toBeUndefined();
    const b = shellOverBridge(path);
    b.send({ type: "attach", shellId: SHELL, contract: CONTRACT_VERSION });
    await b.next((m) => m.type === "attached");
    expect(attachments.deviceOf(SHELL)).toBeUndefined();
    b.end();
    await b.closed;
  });

  // #837: `bean-core update` asks the running core, which answers before it exits.
  it("answers one update request without attaching, and exits only after an \"updated\" answer is out", async () => {
    dir = mkdtempSync(join(tmpdir(), "bean-remote-"));
    chmodSync(dir, 0o700);
    const answers: CoreUpdateResult[] = [
      { status: "busy", version: "0.2.0", busy: [{ kind: "delegate", name: "bean", ids: ["d"] }] },
      { status: "updated", from: "0.1.0", version: "0.2.0", stopped: [{ kind: "delegate", name: "bean", ids: ["d"] }] },
    ];
    const update = vi.fn(async (_force: boolean) => answers.shift()!);
    const onUpdated = vi.fn();
    const attach = vi.fn();
    const server = await listenRemote(dir, {
      handshake: buildHandshake("0.1.0", "linux", []), attachments: { attach } as never, handlers: {} as HostHandlers, update, onUpdated,
    });
    close = server.close;
    expect(await requestUpdate(server.path, false)).toMatchObject({ status: "busy" });
    expect(onUpdated).not.toHaveBeenCalled();
    expect(await requestUpdate(server.path, true)).toMatchObject({ status: "updated", version: "0.2.0" });
    expect(update.mock.calls).toEqual([[false], [true]]);
    await vi.waitFor(() => expect(onUpdated).toHaveBeenCalledOnce());
    expect(attach).not.toHaveBeenCalled();
  });

  it("starts no update while the scheduler lease isn't held, forced or not (#1972)", async () => {
    let held = false;
    const update = vi.fn(async (): Promise<CoreUpdateResult> => ({ status: "up-to-date", version: "1.0.0" }));
    const { path } = await serve({ held: () => held, update });
    for (const force of [false, true]) expect(await requestUpdate(path, force)).toEqual({ status: "error", message: NOT_HELD });
    expect(update).not.toHaveBeenCalled();
    held = true;
    expect(await requestUpdate(path, false)).toMatchObject({ status: "up-to-date" });
  });

  // #838: an attached shell's About — status, then an apply that must keep this contract.
  it("updates from an attached shell: labelled busy list, contract pinned, exits once the answer is out", async () => {
    const update = vi.fn(async (force: boolean, _contract?: number): Promise<CoreUpdateResult> => (force
      ? { status: "updated", from: "1.0.0", version: "1.1.0", stopped: [{ kind: "routine", name: "nightly", ids: ["r"] }] }
      : { status: "busy", version: "1.1.0", busy: [{ kind: "delegate", name: "bean", ids: ["d"] }, { kind: "routine", name: "nightly", ids: ["r"] }] }));
    const updateStatus = vi.fn(async () => ({ current: "1.0.0", latest: "1.1.0", busy: ["delegate bean"] }));
    const onUpdated = vi.fn();
    const { path } = await serve({ update, updateStatus, onUpdated });
    const shell = shellOverBridge(path);
    shell.send({ type: "attach", shellId: SHELL, contract: CONTRACT_VERSION });
    await shell.next((m) => m.type === "attached");
    expect(await shell.call("coreUpdateStatus")).toMatchObject({ ok: true, value: { current: "1.0.0", latest: "1.1.0", busy: ["delegate bean"] } });
    expect(await shell.call("coreUpdateApply", "yes")).toMatchObject({ ok: false, error: expect.stringMatching(/Malformed/) });
    expect(await shell.call("coreUpdateApply", false)).toMatchObject({ ok: true, value: { status: "busy", busy: ["delegate bean", "sprout nightly"] } });
    expect(onUpdated).not.toHaveBeenCalled();
    expect(await shell.call("coreUpdateApply", true)).toMatchObject({ ok: true, value: { status: "updated", version: "1.1.0", stopped: ["sprout nightly"] } });
    expect(update.mock.calls).toEqual([[false, { min: 11, max: 11 }], [true, { min: 11, max: 11 }]]);
    await vi.waitFor(() => expect(onUpdated).toHaveBeenCalledOnce());
    await shell.closed;
  });

  it("a core without the self-update refuses the update ops", async () => {
    const { path } = await serve();
    const shell = shellOverBridge(path);
    shell.send({ type: "attach", shellId: SHELL, contract: CONTRACT_VERSION });
    await shell.next((m) => m.type === "attached");
    expect(await shell.call("coreUpdateStatus")).toMatchObject({ ok: false, error: expect.stringMatching(/can't update itself/) });
    expect(await shell.call("coreUpdateApply", true)).toMatchObject({ ok: false, error: expect.stringMatching(/can't update itself/) });
    shell.end();
    await shell.closed;
  });

  it("requestUpdate: no core listening is undefined (the in-process path)", async () => {
    dir = mkdtempSync(join(tmpdir(), "bean-remote-"));
    expect(await requestUpdate(join(dir, "core.sock"), false)).toBeUndefined();
  });

  it("runs a chat turn through `bean-core attach` and receives its events", async () => {
    const { path } = await serve();
    const shell = shellOverBridge(path);
    shell.send({ type: "attach", shellId: SHELL, contract: CONTRACT_VERSION });
    const hello = await shell.next((m) => m.type === "attached");
    expect(hello.handshake).toMatchObject({ contract: CONTRACT_VERSION, core: "1.0.0", capabilities: [] });
    expect(await shell.call("chatAttach", "m1")).toMatchObject({ ok: true });
    shell.send({ type: "resume", acks: {} });
    expect(await shell.call("roomSend", SAID)).toMatchObject({ ok: true, value: { state: "running" } });
    // The core keeps the history and settles the runs: a shell that names either is refused before the handler.
    for (const extra of [{ history: [] }, { settledTask: "t1" }, { source: "loopback" }]) {
      expect(await shell.call("roomSend", { ...SAID, ...extra })).toMatchObject({ ok: false, error: expect.stringMatching(/Malformed/) });
    }
    // #1508: `coRecipients` = distinct allowlisted live CLIs, at most 4.
    expect(CONTRACT_VERSION).toBe(11);
    expect(await shell.call("roomSend", { ...SAID, coRecipients: ["claude", "codex", "opencode", "agy"] })).toMatchObject({ ok: true });
    for (const bad of [["claude", "claude"], ["bean"], "claude", [1], ["claude", "codex", "opencode", "agy", "claude"]]) {
      expect(await shell.call("roomSend", { ...SAID, coRecipients: bad })).toMatchObject({ ok: false, error: expect.stringMatching(/Malformed/) });
    }
    const event = await shell.next((m) => m.type === "push");
    expect(event).toMatchObject({ mountId: "m1", seq: 1, kind: "delegate", payload: { taskId: "t1", type: "started" } });
    expect(await shell.call("getModel")).toMatchObject({ ok: true, value: "gpt-test" });
    shell.send({ type: "detach" });
    await shell.closed;
  });

  it("opens Home over the wire for the client that holds the chat only", async () => {
    const { path } = await serve();
    const shell = shellOverBridge(path);
    shell.send({ type: "attach", shellId: SHELL, contract: CONTRACT_VERSION });
    await shell.next((m) => m.type === "attached");
    await shell.call("chatAttach", "m1");
    expect(await shell.call("chatThreadGet", "home", "m1")).toMatchObject({ ok: true, value: { id: "home-id", title: "Home" } });
    expect(await shell.call("chatThreadGet", "home", "m-other")).toMatchObject({ ok: false });
    shell.send({ type: "detach" });
    await shell.closed;
  });

  it("listSkills carries each skill's usedBy over the wire, hidden skills still filtered", async () => {
    const { path } = await serve();
    const shell = shellOverBridge(path);
    shell.send({ type: "attach", shellId: SHELL, contract: CONTRACT_VERSION });
    await shell.next((m) => m.type === "attached");
    expect(await shell.call("listSkills")).toMatchObject({ ok: true, value: [{ name: "fix", usedBy: ["nightly"] }] });
    shell.send({ type: "detach" });
    await shell.closed;
  });

  it("refuses operations outside the allowlist even when called directly", async () => {
    const { path, getConfig } = await serve();
    const shell = shellOverBridge(path);
    shell.send({ type: "attach", shellId: SHELL, contract: CONTRACT_VERSION });
    await shell.next((m) => m.type === "attached");
    for (const op of ["launch", "terminalStart", "chatOpenPath", "revealInFinder", "pickProjectFolder", "__proto__", "constructor"]) {
      expect(await shell.call(op)).toMatchObject({ ok: false, error: expect.stringContaining("not allowed") });
    }
    expect(getConfig).not.toHaveBeenCalled();
    expect(await shell.call("roomSend", { ...SAID, message: 1 })).toMatchObject({ ok: false, error: expect.stringMatching(/Malformed/) });
    expect(await shell.call("roomSend", SAID)).toMatchObject({ ok: false, error: "not your chat" });
    shell.end();
    await shell.closed;
  });

  it("Settings over a remote attach (#812): the key never leaves, a save is a patch, typed project paths are checked", async () => {
    const { path, getConfig, applyConfig, saveProjects, projectDir } = await serve();
    const shell = shellOverBridge(path);
    shell.send({ type: "attach", shellId: SHELL, contract: CONTRACT_VERSION });
    await shell.next((m) => m.type === "attached");
    const view = await shell.call("getConfig");
    expect(getConfig).toHaveBeenCalled();
    expect(view).toMatchObject({ ok: true, value: { openaiApiKey: "", apiKeySet: true, model: "m" } });
    expect(JSON.stringify(view)).not.toContain("sk-secret");
    expect(await shell.call("saveConfig", { model: "gpt-5" })).toMatchObject({ ok: true });
    expect(applyConfig).toHaveBeenCalledWith({ model: "gpt-5" });
    // An older shell still sends the retired key (#1066): it passes the guard; the runtime ignores it.
    expect(await shell.call("saveConfig", { routineDigestContext: true })).toMatchObject({ ok: true });
    // An older shell still sends the retired Home DM toggles (#1184): not refused.
    expect(await shell.call("saveConfig", { homeDiscordDm: true, homeTeamsDm: false })).toMatchObject({ ok: true });
    expect(await shell.call("saveConfig", { autoMemory: "yes" })).toMatchObject({ ok: false, error: expect.stringMatching(/Malformed/) });
    expect(await shell.call("saveConfig", { openaiApiKey: 42 })).toMatchObject({ ok: false, error: expect.stringMatching(/Malformed/) });
    // A saved path that's gone passes; a new one must be a directory on the core.
    const kept = { name: "old", path: "/gone/elsewhere" };
    expect(await shell.call("saveProjects", [kept, { name: "x", path: "/no/such/dir" }]))
      .toMatchObject({ ok: false, error: expect.stringContaining("No folder at") });
    expect(await shell.call("saveProjects", [kept, { name: "x", path: "relative/dir" }])).toMatchObject({ ok: false });
    expect(saveProjects).not.toHaveBeenCalled();
    expect(await shell.call("saveProjects", [kept, { name: "x", path: projectDir }])).toMatchObject({ ok: true });
    expect(saveProjects).toHaveBeenCalledTimes(1);
    rmSync(projectDir, { recursive: true, force: true });
    shell.end();
    await shell.closed;
  });

  it("negotiates an overlapping contract range, and refuses a disjoint or malformed one before any attach (#1883)", async () => {
    const update = vi.fn(async (): Promise<CoreUpdateResult> => ({ status: "up-to-date", version: "1.0.0" }));
    const { path, attachments } = await serve({
      handshake: { ...buildHandshake("1.0.0", "linux", []), contract: 12, minContract: 11, maxContract: 12 }, update, updateStatus: vi.fn(),
    });
    const attach = vi.spyOn(attachments, "attach");
    const refused = async (range: Record<string, unknown>) => {
      const x = shellOverBridge(path);
      x.send({ type: "attach", shellId: SHELL, ...range });
      const e = await x.next((m) => m.type === "error");
      await x.closed;
      return e;
    };
    // An app from before ranges (3.261228.3) shows the core's message only if the handshake names its own version (#1914).
    const preRange = await refused({ contract: 10 });
    expect(preRange).toMatchObject({
      message: expect.stringMatching(/Update the Bean app on this computer\..*won't help/),
      handshake: { core: "1.0.0", contract: 10, minContract: 10, maxContract: 10 },
    });
    expect((preRange.message as string).length).toBeLessThanOrEqual(300);
    // One that sends a range gets the core's real handshake (so the substitute never stuck to it).
    expect(await refused({ contract: 10, minContract: 9, maxContract: 10 })).toMatchObject({
      message: expect.stringMatching(/The shell is older: update the Bean app/), handshake: { contract: 12, minContract: 11, maxContract: 12 },
    });
    expect(await refused({ contract: 14, minContract: 13, maxContract: 14 })).toMatchObject({ message: expect.stringMatching(/The core is older/) });
    for (const bad of [
      {}, { contract: "11" }, { contract: 11, minContract: 12 }, { contract: 11, minContract: 0 }, { contract: 11, minContract: 10, maxContract: 12 },
    ]) expect(await refused(bad)).toEqual({ type: "error", message: "malformed contract range" });
    expect(attach).not.toHaveBeenCalled();

    const shell = shellOverBridge(path);
    shell.send({ type: "attach", shellId: SHELL, contract: 11, minContract: 10, maxContract: 11 });
    expect(await shell.next((m) => m.type === "attached")).toMatchObject({ handshake: { contract: 11, minContract: 11, maxContract: 12 } });
    // The shell's own range, not the core's, is what a new core must overlap.
    expect(await shell.call("coreUpdateApply", false)).toMatchObject({ ok: true });
    expect(update).toHaveBeenCalledWith(false, { min: 10, max: 11 });
    shell.end();
    await shell.closed;
  });

  it("requires the handshake as the first frame and a matching contract", async () => {
    const { path } = await serve();
    const a = shellOverBridge(path);
    a.send({ type: "call", id: 1, op: "getModel", args: [] });
    expect(await a.next((m) => m.type === "error")).toMatchObject({ message: expect.stringMatching(/first frame/) });
    await a.closed;
    const b = shellOverBridge(path);
    b.send({ type: "attach", shellId: SHELL, contract: CONTRACT_VERSION + 1 });
    expect(await b.next((m) => m.type === "error")).toMatchObject({ handshake: { contract: CONTRACT_VERSION } });
    await b.closed;
    // A v9 shell (pre-#1576: it would send a bound chat's history and miss the thread's log) is refused, as a v8 one.
    expect(CONTRACT_VERSION).toBe(11);
    for (const contract of [9, 8]) {
      const c = shellOverBridge(path);
      c.send({ type: "attach", shellId: SHELL, contract });
      expect(await c.next((m) => m.type === "error")).toMatchObject({ message: expect.stringMatching(/Update the Bean app/), handshake: { contract } });
      await c.closed;
    }
  });

  it("a frame that throws closes only its own connection, never the core", async () => {
    const { path } = await serve();
    const a = shellOverBridge(path);
    a.send({ type: "attach", shellId: SHELL, contract: CONTRACT_VERSION });
    await a.next((m) => m.type === "attached");
    a.send({ type: { toString: 0 } }); // String() of this throws
    a.send({ type: "call", id: 1, op: { toString: 0 }, args: [] });
    expect(await a.next((m) => m.type === "error")).toMatchObject({ message: "unknown frame type" });
    await a.closed;
    const b = shellOverBridge(path);
    b.send({ type: "attach", shellId: SHELL, contract: CONTRACT_VERSION });
    await b.next((m) => m.type === "attached");
    expect(await b.call("getModel")).toMatchObject({ ok: true, value: "gpt-test" });
    expect(await b.call({ toString: 0 } as unknown as string)).toMatchObject({ ok: false, error: expect.stringContaining("not allowed") });
    b.end();
    await b.closed;
  });

  it("a bad header or bytes that aren't UTF-8 end only their own connection, and a frame cut off by the end never runs (#1980)", async () => {
    const { path, getModel } = await serve();
    const call = encodeFrame({ type: "call", id: 1, op: "getModel", args: [] })!;
    const notUtf8 = Buffer.from(call);
    notUtf8[notUtf8.indexOf("getModel")] = 0xff;
    for (const [bytes, message] of [
      [Buffer.alloc(4), "empty frame"], [Buffer.from("01000001", "hex"), expect.stringMatching(/over the .* cap/)], [notUtf8, "malformed frame"],
    ] as const) {
      const { shell } = await attachAs(path, SHELL);
      shell.write(bytes);
      expect(await shell.next((m) => m.type === "error")).toMatchObject({ message });
      await shell.closed;
    }
    const { shell } = await attachAs(path, SHELL);
    shell.write(call.subarray(0, -1));
    shell.end();
    await shell.closed;
    expect(getModel).not.toHaveBeenCalled();
    expect(await (await attachAs(path, SHELL)).shell.call("getModel")).toMatchObject({ ok: true });
  });

  it("an update answer cut off inside its frame is an error (#1980)", async () => {
    dir = mkdtempSync(join(tmpdir(), "bean-remote-"));
    const path = join(dir, "s.sock");
    const server = createServer((sock) => { sock.on("error", () => {}); sock.end(encodeFrame({ type: "update", result: { status: "up-to-date", version: "1" } })!.subarray(0, -1)); });
    await new Promise<void>((r) => server.listen(path, r));
    try {
      expect(await requestUpdate(path, false)).toEqual({ status: "error", message: "the stream ended inside a frame" });
    } finally { server.close(); }
  });

  it("a push over the frame cap ends the connection with the reason, once: attaching again isn't sent it (#1980)", async () => {
    const { path, push } = await serve();
    for (const type of ["done", "output"]) {
      const a = await attachAs(path, SHELL);
      await a.shell.call("chatAttach", "m1");
      a.shell.send({ type: "resume", acks: {} });
      await a.shell.call("getModel");
      push("m1", "delegate", { type, text: "x".repeat(MAX_FRAME_BYTES) });
      expect(await a.shell.next((m) => m.type === "error")).toMatchObject({ message: expect.stringMatching(/too large to send/) });
      await a.shell.closed;
      const b = await attachAs(path, SHELL);
      b.shell.send({ type: "resume", acks: {} });
      expect(await b.shell.call("getModel")).toMatchObject({ ok: true });
      push("m1", "delegate", { type: "started" });
      expect(await b.shell.next((m) => m.type === "push")).toMatchObject({ payload: { type: "started" } });
      b.shell.end();
      await b.shell.closed;
    }
  });

  it("the queue to a shell that stopped reading counts the next frame too (#1980)", () => {
    const answer = encodeFrame({ type: "bridgeAck", role: "headless" })!;
    for (const [queued, fits] of [[MAX_OUTBOX_BYTES - answer.length, true], [MAX_OUTBOX_BYTES - answer.length + 1, false]] as const) {
      const sock = Object.assign(new EventEmitter(), { writableLength: queued, destroyed: false, write: vi.fn(), end: vi.fn(), destroy: vi.fn() });
      serveConnection(sock as unknown as Socket, {} as RemoteDeps);
      sock.emit("data", encodeFrame({ type: "bridge", mode: "legacy", expectedRole: "headless" }));
      expect([sock.write.mock.calls.length, sock.destroy.mock.calls.length]).toEqual(fits ? [1, 0] : [0, 1]);
    }
  });

  it("ignores frames after a refusal, even in the same chunk", async () => {
    const { path, getModel } = await serve();
    const stdin = new PassThrough();
    const closed = attachStdio(path, stdin, new PassThrough());
    stdin.write(Buffer.concat([
      encodeFrame({ type: "nope" })!,
      encodeFrame({ type: "attach", shellId: SHELL, contract: CONTRACT_VERSION })!,
      encodeFrame({ type: "call", id: 1, op: "getModel", args: [] })!,
    ]));
    await closed;
    expect(getModel).not.toHaveBeenCalled();
  });

  const key = (n: number, device = "ios", role: "desktop" | "headless" = "headless"): Bridge => pairedBridge(nth(n), device, role)!;

  it("a paired connection is its key's install, whatever shell id it sends (#1976)", async () => {
    const { path, attachments } = await serve();
    const a = await attachAs(path, SHELL, {}, key(1));
    const b = await attachAs(path, SHELL, {}, key(2, "ipad")); // another device that says it is the first
    const c = await attachAs(path, nth(1)); // a login without a pinned key that names the first one's key as its shell id
    expect([a, b, c].map((s) => s.hello.type)).toEqual(["attached", "attached", "attached"]);
    const ids = [a, b, c].map((s) => attachments.installOf(s.hello.clientId as number));
    expect(ids).toEqual([`key:${nth(1)}`, `key:${nth(2)}`, nth(1)]);
    expect(ids.map((id) => attachments.deviceOf(id))).toEqual(["ios", "ipad", undefined]);
    for (const { shell } of [a, b, c]) expect(await shell.call("getModel")).toMatchObject({ ok: true }); // nobody took another's place
    const again = await attachAs(path, OTHER, { device: { kind: "ios" } }, key(1));
    expect(again.hello.clientId).toBe(a.hello.clientId);
    await a.shell.closed;
    expect((await attachAs(path, SHELL, { device: { kind: "mac" } }, key(1))).hello).toMatchObject({ type: "error", message: expect.stringMatching(/another kind of device/) });
  });

  it("takes one preface, only as the first frame, and nothing but an attach after it (#1976)", async () => {
    const update = vi.fn();
    const { path, attachments } = await serve({ update });
    for (const preface of [undefined, key(1)]) {
      for (const frame of [key(2), { type: "update", force: true }]) {
        const shell = shellOverBridge(path, preface);
        shell.send(frame);
        shell.send({ type: "attach", shellId: SHELL, contract: CONTRACT_VERSION });
        expect(await shell.next(() => true)).toMatchObject({ type: "error" });
        await shell.closed;
      }
    }
    const { shell } = await attachAs(path, SHELL);
    shell.send(key(2)); // attached already
    expect(await shell.next(() => true)).toMatchObject({ type: "error", message: "unknown frame type" });
    for (const first of [
      { type: "attach", shellId: SHELL, contract: CONTRACT_VERSION }, { ...key(1), keyId: "x" }, { ...key(1), device: "tv" }, { ...key(1), more: 1 },
      { type: "bridge", mode: "legacy", expectedRole: "headless", keyId: nth(1) },
    ]) {
      const { sock, closed } = await raw(path);
      const said = new Promise<unknown>((r) => sock.on("data", frameReader(r, () => {})));
      sock.write(encodeFrame(first)!);
      expect(await said).toMatchObject({ type: "error", message: expect.stringMatching(/bridge preface/) });
      await closed;
    }
    expect(update).not.toHaveBeenCalled();
    expect(attachments.deviceOf(`key:${nth(2)}`)).toBeUndefined();
  });

  it("a bridge that expects the other kind of Bean is let go (#1976)", async () => {
    const { path } = await serve();
    await expect(attachStdio(path, new PassThrough(), new PassThrough(), key(1, "ios", "desktop"))).rejects.toMatchObject({ reason: "role" });
    close?.();
    const desktop = await serve({ role: "desktop" });
    await expect(attachStdio(desktop.path, new PassThrough(), new PassThrough())).rejects.toMatchObject({ reason: "role" });
    expect((await attachAs(desktop.path, SHELL, {}, key(1, "ios", "desktop"))).hello.type).toBe("attached");
  });

  it("listens only inside the 0700 directory, on a 0600 socket, and no TCP port", async () => {
    const { path } = await serve();
    expect(path).toBe(join(dir, "core.sock"));
    const st = lstatSync(path);
    expect(st.isSocket()).toBe(true);
    expect(st.mode & 0o777).toBe(0o600);
    expect(readdirSync(dir)).toEqual(["core.sock"]);
    // A second core on the same data dir doesn't steal a live socket.
    await expect(listenRemote(dir, { handshake: buildHandshake("1", "linux", []), attachments: {} as never, handlers: {} as never }))
      .rejects.toThrow(/already serving/);
  });

  it("refuses a directory others can read", async () => {
    dir = mkdtempSync(join(tmpdir(), "bean-remote-"));
    chmodSync(dir, 0o755);
    await expect(listenRemote(dir, { handshake: buildHandshake("1", "linux", []), attachments: {} as never, handlers: {} as never }))
      .rejects.toThrow(/private \(0700\)/);
    expect(readdirSync(dir)).toEqual([]);
  });
});

describe("attachStdio", () => {
  it("resolves only after a slow output has written everything the core sent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bean-bridge-"));
    const path = join(dir, "s.sock");
    const payload = Buffer.alloc(512 * 1024, 7);
    // The ack and what follows it in one chunk: nothing after the ack is lost.
    const server = createServer((sock) => sock.end(Buffer.concat([encodeFrame({ type: "bridgeAck", role: "headless" })!, payload])));
    await new Promise<void>((r) => server.listen(path, r));
    let got = 0;
    const slow = new Writable({
      highWaterMark: 1024,
      write: (chunk: Buffer, _enc, cb) => { setTimeout(() => { got += chunk.length; cb(); }, 20); },
    });
    try {
      await attachStdio(path, new PassThrough(), slow);
      expect(got).toBe(payload.length);
    } finally {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails on a malformed ack or a core that hangs up first (#1976)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bean-bridge-"));
    const path = join(dir, "s.sock");
    const answers = [encodeFrame({ type: "bridgeAck", role: "boss" })!, encodeFrame({ type: "error" })!, Buffer.alloc(8, 255), Buffer.alloc(0)];
    const server = createServer((sock) => { sock.on("error", () => {}); sock.end(answers.shift()); });
    await new Promise<void>((r) => server.listen(path, r));
    try {
      for (const reason of ["ack", "ack", "ack", "closed"]) await expect(attachStdio(path, new PassThrough(), new PassThrough())).rejects.toMatchObject({ reason });
    } finally {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a key's client may ask for attach or --version, matched whole (#1976)", () => {
    expect(["bean-core attach", "/usr/local/bin/bean-core --version"].map(sshCommand)).toEqual(["attach", "--version"]);
    for (const no of [undefined, "", "bean-core update", "bean-core attach; id", "bean-core attach\n", " bean-core attach", "/tmp/bean-core attach", "bean-core attach --key-id x", "sh"]) {
      expect(sshCommand(no)).toBeUndefined();
    }
  });
});
