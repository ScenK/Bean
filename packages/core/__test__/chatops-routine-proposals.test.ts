import { describe, expect, test } from "vitest";
import {
  changeCardLines, CHANGE_LINES_MAX, describeSchedule, describeStep, draftReplaces, parseRoutineCommand, routineCardInput, routineDraftCard, RoutineProposalStore, routineListText, RUNS_UNTIL_OFF,
} from "../src/chatops/routine-proposals.js";
import { draftNames } from "../src/routine-store.js";
import { homeDestination } from "../src/sprout-trigger.js";
import type { Routine } from "../src/routine-store.js";
import type { Project } from "../src/types.js";

const base: Routine = { name: "r", enabled: true, cron: "0 7 * * 1-5", steps: [{ kind: "chat", instruction: "hi" }], sinks: {} };

test("describeSchedule reads common crons in plain English with the TZ, else shows the cron", () => {
  expect(describeSchedule(base, "America/Toronto")).toBe("Weekdays at 7:00 AM (America/Toronto)");
  expect(describeSchedule({ ...base, cron: "30 18 * * *" }, "UTC")).toBe("Every day at 6:30 PM (UTC)");
  expect(describeSchedule({ ...base, cron: "0 12 * * 0,6" }, "UTC")).toBe("Weekends at 12:00 PM (UTC)");
  expect(describeSchedule({ ...base, cron: "0 0 * * 1,3" }, "UTC")).toBe("Mondays, Wednesdays at 12:00 AM (UTC)");
  expect(describeSchedule({ ...base, cron: "*/15 * * * *" }, "UTC")).toBe("cron `*/15 * * * *` (UTC)");
});

test("parseRoutineCommand", () => {
  expect(parseRoutineCommand("routines")).toEqual({ kind: "list" });
  expect(parseRoutineCommand("/Routines")).toEqual({ kind: "list" });
  expect(parseRoutineCommand("disable `mia-summary`")).toEqual({ kind: "disable", name: "mia-summary" });
  expect(parseRoutineCommand("Enable morning")).toEqual({ kind: "enable", name: "morning" });
  expect(parseRoutineCommand("enable")).toBeUndefined();
  expect(parseRoutineCommand("what routines do I have")).toBeUndefined();
});

test("parseRoutineCommand strips quotes in linear time", () => {
  const t = performance.now();
  expect(parseRoutineCommand("enable " + '"'.repeat(200_000) + "x")).toEqual({ kind: "enable", name: "x" });
  expect(parseRoutineCommand("enable " + "x" + '"'.repeat(200_000) + "y")).toEqual({ kind: "enable", name: "x" + '"'.repeat(200_000) + "y" });
  expect(performance.now() - t).toBeLessThan(500);
});

test("card input names DM recipients and notes a shared todo digest", () => {
  const store = new RoutineProposalStore();
  const routine: Routine = {
    ...base, todoDriven: true,
    sinks: { chatops: [{ transport: "discord", user: "mia" }, { transport: "discord", channel: "42" }, { transport: "discord" }] },
  };
  const p = store.add({ proposal: { routine, updating: false }, conversationId: "c", proposedBy: "Scen" });
  const card = routineCardInput(p, [{ id: "mia", name: "Mia" }], "Scen");
  // A targetless sink (refused by policy, #1221) names no destination — never "DM <owner>" (#1222).
  expect(card.sinks).toEqual(["DM Mia", "<#42>"]);
  expect(card.schedule).toMatch(/ · runs until you turn it off$/);
  expect(card.steps).toEqual(["1. chat: hi"]);
  expect(card.todoNote).toMatch(/one digest/);
  const invalid = store.add({ proposal: { routine: { ...routine, cron: "x" }, updating: false, problem: "bad cron" }, conversationId: "c", proposedBy: "Scen" });
  expect(routineCardInput(invalid, [], "Scen")).toMatchObject({ problem: "bad cron", steps: [] });
});

test("the store expires drafts and claims once", () => {
  let now = 0;
  const store = new RoutineProposalStore(() => now);
  const p = store.add({ proposal: { routine: base, updating: false }, conversationId: "c", proposedBy: "x" });
  expect(store.get(p.id)).toBeDefined();
  expect(store.claim(p.id)).toBeDefined();
  expect(store.claim(p.id)).toBeUndefined();
  const q = store.add({ proposal: { routine: base, updating: false }, conversationId: "c", proposedBy: "x" });
  now = 11 * 60_000;
  expect(store.get(q.id)).toBeUndefined();
});

test("the drafting channel reads as This channel/This chat; other Teams channels show the plain id (#320)", () => {
  const store = new RoutineProposalStore();
  const card = (chatops: Routine["sinks"]["chatops"], channelId?: string) => routineCardInput(
    store.add({ proposal: { routine: { ...base, sinks: { chatops } }, updating: false }, conversationId: "c", proposedBy: "Scen", ...(channelId ? { channelId } : {}) }),
    [], "Scen",
  ).sinks;
  expect(card([{ transport: "discord", channel: "42" }, { transport: "discord", channel: "7" }], "42")).toEqual(["This channel", "<#7>"]);
  expect(card([{ transport: "teams", channel: "19:a" }, { transport: "teams", channel: "19:b" }], "19:a")).toEqual(["This chat", "19:b"]);
});

test("a stepped day-of-month gets a resets-monthly warning; weekday lists don't", () => {
  const store = new RoutineProposalStore();
  const warnings = (cron: string) => routineCardInput(
    store.add({ proposal: { routine: { ...base, cron }, updating: false }, conversationId: "c", proposedBy: "Scen" }), [], "Scen",
  ).warnings;
  expect(warnings("0 9 */3 * *")?.[0]).toMatch(/restarts every month on the 1st/);
  expect(warnings("0 9 1-31/2 * *")).toHaveLength(1);
  expect(warnings("0 9 * * 1,4")).toBeUndefined();
  expect(warnings("*/15 * * * *")).toBeUndefined();
});

test("describeStep renders a skill-less delegate step without undefined", () => {
  expect(describeStep({ kind: "delegate", instruction: "fix it" }, 0)).toBe("1. agent: fix it");
  expect(describeStep({ kind: "delegate", project: "/code/bean", instruction: "fix it" }, 1)).toBe("2. agent (in bean): fix it");
  expect(describeStep({ kind: "delegate", skill: "review", project: "/code/bean", instruction: "go" }, 2)).toBe("3. agent (review in bean): go");
});

describe("routineListText sections (#885)", () => {
  const delegate = (project: string, skill = "fix"): Routine["steps"][number] => ({ kind: "delegate", skill, project, instruction: "go" });
  const sprout = (name: string, over: Partial<Routine>): Routine => ({ ...base, name, ...over });
  const projects: Project[] = [
    { name: "Zed", path: "/w/zed" },
    { name: "App", path: "/w/app" },
    { name: "Ops @everyone *x*", path: "/w/ops" },
  ];
  const skills = new Set(["fix"]);
  const routines = [
    sprout("in-app", { steps: [delegate("/w/app/sub")] }),
    sprout("listed", { projects: ["/w/zed", "/w/app"] }),
    sprout("chatty", {}),
    sprout("stray", { enabled: false, steps: [delegate("/Users/scen/secret/repo")] }),
    sprout("ops-run", { steps: [delegate("/w/ops", "gone")] }),
    sprout("too-wide", { steps: [delegate("/w")] }),
  ];
  const text = routineListText(routines, projects, skills, "UTC");
  const headings = text.split("\n").filter((l) => l.startsWith("**"));

  test("headings follow the desktop order: Needs fixing, projects A–Z, Scratch", () => {
    expect(headings).toEqual(["**Needs fixing**", "**App**", "**Ops @\u200beveryone \\*x\\***", "**Zed**", "**Scratch**"]);
  });

  test("each sprout once: first project in registry order with also, folder problems under Needs fixing", () => {
    const section = (h: string): string[] => {
      const lines = text.split("\n");
      const rest = lines.slice(lines.indexOf(h) + 1);
      return rest.slice(0, rest.findIndex((l) => !l.startsWith("•")));
    };
    expect(section("**Zed**")).toEqual(["• **listed** — on — Weekdays at 7:00 AM · also App"]);
    expect(section("**App**")).toEqual(["• **in-app** — on — Weekdays at 7:00 AM"]);
    expect(section("**Scratch**")).toEqual(["• **chatty** — on — Weekdays at 7:00 AM"]);
    expect(section("**Needs fixing**")).toEqual([
      "• **stray** — on demand — Weekdays at 7:00 AM · ⚠ step 1 folder repo isn't a registered project",
      "• **too-wide** — on — Weekdays at 7:00 AM · ⚠ step 1 folder w holds several projects",
    ]);
    expect(text).toContain("• **ops-run** — on — Weekdays at 7:00 AM · ⚠ step 1 skill gone not found");
  });

  test("no absolute path and no live mention", () => {
    expect(text).not.toMatch(/\/(Users|w)\b/);
    expect(text).not.toMatch(/@everyone/);
    expect(text).toMatch(/Times are UTC\. `enable <name>` \/ `disable <name>` to switch one\.$/);
  });

  test("a switched-off step skill is flagged and stays out of Needs fixing (#1035)", () => {
    const out = routineListText([sprout("nightly", { steps: [delegate("/w/app")] })], projects, skills, "UTC", false, new Set(["fix"]));
    expect(out.split("\n").slice(0, 2)).toEqual(["**App**", "• **nightly** — on — Weekdays at 7:00 AM · ⚠ step 1 skill fix is switched off"]);
  });

  test("a paused cron sprout reads `paused until <day>` instead of on (#1565)", () => {
    const until = new Date(2026, 11, 22).toISOString();
    expect(routineListText([base], [], skills, "UTC", false, new Set(), { r: until }).split("\n")[1]).toBe("• **r** — paused until Tuesday, Dec 22 — Weekdays at 7:00 AM");
  });

  test("no projects: everything under Scratch", () => {
    expect(routineListText([base], [], skills, "UTC").split("\n").slice(0, 2)).toEqual(["**Scratch**", "• **r** — on — Weekdays at 7:00 AM"]);
  });

  test("a disabled schedule sprout reads on demand; a disabled watch stays off", () => {
    const { cron: _cron, ...noCron } = base;
    const watch: Routine = { ...noCron, name: "w", enabled: false, watch: { kind: "feed", url: "https://x.test/feed" } };
    const lines = routineListText([{ ...base, enabled: false }, watch], [], skills, "UTC").split("\n");
    expect(lines[1]).toMatch(/^• \*\*r\*\* — on demand — /);
    expect(lines[2]).toMatch(/^• \*\*w\*\* — off — /);
  });
});

describe("desktop drafts (#982)", () => {
  const check = { kind: "chat" as const, id: "check", instruction: "Is the album out?",
    route: { paths: [{ when: "found", goto: "done" }, { when: "nothing", goto: "quiet" }] } };
  const draft: Routine = {
    name: "album", description: "tell me when it's out", enabled: true, cron: "0 9 * * *", webSearch: true, until: "2026-12-20",
    feedBrain: true, steps: [check], sinks: {},
  };

  test("the card says what it watches for, how, where it tells you and when it stops", () => {
    const card = routineDraftCard("d1", { routine: draft, updating: false }, undefined, homeDestination("Pip"));
    expect(card).toMatchObject({
      id: "d1", name: "album", ask: "tell me when it's out", commitment: true, tellYou: ["Seeds & check-ins (your chat with Pip)"],
      stops: "Dec 20, 2026, or sooner if found",
    });
    expect(card.how[0]).toMatch(/^Every day at 9:00 AM/);
    expect(card.how).toContain("Searches the public web");
    expect(card.replaces).toBeUndefined();
    // The same Home wording as the run card and the Sprouts footer (#1069, #1070).
    expect(routineDraftCard("d3", { routine: draft, updating: false }, undefined, homeDestination("Pip", { discord: true, teams: false })).tellYou)
      .toEqual(["Seeds & check-ins (your chat with Pip and your Discord DM)"]);
    expect(routineDraftCard("d2", { routine: draft, updating: true, problem: "bad" }, "live")).toMatchObject({ problem: "bad", how: [], replaces: "live" });
    const plainCard = routineDraftCard("d4", { routine: { ...draft, feedBrain: false }, updating: false }, undefined, homeDestination("Pip"));
    expect(plainCard.tellYou).toEqual(["Dashboard only (run history)"]);
    const chatopsBrain = routineCardInput({
      id: "p1", conversationId: "dm", proposedBy: "Owner", byOwner: true,
      proposal: { routine: draft, updating: false }, home: homeDestination("Pip"),
    }, [], "Owner");
    expect(chatopsBrain.sinks).toEqual(["Seeds & check-ins (your chat with Pip)"]);
  });

  test("stops reads 'Runs until you turn it off' with no until; settings caveats ride the destination lines (#1222)", () => {
    const { until: _until, ...ongoing } = draft;
    expect(routineDraftCard("d5", { routine: ongoing, updating: false }, undefined).stops).toBe(RUNS_UNTIL_OFF);
    const ctx = { checkInsOff: true, noNotify: true };
    const notifying: Routine = { ...ongoing, sinks: { notify: true } };
    expect(routineDraftCard("d6", { routine: notifying, updating: false }, undefined, homeDestination("Pip"), ctx).tellYou).toEqual([
      "Seeds & check-ins (your chat with Pip) — check-ins are off in Settings",
      "Desktop notification — not available on this core",
    ]);
    expect(routineDraftCard("d7", { routine: notifying, updating: false }, undefined, homeDestination("Pip")).tellYou)
      .toEqual(["Seeds & check-ins (your chat with Pip)", "Desktop notification"]);
    const chatops = routineCardInput({
      id: "p2", conversationId: "dm", proposedBy: "Owner", byOwner: true,
      proposal: { routine: notifying, updating: false }, home: homeDestination("Pip"), context: { checkInsOff: true },
    }, [], "Owner");
    expect(chatops.sinks[0]).toBe("Seeds & check-ins (your chat with Pip) — check-ins are off in Settings");
    expect(chatops.schedule).toMatch(/ · runs until you turn it off$/);
    expect(routineCardInput({ id: "p3", conversationId: "dm", proposedBy: "Owner", byOwner: true, proposal: { routine: draft, updating: false } }, [], "Owner").schedule)
      .toMatch(/ · stops Dec 20, 2026, or sooner if found$/);
  });

  test("what a draft replaces follows the saved sprout's state", () => {
    const now = new Date(2026, 10, 20);
    const saved = (r: Partial<Routine>): Routine[] => [{ ...draft, ...r }];
    expect(draftReplaces("album", [], now)).toBeUndefined();
    expect(draftReplaces("album", saved({ enabled: true }), now)).toBe("live");
    expect(draftReplaces("album", saved({ enabled: false, until: "2026-11-19" }), now)).toBe("paused");
    expect(draftReplaces("album", saved({ enabled: false, until: "2026-10-01" }), now)).toBe("archived");
  });

  test("draftNames: every name, live sorted, and the 10 most recently archived sorted", () => {
    const now = new Date(2026, 10, 20);
    const archived = Array.from({ length: 12 }, (_, i): Routine => ({ ...draft, name: `old-${String(i).padStart(2, "0")}`, enabled: false, until: `2026-09-${String(i + 1).padStart(2, "0")}` }));
    const names = draftNames([{ ...draft, name: "zeta" }, ...archived, { ...draft, name: "alpha" }], now);
    expect(names.live).toEqual(["alpha", "zeta"]);
    expect(names.archived).toEqual(archived.slice(2).map((r) => r.name));
    expect(names.existing).toHaveLength(14);
    expect(draftNames([...archived].reverse(), now)).toEqual(draftNames(archived, now));
  });
});

describe("What changes on a chat card (#1696)", () => {
  const size = (lines: string[]): number => lines.join("\n").length;
  const NOTHING_ELSE = "Nothing else changes.";

  test("only the owner's own DM draft that replaces a saved sprout and can be saved carries the list", () => {
    const saved: Routine = { ...base, needsOwnerApproval: true, until: "2026-01-01", enabled: false }; // archived
    const input = (over: object = {}, proposal: object = {}) => routineCardInput({
      id: "p", conversationId: "dm", proposedBy: "Scen", proposedById: "u1", byOwner: true, direct: true, createdAt: 0, ...over,
      proposal: { routine: { ...saved, cron: "0 8 * * 1-5" }, updating: true, prior: JSON.stringify(saved), ...proposal },
    }, [], "Scen");
    const { changes, ...today } = input();
    expect(changes?.[0]).toMatch(/^• When: Weekdays at 7:00 AM .* → Weekdays at 8:00 AM /);
    expect(changes?.join("\n")).toContain("Waiting for your approval: on → removed"); // Save approves it
    expect(changes?.at(-1)).toBe(NOTHING_ELSE);
    expect(input({ direct: undefined })).toEqual(today);
    expect(input({ byOwner: false })).not.toHaveProperty("changes");
    expect(input({}, { prior: undefined, updating: false })).not.toHaveProperty("changes");
    expect(input({}, { problem: "bad cron" })).not.toHaveProperty("changes");
  });

  test("text reads literally: no markdown, link, entity or mention", () => {
    const [line] = changeCardLines([{ label: "Step 1 instruction", added: ["# **Hi** [x](https://a.test) <@1> @everyone &lt; www.b.test"] }]);
    expect(line).toBe("• Step 1 instruction:\n➕ \\# \\*\\*Hi\\*\\* \\[x\\](https:\u200b//a.test) \\<@\u200b1\\> @\u200beveryone \\&lt; www.\u200bb.test");
    expect(changeCardLines([])).toEqual(["Nothing changes."]);
  });

  test("at the limit everything shows; one character over, the last line says it was cut", () => {
    const text = (n: number) => changeCardLines([{ label: "About", added: ["x".repeat(n)] }]);
    const most = CHANGE_LINES_MAX - size(text(0));
    expect(size(text(most))).toBe(CHANGE_LINES_MAX);
    expect(text(most).at(-1)).toBe(NOTHING_ELSE);
    const over = text(most + 1);
    expect(size(over)).toBeLessThanOrEqual(CHANGE_LINES_MAX);
    expect(over[0]).toMatch(/x…$/);
    expect(over.at(-1)).toMatch(/^Some changes are cut to fit — /);
  });

  test("far over: every field is named, short changes stay whole, and both sides of a long one show", () => {
    const lines = changeCardLines([
      { label: "Step 1 instruction", removed: ["*".repeat(3000)], added: ["😀".repeat(3000)] },
      { label: "Step 1 model", from: "opus" },
      { label: "Step 2 instruction", removed: ["y".repeat(9000)] },
    ]);
    expect(size(lines)).toBeLessThanOrEqual(CHANGE_LINES_MAX);
    expect(lines[0]).toMatch(/^• Step 1 instruction:\n➖ (\\\*)+…\n➕ (😀)+…$/u); // no half escape or emoji
    expect(lines[1]).toBe("• Step 1 model: opus → removed");
    expect(lines[2]).toMatch(/^• Step 2 instruction:\n➖ y+…$/);
    expect(lines.at(-1)).toMatch(/^Some changes are cut/);
  });

  test("more names than fit: the last line counts the ones left out", () => {
    const lines = changeCardLines(Array.from({ length: 200 }, (_, i) => ({ label: `Step ${i + 1} model`, from: "a", to: "b" })));
    expect(size(lines)).toBeLessThanOrEqual(CHANGE_LINES_MAX);
    expect(lines.at(-1)).toContain(`${200 - (lines.length - 1)} of them not listed`);
    expect(changeCardLines([{ label: "k".repeat(2000), to: "x" }])).toEqual([expect.stringContaining("1 of them not listed")]);
  });
});
