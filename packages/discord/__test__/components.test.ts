import { expect, test } from "vitest";
import { DELEGATE_GRANT_LINE, LiveSessionProposalStore, ProposalStore, SkillProposalStore, SproutRunProposalStore, TodoProposalStore } from "@bean/core";
import type { CardBuilders, CoordinationCard } from "@bean/core";
import { discordCards } from "../src/components.js";
import { CONFIRM_CONTROLS } from "../src/late-tap.js";

const models = [
  { id: "sonnet", label: "Sonnet", aliases: { claude: "sonnet" }, availableOn: ["claude" as const] },
  { id: "gpt-5-5", label: "GPT-5.5", aliases: { opencode: "github-copilot/gpt-5.5" }, availableOn: ["opencode" as const] },
];

const proposalInput = {
  proposalId: "prop-1", projectPath: "/p/bean", skillName: "fix-bug",
  projects: [{ name: "bean", path: "/p/bean" }, { name: "web", path: "/p/web" }], scratch: true,
  instruction: "fix the <flaky> test & report", clis: ["claude" as const, "opencode" as const],
  skills: [{ name: "fix-bug" }, { name: "review-code" }],
  models, defaultCli: "claude" as const, defaultModel: "sonnet",
};

test("proposal message shows the verbatim instruction and carries the customId contract", () => {
  const s = JSON.stringify(discordCards.proposalCard(proposalInput));
  expect(s).toContain("fix the <flaky> test & report");
  expect(s).toContain("bean:confirm:prop-1");
  expect(s).toContain("bean:cancel-proposal:prop-1");
  expect(s).toContain("bean:cli:prop-1");
  expect(s).toContain("bean:model:prop-1");
});

test("proposal selects pre-select the resolved cli and model", () => {
  const card = discordCards.proposalCard(proposalInput) as {
    components: { components: { custom_id: string; options?: { value: string; default?: boolean }[] }[] }[];
  };
  const selects = card.components.flatMap((row) => row.components).filter((c) => c.options);
  const cli = selects.find((c) => c.custom_id === "bean:cli:prop-1");
  const model = selects.find((c) => c.custom_id === "bean:model:prop-1");
  expect(cli?.options?.find((o) => o.default)?.value).toBe("claude");
  expect(model?.options?.find((o) => o.default)?.value).toBe("sonnet");
  const skill = selects.find((c) => c.custom_id === "bean:skill:prop-1");
  expect(skill?.options?.find((o) => o.default)?.value).toBe("fix-bug");
});

test("proposal skill select defaults to the no-skill sentinel when no skill was picked", () => {
  const card = discordCards.proposalCard({ ...proposalInput, skillName: undefined }) as {
    components: { components: { custom_id: string; options?: { value: string; default?: boolean }[] }[] }[];
  };
  const skill = card.components.flatMap((r) => r.components).find((c) => c.custom_id === "bean:skill:prop-1");
  expect(skill?.options?.find((o) => o.default)?.value).toBe("__none__");
});

test("proposal skill select keeps the picked skill visible past the 24-option cap", () => {
  const many = Array.from({ length: 40 }, (_, i) => ({ name: `skill-${i}` }));
  const card = discordCards.proposalCard({ ...proposalInput, skillName: "skill-39", skills: many }) as {
    components: { components: { custom_id: string; options?: { value: string; default?: boolean }[] }[] }[];
  };
  const skill = card.components.flatMap((r) => r.components).find((c) => c.custom_id === "bean:skill:prop-1");
  expect(skill?.options).toHaveLength(25); // sentinel + 24
  expect(skill?.options?.find((o) => o.default)?.value).toBe("skill-39");
});

test("proposal skill select drops names past Discord's 100-char option-value cap", () => {
  const card = discordCards.proposalCard({ ...proposalInput, skills: [{ name: "x".repeat(101) }, { name: "ok" }] }) as {
    components: { components: { custom_id: string; options?: { value: string }[] }[] }[];
  };
  const skill = card.components.flatMap((r) => r.components).find((c) => c.custom_id === "bean:skill:prop-1");
  expect(skill?.options?.map((o) => o.value)).toEqual(["__none__", "ok"]);
});

type SelectCard = { embeds: { fields?: { name: string }[] }[]; components: { components: { custom_id: string; options?: { label: string; value: string; default?: boolean }[] }[] }[] };
const projectSelect = (card: SelectCard) => card.components[0]?.components.find((c) => c.custom_id === "bean:project:prop-1");

test("delegate proposal: project select is row 1 of 5, defaulting to the proposal's project, no Project field", () => {
  const card = discordCards.proposalCard(proposalInput) as SelectCard;
  expect(card.components).toHaveLength(5);
  const select = projectSelect(card);
  expect(select?.options?.map((o) => o.value)).toEqual(["__none__", "/p/bean", "/p/web"]);
  expect(select?.options?.find((o) => o.default)?.value).toBe("/p/bean");
  expect(card.embeds[0]?.fields ?? []).toEqual([]);
});

test("delegate proposal: the no-project option only with a scratch workspace, and defaults for scratch", () => {
  const without = discordCards.proposalCard({ ...proposalInput, scratch: false }) as SelectCard;
  expect(projectSelect(without)?.options?.map((o) => o.value)).toEqual(["/p/bean", "/p/web"]);
  const scratch = discordCards.proposalCard({ ...proposalInput, projectPath: "__none__" }) as SelectCard;
  expect(projectSelect(scratch)?.options?.find((o) => o.default)?.label).toBe("— no project (scratch) —");
});

test("delegate proposal: project select hoists the pick past the 25-option cap and drops >100-char paths", () => {
  const many = Array.from({ length: 40 }, (_, i) => ({ name: `p${i}`, path: `/p/${i}` }));
  const card = discordCards.proposalCard({
    ...proposalInput, projectPath: "/p/39", projects: [{ name: "long", path: "/" + "x".repeat(100) }, ...many],
  }) as SelectCard;
  const options = projectSelect(card)?.options ?? [];
  expect(options).toHaveLength(25);
  expect(options.slice(0, 2).map((o) => o.value)).toEqual(["__none__", "/p/39"]);
  expect(options.find((o) => o.default)?.value).toBe("/p/39");
  expect(options.every((o) => o.value.length <= 100)).toBe(true);
});

test("delegate proposal: model select hoists the default past the 25-option cap; no models = no row", () => {
  const many = Array.from({ length: 30 }, (_, i) => ({ id: `m${i}`, label: `M${i}`, aliases: {}, availableOn: ["claude" as const] }));
  const card = discordCards.proposalCard({ ...proposalInput, models: many, defaultModel: "m29" }) as SelectCard;
  const options = card.components.flatMap((r) => r.components).find((c) => c.custom_id === "bean:model:prop-1")?.options ?? [];
  expect(options).toHaveLength(25);
  expect(options[0]).toMatchObject({ value: "m29", default: true });
  const none = discordCards.proposalCard({ ...proposalInput, models: [] }) as SelectCard;
  expect(JSON.stringify(none)).not.toContain("bean:model:prop-1");
});

test("running message carries cancel-run and the tail in a code block", () => {
  const s = JSON.stringify(discordCards.runningCard({
    projectName: "bean", instruction: "x", startedBy: "scen", tail: "▸ Bash", runId: "run-1",
  }));
  expect(s).toContain("bean:cancel-run:run-1");
  expect(s).toContain("▸ Bash");
  expect(s).toContain("scen");
});

test("finished message has no components", () => {
  const card = discordCards.finishedCard({
    projectName: "bean", instruction: "x", startedBy: "scen", outcome: "done",
  }) as { components: unknown[] };
  expect(card.components).toEqual([]);
  expect(JSON.stringify(card)).toContain("done");
});

test("delegate cards clamp a long instruction to Discord's 4096-char embed description limit", () => {
  const instruction = "y".repeat(5000);
  const base = { projectName: "bean", instruction, startedBy: "scen" };
  const cards = [
    discordCards.proposalCard({ ...proposalInput, instruction }),
    discordCards.runningCard({ ...base, tail: "", runId: "run-1" }),
    discordCards.finishedCard({ ...base, outcome: "done" }),
  ] as { embeds: { description: string }[] }[];
  for (const card of cards) {
    const desc = card.embeds[0]?.description ?? "";
    expect(desc.length).toBe(4096);
    expect(desc.endsWith("…")).toBe(true);
  }
});

test("note proposal message shows the title/body and wires save/cancel customIds", () => {
  const s = JSON.stringify(discordCards.noteProposalCard({
    proposalId: "note-1", title: "Our chat", body: "## Summary\n\nwe talked", projectName: "bean", updating: false,
  }));
  expect(s).toContain("Our chat");
  expect(s).toContain("bean:save-note:note-1");
  expect(s).toContain("bean:cancel-note:note-1");
});

test("note result message has no components and states the outcome", () => {
  const card = discordCards.noteResultCard({ title: "Our chat", savedBy: "scen", outcome: "saved" }) as {
    components: unknown[];
  };
  expect(card.components).toEqual([]);
  expect(JSON.stringify(card)).toContain("saved");
});

test("todo proposal message shows the routine/text and wires queue/cancel customIds", () => {
  const s = JSON.stringify(discordCards.todoProposalCard({ proposalId: "todo-1", routine: "morning-triage", text: "check CI" }));
  expect(s).toContain('Queue a todo on \\"morning-triage\\"');
  expect(s).toContain("check CI");
  expect(s).toContain("bean:queue-todo:todo-1");
  expect(s).toContain("bean:cancel-todo:todo-1");
});

test("sprout-run card: action line, destinations, Run/Cancel; tapped = result and no buttons", () => {
  const plan = { routine: "pr-digest", action: "run" as const, actionLine: "Runs its steps once now", resultsTo: "Discord", paused: true, queuesNew: false };
  const s = JSON.stringify(discordCards.sproutRunCard({ proposalId: "sprout-1", plan }));
  for (const bit of ['Sprout \\"pr-digest\\"', "Runs its steps once now", "Discord", "On demand", "Runs once", "bean:run-sprout:sprout-1", "bean:cancel-sprout:sprout-1", '"label":"Run"']) {
    expect(s).toContain(bit);
  }
  const done = discordCards.sproutRunCard({ proposalId: "sprout-1", plan: { ...plan, action: "check" }, result: "nothing new" }) as { components: unknown[] };
  expect(done.components).toEqual([]);
  expect(JSON.stringify(done)).toContain("nothing new");
});

test("todo result message has no components and states the outcome", () => {
  const card = discordCards.todoResultCard({ routine: "morning-triage", queuedBy: "scen", outcome: "queued" }) as {
    components: unknown[];
  };
  expect(card.components).toEqual([]);
  expect(JSON.stringify(card)).toContain("Queued by scen");
});

test("note proposal clamps a long body to Discord's 4096-char embed description limit", () => {
  const card = discordCards.noteProposalCard({
    proposalId: "note-1", title: "T", body: "x".repeat(5000), updating: false,
  }) as { embeds: { description: string }[] };
  const desc = card.embeds[0]?.description ?? "";
  expect(desc.length).toBeLessThanOrEqual(4096);
  expect(desc).toContain("(preview cut to fit; saving keeps all of it)");
  const skill = discordCards.skillProposalCard({ proposalId: "s", name: "web", body: "x".repeat(5000), updating: false });
  expect(JSON.stringify(skill)).toContain("(preview cut to fit; saving keeps all of it)");
});

test("every custom_id built from a store's id fits Discord's 100 characters (#1719)", () => {
  const id = (store: { add(p: never): { id: string } }) => store.add({} as never).id;
  const plan = { routine: "pr-digest", action: "run" as const, actionLine: "Runs", resultsTo: "Discord", paused: false, queuesNew: false };
  const live = id(new LiveSessionProposalStore());
  const prop = id(new ProposalStore());
  const cards = [
    discordCards.proposalCard({ ...proposalInput, proposalId: prop }),
    discordCards.liveSessionProposalCard({
      proposalId: live, projectName: "bean", instruction: "go", projects: proposalInput.projects, skills: proposalInput.skills,
      models: [{ id: "sonnet", label: "sonnet", availableOn: ["claude"] }], cli: "claude", clis: ["claude", "codex"],
    }),
    discordCards.skillProposalCard({ proposalId: id(new SkillProposalStore()), name: "web", body: "# W", updating: false }),
    discordCards.todoProposalCard({ proposalId: id(new TodoProposalStore()), routine: "r", text: "t", runNow: true }),
    discordCards.sproutRunCard({ proposalId: id(new SproutRunProposalStore()), plan }),
  ];
  const ids = [...JSON.stringify(cards).matchAll(/"custom_id":"([^"]+)"/g)].map((m) => m[1]!);
  expect(ids).toHaveLength(7 + 8 + 2 + 3 + 2);
  // The edit modals' ids are built in server.ts, not by a card.
  for (const c of [...ids, `bean:delegate-editsubmit:${prop}`, `bean:live-editsubmit:${live}`]) expect(c.length).toBeLessThanOrEqual(100);
});

test("live-session card renders project/skill/cli/model dropdowns, edit+start+cancel, defaults selected", () => {
  const card = discordCards.liveSessionProposalCard({
    proposalId: "live-1", projectName: "bean", instruction: "investigate the auth bug",
    model: "opus", skillName: "review",
    projects: [{ name: "bean", path: "/p/bean" }, { name: "web", path: "/p/web" }],
    models: [{ id: "sonnet", label: "sonnet", availableOn: ["claude"] }, { id: "opus", label: "opus", availableOn: ["claude"] }, { id: "gpt-5.5", label: "gpt-5.5", availableOn: ["codex"] }],
    skills: [{ name: "review" }, { name: "fix-bug" }], cli: "claude", clis: ["claude", "codex"],
  }) as { components: { components: { custom_id: string; options?: { value: string; default?: boolean }[] }[] }[] };
  const s = JSON.stringify(card);
  expect(s).toContain("investigate the auth bug");
  expect(s).toContain("bean:live-project:live-1");
  expect(s).toContain("bean:live-skill:live-1");
  expect(s).toContain("bean:live-cli:live-1");
  expect(s).toContain("bean:live-model:live-1");
  expect(s).toContain("bean:live-edit:live-1");
  expect(s).toContain("bean:start-live:live-1");
  expect(s).toContain("bean:cancel-live:live-1");
  const selects = card.components.flatMap((r) => r.components).filter((c) => c.options);
  expect(selects.find((c) => c.custom_id === "bean:live-project:live-1")?.options?.find((o) => o.default)?.value).toBe("/p/bean");
  expect(selects.find((c) => c.custom_id === "bean:live-model:live-1")?.options?.find((o) => o.default)?.value).toBe("opus");
  // Only the selected CLI's models; the CLI picker defaults to the selected CLI.
  expect(selects.find((c) => c.custom_id === "bean:live-model:live-1")?.options?.map((o) => o.value)).toEqual(["sonnet", "opus"]);
  expect(selects.find((c) => c.custom_id === "bean:live-cli:live-1")?.options?.find((o) => o.default)?.value).toBe("claude");
  expect(selects.find((c) => c.custom_id === "bean:live-skill:live-1")?.options?.find((o) => o.default)?.value).toBe("review");
  // 5-row cap: project, skill, cli, model, buttons.
  expect(card.components).toHaveLength(5);
  // Start leads; the rarely-touched Mode toggle sits by Cancel.
  expect(card.components[4]!.components.map((b) => b.custom_id)).toEqual(
    ["bean:start-live:live-1", "bean:live-edit:live-1", "bean:live-mode:live-1", "bean:cancel-live:live-1"]);
});

test("live-session skill picker defaults to the no-skill sentinel when none is chosen", () => {
  const card = discordCards.liveSessionProposalCard({
    proposalId: "live-3", projectName: "bean", instruction: "go",
    projects: [{ name: "bean", path: "/p/bean" }], models: [], skills: [{ name: "review" }], cli: "claude", clis: ["claude"],
  }) as { components: { components: { custom_id: string; options?: { value: string; default?: boolean }[] }[] }[] };
  const skill = card.components.flatMap((r) => r.components).find((c) => c.custom_id === "bean:live-skill:live-3");
  expect(skill?.options?.find((o) => o.default)?.value).toBe("__none__");
});

test("live-session card omits model/skill/cli dropdowns when none are configured", () => {
  const card = discordCards.liveSessionProposalCard({
    proposalId: "live-2", projectName: "bean", instruction: "go",
    projects: [{ name: "bean", path: "/p/bean" }], models: [], skills: [], cli: "claude", clis: [],
  });
  const s = JSON.stringify(card);
  expect(s).not.toContain("bean:live-model:");
  expect(s).not.toContain("bean:live-skill:");
  expect(s).not.toContain("bean:live-cli:");
});

test("running card clamps a long tail to Discord's 1024-char field limit, keeping the newest end", () => {
  const tail = "a".repeat(2000) + "END";
  const card = discordCards.runningCard({
    projectName: "bean", instruction: "search", startedBy: "scen", tail, runId: "run-1",
  }) as { embeds: { fields: { value: string }[] }[] };
  const value = card.embeds[0]!.fields[0]!.value;
  expect(value.length).toBeLessThanOrEqual(1024);
  expect(value.endsWith("END")).toBe(true);
});

test("running card's Progress is plain text, not a code fence", () => {
  const card = discordCards.runningCard({
    projectName: "bean", instruction: "search", startedBy: "scen", tail: "Checking the logs.", runId: "run-1",
  }) as { embeds: { fields: { name: string; value: string }[] }[] };
  expect(card.embeds[0]!.fields[0]).toEqual({ name: "Progress", value: "Checking the logs." });
});

test("delegate proposal has Edit prompt / Run / Cancel buttons, in that order", () => {
  const card = discordCards.proposalCard(proposalInput) as {
    components: { components: { type: number; label?: string; custom_id: string }[] }[];
  };
  const buttons = card.components.flatMap((r) => r.components).filter((c) => c.type === 2);
  expect(buttons.map((b) => b.label)).toEqual(["Edit prompt", "Run", "Cancel"]);
  expect(buttons[0]?.custom_id).toBe("bean:delegate-edit:prop-1");
});

test("a re-rendered delegate proposal uses the supplied select defaults", () => {
  const card = discordCards.proposalCard({ ...proposalInput, skillName: "review-code", defaultCli: "opencode", defaultModel: "gpt-5-5" }) as {
    components: { components: { custom_id: string; options?: { value: string; default?: boolean }[] }[] }[];
  };
  const selects = card.components.flatMap((r) => r.components).filter((c) => c.options);
  const pick = (id: string): string | undefined => selects.find((c) => c.custom_id === id)?.options?.find((o) => o.default)?.value;
  expect(pick("bean:skill:prop-1")).toBe("review-code");
  expect(pick("bean:cli:prop-1")).toBe("opencode");
  expect(pick("bean:model:prop-1")).toBe("gpt-5-5");
});

test("Continue live: a button on finished/ended cards only when the custom_id fits; resume card locks the project", () => {
  const base = { projectName: "bean", instruction: "x", startedBy: "scen", outcome: "error" as const };
  const withButton = JSON.stringify(discordCards.finishedCard({ ...base, resumeLiveId: "sess-1" }));
  expect(withButton).toContain("bean:resume-live:sess-1");
  expect(withButton).toContain("Continue live");
  const tooLong = discordCards.finishedCard({ ...base, resumeLiveId: "a".repeat(90) }) as { components: unknown[] };
  expect(tooLong.components).toEqual([]);
  expect(JSON.stringify(discordCards.liveSessionResultCard({ projectName: "bean", startedBy: "scen", outcome: "ended", resumeLiveId: "sess-1" })))
    .toContain("bean:resume-live:sess-1");
  expect(JSON.stringify(discordCards.liveSessionResultCard({ projectName: "bean", startedBy: "scen", outcome: "started", prompt: "fix the login bug" })))
    .toContain("fix the login bug");

  const card = JSON.stringify(discordCards.liveSessionProposalCard({
    proposalId: "live-1", projectName: "other", instruction: "",
    projects: [{ name: "bean", path: "/p/bean" }], models: [], skills: [{ name: "review" }], cli: "codex", clis: [], agent: "codex", continues: "fix the flaky test",
  }));
  // No opening turn: no prompt to edit, no skill to frame it.
  expect(card).toContain("on your next message here");
  expect(card).not.toContain("bean:live-edit:");
  expect(card).not.toContain("bean:live-skill:");
  // A resume's engine is frozen: an Agent fact, no CLI picker.
  expect(card).toContain("Agent");
  expect(card).not.toContain('bean:live-cli:');
  expect(card).toContain("Continues");
  expect(card).toContain("fix the flaky test");
  expect(card).not.toContain("bean:live-project:");
});

test("routine card: toggle shows the current state, an invalid draft has no controls", () => {
  const input = {
    proposalId: "routine-1", name: "mia-summary", updating: false, enabled: true,
    schedule: "Weekdays at 7:00 AM (America/Toronto)", steps: [], sinks: ["DM Mia"],
  };
  const ok = discordCards.routineProposalCard!(input) as { embeds: { fields: { value: string }[] }[]; components: { components: { label: string; custom_id: string }[] }[] };
  expect(ok.embeds[0]!.fields.every((f) => f.value.length > 0)).toBe(true); // Discord rejects empty field values
  expect(ok.components[0]!.components.map((b) => b.custom_id)).toEqual([
    "bean:toggle-routine:routine-1", "bean:save-routine:routine-1", "bean:cancel-routine:routine-1",
  ]);
  expect(ok.components[0]!.components[0]!.label).toBe("Enabled: on");
  const bad = discordCards.routineProposalCard!({ ...input, problem: "bad cron" }) as typeof ok;
  expect(bad.components).toEqual([]);
  const draft = discordCards.routineProposalCard!({ ...input, enabled: false, ownerEnables: "Scen" }) as typeof ok;
  expect(draft.components[0]!.components.map((b) => b.label)).toEqual(["Save draft", "Cancel"]);
  expect(JSON.stringify(draft.embeds)).toContain("Scen turns it on.");
});

test("routine card: What changes is the first field, and the longest card stays within Discord's limits (#1696)", () => {
  const long = "x".repeat(5000);
  const card = discordCards.routineProposalCard!({
    proposalId: "routine-1", name: long, updating: true, enabled: true, description: long, schedule: long, steps: [long], sinks: [long],
    todoNote: long, warnings: [long], ownerEnables: long, changes: ["x".repeat(978), "Nothing else changes."],
  }) as { embeds: { title: string; description: string; fields: { name: string; value: string }[] }[] };
  const { title, description, fields } = card.embeds[0]!;
  expect(fields[0]).toEqual({ name: "What changes", value: `${"x".repeat(978)}\nNothing else changes.` });
  expect(fields).toHaveLength(7);
  expect(fields.every((f) => f.value.length <= 1024)).toBe(true);
  expect(title.length + description.length + fields.reduce((n, f) => n + f.name.length + f.value.length, 0)).toBeLessThanOrEqual(6000);
});

test("note archive cards: Archive/Cancel on the proposal, Restore with the note id on the receipt only", () => {
  const p = JSON.stringify(discordCards.noteArchiveProposalCard({
    proposalId: "archive-1", title: "Groceries", updated: "2026-10-01T12:00:00.000Z", snippet: "milk and eggs",
  }));
  expect(p).toContain("bean:archive-note:archive-1");
  expect(p).toContain("bean:cancel-archive-note:archive-1");
  expect(p).toContain("milk and eggs");
  const id = "0f8c2a4e-6b1d-4c3e-9a7f-2d5b8e1c4a90";
  expect(JSON.stringify(discordCards.noteArchiveResultCard({ title: "Groceries", by: "mia", outcome: "archived", noteId: id })))
    .toContain(`bean:restore-note:${id}`);
  expect(JSON.stringify(discordCards.noteArchiveResultCard({ title: "Groceries", by: "mia", outcome: "cancelled" }))).not.toContain("restore-note");
  // A slug too long for the 100-char custom_id gets no (truncated, useless) button.
  expect(JSON.stringify(discordCards.noteArchiveResultCard({ title: "G", by: "mia", outcome: "archived", noteId: "x".repeat(90) }))).not.toContain("restore-note");
});

test("send card (#689): 24 options + the hoisted pick, ids as values, Send/Cancel; a result drops the controls", () => {
  const options = Array.from({ length: 30 }, (_, i) => ({ id: String(i), label: `room-${i}`, detail: "Home · channel" }));
  const card = discordCards.sendCard!({ proposalId: "send-1", body: "Deploy done.", options, pick: "29" }) as {
    components: { components: { custom_id: string; options?: { value: string; default: boolean }[] }[] }[];
  };
  const select = card.components[0]!.components[0]!;
  expect(select.custom_id).toBe("bean:send-pick:send-1");
  expect(select.options).toHaveLength(25);
  expect(select.options![0]).toMatchObject({ value: "29", default: true });
  const s = JSON.stringify(card);
  for (const bit of ["Deploy done.", "Posts as Bean", "bean:send-confirm:send-1", "bean:send-cancel:send-1"]) expect(s).toContain(bit);
  const done = discordCards.sendCard!({ proposalId: "send-1", body: "Deploy done.", options: [], result: "Queued → ops" }) as { components: unknown[] };
  expect(done.components).toEqual([]);
  expect(JSON.stringify(done)).toContain("Queued → ops");
});

test("finished/ended cards say what Continue live resumes, or why it's missing, within Discord's limits (#1002)", () => {
  const base = {
    projectName: "bean", instruction: "x".repeat(5000), startedBy: "scen", outcome: "done" as const, agent: "claude",
    lastLine: "…" + "y".repeat(199), resume: "claude --resume sess-1",
  };
  type Embed = { title: string; description?: string; fields?: { name: string; value: string }[]; footer?: { text: string } };
  const embedOf = (card: object): Embed => (card as { embeds: Embed[] }).embeds[0]!;
  const size = (e: Embed): number =>
    e.title.length + (e.description?.length ?? 0) + (e.footer?.text.length ?? 0) + (e.fields ?? []).reduce((n, f) => n + f.name.length + f.value.length, 0);

  const offered = embedOf(discordCards.finishedCard({ ...base, resumeLiveId: "sess-1" }));
  expect(offered.fields?.map((f) => f.name)).toEqual(["Agent", "Last", "Resume (bean)"]);
  expect(offered.footer?.text).toBe("Continue live reopens this claude session with everything it did so far. Messages here go to it until you end it.");
  expect(size(offered)).toBeLessThanOrEqual(6000);
  expect(offered.description!.length).toBeLessThanOrEqual(4096);

  expect(embedOf(discordCards.finishedCard({ ...base, noContinue: "disabled" })).footer?.text).toContain("live sessions are off");
  expect(embedOf(discordCards.finishedCard({ ...base, noContinue: "cli-missing" })).footer?.text).toContain("claude isn't installed here any more");
  // An id too long for the 100-char custom_id: no button, and the footer says why.
  const tooLong = discordCards.finishedCard({ ...base, resumeLiveId: "a".repeat(90) }) as { components: unknown[] };
  expect(tooLong.components).toEqual([]);
  expect(embedOf(tooLong).footer?.text).toContain("can't be offered on this surface");

  const ended = discordCards.liveSessionResultCard({
    projectName: "bean", startedBy: "scen", outcome: "ended", prompt: "p".repeat(5000), agent: "codex", turns: 3,
    lastLine: "z".repeat(200), resumeLiveId: "sess-2",
  });
  const e = embedOf(ended);
  expect(e.fields?.map((f) => `${f.name}=${f.value.length > 10 ? "…" : f.value}`)).toEqual(["Agent=codex", "Turns=3", "Last=…"]);
  expect(e.footer?.text).toContain("this codex session");
  expect(size(e)).toBeLessThanOrEqual(6000);
  expect(JSON.stringify(ended)).toContain("bean:resume-live:sess-2");
  // started/cancelled cards stay bare.
  expect(embedOf(discordCards.liveSessionResultCard({ projectName: "bean", startedBy: "scen", outcome: "started", agent: "codex" })).fields).toBeUndefined();
});

test("skill proposal card shows the browser line for on and off, and none otherwise", () => {
  const card = (browser?: "on" | "off") =>
    JSON.stringify(discordCards.skillProposalCard({ proposalId: "s", name: "web", body: "# W", updating: true, ...(browser ? { browser } : {}) }));
  expect(card("on")).toContain("🌐 uses your browser (and computer on codex)");
  expect(card("off")).toContain("🌐 no longer uses your browser");
  expect(card()).not.toContain("🌐");
});

test("delegate proposal states its task grant; a continuation's compact card has Cancel only once it has a run id", () => {
  expect(JSON.stringify(discordCards.proposalCard(proposalInput))).toContain(DELEGATE_GRANT_LINE);
  const base = { projectName: "bean", instruction: "and the tests too", startedBy: "scen", continued: true as const };
  const posted = discordCards.runningCard({ ...base, runId: "" }) as { embeds: { title: string }[]; components: unknown[] };
  expect(posted.embeds[0]!.title).toBe("⏳ ↻ Continuing in bean… (asked by scen)");
  expect(posted.components).toEqual([]);
  expect(JSON.stringify(discordCards.runningCard({ ...base, runId: "run-2" }))).toContain("bean:cancel-run:run-2");
});

test("delegate card titles lead with a status glyph; an error reads as failed (#1296)", () => {
  const base = { projectName: "bean", instruction: "x", startedBy: "scen" };
  const title = (card: object): string => (card as { embeds: { title: string }[] }).embeds[0]?.title ?? "";
  expect(title(discordCards.runningCard({ ...base, tail: "", runId: "r" }))).toBe("⏳ Running in bean… (started by scen)");
  expect(title(discordCards.runningCard({ ...base, tail: "", continued: true }))).toMatch(/^⏳ ↻ Continuing/);
  expect(title(discordCards.runningCard({ ...base, tail: "", followUp: 1 }))).toMatch(/^⏳ ↻ Following up/);
  expect(title(discordCards.finishedCard({ ...base, outcome: "done" }))).toBe("✅ Run done in bean (started by scen)");
  expect(title(discordCards.finishedCard({ ...base, outcome: "error" }))).toBe("❌ Run failed in bean (started by scen)");
  expect(title(discordCards.finishedCard({ ...base, outcome: "cancelled" }))).toBe("⏹ Run cancelled in bean (started by scen)");
});

test("reminder receipt (#1358): a series shows Repeats + Next and a Stop repeating button; a one-off keeps When + Cancel", () => {
  type Card = { embeds: { title: string; fields: { name: string; value: string }[] }[]; components: { components: { label: string; custom_id: string }[] }[] };
  const at = "2026-12-14T13:30:00.000Z";
  const series = discordCards.reminderCard!({ reminderId: "s-1", text: "water", at, schedule: "Weekdays at 8:30 AM (America/Toronto) until Dec 20" }) as Card;
  expect(series.embeds[0]!.title).toBe("⏰ Repeating reminder set");
  expect(series.embeds[0]!.fields).toEqual([
    { name: "Repeats", value: "Weekdays at 8:30 AM (America/Toronto) until Dec 20" },
    { name: "Next", value: `<t:${Date.parse(at) / 1000}:F>` },
  ]);
  expect(series.components[0]!.components[0]).toMatchObject({ label: "Stop repeating", custom_id: "bean:cancel-reminder:s-1" });
  const once = discordCards.reminderCard!({ reminderId: "r-1", text: "bins", at }) as Card;
  expect(once.embeds[0]!.title).toBe("⏰ Reminder set");
  expect(once.embeds[0]!.fields.map((f) => f.name)).toEqual(["When"]);
  expect(once.components[0]!.components[0]).toMatchObject({ label: "Cancel", custom_id: "bean:cancel-reminder:r-1" });
});

test("note update card: target, versions and changed lines instead of the body; a long diff says it was cut (#1429)", () => {
  const change = { fromTitle: "Trip", fromVersion: 3, added: ["- [ ] renew passport", "```"], removed: ["- [ ] old line"] };
  const card = discordCards.noteProposalCard({
    proposalId: "note-1", title: "Trip", body: "SECRET-BODY", updating: true, change,
  }) as { embeds: { description: string }[] };
  const desc = card.embeds[0]?.description ?? "";
  expect(desc).toContain('"Trip" · v3 → v4');
  expect(desc).toContain("```diff\n- - [ ] old line\n+ - [ ] renew passport\n+ `​``\n```");
  expect(desc).not.toContain("SECRET-BODY");
  expect(JSON.stringify(card)).toContain('"label":"Update note"');

  const long = discordCards.noteProposalCard({
    proposalId: "note-1", title: "Trip", body: "", updating: true,
    change: { ...change, added: Array.from({ length: 200 }, (_, i) => `line ${i} ${"x".repeat(40)}`) },
  }) as { embeds: { description: string }[] };
  const ld = long.embeds[0]?.description ?? "";
  expect(ld.length).toBeLessThanOrEqual(4096);
  expect(ld).toMatch(/…\d+ more changed line\(s\) not shown$/);
});

test("note result: a stale save says the note changed since Bean read it (#1429)", () => {
  const card = discordCards.noteResultCard({ title: "Trip", savedBy: "scen", outcome: "stale" });
  expect(JSON.stringify(card)).toContain("changed since Bean read it");
});

test("note update card keeps whole long lines, a long title, and escaped backticks inside the limit (#1429)", () => {
  const desc = (change: { fromTitle: string; fromVersion: number; added: string[]; removed: string[] }, title = change.fromTitle) =>
    (discordCards.noteProposalCard({ proposalId: "note-1", title, body: "", updating: true, change }) as { embeds: { description: string }[] }).embeds[0]?.description ?? "";
  const prefix = "x".repeat(400);
  const kept = desc({ fromTitle: "Bills", fromVersion: 1, added: [`${prefix} paid`], removed: [`${prefix} due`] });
  expect(kept).toContain(`- ${prefix} due`);
  expect(kept).toContain(`+ ${prefix} paid`);

  const titled = desc({ fromTitle: "T".repeat(5000), fromVersion: 1, added: ["new line"], removed: [] });
  expect(titled).toContain("+ new line");
  expect(titled.length).toBeLessThanOrEqual(4096);

  const ticks = desc({ fromTitle: "T", fromVersion: 1, added: Array.from({ length: 300 }, () => "```".repeat(10)), removed: [] });
  expect(ticks.length).toBeLessThanOrEqual(4096);
  expect(ticks).toMatch(/```\n…\d+ more changed line\(s\) not shown$/);

  const oneHuge = desc({ fromTitle: "T", fromVersion: 1, added: ["y".repeat(5000)], removed: [] });
  expect(oneHuge).not.toContain("No lines changed");
  expect(oneHuge).toMatch(/…1 more changed line\(s\) not shown$/);
});

test("signal and group cards show everything they do, then only the outcome (#1673)", () => {
  const buttons = (c: object): string[] => (c as { components: { components: { label: string }[] }[] }).components.flatMap((r) => r.components.map((b) => b.label));
  const card = { id: "c-1", kind: "signal" as const, action: "clear" as const, title: "Clear deploy", change: "busy → not set", lines: ["Lets 1 sprout run: ship"] };
  const s = JSON.stringify(discordCards.coordinationCard!({ card }));
  for (const text of ["Clear deploy", "busy → not set", "Lets 1 sprout run: ship"]) expect(s).toContain(text);
  expect(s).toContain("bean:confirm-signal:c-1");
  expect(s).toContain("bean:cancel-signal:c-1");
  expect(buttons(discordCards.coordinationCard!({ card }))).toEqual(["Clear", "Cancel"]);
  expect(JSON.stringify(discordCards.coordinationCard!({ card: { ...card, kind: "group", action: "pause" } }))).toContain("bean:confirm-group-pause:c-1");
  const done = discordCards.coordinationCard!({ card, result: "Cleared" });
  expect(buttons(done)).toEqual([]);
  expect(JSON.stringify(done)).toContain("Cleared");
  const plan = { routine: "drain", action: "run" as const, actionLine: "Works through 2 queued todos", resultsTo: "this chat", paused: false, queuesNew: false, todoDriven: true as const, thenTargets: ["after"] };
  const held = discordCards.sproutRunCard({ proposalId: "p", plan: { ...plan, held: { text: "deploy = busy", canForce: true } } });
  expect(buttons(held)).toEqual(["Run 1 task anyway", "Cancel"]);
  expect(JSON.stringify(held)).toContain("On hold: deploy = busy");
  expect(JSON.stringify(held)).toContain("Then hands off to: after");
  expect(buttons(discordCards.sproutRunCard({ proposalId: "p", plan: { ...plan, held: { text: "x", canForce: false } } }))).toEqual(["Run", "Cancel"]);
});

test("a set-time sprout card spells out its time and offers Schedule (#1762)", () => {
  const buttons = (c: object): string[] => (c as { components: { components: { label: string }[] }[] }).components.flatMap((r) => r.components.map((b) => b.label));
  const when = "Fri, Dec 25, 10:00 PM (America/Toronto)";
  const plan = {
    routine: "ship", action: "run" as const, actionLine: `Runs once ${when}`, resultsTo: "this chat", paused: true, queuesNew: false,
    once: { at: "2026-12-26T03:00:00.000Z", when }, notes: ["Replaces the run set for Sat, Dec 26, 9:00 AM"],
  };
  const open = discordCards.sproutRunCard({ proposalId: "p", plan });
  expect(buttons(open)).toEqual(["Schedule", "Cancel"]);
  for (const text of [plan.actionLine, plan.notes[0]!]) expect(JSON.stringify(open)).toContain(text);
  expect(JSON.stringify(open)).not.toMatch(/once now/);
  const done = discordCards.sproutRunCard({ proposalId: "p", plan, result: `Scheduled for ${when}` });
  expect(buttons(done)).toEqual([]);
  expect(JSON.stringify(done)).toContain(`Scheduled for ${when}`);
});

test("failed cards have no controls, say what didn't happen, and keep the draft (#1723)", () => {
  const change = { fromTitle: "Trip", fromVersion: 3, added: ["renew passport"], removed: ["old line"] };
  const long = "x".repeat(5000);
  const failed = { by: "scen", savedBy: "scen", startedBy: "scen", queuedBy: "scen", outcome: "failed" as const };
  for (const [card, ...texts] of [
    [discordCards.noteResultCard({ ...failed, title: "Trip", draft: { body: "pack charger" } }), "Note not saved", "Trip", "pack charger"],
    [discordCards.noteResultCard({ ...failed, title: "Trip", draft: { body: "SECRET", change } }), "Note not saved", "- old line", "+ renew passport"],
    [discordCards.noteResultCard({ ...failed, title: "Trip", draft: { body: long } }), "Note not saved", "shortened"],
    [discordCards.skillResultCard({ ...failed, name: "changelog", body: "# Steps" }), "Skill not saved", "changelog", "# Steps"],
    [discordCards.skillResultCard({ ...failed, name: "changelog", body: long }), "Skill not saved", "shortened"],
    [discordCards.todoResultCard({ ...failed, routine: "nightly", text: "check CI" }), "Todo not queued", "nightly", "check CI"],
    [discordCards.todoResultCard({ ...failed, routine: "nightly", text: long }), "Todo not queued"],
    [discordCards.noteArchiveResultCard({ ...failed, title: "Trip", noteId: "n-1" }), "Note not archived", "Trip"],
    [discordCards.liveSessionResultCard({ ...failed, projectName: "bean", prompt: "fix it" }), "Live session not started in bean", "fix it"],
  ] as [object, ...string[]][]) {
    const { embeds, components } = card as { embeds: { title: string; description: string }[]; components: unknown[] };
    expect(components).toEqual([]);
    for (const t of texts) expect(`${embeds[0]!.title}\n${embeds[0]!.description}`).toContain(t);
    expect(embeds[0]!.description.length).toBeLessThanOrEqual(4096);
    expect(JSON.stringify(card)).not.toMatch(/is saved|SECRET/);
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
  ["delegate", b.proposalCard(proposalInput), "Bean proposes a delegate run", "fix the <flaky> test"],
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

test.each(confirmCards(discordCards))("expired %s card: title, kept text and the closing line; no controls or open-only text; twice is once", (_kind, card, title, kept) => {
  const expired = discordCards.expiredCard(card) as { embeds: { title: string; footer: { text: string } }[]; components: unknown[] };
  expect(expired.embeds[0]!.title).toBe(`⌛ Expired · ${title}`);
  expect(expired.embeds[0]!.footer).toEqual({ text: "Nothing was done. Ask me again if you still want it." });
  expect(expired.components).toEqual([]); // present, or an edit would keep the old buttons
  expect(JSON.stringify(expired)).toContain(kept);
  expect(JSON.stringify(expired)).not.toMatch(OPEN_ONLY);
  expect(discordCards.expiredCard(expired)).toEqual(expired);
});

test.each(confirmCards(discordCards))("%s card with its deadline: one more field, gone once expired (#1722)", (_kind, card) => {
  const open = discordCards.withDeadline(card, 1_800_000_600_999) as { embeds: { fields: object[] }[]; components: object[] };
  expect(open.embeds[0]!.fields.at(-1)).toEqual({ name: "Open until", value: "<t:1800000600:t> (<t:1800000600:R>)" });
  expect(open.components).toEqual((card as { components: object[] }).components);
  expect(JSON.stringify(card)).not.toContain("Open until");
  expect(JSON.stringify(discordCards.expiredCard(open))).not.toMatch(/Open until|<t:1800000600/);
});

test("the largest cards stay within Discord's limits with the deadline, and once expired (#1722)", () => {
  const long = "x".repeat(9000);
  const change = { fromTitle: "Trip", fromVersion: 1, added: Array.from({ length: 300 }, () => "y".repeat(60)), removed: [] };
  const draft = { ...draftInput, name: long, updating: true, description: long, schedule: long, steps: [long], sinks: [long], todoNote: long, warnings: [long] };
  const cards = [
    discordCards.noteProposalCard({ proposalId: "n", title: "Trip", body: long, updating: false, projectName: "bean", imageCount: 4 }),
    discordCards.noteProposalCard({ proposalId: "n", title: "Trip", body: long, updating: true, projectName: "bean", change }),
    discordCards.skillProposalCard({ proposalId: "s", name: "changelog", body: long, updating: true, browser: "on" }),
    discordCards.sproutRunCard({ proposalId: "r", plan: { ...sproutPlan, routine: long, actionLine: long, resultsTo: long, paused: true, held: { text: long, canForce: true }, thenTargets: [long] } }),
    discordCards.routineProposalCard!({ ...draft, changes: [long] }),
    discordCards.routineProposalCard!({ ...draft, ownerEnables: long }),
    discordCards.proposalCard({ ...proposalInput, instruction: long }),
    discordCards.liveSessionProposalCard({ ...liveInput, instruction: long }),
    discordCards.sendCard!({ proposalId: "s", body: long, options: [] }),
    discordCards.coordinationCard!({ card: { ...signalCard, title: long, lines: [long] } }),
  ];
  for (const open of cards.map((c) => discordCards.withDeadline(c, 1_800_000_600_000))) {
    expect(JSON.stringify(open)).toContain("Open until");
    for (const c of [open, discordCards.expiredCard(open, "I restarted after posting this. Ask me again if you still want it.")]) {
      const { title, description = "", fields = [], footer } = (c as { embeds: { title: string; description?: string; fields?: { name: string; value: string }[]; footer?: { text: string } }[] }).embeds[0]!;
      expect(title.length + description.length + (footer?.text.length ?? 0) + fields.reduce((n, f) => n + f.name.length + f.value.length, 0), title.slice(0, 40)).toBeLessThanOrEqual(6000);
      expect(fields.length).toBeLessThanOrEqual(25);
    }
  }
});

test("an expired card's title stays within Discord's 256 characters", () => {
  const card = discordCards.expiredCard(discordCards.coordinationCard!({ card: { ...signalCard, title: "x".repeat(300) } })) as { embeds: { title: string }[] };
  expect(card.embeds[0]!.title).toHaveLength(256);
});

test("an expired card can close with another line", () => {
  const card = discordCards.expiredCard(discordCards.coordinationCard!({ card: signalCard }), "I restarted.") as { embeds: { footer: object }[] };
  expect(card.embeds[0]!.footer).toEqual({ text: "I restarted." });
});

test("the late-tap list is exactly the confirm cards' controls plus the edit submits (#1721)", () => {
  const controls = (card: object): string[] => [...JSON.stringify(card).matchAll(/"custom_id":"bean:([a-z-]+):/g)].map((m) => m[1]!);
  const live = discordCards.liveSessionProposalCard({ ...liveInput, models: [{ id: "gpt", label: "GPT", aliases: {}, availableOn: ["codex" as const] }] });
  const confirm = new Set([live, ...confirmCards(discordCards).map(([, card]) => card)].flatMap(controls));
  expect([...confirm, "delegate-editsubmit", "live-editsubmit"].sort()).toEqual([...CONFIRM_CONTROLS].sort());

  const run = { projectName: "bean", instruction: "x", startedBy: "scen" };
  const others = [
    discordCards.runningCard({ ...run, runId: "r" }),
    discordCards.finishedCard({ ...run, outcome: "done", resumeLiveId: "s" }),
    discordCards.liveSessionResultCard({ projectName: "bean", startedBy: "scen", outcome: "ended", resumeLiveId: "s" }),
    discordCards.noteResultCard({ title: "Trip", savedBy: "scen", outcome: "saved" }),
    discordCards.noteArchiveResultCard({ noteId: "n", title: "Trip", by: "scen", outcome: "archived" }),
    discordCards.reminderCard!({ reminderId: "r", text: "bins", at: "2026-12-14T13:30:00.000Z" }),
    discordCards.todoResultCard({ routine: "nightly", queuedBy: "scen", outcome: "queued" }),
    discordCards.skillResultCard({ name: "changelog", savedBy: "scen", outcome: "saved" }),
    discordCards.routineResultCard!({ name: "digest", by: "scen", outcome: "saved", enabled: true }),
    discordCards.sproutRunCard({ proposalId: "p", plan: sproutPlan, result: "Started" }),
    discordCards.coordinationCard!({ card: signalCard, result: "Set" }),
    discordCards.sendCard!({ proposalId: "p", body: "x", options: [], result: "Sent" }),
  ].flatMap(controls);
  expect(others.sort()).toEqual(["cancel-reminder", "cancel-run", "restore-note", "resume-live", "resume-live"]);
  expect(others.filter((c) => CONFIRM_CONTROLS.has(c))).toEqual([]);
});
