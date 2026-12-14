import { describe, expect, it } from "vitest";
import type { RoutineStep } from "@bean/core";
import { stepEdgeProblems } from "@bean/core/routine-graph";
import { duplicateStep, moveStep, readOnlyCli, remapStepMissing, removeStep, setStepAlongside, setStepContinues, setStepNext, setStepRoute, stepProblemsText, switchStepKind, withStepIds } from "../src/renderer/components/routines/step-ids.js";

describe("withStepIds", () => {
  it("assigns <skill>-<n>/<kind>-<n> to id-less steps and keeps existing ids through reorder/delete", () => {
    const steps = withStepIds([
      { kind: "delegate", skill: "Code Review", instruction: "a" },
      { kind: "delegate", skill: "code-review", instruction: "b" },
      { kind: "chat", instruction: "c" },
    ]);
    expect(steps.map((s) => s.id)).toEqual(["code-review-1", "code-review-2", "chat-1"]);
    const reordered = withStepIds([steps[2]!, steps[0]!]);
    expect(reordered.map((s) => s.id)).toEqual(["chat-1", "code-review-1"]);
    const added = withStepIds([...reordered, { kind: "delegate", skill: "code-review", instruction: "d" }]);
    expect(added.map((s) => s.id)).toEqual(["chat-1", "code-review-1", "code-review-2"]);
  });

  it("flags a pinned harness this Mac can't run", () => {
    const steps: RoutineStep[] = [
      { kind: "delegate", skill: "s", cli: "codex", instruction: "x" },
      { kind: "chat", instruction: "y" },
    ];
    expect(stepProblemsText(steps, ["claude"], [])).toBe("step 1: codex is not enabled");
    expect(stepProblemsText(steps, ["codex"], [])).toBe("");
    // #1035: a switched-off step skill, on any step kind; an availability problem still wins.
    const skilled: RoutineStep[] = [{ kind: "chat", skill: "off", instruction: "x" }, { kind: "delegate", skill: "off", instruction: "y" }];
    expect(stepProblemsText(skilled, ["claude"], [], new Set(["off"]))).toBe("step 1: skill off is switched off; step 2: skill off is switched off");
    expect(stepProblemsText(skilled, ["claude"], [])).toBe("");
  });
});

describe("duplicateStep", () => {
  const steps: RoutineStep[] = [
    { id: "impl", kind: "delegate", skill: "code", instruction: "implement", timeoutMinutes: 30, next: "ship" },
    { id: "review", kind: "chat", instruction: "review", gate: { onFail: { goto: "impl", maxRounds: 2 } } },
    { id: "ship", kind: "chat", instruction: "ship", gate: { onFail: { goto: "end-1" } } },
    { id: "end-1", kind: "chat", instruction: "end" },
  ];

  it("inserts an exact deep copy below with a fresh id and no edge problems", () => {
    for (let i = 0; i < steps.length; i++) {
      const out = duplicateStep(steps, i);
      expect(out).toHaveLength(steps.length + 1);
      const { id, ...copy } = out[i + 1]!;
      const { id: origId, ...orig } = steps[i]!;
      expect(copy).toEqual(orig);
      expect(id).not.toBe(origId);
      expect(new Set(out.map((s) => s.id)).size).toBe(out.length);
      expect(stepEdgeProblems(out)).toEqual(out.map(() => null));
    }
    const out = duplicateStep(steps, 1);
    (out[2]!.gate!.onFail as { goto: string }).goto = "ship";
    expect(steps[1]!.gate).toEqual({ onFail: { goto: "impl", maxRounds: 2 } });
    expect(out[1]).toBe(steps[1]);
  });

  it("works on legacy id-less steps and twice in a row", () => {
    const once = duplicateStep([{ kind: "chat", instruction: "a" }, { kind: "chat", instruction: "b" }], 0);
    expect(once.map((s) => s.id)).toEqual(["chat-1", "chat-3", "chat-2"]);
    const twice = duplicateStep(once, 0);
    expect(twice.map((s) => s.id)).toEqual(["chat-1", "chat-4", "chat-3", "chat-2"]);
  });
});

describe("group-safe edits", () => {
  // x | a ‖ b ‖ c | y ‖ z — a three-step group then a back-to-back two-step group.
  const steps: RoutineStep[] = [
    { id: "x", kind: "chat", instruction: "x" },
    { id: "a", kind: "chat", instruction: "a" },
    { id: "b", kind: "chat", instruction: "b", alongside: true },
    { id: "c", kind: "chat", instruction: "c", alongside: true },
    { id: "y", kind: "chat", instruction: "y" },
    { id: "z", kind: "chat", instruction: "z", alongside: true },
  ];
  const shape = (out: RoutineStep[]): string => out.map((s) => (s.alongside ? `‖${s.id}` : ` ${s.id}`)).join("").trim();

  it("removeStep keeps the rest of the group together and never pulls the step above in", () => {
    expect(shape(removeStep(steps, 1))).toBe("x b‖c y‖z"); // first member: b becomes the first
    expect(shape(removeStep(steps, 2))).toBe("x a‖c y‖z"); // middle
    expect(shape(removeStep(steps, 3))).toBe("x a‖b y‖z"); // last
    expect(shape(removeStep(steps, 4))).toBe("x a‖b‖c z"); // the next group's first: z doesn't join a‖b‖c
    expect(shape(removeStep(steps, 0))).toBe("a‖b‖c y‖z");
    expect(stepEdgeProblems(removeStep(steps, 4))).toEqual([null, null, null, null, null]);
  });

  it("moveStep moves a member out cleanly and never lets a newcomer join", () => {
    expect(shape(moveStep(steps, 1, 0))).toBe("a x b‖c y‖z"); // first member out: b leads the rest
    expect(shape(moveStep(steps, 2, 0))).toBe("b x a‖c y‖z"); // middle out
    expect(shape(moveStep(steps, 3, 5))).toBe("x a‖b y‖z c"); // last out, past the next group
    expect(shape(moveStep(steps, 3, 2))).toBe("x a‖c‖b y‖z"); // reordered inside its group
    expect(shape(moveStep(steps, 0, 2))).toBe("a‖b x c y‖z"); // a newcomer splits, it doesn't join
    expect(shape(moveStep(steps, 4, 2))).toBe("x a y b‖c z"); // y lands mid-group: splits it; z stays out
  });

  it("duplicateStep's copy of any member joins the group", () => {
    for (const i of [1, 2, 3]) {
      const out = duplicateStep(steps, i);
      expect(out[i + 1]!.alongside).toBe(true);
      expect(shape(out).split(" ")).toHaveLength(3); // x, one four-step group, y‖z
    }
    expect(duplicateStep(steps, 4)[5]!.alongside).toBe(true);
    expect(duplicateStep(steps, 0)[1]!.alongside).toBeUndefined();
  });

  it("setStepAlongside never strips the step above's edge — the problem shows on it", () => {
    const gated: RoutineStep[] = [
      { id: "a", kind: "chat", instruction: "a", gate: { onFail: "stop" } },
      { kind: "chat", instruction: "b" },
    ];
    const out = setStepAlongside(gated, 1, true);
    expect(out[0]!.gate).toEqual({ onFail: "stop" });
    expect(out[1]).toMatchObject({ alongside: true, id: "chat-1" });
    expect(stepEdgeProblems(out)[0]).toMatch(/runs alongside it, so it can't have a gate/);
    expect(setStepAlongside(out, 1, false)[1]!.alongside).toBeUndefined();
  });
});

describe("remapStepMissing", () => {
  const steps = withStepIds(Array.from({ length: 11 }, (_, i) => ({ kind: "chat" as const, instruction: `s${i}` })));
  const q = (field: string) => ({ field, question: field });

  it("moves questions with their step on reorder and drops them on remove", () => {
    const missing = [q("steps.0.project"), q("steps.2"), q("cron")];
    const reordered = [steps[2]!, steps[0]!, steps[1]!];
    expect(remapStepMissing(missing, steps.slice(0, 3), reordered).map((m) => m.field)).toEqual(["steps.1.project", "steps.0", "cron"]);
    const removed = [steps[1]!, steps[2]!];
    expect(remapStepMissing(missing, steps.slice(0, 3), removed).map((m) => m.field)).toEqual(["steps.1", "cron"]);
  });

  it("keeps the original's question on duplicate, none on the copy; an edit answers it", () => {
    const before = steps.slice(0, 2);
    const after = duplicateStep(before, 0);
    expect(remapStepMissing([q("steps.0"), q("steps.1")], before, after).map((m) => m.field)).toEqual(["steps.0", "steps.2"]);
    const edited = [{ ...before[0]!, instruction: "changed" }, before[1]!];
    expect(remapStepMissing([q("steps.0"), q("steps.1")], before, edited).map((m) => m.field)).toEqual(["steps.1"]);
  });

  it("keeps steps.1 and steps.10 apart and drops out-of-range indexes", () => {
    const after = [steps[10]!, ...steps.slice(0, 10)];
    expect(remapStepMissing([q("steps.1"), q("steps.10"), q("steps.99"), q("sinks")], steps, after).map((m) => m.field))
      .toEqual(["steps.2", "steps.0", "sinks"]);
  });

  it("uses the first index for a duplicated id", () => {
    const dup = [steps[0]!, { ...steps[0]! }];
    expect(remapStepMissing([q("steps.1")], dup, [steps[1]!, ...dup]).map((m) => m.field)).toEqual(["steps.1"]);
  });
});

describe("setStepNext", () => {
  const steps: RoutineStep[] = [
    { kind: "chat", instruction: "a" },
    { kind: "chat", instruction: "b" },
    { kind: "chat", instruction: "c" },
  ];

  it("points next at a later step by id, at end, or clears it", () => {
    const toLast = setStepNext(steps, 0, 2);
    expect(toLast[0]!.next).toBe("chat-3");
    expect(stepEdgeProblems(toLast)).toEqual([null, null, null]);
    expect(setStepNext(toLast, 0, "end")[0]!.next).toBe("end");
    expect("next" in setStepNext(toLast, 0, undefined)[0]!).toBe(false);
  });

  it("a reorder that makes next point backward shows the inline problem", () => {
    const [a, b, c] = setStepNext(steps, 0, 2);
    expect(stepEdgeProblems([c!, a!, b!])[1]).toMatch(/later step/);
  });
});

describe("setStepRoute", () => {
  const steps: RoutineStep[] = [
    { kind: "chat", instruction: "a", gate: { onFail: "stop" }, next: "end" },
    { kind: "chat", instruction: "b" },
    { kind: "chat", instruction: "c" },
  ];

  it("sets a route in place of gate and next, and clears it", () => {
    const routed = setStepRoute(steps, 0, { paths: [{ when: "x", goto: "chat-2" }, { when: "y", goto: "end" }] });
    expect(routed[0]).toEqual({ kind: "chat", id: "chat-1", instruction: "a", route: { paths: [{ when: "x", goto: "chat-2" }, { when: "y", goto: "end" }] } });
    expect(stepEdgeProblems(routed)).toEqual([null, null, null]);
    expect("route" in setStepRoute(routed, 0, undefined)[0]!).toBe(false);
  });

  it("a duplicate keeps the route", () => {
    const routed = setStepRoute(steps, 0, { paths: [{ when: "x", goto: "chat-3" }, { when: "y", goto: "end" }] });
    expect(duplicateStep(routed, 0)[1]!.route).toEqual(routed[0]!.route);
  });
});

describe("continues", () => {
  const d = (extra: Partial<RoutineStep> = {}): RoutineStep => ({ kind: "delegate", skill: "code", cli: "claude", instruction: "x", ...extra } as RoutineStep);

  it("setStepContinues assigns ids first, then sets and clears the target", () => {
    const set = setStepContinues([d(), d()], 1, 0);
    expect(set.map((s) => s.id)).toEqual(["code-1", "code-2"]);
    expect(set[1]).toMatchObject({ continues: "code-1" });
    expect(stepEdgeProblems(set)).toEqual([null, null]);
    expect("continues" in setStepContinues(set, 1, undefined)[1]!).toBe(false);
  });

  it("duplicating into a group drops continues; a plain copy keeps it", () => {
    const steps = [d({ id: "a" }), d({ id: "b", continues: "a" }), d({ id: "c", continues: "a", alongside: true })];
    const grouped = duplicateStep(steps, 1);
    expect(grouped[2]).toMatchObject({ alongside: true });
    expect("continues" in grouped[2]!).toBe(false);
    expect(stepEdgeProblems(grouped)[2]).toBeNull();
    const plain = duplicateStep([d({ id: "a" }), d({ id: "b", continues: "a" })], 1);
    expect(plain[2]).toMatchObject({ continues: "a" });
  });

  it("switching to a non-delegate kind drops it; picking the same kind keeps the step", () => {
    const step = d({ id: "b", continues: "a" });
    expect("continues" in switchStepKind(step, "chat")).toBe(false);
    expect("continues" in switchStepKind(step, "command")).toBe(false);
    // A builder-flagged read-only / fresh ask on a command step moves into the delegate it becomes.
    const flagged = { kind: "command", id: "c", command: "x", mode: "plan", freshContext: true } as unknown as RoutineStep;
    expect(switchStepKind(flagged, "delegate")).toMatchObject({ kind: "delegate", mode: "plan", freshContext: true });
    expect(switchStepKind(step, "delegate")).toBe(step);
  });

  it("switching a skill-less step to delegate leaves the skill out, not empty", () => {
    expect("skill" in switchStepKind({ kind: "chat", id: "a", instruction: "x" }, "delegate")).toBe(false);
    expect(switchStepKind({ kind: "chat", id: "a", skill: "s", instruction: "x" }, "delegate")).toMatchObject({ kind: "delegate", skill: "s" });
  });
});

describe("read-only and fresh-context steps (#1388)", () => {
  const step: RoutineStep = { kind: "delegate", id: "v", cli: "claude", instruction: "verify", mode: "plan", freshContext: true };

  it("readOnlyCli keeps claude/codex and pins claude (if enabled) else codex for anything else", () => {
    expect(readOnlyCli("codex", ["claude"])).toBe("codex");
    expect(readOnlyCli("claude", [])).toBe("claude");
    expect(readOnlyCli(undefined, ["codex", "claude"])).toBe("claude");
    expect(readOnlyCli("opencode", ["codex", "opencode"])).toBe("codex");
    expect(readOnlyCli("agy", [])).toBe("codex");
  });

  it("switchStepKind drops mode and freshContext away from delegate; duplicateStep keeps them", () => {
    for (const kind of ["chat", "command"] as const) {
      const out = switchStepKind(step, kind);
      expect("mode" in out || "freshContext" in out).toBe(false);
    }
    expect(duplicateStep([step], 0)[1]).toMatchObject({ mode: "plan", freshContext: true });
  });
});
