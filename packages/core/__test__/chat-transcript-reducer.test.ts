import { describe, expect, it } from "vitest";
import {
  AWAY_PREFIX, pdfAskAgain, reduceTranscript, THREAD_ITEMS_MAX, THREAD_LIVE_SLACK, TRIM_NOTICE,
  type ChatItem, type StatusRow, type TranscriptAction, type TranscriptEffect, type TranscriptState,
} from "../src/chat-transcript.js";
import { ITEMS } from "./fixtures/chat-transcript-items.js";

const freeze = <T>(v: T): T => {
  if (typeof v === "object" && v !== null && !Object.isFrozen(v)) { Object.freeze(v); Object.values(v).forEach(freeze); }
  return v;
};
const stateOf = (...items: ChatItem[]): TranscriptState => freeze({ items: structuredClone(items), queue: [{ id: "q1", text: "queued" }] });

/** Runs `action` twice on a frozen state (same answer both times) and hands back what changed. */
const run = (state: TranscriptState, action: TranscriptAction): { state: TranscriptState; items: readonly ChatItem[]; effects: readonly TranscriptEffect[] } => {
  freeze(state);
  const r = reduceTranscript(state, freeze(action));
  expect(reduceTranscript(state, action)).toEqual(r);
  expect(r.state.queue).toBe(state.queue);
  return { state: r.state, items: r.state.items, effects: r.effects ?? [] };
};
const unchanged = (state: TranscriptState, action: TranscriptAction): void => {
  const r = reduceTranscript(freeze(state), freeze(action));
  expect(r.state).toBe(state);
  expect(r.effects).toBeUndefined();
};

const hi: ChatItem = { kind: "user", id: "u1", text: "hi" };
const row = (id: string, text = "note", extra: Partial<StatusRow> = {}): StatusRow => ({ id, text, tone: "info", ...extra });
const status = (id: string, text = "note", extra: Partial<StatusRow> = {}): ChatItem => ({ kind: "status", ...row(id, text, extra) });
const pending: ChatItem = { kind: "skill", id: "k1", skill: { name: "k", body: "b" }, state: "pending" };
const pointer: ChatItem = { kind: "continued", id: "c1", surface: "discord", conversationId: "t1", title: "Fix" };

describe("base", () => {
  it("restore goes before what the chat already shows, once, and asks for its document again", () => {
    const saved: ChatItem[] = [{ kind: "user", id: "r1", text: "read\n[PDF attached: a.pdf]" }];
    const action: TranscriptAction = { type: "restore", id: "ask", items: saved };
    const r = run(stateOf(hi), action);
    expect(r.items).toEqual([...saved, status("ask", pdfAskAgain("a.pdf")), hi]);
    expect(r.effects).toEqual([]);
    unchanged(r.state, action);
    unchanged(stateOf(hi), { type: "restore", id: "ask", items: [] });
  });

  it("restore takes every item kind as it is", () => {
    expect(run(stateOf(), { type: "restore", id: "ask", items: ITEMS }).items.slice(0, ITEMS.length)).toEqual(ITEMS);
  });

  it("appendSystem adds a row once; clearTransient takes it out once", () => {
    const add: TranscriptAction = { type: "appendSystem", row: row("s1", "gone", { tone: "error", details: ["why"] }) };
    const r = run(stateOf(hi), add);
    expect(r.items).toEqual([hi, { kind: "status", id: "s1", text: "gone", tone: "error", details: ["why"] }]);
    unchanged(r.state, add);
    const cleared = run(r.state, { type: "clearTransient", id: "s1" });
    expect(cleared.items).toEqual([hi]);
    unchanged(cleared.state, { type: "clearTransient", id: "s1" });
  });

  it("trim drops the oldest past the slack, never an undrained post or an unacked turn", () => {
    const many = Array.from({ length: THREAD_ITEMS_MAX + THREAD_LIVE_SLACK }, (_, i): ChatItem => ({ kind: "user", id: `m${i}`, text: "x" }));
    const post: ChatItem = { kind: "post", id: "p", postId: "post-1", sprout: "s", at: "2026-12-01T00:00:00.000Z", text: "b" };
    const action: TranscriptAction = { type: "trim", undrained: new Set(["post-1"]), unacked: new Set(["m1"]) };
    const r = run(stateOf(post, ...many), action);
    expect(r.items).toHaveLength(THREAD_ITEMS_MAX);
    expect(r.items.slice(0, 3)).toEqual([status("trim-notice", TRIM_NOTICE), post, many[1]]);
    unchanged(r.state, action);
  });
});

describe("receipts", () => {
  const saved = [{ id: "m1", text: "likes tea" }];
  const memory = (state: "saved" | "undoing" | "undone"): ChatItem => ({ kind: "memory", id: "a", saved, state });

  it("a memory's Undo asks for one delete, then settles or comes back with the reason", () => {
    const added = run(stateOf(), { type: "memory", step: "saved", id: "a", saved });
    expect(added.items).toEqual([memory("saved")]);
    unchanged(added.state, { type: "memory", step: "saved", id: "a", saved });
    unchanged(added.state, { type: "memory", step: "undone", id: "a" });
    const undoing = run(added.state, { type: "memory", step: "undo", id: "a" });
    expect(undoing.items).toEqual([memory("undoing")]);
    expect(undoing.effects).toEqual([{ type: "deleteMemories", id: "a", saved }]);
    unchanged(undoing.state, { type: "memory", step: "undo", id: "a" });
    const failed: TranscriptAction = { type: "memory", step: "undoFailed", id: "a", row: row("e", "Couldn't undo: x", { tone: "error" }) };
    const back = run(undoing.state, failed);
    expect(back.items).toEqual([memory("saved"), status("e", "Couldn't undo: x", { tone: "error" })]);
    unchanged(back.state, failed);
    const undone = run(undoing.state, { type: "memory", step: "undone", id: "a" });
    expect(undone.items).toEqual([memory("undone")]);
    unchanged(undone.state, { type: "memory", step: "undo", id: "a" });
    unchanged(undone.state, { type: "memory", step: "undone", id: "a" });
  });

  it("a forgotten fact gets one receipt holding its row, after what's already there", () => {
    const fact = { id: "m2", text: "uses zed", createdAt: "2026-07-01T00:00:00.000Z" };
    const action: TranscriptAction = { type: "forgot", step: "saved", id: "f", row: fact };
    const r = run(stateOf(hi), action);
    expect(r.items).toEqual([hi, { kind: "forgot", id: "f", text: "uses zed", row: fact, state: "saved" }]);
    expect(r.effects).toEqual([]);
    unchanged(r.state, action);
    const undoing = run(r.state, { type: "forgot", step: "undo", id: "f" });
    unchanged(undoing.state, action); // a repeat never resets a receipt that moved on
  });

  it("a forget's Undo asks for one re-append of its row, and may be tried again after an error", () => {
    const fact = { id: "m2", text: "uses zed", createdAt: "2026-07-01T00:00:00.000Z" };
    const forgot = (state: "saved" | "undoing" | "restored" | "error", error?: string): ChatItem => ({ kind: "forgot", id: "f", text: "uses zed", row: fact, state, error });
    const undo: TranscriptAction = { type: "forgot", step: "undo", id: "f" };
    const undoing = run(stateOf(forgot("saved")), undo);
    expect(undoing.items).toEqual([forgot("undoing")]);
    expect(undoing.effects).toEqual([{ type: "restoreMemory", id: "f", row: fact }]);
    unchanged(undoing.state, undo);
    const failed = run(undoing.state, { type: "forgot", step: "undoFailed", id: "f", error: "busy" });
    expect(failed.items).toEqual([forgot("error", "busy")]);
    unchanged(failed.state, { type: "forgot", step: "restored", id: "f" });
    expect(run(failed.state, undo).items).toEqual([forgot("undoing")]);
    const restored = run(undoing.state, { type: "forgot", step: "restored", id: "f" });
    expect(restored.items).toEqual([forgot("restored")]);
    unchanged(restored.state, undo);
    unchanged(stateOf({ kind: "forgot", id: "f", text: "uses zed", state: "kept" }), undo); // restored without its row
  });
});

describe("Home and linked threads", () => {
  it("homePosts appends each post once, ids counted from the action's, and saves", () => {
    const posts = ["p1", "p2"].map((id) => ({ id, sprout: "digest", body: id, createdAt: "2026-12-01T00:00:00.000Z" }));
    const r = run(stateOf(hi), { type: "homePosts", id: "h", posts });
    expect(r.items.slice(1)).toMatchObject([{ id: "h", postId: "p1", batch: "batch-p1" }, { id: "h.1", postId: "p2", batch: "batch-p1" }]);
    expect(r.effects).toEqual([{ type: "save", id: "h" }]);
    unchanged(r.state, { type: "homePosts", id: "h2", posts });
  });

  const rows = [1, 2].map((seq) => ({ seq, via: "discord" as const, row: { role: "user" as const, text: `m${seq}` } }));

  it("mainPull adds each DM row once", () => {
    const r = run(stateOf(hi), { type: "mainPull", id: "d", pull: { rows, trimmed: false } });
    expect(r.items.slice(1)).toMatchObject([{ kind: "dm", id: "d", seq: 1 }, { kind: "dm", id: "d.1", seq: 2 }]);
    expect(r.items[1]).not.toHaveProperty("gen");
    expect(r.effects).toEqual([{ type: "save", id: "d" }]);
    unchanged(r.state, { type: "mainPull", id: "d2", pull: { rows, trimmed: false } });
  });

  it("boundPull dedupes by generation, counts what came while away, and a reset shows the trim notice", () => {
    const pull = (id: string, over: object = {}): TranscriptAction => ({ type: "boundPull", id, pull: { rows, trimmed: false }, gen: "g1", reset: false, ...over }) as TranscriptAction;
    const r = run(stateOf(hi), pull("b", { awayId: "away" }));
    expect(r.items).toMatchObject([hi, status("away", `${AWAY_PREFIX}2`), { id: "b", gen: "g1" }, { id: "b.1", gen: "g1" }]);
    expect(r.effects).toEqual([{ type: "save", id: "b" }]);
    unchanged(r.state, pull("b2", { awayId: "away" }));
    const reset = run(r.state, pull("b3", { gen: "g1~x", reset: true }));
    expect(reset.items[0]).toEqual(status("trim-notice", TRIM_NOTICE));
    expect(reset.items).toHaveLength(7);
  });

  it("bindingEnded leaves the thread's context and the reason, once", () => {
    const action: TranscriptAction = { type: "bindingEnded", id: "x", end: { summary: "ctx", reason: "unlinked", title: "" }, fallbackTitle: "Desk" };
    const r = run(stateOf(hi), action);
    expect(r.items).toEqual([hi, { kind: "summary", id: "x", text: "ctx" }, status("x.1", "Unlinked from #Desk")]);
    expect(r.effects).toEqual([{ type: "save", id: "x" }]);
    unchanged(r.state, action);
  });

  it("taskLink adds its pointer once and saves", () => {
    const action: TranscriptAction = { type: "taskLink", id: "l", threadId: "t", title: "Task" };
    const r = run(stateOf(hi), action);
    expect(r.items).toEqual([hi, { kind: "task-link", id: "l", threadId: "t", title: "Task" }]);
    expect(r.effects).toEqual([{ type: "save", id: "l" }]);
    unchanged(r.state, action);
  });
});

describe("continued in Discord", () => {
  it("moved expires waiting cards and ends in the note, the partial warning and the pointer, once", () => {
    const action: TranscriptAction = { type: "continued", step: "moved", id: "c", threadId: "t1", title: "Fix", partial: true, note: row("n", "Claude moved to Discord.") };
    const r = run(stateOf(hi, pending), action);
    expect(r.items).toMatchObject([hi, { id: "k1", state: "expired" }, { id: "n" }, { id: "c", tone: "error" }, { ...pointer, id: "c.1" }]);
    expect(r.effects).toEqual([{ type: "save", id: "c" }]);
    unchanged(r.state, action);
  });

  it("a link's outcome takes the place of the row it retries", () => {
    const action: TranscriptAction = { type: "continued", step: "link", row: row("new", "Linked", { link: { action: "open", conversationId: "t1" } }), replace: "old" };
    const r = run(stateOf(status("old"), hi), action);
    expect(r.items).toEqual([hi, status("new", "Linked", { link: { action: "open", conversationId: "t1" } })]);
    expect(r.effects).toEqual([{ type: "save", id: "new" }]);
    unchanged(r.state, action);
  });

  it("reconnected drops the pointer and adds the thread's session unless the chat has it", () => {
    const session = row("s", "Claude session", { receipt: { sessionId: "abc", agent: "claude", label: "l" } });
    const action: TranscriptAction = { type: "continued", step: "reconnected", session };
    const r = run(stateOf(hi, pointer), action);
    expect(r.items).toEqual([hi, { kind: "status", ...session }]);
    unchanged(r.state, action);
    const held: ChatItem = { kind: "status", ...session, id: "s0" };
    expect(run(stateOf(held, pointer), action).items).toEqual([held]);
    expect(run(stateOf(hi, pointer), { type: "continued", step: "reconnected" }).items).toEqual([hi]);
  });
});
