import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import * as core from "../src/chat-transcript.js";
import {
  boundLive, applySproutEnd, continuedTo, conversationKeys, GAP_MS, HOME_THREAD_ID, IMAGE_PLACEHOLDER, itemAgent, normalizeForSave,
  pdfAskAgain, restoredPdf, resumesAfterGap, settleRestoredSprouts, THREAD_ITEMS_MAX, THREAD_LIVE_SLACK, THREAD_MAX_BYTES, THREAD_TEXT_MAX,
  threadTitle, timeDividers, TRIM_NOTICE, userLiveFor, userTargets, withoutPending, type ChatItem, type UserItem,
} from "../src/chat-transcript.js";
import { ITEMS, MALFORMED, OUTCOMES, STATES } from "./fixtures/chat-transcript-items.js";

const counter = (prefix: string): (() => string) => {
  let n = 0;
  return () => `${prefix}-${++n}`;
};
const restoreItems = (saved: unknown, nextId = counter("restored")): ChatItem[] => core.restoreItems(saved, nextId);
const newPostItems = (items: readonly ChatItem[], posts: readonly core.PostIn[]): ChatItem[] => core.newPostItems(items, posts, counter("post"));
const bindingEndedItems = (e: core.BindingEndView, title: string): ChatItem[] => core.bindingEndedItems(e, title, counter("ended"));

it("Home's id is the UUID-shaped SHA-256 of bean:home", () => {
  const h = createHash("sha256").update("bean:home").digest("hex");
  expect(HOME_THREAD_ID).toBe([h.slice(0, 8), h.slice(8, 12), h.slice(12, 16), h.slice(16, 20), h.slice(20, 32)].join("-"));
});

it("reaches no node module, package, host or shell through anything it imports", () => {
  const seen = new Set<string>();
  const visit = (url: URL): void => {
    if (seen.has(url.href)) return;
    seen.add(url.href);
    const source = readFileSync(url, "utf8");
    expect(source, url.href).not.toMatch(/\bimport\s*\(|\brequire\(|^import "/m);
    for (const [statement, from] of source.matchAll(/^(?:import|export)\b[^;]*?from "([^"]+)"/gm)) {
      if (/^(?:import|export) type /.test(statement) && from!.startsWith(".")) continue;
      expect(from, `${url.href}: ${statement}`).toMatch(/^\.\.?\//);
      visit(new URL(from!.replace(/\.js$/, ".ts"), url));
    }
  };
  visit(new URL("../src/chat-transcript.ts", import.meta.url));
  expect([...seen].map((s) => s.split("/").at(-1))).toEqual(expect.arrayContaining(["chat-transcript.ts", "chat-transcript-cards.ts", "chat-transcript-validators.ts"]));
});

it("reads both addressing forms and drops an emptied pending map", () => {
  const live = { session: "s", project: "" };
  const one: UserItem = { kind: "user", id: "a", text: "x", to: "claude", live, pending: { claude: "k" } };
  const two: UserItem = { kind: "user", id: "b", text: "x", targets: ["bean", "codex"], lives: { codex: live } };
  expect([userTargets(one), userTargets(two), userTargets({ kind: "user", id: "c", text: "x" })]).toEqual([["claude"], ["bean", "codex"], ["bean"]]);
  expect([userLiveFor(one, "claude"), userLiveFor(two, "codex"), userLiveFor(two, "claude")]).toEqual([live, live, undefined]);
  expect(withoutPending(one, "claude")).not.toHaveProperty("pending");
  expect([itemAgent({ kind: "reply", id: "r", text: "" }), itemAgent(two)]).toEqual(["bean", undefined]);
});

// The transcript's frozen behavior (#1876): fixtures/chat-transcript-golden.json is what each function
// made of ITEMS before the move into @bean/core (#1870). A refactor must leave it as it is; only a
// deliberate behavior change updates it (`vitest run -u`), in the same PR.

const ALL_KINDS = [
  "user", "reply", "working", "proposal", "delegate", "note", "skill", "offer", "todo", "sprout", "send", "routine", "coordination", "plan",
  "status", "memory", "forgot", "continued", "task-link", "post", "dm", "summary",
];

/** Through JSON, as bean.db holds it. */
const stored = (x: unknown): unknown => JSON.parse(JSON.stringify(x));

const fillers = (n: number, text: string): ChatItem[] => Array.from({ length: n }, (_, i) => ({ kind: "user", id: `filler-${i}`, text }));
/** Trimmed output with its long tail of untouched fillers folded into one line, so the golden stays readable. */
function folded(out: readonly ChatItem[], filler: readonly ChatItem[]): unknown[] {
  const known = new Set(filler.map((f) => JSON.stringify(f)));
  const rows: unknown[] = [];
  let run: string[] = [];
  const flush = (): void => {
    if (run.length) rows.push(`${run.length} fillers: ${run[0]} … ${run.at(-1)}`);
    run = [];
  };
  for (const it of out) {
    if (known.has(JSON.stringify(it))) { run.push(it.id); continue; }
    flush();
    rows.push(it.id === "trim-notice" ? it : it.id);
  }
  flush();
  return rows;
}

/** What settling changed: the rows it left alone are the very same objects, so only their count is kept. */
function settled(items: ChatItem[], outcomes: Parameters<typeof settleRestoredSprouts>[1]): unknown {
  const { items: next, loopbacks, changed } = settleRestoredSprouts(items, outcomes);
  return { rows: next.length, changedRows: next.flatMap((it, i) => (it === items[i] ? [] : [{ index: i, ...it }])), loopbacks, changed };
}

function golden(): string {
  const saved = normalizeForSave(ITEMS);
  const restored = restoreItems(stored(saved), counter("restored"));
  const many = fillers(THREAD_ITEMS_MAX + THREAD_LIVE_SLACK, "hi");
  const heavy = fillers(150, "é".repeat(10_000));
  const out = {
    normalizeForSave: saved,
    normalizeForSaveTooMany: folded(normalizeForSave([...ITEMS, ...many]), many),
    normalizeForSaveTooBig: folded(normalizeForSave([...ITEMS, ...heavy]), heavy),
    restoreItems: restored,
    restoreItemsMalformed: restoreItems(MALFORMED, counter("restored")),
    conversationKeys: { live: [...conversationKeys(ITEMS)], saved: [...conversationKeys(saved)], restored: [...conversationKeys(restored)] },
    boundLive: folded(boundLive([...ITEMS, ...many], new Set(["p1"]), () => new Set(["user-typed"])), many),
    settleRestoredSprouts: settled(restored, OUTCOMES),
    settleRestoredSproutsNoRecord: settled(restored, undefined),
  };
  // A cap's long run of one letter reads as its length.
  return `${JSON.stringify(out, null, 2).replace(/x{100,}/g, (x) => `<x × ${x.length}>`)}\n`;
}

it("the golden covers every kind and state", () => {
  expect([...new Set(ITEMS.map((it) => it.kind))].sort()).toEqual([...ALL_KINDS].sort());
  for (const [kind, states] of Object.entries(STATES)) {
    expect(new Set(ITEMS.flatMap((it) => (it.kind === kind && "state" in it ? [it.state] : []))), kind).toEqual(new Set(states));
  }
  expect(new Set(ITEMS.map((it) => it.id)).size).toBe(ITEMS.length);
  // Big enough to trim, small enough not to by themselves.
  expect(normalizeForSave(ITEMS).some((it) => it.id === "trim-notice")).toBe(false);
  expect(new TextEncoder().encode(JSON.stringify(fillers(150, "é".repeat(10_000)))).length).toBeGreaterThan(THREAD_MAX_BYTES);
});

it("every transcript function still matches the golden, the same on each run", async () => {
  const first = golden();
  expect(golden()).toBe(first);
  await expect(first).toMatchFileSnapshot("./fixtures/chat-transcript-golden.json");
});

it("a refused leg's Retry isn't saved: its line says to send it again, and that its images are gone (#1946)", () => {
  const saved = (user: Partial<Extract<ChatItem, { kind: "user" }>>, text = "Codex didn't get this: busy"): string => {
    const once = normalizeForSave([{ kind: "user", id: "u", text: "go", targets: ["claude", "codex"], ...user }, { kind: "status", id: "s", tone: "error", text, deliveryRetry: { rowId: "u", agent: "codex" } }]);
    expect(once[1]).not.toHaveProperty("deliveryRetry");
    expect(normalizeForSave(once)).toEqual(once); // said once
    return (once[1] as { text: string }).text;
  };
  expect(saved({})).toBe("Codex didn't get this: busy. Send it again — the previous attempt is no longer available.");
  expect(saved({}, "Not now.")).toBe("Not now. Send it again — the previous attempt is no longer available.");
  expect(saved({ text: "see [Image #2]" })).toBe("Codex didn't get this: busy. The images are gone — send it again.");
  expect(saved({ images: ["data:image/png;base64,AAAA"] })).toContain("The images are gone");
});

it("boundLive hands back the same array while under its bound", () => {
  expect(boundLive(ITEMS, new Set())).toBe(ITEMS);
});

const run = { skillName: "s", projectPath: "/p", confidence: 1, composedPrompt: "go" };
const proposal = { projectPath: "/p", instruction: "check it", composedPrompt: "go" };
const receipt = { label: "claude · abc", command: "claude -r abc", sessionId: "abc", agent: "claude" as const };

const transcript: ChatItem[] = [
  { kind: "user", id: "old-1", text: "look", images: ["data:image/png;base64,AAAA"], source: "typed" },
  { kind: "working", id: "old-2", text: "Spinning up" },
  { kind: "reply", id: "old-3", text: "here", images: [{ path: "/tmp/a.png", dataUrl: "data:image/png;base64,BBBB" }] },
  { kind: "reply", id: "old-4", text: "half", agent: "claude", session: "s1", tail: ["Read x"], stepCount: 42, streaming: true },
  { kind: "proposal", id: "old-5", run, state: "pending" },
  { kind: "delegate", id: "old-6", proposal, state: "pending", tail: [] },
  { kind: "delegate", id: "old-7", proposal, state: "running", taskId: "t7", tail: ["…"] },
  { kind: "delegate", id: "old-8", proposal, state: "done", taskId: "t8", tail: ["…"], result: "ok", receipt },
  { kind: "note", id: "old-9", note: { title: "n", body: "b" }, state: "pending", images: ["data:image/png;base64,CCCC"] },
  { kind: "skill", id: "old-10", skill: { name: "k", body: "b" }, state: "pending" },
  { kind: "todo", id: "old-11", todo: { routine: "r", text: "t" }, state: "pending" },
  { kind: "offer", id: "old-12", offer: { instruction: "fix", projectPath: "/p" }, state: "pending" },
  { kind: "memory", id: "old-13", saved: [{ id: "m1", text: "likes tea" }], state: "saved" },
  { kind: "status", id: "old-14", text: "Claude ended", tone: "info", receipt: { sessionId: "abc", agent: "claude", label: "l" }, exiting: "bean-1" },
  { kind: "forgot", id: "old-15", text: "lives in Seattle", row: { id: "m2", text: "lives in Seattle", createdAt: "2026-07-01T00:00:00.000Z", subjectId: "u1" }, state: "saved" },
  { kind: "forgot", id: "old-16", text: "uses zed", row: { id: "m3", text: "uses zed", createdAt: "2026-07-01T00:00:00.000Z" }, state: "restored" },
  { kind: "forgot", id: "old-17", text: "x", row: { id: "m4", text: "x", createdAt: "" }, state: "error", error: "boom" },
] as ChatItem[];

describe("normalizeForSave", () => {
  const saved = normalizeForSave(transcript);
  const find = <K extends ChatItem["kind"]>(id: string) => saved.find((it) => it.id === id) as Extract<ChatItem, { kind: K }>;

  it("drops a live row's pending marker (#746)", () => {
    expect(normalizeForSave([{ kind: "user", id: "u", text: "hi", source: "live", pending: { claude: "k" }, beanQueued: true }])).toEqual([{ kind: "user", id: "u", text: "hi", source: "live" }]);
  });

  it("user row addressing round-trips in one canonical form; malformed metadata drops the row (#1510)", () => {
    const stamp = { session: "s-1", project: "/p" };
    const rows: ChatItem[] = [
      { kind: "user", id: "bean", text: "legacy bean" },
      { kind: "user", id: "single", text: "legacy live", to: "codex", live: stamp },
      { kind: "user", id: "multi", text: "both", targets: ["claude", "codex"], lives: { claude: stamp, codex: { session: "s-2", project: "" } }, pending: { codex: "k" }, beanQueued: true },
      { kind: "user", id: "one", text: "collapses", targets: ["claude"], lives: { claude: stamp } },
      { kind: "user", id: "ambiguous", text: "@codex hi", targets: ["bean", "codex"], to: "codex", live: stamp },
    ];
    const saved = normalizeForSave(rows);
    expect(saved).toEqual([
      { kind: "user", id: "bean", text: "legacy bean" },
      { kind: "user", id: "single", text: "legacy live", to: "codex", live: stamp },
      { kind: "user", id: "multi", text: "both", targets: ["claude", "codex"], lives: { claude: stamp, codex: { session: "s-2", project: "" } } },
      { kind: "user", id: "one", text: "collapses", to: "claude", live: stamp },
      { kind: "user", id: "ambiguous", text: "@codex hi", targets: ["bean", "codex"] },
    ]);
    const back = restoreItems(JSON.parse(JSON.stringify(saved))) as Array<Extract<ChatItem, { kind: "user" }>>;
    expect(back.map(userTargets)).toEqual([["bean"], ["codex"], ["claude", "codex"], ["claude"], ["bean", "codex"]]);
    expect(back.map((it) => userLiveFor(it, "codex")?.session)).toEqual([undefined, "s-1", "s-2", undefined, undefined]);
    // Restored `@agent` text is only text: nothing re-derives its addressing from it.
    expect(back[4]).not.toHaveProperty("to");
    const bad = (patch: Record<string, unknown>): ChatItem[] => restoreItems([{ kind: "user", id: "x", text: "t", ...patch }]);
    for (const patch of [
      { targets: [] }, { targets: "claude" }, { targets: ["claude", "claude"] }, { targets: ["claude", "rm"] },
      { targets: ["bean", "claude", "codex", "opencode", "agy", "bean"] },
      { targets: ["claude", "codex"], to: "agy" }, // `to` outside the members
      { targets: ["claude", "codex"], lives: { agy: stamp } }, // a stamp for an agent it wasn't sent to
      { targets: ["claude", "codex"], lives: { claude: { session: "", project: "/p" } } },
      { targets: ["claude", "codex"], lives: { claude: { session: "x".repeat(201), project: "/p" } } },
      { targets: ["claude", "codex"], lives: { claude: { session: "s", project: "x".repeat(4097) } } },
      { targets: ["claude", "codex"], lives: [stamp] },
      { lives: { claude: stamp } }, // stamps on a Bean row
    ]) expect(bad(patch), JSON.stringify(patch)).toEqual([]);
  });

  it("a user row's addressee survives save and restore; anything but a live agent is dropped (#1450)", () => {
    const back = restoreItems(JSON.parse(JSON.stringify(normalizeForSave([
      { kind: "user", id: "a", text: "fix it", source: "live", to: "codex" },
      { kind: "user", id: "b", text: "hi", to: "bean" },
      { kind: "user", id: "c", text: "x", to: "rm -rf" as never },
    ]))));
    expect(back.map((it) => (it.kind === "user" ? it.to : "?"))).toEqual(["codex", undefined, undefined]);
  });

  it("a started card's saved prompt, CLI, model and effort survive the restore, for Run again (#1376)", () => {
    const ran = { projectPath: "/p", instruction: "check it", composedPrompt: "edited", cli: "codex" as const, model: "gpt" };
    const [back] = restoreItems(JSON.parse(JSON.stringify(normalizeForSave([
      { kind: "delegate", id: "d", proposal: ran, state: "running", taskId: "t", tail: [], effort: "high" },
    ]))));
    const { id: _id, ...rest } = back as Extract<ChatItem, { kind: "delegate" }>;
    expect(rest).toEqual({ kind: "delegate", proposal: ran, state: "interrupted", tail: [], effort: "high" });
  });

  it("restores every actionable kind inert", () => {
    expect(saved.some((it) => it.kind === "working")).toBe(false);
    for (const id of ["old-5", "old-6", "old-9", "old-10", "old-11", "old-12"]) expect((find(id) as { state: string }).state).toBe("expired");
    expect(find<"delegate">("old-7").state).toBe("interrupted");
    expect(find<"delegate">("old-7").taskId).toBeUndefined();
    expect(find<"memory">("old-13").state).toBe("kept");
    const reply = find<"reply">("old-4");
    expect(reply.streaming).toBeUndefined();
    expect(reply.session).toBeUndefined();
    expect(reply.tail).toBeUndefined();
    expect(reply.stepCount).toBeUndefined();
    expect(reply.footer).toBe("— turn interrupted");
    expect(find<"status">("old-14").exiting).toBeUndefined();
  });

  it("restores a sprout card inert: pending expires, a running one says it started", () => {
    const plan = { routine: "r", action: "run" as const, actionLine: "Runs its steps once now", resultsTo: "a note", paused: false, queuesNew: false };
    const [pending, running, done] = restoreItems(JSON.parse(JSON.stringify([
      { kind: "sprout", id: "s1", plan, state: "pending" },
      { kind: "sprout", id: "s2", plan, state: "running" },
      { kind: "sprout", id: "s3", plan, state: "done", result: "Finished" },
    ]))) as Extract<ChatItem, { kind: "sprout" }>[];
    expect(pending!.state).toBe("expired");
    expect(running).toMatchObject({ state: "done", result: "Started — see the Dashboard for how it went" });
    expect(done).toMatchObject({ state: "done", result: "Finished" });
  });

  it("an admitted sprout run keeps its job id and stays running through a save, for the restore to settle", () => {
    const plan = { routine: "r", action: "run" as const, actionLine: "Runs its steps once now", resultsTo: "a note", paused: false, queuesNew: false };
    const [running] = restoreItems(JSON.parse(JSON.stringify([{ kind: "sprout", id: "s1", plan, state: "running", jobId: "j1" }])));
    expect(running).toMatchObject({ state: "running", jobId: "j1" });
  });

  it("a todo card run or queued (#923) settles on its result like a sprout card; a legacy queued card stays", () => {
    const todo = { routine: "nightly", text: "fix it" };
    const items: ChatItem[] = [
      { kind: "todo", id: "t1", todo, state: "queued", jobId: "j1", result: "Queued" },
      { kind: "todo", id: "t2", todo, state: "queued" },
    ];
    const out = applySproutEnd(items, { jobId: "j1", status: "ok", text: "nightly finished ✓" });
    expect(out.items[0]).toMatchObject({ state: "done", result: "Finished" });
    expect(out.loopback?.display).toBe('🌱 Sprout "nightly" — finished');
    // An ok run is only summarized: no diagnosis, no fix card (#1136).
    expect(out.loopback?.text).toMatch(/Briefly summarize this outcome/);
    expect(normalizeForSave([items[1]!])[0]).toMatchObject({ state: "queued" });
    expect(normalizeForSave([{ kind: "todo", id: "t3", todo, state: "sending" }])[0]).toMatchObject({ state: "done" });
    expect(settleRestoredSprouts([items[0]!], [{ jobId: "j1" }]).changed).toBe(false); // still waiting in line
  });

  it("restored running sprout cards settle from main's record: ended loops back, running stays, unknown can't say", () => {
    const plan = { routine: "r", action: "run" as const, actionLine: "x", resultsTo: "a note", paused: false, queuesNew: false };
    const items: ChatItem[] = ["a", "b", "c"].map((j) => ({ kind: "sprout" as const, id: j, plan, state: "running" as const, jobId: j }));
    const out = settleRestoredSprouts(items, [{ jobId: "a", status: "interrupted", text: "r was interrupted ✗" }, { jobId: "b" }]);
    expect(out.items.map((it) => [it.id, "state" in it && it.state, it.kind === "sprout" && it.result])).toEqual([
      ["a", "done", "Interrupted — Bean restarted before it finished, nothing was re-run"],
      ["b", "running", undefined],
      ["c", "done", "Started — see the Dashboard for how it went"],
    ]);
    expect(out.loopbacks.map((l) => l.display)).toEqual(['🌱 Sprout "r" — interrupted']);
    expect(out.changed).toBe(true);
    expect(settleRestoredSprouts([items[1]!], [{ jobId: "b" }]).changed).toBe(false);
  });

  it("restores a send card inert: pending expires, sending may have gone through (#1540), a sent one stays sent", () => {
    const card = { id: "p1", destination: "ops", body: "hi", options: [] };
    const items = restoreItems(JSON.parse(JSON.stringify([
      { kind: "send", id: "a", card, state: "pending" },
      { kind: "send", id: "b", card, state: "sending" },
      { kind: "send", id: "c", card, state: "sent" },
    ]))) as Extract<ChatItem, { kind: "send" }>[];
    expect(items.map((it) => it.state)).toEqual(["expired", "unknown", "sent"]);
  });

  it("restores a sprout draft card inert: pending expires, sending may have gone through, a saved one stays saved (#982)", () => {
    const card = { id: "d1", name: "album", commitment: true, how: [], tellYou: ["Home"] };
    const items = restoreItems(JSON.parse(JSON.stringify([
      { kind: "routine", id: "a", card, state: "pending" },
      { kind: "routine", id: "b", card, state: "sending" },
      { kind: "routine", id: "c", card, state: "saved" },
    ]))) as Extract<ChatItem, { kind: "routine" }>[];
    expect(items.map((it) => it.state)).toEqual(["expired", "unknown", "saved"]);
  });

  it("restores a note or skill card saving when the chat closed as may-have-gone-through (#1540)", () => {
    const items = restoreItems(JSON.parse(JSON.stringify([
      { kind: "note", id: "a", note: { title: "t", body: "b" }, state: "saving" },
      { kind: "skill", id: "b", skill: { name: "s", body: "b" }, state: "saving" },
    ]))) as ChatItem[];
    expect(items.map((it) => "state" in it && it.state)).toEqual(["unknown", "unknown"]);
  });

  it("keeps a forget receipt's text only: kept without Undo (restored stays restored), no row snapshot", () => {
    expect(find("old-15")).toEqual({ kind: "forgot", id: "old-15", text: "lives in Seattle", state: "kept" });
    expect(find("old-16")).toEqual({ kind: "forgot", id: "old-16", text: "uses zed", state: "restored" });
    expect(find("old-17")).toEqual({ kind: "forgot", id: "old-17", text: "x", state: "kept" });
    expect(restoreItems(JSON.parse(JSON.stringify(saved))).filter((it) => it.kind === "forgot")).toHaveLength(3);
  });

  it("keeps a failed or cancelled delegate's recovered reply and its unconfirmed flag, capped (#1506)", () => {
    const long = "r".repeat(THREAD_TEXT_MAX + 50);
    const back = restoreItems(JSON.parse(JSON.stringify(normalizeForSave([
      { kind: "delegate", id: "f", proposal, state: "failed", taskId: "t", tail: [], error: "x", final: "Done, PR #12.", completionUnconfirmed: true },
      { kind: "delegate", id: "c", proposal, state: "cancelled", taskId: "t2", tail: [], final: long },
    ]))));
    expect(back[0]).toMatchObject({ state: "failed", final: "Done, PR #12.", completionUnconfirmed: true });
    expect(back[1]).toMatchObject({ state: "cancelled", final: `${long.slice(0, THREAD_TEXT_MAX)}…` });
  });

  it("strips image bytes to a placeholder that doesn't multiply on repeat save/load", () => {
    const json = JSON.stringify(saved);
    expect(json).not.toContain("data:image");
    const again = normalizeForSave(restoreItems(JSON.parse(JSON.stringify(normalizeForSave(restoreItems(JSON.parse(json)))))));
    const user = again.find((it) => it.kind === "user") as Extract<ChatItem, { kind: "user" }>;
    expect(user.text).toBe(`look\n${IMAGE_PLACEHOLDER}`);
    const reply = again.find((it) => it.kind === "reply") as Extract<ChatItem, { kind: "reply" }>;
    expect(reply.text).toBe(`here\n${IMAGE_PLACEHOLDER}`);
  });

  it("never mutates its input", () => {
    const before = JSON.stringify(transcript);
    normalizeForSave(transcript);
    restoreItems(transcript);
    expect(JSON.stringify(transcript)).toBe(before);
  });

  it("caps each text, the item count (oldest dropped) and the total size", () => {
    const long: ChatItem = { kind: "reply", id: "r", text: "x".repeat(THREAD_TEXT_MAX + 50) };
    expect((normalizeForSave([long])[0] as { text: string }).text).toHaveLength(THREAD_TEXT_MAX + 1);
    // A reply's display (live progress prose + final answer) keeps its end, so the answer survives.
    const prose: ChatItem = { kind: "reply", id: "p", text: "Done.", display: `${"x".repeat(THREAD_TEXT_MAX)}\n\nDone.` };
    expect((normalizeForSave([prose])[0] as { display: string }).display.endsWith("Done.")).toBe(true);
    const many = Array.from({ length: THREAD_ITEMS_MAX + 20 }, (_, i): ChatItem => ({ kind: "status", id: `s${i}`, text: `${i}`, tone: "info" }));
    const capped = normalizeForSave(many);
    expect(capped).toHaveLength(THREAD_ITEMS_MAX);
    expect(capped[0]).toMatchObject({ kind: "status", text: TRIM_NOTICE }); // the notice takes a slot
    expect(capped[1]!.id).toBe("s21");
    const big = Array.from({ length: 200 }, (_, i): ChatItem => ({ kind: "reply", id: `b${i}`, text: "é".repeat(THREAD_TEXT_MAX) }));
    const fitted = normalizeForSave(big);
    expect(new TextEncoder().encode(JSON.stringify(fitted)).length).toBeLessThanOrEqual(THREAD_MAX_BYTES);
    expect(fitted.at(-1)!.id).toBe("b199");
    expect(fitted[0]).toMatchObject({ text: TRIM_NOTICE });
  });

  it("#976: the trim notice stays one line on top through every later save and restore", () => {
    const short = [{ kind: "status", id: "s", text: "hi", tone: "info" } as ChatItem];
    expect(normalizeForSave(short)).toEqual(short); // nothing dropped, no notice
    const many = Array.from({ length: THREAD_ITEMS_MAX + 5 }, (_, i): ChatItem => ({ kind: "status", id: `s${i}`, text: `${i}`, tone: "info" }));
    const restored = restoreItems(JSON.parse(JSON.stringify(normalizeForSave(many))));
    const again = normalizeForSave([...restored.slice(0, 1), ...restored.slice(300), { kind: "user", id: "u", text: "more" }]);
    expect(again.filter((it) => it.kind === "status" && it.text === TRIM_NOTICE)).toHaveLength(1);
    expect(again[0]).toMatchObject({ text: TRIM_NOTICE });
  });
});

describe("boundLive (#976)", () => {
  const rows = (n: number, from = 0): ChatItem[] => Array.from({ length: n }, (_, i): ChatItem => ({ kind: "status", id: `s${from + i}`, text: `${from + i}`, tone: "info" }));
  it("returns the same array once nothing more can go, and never serializes (no byte limit)", () => {
    const stuck = Array.from({ length: THREAD_ITEMS_MAX + THREAD_LIVE_SLACK + 5 }, (_, i): ChatItem => ({ kind: "working", id: `w${i}`, text: "x" }));
    const spy = vi.spyOn(JSON, "stringify");
    try {
      expect(boundLive(stuck, new Set())).toBe(stuck);
      const once = boundLive([...stuck, ...rows(10)], new Set());
      expect(once[0]).toMatchObject({ text: TRIM_NOTICE });
      expect(boundLive(once, new Set())).toBe(once);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
  it("leaves a transcript within the slack alone", () => {
    const items = rows(THREAD_ITEMS_MAX + THREAD_LIVE_SLACK);
    expect(boundLive(items, new Set())).toBe(items);
  });
  it("past it, drops the oldest down to the cap — never an unsettled card, an undrained post or the latest summary", () => {
    const card: ChatItem = { kind: "note", id: "card", note: { title: "t", body: "b" } as never, state: "pending" };
    const post: ChatItem = { kind: "post", id: "post", postId: "p1", sprout: "s", at: "x", text: "t" };
    const drained: ChatItem = { kind: "post", id: "old", postId: "p0", sprout: "s", at: "x", text: "t" };
    const sum: ChatItem = { kind: "summary", id: "sum", text: "S" };
    const items = [card, post, drained, sum, ...rows(THREAD_ITEMS_MAX + THREAD_LIVE_SLACK)];
    const out = boundLive(items, new Set(["p1"]));
    expect(out).toHaveLength(THREAD_ITEMS_MAX);
    expect(out.slice(0, 4).map((it) => it.id)).toEqual(["trim-notice", "card", "post", "sum"]);
    expect(out[0]).toMatchObject({ text: TRIM_NOTICE });
    expect(out.at(-1)!.id).toBe(items.at(-1)!.id);
  });
});

describe("restoreItems", () => {
  const restored = restoreItems(JSON.parse(JSON.stringify(normalizeForSave(transcript))));

  it("drops malformed entries", () => {
    expect(restoreItems("nope")).toEqual([]);
    expect(restoreItems([null, 3, { kind: "bogus", id: "x" }, { kind: "status", text: "no id" }])).toEqual([]);
  });
});

describe("rolling summary (#975)", () => {
  const turn = (i: number): ChatItem => (i % 2
    ? { kind: "reply", id: `r${i}`, text: `answer ${i}` }
    : { kind: "user", id: `u${i}`, text: `ask ${i}`, source: "typed" });
  const summary = (text: string): ChatItem => ({ kind: "summary", id: `summary-${text}`, text });

  it("a 600-item transcript saves with its latest summary kept (older ones dropped), still within the caps", () => {
    const items = [summary("first"), ...Array.from({ length: 50 }, (_, i) => turn(i)), summary("latest"), ...Array.from({ length: 550 }, (_, i) => turn(50 + i))];
    const saved = normalizeForSave(items);
    expect(saved).toHaveLength(THREAD_ITEMS_MAX);
    expect(saved.filter((it) => it.kind === "summary")).toEqual([{ kind: "summary", id: items[51]!.id, text: "latest" }]);
    expect(saved[0]).toMatchObject({ kind: "status", text: TRIM_NOTICE });
    expect(saved[1]!.kind).toBe("summary");
    expect(saved.at(-1)!.id).toBe(items.at(-1)!.id);
    // Kept in place when the cut doesn't reach it.
    const late = [...Array.from({ length: 590 }, (_, i) => turn(i)), summary("late"), turn(590)];
    expect(normalizeForSave(late).at(-2)).toMatchObject({ kind: "summary", text: "late" });
  });
});

it("titles a thread from its first message", () => {
  expect(threadTitle("  fix\n the   build ")).toBe("fix the build");
  expect(threadTitle("x".repeat(100))).toHaveLength(60);
  expect(threadTitle("")).toBe("New chat");
});

// #1579: a link row's Open in Discord is saved; Retry link / Check again are session-scoped.
it("keeps a linked row's Open across a save and drops Retry link / Check again", () => {
  const rows: ChatItem[] = [
    { kind: "status", id: "l1", text: "Linked to Discord · #Week plan", tone: "done", link: { action: "open", conversationId: "th-1" } },
    { kind: "status", id: "l2", text: "Thread opened, not linked", tone: "error", link: { action: "retry" } },
    { kind: "status", id: "l3", text: "Couldn't confirm the link", tone: "error", link: { action: "check" } },
  ];
  const saved = restoreItems(JSON.parse(JSON.stringify(normalizeForSave(rows))));
  expect(saved[0]).toMatchObject({ link: { action: "open", conversationId: "th-1" } });
  expect(saved.slice(1).map((it) => "link" in it)).toEqual([false, false]);
  expect(continuedTo(saved)).toBeUndefined();
});

describe("continued pointer (#697)", () => {
  const pointer: ChatItem = { kind: "continued", id: "c-1", surface: "discord", conversationId: "th-1", title: "Week plan" };

  it("survives normalize, a save round trip, restore and a later autosave", () => {
    const saved = normalizeForSave([{ kind: "user", id: "u", text: "hi" }, pointer]);
    expect(saved[1]).toEqual(pointer);
    const restored = restoreItems(JSON.parse(JSON.stringify(saved)));
    expect(restored[1]).toMatchObject({ kind: "continued", surface: "discord", conversationId: "th-1", title: "Week plan" });
    // A late autosave of the restored chat writes it again unchanged.
    expect(normalizeForSave(restored).map(({ id: _id, ...rest }) => rest)).toEqual(saved.map(({ id: _id, ...rest }) => rest));
    expect(continuedTo(restored)?.conversationId).toBe("th-1");
  });

  it("drops a malformed pointer and any extra fields", () => {
    const extra = { ...pointer, secret: "x" } as ChatItem;
    expect(restoreItems([extra])[0]).not.toHaveProperty("secret");
    expect(restoreItems([{ kind: "continued", id: "c", surface: "teams", conversationId: "t", title: "x" }])).toEqual([]);
    expect(restoreItems([{ kind: "continued", id: "c", surface: "discord", conversationId: "", title: "x" }])).toEqual([]);
  });
});

describe("PDF attachments in saved threads (#731)", () => {
  const items: ChatItem[] = [
    { kind: "user", id: "u1", text: "summarise", pdf: { name: "report.pdf", size: 2048 }, source: "typed" },
    { kind: "reply", id: "r1", text: "It says…" },
    { kind: "user", id: "u2", text: "and page 2?", source: "typed" },
  ];

  it("saves a placeholder and never the pdf field", () => {
    const saved = normalizeForSave(items);
    expect(saved[0]).toEqual({ kind: "user", id: "u1", text: "summarise\n[PDF attached: report.pdf]", source: "typed" });
    expect(JSON.stringify(saved)).not.toContain("size");
    // Repeat save/load doesn't multiply the placeholder.
    expect(normalizeForSave(restoreItems(saved))[0]).toMatchObject({ text: "summarise\n[PDF attached: report.pdf]" });
  });

  it("a text file is marked as a file, and asked for again (#1628)", () => {
    const saved = normalizeForSave([{ kind: "user", id: "u1", text: "sum", pdf: { name: "notes [1].md", size: 9 }, source: "typed" }]);
    expect(saved[0]).toMatchObject({ text: "sum\n[File attached: notes [1].md]" });
    expect(restoredPdf(restoreItems(saved))).toBe("notes [1].md");
  });

  it("a reopened sprout report points back to its run, once; other files are dropped again (#1715)", () => {
    const name = "weekly report 2026-12-24 08-00.md";
    expect(pdfAskAgain(name)).toBe(`📄 ${name} isn't attached anymore — open that run in its sprout's History and press Discuss again to keep asking about it.`);
    for (const other of ["report.pdf", "notes.md", "report 2026-12-24.md"]) expect(pdfAskAgain(other)).toContain("drop it again");
    const restored = restoreItems(normalizeForSave([{ kind: "user", id: "u1", text: "sum", pdf: { name, size: 9 }, source: "typed" }]));
    expect(restoredPdf(restored)).toBe(name);
    expect(restoredPdf(restoreItems(normalizeForSave([...restored, { kind: "status", id: "s1", text: pdfAskAgain(name), tone: "info" }])))).toBeUndefined();
  });

  it("a restored chat asks for the PDF again, once", () => {
    const restored = restoreItems(normalizeForSave(items));
    expect(restoredPdf(restored)).toBe("report.pdf");
    const asked: ChatItem[] = [...restored, { kind: "status", id: "s1", text: pdfAskAgain("report.pdf"), tone: "info" }];
    expect(restoredPdf(restoreItems(normalizeForSave(asked)))).toBeUndefined();
    expect(restoredPdf(restoreItems(normalizeForSave([items[2]!])))).toBeUndefined();
  });
});

describe("Home posts (#960)", () => {
  const post = (id: string, body: string) => ({ id, sprout: "digest", body, createdAt: "2026-11-19T12:00:00.000Z" });

  it("appends each post once; several drained together share a batch", () => {
    const first = newPostItems([], [post("p1", "one"), post("p2", "two")]);
    expect(first).toMatchObject([{ kind: "post", postId: "p1", batch: "batch-p1" }, { kind: "post", postId: "p2", batch: "batch-p1" }]);
    expect(newPostItems(first, [post("p1", "one"), post("p3", "three")])).toEqual([expect.objectContaining({ postId: "p3" })]);
    expect(newPostItems(first, [post("p3", "three")])[0]).not.toHaveProperty("batch");
  });

  it("survives save and restore with known fields only", () => {
    const [p] = newPostItems([], [post("p1", "one")]);
    const restored = restoreItems(JSON.parse(JSON.stringify(normalizeForSave([{ ...p!, extra: "x" } as ChatItem]))));
    expect(restored).toEqual([{ kind: "post", id: expect.any(String), postId: "p1", sprout: "digest", at: "2026-11-19T12:00:00.000Z", text: "one" }]);
    expect(restoreItems([{ kind: "post", id: "x", postId: 1 }])).toEqual([]);
  });
});

describe("time dividers (#977)", () => {
  const t0 = Date.parse("2026-11-20T09:00:00Z");
  const iso = (ms: number): string => new Date(t0 + ms).toISOString();
  const H = 60 * 60 * 1000;
  const user = (id: string, ms: number): ChatItem => ({ kind: "user", id, text: id, at: iso(ms) });
  const reply = (id: string, ms: number): ChatItem => ({ kind: "reply", id, text: id, at: iso(ms) });
  const post = (id: string, ms: number, batch?: string): ChatItem => ({ kind: "post", id, postId: id, sprout: "s", at: iso(ms), text: id, ...(batch ? { batch } : {}) });

  it("a 3 h+ gap gets one divider with the newer item's time; a shorter gap, the first item and untimed items none", () => {
    const items: ChatItem[] = [
      { kind: "user", id: "old", text: "before #977" }, user("u1", 0), reply("r1", 1000),
      user("u2", GAP_MS - 1), reply("r2", GAP_MS), user("u3", 2 * GAP_MS - 1), user("u4", 3 * GAP_MS - 1),
    ];
    expect([...timeDividers(items)]).toEqual([["u4", iso(3 * GAP_MS - 1)]]);
    expect(timeDividers([user("a", 0), user("b", GAP_MS)]).get("b")).toBe(iso(GAP_MS));
  });

  it("measures from the newest earlier time, so a post that lands late never makes a false divider", () => {
    // The post is appended after u1 but was made 2 h before it; u2 comes 1 h after u1.
    const items = [user("u1", 5 * H), post("p1", 3 * H), user("u2", 6 * H)];
    expect(timeDividers(items).size).toBe(0);
    expect(resumesAfterGap(items, iso(6 * H + 30 * 60 * 1000))).toBe(false);
    expect(resumesAfterGap(items, iso(9 * H))).toBe(true);
    expect(resumesAfterGap([{ kind: "user", id: "x", text: "untimed" }], iso(0))).toBe(false);
  });

  it("each post in a batch counts on its own: a later post's long gap still gets a divider", () => {
    const d = timeDividers([user("u1", 0), post("p1", 1 * H, "b"), post("p2", 9 * H, "b")]);
    expect([...d.keys()]).toEqual(["p2"]);
  });

  it("at and marker survive save and restore, a malformed at is dropped, so restore shows the same dividers", () => {
    const items: ChatItem[] = [
      user("u1", 0), { kind: "user", id: "u2", text: "back", at: iso(4 * H), marker: "[— 2026-11-20 13:00 +00:00 —]" },
      { kind: "reply", id: "r2", text: "hi", at: "not a time" },
      // Date.parse takes these, but they aren't instants: a bare number, a zone-less wall time.
      { kind: "reply", id: "r3", text: "hi", at: "1" }, { kind: "reply", id: "r4", text: "hi", at: "2026-11-20T09:00:00" },
      { kind: "user", id: "u5", text: "hi", at: "2026-11-20T09:00:00.000+05:30" },
    ];
    const saved = normalizeForSave(items);
    expect(saved[1]).toMatchObject({ at: iso(4 * H), marker: "[— 2026-11-20 13:00 +00:00 —]" });
    for (const i of [2, 3, 4]) expect(saved[i]).not.toHaveProperty("at");
    expect(saved[5]).toHaveProperty("at", "2026-11-20T09:00:00.000+05:30");
    const restored = restoreItems(JSON.parse(JSON.stringify(saved.slice(0, 5))));
    expect([...timeDividers(restored).values()]).toEqual([iso(4 * H)]);
  });
});

describe("conversationKeys", () => {
  it("counts sent messages and finished replies, not loopbacks, interrupted or streaming replies, End rows or cards", () => {
    const items: ChatItem[] = [
      { kind: "user", id: "u1", text: "hi", source: "typed" },
      { kind: "user", id: "u2", text: "agent ask", source: "live" },
      { kind: "user", id: "u3", text: "restored" },
      { kind: "user", id: "l1", text: "delegate done", source: "loopback" },
      { kind: "reply", id: "r1", text: "hello" },
      { kind: "reply", id: "r2", text: "", display: "agent said", agent: "claude", footer: "— turn done (1.0s)" },
      { kind: "reply", id: "r3", text: "partial", agent: "claude", footer: "— turn interrupted" },
      { kind: "reply", id: "r4", text: "", display: "streaming", agent: "claude", streaming: true },
      { kind: "status", id: "s1", text: "Claude Code ended (1 turn)", tone: "info" },
      { kind: "proposal", id: "p1", run, state: "pending" },
    ];
    expect([...conversationKeys(normalizeForSave(items))].sort()).toEqual(["r:r1", "r:r2", "u:u1", "u:u2", "u:u3"]);
  });
});

describe("bindingEndedItems (#1580)", () => {
  const before: ChatItem[] = [
    { kind: "summary", id: "s0", text: "old desk summary" },
    { kind: "user", id: "u1", text: "desk question" },
  ];
  it("a reset says so; an empty context adds only the row, and a missing title falls back", () => {
    const items = bindingEndedItems({ summary: " ", reason: "reset", title: "" }, "desk chat");
    expect(items).toEqual([expect.objectContaining({ kind: "status", text: "#desk chat was reset with /new in Discord — this chat is no longer linked." })]);
  });
});

describe("hydrateTranscript (#1884)", () => {
  const hydrate = (items: unknown): ChatItem[] => {
    const r = core.hydrateTranscript(JSON.stringify(items), counter("fresh"));
    if (!r.ok) throw new Error(r.reason);
    return r.items;
  };
  const LEFT_ALONE = "same";
  // state → what it opens as; every state of every kind is listed (the type and the length check below).
  const TABLE: { [K in keyof typeof STATES]: Record<(typeof STATES)[K][number], string> } = {
    proposal: { pending: "expired", confirmed: LEFT_ALONE, cancelled: LEFT_ALONE, expired: LEFT_ALONE },
    delegate: { pending: "expired", starting: "interrupted", running: "interrupted", done: LEFT_ALONE, failed: LEFT_ALONE, cancelled: LEFT_ALONE, dismissed: LEFT_ALONE, expired: LEFT_ALONE, interrupted: LEFT_ALONE },
    note: { pending: "expired", saving: "unknown", saved: LEFT_ALONE, unknown: LEFT_ALONE, dismissed: LEFT_ALONE, expired: LEFT_ALONE },
    skill: { pending: "expired", saving: "unknown", saved: LEFT_ALONE, unknown: LEFT_ALONE, dismissed: LEFT_ALONE, expired: LEFT_ALONE },
    offer: { pending: "expired", starting: "expired", started: LEFT_ALONE, dismissed: LEFT_ALONE, expired: LEFT_ALONE },
    todo: { pending: "expired", sending: "done", queued: LEFT_ALONE, running: "done", done: LEFT_ALONE, dismissed: LEFT_ALONE, expired: LEFT_ALONE },
    sprout: { pending: "expired", sending: "done", scheduled: LEFT_ALONE, running: "done", done: LEFT_ALONE, dismissed: LEFT_ALONE, expired: LEFT_ALONE },
    send: { pending: "expired", sending: "unknown", sent: LEFT_ALONE, unknown: LEFT_ALONE, dismissed: LEFT_ALONE, expired: LEFT_ALONE },
    routine: { pending: "expired", sending: "unknown", saved: LEFT_ALONE, unknown: LEFT_ALONE, dismissed: LEFT_ALONE, expired: LEFT_ALONE },
    coordination: { pending: "expired", sending: "unknown", done: LEFT_ALONE, failed: LEFT_ALONE, unknown: LEFT_ALONE, dismissed: LEFT_ALONE, expired: LEFT_ALONE },
    plan: { pending: "expired", starting: "expired", started: LEFT_ALONE, cancelled: LEFT_ALONE, expired: LEFT_ALONE },
    memory: { saved: "kept", undoing: "kept", undone: LEFT_ALONE, kept: LEFT_ALONE },
    forgot: { saved: "kept", undoing: "kept", restored: LEFT_ALONE, error: "kept", kept: LEFT_ALONE },
  };
  const byId = new Map(hydrate(ITEMS).map((it) => [it.id, it]));

  it.each(Object.entries(TABLE).flatMap(([kind, states]) => Object.entries(states).map(([state, to]) => [kind, state, to === LEFT_ALONE ? state : to])))(
    "%s %s opens as %s", (kind, state, to) => {
      expect(byId.get(`${kind}-${state}`)).toMatchObject({ kind, state: to });
    });

  it("recovers what goes with the state: task ids, results, jobs and plan steps", () => {
    expect(byId.get("delegate-running")).toMatchObject({ tail: [] });
    expect(byId.get("delegate-running")).not.toHaveProperty("taskId");
    expect(byId.get("todo-sending")).toMatchObject({ result: core.SPROUT_UNKNOWN });
    expect(byId.get("todo-running")).toMatchObject({ result: core.SPROUT_UNKNOWN });
    expect(byId.get("sprout-running")).toMatchObject({ result: core.SPROUT_UNKNOWN });
    expect(byId.get("sprout-sending")).toMatchObject({ result: core.SPROUT_UNKNOWN });
    // A set-time tap never answered may have scheduled it (#1763).
    const once = { ...(ITEMS.find((it) => it.id === "sprout-sending") as Extract<ChatItem, { kind: "sprout" }>) };
    expect(hydrate([{ ...once, plan: { ...once.plan, once: { at: "2026-12-26T03:00:00.000Z", when: "Fri" } } }])).toMatchObject([{ state: "done", result: "May have been scheduled, check Sprouts" }]);
    // With a job id the host's record settles it later.
    expect(byId.get("sprout-run-ok")).toMatchObject({ state: "running", jobId: "job-ok" });
    expect(byId.get("todo-running-job")).toMatchObject({ state: "running", jobId: "job-todo" });
    const plan = byId.get("plan-run-running");
    expect(plan).toMatchObject({ state: "started", ranAs: "p-running", run: { state: "interrupted", steps: [{ status: "passed" }, { status: "interrupted" }, { status: "pending" }] } });
    expect(plan).not.toHaveProperty("planId");
    expect(byId.get("plan-run-done")).toMatchObject({ run: { state: "done" } });
  });

  it("keeps valid ids, their references and a user turn's source; opening it again changes nothing", () => {
    const items = hydrate(ITEMS);
    const kept = new Set(ITEMS.map((it) => it.id));
    expect(items.every((it) => kept.has(it.id))).toBe(true);
    expect(byId.get("user-typed")).toMatchObject({ source: "typed" });
    expect(byId.get("user-quote-reply")).toMatchObject({ quote: { id: "reply-bean" } });
    expect(byId.get("user-quote-gone")).toMatchObject({ quote: { id: "" } });
    expect(byId.get("reply-agent")).toMatchObject({ cursor: { anchor: "user-live", seen: ["user-fan"] } });
    expect(hydrate(normalizeForSave(items))).toEqual(items);
  });

  it("a start cut short may have run, so it is never offered again; a run cut short is only interrupted (#1925)", () => {
    const cut = (state: string) => hydrate([{ kind: "delegate", id: "d", state, tail: [], proposal: { projectPath: "/p", instruction: "fix", composedPrompt: "fix" } }]);
    expect(cut("starting")[0]).toMatchObject({ state: "interrupted", completionUnconfirmed: true });
    expect(core.runAgainCardId(cut("starting"))).toBeUndefined();
    expect(cut("running")[0]).not.toHaveProperty("completionUnconfirmed");
    expect(core.runAgainCardId(cut("running"))).toBe("d");
  });

  it("a last Bean turn nothing answered says so right after its message, once (#1925)", () => {
    const row = (kind: string, id: string, more: object = {}) => ({ kind, id, text: id, ...more }) as unknown as ChatItem;
    const ask = row("user", "u");
    const ran = row("proposal", "p", { state: "confirmed", run: { skillName: "s", composedPrompt: "x", target: "chat" } });
    const claude = row("reply", "c", { agent: "claude" });
    const cut = (...items: ChatItem[]) => core.withUnfinishedTurn(items).map((it) => it.id);
    expect(cut(ask)).toEqual(["u", "u:unfinished"]);
    expect(cut(row("reply", "r"), ran)).toEqual(["r", "p", "p:unfinished"]);
    expect(cut(ask, row("user", "u2", { to: "claude" }), claude)).toEqual(["u", "u:unfinished", "u2", "c"]);
    expect(core.withUnfinishedTurn([ask])[1]).toEqual({ kind: "status", id: "u:unfinished", text: "Bean didn't finish this", tone: "error" });
    const once = core.withUnfinishedTurn([ask]);
    expect(core.withUnfinishedTurn(once)).toEqual(once);
    for (const items of [[], [ask, row("reply", "r")], [ask, row("status", "s")], [ask, row("note", "n")], [row("user", "u2", { to: "claude" })], [row("proposal", "p", { state: "cancelled" })]]) expect(cut(...items)).toEqual(items.map((it) => it.id));
  });

  it("gives only a malformed or repeated id a fresh one, never one already taken", () => {
    const u = (id: unknown, text: string) => ({ kind: "user", id, text });
    const items = hydrate([u("a", "1"), u("a", "2"), u("", "3"), u(7, "4"), { kind: "user", text: "5" }, u("x".repeat(201), "6"), u("fresh-2", "7")]);
    expect(items.map((it) => it.id)).toEqual(["a", "fresh-1", "fresh-3", "fresh-4", "fresh-5", "fresh-6", "fresh-2"]);
  });

  it.each([
    ["cut JSON", '[{"kind":"user"'], ["not JSON", ""], ["an object", '{"kind":"user"}'], ["null", "null"], ["a null entry", "[null]"], ["a string entry", '["hi"]'],
    ["an array entry", "[[]]"], ["no kind", '[{"id":"a"}]'], ["a non-string kind", '[{"id":"a","kind":1}]'], ["a message without its text", '[{"id":"a","kind":"user"}]'],
  ])("%s is corrupt", (_name, raw) => {
    expect(core.hydrateTranscript(raw, counter("fresh"))).toEqual({ ok: false, reason: "corrupt" });
  });

  it("an empty chat isn't corrupt", () => expect(hydrate([])).toEqual([]));
});

it("every kind a client may not know has a short plain fallback; the ones it draws, and the hidden summary, have none (#1885)", () => {
  const drawn = new Set(["user", "reply", "working", "status", "summary"]);
  const kinds = new Set<string>();
  for (const it of ITEMS as ChatItem[]) {
    kinds.add(it.kind);
    const text = core.fallbackTextOf(it);
    if (drawn.has(it.kind)) expect(text).toBeUndefined();
    else {
      expect(text, it.kind).toMatch(/\S/);
      expect(text!.length).toBeLessThanOrEqual(core.FALLBACK_TEXT_MAX);
    }
  }
  expect(kinds.size).toBe(22);
  const long = core.fallbackTextOf({ kind: "post", id: "p", postId: "p", sprout: "s", at: "2026-12-01T10:00:00.000Z", text: "x".repeat(5000) })!;
  expect(long).toHaveLength(core.FALLBACK_TEXT_MAX);
  expect(core.fallbackTextOf({ kind: "note", id: "n", note: { title: "secret", body: "secret" }, state: "saving" })).toBe("[card: note — sending]");
});

it("the newest message and time skip a reply still streaming and rows without one", () => {
  const items: ChatItem[] = [
    { kind: "user", id: "u", text: "hi", source: "typed", at: "2026-12-01T10:00:00+02:00" },
    { kind: "reply", id: "r", text: "", display: "half", streaming: true },
    { kind: "status", id: "s", text: "x", tone: "info" },
  ];
  expect(core.newestConversationalId(items)).toBe("u");
  expect(core.newestAt(items)).toBe("2026-12-01T08:00:00.000Z");
  expect(core.newestAt(items.slice(1))).toBeUndefined();
});

it("boundDisplay keeps a dash in a card's name and stays linear on a long run of them", () => {
  const card: ChatItem = { kind: "note", id: "n", note: { title: "T", body: "B" }, state: "saved" };
  expect(core.boundDisplay(card, '[card: sprout "a — b" — finished]')).toBe('✅ sprout "a — b" (at the desk)');
  const t = performance.now();
  expect(core.boundDisplay(card, "[card: a — " + "\\ — \\".repeat(32_000))).toBeUndefined();
  expect(performance.now() - t).toBeLessThan(500);
});
