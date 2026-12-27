import { expect, test } from "vitest";
import {
  finishedCard, reminderCard, noteProposalCard, noteResultCard, noteArchiveProposalCard, noteArchiveResultCard, proposalCard, runningCard,
  skillProposalCard, skillResultCard, todoProposalCard, todoResultCard, routineProposalCard, routineResultCard,
  liveSessionProposalCard, liveSessionResultCard, sendCard, coordinationCard, sproutRunCard, teamsCards,
} from "../src/cards.js";
import { DELEGATE_GRANT_LINE, type CardBuilders, type CoordinationCard } from "@bean/core";

const models = [
  { id: "sonnet", label: "Sonnet", aliases: { claude: "sonnet" }, availableOn: ["claude" as const] },
  { id: "gpt-5-5", label: "GPT-5.5", aliases: { opencode: "github-copilot/gpt-5.5" }, availableOn: ["opencode" as const] },
];

function flatten(card: object): string {
  return JSON.stringify(card);
}

test("proposal card shows the verbatim instruction and wires confirm/cancel data", () => {
  const card = proposalCard({
    proposalId: "prop-1", projectPath: "/p/bean", projects: [{ name: "bean", path: "/p/bean" }], scratch: true, skillName: "fix-bug",
    instruction: "fix the <flaky> test & report", clis: ["claude", "opencode"],
    skills: [{ name: "fix-bug" }], models, defaultCli: "claude", defaultModel: "sonnet",
  });
  const s = flatten(card);
  expect(s).toContain("fix the <flaky> test & report");
  expect(s).toContain('"beanAction":"confirm"');
  expect(s).toContain('"beanAction":"cancel-proposal"');
  expect(s).toContain('"proposalId":"prop-1"');
});

test("proposal card's instruction is a required, capped, prefilled multiline input", () => {
  const card = proposalCard({
    proposalId: "p", projectPath: "/p/bean", projects: [{ name: "bean", path: "/p/bean" }], scratch: true, instruction: "fix it", skills: [],
    clis: ["claude"], models, defaultCli: "claude",
  }) as { body: { type: string; id?: string }[] };
  expect(card.body.find((b) => b.id === "instruction")).toMatchObject({
    type: "Input.Text", isMultiline: true, isRequired: true, maxLength: 4000, value: "fix it",
  });
  expect(JSON.stringify(card)).toContain('"associatedInputs":"none"');
});

test("proposal card pre-selects the resolved cli and model in ChoiceSets", () => {
  const card = proposalCard({
    proposalId: "p", projectPath: "/p/bean", projects: [{ name: "bean", path: "/p/bean" }], scratch: true, instruction: "x", skills: [{ name: "fix-bug" }],
    clis: ["claude"], models, defaultCli: "claude", defaultModel: "sonnet",
  }) as { body: { type: string; id?: string; value?: string }[] };
  const cliInput = card.body.find((el) => el.id === "cli");
  const modelInput = card.body.find((el) => el.id === "model");
  expect(cliInput?.value).toBe("claude");
  expect(modelInput?.value).toBe("sonnet");
  // No skill picked by converse() -> the picker opens on the "no skill" sentinel.
  expect(card.body.find((el) => el.id === "skillName")?.value).toBe("__none__");
});

test("proposal card: projectPath ChoiceSet replaces the FactSet; no-project choice only with scratch", () => {
  const base = {
    proposalId: "p", projects: [{ name: "bean", path: "/p/bean" }], instruction: "x", skills: [],
    clis: ["claude" as const], models, defaultCli: "claude" as const,
  };
  type Card = { body: { type: string; id?: string; value?: string; choices?: { value: string }[] }[] };
  const scratch = proposalCard({ ...base, projectPath: "__none__", scratch: true }) as Card;
  const picker = scratch.body.find((el) => el.id === "projectPath");
  expect(picker).toMatchObject({ type: "Input.ChoiceSet", value: "__none__" });
  expect(picker?.choices?.map((c) => c.value)).toEqual(["__none__", "/p/bean"]);
  expect(scratch.body.some((el) => el.type === "FactSet")).toBe(false);
  const plain = proposalCard({ ...base, projectPath: "/p/bean", scratch: false }) as Card;
  expect(plain.body.find((el) => el.id === "projectPath")?.choices?.map((c) => c.value)).toEqual(["/p/bean"]);
});

test("running card carries a cancel-run action with the run id", () => {
  const s = flatten(runningCard({
    projectName: "bean", instruction: "x", startedBy: "bob", tail: "▸ Bash", runId: "run-1",
  }));
  expect(s).toContain('"beanAction":"cancel-run"');
  expect(s).toContain('"runId":"run-1"');
  expect(s).toContain("▸ Bash");
  expect(s).toContain("bob");
});

test("finished card states the outcome and has no actions", () => {
  const card = finishedCard({ projectName: "bean", instruction: "x", startedBy: "bob", outcome: "done" }) as {
    actions?: unknown[];
  };
  expect(card.actions ?? []).toHaveLength(0);
  expect(flatten(card)).toContain("done");
});

test("note proposal card shows the title/body and wires save/cancel data", () => {
  const s = flatten(noteProposalCard({
    proposalId: "note-1", title: "Our chat", body: "## Summary\n\nwe talked", projectName: "bean", updating: false,
  }));
  expect(s).toContain("Our chat");
  expect(s).toContain("we talked");
  expect(s).toContain('"beanAction":"save-note"');
  expect(s).toContain('"beanAction":"cancel-note"');
  expect(s).toContain('"proposalId":"note-1"');
});

test("note result card states the outcome and has no actions", () => {
  const card = noteResultCard({ title: "Our chat", savedBy: "bob", outcome: "saved" }) as { actions?: unknown[] };
  expect(card.actions ?? []).toHaveLength(0);
  expect(flatten(card)).toContain("saved");
});

test("todo proposal card shows the routine/text and wires queue/cancel data", () => {
  const s = flatten(todoProposalCard({ proposalId: "todo-1", routine: "morning-triage", text: "check CI" }));
  expect(s).toContain('Queue a todo on \\"morning-triage\\"');
  expect(s).toContain("check CI");
  expect(s).toContain('"beanAction":"queue-todo"');
  expect(s).toContain('"beanAction":"cancel-todo"');
  expect(s).toContain('"proposalId":"todo-1"');
});

test("todo result card states the outcome and has no actions", () => {
  const card = todoResultCard({ routine: "morning-triage", queuedBy: "bob", outcome: "queued" }) as { actions?: unknown[] };
  expect(card.actions ?? []).toHaveLength(0);
  expect(flatten(card)).toContain("Queued by bob");
});

test("reminder card shows the text, a Z-normalised DATE/TIME, and a Cancel carrying the reminder id", () => {
  const s = flatten(reminderCard({ reminderId: "r-1", text: "take out the bins", at: "2026-07-03T12:00:00.000+02:00" }));
  expect(s).toContain("⏰ Reminder set");
  expect(s).toContain("take out the bins");
  expect(s).toContain("{{DATE(2026-07-03T10:00:00Z, SHORT)}} {{TIME(2026-07-03T10:00:00Z)}}");
  expect(s).toContain('"beanAction":"cancel-reminder"');
  expect(s).toContain('"proposalId":"r-1"');
});

test("a repeating reminder card (#1358) shows the schedule and next time, and Stop repeating carries the series id", () => {
  const s = flatten(reminderCard({ reminderId: "s-1", text: "water the seedlings", at: "2026-12-14T13:30:00.000Z", schedule: "Weekdays at 8:30 AM (America/Toronto) until Dec 20" }));
  expect(s).toContain("⏰ Repeating reminder set");
  expect(s).toContain("Repeats: Weekdays at 8:30 AM (America/Toronto) until Dec 20");
  expect(s).toContain("Next: {{DATE(2026-12-14T13:30:00Z, SHORT)}} {{TIME(2026-12-14T13:30:00Z)}}");
  expect(s).toContain('"title":"Stop repeating","data":{"beanAction":"cancel-reminder","proposalId":"s-1"}');
  expect(flatten(reminderCard({ reminderId: "r-1", text: "x", at: "2026-07-03T10:00:00Z" }))).toContain('"title":"Cancel"');
});

test("skill proposal card shows name and body and wires save/cancel data", () => {
  const card = skillProposalCard({ proposalId: "skill-1", name: "changelog", body: "# Changelog\n\nDo it.", updating: false });
  const s = flatten(card);
  expect(s).toContain("changelog");
  expect(s).toContain("Do it.");
  expect(s).toContain('"beanAction":"save-skill"');
  expect(s).toContain('"beanAction":"cancel-skill"');
  expect(s).toContain('"proposalId":"skill-1"');
  expect(s).not.toContain("replaces existing");
});

test("skill proposal card badges an update to an existing skill", () => {
  const s = flatten(skillProposalCard({ proposalId: "p", name: "summarize", body: "# S", updating: true }));
  expect(s).toContain("replaces existing");
});

test("skill proposal card shows the browser line for on and off, and none otherwise", () => {
  const card = (browser?: "on" | "off") =>
    flatten(skillProposalCard({ proposalId: "s", name: "web", body: "# W", updating: true, ...(browser ? { browser } : {}) }));
  expect(card("on")).toContain("🌐 uses your browser (and computer on codex)");
  expect(card("off")).toContain("🌐 no longer uses your browser");
  expect(card()).not.toContain("🌐");
});

test("skill result card reports outcome and actor", () => {
  const s = flatten(skillResultCard({ name: "changelog", savedBy: "alice", outcome: "saved" }));
  expect(s).toContain("Skill saved");
  expect(s).toContain("alice");
});

test("Continue live: finished/ended cards submit resume-live with the session id; resume card has no project picker", () => {
  const finished = JSON.stringify(finishedCard({ projectName: "bean", instruction: "x", startedBy: "bob", outcome: "error", resumeLiveId: "sess-1" }));
  expect(finished).toContain('"beanAction":"resume-live","proposalId":"sess-1"');
  expect(JSON.stringify(liveSessionResultCard({ projectName: "bean", startedBy: "bob", outcome: "ended", resumeLiveId: "sess-1" })))
    .toContain("resume-live");
  expect(JSON.stringify(liveSessionResultCard({ projectName: "bean", startedBy: "bob", outcome: "started", resumeLiveId: "sess-1" })))
    .not.toContain("resume-live");
  expect(JSON.stringify(liveSessionResultCard({ projectName: "bean", startedBy: "bob", outcome: "started", prompt: "fix the login bug" })))
    .toContain("fix the login bug");

  const card = JSON.stringify(liveSessionProposalCard({
    proposalId: "live-1", projectName: "other", instruction: "",
    projects: [{ name: "bean", path: "/p/bean" }], models: [], skills: [{ name: "review" }], cli: "codex", clis: [], agent: "codex", continues: "fix the flaky test",
  }));
  // No opening turn: no prompt input, no skill to frame it.
  expect(card).toContain("on your next message here");
  expect(card).not.toContain('"id":"instruction"');
  expect(card).not.toContain('"id":"skillName"');
  // A resume's engine is frozen: an Agent fact, no CLI picker.
  expect(card).toContain("Agent");
  expect(card).not.toContain('"id":"cli"');
  expect(card).toContain("fix the flaky test");
  expect(card).not.toContain('"id":"projectPath"');
  expect(card).not.toContain("/p/bean");
});

test("fresh live card: CLI picker defaults to the selected CLI; combined models tagged by CLI", () => {
  const card = JSON.stringify(liveSessionProposalCard({
    proposalId: "live-2", projectName: "bean", instruction: "go", projects: [{ name: "bean", path: "/p/bean" }], skills: [],
    models: [{ id: "opus", label: "opus", availableOn: ["claude"] }, { id: "gpt-5.5", label: "gpt-5.5", availableOn: ["codex"] }],
    cli: "codex", clis: ["claude", "codex"],
  }));
  expect(card).toContain('"id":"cli","label":"CLI","value":"codex"');
  expect(card).toContain("opus (claude)");
  expect(card).toContain("gpt-5.5 (codex)");
});

test("note archive cards wire archive/cancel data and a Restore carrying the note id", () => {
  const p = flatten(noteArchiveProposalCard({ proposalId: "archive-1", title: "Groceries", updated: "2026-10-01T12:00:00.000Z", snippet: "milk" }));
  expect(p).toContain("archive-note");
  expect(p).toContain("cancel-archive-note");
  expect(p).toContain("2026-10-01");
  expect(flatten(noteArchiveResultCard({ title: "Groceries", by: "mia", outcome: "archived", noteId: "n-1" }))).toContain("restore-note");
  const cancelled = noteArchiveResultCard({ title: "Groceries", by: "mia", outcome: "cancelled" }) as { actions: unknown[] };
  expect(cancelled.actions).toHaveLength(0);
});

test("routine proposal card: FactSet, warnings, toggle/save/cancel", () => {
  const card = routineProposalCard({
    proposalId: "routine-1", name: "standup", updating: false, enabled: true,
    schedule: "Weekdays at 9:00 AM (UTC)", steps: ["1. chat: post standup"], sinks: ["This chat"],
    warnings: ["restarts monthly"],
  }) as { body: { type: string; facts?: { title: string; value: string }[] }[]; actions: { title: string; data: { beanAction: string } }[] };
  const facts = card.body.find((b) => b.type === "FactSet")?.facts ?? [];
  expect(facts.map((f) => f.title)).toEqual(["When", "Steps", "Sends to"]);
  expect(flatten(card)).toContain("Heads up: restarts monthly");
  expect(card.actions.map((a) => a.data.beanAction)).toEqual(["toggle-routine", "save-routine", "cancel-routine"]);
  expect(card.actions[0]?.title).toBe("Enabled: on");
});

test("routine proposal card shows What changes above the facts, and is unchanged without it (#1696)", () => {
  const input = {
    proposalId: "routine-1", name: "standup", updating: true, enabled: true,
    schedule: "Weekdays at 9:00 AM (UTC)", steps: [], sinks: ["This chat"],
  };
  type Card = { body: { type: string; text?: string }[] };
  const plain = routineProposalCard(input) as Card;
  const card = routineProposalCard({ ...input, changes: ["• About:\n➕ hi", "Nothing else changes."] }) as Card;
  expect(card.body.map((b) => b.text ?? b.type)).toEqual([
    "Bean proposes replacing sprout standup", "What changes", "• About:\n\n➕ hi\n\nNothing else changes.", "FactSet",
  ]);
  expect({ ...card, body: card.body.filter((_, i) => i !== 1 && i !== 2) }).toEqual(plain);
});

test("a non-owner's routine draft: Save draft + Cancel, no toggle, starts off", () => {
  const card = routineProposalCard({
    proposalId: "routine-3", name: "standup", updating: false, enabled: false,
    schedule: "Weekdays at 9:00 AM (UTC)", steps: [], sinks: ["This chat"], ownerEnables: "Scen",
  }) as { actions: { title: string; data: { beanAction: string } }[] };
  expect(card.actions.map((a) => [a.title, a.data.beanAction])).toEqual([["Save draft", "save-routine"], ["Cancel", "cancel-routine"]]);
  expect(flatten(card)).toContain("Starts off — Scen turns it on.");
});

test("invalid routine draft shows the reason and has no controls", () => {
  const card = routineProposalCard({
    proposalId: "routine-2", name: "bad", updating: false, enabled: true,
    schedule: "", steps: [], sinks: [], problem: "command steps can't be set up from chat",
  }) as { actions: unknown[] };
  expect(flatten(card)).toContain("Can't save: command steps");
  expect(flatten(card)).not.toContain("FactSet");
  expect(card.actions).toEqual([]);
});

test("routine result card is a one-line receipt", () => {
  expect(flatten(routineResultCard({ name: "standup", by: "Scen", outcome: "saved", enabled: false }))).toContain("Sprout saved (by Scen) — off");
  expect(flatten(routineResultCard({ name: "standup", by: "Scen", outcome: "failed", problem: "nope" }))).toContain("standup: nope");
});

test("send card (#689): required destination ChoiceSet pre-picked, Cancel submits no inputs; a result drops the controls", () => {
  const card = sendCard({ proposalId: "send-1", body: "Deploy done.", options: [{ id: "0", label: "ops", detail: "General · Eng · channel" }], pick: "0" }) as {
    body: Record<string, unknown>[]; actions: Record<string, unknown>[];
  };
  expect(card.body.find((b) => b.type === "Input.ChoiceSet")).toMatchObject({
    id: "destination", isRequired: true, value: "0", choices: [{ title: "ops — General · Eng · channel", value: "0" }],
  });
  expect(card.actions).toEqual([
    expect.objectContaining({ data: { beanAction: "send-confirm", proposalId: "send-1" } }),
    expect.objectContaining({ associatedInputs: "none", data: { beanAction: "send-cancel", proposalId: "send-1" } }),
  ]);
  const done = sendCard({ proposalId: "send-1", body: "Deploy done.", options: [], result: "Queued → ops" }) as { actions: unknown[] };
  expect(done.actions).toEqual([]);
  expect(flatten(done)).toContain("Queued → ops");
});

test("finished/ended cards say what Continue live resumes, or why it's missing (#1002)", () => {
  const finished = JSON.stringify(finishedCard({
    projectName: "bean", instruction: "fix it", startedBy: "bob", outcome: "done", agent: "claude", lastLine: "All green.", resumeLiveId: "sess-1",
  }));
  expect(finished).toContain('{"title":"Agent","value":"claude"}');
  expect(finished).toContain('{"title":"Project","value":"bean"}');
  expect(finished).toContain("Last: All green.");
  expect(finished).toContain("Continue live reopens this claude session with everything it did so far.");
  expect(JSON.stringify(finishedCard({ projectName: "bean", instruction: "x", startedBy: "bob", outcome: "error", agent: "codex", noContinue: "cli-missing" })))
    .toContain("codex isn't installed here any more");
  expect(JSON.stringify(finishedCard({ projectName: "bean", instruction: "x", startedBy: "bob", outcome: "error", noContinue: "disabled" })))
    .toContain("live sessions are off");

  const ended = JSON.stringify(liveSessionResultCard({
    projectName: "bean", startedBy: "bob", outcome: "ended", prompt: "fix the login bug", agent: "claude", turns: 2, lastLine: "Done?", resumeLiveId: "sess-1",
  }));
  expect(ended).toContain('{"title":"Turns","value":"2"}');
  expect(ended).toContain("fix the login bug");
  expect(ended).toContain("Last: Done?");
  expect(ended).toContain("Continue live reopens this claude session");
  expect(JSON.stringify(liveSessionResultCard({ projectName: "bean", startedBy: "bob", outcome: "ended", agent: "claude", turns: 0, noContinue: "surface" })))
    .toContain("can't be offered on this surface");
  expect(JSON.stringify(liveSessionResultCard({ projectName: "bean", startedBy: "bob", outcome: "started", agent: "claude" }))).not.toContain("FactSet");
  // Instruction/prompt are clamped for display.
  expect(JSON.stringify(finishedCard({ projectName: "bean", instruction: "i".repeat(3000), startedBy: "bob", outcome: "done" }))).not.toContain("i".repeat(1000));
  expect(JSON.stringify(liveSessionResultCard({ projectName: "bean", startedBy: "bob", outcome: "ended", prompt: "p".repeat(3000) }))).not.toContain("p".repeat(1000));
});

test("delegate proposal states its task grant; a continuation's compact card has Cancel only once it has a run id", () => {
  const proposal = proposalCard({
    proposalId: "prop-1", projectPath: "/p/bean", projects: [{ name: "bean", path: "/p/bean" }], scratch: true,
    instruction: "x", clis: ["claude"], skills: [], models, defaultCli: "claude",
  });
  expect(flatten(proposal)).toContain(DELEGATE_GRANT_LINE);
  const base = { projectName: "bean", instruction: "and the tests too", startedBy: "bob", continued: true as const };
  const posted = runningCard({ ...base, runId: "" }) as { body: { text?: string }[]; actions: unknown[] };
  expect(posted.body[0]!.text).toBe("⏳ ↻ Continuing in bean… (asked by bob)");
  expect(posted.actions).toEqual([]);
  expect(flatten(runningCard({ ...base, runId: "run-2" }))).toContain('"runId":"run-2"');
});

test("delegate card titles lead with a status glyph; an error reads as failed (#1296)", () => {
  const base = { projectName: "bean", instruction: "x", startedBy: "bob" };
  const title = (card: object): string => (card as { body: { text: string }[] }).body[0]?.text ?? "";
  expect(title(runningCard({ ...base, tail: "", runId: "r" }))).toBe("⏳ Running in bean… (started by bob)");
  expect(title(runningCard({ ...base, tail: "", continued: true }))).toMatch(/^⏳ ↻ Continuing/);
  expect(title(runningCard({ ...base, tail: "", followUp: 1 }))).toMatch(/^⏳ ↻ Following up/);
  expect(title(finishedCard({ ...base, outcome: "done" }))).toBe("✅ Run done in bean (started by bob)");
  expect(title(finishedCard({ ...base, outcome: "error" }))).toBe("❌ Run failed in bean (started by bob)");
  expect(title(finishedCard({ ...base, outcome: "cancelled" }))).toBe("⏹ Run cancelled in bean (started by bob)");
});

test("note update card: target, versions and changed lines instead of the body; a long diff says it was cut (#1429)", () => {
  const change = { fromTitle: "Trip", fromVersion: 3, added: ["- [ ] renew passport"], removed: ["- [ ] old line"] };
  const s = flatten(noteProposalCard({ proposalId: "note-1", title: "Trip", body: "SECRET-BODY", updating: true, change }));
  expect(s).toContain('\\"Trip\\" · v3 → v4');
  expect(s).toContain('"type":"RichTextBlock"');
  expect(s).toContain('"text":"- - [ ] old line"');
  expect(s).toContain('"text":"+ - [ ] renew passport"');
  expect(s).not.toContain("SECRET-BODY");
  expect(s).toContain('"title":"Update note"');

  const long = flatten(noteProposalCard({
    proposalId: "note-1", title: "Trip", body: "", updating: true,
    change: { ...change, added: Array.from({ length: 200 }, (_, i) => `line ${i}`) },
  }));
  expect(long).toContain("more changed line(s) not shown");
  expect(long.length).toBeLessThan(28_000);
});

test("note result card: a stale save says the note changed since Bean read it (#1429)", () => {
  expect(flatten(noteResultCard({ title: "Trip", savedBy: "bob", outcome: "stale" }))).toContain("changed since Bean read it");
});

test("signal and group cards show everything they do, then only the outcome (#1673)", () => {
  const buttons = (c: object): string[] => ((c as { actions: { title: string }[] }).actions).map((a) => a.title);
  const card = { id: "c-1", kind: "signal" as const, action: "clear" as const, title: "Clear deploy", change: "busy → not set", lines: ["Lets 1 sprout run: ship"] };
  const s = JSON.stringify(coordinationCard({ card }));
  for (const text of ["Clear deploy", "busy → not set", "Lets 1 sprout run: ship"]) expect(s).toContain(text);
  expect(s).toContain('"beanAction":"confirm-signal"');
  expect(s).toContain('"beanAction":"cancel-signal"');
  expect(buttons(coordinationCard({ card }))).toEqual(["Clear", "Cancel"]);
  expect(flatten(coordinationCard({ card: { ...card, kind: "group", action: "pause" } }))).toContain('"beanAction":"confirm-group-pause"');
  const done = coordinationCard({ card, result: "Cleared" });
  expect(buttons(done)).toEqual([]);
  expect(JSON.stringify(done)).toContain("Cleared");
  const plan = { routine: "drain", action: "run" as const, actionLine: "Works through 2 queued todos", resultsTo: "this chat", paused: false, queuesNew: false, todoDriven: true as const, thenTargets: ["after"] };
  const held = sproutRunCard({ proposalId: "p", plan: { ...plan, held: { text: "deploy = busy", canForce: true } } });
  expect(buttons(held)).toEqual(["Run 1 task anyway", "Cancel"]);
  expect(JSON.stringify(held)).toContain("On hold: deploy = busy");
  expect(JSON.stringify(held)).toContain("Then hands off to: after");
  expect(buttons(sproutRunCard({ proposalId: "p", plan: { ...plan, held: { text: "x", canForce: false } } }))).toEqual(["Run", "Cancel"]);
});

test("a set-time sprout card spells out its time and offers Schedule (#1762)", () => {
  const buttons = (c: object): string[] => ((c as { actions: { title: string }[] }).actions).map((a) => a.title);
  const when = "Fri, Dec 25, 10:00 PM (America/Toronto)";
  const plan = {
    routine: "ship", action: "run" as const, actionLine: `Runs once ${when}`, resultsTo: "this chat", paused: true, queuesNew: false,
    once: { at: "2026-12-26T03:00:00.000Z", when }, notes: ["Replaces the run set for Sat, Dec 26, 9:00 AM"],
  };
  const open = sproutRunCard({ proposalId: "p", plan });
  expect(buttons(open)).toEqual(["Schedule", "Cancel"]);
  for (const text of [plan.actionLine, plan.notes[0]!]) expect(JSON.stringify(open)).toContain(text);
  expect(JSON.stringify(open)).not.toMatch(/once now/);
  const done = sproutRunCard({ proposalId: "p", plan, result: `Scheduled for ${when}` });
  expect(buttons(done)).toEqual([]);
  expect(JSON.stringify(done)).toContain(`Scheduled for ${when}`);
});

test("failed cards have no actions, say what didn't happen, and keep the draft (#1723)", () => {
  const change = { fromTitle: "Trip", fromVersion: 3, added: ["renew passport"], removed: ["old line"] };
  const failed = { by: "bob", savedBy: "bob", startedBy: "bob", queuedBy: "bob", outcome: "failed" as const };
  for (const [card, ...texts] of [
    [noteResultCard({ ...failed, title: "Trip", draft: { body: "pack charger" } }), "Note not saved", "Trip", "pack charger"],
    [noteResultCard({ ...failed, title: "Trip", draft: { body: "SECRET", change } }), "Note not saved", "v3 → v4", "- old line", "+ renew passport"],
    [skillResultCard({ ...failed, name: "changelog", body: "# Steps" }), "Skill not saved", "changelog", "# Steps"],
    [todoResultCard({ ...failed, routine: "nightly", text: "check CI" }), "Todo not queued", "nightly", "check CI"],
    [noteArchiveResultCard({ ...failed, title: "Trip", noteId: "n-1" }), "Note not archived", "Trip"],
    [liveSessionResultCard({ ...failed, projectName: "bean", prompt: "fix it" }), "Live session not started in bean", "fix it"],
  ] as [object, ...string[]][]) {
    expect((card as { actions?: unknown[] }).actions ?? []).toEqual([]);
    for (const t of texts) expect(flatten(card)).toContain(t);
    expect(flatten(card)).not.toContain("SECRET");
  }
});

const sproutPlan = { routine: "drain", action: "run" as const, actionLine: "Works through 2 queued todos", resultsTo: "this chat", paused: false, queuesNew: false, todoDriven: true as const };
const signalCard: CoordinationCard = { id: "s1", kind: "signal", action: "set", title: "Set deploy", change: "busy → idle", lines: ["Lets 1 sprout run: ship"] };
const liveInput = {
  proposalId: "live-1", projectName: "bean", instruction: "look at auth", projects: [{ name: "bean", path: "/p/bean" }],
  models: [], skills: [{ name: "review" }], cli: "codex", clis: ["codex"],
};
const draftInput = { proposalId: "routine-1", name: "digest", updating: false, enabled: true, schedule: "Weekdays", steps: ["1. chat"], sinks: ["DM Mia"] };
/** Every confirm card: its builder's output, its title, and text the expired card must keep. */
const confirmCards = (b: CardBuilders): [string, object, string, string][] => [
  ["delegate", b.proposalCard({
    proposalId: "prop-1", projectPath: "/p/bean", projects: [{ name: "bean", path: "/p/bean" }], scratch: true, skillName: "fix-bug",
    instruction: "fix the <flaky> test", clis: ["claude"], skills: [{ name: "fix-bug" }], models, defaultCli: "claude",
  }), "Bean proposes a delegate run", "fix the <flaky> test"],
  ["live session", b.liveSessionProposalCard(liveInput), "Bean proposes a live agent session", "look at auth"],
  ["resumed live session", b.liveSessionProposalCard({ ...liveInput, instruction: "", clis: [], continues: "fix the tests", agent: "codex" }), "Bean proposes continuing a session live", "fix the tests"],
  ["skill", b.skillProposalCard({ proposalId: "skill-1", name: "changelog", body: "# C", updating: false }), "Bean proposes a new skill", "changelog"],
  ["todo", b.todoProposalCard({ proposalId: "todo-1", routine: "nightly", text: "fix it", ahead: 2, runNow: true }), 'Queue a todo on "nightly"', "fix it"],
  ["held todo", b.todoProposalCard({ proposalId: "todo-1", routine: "nightly", text: "fix it", held: { line: "On hold now" }, runNow: true }), 'Queue a todo on "nightly"', "fix it"],
  ["sprout", b.sproutRunCard({ proposalId: "sprout-1", plan: sproutPlan }), 'Sprout "drain"', "Works through 2 queued todos"],
  ["note", b.noteProposalCard({ proposalId: "note-1", title: "Trip", body: "Pack a charger", updating: false }), "Bean proposes a note", "Pack a charger"],
  ["note archive", b.noteArchiveProposalCard({ proposalId: "archive-1", title: "Trip", updated: "2026-12-01T00:00:00.000Z", snippet: "Pack" }), "Archive this note?", "Pack"],
  ["send", b.sendCard!({ proposalId: "send-1", body: "Deploy done.", options: [{ id: "0", label: "ops", detail: "" }] }), "Send a message", "Deploy done."],
  ["sprout draft", b.routineProposalCard!(draftInput), "Bean proposes sprout digest", "DM Mia"],
  ["signal", b.coordinationCard!({ card: signalCard }), "Set deploy", "Lets 1 sprout run: ship"],
  ["group pause", b.coordinationCard!({ card: { ...signalCard, kind: "group", action: "pause", title: "Pause Work" } }), "Pause Work", "Lets 1 sprout run: ship"],
];
// What's only true while a card can be answered: the grant, what its buttons do, where to pick.
const OPEN_ONLY = /without a new card|Queue:|Run now|On hold now|Missing one|Picks up where|How it works/;

test.each(confirmCards(teamsCards))("expired %s card: title, kept text and the closing line; no controls or open-only text; twice is once", (_kind, card, title, kept) => {
  type Block = { type: string; id?: string; text?: string; wrap?: boolean };
  const ids = (card as { body: Block[] }).body.flatMap((b) => b.id ?? []);
  expect(new Set(ids).size).toBe(ids.length); // Teams rejects a card with a repeated id
  const expired = teamsCards.expiredCard(card) as { actions?: unknown; body: Block[] };
  expect(expired.body[0]).toMatchObject({ text: `⌛ Expired · ${title}`, wrap: true });
  expect(expired.body.at(-1)!.text).toBe("Nothing was done. Ask me again if you still want it.");
  expect(expired.actions).toBeUndefined();
  expect(expired.body.filter((b) => b.type.startsWith("Input."))).toEqual([]);
  expect(flatten(expired)).toContain(kept);
  expect(flatten(expired)).not.toMatch(OPEN_ONLY);
  expect(teamsCards.expiredCard(expired)).toEqual(expired);
});

test.each(confirmCards(teamsCards))("%s card with its deadline: one more line, gone once expired (#1722)", (_kind, card) => {
  type Card = { actions: object[]; body: { id?: string; text?: string }[] };
  const open = teamsCards.withDeadline(card, Date.parse("2026-12-24T15:10:00.123Z")) as Card;
  expect(open.body.at(-1)).toEqual({
    type: "TextBlock", id: "open-only-deadline", isSubtle: true, wrap: true,
    text: "Open until {{DATE(2026-12-24T15:10:00Z, SHORT)}} {{TIME(2026-12-24T15:10:00Z)}}",
  });
  expect(open.actions).toEqual((card as Card).actions);
  const ids = open.body.flatMap((b) => b.id ?? []);
  expect(new Set(ids).size).toBe(ids.length);
  expect(flatten(card)).not.toContain("Open until");
  expect(flatten(teamsCards.expiredCard(open))).not.toContain("Open until");
});

test("an expired card can close with another line", () => {
  const card = teamsCards.expiredCard(teamsCards.coordinationCard!({ card: signalCard }), "I restarted.") as { body: { text?: string }[] };
  expect(card.body.at(-1)!.text).toBe("I restarted.");
});

test.each(confirmCards(teamsCards).slice(0, 2))("expired %s card shows the prompt typed on it, not the original (#1729)", (_kind, card, _title, original) => {
  const text = flatten(teamsCards.expiredCard(card, undefined, "my own words"));
  expect(text).toContain("my own words");
  expect(text).not.toContain(original);
});
