import { expect, test } from "vitest";
import type { Project, Routine } from "@bean/core";
import {
  ARCHIVED, NEEDS_FIXING, NO_GROUP, SCRATCH, UNCHECKED, derivedSectionLabel, folderName, groupSections, sproutSections, toggleListedUnder, uncheckedSections, withUnreadable,
} from "../src/renderer/components/routines/sprout-sections.js";
import type { SignalWriteDecl } from "@bean/core";
import type { RoutineStateView } from "@bean/host";
import { cadenceText } from "../src/renderer/components/routines/cadence.js";
import { scheduleZone } from "../src/renderer/components/routines/core-zone.js";
import {
  bindWrite, checkedAfterText, checkersOf, checkPreview, dependentsText, guardsSentence, handoffPreview, handoffSourceNotes, isOrphan, loopNote, newEdge, plainProblem, prefillWrite, queuePreview, rowProblem, setRow, shortTtlNote, signalSourceText, standingLine, startersOf,
} from "../src/renderer/components/routines/coordination-text.js";

const p = (name: string, path = `/w/${name}`): Project => ({ name, path });
const r = (name: string, folders: string[] = [], extra: Partial<Routine> = {}): Routine => ({
  name, enabled: true, cron: "0 8 * * *", sinks: {},
  steps: folders.length > 0 ? folders.map((f) => ({ kind: "delegate", instruction: "x", project: f })) : [{ kind: "chat", instruction: "x" }],
  ...extra,
});
const view = (routines: Routine[], projects: Project[], skills: string[] = []) =>
  sproutSections(routines, projects, new Set(skills)).map((s) => [s.label, s.rows.map((row) => row.routine.name)]);

test("steps inside a registered project (or a sub-folder) list under it, A–Z; no step folder is Scratch", () => {
  const projects = [p("zeta"), p("alpha")];
  expect(view([r("a", ["/w/zeta/sub"]), r("b", ["/w/alpha"]), r("c")], projects))
    .toEqual([["alpha", ["b"]], ["zeta", ["a"]], ["Scratch", ["c"]]]);
});

test("an unregistered step folder is Needs fixing (top), not Scratch; Listed under clears it", () => {
  const projects = [p("app")];
  const loose = r("loose", ["/elsewhere"]);
  expect(view([loose], projects)).toEqual([["Needs fixing", ["loose"]]]);
  const [fix] = sproutSections([loose], projects, new Set());
  expect(fix?.key).toBe(NEEDS_FIXING);
  expect(fix?.rows[0]?.problems).toEqual([{ kind: "unregistered-folder", step: 1, folder: "/elsewhere" }]);
  expect(view([{ ...loose, projects: ["/w/app"] }], projects)).toEqual([["app", ["loose"]]]);
});

test("a sprout under several projects gets one row per section with `also` naming the others", () => {
  const projects = [p("a"), p("b"), p("c")];
  const multi = r("multi", [], { projects: ["/w/a", "/w/b", "/w/c"] });
  const rows = sproutSections([multi], projects, new Set()).map((s) => [s.label, s.rows[0]?.also]);
  expect(rows).toEqual([["a", ["b", "c"]], ["b", ["a", "c"]], ["c", ["a", "b"]]]);
});

test("an archived sprout lists only under Archived, last, whatever its folders (#983)", () => {
  const projects = [p("app")];
  const sections = sproutSections([r("gone", ["/w/app"]), r("loose", ["/elsewhere"]), r("live", ["/w/app"])], projects, new Set(), new Set(["gone", "loose"]));
  expect(sections.map((s) => [s.key, s.rows.map((row) => row.routine.name)])).toEqual([["/w/app", ["live"]], [ARCHIVED, ["gone", "loose"]]]);
});

test("a missing step skill is a row problem, not a section", () => {
  const skilled = r("s", [], { steps: [{ kind: "chat", instruction: "x" }, { kind: "delegate", instruction: "y", skill: "gone" }] });
  const [only] = sproutSections([skilled], [], new Set(["other"]));
  expect(only?.key).toBe(SCRATCH);
  expect(only?.rows[0]?.problems).toEqual([{ kind: "missing-skill", step: 2, skill: "gone" }]);
});

test("a switched-off step skill is a row problem, never Needs fixing (#1035)", () => {
  const skilled = r("s", [], { steps: [{ kind: "delegate", instruction: "y", skill: "off" }] });
  const [only] = sproutSections([skilled], [], new Set(["off"]), new Set(), new Set(["off"]));
  expect(only?.key).toBe(SCRATCH);
  expect(only?.rows[0]?.problems).toEqual([{ kind: "disabled-skill", step: 1, skill: "off" }]);
});

test("Listed under toggles one path, keeps unknown paths and every other draft edit, and drops an emptied list", () => {
  const draft = r("d", [], { description: "unsaved edit", projects: ["/gone"] });
  const on = toggleListedUnder(draft, "/w/a");
  expect(on).toEqual({ ...draft, projects: ["/gone", "/w/a"] });
  expect(toggleListedUnder(toggleListedUnder(r("d"), "/w/a"), "/w/a/")).toEqual(r("d"));
  expect("projects" in toggleListedUnder(r("d", [], { projects: ["/w/a"] }), "/w/a")).toBe(false);
});

test("the editor's empty state names the derived section, ignoring Listed under", () => {
  const projects = [p("app")];
  expect(derivedSectionLabel(r("x", ["/w/app"], { projects: ["/w/other"] }), projects)).toBe("app");
  expect(derivedSectionLabel(r("x", ["/nope"]), projects)).toBe("Needs fixing");
  expect(derivedSectionLabel(r("x"), projects)).toBe("Scratch");
  expect(folderName("/Users/me/code/thing/")).toBe("thing");
});

test("a sprout the core reports sink problems for is Needs fixing, not Scratch (#1221)", () => {
  const [fix, ...rest] = sproutSections([r("legacy"), r("fine")], [], new Set(), new Set(), new Set(), new Set(["legacy"]));
  expect(fix?.key).toBe(NEEDS_FIXING);
  expect(fix?.rows.map((row) => row.routine.name)).toEqual(["legacy"]);
  expect(rest.map((s) => [s.key, s.rows.map((row) => row.routine.name)])).toEqual([[SCRATCH, ["fine"]]]);
});

// #1669: holds, signals and handoffs.
const tokyo = scheduleZone({ host: "devbox", tz: "Asia/Tokyo" }, "UTC");
const st = (extra: Partial<RoutineStateView> = {}): RoutineStateView => ({ history: [], running: false, runningCount: 0, ...extra });
const held = (extra: object = {}) => ({
  kind: "blocked" as const, text: "", runningCount: 0,
  blocked: [{ guard: { mode: "blockIf" as const, key: "quota", is: "low" }, why: "set" as const, value: "low" }], ...extra,
});

test("a sprout with broken wiring is Needs fixing even before the catalogs answer; a file that doesn't load is listed there", () => {
  const list = uncheckedSections([r("a"), r("bad")], new Set(), new Set(["bad"]));
  expect(list.map((s) => [s.key, s.rows.map((x) => x.routine.name)])).toEqual([[NEEDS_FIXING, ["bad"]], [UNCHECKED, ["a"]]]);
  const file = { file: "broken.json", error: "isn't JSON" };
  expect(withUnreadable(list, [file])[0]).toMatchObject({ key: NEEDS_FIXING, files: [file], rows: [{ routine: { name: "bad" } }] });
  expect(withUnreadable([], [file]).map((s) => s.key)).toEqual([NEEDS_FIXING]);
  expect(withUnreadable(list, [])).toBe(list);
});

test("the rail's extra line says blocked, waiting, running-then-blocked or unstarted — and nothing otherwise", () => {
  expect(standingLine(r("a"), st({ standing: held() }), false, tokyo)).toBe("Blocked · quota = low");
  expect(standingLine(r("a"), st({ standing: held({ heldSlotAt: "2026-12-20T22:00:00.000Z" }) }), false, tokyo)).toBe("07:00 run waiting · quota = low");
  expect(standingLine(r("a"), st({ runningCount: 1, standing: held() }), false, tokyo)).toBe("Running · then blocked by quota = low");
  expect(standingLine(r("a"), st({ standing: { kind: "scheduled", text: "Next run…", runningCount: 0 } }), false, tokyo)).toBeUndefined();
  const next = r("next", [], { cron: undefined, triggered: true });
  expect(isOrphan(next, [next])).toBe(true);
  expect(standingLine(next, st(), true, tokyo)).toBe("Nothing starts this yet");
  const first = r("first", [], { then: [{ id: "x", target: "next", action: "start" }] });
  expect(isOrphan(next, [first, next])).toBe(false);
  expect([cadenceText(next, ["first"]), cadenceText(next), cadenceText(first)]).toEqual(["After first", "After another sprout", "Daily 8:00"]);
});

test("a check handoff doesn't start its target, but the target says who checks it (#1741)", () => {
  const next = r("next", [], { cron: undefined, triggered: true });
  const a = r("a", [], { then: [{ id: "x", target: "next", action: "check" }] });
  const b = r("b", [], { enabled: false, then: [{ id: "x", target: "next", action: "check" }, { id: "y", target: "other", action: "queue", task: "t" }] });
  const list = [a, b, next];
  expect([startersOf("next", list), checkersOf("next", list), startersOf("other", list), checkersOf("other", list)]).toEqual([[], ["a", "b"], ["b"], []]);
  expect(isOrphan(next, list)).toBe(true);
  expect(checkedAfterText("next", list)).toBe("Also checked after a, b (off)");
  expect(checkedAfterText("other", list)).toBeUndefined();
  expect(dependentsText("next", list)).toBe("\n\nChecked after: a, b. Those handoffs will do nothing.");
});

test("what a check of a watch would do, first match first (#1741)", () => {
  const now = new Date("2026-12-20T12:00:00Z"); // 21:00 in Tokyo
  const w = r("w", [], { cron: undefined, todoDriven: true, watch: { kind: "command", command: "true" } });
  const notify = { ...w, todoDriven: undefined, steps: [] };
  const closed: Routine = { ...w, watch: { kind: "command", command: "true", window: { from: "09:00", to: "17:00" } } };
  const p = (t: Routine | undefined, s: Partial<RoutineStateView> = {}) => {
    const view = checkPreview("w", t ? [t] : [], { w: st(s) }, now, tokyo);
    return { ...view, text: view.text.replace(/\(\d\d:\d\d here\)/, "(HH:MM here)") }; // this machine's own clock
  };
  const group = (clearsAt?: string) => ({ standing: { kind: "group" as const, text: "", runningCount: 0, ...(clearsAt ? { clearsAt } : {}) } });
  const open = (text: string) => ({ text, bad: true, fix: "open" });
  const off = { ...w, enabled: false };
  const bad = { then: "x" as never };
  // Each case also has the causes of later ones, so the order is what's tested.
  expect(p(undefined)).toEqual({ text: "That sprout doesn't exist, so nothing is checked.", bad: true });
  expect(p({ ...off, needsOwnerApproval: true }, { ended: { archived: true, text: "Nothing by Dec 1" } })).toEqual(open("Archived · Nothing by Dec 1 — it won't be checked."));
  expect(p(off, { ended: { archived: false, text: "Paused — nothing by Dec 18 · archives Dec 25" } })).toEqual(open("Ended · nothing by Dec 18 · archives Dec 25 — it won't be checked."));
  expect(p({ ...off, ...bad, needsOwnerApproval: true }, { seeded: false })).toEqual(open("Needs your approval first."));
  expect(p({ ...off, ...bad }, { seeded: false })).toEqual(open("Needs review first."));
  expect(p({ ...off, ...bad })).toEqual(open("Needs fixing — it won't be checked."));
  expect(p(r("w", [], { enabled: false }))).toEqual(open("Off — it won't be checked."));
  expect(p(r("w"), group())).toEqual(open("It has no watch, so there's nothing to check."));
  expect(p(closed, group())).toEqual({ text: "Its group is paused — the check waits up to 24 hours." });
  expect(p(closed, group("2026-12-21T12:00:01.000Z"))).toEqual({ text: "Its group is paused until Mon, Dec 21 devbox time (Asia/Tokyo) — too long to wait, so this check is dropped.", bad: true });
  expect(p(closed, group("2026-12-21T12:00:00.000Z"))).toEqual({ text: "Its group is paused — waits until tomorrow 21:00 devbox time (Asia/Tokyo) (HH:MM here)." });
  expect(p(w, group("2026-12-20T11:00:00.000Z")).text).toBe("Checks w right after this one."); // already over
  expect(p({ ...closed, steps: [] }, { standing: held() }).text).toBe("Waits until tomorrow 09:00 devbox time (Asia/Tokyo) (HH:MM here), when its watch hours start.");
  expect(p(notify, { standing: held(), seeded: false })).toEqual({ text: "On hold now (quota = low) — the check waits up to 24 hours." });
  expect(p(w, { standing: held(), seeded: false, pollError: "x" })).toEqual({ text: "Its first check only notes what's already there — nothing counts as new.", warn: true });
  expect(p(w, { standing: held(), pollError: "x" })).toEqual({ text: "Its last check failed — this one may too.", fix: "open" });
  expect(p(w, { standing: held() })).toEqual({ text: "Checks right away; new items wait until it's off hold (quota = low)." });
  expect(p(w)).toEqual({ text: "Checks w right after this one." }); // `seeded` unknown: no warning
  // Starting an off watch never offers to replace the watch.
  expect(handoffPreview("w", [off], {})).toEqual({ text: "Off — won't start from other sprouts", bad: true, fix: "open" });
  expect(handoffPreview("w", [off], { w: st({ seeded: false }) })).toEqual(open("Needs review first — open it to turn it on."));
});

test("guards, sources and problems read in words, never a raw step id", () => {
  expect(guardsSentence([{ mode: "blockIf", key: "A", is: "low" }, { mode: "blockIf", key: "B", is: "red" }, { mode: "needs", key: "C", is: "green" }]))
    .toBe("Holds while A = low or B = red. Also needs C = green.");
  expect(guardsSentence([{ mode: "needs", key: "C", is: "green" }])).toBe("Only runs when C = green.");
  const now = new Date("2026-12-20T12:00:00Z");
  const s = { key: "quota", value: "low", setBy: "probe", updatedAt: "2026-12-20T11:48:00Z", expiresAt: "2026-12-20T13:30:00Z", version: 1 };
  expect(signalSourceText(s, now, tokyo)).toBe("set by probe 12m ago · expires today 22:30");
  expect(signalSourceText({ ...s, setBy: "owner", pinned: true }, now, tokyo)).toBe("pinned by you 12m ago · until you unpin it");
  const steps: Routine["steps"] = [{ kind: "chat", id: "secret-id", skill: "triage", instruction: "x" }];
  expect(plainProblem('then 2 needs a route label that step "secret-id" declares', steps)).toBe("handoff 2 needs a route label that step 1 · triage declares");
  expect(plainProblem('sprout "a": then 1 needs action: "start" or "queue"', steps)).toBe("This core can't check other sprouts yet. Update it in About.");
  const gone = r("a", [], { writes: [{ key: "k", values: ["v"], ttlMinutes: null, on: "step", stepId: 'old "id"' }] });
  expect(rowProblem(gone, "writes", 0)).toBe("uses a step that's gone — pick another");
});

test("a refused write goes into the draft: a new 24 h row, or the row that already sets it", () => {
  const w = { key: "quota", value: "low", sourceKind: "step" as const, stepId: "s" };
  const base = r("a", [], { steps: [{ kind: "chat", id: "s", instruction: "x" }] });
  const one = prefillWrite(base, w);
  expect(one).toMatchObject({ row: 0, draft: { writes: [{ key: "quota", values: ["low"], ttlMinutes: 1440, on: "step", stepId: "s" }] } });
  const two = prefillWrite(one.draft, { ...w, value: "ok" });
  expect(two).toMatchObject({ row: 0, draft: { writes: [{ values: ["low", "ok"] }] } });
  expect(prefillWrite(two.draft, { key: "quota", value: "ok", sourceKind: "poll" }).draft.writes).toHaveLength(2);
});

test("binding a write gives the step an id; ids of handoffs never repeat; an emptied list reads as unchanged", () => {
  const base = r("a");
  const bound = bindWrite({ ...base, writes: [{ key: "k", values: ["v"], ttlMinutes: 60, on: "poll" }] }, 0, 0);
  expect((bound.writes![0] as Extract<SignalWriteDecl, { on: "step" }>).stepId).toBe(bound.steps[0]!.id);
  expect(newEdge({ ...base, then: [newEdge(base, "x")] }, "y").id).toBe("then-2");
  expect(JSON.stringify(setRow(setRow(base, "then", 0, newEdge(base, "x")), "then", 0, undefined))).toBe(JSON.stringify(base));
  const watch = r("w", [], { cron: undefined, watch: { kind: "command", command: "true", everyMinutes: 60 } });
  expect(shortTtlNote(watch, { on: "poll", ttlMinutes: 30 })).toBe("Runs out before the next check (every hour).");
  expect(shortTtlNote(watch, { on: "poll", ttlMinutes: 120 })).toBeUndefined();
});

test("a handoff's preview says what would happen now, and what a click can fix", () => {
  const off = r("off", [], { enabled: false });
  const chained = r("chained", [], { enabled: false, cron: undefined, triggered: true });
  const list = [r("on"), off, chained, r("ping", [], { steps: [] })];
  expect(handoffPreview("on", list, {})).toEqual({ text: "Starts right after this one." });
  expect(handoffPreview("on", list, { on: st({ standing: held() }) }).text).toBe("On hold now (quota = low) — the start waits up to 24 hours.");
  expect(handoffPreview("off", list, {})).toMatchObject({ text: "Off — won't start from other sprouts", fix: "switch" });
  expect(handoffPreview("chained", list, {}).fix).toBe("on");
  expect(handoffPreview("ping", list, {})).toMatchObject({ bad: true });
  expect(handoffPreview("nope", list, {}).text).toContain("doesn't exist");
});

test("a queued task's preview says when it runs, on the core's clock, or why it won't (#1672)", () => {
  const now = new Date("2026-12-20T12:00:00Z"); // 21:00 in Tokyo
  const b = r("b", [], { todoDriven: true });
  const text = (t: Routine, s?: RoutineStateView): string => queuePreview("b", [t], s ? { b: s } : {}, now, tokyo).text;
  expect(text(b)).toMatch(/^Queues in b — next runs tomorrow 08:00/);
  expect(text({ ...b, cron: undefined, triggered: true })).toBe("Queues in b — runs when queued.");
  expect(text(b, st({ standing: held() }))).toMatch(/next runs tomorrow 08:00.*, once it's off hold \(quota = low\)\.$/);
  expect(text(b, st({ standing: held({ heldSlotAt: "2026-12-19T23:00:00.000Z" }) }))).toBe("Queues in b — runs once it's off hold (quota = low).");
  const paused = st({ standing: { kind: "group", text: "Group paused", runningCount: 0 } });
  expect(text(b, paused)).toMatch(/next runs tomorrow 08:00.*, once its group is resumed\.$/); // its slots are skipped meanwhile
  const pausedTo = (clearsAt: string): RoutineStateView => st({ standing: { kind: "group", text: "Group paused", runningCount: 0, clearsAt } });
  expect(text(b, pausedTo("2026-12-21T12:00:00.000Z"))).toMatch(/next runs Tue 08:00.*, once its group is resumed\.$/); // past tomorrow's slot (#1686)
  expect(text(b, pausedTo("2026-12-21T23:00:00.000Z"))).toMatch(/next runs Tue 08:00/); // a slot right at the end runs
  expect(text(b, pausedTo("2026-12-21T23:00:00.001Z"))).toMatch(/next runs Wed 08:00/);
  expect(text(b, pausedTo("2026-12-27T12:00:00.000Z"))).toMatch(/next runs Dec 28, Mon 08:00/);
  expect(text(b, pausedTo("2026-12-20T11:00:00.000Z"))).toMatch(/next runs tomorrow 08:00/); // already over
  expect(text({ ...b, cron: undefined, triggered: true }, paused)).toBe("Queues in b — runs once its group is resumed.");
  expect(text(r("b"))).toBe("It doesn't take tasks — nothing is queued.");
  expect(queuePreview("b", [{ ...b, enabled: false }], {}, now, tokyo)).toMatchObject({ bad: true, fix: "on" });
  expect(newEdge(b, "x", "queue")).toEqual({ id: "then-1", target: "x", action: "queue", task: "" });
});

test("a start that a watch can't take offers to check it instead, only where the core runs checks (#1742)", () => {
  const w = r("w", [], { cron: undefined, todoDriven: true, watch: { kind: "command", command: "true" } });
  const empty = { w: st({ queue: { pending: 0, claimed: 0, failed: 0 } as RoutineStateView["queue"] }) };
  expect(handoffPreview("w", [w], empty, "yes")).toEqual({ text: "Nothing is queued on it now, so there'd be nothing to run.", fix: "check" });
  expect(handoffPreview("w", [{ ...w, steps: [] }], {}, "yes")).toMatchObject({ bad: true, fix: "check" });
  expect(handoffPreview("w", [w], {}, "yes").fix).toBeUndefined(); // tasks may be waiting
  for (const support of ["no", "unknown"] as const) expect(handoffPreview("w", [w], empty, support).fix).toBeUndefined();
  expect(handoffPreview("w", [{ ...w, watch: undefined, cron: "0 8 * * *" }], empty, "yes").fix).toBeUndefined();
  expect(newEdge(w, "x", "check")).toEqual({ id: "then-1", target: "x", action: "check" });
});

test("a source says when it hands off and what it never does (#1742)", () => {
  const steps: Routine["steps"] = [{ kind: "command", id: "s", command: "true", route: { paths: [{ when: "ship", goto: "end" }, { when: "stop", goto: "end" }] } }] as Routine["steps"];
  const ok = { id: "a", target: "w", action: "check" as const };
  const on = (id: string, route: string) => ({ ...ok, id, on: { route, stepId: "s" } });
  const src = r("a", [], { todoDriven: true, steps, then: [ok] });
  expect(handoffSourceNotes(src)).toEqual(["Hands off once, after its whole queue, if every task went ok."]);
  expect(handoffSourceNotes({ ...src, then: [on("a", "ship"), on("b", "stop"), on("c", "ship")] })).toEqual(["Hands off once, after its whole queue, if any task chose ship or stop and none failed."]);
  expect(handoffSourceNotes({ ...src, then: [ok, on("b", "ship")] })).toEqual(["Hands off once, after its whole queue: if every task went ok, or for a choice, if any task chose ship and none failed."]);
  expect(handoffSourceNotes({ ...src, maxParallel: 3 })).toEqual(["Hands off after each task that goes ok."]);
  const chat = { ...src, steps: [{ kind: "chat" as const, instruction: "x" }] };
  expect(handoffSourceNotes(chat)).toEqual(["Hands off once, after its whole queue, if every task went ok.", "Tasks other people queue don't start or check anything."]);
  // Nothing to say: no queue, no handoff, or only a row not filled in yet.
  for (const quiet of [{ ...chat, todoDriven: undefined }, { ...chat, then: undefined }, { ...chat, then: [{ ...ok, target: "" }] }, r("a", [], { steps: [] })]) expect(handoffSourceNotes(quiet)).toEqual([]);
  expect(handoffSourceNotes({ ...src, steps: [] })).toEqual(["It has no steps, so it never hands off."]);
});

test("a loop says what stops it: the chain's length, or a check that finds nothing new (#1742)", () => {
  const to = (target: string, action: "start" | "check") => ({ then: [{ id: "t", target, action }] });
  expect(loopNote("a", [r("a", [], to("b", "start")), r("b", [], to("a", "start"))])).toBe("This hands off in a loop: a → b → a. A chain stops after a few handoffs.");
  for (const [x, y] of [["start", "check"], ["check", "start"]] as const) {
    expect(loopNote("a", [r("a", [], to("b", x)), r("b", [], to("a", y))])).toBe("This hands off in a loop: a → b → a. It stops when a check finds nothing new, or after 20 checks in an hour.");
  }
  // A check beside the loop isn't in it.
  expect(loopNote("a", [r("a", [], to("b", "start")), r("b", [], to("a", "start")), r("c", [], to("b", "check"))])).toContain("A chain stops");
  expect(loopNote("a", [r("a", [], to("b", "check")), r("b")])).toBeUndefined();
});

test("deleting names who hands off to it and who waits on its signals", () => {
  const src = r("probe", [], { writes: [{ key: "quota", values: ["low"], ttlMinutes: null, on: "poll" }], watch: { kind: "command", command: "true" }, cron: undefined });
  const a = r("a", [], { then: [{ id: "t", target: "probe", action: "start" }] });
  const b = r("b", [], { requires: [{ mode: "blockIf", key: "quota", is: "low" }] });
  expect(dependentsText("probe", [src, a, b])).toBe("\n\nStarted by: a. Those handoffs will do nothing.\n\nWaiting on signals it sets: b (quota).");
  expect(dependentsText("b", [src, a, b])).toBe("");
});

test("by group: Needs fixing first, groups A–Z whatever their case, then No group, Archived last (#1671)", () => {
  const r = (name: string, group?: unknown): Routine => ({ name, enabled: true, cron: "0 8 * * *", sinks: {}, steps: [{ kind: "chat", instruction: "x" }], ...(group !== undefined ? { group: group as string } : {}) });
  const all = [r("a", "ops"), r("b", "Data"), r("c", "OPS"), r("d"), r("bad", "ops"), r("odd", 5), r("gone", "ops")];
  const by = groupSections(sproutSections(all, [], new Set(), new Set(["gone"]), new Set(), new Set(["bad", "odd"])), all);
  expect(by.map((s) => [s.key, s.label, s.rows.map((x) => x.routine.name)])).toEqual([
    [NEEDS_FIXING, "Needs fixing", ["bad", "odd"]], ["group:data", "Data", ["b"]], ["group:ops", "ops", ["a", "c", "bad"]],
    [NO_GROUP, "No group", ["d"]], [ARCHIVED, "Archived", ["gone"]],
  ]);
});
