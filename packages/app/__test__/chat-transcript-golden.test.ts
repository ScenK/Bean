import { expect, it } from "vitest";
import {
  boundLive, conversationKeys, normalizeForSave, restoreItems, settleRestoredSprouts, THREAD_ITEMS_MAX, THREAD_LIVE_SLACK, THREAD_MAX_BYTES,
} from "../src/renderer/components/chat/chat-thread.js";
import type { ChatItem } from "../src/renderer/shared/chat-types.js";
import { ITEMS, MALFORMED, OUTCOMES, STATES } from "./fixtures/chat-transcript-items.js";

// The transcript's frozen behavior (#1876): fixtures/chat-transcript-golden.json is what each function
// made of ITEMS before the move into @bean/core (#1870). A refactor must leave it as it is; only a
// deliberate behavior change updates it (`vitest run -u`), in the same PR.

const ALL_KINDS = [
  "user", "reply", "working", "proposal", "delegate", "note", "skill", "offer", "todo", "sprout", "send", "routine", "coordination", "plan",
  "status", "memory", "forgot", "continued", "task-link", "post", "dm", "summary",
];

const counter = (prefix: string): (() => string) => {
  let n = 0;
  return () => `${prefix}-${++n}`;
};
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

it("boundLive hands back the same array while under its bound", () => {
  expect(boundLive(ITEMS, new Set())).toBe(ITEMS);
});
