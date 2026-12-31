// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import type { InteractivePlan, PlanProgress } from "@bean/core";
import type { PlanStateEvent } from "@bean/host";
import { didOn, endedAgents, failLine, planAsk, PlanBar, PlanCard, PlanRail, railWhere, reassignAsk, sproutDisclosure, withProgress } from "../src/renderer/components/chat/PlanCard.js";
import { AgentPill } from "../src/renderer/components/chat/AgentPill.js";
import { planAgain } from "../src/renderer/components/chat/chat-cards.js";
import { activePlan, adoptPlan, offeredPlan, planCardFor, planRows, railPlan, withReassigned } from "../src/renderer/components/chat/ChatSession.js";
import { closeCard } from "../src/renderer/components/chat/ChatWindow.js";
import { cardItemRecord } from "../src/renderer/components/chat/agent-mode.js";
import { restoreItems } from "../src/renderer/components/chat/chat-thread.js";
import type { ChatItem } from "../src/renderer/shared/chat-types.js";

type PlanItem = Extract<ChatItem, { kind: "plan" }>;

const plan: InteractivePlan = {
  projectPath: "/dev/bean",
  steps: [
    { kind: "delegate", id: "impl", cli: "claude", instruction: "implement the parser" },
    { kind: "command", id: "test", command: "pnpm test &&\n  pnpm typecheck", gate: { onFail: { goto: "impl", maxRounds: 3 } } },
    { kind: "delegate", id: "push", cli: "codex", instruction: "push the branch", checkpoint: "push" },
  ],
  noteFinale: { title: "Parser run" },
};
const ev = (over: Partial<PlanStateEvent> = {}): PlanStateEvent => ({
  mountId: "m", planId: "p1", generation: 1, state: "running", stepIndex: 0,
  steps: [{ id: "impl", status: "running", rounds: 0 }, { id: "test", status: "pending", rounds: 0 }, { id: "push", status: "pending", rounds: 0 }],
  active: { kind: "delegate", agent: "claude" }, cause: "system", ...over,
});
const runOf = ({ mountId: _m, planId: _p, command: _c, ...run }: PlanStateEvent): PlanItem["run"] => run;
const card = (over: Partial<PlanItem> = {}): PlanItem => ({ kind: "plan", id: "c1", plan, state: "pending", ...over });
const noop = (): void => {};
const whereOf = (item: PlanItem) => ({ cardId: item.id, planId: item.planId, state: item.run?.state ?? "starting" as const, generation: item.run?.generation ?? 0,
  ...(item.run?.expiresAt ? { expiresAt: item.run.expiresAt } : {}), ...(item.run?.stepIndex != null ? { stepIndex: item.run.stepIndex } : {}), totalSteps: item.plan.steps.length });
const barOf = (item: PlanItem, over: object = {}): HTMLElement => {
  const root = document.createElement("div");
  act(() => render(h(PlanBar, { item, at: whereOf(item), agents: [], onReassign: async () => {}, onControl: noop, ...over }), root));
  return root;
};
const mount = (item: PlanItem, can: { canOpenNote: boolean; canGraduate: boolean } = { canOpenNote: true, canGraduate: true }): HTMLElement => {
  const root = document.createElement("div");
  act(() => render(h(PlanCard, {
    item, projectName: "bean", ...can, onStart: noop, onCancel: noop, onContinue: async () => {}, onUndoNote: noop, onOpenNote: noop,
    onGraduate: async () => undefined, onSetSchedule: noop,
  }), root));
  return root;
};
const buttons = (root: HTMLElement): string[] => [...root.querySelectorAll("button")].map((b) => b.textContent ?? "");

describe("PlanCard (#1456)", () => {
  it("a pending card: numbered steps, full multiline command, loop bound, checkpoint, note finale, disclosure", () => {
    const root = mount(card());
    expect(root.querySelectorAll("li")).toHaveLength(4);
    expect(root.querySelector("code")?.textContent).toBe("pnpm test &&\n  pnpm typecheck");
    expect(root.textContent).toContain("if it fails, back to 1 · max 3");
    expect(root.textContent).toContain("asks before it runs");
    expect(root.textContent).toContain('Save new note "Parser run"');
    expect(root.textContent).toContain("permissions bypassed");
    expect(root.textContent).toContain("Keeps running if you close this window. Waits up to 24 hours at each approval.");
    expect(buttons(root)).toEqual(["Start", "Cancel"]);
    expect(root.querySelector("[role=status]")).toBeNull();
  });

  it("running: the rows update in place; a re-run shows its round", () => {
    const root = mount(card({ state: "started", planId: "p1", run: runOf(ev({
      stepIndex: 1, steps: [{ id: "impl", status: "passed", rounds: 2 }, { id: "test", status: "running", rounds: 1 }, { id: "push", status: "pending", rounds: 0 }],
      active: { kind: "command", command: "pnpm test" },
    })) }));
    expect(root.querySelector("[role=status]")?.firstChild?.textContent).toBe("Running");
    expect(root.textContent).toContain("done");
    expect(root.textContent).toContain("round 2/3");
    expect(buttons(root)).toEqual([]);
  });

  it("finished: the note receipt; Open and Save as Sprout each gated on their own op (#1540)", () => {
    const done = card({ state: "started", planId: "p1", run: runOf(ev({ state: "done", stepIndex: null, note: { slug: "n", title: "Parser run", version: 1 } })) });
    const local = mount(done);
    expect(local.textContent).toContain("Note saved");
    expect(buttons(local)).toEqual(["Open", "Undo", "Save as Sprout"]);
    // A remote core mid-stack: planGraduate runs there, listNotes doesn't yet.
    expect(buttons(mount(done, { canOpenNote: false, canGraduate: true }))).toEqual(["Undo", "Save as Sprout"]);
    expect(buttons(mount(done, { canOpenNote: true, canGraduate: false }))).toEqual(["Open", "Undo"]);
    expect(buttons(mount(done, { canOpenNote: false, canGraduate: false }))).toEqual(["Undo"]);
    // A restored card (no grant) controls nothing.
    expect(buttons(mount({ ...done, planId: undefined }))).toEqual(["Open"]);
  });

  it("a forward gate jumps ahead, unbounded; only a backward one loops with a max", () => {
    const steps = plan.steps;
    expect(failLine({ kind: "delegate", id: "a", cli: "claude", instruction: "x", gate: { onFail: { goto: "push" } } }, [steps[0]!, { kind: "delegate", id: "a", cli: "claude", instruction: "x" }, steps[2]!]))
      .toBe("if it fails, skip to 3");
  });

  it("Save as Sprout says what changes: no approvals, and a note only when the plan writes one", () => {
    expect(sproutDisclosure(plan)).toContain("won't ask before the step that asks for approval");
    expect(sproutDisclosure(plan)).toContain("living note");
    const bare = { projectPath: "/p", steps: [plan.steps[0]!] };
    expect(sproutDisclosure(bare)).not.toMatch(/note|approval/);
  });

  it("a note that wasn't written: not a green Finished, and the reason shows", () => {
    const root = mount(card({ state: "started", planId: "p1", run: runOf(ev({ state: "done", stepIndex: null, reason: "The note wasn't written: quota" })) }));
    expect(root.querySelector("[role=status]")?.className).toContain("--idle");
    expect(root.querySelector("[role=status]")?.firstChild?.textContent).toBe("Finished — no note");
    expect(root.textContent).toContain("The note wasn't written: quota");
  });

  it("an expired plan names its step on the card and rail, has no bar, and survives a restore (#1642)", () => {
    const e = ev({ state: "interrupted", stepIndex: null, active: undefined, expired: { stepIndex: 2 }, reason: "Expired at step 3 after 24 hours without approval." });
    const live = card({ state: "started", planId: "p1", run: runOf(e) });
    const [restored] = restoreItems(JSON.parse(JSON.stringify([live]))) as PlanItem[];
    for (const item of [live, restored!]) {
      const root = mount(item);
      expect(root.querySelector("[role=status]")?.firstChild?.textContent).toBe("Expired");
      expect(root.textContent).toContain("Expired at step 3 after 24 hours without approval.");
      expect(railWhere(item)).toBe("Expired · step 3 of 3");
      expect(barOf(item).textContent).toBe("");
    }
  });

  it("the bar and the card say when a waiting plan ends, in a warning tone for its last hour", () => {
    vi.useFakeTimers({ now: new Date(2026, 11, 26, 9, 14) });
    try {
      const expiresAt = new Date(2026, 11, 27, 9, 14).getTime();
      const on = (state: PlanStateEvent["state"]) => card({ state: "started", planId: "p1", run: runOf(ev({ state, stepIndex: 2, active: undefined, expiresAt })) });
      const roots = [barOf(on("checkpoint")), mount(on("checkpoint")), mount(on("paused"))];
      const all = (selector: string) => roots.map((root) => root.querySelector(selector)?.textContent);
      expect(all(".bean-plan-expiry")).toEqual(Array(3).fill("expires tomorrow 9:14"));
      act(() => { vi.advanceTimersByTime(22 * 3_600_000); });
      expect(all(".bean-plan-expiry")).toEqual(Array(3).fill("expires today 9:14"));
      expect(all(".bean-plan-expiry--soon")).toEqual(Array(3).fill(undefined));
      act(() => { vi.advanceTimersByTime(3_660_000); });
      expect(all(".bean-plan-expiry--soon")).toEqual(Array(3).fill("expires today 9:14"));
      expect(mount(on("interrupted")).querySelector(".bean-plan-expiry")).toBeNull(); // over: nothing left to expire
    } finally { vi.useRealTimers(); }
  });

  it("says where it was started; one the core can't be asked about says why, with nothing to press", () => {
    expect(mount(card({ state: "started", planId: "p1", actedBy: "ios", run: runOf(ev()) })).textContent).toContain("Started on iPhone");
    expect(mount(card({ actedBy: "ios" })).textContent).not.toContain("Started on");
    const root = mount(card(), { canOpenNote: true, canGraduate: false, blocked: "Update Bean." } as never);
    expect(root.textContent).toContain("Update Bean.");
    expect(root.querySelector("button")!.disabled).toBe(true);
    const bar = barOf(card({ state: "started", planId: "p1", run: runOf(ev()) }), { blocked: "Update Bean." });
    expect([...bar.querySelectorAll("button")].every((b) => b.disabled)).toBe(true);
  });

  it("a press names what this window shows", () => {
    const on = (over: Partial<PlanStateEvent>) => card({ state: "started", planId: "p1", run: runOf(ev({ generation: 4, ...over })) });
    expect(planAsk(card({ state: "starting" }), "stop")).toEqual({ do: "stop", cardId: "c1" });
    expect(planAsk(card({ state: "starting" }), "pause")).toBeUndefined();
    expect(planAsk(on({}), "stop")).toEqual({ do: "stop", planId: "p1" });
    expect(planAsk(on({}), "pause")).toEqual({ do: "pause", planId: "p1", generation: 4, state: "running", stepId: "impl" });
    expect(planAsk(on({ state: "checkpoint", stepIndex: 2 }), "approve")).toEqual({ do: "approve", planId: "p1", stepId: "push", generation: 4 });
    expect(planAsk(on({ state: "paused" }), "skip")).toEqual({ do: "skip", planId: "p1", generation: 4 });
    expect(planAsk(on({ state: "done", stepIndex: null, note: { slug: "n", title: "N", version: 1 } }), "undoNote")).toEqual({ do: "undoNote", planId: "p1", version: 1 });
    expect(didOn("approve", "windows")).toBe("Approved on Windows");
  });

  it("names the agents a waiting plan reopens: they ran, they are needed again, and have no session", () => {
    const steps = [{ id: "impl", status: "passed" as const, rounds: 1 }, { id: "test", status: "waiting" as const, rounds: 0 }, { id: "push", status: "pending" as const, rounds: 0 }];
    const at = (over: Partial<PlanStateEvent>) => card({ state: "started", planId: "p1", run: runOf(ev({ state: "paused", stepIndex: 1, steps, ...over })) });
    expect(endedAgents(at({}), [])).toEqual(["claude"]); // the check goes back to it; codex never ran
    expect(endedAgents(at({}), ["claude"])).toEqual([]);
    expect(endedAgents(at({ state: "running" }), [])).toEqual([]);
    expect(endedAgents(at({ state: "checkpoint", stepIndex: 2 }), [])).toEqual([]); // only codex is left
  });

  it("the bar: progress and controls by state; gone once the plan ends", () => {
    const bar = (item: PlanItem): string => barOf(item).textContent ?? "";
    expect(bar(card({ state: "starting" }))).toBe("●Starting the plan…Stop");
    expect(bar(card({ state: "started", planId: "p1", run: runOf(ev()) }))).toBe("●Step 1 of 3 · Claude Code workingPauseStop");
    expect(bar(card({ state: "started", planId: "p1", run: runOf(ev({ state: "checkpoint", stepIndex: 2, active: undefined })) })))
      .toBe("●Step 3 of 3 · Waiting for approvalContinueStop");
    expect(bar(card({ state: "started", planId: "p1", run: runOf(ev({ state: "paused", active: undefined, reason: "Paused — you took over in the chat." })) })))
      .toBe("●Step 1 of 3 · Paused — you took over in the chat.ResumeSkipStop");
    expect(bar(card({ state: "started", planId: "p1", run: runOf(ev({ state: "done", stepIndex: null })) }))).toBe("");
    // The fix loop ran out of rounds: One more (back to the fix step), Skip, End.
    const out = { id: "test", status: "failed" as const, rounds: 3 };
    const exhaustedRun = (exhausted: boolean) => runOf(ev({ state: "paused", stepIndex: 1, active: undefined, reason: "step test still failed after 3 rounds",
      steps: [{ id: "impl", status: "passed", rounds: 3 }, out, { id: "push", status: "pending", rounds: 0 }], ...(exhausted ? { exhausted: true as const } : {}) }));
    expect(bar(card({ state: "started", planId: "p1", run: exhaustedRun(true) })))
      .toBe("●Step 2 of 3 · step test still failed after 3 roundsOne moreSkipEnd");
    // Rounds alone don't make it One more: only the host's `exhausted` (this pause is the gate running out).
    expect(bar(card({ state: "started", planId: "p1", run: exhaustedRun(false) }))).toContain("RetrySkipStop");
    // A check paused mid-run may have finished: Run again says it repeats it.
    expect(bar(card({ state: "started", planId: "p1", run: runOf(ev({ state: "paused", stepIndex: 1, active: undefined, reason: "Paused by you.",
      steps: [{ id: "impl", status: "passed", rounds: 1 }, { id: "test", status: "pending", rounds: 0 }, { id: "push", status: "pending", rounds: 0 }] })) })))
      .toContain("may have finished meanwhile; Run again repeats itRun againSkipStop");
  });
});

describe("a step given to another agent (#1850)", () => {
  const swapped = { reassigned: [{ stepId: "impl", from: "claude" as const, cli: "opencode" as const }] };

  it("the card's plan follows the push, and goes back when the first agent gets the step again", () => {
    const e = ev({ planId: "p2", replaces: "p1", generation: 2, ...swapped, active: { kind: "delegate", agent: "opencode" } });
    const before = card({ state: "started", planId: "p1", run: runOf(ev()) });
    const after = withReassigned(before, e);
    expect(after.plan.steps.map((s) => (s.kind === "delegate" ? s.cli : s.id))).toEqual(["opencode", "test", "codex"]);
    expect(before.plan).toEqual(plan); // the shared plan object is never written to
    expect(planRows(after, e, undefined, "Bean").rows[0]).toMatchObject({ text: "Bean → opencode" });
    expect(withReassigned({ ...after, run: runOf(e) }, ev({ generation: 3 })).plan).toEqual(plan);
  });

  it("only that step reads (was …), also once ended and after a save and restore", () => {
    const e = ev({ state: "done", stepIndex: null, active: undefined, ...swapped });
    const ended = { ...withReassigned(card({ state: "started", planId: "p2" }), e), run: runOf(e) };
    const [restored] = restoreItems(JSON.parse(JSON.stringify([ended]))) as PlanItem[];
    for (const item of [ended, restored!]) {
      expect([...mount(item).querySelectorAll(".bean-plan-step-label")].map((x) => x.textContent)).toEqual(["opencode (was Claude Code)", "Check", "Codex", "Note"]);
    }
  });

  it("the question names the steps the picked agent already did here", () => {
    const step = (id: string, cli: "claude" | "codex") => ({ kind: "delegate" as const, id, cli, instruction: "x" });
    const ask = (rounds: number[]): string => reassignAsk(card({
      plan: { projectPath: "/p", steps: [step("a", "codex"), step("b", "codex"), step("c", "claude")] },
      run: runOf(ev({ state: "paused", stepIndex: 2, steps: ["a", "b", "c"].map((id, i) => ({ id, status: "pending", rounds: rounds[i]! })) })),
    }), 2, "claude", "codex");
    const base = "Run step 3 with Codex instead of Claude Code? Claude Code may have left partial changes in the project.";
    expect(ask([0, 0, 0])).toBe(base);
    expect(ask([0, 1, 0])).toBe(`${base} Codex also did step 2.`);
    expect(ask([1, 2, 0])).toBe(`${base} Codex also did steps 1 and 2.`);
  });
});

describe("continuing an expired plan (#1643)", () => {
  const expired = (over: Partial<PlanStateEvent> = {}): PlanItem => card({ state: "started", planId: "p1",
    run: runOf(ev({ state: "interrupted", stepIndex: null, active: undefined, expired: { stepIndex: 2 }, continuable: true, ...over })) });

  it("one button and the note, only while the host offers it; off while the request is in flight", async () => {
    let answer = (): void => {};
    const root = document.createElement("div");
    act(() => render(h(PlanCard, { item: expired(), projectName: "bean", canOpenNote: true, canGraduate: true, onStart: noop, onCancel: noop, onUndoNote: noop,
      onOpenNote: noop, onGraduate: async () => undefined, onSetSchedule: noop, onContinue: () => new Promise<void>((r) => { answer = r; }) }), root));
    expect(buttons(root)).toEqual(["Continue from step 3…"]);
    expect(root.textContent).toContain("The project may have changed since the earlier steps ran.");
    const button = root.querySelector("button")!;
    act(() => button.click());
    expect(button.disabled).toBe(true);
    await act(async () => { answer(); });
    expect(button.disabled).toBe(false);
    for (const item of [expired({ continuable: undefined }), card({ ...expired(), planId: undefined })]) {
      expect(buttons(mount(item))).toEqual([]);
      expect(mount(item).textContent).not.toContain("may have changed");
    }
  });

  it("isn't an active plan; a push that replaces it finds its card, and a newer plan ends the offer", () => {
    const c = expired();
    expect(activePlan([c])).toBeUndefined();
    expect(offeredPlan([c])).toBe(c);
    expect(planCardFor([c], ev({ planId: "p2", replaces: "p1" }))).toBe(c);
    expect(planCardFor([c], ev({ planId: "p2", replaces: "p0" }))).toBeUndefined();
    expect(planCardFor([c], ev({ planId: "p2" }))).toBeUndefined();
    const items = adoptPlan([c, card({ id: "c2", state: "starting", error: "x" })], "c2", "p2") as PlanItem[];
    expect(items[1]).toEqual(card({ id: "c2", state: "started", planId: "p2" }));
    expect(offeredPlan(items)).toBeUndefined();
    expect(items[0]!.run).toMatchObject({ state: "interrupted", expired: { stepIndex: 2 } });
  });
});

describe("PlanRail", () => {
  const started = (over: Partial<PlanStateEvent> = {}, id = "c1"): PlanItem => card({ id, state: "started", planId: `p-${id}`, run: runOf(ev(over)) });
  const done = { state: "done" as const, stepIndex: null, active: undefined };
  /** A 400px transcript at y=100 with the card's top at `top` in it; `move` scrolls the card. */
  const rail = (item: PlanItem, top = -300) => {
    const scroller = document.createElement("div");
    const cardEl = scroller.appendChild(document.createElement("div"));
    cardEl.dataset.itemId = item.id;
    const box = { height: 400, top };
    scroller.getBoundingClientRect = () => ({ top: 100, bottom: 100 + box.height, height: box.height }) as DOMRect;
    cardEl.getBoundingClientRect = () => (box.height ? { top: 100 + box.top, bottom: 300 + box.top, height: 200 } : { top: 0, bottom: 0, height: 0 }) as DOMRect;
    const root = document.createElement("div");
    let shows = 0;
    const show = (it: PlanItem): void => act(() => render(h(PlanRail, { item: it, items: [it], scrollRef: { current: scroller }, onShow: () => { shows++; } }), root));
    const move = (to: number, height = 400): void => { Object.assign(box, { top: to, height }); act(() => { scroller.dispatchEvent(new Event("scroll")); }); };
    show(item);
    move(top);
    return { root, show, move, shows: () => shows, button: () => root.querySelector("button") };
  };

  it("a node and a word per status, and the loop's round", () => {
    const steps = (["passed", "running", "waiting", "failed", "pending", "skipped"] as const).map((status, i) => ({ id: `s${i}`, status, rounds: i === 1 ? 1 : 0 }));
    const item: PlanItem = { ...started({ steps, stepIndex: 1 }), plan: { projectPath: "/p", steps: steps.map(({ id }, i) => (i === 1
      ? { kind: "command", id, command: "pnpm test", gate: { onFail: { goto: "s0", maxRounds: 3 } } }
      : { kind: "delegate", id, cli: "claude", instruction: "do it" })) } };
    const { root } = rail(item);
    expect([...root.querySelectorAll(".bean-plan-rail-node")].map((n) => n.textContent)).toEqual(["✓", "2", "!", "✕", "5", "–"]);
    expect([...root.querySelectorAll(".bean-plan-rail-text")].map((n) => [...n.children].map((c) => c.textContent))).toEqual([
      ["Claude Code", "do it", "done"], ["Check", "pnpm test", "round 2/3"], ["Claude Code", "do it", "waiting for you"],
      ["Claude Code", "do it", "failed"], ["Claude Code", "do it", ""], ["Claude Code", "do it", "skipped"],
    ]);
    expect(root.querySelector("[role=status]")).toBeNull(); // PlanBar is the live region
  });

  it("names the agent a step has now (#1850)", () => {
    const e = ev({ reassigned: [{ stepId: "impl", from: "claude", cli: "opencode" }] });
    const { root } = rail({ ...withReassigned(started(), e), run: runOf(e) });
    expect(root.querySelector(".bean-plan-rail-text .bean-plan-step-label")?.textContent).toBe("opencode");
  });

  it("the footer per state", () => {
    expect(railWhere(card({ state: "starting" }))).toBe("Starting… · 3 steps");
    expect(railWhere(started({ stepIndex: 2 }))).toBe("Running · step 3 of 3");
    expect(railWhere(started({ state: "paused", stepIndex: 1 }))).toBe("Paused · step 2 of 3");
    expect(railWhere(started({ state: "checkpoint", stepIndex: 2 }))).toBe("Waiting for you · step 3 of 3");
    expect(railWhere(started(done))).toBe("Finished · 3 steps");
    expect(railWhere(started({ ...done, state: "failed", steps: [{ id: "impl", status: "passed", rounds: 0 }, { id: "test", status: "failed", rounds: 1 }, { id: "push", status: "pending", rounds: 0 }] })))
      .toBe("Failed · step 2 of 3");
    expect(railWhere(started({ ...done, state: "stopped" }))).toBe("Stopped · 3 steps");
    expect(railWhere(started({ ...done, state: "interrupted" }))).toBe("Interrupted · 3 steps");
  });

  it("shows from the start, wherever the card is; one labelled button jumps to it", () => {
    const r = rail(card({ state: "starting" }), 0); // the card in full view
    expect(r.button()?.getAttribute("aria-label")).toBe("Plan: Starting… · 3 steps. Show plan");
    r.show(started());
    expect(r.button()?.getAttribute("aria-label")).toBe("Plan: Running · step 1 of 3. Show plan");
    r.button()!.click();
    expect(r.shows()).toBe(1);
    for (const top of [-300, -100, 500]) { // above, partly in view, below
      r.move(top);
      expect(r.button()).not.toBeNull();
    }
  });

  it("goes when the plan ends with its card in view", () => {
    const r = rail(started(), 0);
    expect(r.button()).not.toBeNull();
    r.show(started(done));
    r.move(0);
    expect(r.button()).toBeNull();
  });

  it("stays once the plan ends off screen, and goes for good once the card was seen", () => {
    const r = rail(started());
    r.show(started(done));
    r.move(-300);
    expect(r.button()?.getAttribute("aria-label")).toBe("Plan: Finished · 3 steps. Show plan");
    r.move(0, 0); // a hidden chat measures zero: not seen
    r.move(-190); // a 10px sliver: not seen
    r.move(-300);
    expect(r.button()).not.toBeNull();
    r.move(0);
    r.move(-300);
    expect(r.button()).toBeNull();
  });

  it("comes back when an expired plan seen in view is continued (#1643)", () => {
    const r = rail(started({ state: "interrupted", stepIndex: null, active: undefined, expired: { stepIndex: 2 } }), 0);
    expect(r.button()).toBeNull();
    r.show(started({ state: "checkpoint", stepIndex: 2, active: undefined }));
    r.move(-300);
    expect(r.button()?.getAttribute("aria-label")).toBe("Plan: Waiting for you · step 3 of 3. Show plan");
  });

  it("a plan that ended while the window was away is seen on return, not before", () => {
    const r = rail(started(done), -300);
    let away = true;
    Object.defineProperty(document, "hidden", { configurable: true, get: () => away });
    try {
      r.move(0);
      r.move(-300);
      expect(r.button()).not.toBeNull();
      r.move(0);
      away = false;
      act(() => { document.dispatchEvent(new Event("visibilitychange")); });
      r.move(-300);
      expect(r.button()).toBeNull();
    } finally { delete (document as { hidden?: boolean }).hidden; }
  });

  it("a plan started but not pushed yet isn't an ended one: seeing its card keeps the rail", () => {
    const r = rail(card({ state: "started", planId: "p1" }), 0);
    r.show(started());
    r.move(-300);
    expect(r.button()).not.toBeNull();
  });

  it("follows the active plan, keeps it once ended, moves to a newer one; never a restored ended plan", () => {
    const ended = started(done);
    expect(railPlan([ended], undefined)).toBeUndefined();
    expect(railPlan([started()], undefined)?.id).toBe("c1");
    expect(railPlan([ended], "c1")).toBe(ended);
    expect(railPlan([ended, card({ id: "c2" })], "c1")?.id).toBe("c1"); // a proposal isn't running yet
    expect(railPlan([ended, started({}, "c2")], "c1")?.id).toBe("c2");
    expect(railPlan([card()], "c1")).toBeUndefined(); // its start failed: back to a proposal
  });
});

describe("plan rows and work", () => {
  it("one collapsed Bean → Agent row per dispatch; a check's output open only on a fail", () => {
    const c = card({ state: "started", planId: "p1" });
    const first = planRows(c, ev(), undefined, "Bean");
    expect(first.rows).toEqual([expect.objectContaining({ kind: "status", text: "Bean → Claude Code", details: ["implement the parser"] })]);
    expect(planRows(c, ev(), first.key, "Bean").rows).toEqual([]); // the same dispatch pushed again
    expect(planRows(c, ev({ generation: 2 }), first.key, "Bean").rows).toHaveLength(1); // a Resume re-sends
    const failed = planRows(c, ev({ state: "paused", active: undefined, command: { stepId: "test", exitCode: 1, tail: "2 failing\n" } }), first.key, "Bean");
    expect(failed.rows).toEqual([{ kind: "status", id: expect.any(String), tone: "error", text: "Check failed (exit 1) — pnpm test && …", details: ["2 failing"], open: true }]);
    const passed = planRows(c, ev({ state: "running", stepIndex: 2, active: { kind: "delegate", agent: "codex" }, command: { stepId: "test", exitCode: 0, tail: "ok" } }), first.key, "Bean");
    expect(passed.rows.map((r) => r.kind === "status" && [r.text, r.open])).toEqual([["Check passed — pnpm test && …", undefined], ["Bean → Codex", undefined]]);
  });

  it("a starting or unended plan is work; an ended one isn't", () => {
    expect(activePlan([card()])).toBeUndefined();
    expect(activePlan([card({ state: "starting" })])).toBeDefined();
    expect(activePlan([card({ state: "started", planId: "p1", run: runOf(ev({ state: "paused" })) })])).toBeDefined();
    expect(activePlan([card({ state: "started", planId: "p1", run: runOf(ev({ state: "done", stepIndex: null })) })])).toBeUndefined();
    expect(closeCard([{ delegates: 0, plan: true }])).toEqual({ title: "A plan is still running in this chat — closing stops it.", stop: "Stop & close" });
    // A plan with its agent's session isn't described as the session alone.
    expect(closeCard([{ delegates: 0, plan: true, live: ["claude"] }]).title).toBe("Closing stops 2 tasks in 1 chat.");
  });

  it("the history record names no step, command or path", () => {
    expect(cardItemRecord(card())).toBe("[card: plan — pending]");
    expect(cardItemRecord(card({ state: "started", planId: "p1", run: runOf(ev({ state: "done", stepIndex: null })) }))).toBe("[card: plan — finished]");
    expect(cardItemRecord(card({ state: "started", planId: "p1", run: runOf(ev({ state: "paused" })) }))).toBe("[card: plan — running]");
  });

  it("a restored plan is read-only: an unfinished one reads interrupted, a malformed one is dropped", () => {
    const [pending, running, done] = restoreItems([
      card(),
      card({ id: "c2", state: "started", planId: "p1", run: runOf(ev()) }),
      card({ id: "c3", state: "started", planId: "p2", run: runOf(ev({ state: "done", stepIndex: null })) }),
      { kind: "plan", id: "c4", plan: { steps: "x" }, state: "pending" },
    ]) as PlanItem[];
    expect(pending).toMatchObject({ state: "expired" });
    expect(running).toMatchObject({ state: "started", run: { state: "interrupted" } });
    expect(running!.planId).toBeUndefined();
    expect(running!.run!.active).toBeUndefined();
    expect(done).toMatchObject({ run: { state: "done" } });
    expect(done!.planId).toBeUndefined();
    expect(running!.ranAs).toBe("p1"); // finds its saved progress, controls nothing
    expect((restoreItems([running!])[0] as PlanItem).ranAs).toBe("p1");
  });

  it("a restored plan has no step still on, one saved as interrupted before included (#1839)", () => {
    const words = (status: "running" | "waiting", state: "running" | "checkpoint" | "interrupted"): (string | null)[] => {
      const run = runOf(ev({ state, stepIndex: 1, active: undefined,
        steps: [{ id: "impl", status: "passed", rounds: 1 }, { id: "test", status, rounds: 0 }, { id: "push", status: "pending", rounds: 0 }] }));
      const root = mount(restoreItems([card({ state: "started", planId: "p1", run })])[0] as PlanItem);
      expect(root.querySelector("[role=status]")?.firstChild?.textContent).toBe("Interrupted");
      return [...root.querySelectorAll(".bean-plan-step-state")].map((x) => x.textContent);
    };
    for (const state of ["running", "interrupted"] as const) expect(words("running", state)).toEqual(["done", "interrupted"]);
    for (const state of ["checkpoint", "interrupted"] as const) expect(words("waiting", state)).toEqual(["done"]);
  });

  describe("a plan a restart cut off (#1793)", () => {
    const at = (over: Partial<PlanProgress> = {}): PlanProgress => ({
      planId: "p1", steps: [{ id: "impl", who: "claude" }, { id: "test", who: "command" }, { id: "push", who: "codex" }],
      statuses: ["passed", "passed", "interrupted"], rounds: [1, 1, 0], current: 2, state: "interrupted", ...over,
    });
    // The chat was last saved while step 1 ran.
    const restored = (): PlanItem => restoreItems([card({ state: "started", planId: "p1", run: runOf(ev()) })])[0] as PlanItem;

    it("shows how far it really got, not what the chat saved last", () => {
      const root = mount(withProgress(restored(), at()));
      expect([...root.querySelectorAll(".bean-plan-step-state")].map((x) => x.textContent)).toEqual(["done", "done", "interrupted"]);
      expect(root.textContent).toContain("Interrupted at step 3 of 3. Nothing is running.");
      expect(withProgress(restored(), at({ state: "done" })).run).toMatchObject({ state: "done" });
      const other = restored();
      for (const p of [undefined, at({ planId: "p9" }), at({ state: "running" })]) expect(withProgress(other, p)).toBe(other);
      const live = card({ state: "started", planId: "p1", run: runOf(ev()) }); // the pushes tell that one
      expect(withProgress(live, at())).toBe(live);
    });

    it("goes on from the step it was at, or as a whole when a step left needs an earlier one", () => {
      const it3 = restored();
      expect(planAgain(it3, [it3], at())).toEqual({ plan: { ...plan, steps: [plan.steps[2]] }, label: "Continue from step 3",
        note: "Step 3 may already have done some of this.", newNote: "Step 1 may already have done some of this." });
      // It only waited for approval: it did nothing yet.
      expect(planAgain(it3, [it3], at({ statuses: ["passed", "passed", "pending"] }))).toMatchObject({ note: "", newNote: "" });
      const whole = "Step 2 goes back to step 1 when it fails, so the plan can only run again as a whole. Step 2 may already have done some of this.";
      expect(planAgain(it3, [it3], at({ current: 1 }))).toEqual({ plan, label: "Run the whole plan again", note: whole, newNote: whole });
    });

    it("isn't offered on another plan, one that ended well, or once a newer one is there", () => {
      const it3 = restored();
      for (const p of [undefined, at({ planId: "p9" }), at({ state: "done" }), at({ state: "stopped" }), at({ state: "running" }), at({ rounds: [1] }),
        at({ steps: [{ id: "impl", who: "codex" }, { id: "test", who: "command" }, { id: "push", who: "codex" }] })]) expect(planAgain(it3, [it3], p)).toBeUndefined();
      expect(planAgain(it3, [it3, card({ id: "c2" })], at())).toBeUndefined();
      expect(planAgain(it3, [it3, card({ id: "c2", state: "cancelled" })], at())).toBeDefined();
    });
  });
});

describe("the agent pill", () => {
  it("AgentPill preserves an unrecognized project path instead of labeling it scratch", () => {
    const show = (projectPath: string): string => {
      const root = document.createElement("div");
      act(() => render(h(AgentPill, {
        mode: "claude", liveAgents: ["claude"], projects: [], agentProject: projectPath,
        runModels: [], live: { projectPath }, projectLocked: "End all",
        onPickAgent: noop, onPickProject: noop, onPickModel: noop, onPickEffort: noop,
      }), root));
      return root.querySelector(".bean-agent-seg--project .bean-agent-seg-text")?.textContent ?? "";
    };
    expect(show("/dev/new-repo")).toBe("new-repo (not in your projects)"); // #1588
    expect(show("")).toBe("scratch");
  });
});
