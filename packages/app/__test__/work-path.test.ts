import { describe, expect, it } from "vitest";
import type { Routine, WorkEntry, WorkLeg, WorkRow } from "@bean/core";
import { buildPath, stepView } from "../src/renderer/components/dashboard/work-path.js";
import { entryView, outlineOf } from "../src/renderer/components/dashboard/work-page.js";

const now = new Date(2026, 11, 27, 18);
const at = (hour: number, min = 0): string => new Date(2026, 11, 27, hour, min).toISOString();
const leg = (id: string, routine: string, hour: number, extra: Partial<WorkLeg> = {}): WorkLeg => ({ id, workId: "w", kind: "leg", status: "ok", routine, startedAt: at(hour), finishedAt: at(hour, 20), payload: {}, ...extra });
const verdict = (id: string, hour: number): WorkEntry => ({ id, workId: "w", kind: "verdict", startedAt: at(hour), finishedAt: at(hour), payload: { action: "sent-back", to: "Dev" } });
const row = (id: string, extra: Partial<WorkRow> = {}): WorkRow => ({ id, title: id, state: "moving", openChildren: [], createdAt: at(9), updatedAt: at(9), ...extra });
const path = (entries: WorkEntry[], children: WorkRow[] = [], work: WorkRow = row("w")): string[][] =>
  buildPath({ work, entries, children }).map((c) => c.map((s) => (s.kind === "own" ? s.entries.map((e) => e.id).join("+") : s.key)));

describe("the path of a work (#1788)", () => {
  it("puts children side by side where they started, and one made later in its own place", () => {
    const kids = [row("c1", { createdAt: at(10) }), row("c2", { createdAt: at(10) }), row("c3", { createdAt: at(11) }), row("gap", { createdAt: at(14) })];
    expect(path([leg("triage", "Triage", 9), leg("check", "Check", 13)], kids)).toEqual([["triage"], ["c1", "c2", "c3"], ["check"], ["gap"]]);
  });

  it("puts a question before the children that started with it, and those side by side", () => {
    const question: WorkEntry = { id: "q", workId: "w", kind: "question", routine: "Triage", startedAt: at(10), payload: { title: "Pick", questions: [] } };
    const kids = ["c1", "c2", "c3"].map((id) => row(id, { createdAt: at(10) }));
    expect(path([leg("triage", "Triage", 9), question], kids)).toEqual([["triage"], ["q"], ["c1", "c2", "c3"]]);
  });

  it("goes by when a run started, not when it was queued; what started together keeps its order", () => {
    expect(path([leg("queued-first", "Dev", 12), leg("a", "Check", 10), verdict("b", 10)])).toEqual([["a"], ["b"], ["queued-first"]]);
  });

  it("folds one sprout's rounds in a row, not across what came between", () => {
    const rounds = [1, 2, 3].map((n) => leg(`r${n}`, "Review", 9 + n));
    expect(path([...rounds, verdict("v", 13), leg("r4", "Review", 14)])).toEqual([["r1+r2+r3"], ["v"], ["r4"]]);
    expect(path(rounds, [row("c", { createdAt: at(11, 30) })])).toEqual([["r1+r2"], ["c"], ["r3"]]);
  });

  it("folds the turns of one agent in a chat, under its name (#1792)", () => {
    const turn = (id: string, agent: "codex" | "claude", hour: number): WorkLeg => ({ ...leg(id, "", hour, { payload: { agent } }), routine: undefined });
    const entries = [turn("a", "codex", 9), turn("b", "codex", 10), turn("c", "claude", 11)];
    expect(path(entries)).toEqual([["a+b"], ["c"]]);
    const [first] = buildPath({ work: row("w"), entries, children: [] });
    expect(stepView(first![0]!, [], "Bean", now)).toMatchObject({ title: "Codex ×2", agents: [{ label: "Codex" }] });
  });

  it("shows a chat's plan with how far each step got (#1793)", () => {
    const plan: WorkEntry = { id: "p", workId: "w", kind: "plan", startedAt: at(9), finishedAt: at(9, 20), payload: {
      planId: "p1", steps: [{ id: "impl", who: "codex" }, { id: "test", who: "command" }], statuses: ["passed", "interrupted"], rounds: [2, 0], current: 1, state: "interrupted" } };
    const [first] = buildPath({ work: row("w"), entries: [plan], children: [] });
    expect(stepView(first![0]!, [], "Bean", now)).toMatchObject({ title: "Plan", word: "Interrupted", when: "09:00, 20 min", agents: [{ label: "Codex" }, {}] });
    expect(entryView(plan, now)).toMatchObject({ who: "Plan", result: "interrupted" });
    expect(outlineOf(plan)).toEqual([{ who: "codex", label: "impl", ok: true, verdict: "done", round: 2 }, { who: "command", label: "test", ok: true, verdict: "interrupted" }]);
  });

  it("leaves quiet runs out, so rounds fold across them, but keeps one that needs the owner", () => {
    const quiet = leg("q", "Check", 10, { status: "quiet" });
    expect(path([leg("a", "Dev", 9), quiet, leg("b", "Dev", 11)])).toEqual([["a+b"]]);
    expect(path([{ ...quiet, payload: { problem: "held is off" } }])).toEqual([["q"]]);
    expect(path([])).toEqual([]);
  });

  it("holds more than 200 entries", () => {
    const many = Array.from({ length: 250 }, (_, n) => leg(`e${n}`, n % 2 ? "Dev" : "Review", 9));
    expect(path(many)).toHaveLength(250);
    expect(path(many.map((e) => ({ ...e, routine: "Dev" })))).toHaveLength(1);
  });

  it("ends on what waits for the owner", () => {
    expect(path([leg("a", "Dev", 9)], [], row("w", { state: "waiting", ask: "accept", entryId: "a" }))).toEqual([["a"], ["now"]]);
  });

  it("names step, who, result and time", () => {
    const routines: Routine[] = [{ name: "Dev", enabled: true, sinks: {}, steps: [{ kind: "command", command: "x" }, { kind: "delegate", cli: "claude", instruction: "x", projects: [] }] as unknown as Routine["steps"] }];
    const names = (entries: WorkEntry[], children: WorkRow[] = [], work = row("w")): string[] => buildPath({ work, entries, children }).flat().map((s) => stepView(s, routines, "Bean", now).name);
    const outline = [{ who: "command", label: "gate", ok: true }, { who: "codex", label: "review", ok: false }, { who: "codex", label: "review", ok: true }];
    expect(names(
      [leg("a", "Review", 9), leg("b", "Review", 10, { status: "failed", payload: { outline } }), leg("c", "Dev", 11, { status: "running", finishedAt: undefined }), verdict("v", 12)],
      [row("c1", { title: "Core", ref: "o/r#1760", createdAt: at(13), state: "closed", closeReason: "auto", leg: { id: "x", routine: "Dev", startedAt: at(13) } })],
      row("w", { state: "waiting", ask: "stuck", entryId: "b" }),
    )).toEqual([
      "Review ×2, Check and Codex, Failed, 10:00, 20 min",
      "Dev, Check and Claude, Running, 11:00, 7 h 0 min",
      "You, Sent back, 12:00",
      "Ticket #1760 Core, Check and Claude, Closed by itself, 13:00",
      "You decide, Waiting, since 10:20",
    ]);
    // Always someone: a child just registered has no run yet, and a deleted sprout's run may have kept no steps.
    expect(names([leg("a", "Gone", 9)], [row("c1", { title: "Core", ref: "o/r#1760", createdAt: at(13) })])).toEqual([
      "Gone, Unknown agent, Finished, 09:00, 20 min", "Ticket #1760 Core, Unassigned, In progress, 13:00",
    ]);
    // The dot is the agent's, not the check's before it.
    expect(stepView(buildPath({ work: row("w"), entries: [leg("b", "Review", 10, { payload: { outline } })], children: [] })[0]![0]!, [], "Bean", now).color).toBe("var(--bean-group-5)");
  });
});
