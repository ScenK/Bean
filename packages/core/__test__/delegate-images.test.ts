import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChildProcess } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runDelegate } from "../src/delegate.js";
import { makeRoutineSteps } from "../src/routine-steps.js";

vi.mock("node:child_process", async (orig) => ({ ...(await orig<typeof import("node:child_process")>()), execFileSync: () => "" }));

const TID = "019a6b1e-7c3d-7f00-9a1b-2c3d4e5f6a7b";

class FakeChild extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  pid: number | undefined = undefined;
  kill(): boolean { return true; }
}

const line = (o: unknown): string => JSON.stringify(o) + "\n";
const emit = (c: FakeChild, ...lines: string[]): void => { c.stdout.emit("data", Buffer.from(lines.join(""))); };
const codexMsg = (text: string): string => line({ type: "item.completed", item: { type: "agent_message", text } });

let home: string;
let codexImg: string;
let agyImg: string;

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), "delegate-images-")));
  vi.stubEnv("HOME", home);
  vi.stubEnv("CODEX_HOME", join(home, ".codex"));
  const cdir = join(home, ".codex", "generated_images", TID);
  const adir = join(home, ".gemini", "antigravity-cli", "brain", TID);
  mkdirSync(cdir, { recursive: true });
  mkdirSync(adir, { recursive: true });
  codexImg = join(cdir, "a.png");
  agyImg = join(adir, "b.png");
  const future = Date.now() / 1000 + 60; // after the spawn, whatever the fs timestamp granularity
  for (const p of [codexImg, agyImg]) {
    writeFileSync(p, "png");
    utimesSync(p, future, future);
  }
});
afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });

type Settled = { done?: unknown[]; error?: unknown[]; cancelled?: unknown[] };

function run(cli: "codex" | "agy" | "claude", timeoutMs?: number) {
  const child = new FakeChild();
  const out: Settled = {};
  const handle = runDelegate({ cli, projectPath: "/p", prompt: "go" }, {
    onOutput: () => {},
    onDone: (...a) => { out.done = a; },
    onError: (e, ...rest) => { out.error = [e.message, ...rest]; },
  }, () => child as unknown as ChildProcess, timeoutMs);
  return { child, out, handle };
}

describe("runDelegate images", () => {
  it("codex onDone carries the thread's new images", () => {
    const { child, out } = run("codex");
    emit(child, line({ type: "thread.started", thread_id: TID }), codexMsg("drew it"));
    child.emit("close", 0);
    expect(out.done).toEqual(["drew it", TID, [codexImg]]);
  });

  it("a sprout delegate step resolves the images apart from its output", async () => {
    const child = new FakeChild();
    const { delegateStep } = makeRoutineSteps({
      dir: mkdtempSync(join(tmpdir(), "delegate-images-dir-")), path: "",
      selectCli: () => ({ cli: "codex" }),
      spawnFn: () => child as unknown as ChildProcess,
    });
    const done = delegateStep({ projectPath: home, instruction: "draw", priorOutputs: "" });
    emit(child, line({ type: "thread.started", thread_id: TID }), codexMsg("drew it\nVERDICT: PASS"));
    child.emit("close", 0);
    await expect(done).resolves.toMatchObject({ output: "drew it\nVERDICT: PASS", images: [codexImg] });
  });

  it("a FAILED: reply and a non-zero exit carry images on onError", () => {
    const failed = run("codex");
    emit(failed.child, line({ type: "thread.started", thread_id: TID }), codexMsg("FAILED: half done"));
    failed.child.emit("close", 0);
    expect(failed.out.error).toEqual(["half done", "FAILED: half done", [codexImg]]);

    const died = run("codex");
    emit(died.child, line({ type: "thread.started", thread_id: TID }), codexMsg("partial"));
    died.child.emit("close", 2);
    expect(died.out.error).toEqual(["codex exited with code 2 - partial", "partial", [codexImg]]);
  });

  it("a failed sprout delegate step rejects with the images on the error", async () => {
    const child = new FakeChild();
    const { delegateStep } = makeRoutineSteps({
      dir: mkdtempSync(join(tmpdir(), "delegate-images-dir-")), path: "",
      selectCli: () => ({ cli: "codex" }),
      spawnFn: () => child as unknown as ChildProcess,
    });
    const failed = delegateStep({ projectPath: home, instruction: "draw", priorOutputs: "" });
    emit(child, line({ type: "thread.started", thread_id: TID }), codexMsg("partial"));
    child.emit("close", 1);
    await expect(failed).rejects.toMatchObject({ message: "codex exited with code 1 - partial", images: [codexImg] });
  });

  it("agy: links in an ERROR result's response are found; the failure text is unchanged", () => {
    const { child, out } = run("agy");
    emit(child,
      line({ event: "init", conversation_id: TID }),
      line({ event: "result", result: { status: "ERROR", response: `made file://${agyImg}`, error: "quota" } }));
    child.emit("close", 1);
    expect(out.error).toEqual(["agy exited with code 1 - quota", undefined, [agyImg]]);
  });

  it("agy: an ERROR result without a response finds nothing, even if earlier prose linked an image", () => {
    const { child, out } = run("agy");
    emit(child,
      line({ event: "init", conversation_id: TID }),
      line({ event: "step_update", step_update: { step_index: 1, state: "DONE", step_type: "agent_response", text_delta: `old file://${agyImg}` } }),
      line({ event: "result", result: { status: "ERROR", error: "quota" } }));
    child.emit("close", 1);
    expect(out.error).toEqual(["agy exited with code 1 - quota", `old file://${agyImg}`]);
  });

  it("agy onDone carries images linked in the reply", () => {
    const { child, out } = run("agy");
    emit(child, line({ event: "init", conversation_id: TID }), line({ event: "result", result: { status: "SUCCESS", response: `![x](file://${agyImg})` } }));
    child.emit("close", 0);
    expect(out.done).toEqual([`![x](file://${agyImg})`, TID, [agyImg]]);
  });

  it("no images arg when there are none, and for claude", () => {
    const none = run("codex");
    emit(none.child, line({ type: "thread.started", thread_id: "11111111-2222-3333-4444-555555555555" }), codexMsg("ok"));
    none.child.emit("close", 0);
    expect(none.out.done).toEqual(["ok", "11111111-2222-3333-4444-555555555555"]);

    const claude = run("claude");
    emit(claude.child, line({ type: "system", subtype: "init", session_id: TID }), line({ type: "result", result: "ok" }));
    claude.child.emit("close", 0);
    expect(claude.out.done).toEqual(["ok", TID]);
  });

  it("cancel and timeout carry no images", () => {
    const cancelled = run("codex");
    emit(cancelled.child, line({ type: "thread.started", thread_id: TID }), codexMsg("x"));
    let args: unknown[] | undefined;
    cancelled.handle.cancel((...a) => { args = a; });
    cancelled.child.emit("close", 130);
    expect(args).toEqual(["x"]);

    vi.useFakeTimers();
    const timed = run("codex", 1000);
    emit(timed.child, line({ type: "thread.started", thread_id: TID }), codexMsg("y"));
    vi.advanceTimersByTime(1000);
    timed.child.emit("close", 130);
    expect(timed.out.error).toEqual(["delegate timed out after 0 minutes", "y"]);
  });
});
