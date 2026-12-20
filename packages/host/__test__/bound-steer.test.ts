import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { liveImagesDirFor, speakerLine, type BoundSteer, type BoundStop } from "@bean/core";
import { answerBoundRequest, PLAN_PAUSED_FROM_DISCORD, PLAN_STOPPED_FROM_DISCORD, stagedImage, steerText, type BoundRequestDeps } from "../src/bound-steer.js";
import type { LiveBinding } from "../src/live-tasks.js";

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
