import { describe, expect, it } from "vitest";
import { describePlanError, type InteractivePlan, type PlanStep } from "../src/plan-grant.js";
import { restOfPlan } from "../src/plan-progress.js";

const agent = (id: string, over: object = {}): PlanStep => ({ kind: "delegate", id, cli: "claude", instruction: `do ${id}`, ...over });
const check = (id: string, over: object = {}): PlanStep => ({ kind: "command", id, command: `run ${id}`, ...over });
const planOf = (...steps: PlanStep[]): InteractivePlan => ({ projectPath: "/p", steps, noteFinale: { title: "What happened" } });
const back = (goto: string) => ({ gate: { onFail: { goto, maxRounds: 2 } } });

describe("going on from an interrupted plan (#1793)", () => {
  it("keeps the interrupted step and those after it, with their gates and checkpoints", () => {
    const plan = planOf(agent("a"), check("b"), agent("c"), check("d", back("c")), agent("ship", { checkpoint: "push" }));
    expect(restOfPlan(plan, 2)).toEqual({ plan: { ...plan, steps: plan.steps.slice(2) } });
    expect(restOfPlan(plan, 4).plan.steps).toEqual([plan.steps[4]]);
    expect(restOfPlan(plan, 0)).toEqual({ plan });
  });

  it("offers the whole plan when a step left goes back to, or continues, an earlier one", () => {
    const loop = planOf(agent("a"), check("b"), check("c", back("a")));
    expect(restOfPlan(loop, 1)).toEqual({ plan: loop, why: "Step 3 goes back to step 1 when it fails, so the plan can only run again as a whole." });
    const session = planOf(agent("a"), check("b"), agent("c", { continues: "a" }));
    expect(restOfPlan(session, 2)).toEqual({ plan: session, why: "Step 3 continues step 1's session, so the plan can only run again as a whole." });
  });

  it("always leaves a plan the host accepts", () => {
    for (const plan of [
      planOf(agent("a"), check("b", back("a")), agent("c", { continues: "a" }), check("d", { gate: { onFail: "stop" } })),
      planOf(agent("a"), agent("b", { gate: { onFail: { goto: "d" } } }), check("c"), agent("d", { continues: "b" }), check("e", back("d"))),
    ]) {
      expect(describePlanError(plan)).toBeNull();
      for (const i of plan.steps.keys()) expect(describePlanError(restOfPlan(plan, i).plan)).toBeNull();
    }
  });
});
