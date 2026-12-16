import { describe, expect, it } from "vitest";
import { planToRoutine, PENDING_CRON } from "../src/plan-to-routine.js";
import { chatRoutineProblem, describeRoutineError, SCHEDULE_PENDING_TEXT } from "../src/routine-store.js";
import type { InteractivePlan } from "../src/plan-grant.js";

const P = "/dev/bean";
const plan: InteractivePlan = {
  projectPath: P,
  steps: [
    { kind: "delegate", id: "research", cli: "claude", instruction: "research" },
    { kind: "delegate", id: "implement", cli: "codex", instruction: "build it" },
    { kind: "command", id: "test", command: "pnpm test" },
    { kind: "delegate", id: "review", cli: "claude", instruction: "review", gate: { onFail: { goto: "implement", maxRounds: 2 } } },
    { kind: "delegate", id: "fix", cli: "codex", instruction: "fix", checkpoint: "push" },
    { kind: "command", id: "lint", command: "pnpm lint", gate: { onFail: { goto: "fix" } } },
  ],
};

describe("planToRoutine", () => {
  const r = planToRoutine(plan, { name: "ship-it" });

  it("produces a valid sprout", () => {
    expect(describeRoutineError(r)).toBeNull();
  });

  it("pins the plan's project on every delegate and command step", () => {
    expect(r.steps.every((s) => s.kind === "chat" || s.project === P)).toBe(true);
  });

  it("adds an explicit stop gate on ungated commands and keeps explicit gates", () => {
    expect(r.steps.find((s) => s.id === "test")?.gate).toEqual({ onFail: "stop" });
    expect(r.steps.find((s) => s.id === "lint")?.gate).toEqual({ onFail: { goto: "fix" } });
    expect(r.steps.find((s) => s.id === "research")?.gate).toBeUndefined();
  });

  it("continues the first step on the same agent", () => {
    const by = Object.fromEntries(r.steps.map((s) => [s.id, s.continues]));
    expect(by).toMatchObject({ research: undefined, implement: undefined, review: "research", fix: "implement" });
  });

  it("drops checkpoints and is on demand, schedule-pending, never brain-fed", () => {
    expect(JSON.stringify(r)).not.toContain("checkpoint");
    expect(r).toMatchObject({ enabled: false, cron: PENDING_CRON, schedulePending: true, feedBrain: false, sinks: { notify: true } });
    expect(r.sinks.note).toBeUndefined();
    expect(r.finalStepDigest).toBeUndefined();
    expect(describeRoutineError({ ...r, enabled: true })).toBe(SCHEDULE_PENDING_TEXT);
    const { schedulePending: _s, ...scheduled } = r;
    expect(describeRoutineError({ ...scheduled, enabled: true, cron: "0 7 * * *" })).toBeNull();
  });

  it("maps a note finale to a final chat step digested into the note sink", () => {
    const withNote = planToRoutine({ ...plan, noteFinale: { title: "Ship notes" } }, { name: "ship-it" });
    const last = withNote.steps.at(-1)!;
    expect(last).toMatchObject({ kind: "chat", id: "note-finale" });
    expect(last.instruction).toContain('"Ship notes"');
    expect(last.instruction).not.toMatch(/save_note/);
    expect(withNote).toMatchObject({ finalStepDigest: true, sinks: { note: true, notify: true }, feedBrain: false });
    expect(describeRoutineError(withNote)).toBeNull();
  });

  it("doesn't weaken chatRoutineProblem: a graduated sprout with commands is still no chat draft", () => {
    expect(chatRoutineProblem(r, "desktop", [])).toMatch(/command steps/);
  });

  it("throws on an invalid plan", () => {
    expect(() => planToRoutine({ projectPath: P, steps: [] }, { name: "x" })).toThrow(/invalid plan/);
  });
});
