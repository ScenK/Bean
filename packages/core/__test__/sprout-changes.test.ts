import { describe, expect, test } from "vitest";
import { sproutChanges, type Routine, type RoutineStep } from "../src/index.js";

const step: RoutineStep = { kind: "delegate", id: "a", instruction: "Summarize the news." };
const base: Routine = { name: "digest", enabled: true, cron: "0 7 * * *", steps: [step], sinks: {} };
const diff = (a: object, b: object) => sproutChanges({ ...base, ...a } as Routine, { ...base, ...b } as Routine);
const steps = (a: object[], b: object[]) => diff({ steps: a }, { steps: b });
const labels = (cs: { label: string }[]): string[] => cs.map((c) => c.label);

describe("sproutChanges", () => {
  test("equal definitions: key order, undefined keys and Save's own normalizing are no difference", () => {
    const { name, enabled, ...rest } = base;
    expect(sproutChanges(base, { ...rest, description: undefined, projects: [], enabled, name } as Routine)).toEqual([]);
    expect(diff({ group: "Ops" }, { group: " Ops " })).toEqual([]);
  });

  test.each<[string, object, object, object]>([
    ["name", {}, { name: "other" }, { label: "name", from: "digest", to: "other" }],
    ["enabled", { enabled: false }, {}, { label: "Status", from: "off", to: "on" }],
    ["until", {}, { until: "2026-12-20" }, { label: "Stops", from: "Runs until you turn it off", to: "Dec 20, 2026" }],
    ["triggered", { cron: undefined, triggered: true }, {}, { label: "When", from: "After another sprout" }],
    ["schedulePending", { schedulePending: true }, {}, { label: "Schedule not picked yet", from: "on" }],
    ["todoDriven", {}, { todoDriven: true }, { label: "Runs once per queued task", to: "on" }],
    ["maxParallel", { maxParallel: 2 }, { maxParallel: 3 }, { label: "Tasks at once", from: "2", to: "3" }],
    ["webSearch", { webSearch: true }, {}, { label: "Searches the public web", from: "on" }],
    ["feedBrain", { feedBrain: true }, { feedBrain: false }, { label: "Seeds & check-ins", from: "on", to: "off" }],
    ["finalStepDigest", { finalStepDigest: true }, {}, { label: "Report is the last step's output", from: "on" }],
    ["needsOwnerApproval", { needsOwnerApproval: true }, {}, { label: "Waiting for your approval", from: "on" }],
    ["projects", { projects: ["/a", "/b"] }, { projects: ["/a"] }, { label: "Listed under", from: "/a, /b", to: "/a" }],
    ["group", { group: "Ops" }, {}, { label: "Group", from: "Ops" }],
    ["requires", { requires: [{ mode: "needs", key: "quota", is: "ok" }] }, {}, { label: "Runs only if", from: "mode: needs, key: quota, is: ok" }],
    ["writes", {}, { writes: [{ key: "k", values: ["x"], ttlMinutes: null, on: "poll" }] }, { label: "Can set", to: "key: k, values: x, ttlMinutes: null, on: poll" }],
    ["then", {}, { then: [{ id: "e", target: "t", action: "start" }] }, { label: "Then", to: "id: e, target: t, action: start" }],
    ["then: check", {}, { then: [{ id: "e", target: "t", action: "check" }] }, { label: "Then", to: "id: e, target: t, action: check" }],
    ["asks", {}, { asks: { for: "accept", sendTo: "dev" } }, { label: "When a run succeeds", to: "Ask me to accept it, changes go to dev" }],
    ["asks: series", { asks: { for: "read", series: true } }, { asks: { for: "read" } }, { label: "When a run succeeds", from: "Give me a report to read, only the latest one stays unread", to: "Give me a report to read" }],
    ["asks, malformed", { asks: { for: "maybe" } }, {}, { label: "When a run succeeds", from: "for: maybe" }],
    ["description", { description: "Old ask." }, { description: "New ask." }, { label: "About", removed: ["Old ask."], added: ["New ask."] }],
    ["sinks.chatops", { sinks: { chatops: [{ transport: "discord", alias: "family" }] } }, {}, { label: "Chat destinations", from: "family (Discord)" }],
    ["sinks.note", {}, { sinks: { note: true } }, { label: "Saved as a note", to: "on" }],
    ["sinks.notify", {}, { sinks: { notify: true } }, { label: "Desktop notification", to: "on" }],
    ["sinks.home", { sinks: { home: {} } }, {}, { label: "Home post", from: "{}" }],
    ["sinks.chatopsOnlyOnProblems", {}, { sinks: { chatopsOnlyOnProblems: true } }, { label: "Chat only on problems", to: "on" }],
    ["sinks.chatopsVerbatim", {}, { sinks: { chatopsVerbatim: true } }, { label: "Full report in chat", to: "on" }],
    ["an unknown field", { later: { x: 1 } }, { later: { x: 2 } }, { label: "later", from: "x: 1", to: "x: 2" }],
    ["an unknown field named like an Object member", {}, { constructor: "x" }, { label: "constructor", to: "x" }],
    ["an unknown sink", {}, { sinks: { pager: true } }, { label: "pager", to: "on" }],
  ])("routine field: %s", (_name, a, b, expected) => {
    expect(diff(a, b)).toEqual([expect.objectContaining(expected)]);
  });

  test("schedule: a new time, a cron that reads the same, and every watch setting", () => {
    const [when] = diff({}, { cron: "0 8 * * 1-5" });
    expect(when).toMatchObject({ label: "When", from: expect.stringMatching(/^Every day at 7:00 AM/), to: expect.stringMatching(/^Weekdays at 8:00 AM/) });
    expect(diff({ cron: "0 8 * * 1-5" }, { cron: "0 8 * * 1,2,3,4,5" })).toEqual([{ label: "When", from: '{"cron":"0 8 * * 1-5"}', to: '{"cron":"0 8 * * 1,2,3,4,5"}' }]);
    const feed = { kind: "feed", url: "https://a.example/x" };
    const watch = (a: object, b: object) => diff({ cron: undefined, watch: a }, { cron: undefined, watch: b });
    expect(watch(feed, { ...feed, url: "https://b.example/x", window: { from: "09:00" }, everyMinutes: 15, extra: 1 })).toEqual([
      expect.objectContaining({ label: "When" }), { label: "Minutes between checks", to: "15" },
      { label: "Checking hours", to: "from: 09:00" }, { label: "extra", to: "1" },
    ]);
    expect(watch({ kind: "command", command: "a  b" }, { kind: "command", command: "a b" }))
      .toEqual([{ label: "Watch command (only spacing)", removed: ["a  b"], added: ["a b"] }]);
  });

  test.each<[string, object, object, object]>([
    ["skill", { skill: "x" }, {}, { label: "Step 1 skill", from: "x" }],
    ["project", { project: "/a" }, { project: "/b" }, { label: "Step 1 folder", from: "/a", to: "/b" }],
    ["cli", { cli: "claude" }, {}, { label: "Step 1 coding agent", from: "claude", to: "default" }],
    ["model", { model: "model-a" }, {}, { label: "Step 1 model", from: "model-a", to: "default" }],
    ["model literally named default", { model: "default" }, {}, { label: "Step 1 model", from: '"default"', to: "not set" }],
    ["effort", {}, { effort: "high" }, { label: "Step 1 effort", from: "default", to: "high" }],
    ["timeoutMinutes", { timeoutMinutes: 30 }, {}, { label: "Step 1 timeout (minutes)", from: "30" }],
    ["mode", { mode: "plan" }, {}, { label: "Step 1 mode", from: "plan" }],
    ["freshContext", { freshContext: true }, {}, { label: "Step 1 fresh context", from: "on" }],
    ["continues", { continues: "z" }, {}, { label: "Step 1 continues step", from: "z" }],
    ["gate", { gate: { onFail: "stop" } }, { gate: { onFail: { goto: "z", maxRounds: 2 } } }, { label: "Step 1 gate", from: "stop the run on FAIL", to: "on FAIL go to z (at most 2 rounds)" }],
    ["gate, unknown key", { gate: { onFail: "stop" } }, { gate: { onFail: "stop", x: 1 } }, { label: "Step 1 gate", to: "onFail: stop, x: 1" }],
    ["route", { route: { paths: [{ when: "found", goto: "done" }], otherwise: "quiet" } }, {}, { label: "Step 1 routes", from: "found: done, otherwise: quiet" }],
    ["next", { next: "end" }, {}, { label: "Step 1 next step", from: "end" }],
    ["alongside", { alongside: true }, {}, { label: "Step 1 runs alongside the step above", from: "on" }],
    ["id", {}, { id: "b" }, { label: "Step 1 id", from: "a", to: "b" }],
    ["an unknown field", {}, { later: 1 }, { label: "Step 1 later", to: "1" }],
  ])("step field: %s", (_name, a, b, expected) => {
    expect(steps([{ ...step, ...a }], [{ ...step, ...b }])).toEqual([expect.objectContaining(expected)]);
  });

  test("a step that changes kind lists its type and both texts", () => {
    expect(steps([step], [{ kind: "command", id: "a", command: "make" }])).toEqual([
      { label: "Step 1 type", from: "delegate", to: "command" },
      { label: "Step 1 instruction", removed: ["Summarize the news."] },
      { label: "Step 1 command", added: ["make"] },
    ]);
  });

  test("a one-paragraph instruction lists only the changed sentence, past 120 characters", () => {
    const head = `${"Read every source carefully. ".repeat(8)}Keep it short.`;
    const last = `Never include ${"paywalled ".repeat(15)}articles.`;
    expect(steps([{ ...step, instruction: `${head} ${last}` }], [{ ...step, instruction: head }]))
      .toEqual([{ label: "Step 1 instruction", removed: [last] }]);
  });

  test.each([
    ["sentences swapped", "Run tests. Deploy.", "Deploy. Run tests."],
    ["a sentence moved while another changed", "Run tests. Deploy. Tell me.", "Deploy. Run tests. Tell Sam."],
    ["lines swapped", "Run tests\nDeploy", "Deploy\nRun tests"],
  ])("moved text shows both whole texts: %s", (_name, before, after) => {
    expect(steps([{ ...step, instruction: before }], [{ ...step, instruction: after }]))
      .toEqual([{ label: "Step 1 instruction", removed: before.split("\n"), added: after.split("\n") }]);
  });

  test("a spacing-only instruction change shows both whole texts", () => {
    expect(steps([{ ...step, instruction: "One. Two." }], [{ ...step, instruction: "One.\n\nTwo." }]))
      .toEqual([{ label: "Step 1 instruction (only spacing)", removed: ["One. Two."], added: ["One.", "", "Two."] }]);
  });

  const NOTE = " (spacing changed too)";
  test.each<[string, string, string, string, string[], string[]]>([
    ["paragraphs merged elsewhere", "Check A.\n\nCheck B.\n\nCheck C.", "Check A. Check B.\n\nCheck D.", NOTE, ["Check C."], ["Check D."]],
    ["a break lost next to the changed words", "Check A.\n\n- Flag invoices.", "Check A.\n- Flag all invoices.", NOTE, ["- Flag invoices."], ["- Flag all invoices."]],
    ["paragraphs split", "Check A. Check B.\n\nCheck C.", "Check A.\n\nCheck B.\n\nCheck D.", NOTE, ["Check C."], ["Check D."]],
    ["two paragraphs reworded into one", "Flag it.\n\nTell me.", "Flag it and tell me.", NOTE, ["Flag it.", "Tell me."], ["Flag it and tell me."]],
    ["a break moved while the sentence count changed", "Check A.\n\nFlag B.", "Check all A. Flag all B.\n\nLog results.", NOTE, ["Check A.", "Flag B."], ["Check all A.", "Flag all B.", "Log results."]],
    ["the same with fewer sentences", "Check A. Flag B.\n\nLog C.", "Check all A.\n\nFlag all B.", NOTE, ["Check A.", "Flag B.", "Log C."], ["Check all A.", "Flag all B."]],
    ["a removed sentence takes a paragraph break along", "One.\n\nTwo. Three.", "One. Three.", NOTE, ["Two."], []],
    ["an added sentence splits a paragraph", "One. Three.", "One.\n\nTwo. Three.", NOTE, [], ["Two."]],
    ["the repeated line that stays keeps its gap", "Stop.\n\nGo.\n\nStop.", "Stop.\n\nGo.", "", ["Stop."], []],
    ["a paragraph added in the middle", "One.\n\nThree.", "One.\n\nTwo. More.\n\nThree.", "", [], ["Two.", "More."]],
    ["a paragraph added at the start", "Two.", "One.\n\nTwo.", "", [], ["One."]],
    ["a paragraph added at the end", "One.", "One.\n\nTwo.", "", [], ["Two."]],
    ["a paragraph removed", "One.\n\nTwo.\n\nThree.", "One.\n\nThree.", "", ["Two."], []],
    ["the last sentence of a paragraph removed", "One. Two.\n\nThree.", "One.\n\nThree.", "", ["Two."], []],
    ["a paragraph reworded into fewer sentences", "One.\n\nTwo. More.\n\nThree.", "One.\n\nBoth.\n\nThree.", "", ["Two.", "More."], ["Both."]],
    ["wording only", "One.\n\nTwo. Three.", "One.\n\nTwo. Four.", "", ["Three."], ["Four."]],
    ["Chinese sentences split", "甲。乙。丙。", "甲。\n乙。丁。", NOTE, ["丙。"], ["丁。"]],
  ])("spacing beside changed words: %s", (_name, before, after, note, removed, added) => {
    const lines = { ...(removed.length > 0 ? { removed } : {}), ...(added.length > 0 ? { added } : {}) };
    expect(steps([{ ...step, instruction: before }], [{ ...step, instruction: after }])).toEqual([{ label: `Step 1 instruction${note}`, ...lines }]);
    expect(diff({ description: before }, { description: after })).toEqual([{ label: `About${note}`, ...lines }]);
  });

  test("spacing beside changed words: commands and the watch command", () => {
    const [before, after] = ["cd app\n\nmake\nmake test", "cd app\nmake\nmake check"];
    const lines = { removed: ["make test"], added: ["make check"] };
    const command = (c: string) => ({ kind: "command", id: "a", command: c });
    expect(steps([command(before)], [command(after)])).toEqual([{ label: `Step 1 command${NOTE}`, ...lines }]);
    expect(steps([command(before)], [command("cd app\n\nmake\nmake check\nmake lint")])).toEqual([{ label: "Step 1 command", removed: ["make test"], added: ["make check", "make lint"] }]);
    const watch = (c: string) => ({ cron: undefined, watch: { kind: "command", command: c } });
    expect(diff(watch(before), watch(after))).toEqual([{ label: `Watch command${NOTE}`, ...lines }]);
  });

  test("steps added, removed and reordered, by id", () => {
    const [a, b, c] = ["a", "b", "c"].map((id) => ({ kind: "chat", id, instruction: `Do ${id}.` }));
    expect(steps([a!, c!], [a!, b!, c!])).toEqual([{ label: "Step 2 added", added: ["type: chat", "id: b", "instruction: Do b."] }]);
    expect(steps([a!, b!, c!], [a!, c!])).toEqual([{ label: "Old step 2 removed", removed: ["type: chat", "id: b", "instruction: Do b."] }]);
    expect(steps([a!, b!], [b!, { ...a!, model: "m" }])).toEqual([
      { label: "Step order (by old number)", from: "1, 2", to: "2, 1" }, { label: "Step 2 model", from: "default", to: "m" },
    ]);
  });

  test("steps without ids pair by content, then by position", () => {
    const [x, y, z] = ["x", "y", "z"].map((i) => ({ kind: "chat", instruction: i }));
    expect(labels(steps([x!, y!], [z!, x!, y!]))).toEqual(["Step 1 added"]);
    expect(steps([x!, y!], [x!, z!])).toEqual([{ label: "Step 2 instruction", removed: ["y"], added: ["z"] }]);
    expect(steps([{ ...x!, id: "x" }], [x!])).toEqual([{ label: "Step 1 id", from: "x" }]);
  });
});
