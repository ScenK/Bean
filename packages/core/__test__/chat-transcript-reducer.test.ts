import { describe, expect, it } from "vitest";
import {
  AWAY_PREFIX, pdfAskAgain, reduceTranscript, SPROUT_UNKNOWN, THREAD_ITEMS_MAX, THREAD_LIVE_SLACK, TRIM_NOTICE,
  normalizeForSave, type CardEdit, type CardOutcome, type ChatItem, type QueuedMessage, type StatusRow, type TranscriptAction, type TranscriptEffect, type TranscriptState,
  type LiveUpdate, type PlanItem, type PlanUpdate, type UserItem,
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
  if (action.type !== "bean") expect(r.state.queue).toBe(state.queue);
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

describe("Bean turns", () => {
  const working: ChatItem = { kind: "working", id: "w", text: "Spinning up" };
  const reply: Extract<ChatItem, { kind: "reply" }> = { kind: "reply", id: "r1", text: "hello", target: "desktop:u1:reply" };
  const answer = (over: object = {}): TranscriptAction => ({ type: "bean", step: "reply", id: "s", working: "w", turn: "u1", owners: ["u1"], reply, ...over }) as TranscriptAction;

  it("queued messages stay out of the items and of what is saved, from Enter until they leave", () => {
    const empty: TranscriptState = { items: [hi], queue: [] };
    const message = (id: string, over: Partial<QueuedMessage> = {}): QueuedMessage => ({ id, text: `ask ${id}`, ...over });
    const add = (id: string, over?: Partial<QueuedMessage>): TranscriptAction => ({ type: "bean", step: "enqueueTyped", message: message(id, over) });
    const one = run(empty, add("a", { pdf: { name: "a.pdf", size: 1 } }));
    unchanged(one.state, add("a"));
    const two = run(one.state, add("b"));
    expect(two.state.queue.map((m) => m.id)).toEqual(["a", "b"]);
    expect(two.items).toBe(empty.items);
    expect(JSON.stringify(normalizeForSave(two.items as ChatItem[]))).not.toContain("ask a");

    const back = run(two.state, { type: "bean", step: "dequeue", ids: ["b"], unsent: ["a"] });
    expect(back.state.queue).toEqual([message("a", { pdf: { name: "a.pdf", size: 1 }, unsent: true })]);
    expect(back.items).toBe(empty.items);
    unchanged(back.state, { type: "bean", step: "dequeue", ids: ["b"], unsent: ["a"] });
    const cleared = run(two.state, { type: "bean", step: "clearQueue" });
    expect(cleared.state).toEqual(empty);
    unchanged(cleared.state, { type: "bean", step: "clearQueue" });
  });

  it("unpin takes the document off the waiting message and the row it shares, once", () => {
    const pdf = { name: "a.pdf", size: 1 };
    const state: TranscriptState = { items: [{ kind: "user", id: "a", text: "read", pdf }, { kind: "user", id: "z", text: "old", pdf }], queue: [{ id: "a", text: "read", pdf }] };
    const r = run(state, { type: "bean", step: "unpin", ids: ["a"] });
    expect(r.state).toEqual({ items: [{ kind: "user", id: "a", text: "read" }, state.items[1]], queue: [{ id: "a", text: "read" }] });
    unchanged(r.state, { type: "bean", step: "unpin", ids: ["a"] });
  });

  it("working adds the message and its bubble once; a shared row stops waiting instead", () => {
    const start: TranscriptAction = { type: "bean", step: "working", id: "w", text: "Spinning up", user: { kind: "user", id: "u2", text: "go" } };
    const r = run(stateOf(hi), start);
    expect(r.items).toEqual([hi, { kind: "user", id: "u2", text: "go" }, working]);
    unchanged(r.state, start);
    const row: ChatItem = { kind: "user", id: "u2", text: "go", targets: ["claude", "bean"], beanQueued: true };
    expect(run(stateOf(row), { type: "bean", step: "working", id: "w", text: "Spinning up", user: { id: "u2", pdf: { name: "a.pdf", size: 1 } } }).items)
      .toEqual([{ kind: "user", id: "u2", text: "go", targets: ["claude", "bean"], pdf: { name: "a.pdf", size: 1 } }, working]);
    // A row an agent's leg made first (#1886): Bean joins its recipients.
    expect(run(stateOf({ kind: "user", id: "u2", text: "go", to: "claude" }), { type: "bean", step: "working", id: "w", text: "Spinning up", user: { id: "u2" } }).items[0])
      .toMatchObject({ targets: ["bean", "claude"] });
  });

  it("progress renames the working bubble", () => {
    const action: TranscriptAction = { type: "bean", step: "progress", text: "🎨 Painting" };
    const r = run(stateOf(hi, working), action);
    expect(r.items).toEqual([hi, { ...working, text: "🎨 Painting" }]);
    unchanged(r.state, action);
    unchanged(stateOf(hi), action);
  });

  it("reply takes the bubble's place, with the gap marker and the summary after what it covers", () => {
    const action = answer({ marker: "[gap]", summary: { text: "S", covers: 1 } });
    const r = run(stateOf(hi, working, status("n")), action);
    expect(r.items).toEqual([{ ...hi, marker: "[gap]" }, { kind: "summary", id: "s", text: "S" }, status("n"), reply]);
    unchanged(r.state, action);
    const wordless = run(stateOf(hi, working), answer({ reply: undefined }));
    expect(wordless.items).toEqual([hi]);
    unchanged(wordless.state, answer({ reply: undefined }));
    expect(run(stateOf(hi), answer()).items).toEqual([hi, reply]); // never lost, even with no bubble to replace
  });

  it("summary settles the gathering row and opens the chat with the brief, never over a newer summary", () => {
    const action: TranscriptAction = { type: "bean", step: "summary", id: "s", row: { id: "g", text: "Brought context", tone: "done", details: ["B"] }, brief: "B" };
    const settled = status("g", "Brought context", { tone: "done", details: ["B"] });
    const r = run(stateOf(status("g", "Gathering…"), hi), action);
    expect(r.items).toEqual([{ kind: "summary", id: "s", text: "B" }, settled, hi]);
    unchanged(r.state, action);
    const rolled: ChatItem = { kind: "summary", id: "x", text: "rolled" };
    expect(run(stateOf(status("g", "Gathering…"), rolled), action).items).toEqual([settled, rolled]);
  });

  it("stop and failRetry leave one row each; Try again takes the row, and its turn unless agents have it", () => {
    const typed: ChatItem = { kind: "user", id: "u1", text: "hi", source: "typed" };
    const stop: TranscriptAction = { type: "bean", step: "stop", id: "e", turn: "u1", edit: true, actionsRan: false };
    const stopped = run(stateOf(typed), stop);
    expect(stopped.items).toEqual([typed, status("e", "Stopped by you.", { retry: { turn: "u1", edit: true } })]);
    unchanged(stopped.state, stop);

    const fail: TranscriptAction = { type: "bean", step: "failRetry", id: "e", working: "w", turn: "u1", failure: { reply: "down" }, doc: "a.pdf" };
    const failed = run(stateOf(typed, working), fail);
    expect(failed.items).toEqual([typed, status("e", "down", { tone: "error", retry: { turn: "u1", doc: "a.pdf" } })]);
    unchanged(failed.state, fail);

    const again: TranscriptAction = { type: "bean", step: "retry", id: "e", keepTurn: false };
    const gone = run(failed.state, again);
    expect(gone.items).toEqual([]);
    unchanged(gone.state, again);
    expect(run(failed.state, { ...again, keepTurn: true }).items).toEqual([typed]);
    unchanged(freeze({ items: [...failed.items, { kind: "user", id: "u9", text: "later" }], queue: [] }), again); // an older failure is never replayed
  });

  it("strand ends a shared row's wait for Bean, once", () => {
    const shared: ChatItem = { kind: "user", id: "u1", text: "hi", targets: ["claude", "bean"], beanQueued: true };
    const action: TranscriptAction = { type: "bean", step: "strand", turn: "u1", row: row("e", "no answer", { tone: "error", retry: { turn: "u1" } }) };
    const r = run(stateOf(shared), action);
    expect(r.items).toEqual([{ kind: "user", id: "u1", text: "hi", targets: ["claude", "bean"] }, status("e", "no answer", { tone: "error", retry: { turn: "u1" } })]);
    unchanged(r.state, action);
  });

  it("reaction keeps and takes back a pick", () => {
    const pick = (on: boolean, id = "r1"): TranscriptAction => ({ type: "bean", step: "reaction", id, name: "heart", on });
    const on = run(stateOf(hi, reply), pick(true));
    expect(on.items).toEqual([hi, { ...reply, reactions: ["heart"] }]);
    unchanged(on.state, pick(true));
    expect(run(on.state, pick(false)).items).toEqual([hi, reply]);
    unchanged(on.state, pick(true, "u1"));
  });
});

describe("confirm cards", () => {
  // Every card a `card` action moves: what a tap makes of it, how it settles, what Dismiss leaves.
  const of = (kind: ChatItem["kind"]): ChatItem => ({ ...ITEMS.find((it) => it.kind === kind && "state" in it && it.state === "pending")!, id: "k" }) as ChatItem;
  const cases: Array<[ChatItem["kind"], string, CardOutcome | undefined, string]> = [
    ["proposal", "confirmed", undefined, "cancelled"],
    ["offer", "starting", { kind: "offer", state: "started" }, "dismissed"],
    ["note", "saving", { kind: "note", state: "saved" }, "dismissed"],
    ["skill", "saving", { kind: "skill", state: "unknown" }, "dismissed"],
    ["send", "sending", { kind: "send", state: "sent" }, "dismissed"],
    ["routine", "sending", { kind: "routine", state: "saved" }, "dismissed"],
    ["coordination", "sending", { kind: "coordination", state: "failed", notice: "gone" }, "dismissed"],
    ["todo", "sending", { kind: "todo", state: "queued", jobId: "j", result: "Queued" }, "dismissed"],
  ];

  it("a claim takes the tap's edits and device along; offered again, it is nobody's (#1924)", () => {
    const claim: TranscriptAction = { type: "card", step: "claim", id: "k", actedBy: "ios", edits: { kind: "note", title: "T2", body: "B2" } };
    const held = run(stateOf(of("note")), claim);
    expect(held.items).toMatchObject([{ state: "saving", actedBy: "ios", note: { title: "T2", body: "B2" } }]);
    unchanged(held.state, { ...claim, actedBy: "mac" });
    const back = run(held.state, { type: "card", step: "retry", id: "k" }).items[0];
    expect(back).toMatchObject({ state: "pending", note: { title: "T2", body: "B2" } });
    expect((back as { actedBy?: string }).actedBy).toBeUndefined();
  });

  it("an offer that didn't start is offered again with why, until the next tap (#1945)", () => {
    const claim: TranscriptAction = { type: "card", step: "claim", id: "k", actedBy: "mac", edits: { kind: "offer", cli: "codex", projectPath: "/q", model: "m" } };
    const held = run(stateOf(of("offer")), claim);
    expect(held.items).toMatchObject([{ state: "starting", actedBy: "mac", offer: { cli: "codex", projectPath: "/q", model: "m" } }]);
    const back = run(held.state, { type: "card", step: "retry", id: "k", error: "No room" });
    expect(back.items).toMatchObject([{ state: "pending", actedBy: undefined, error: "No room" }]);
    expect(run(back.state, claim).items).toMatchObject([{ state: "starting", error: undefined }]);
  });

  it.each(cases)("%s: one claim, then it settles or is offered again; Dismiss only while it waits", (kind, claimedState, outcome, dismissed) => {
    const card = of(kind);
    const step = (s: "claim" | "retry" | "dismiss"): TranscriptAction => ({ type: "card", step: s, id: "k" });
    const held = run(stateOf(hi, card), step("claim"));
    expect(held.items).toEqual([hi, { ...card, state: claimedState }]);
    unchanged(held.state, step("claim"));
    unchanged(held.state, step("dismiss"));

    const gone = run(stateOf(card), step("dismiss"));
    expect(gone.items).toEqual([{ ...card, state: dismissed }]);
    unchanged(gone.state, step("dismiss"));
    unchanged(gone.state, step("claim"));
    unchanged(stateOf(card), step("retry"));

    if (!outcome) { unchanged(held.state, step("retry")); return; }
    expect(run(held.state, step("retry")).items).toEqual([hi, card]);
    const settle: TranscriptAction = { type: "card", step: "settle", id: "k", outcome };
    unchanged(stateOf(card), settle);
    const settled = run(held.state, settle);
    expect(settled.items).toEqual([hi, { ...card, ...outcome }]);
    unchanged(settled.state, settle);
    unchanged(settled.state, step("retry"));
  });

  it("propose adds a turn's cards once: a note offers the latest images, a new plan expires the waiting one", () => {
    const pictured: ChatItem = { kind: "user", id: "u0", text: "look", images: ["data:image/png;base64,AA"] };
    const plan = { ...of("plan"), id: "p0" } as ChatItem;
    const cards = [{ ...of("note"), id: "n", images: undefined }, { ...of("plan"), id: "p1" }] as ChatItem[];
    const action: TranscriptAction = { type: "card", step: "propose", cards };
    const r = run(stateOf(pictured, plan, hi), action);
    expect(r.items).toEqual([pictured, { ...plan, state: "expired" }, hi, { ...cards[0], images: ["data:image/png;base64,AA"] }, cards[1]]);
    unchanged(r.state, action);
    unchanged(r.state, { type: "card", step: "propose", cards: [] });
  });

  it("a queued todo can be claimed again, and goes back in line when that is refused", () => {
    const queued = { ...of("todo"), state: "queued", jobId: "j", result: "Queued" } as ChatItem;
    const held = run(stateOf(queued), { type: "card", step: "claim", id: "k" });
    expect(held.items).toEqual([{ ...queued, state: "running" }]);
    expect(run(held.state, { type: "card", step: "retry", id: "k" }).items).toEqual([queued]);
    const settle: TranscriptAction = { type: "card", step: "settle", id: "k", outcome: { kind: "todo", state: "running", jobId: "j", result: "Running" } };
    const running = run(held.state, settle);
    expect(running.items).toEqual([{ ...queued, state: "running", result: "Running" }]);
    unchanged(running.state, settle);
    unchanged(stateOf({ ...queued, state: "done" } as ChatItem), { type: "card", step: "retry", id: "k" }); // its end came first
  });

  it("a coordination card that changed meanwhile is offered again as its new version", () => {
    const card = of("coordination") as Extract<ChatItem, { kind: "coordination" }>;
    const changed = { id: "k2", card: { ...card.card, id: "c2" }, notice: "This changed" };
    const held = run(stateOf(card), { type: "card", step: "claim", id: "k" });
    expect(run(held.state, { type: "card", step: "retry", id: "k", changed }).items).toEqual([{ ...card, ...changed }]);
  });
});

describe("delegate runs", () => {
  type Delegate = Extract<ChatItem, { kind: "delegate" }>;
  const proposal = { projectPath: "/p", instruction: "check it", composedPrompt: "go" };
  const card = (state: Delegate["state"], over: Partial<Delegate> = {}): Delegate => ({ kind: "delegate", id: "d", proposal, state, tail: [], ...over });
  const lead: Extract<ChatItem, { kind: "reply" }> = { kind: "reply", id: "l", text: "Here you go:" };
  const event = (e: object, id = "n"): TranscriptAction => ({ type: "delegate", step: "event", id, event: { taskId: "t", ...e } }) as TranscriptAction;
  const running = card("running", { taskId: "t" });

  it("propose adds a waiting card once, after its lead when it has one", () => {
    const action: TranscriptAction = { type: "delegate", step: "propose", id: "d", proposal, lead };
    const r = run(stateOf(hi), action);
    expect(r.items).toEqual([hi, lead, card("pending")]);
    unchanged(r.state, action);
    expect(run(stateOf(), { type: "delegate", step: "propose", id: "d", proposal }).items).toEqual([card("pending")]);
  });

  it("starting commits what the run used, once; a refused start says why, only while it starts", () => {
    const start: TranscriptAction = { type: "delegate", step: "starting", id: "d", prompt: "edited", choice: { projectPath: "/q", cli: "codex", effort: "high" } };
    const r = run(stateOf(card("pending")), start);
    expect(r.items).toEqual([card("starting", { effort: "high", proposal: { ...proposal, projectPath: "/q", composedPrompt: "edited", cli: "codex" } })]);
    unchanged(r.state, start);
    expect(run(stateOf(card("pending")), { ...start, actedBy: "ios" }).items[0]).toMatchObject({ state: "starting", actedBy: "ios" });
    const fail: TranscriptAction = { type: "delegate", step: "startFailed", id: "d", error: "no CLI" };
    const failed = run(r.state, fail);
    expect(failed.items).toMatchObject([{ state: "failed", error: "no CLI" }]);
    unchanged(failed.state, fail);
    unchanged(failed.state, start);
    unchanged(stateOf(running), fail);
  });

  it("attachTaskId replays the events that beat it: a run already over loops back once", () => {
    const attach = (buffered: object[]): TranscriptAction =>
      ({ type: "delegate", step: "attachTaskId", id: "d", taskId: "t", instruction: "edited", buffered: buffered.map((e) => ({ taskId: "t", ...e })) }) as TranscriptAction;
    const plain = run(stateOf(card("starting")), attach([]));
    expect(plain.items).toEqual([card("running", { taskId: "t", proposal: { ...proposal, instruction: "edited" } })]);
    expect(plain.effects).toEqual([]);
    unchanged(plain.state, attach([]));
    const done = { type: "done", result: "fixed" };
    const fast = run(stateOf(card("starting")), attach([{ type: "output", line: "x" }, done, done]));
    expect(fast.items).toMatchObject([{ state: "done", tail: ["x"], result: "fixed" }]);
    expect(fast.effects).toMatchObject([{ type: "delegateLoopback", id: "d", taskId: "t", outcome: "done", instruction: "edited", send: { settledTask: "t" } }]);
    unchanged(fast.state, attach([done]));
    unchanged(fast.state, event(done));
    unchanged(stateOf(hi), attach([done]));
  });

  it.each([
    ["done", { type: "done", result: "fixed" }, { result: "fixed" }, "📦 Delegate finished"],
    ["failed", { type: "failed", message: "boom", final: "half" }, { error: "boom", final: "half" }, "📦 Delegate failed"],
    ["cancelled", { type: "cancelled" }, {}, "📦 Delegate stopped"],
  ] as const)("a %s event settles the card, saves and loops back exactly once", (state, e, patch, display) => {
    const r = run(stateOf(hi, running), event(e));
    expect(r.items).toEqual([hi, { ...running, state, ...patch }]);
    expect(r.effects).toEqual([{ type: "save", id: "d" }, {
      type: "delegateLoopback", id: "d", taskId: "t", outcome: state, instruction: "check it",
      send: { text: expect.stringContaining("check it"), display, source: "loopback", settledTask: "t" },
    }]);
    for (const again of [e, { type: "done", result: "other" }, { type: "output", line: "late" }]) unchanged(r.state, event(again));
  });

  it("output adds to the tail without effects; a start or an unknown task changes nothing", () => {
    const r = run(stateOf(running), event({ type: "output", line: "a" }));
    expect(r.items).toEqual([{ ...running, tail: ["a"] }]);
    expect(r.effects).toEqual([]);
    unchanged(r.state, event({ type: "started", projectPath: "/p", instruction: "check it" }));
    unchanged(r.state, event({ taskId: "other", type: "done", result: "" }));
  });

  it("a refused resume is saved and offered again (or says so for Bean's own follow-up), never looped back", () => {
    const refused = event({ type: "failed", message: "gone", resumeRefused: true });
    const r = run(stateOf({ ...running, continued: true }), refused);
    expect(r.items).toMatchObject([{ id: "d", state: "failed" }, { ...card("pending"), id: "n" }]);
    expect(r.effects).toEqual([{ type: "save", id: "d" }]);
    unchanged(r.state, refused);
    const own = run(stateOf({ ...running, continued: true, proposal: { ...proposal, continue: true, followUp: 1 } }), refused);
    expect(own.items[1]).toMatchObject({ kind: "status", id: "n" });
  });

  it("a continuation gets one card, from its push or from the reply, and the reply's place is last", () => {
    const pushed = event({ type: "started", projectPath: "/p", instruction: "check it", continued: proposal }, "d");
    const adopted = run(stateOf(hi), pushed);
    expect(adopted.items).toEqual([hi, { ...running, continued: true }]);
    unchanged(adopted.state, pushed);
    const answer = (buffered: object[] = []): TranscriptAction =>
      ({ type: "delegate", step: "continued", id: "d2", taskId: "t", proposal, buffered }) as TranscriptAction;
    unchanged(adopted.state, answer());
    const moved = run(stateOf({ ...running, continued: true }, lead), answer());
    expect(moved.items.map((it) => it.id)).toEqual(["l", "d"]);
    const over = run(stateOf(lead), answer([{ taskId: "t", type: "failed", message: "boom" }]));
    expect(over.items).toMatchObject([lead, { id: "d2", state: "failed", continued: true }]);
    expect(over.effects).toMatchObject([{ type: "delegateLoopback", id: "d2", taskId: "t", outcome: "failed" }]);
    unchanged(over.state, answer([{ taskId: "t", type: "failed", message: "boom" }]));
  });

  it("image fills in a generated picture once, only one the run named", () => {
    const load = (path: string): TranscriptAction => ({ type: "delegate", step: "image", taskId: "t", image: { path, dataUrl: "data:x" } });
    const r = run(stateOf(card("done", { taskId: "t", agentImages: ["/a.png"] })), load("/a.png"));
    expect(r.items).toMatchObject([{ images: [{ path: "/a.png", dataUrl: "data:x" }] }]);
    unchanged(r.state, load("/a.png"));
    unchanged(r.state, load("/b.png"));
  });

  it("retry adds a fresh card for the latest unfinished run, once; dismiss only while it waits", () => {
    const failed = card("failed", { taskId: "t", error: "boom", effort: "high" });
    const again: TranscriptAction = { type: "delegate", step: "retry", id: "d", card: "d2", lead };
    const r = run(stateOf(failed), again);
    expect(r.items).toEqual([failed, lead, { ...card("pending", { effort: "high" }), id: "d2" }]);
    unchanged(r.state, again);
    unchanged(r.state, { ...again, card: "d3" });
    unchanged(stateOf(card("done")), again);
    const dismiss: TranscriptAction = { type: "delegate", step: "dismiss", id: "d2" };
    const gone = run(r.state, dismiss);
    expect(gone.items[2]).toMatchObject({ state: "dismissed" });
    unchanged(gone.state, dismiss);
    unchanged(stateOf(running), { ...dismiss, id: "d" });
  });

  it("interrupted tells each cut-off run once, as a reply", () => {
    const action: TranscriptAction = { type: "delegate", step: "interrupted", id: "i", at: "2026-12-01T00:00:00.000Z", notices: [{ text: "full a", display: "a" }, { text: "full b", display: "b" }] };
    const r = run(stateOf(hi), action);
    expect(r.items.slice(1)).toEqual([
      { kind: "reply", id: "i", text: "full a", display: "a", at: action.at }, { kind: "reply", id: "i.1", text: "full b", display: "b", at: action.at },
    ]);
    unchanged(r.state, action);
    unchanged(r.state, { ...action, id: "i2", notices: [] });
  });
});

describe("sprout cards", () => {
  type Sprout = Extract<ChatItem, { kind: "sprout" }>;
  const plan = { routine: "digest", action: "run", actionLine: "Runs once", resultsTo: "this chat", paused: false, queuesNew: false } as const;
  const card = (state: Sprout["state"], over: Partial<Sprout> = {}): Sprout => ({ kind: "sprout", id: "s", plan, state, ...over });
  const step = (s: "claim" | "dismiss"): TranscriptAction => ({ type: "sprout", step: s, id: "s" });
  const end = (over: object = {}): TranscriptAction => ({ type: "sprout", step: "end", end: { jobId: "j", status: "ok", text: "all good", ...over } });

  it("propose adds a waiting card once; one claim or one dismiss takes it", () => {
    const propose: TranscriptAction = { type: "sprout", step: "propose", id: "s", plan };
    const r = run(stateOf(hi), propose);
    expect(r.items).toEqual([hi, card("pending")]);
    unchanged(r.state, propose);
    const claimed = run(r.state, step("claim"));
    expect(claimed.items).toEqual([hi, card("sending")]);
    unchanged(claimed.state, step("claim"));
    unchanged(claimed.state, step("dismiss"));
    const gone = run(r.state, step("dismiss"));
    expect(gone.items).toEqual([hi, card("dismissed")]);
    unchanged(gone.state, step("dismiss"));
    unchanged(gone.state, step("claim"));
    expect(run(r.state, { ...step("claim"), actedBy: "ios" } as TranscriptAction).items).toEqual([hi, card("sending", { actedBy: "ios" })]);
  });

  it("settle and hold answer a claimed card, never one that waits, runs as a job or is over", () => {
    const settle: TranscriptAction = { type: "sprout", step: "settle", id: "s", state: "done", result: "3 new", failed: true };
    const r = run(stateOf(card("sending")), settle);
    expect(r.items).toEqual([card("done", { result: "3 new", failed: true })]);
    unchanged(r.state, settle);
    expect(run(stateOf(card("sending")), { ...settle, state: "scheduled", failed: false }).items).toEqual([card("scheduled", { result: "3 new" })]);
    const held = { text: "Held", canForce: true };
    const hold: TranscriptAction = { type: "sprout", step: "hold", id: "s", held };
    const back = run(stateOf(card("sending", { actedBy: "ios" })), hold);
    expect(back.items).toEqual([card("pending", { plan: { ...plan, held } })]); // offered again: nobody's tap
    unchanged(back.state, hold);
    unchanged(back.state, settle);
    unchanged(stateOf(card("running", { jobId: "j" })), settle);
    unchanged(stateOf(card("running", { jobId: "j" })), hold);
  });

  it("admit keeps the job once; its end settles the card, saves and loops back exactly once", () => {
    const admit: TranscriptAction = { type: "sprout", step: "admit", id: "s", jobId: "j" };
    const r = run(stateOf(card("sending")), admit);
    expect(r.items).toEqual([card("running", { jobId: "j" })]);
    expect(r.effects).toEqual([{ type: "save", id: "s" }]);
    unchanged(r.state, admit);
    unchanged(r.state, end({ jobId: "other" }));
    const over = run(r.state, end({ open: { work: "w" } }));
    expect(over.items).toEqual([card("done", { jobId: "j", result: "Finished", open: { work: "w" } })]);
    expect(over.effects).toEqual([{ type: "save", id: "s" }, {
      type: "sproutLoopback", id: "s", jobId: "j", outcome: "ok", send: { text: expect.stringContaining("all good"), display: '🌱 Sprout "digest" — finished', source: "loopback" },
    }]);
    unchanged(over.state, end());
    unchanged(over.state, end({ status: "failed" }));
    unchanged(over.state, admit);
  });

  it("a queued todo's end settles it the same way", () => {
    const todo = { ...ITEMS.find((it) => it.kind === "todo")!, id: "k", state: "queued", jobId: "j" } as ChatItem;
    const r = run(stateOf(todo), end({ status: "failed" }));
    expect(r.items).toMatchObject([{ id: "k", state: "done", result: "Failed" }]);
    expect(r.effects).toMatchObject([{ type: "save" }, { type: "sproutLoopback", id: "k", jobId: "j", outcome: "failed" }]);
    unchanged(r.state, end());
  });

  it("reconcileRestored settles restored cards by their record, loops each ended run back once, and leaves newer cards alone", () => {
    const at = (id: string): Sprout => card("running", { id, jobId: `j-${id}` });
    const action: TranscriptAction = {
      type: "sprout", step: "reconcileRestored", ids: new Set(["a", "b", "c", "d"]),
      outcomes: [{ jobId: "j-a", status: "ok", text: "one" }, { jobId: "j-b" }, { jobId: "j-d", status: "failed", text: "two" }],
    };
    const r = run(stateOf(at("a"), at("b"), at("c"), at("d"), at("new")), action);
    expect(r.items).toEqual([
      { ...at("a"), state: "done", result: "Finished" }, at("b"), { ...at("c"), state: "done", result: SPROUT_UNKNOWN }, { ...at("d"), state: "done", result: "Failed" }, at("new"),
    ]);
    expect(r.effects).toMatchObject([
      { type: "save", id: "a" }, { type: "sproutLoopback", id: "a", jobId: "j-a", outcome: "ok" }, { type: "sproutLoopback", id: "d", jobId: "j-d", outcome: "failed" },
    ]);
    unchanged(r.state, action);
    unchanged(stateOf(hi), action);
  });
});

describe("live sessions", () => {
  type Reply = Extract<ChatItem, { kind: "reply" }>;
  const at = "2026-12-01T00:00:00.000Z";
  const s1 = { sessionId: "s1", agent: "claude" } as const;
  const stamp = { session: "cli-1", project: "/p" };
  const ask = (over: Partial<UserItem> = {}): UserItem => ({ kind: "user", id: "a", text: "go", to: "claude", pending: { claude: "k" }, ...over });
  const fan = (over: Partial<UserItem> = {}): UserItem => ({ kind: "user", id: "f", text: "go", targets: ["claude", "codex"], pending: { claude: "k", codex: "x" }, ...over });
  const bubble = (over: Partial<Reply> = {}): Reply => ({ kind: "reply", id: "b", text: "", agent: "claude", session: "s1", tail: [], streaming: true, at, ...over });
  const stream = (event: Exclude<LiveUpdate, { type: "turn" | "ended" | "consumed" }>, id = "b"): TranscriptAction => ({ type: "live", step: "streamEvent", id, at, event });
  const turn = (over: object = {}, id = "b"): TranscriptAction =>
    ({ type: "live", step: "turnCommit", id, at, event: { ...s1, type: "turn", result: "done", key: "live:s1:1", ...over } });

  it("appendUserTargets adds a message once", () => {
    const action: TranscriptAction = { type: "live", step: "appendUserTargets", row: fan() };
    const r = run(stateOf(hi), action);
    expect(r.items).toEqual([hi, fan()]);
    unchanged(r.state, action);
  });

  it("pending marks a row as waiting for a session, stamped once that is known; released takes marks off by session or by row", () => {
    const action: TranscriptAction = { type: "live", step: "pending", row: "f", agent: "claude", key: "k2", stamp };
    const r = run(stateOf(hi, fan()), action);
    expect(r.items).toEqual([hi, fan({ pending: { claude: "k2", codex: "x" }, lives: { claude: stamp } })]);
    unchanged(r.state, action);
    unchanged(r.state, { ...action, row: "gone" });
    unchanged(r.state, { type: "live", step: "released", agent: "claude", key: "k" }); // an older session's
    const byKey = run(r.state, { type: "live", step: "released", agent: "claude", key: "k2" });
    expect(byKey.items).toEqual([hi, fan({ pending: { codex: "x" }, lives: { claude: stamp } })]);
    const byRow: TranscriptAction = { type: "live", step: "released", agent: "claude", row: "a" };
    const other = ask({ id: "a2" });
    const one = run(stateOf(ask(), other), byRow);
    expect(one.items[0]).not.toHaveProperty("pending");
    expect(one.items[1]).toEqual(other);
    unchanged(one.state, byRow);
  });

  it("handBack takes the messages no agent accepted out, once", () => {
    const action: TranscriptAction = { type: "live", step: "handBack", ids: ["a", "f"] };
    const r = run(stateOf(hi, ask(), fan()), action);
    expect(r.items).toEqual([hi]);
    unchanged(r.state, action);
  });

  it("stamp records the confirmed session on its own rows, once", () => {
    const action: TranscriptAction = { type: "live", step: "stamp", rows: ["a", "f"], agent: "claude", stamp };
    const r = run(stateOf(ask(), fan(), ask({ id: "z" })), action);
    expect(r.items).toEqual([ask({ live: stamp }), fan({ lives: { claude: stamp } }), ask({ id: "z" })]);
    unchanged(r.state, action);
  });

  it("handedOver lands under the message that opened the session, or last without it", () => {
    const action: TranscriptAction = { type: "live", step: "handedOver", row: row("h"), after: "a" };
    const r = run(stateOf(ask(), hi), action);
    expect(r.items).toEqual([ask(), status("h"), hi]);
    unchanged(r.state, action);
    expect(run(stateOf(hi), action).items).toEqual([hi, status("h")]);
  });

  it("delivered opens the bubble only while its message waits; relay needs no message; neither opens a second", () => {
    const delivered: TranscriptAction = { type: "live", step: "delivered", id: "b", at, session: "s1", agent: "claude", row: "a" };
    const r = run(stateOf(ask()), delivered);
    expect(r.items).toEqual([ask(), bubble()]);
    unchanged(r.state, delivered);
    unchanged(stateOf(ask({ pending: undefined })), delivered); // picked up before the answer came
    unchanged(stateOf(ask({ pending: { codex: "x" } })), delivered);
    const relay: TranscriptAction = { type: "live", step: "relay", id: "b", at, session: "s1", agent: "claude" };
    const passed = run(stateOf(hi), relay);
    expect(passed.items).toEqual([hi, bubble()]);
    unchanged(passed.state, relay);
    unchanged(passed.state, { ...relay, id: "b2" });
  });

  it("consumed clears the session's oldest waiting rows and moves its bubble below them", () => {
    const action: TranscriptAction = { type: "live", step: "consumed", id: "b2", at, session: "s1", key: "k", agent: "claude", count: 1 };
    const r = run(stateOf(bubble(), ask(), ask({ id: "a2" })), action);
    const { pending: _p, ...read } = ask();
    expect(r.items).toEqual([read, ask({ id: "a2" }), bubble({ id: "b2" })]); // the empty bubble above goes
    expect(run(stateOf(bubble({ display: "hm" }), ask()), action).items).toEqual([bubble({ display: "hm", streaming: false }), read, bubble({ id: "b2" })]);
    unchanged(r.state, { ...action, key: "older" });
    unchanged(r.state, { ...action, count: 0 });
    unchanged(run(stateOf(ask()), action).state, action);
  });

  it("streamEvent opens one bubble and fills it: prose, then tool steps", () => {
    const started = stream({ ...s1, type: "started", projectPath: "/p", handedOver: 0 });
    let r = run(stateOf(ask()), started);
    expect(r.items).toEqual([ask(), bubble()]);
    unchanged(r.state, started);
    unchanged(r.state, { ...started, id: "b9" } as TranscriptAction);
    r = run(r.state, stream({ ...s1, type: "text", text: "one" }, "n1"));
    r = run(r.state, stream({ ...s1, type: "text", text: "two" }, "n2"));
    r = run(r.state, stream({ ...s1, type: "output", line: "prose · ▸ Read a · ▸ Edit b" }, "n3"));
    expect(r.items).toEqual([ask(), bubble({ display: "one\n\ntwo", tail: ["▸ Read a", "▸ Edit b"], stepCount: 2 })]);
    unchanged(r.state, stream({ ...s1, type: "output", line: "prose only" }, "n4"));
    unchanged(r.state, stream({ ...s1, type: "turn-start" }, "n4"));
    unchanged(r.state, stream({ ...s1, type: "session", receipt: { sessionId: "cli-1", agent: "claude", label: "l" } }, "n4"));
    // Another session's output never lands in this bubble.
    expect(run(r.state, stream({ sessionId: "s2", agent: "codex", type: "text", text: "hey" }, "n5")).items).toHaveLength(3);
  });

  it("turnCommit lands the reply once; cursor then records what the agent was handed; a loaded image is added once", () => {
    const land = turn({ durationMs: 1200, images: ["/g/a.png"] }, "n");
    const r = run(stateOf(hi, ask({ pending: undefined }), bubble({ display: "done" })), land);
    const reply = bubble({ text: "done", display: "done", footer: "— turn done (1.2s)", streaming: false, turnKey: "live:s1:1", agentImages: ["/g/a.png"] });
    expect(r.items[2]).toEqual(reply);
    unchanged(r.state, land); // a replay never becomes a second reply
    const cursor: TranscriptAction = { type: "live", step: "cursor", session: "s1", agent: "claude", ids: ["u1"], cli: "cli-1" };
    const moved = run(r.state, cursor);
    expect(moved.items[2]).toEqual({ ...reply, cursor: { session: "cli-1", anchor: "b" } });
    unchanged(moved.state, cursor);
    unchanged(moved.state, { ...cursor, session: "gone" });
    const image: TranscriptAction = { type: "live", step: "image", id: "b", image: { path: "/g/a.png", dataUrl: "data:," } };
    const shown = run(moved.state, image);
    expect(shown.items[2]).toMatchObject({ images: [{ path: "/g/a.png", dataUrl: "data:," }] });
    unchanged(shown.state, image);
    unchanged(shown.state, { ...image, image: { path: "/g/other.png", dataUrl: "data:," } });
    // Its bubble gone: the reply still lands. A failed or stopped turn says so.
    expect(run(stateOf(hi), turn({ failed: "boom" })).items[1]).toMatchObject({ id: "b", text: "done", footer: "— turn failed: boom", streaming: false });
    expect(run(stateOf(bubble()), turn({ interrupted: true }, "n")).items[0]).toMatchObject({ footer: "— turn interrupted" });
  });

  it("ended closes the session's bubble and frees its Continue live, once, and no one else's", () => {
    const receipt = { sessionId: "cli-1", agent: "claude", label: "l" } as const;
    const other = bubble({ id: "o", session: "s2", agent: "codex" });
    const action: TranscriptAction = { type: "live", step: "ended", event: { ...s1, type: "ended", reason: "stopped" } };
    const r = run(stateOf(bubble(), other, status("e", "ended", { receipt, exiting: "s1" })), action);
    expect(r.items).toEqual([bubble({ streaming: false, footer: "— turn interrupted" }), other, status("e", "ended", { receipt })]);
    unchanged(r.state, action);
  });

  it("a refused leg leaves the row to its siblings with one Retry; an accepted one rejoins it", () => {
    const refused: TranscriptAction = {
      type: "live", step: "legRefused", row: "f", agent: "codex", bean: false, all: false, note: row("n", "no", { deliveryRetry: { rowId: "f", agent: "codex" } }),
    };
    const r = run(stateOf(fan({ lives: { claude: stamp } })), refused);
    const { targets: _t, ...left } = fan({ to: "claude", live: stamp, pending: { claude: "k" } });
    expect(r.items).toEqual([left, status("n", "no", { deliveryRetry: { rowId: "f", agent: "codex" } })]);
    unchanged(r.state, refused);
    const retry: TranscriptAction = { type: "live", step: "legRetry", id: "n" };
    const retried = run(r.state, retry);
    expect(retried.items[1]).toEqual(status("n", "no"));
    unchanged(retried.state, retry);
    const accepted: TranscriptAction = { type: "live", step: "legAccepted", row: "f", agent: "codex", bean: false, stamp: { session: "cx", project: "/p" } };
    const back = run(retried.state, accepted);
    expect(back.items[0]).toEqual(fan({ pending: { claude: "k" }, lives: { claude: stamp, codex: { session: "cx", project: "/p" } } }));
    unchanged(back.state, accepted);
    // Bean stays on a mixed row.
    const mixed = run(stateOf(fan({ targets: ["bean", "codex"] })), { ...refused, bean: true });
    expect(mixed.items[0]).toEqual({ kind: "user", id: "f", text: "go", pending: { claude: "k" } });
  });

  it("a row every agent refused goes, with its Retries; an unknown delivery only stops waiting", () => {
    const older = status("n0", "no", { deliveryRetry: { rowId: "f", agent: "claude" } });
    const all: TranscriptAction = { type: "live", step: "legRefused", row: "f", agent: "codex", bean: false, all: true, note: row("n") };
    const r = run(stateOf(hi, fan(), older), all);
    expect(r.items).toEqual([hi, status("n0", "no"), status("n")]);
    unchanged(r.state, all);
    const unknown: TranscriptAction = { type: "live", step: "legUnknown", row: "f", agent: "codex", note: row("n") };
    const lost = run(stateOf(fan()), unknown);
    expect(lost.items).toEqual([fan({ pending: { claude: "k" } }), status("n")]);
    unchanged(lost.state, unknown);
  });
});

describe("plans", () => {
  const plan: PlanItem["plan"] = { projectPath: "/p", steps: [{ kind: "delegate", id: "one", cli: "claude", instruction: "do" }, { kind: "command", id: "two", command: "ls" }] };
  const card = (state: PlanItem["state"], over: Partial<PlanItem> = {}): PlanItem => ({ kind: "plan", id: "p", plan, state, ...over });
  const push = (over: Partial<PlanUpdate> = {}): PlanUpdate => ({
    planId: "g1", generation: 2, state: "running", stepIndex: 0, steps: [{ id: "one", status: "running", rounds: 0 }, { id: "two", status: "pending", rounds: 0 }], cause: "system", ...over,
  });
  const runOf = ({ planId: _p, command: _c, ...r }: PlanUpdate): PlanItem["run"] => r;
  const event = (e: PlanUpdate, ...rows: ChatItem[]): TranscriptAction => ({ type: "plan", step: "stateEvent", id: "p", event: e, rows });
  const starting: TranscriptAction = { type: "plan", step: "starting", id: "p" };
  const started: TranscriptAction = { type: "plan", step: "started", id: "p", planId: "g1" };

  it("a proposed plan replaces the one still waiting (card propose)", () => {
    const again: TranscriptAction = { type: "card", step: "propose", cards: [{ ...card("pending"), id: "p2" }] };
    const r = run(stateOf(card("pending")), again);
    expect(r.items).toEqual([card("expired"), { ...card("pending"), id: "p2" }]);
    unchanged(r.state, again);
  });

  it("starts once; a refusal offers it again with why; cancel only while it waits", () => {
    const r = run(stateOf(card("pending", { error: "old" })), starting);
    expect(r.items).toEqual([card("starting")]);
    unchanged(r.state, starting);
    unchanged(r.state, { type: "plan", step: "cancel", id: "p" });
    const error: TranscriptAction = { type: "plan", step: "error", id: "p", error: "busy" };
    const back = run(r.state, error);
    expect(back.items).toEqual([card("pending", { error: "busy" })]);
    unchanged(back.state, error);
    const gone = run(back.state, { type: "plan", step: "cancel", id: "p" });
    expect(gone.items).toEqual([card("cancelled", { error: "busy" })]);
    unchanged(gone.state, { type: "plan", step: "cancel", id: "p" });
    unchanged(gone.state, starting);
    const ok = run(r.state, started);
    expect(ok.items).toEqual([card("started", { planId: "g1" })]);
    unchanged(ok.state, started);
    unchanged(ok.state, error);
    unchanged(ok.state, { ...starting, id: "nope" });
  });

  it("a push that beats Start's answer claims the card; a replay or an older generation changes nothing", () => {
    const r = run(stateOf(card("starting")), event(push(), status("n")));
    expect(r.items).toEqual([card("started", { planId: "g1", run: runOf(push()) }), status("n")]);
    unchanged(r.state, started);
    unchanged(r.state, event(push(), status("n2")));
    unchanged(r.state, event(push({ generation: 1, state: "paused" })));
    unchanged(r.state, event(push({ planId: "other", generation: 9 })));
    const command = { stepId: "two", exitCode: 0, tail: "ok" };
    const done = run(r.state, event(push({ generation: 3, state: "checkpoint", stepIndex: 1, command })));
    expect(done.items[0]).toEqual(card("started", { planId: "g1", run: runOf(push({ generation: 3, state: "checkpoint", stepIndex: 1 })) }));
  });

  it("a plan that goes on under a new id keeps its card, and shows the agents its steps have now", () => {
    const next = push({ planId: "g2", generation: 3, replaces: "g1", reassigned: [{ stepId: "one", from: "claude", cli: "codex" }] });
    const r = run(stateOf(card("started", { planId: "g1", run: runOf(push({ state: "expired", continuable: true })) })), event(next));
    expect(r.items).toEqual([card("started", { planId: "g2", plan: { ...plan, steps: [{ ...plan.steps[0]!, cli: "codex" } as typeof plan.steps[0], plan.steps[1]!] }, run: runOf(next) })]);
    unchanged(r.state, event(push({ generation: 9 }))); // the plan it moved on from
  });

  it("gone interrupts a plan still on and keeps an ended one's outcome, once, never the plan that replaced it", () => {
    const gone: TranscriptAction = { type: "plan", step: "gone", id: "p", planId: "g1", error: "lost" };
    const on = run(stateOf(card("started", { planId: "g1", run: runOf(push()) })), gone);
    expect(on.items).toEqual([card("started", { ranAs: "g1", error: "lost", run: { ...runOf(push())!, state: "interrupted" } })]);
    unchanged(on.state, gone);
    expect(run(stateOf(card("started", { planId: "g1" })), gone).items).toEqual([card("started", { ranAs: "g1" })]);
    const over = runOf(push({ state: "done", stepIndex: null }));
    expect(run(stateOf(card("started", { planId: "g1", run: over })), gone).items).toEqual([card("started", { ranAs: "g1", run: over })]);
    unchanged(stateOf(card("started", { planId: "g2", run: over })), gone);
  });

  it("graduate records the sprout it was saved as, once", () => {
    const action: TranscriptAction = { type: "plan", step: "graduate", id: "p", name: "nightly" };
    const r = run(stateOf(card("started", { planId: "g1" })), action);
    expect(r.items).toEqual([card("started", { planId: "g1", sprout: "nightly" })]);
    unchanged(r.state, action);
  });
});

it("a card edit changes only a waiting card of its kind", () => {
  const state = { items: [{ kind: "note" as const, id: "n", note: { title: "t", body: "b" }, state: "pending" as const }, { kind: "note" as const, id: "s", note: { title: "t", body: "b" }, state: "saved" as const }], queue: [] };
  const edit = (id: string, edits: CardEdit) => reduceTranscript(state, { type: "card", step: "edit", id, edits }).state;
  expect(edit("n", { kind: "note", title: "T", body: "B" }).items[0]).toMatchObject({ note: { title: "T", body: "B" }, state: "pending" });
  expect(edit("s", { kind: "note", title: "T", body: "B" })).toBe(state);
  expect(edit("n", { kind: "send", pick: "x" })).toBe(state);
});
