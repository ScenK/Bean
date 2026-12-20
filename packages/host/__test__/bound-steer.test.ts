import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { liveImagesDirFor, speakerLine, type BoundStart, type BoundSteer, type BoundStop, type Skill } from "@bean/core";
import { answerBoundStart, answerBoundRequest, PLAN_PAUSED_FROM_DISCORD, PLAN_STOPPED_FROM_DISCORD, stagedImage, steerText, type BoundRequestDeps } from "../src/bound-steer.js";
import type { BoundStartRequest, LiveBinding } from "../src/live-tasks.js";

const LINK: LiveBinding = { desktopId: "chat-1", generation: "g1" };
const steer: BoundSteer = { type: "bound-steer", requestId: "r1", conversationId: "th1", generation: "g1", sessionId: "s1", seq: 2 };
const stop: BoundStop = { type: "bound-stop", requestId: "r2", conversationId: "th1", generation: "g1", sessionId: "s1" };

function deps(o: Partial<BoundRequestDeps> = {}) {
  const log: string[] = [];
  const sends: { text: string; images: readonly string[] }[] = [];
  const d: BoundRequestDeps = {
    binding: (c) => (c === "th1" ? LINK : undefined),
    turnAt: (_c, seq) => (seq === 2 ? { role: "user", content: speakerLine("Scen", "cover the edge case"), surface: "discord" } : undefined),
    live: {
      boundMount: () => ({ mountId: "m1" }),
      boundSend: (_b, _id, text, images = []) => { log.push("send"); sends.push({ text, images }); return { ok: true }; },
      boundStop: () => { log.push("stop"); return { mountId: "m1" }; },
    },
    pausePlan: (k, reason) => { log.push(`pause ${k} ${reason}`); },
    endPlan: (k, reason) => { log.push(`end ${k} ${reason}`); },
    ...o,
  };
  return { d, log, sends };
}

describe("answerBoundRequest (#1585)", () => {
  it("reads the owner's line from the log, pauses the chat's plan first, then steers", () => {
    const { d, log, sends } = deps();
    expect(answerBoundRequest(steer, d)).toEqual({ ok: true });
    expect(log).toEqual([`pause m1 ${PLAN_PAUSED_FROM_DISCORD}`, "send"]);
    expect(sends).toEqual([{ text: "cover the edge case", images: [] }]);
  });

  it("refuses a stale generation or an unlinked thread before touching anything", () => {
    for (const req of [{ ...steer, generation: "g0" }, { ...steer, conversationId: "th9" }, { ...stop, generation: "g0" }]) {
      const { d, log } = deps();
      expect(answerBoundRequest(req, d)).toEqual({ refused: "stale-generation" });
      expect(log).toEqual([]);
    }
  });

  it("only steers a Discord-written user row; a refused target pauses no plan", () => {
    for (const row of [undefined, { role: "assistant" as const, content: "x", surface: "discord" as const }, { role: "user" as const, content: "x", surface: "desktop" as const }]) {
      const { d, log } = deps({ turnAt: () => row });
      expect(answerBoundRequest(steer, d)).toEqual({ refused: "stale-generation" });
      expect(log).toEqual([]);
    }
    const { d, log } = deps();
    d.live.boundMount = () => ({ refused: "no-session" });
    expect(answerBoundRequest(steer, d)).toEqual({ refused: "no-session" });
    expect(log).toEqual([]);
  });

  it("a detached session's steer pauses no plan (it has no chat)", () => {
    const { d, log } = deps();
    d.live.boundMount = () => ({ mountId: "" });
    expect(answerBoundRequest(steer, d)).toEqual({ ok: true });
    expect(log).toEqual(["send"]);
  });

  it("`stop` stops the thread agent and ends the chat's running plan", () => {
    const { d, log } = deps();
    expect(answerBoundRequest(stop, d)).toEqual({ ok: true });
    expect(log).toEqual(["stop", `end m1 ${PLAN_STOPPED_FROM_DISCORD}`]);
    d.live.boundStop = () => ({ refused: "stopping" });
    expect(answerBoundRequest(stop, d)).toEqual({ refused: "stopping" });
  });

  it("passes only images staged for this conversation; others are dropped", () => {
    const root = mkdtempSync(join(tmpdir(), "bean-bound-img-"));
    const dir = liveImagesDirFor("th1", root);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "a.png"), "x");
    const other = liveImagesDirFor("th2", root);
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, "b.png"), "x");
    symlinkSync(join(other, "b.png"), join(dir, "link.png")); // resolves outside this conversation's dir
    const { d, sends } = deps({ imagesRoot: root, turnAt: () => ({ role: "user", content: speakerLine("Scen", "see\n[image attached]"), surface: "discord" }) });
    expect(answerBoundRequest({ ...steer, images: [join(dir, "a.png"), join(other, "b.png"), join(dir, "link.png"), "/etc/passwd", join(dir, "missing.png")] }, d)).toEqual({ ok: true });
    expect(sends).toEqual([{ text: "see", images: [join(dir, "a.png")] }]);
    expect(stagedImage(join(dir, "a.png"), "th1", root)).toBe(true);
    expect(stagedImage(dir, "th1", root)).toBe(false); // a directory isn't an image
  });
});

describe("steerText", () => {
  it("strips the speaker line, and the image marker only when images came with it", () => {
    expect(steerText("[Scen]: hi", false)).toBe("hi");
    expect(steerText("[Scen]: [image attached]", true)).toBe("");
    expect(steerText("[Scen]: look\n[image attached]", true)).toBe("look");
    expect(steerText("[Scen]: look\n[image attached]", false)).toBe("look\n[image attached]");
  });
});

describe("answerBoundStart (#1586)", () => {
  const start: BoundStart = { type: "bound-start", requestId: "r3", conversationId: "th1", generation: "g1", action: "start", selection: { cli: "claude", project: "/proj" }, seq: 2 };
  const skill = { name: "review", body: "Review carefully.", description: "", browser: true } as unknown as Skill;
  function startDeps() {
    const started: { b: LiveBinding; req: BoundStartRequest }[] = [];
    const { d } = deps();
    return {
      started,
      d: { binding: d.binding, turnAt: d.turnAt, skills: async () => [skill], start: async (b: LiveBinding, req: BoundStartRequest) => { started.push({ b, req }); return { ok: true as const }; } },
    };
  }

  it("starts with the owner's opening line read from the log by seq — no text on the wire", async () => {
    const { d, started } = startDeps();
    expect(await answerBoundStart(start, d)).toEqual({ ok: true });
    expect(started).toEqual([{ b: LINK, req: { action: "start", cli: "claude", projectPath: "/proj", ask: "cover the edge case" } }]);
  });

  it("composes a picked skill around that line; a resume takes nothing but the binding", async () => {
    const { d, started } = startDeps();
    await answerBoundStart({ ...start, selection: { cli: "claude", skill: "review" } }, d);
    expect(started[0]!.req).toMatchObject({ action: "start", projectPath: "", label: "▶ review — cover the edge case" });
    expect((started[0]!.req as { ask: string }).ask).toContain("Review carefully.");
    await answerBoundStart({ type: "bound-start", requestId: "r4", conversationId: "th1", generation: "g1", action: "resume" }, d);
    expect(started[1]!.req).toEqual({ action: "resume" });
    await answerBoundStart({ type: "bound-start", requestId: "r5", conversationId: "th1", generation: "g1", action: "resume", sessionId: "sess-9" }, d);
    expect(started[2]!.req).toEqual({ action: "resume", cliId: "sess-9" });
  });

  it("refuses an invalid selection or a stale binding before anything starts", async () => {
    const cases: [BoundStart, string][] = [
      [{ ...start, selection: { cli: "claude", skill: "gone" } }, "invalid-selection"],
      [{ ...start, selection: { cli: "opencode", skill: "review" } }, "invalid-selection"], // a browser skill opencode can't drive
      [{ ...start, selection: undefined }, "invalid-selection"],
      [{ ...start, generation: "g0" }, "stale-generation"],
      [{ ...start, seq: 9 }, "stale-generation"], // not a Discord-written row
    ];
    for (const [req, refused] of cases) {
      const { d, started } = startDeps();
      expect(await answerBoundStart(req, d)).toEqual({ refused });
      expect(started).toEqual([]);
    }
  });
});
