import { describe, expect, it } from "vitest";
import {
  addDelegateProposal, adoptContinued, applyDelegateEventToItems, attachDelegateTaskId, commitDelegateStart, continuedDelegateItems, grantCardAfter, hasActiveDelegates, hasPendingCard,
  failedTurnRow, markDelegateStarting, placeContinued, retryRow, stoppedTurnRow, runAgainCardId, runAgainItems,
} from "../src/renderer/components/chat/ChatSession.js";
import { COMPLETION_UNCONFIRMED } from "@bean/core";
import { delegateOutcomeTurn } from "@bean/core/prompt";
import { insertDroppedPath, type ChatItem } from "../src/renderer/shared/chat-types.js";
import { modelHistory } from "../src/renderer/components/chat/agent-mode.js";
import { normalizeForSave } from "../src/renderer/components/chat/chat-thread.js";
import type { DelegateEvent } from "@bean/host";

const delegate = {
  kind: "delegate",
  id: "d1",
  proposal: { projectPath: "/p", instruction: "check it", composedPrompt: "go" },
  state: "running",
  taskId: "t1",
  tail: [],
} satisfies ChatItem;

describe("ChatWindow delegate state", () => {
  it("adds delegate proposals in pending state, awaiting user confirmation", () => {
    const result = addDelegateProposal([], {
      projectPath: "/p",
      instruction: "read README",
      composedPrompt: "read README",
    }, "d1");

    expect(result[0]).toMatchObject({ kind: "delegate", id: "d1", state: "pending" });
    expect(result[0]).not.toHaveProperty("taskId");
  });

  it("returns a summary loopback when a delegate finishes", () => {
    const event = { taskId: "t1", type: "done", result: "fixed" } satisfies DelegateEvent;
    const result = applyDelegateEventToItems([delegate], event);

    expect(result.items[0]).toMatchObject({ state: "done", result: "fixed" });
    expect(result.loopback).toEqual({
      text: delegateOutcomeTurn("check it", { type: "done", result: "fixed" }),
      display: "📦 Delegate finished",
      source: "loopback",
      settledTask: "t1",
    });
  });

  it("loops a task's result back once: a replayed done is ignored", () => {
    const event = { taskId: "t1", type: "done", result: "fixed" } satisfies DelegateEvent;
    const first = applyDelegateEventToItems([delegate], event);
    const replayed = applyDelegateEventToItems(first.items, event);
    expect(replayed.loopback).toBeUndefined();
    expect(replayed.items).toBe(first.items);
  });

  it("keeps the resume receipt on the card but never in the loopback text", () => {
    const receipt = { label: "claude · abcd…", command: "cd '/p' && claude --resume abcd-1" };
    const done = applyDelegateEventToItems([delegate], { taskId: "t1", type: "done", result: "fixed", receipt });
    expect(done.items[0]).toMatchObject({ state: "done", receipt });
    expect(JSON.stringify(done.loopback)).not.toContain("abcd");
    const failed = applyDelegateEventToItems([delegate], { taskId: "t1", type: "failed", message: "x", receipt });
    expect(failed.items[0]).toMatchObject({ state: "failed", receipt });
  });

  it("replays buffered events after a fast delegate finishes before taskId is attached", () => {
    const starting = { ...delegate, state: "starting", taskId: undefined } satisfies ChatItem;
    const buffered = [
      { taskId: "t1", type: "output", line: "already done" },
      { taskId: "t1", type: "done", result: "fixed" },
    ] satisfies DelegateEvent[];

    const result = attachDelegateTaskId([starting], "d1", "t1", "edited prompt", buffered);

    expect(result.items[0]).toMatchObject({ state: "done", taskId: "t1", tail: ["already done"], result: "fixed" });
    expect(result.loopbacks).toEqual([{
      text: delegateOutcomeTurn("edited prompt", { type: "done", result: "fixed" }),
      display: "📦 Delegate finished",
      source: "loopback",
      settledTask: "t1",
    }]);
  });

  it("marks a pending delegate as starting before taskId is known", () => {
    const pending = { ...delegate, state: "pending", taskId: undefined } satisfies ChatItem;

    expect(markDelegateStarting([pending], "d1")[0]).toMatchObject({ state: "starting", taskId: undefined });
  });

  it("treats starting delegates as active during close", () => {
    const starting = { ...delegate, state: "starting", taskId: undefined } satisfies ChatItem;

    expect(hasActiveDelegates([starting], 0)).toBe(true);
  });
});

describe("desktop cardless continuation (#1113)", () => {
  it("loops a failed or cancelled run back once, like a finished one", () => {
    const failed = applyDelegateEventToItems([delegate], { taskId: "t1", type: "failed", message: "tests broke" });
    expect(failed.loopback).toMatchObject({ text: expect.stringContaining('[delegate failed for "check it"]: tests broke'), source: "loopback" });
    expect(applyDelegateEventToItems(failed.items, { taskId: "t1", type: "failed", message: "tests broke" }).loopback).toBeUndefined();
    const cancelled = applyDelegateEventToItems([delegate], { taskId: "t1", type: "cancelled" });
    expect(cancelled.loopback).toMatchObject({ text: expect.stringContaining('[delegate cancelled for "check it"]'), display: "📦 Delegate stopped" });
  });

  it("keeps a failed or cancelled run's final reply on its card; result stays done-only (#1506)", () => {
    const failed = applyDelegateEventToItems([delegate], { taskId: "t1", type: "failed", message: "boom", final: "half done" });
    expect(failed.items[0]).toMatchObject({ state: "failed", error: "boom", final: "half done" });
    expect(failed.items[0]).not.toHaveProperty("result");
    expect(failed.items[0]).not.toHaveProperty("completionUnconfirmed");
    const cancelled = applyDelegateEventToItems([delegate], { taskId: "t1", type: "cancelled", final: "stopped here" });
    expect(cancelled.items[0]).toMatchObject({ state: "cancelled", final: "stopped here" });
    expect(applyDelegateEventToItems([delegate], { taskId: "t1", type: "cancelled" }).items[0]).not.toHaveProperty("final");
  });

  it("an unconfirmed completion is flagged on its card, offers no Run again, and tells Bean to check first (#1506)", () => {
    const failed = applyDelegateEventToItems([delegate], { taskId: "t1", type: "failed", message: COMPLETION_UNCONFIRMED, final: "Done, PR #12.", completionUnconfirmed: true });
    expect(failed.items[0]).toMatchObject({ state: "failed", error: COMPLETION_UNCONFIRMED, final: "Done, PR #12.", completionUnconfirmed: true });
    expect(failed.loopback?.text).toContain(`[delegate failed for "check it"]: ${COMPLETION_UNCONFIRMED}`);
    expect(failed.loopback?.text).toContain("<<<\nDone, PR #12.\n>>>");
    expect(runAgainCardId(failed.items, false)).toBeUndefined();
  });

  it("a failed run's outcome turn carries the agent's final message as quoted data (#1131)", () => {
    const final = "FAILED: couldn't push\n\nDone: fixed the bug, tests pass. Not done: the push (no token).";
    const failed = applyDelegateEventToItems([delegate], { taskId: "t1", type: "failed", message: "couldn't push", final });
    expect(failed.loopback?.text).toContain('[delegate failed for "check it"]: couldn\'t push');
    expect(failed.loopback?.text).toContain(`<<<\n${final}\n>>>`);
    expect(failed.loopback?.text).toMatch(/partly done/);
    const stopped = applyDelegateEventToItems([delegate], { taskId: "t1", type: "cancelled", final: "half way" });
    expect(stopped.loopback?.text).toContain("<<<\nhalf way\n>>>");
  });

  it("the desktop loopback carries up to 16k of the final, counting from the host's originalLength (#1507)", () => {
    const report = "r".repeat(12_000);
    const done = applyDelegateEventToItems([delegate], { taskId: "t1", type: "done", result: report });
    expect(done.loopback?.text).toContain(`<<<\n${report}\n>>>`);
    const clipped = "f".repeat(20_000);
    const failed = applyDelegateEventToItems([delegate], { taskId: "t1", type: "failed", message: "m", final: clipped, originalLength: 24_000 });
    expect(failed.items[0]).toMatchObject({ final: clipped }); // the card keeps all the host sent
    const marker = failed.loopback!.text.match(/…\[(\d+) chars omitted/)!;
    const body = failed.loopback!.text.match(/<<<\n([^]*)\n>>>/)![1]!;
    expect(body.length).toBeLessThanOrEqual(16_000);
    expect(Number(marker[1])).toBe(24_000 - body.replace(/\n…\[.*\]\n/, "").length);
  });

  it("a continuation that finished before the reply came settles from its buffered events", () => {
    const c = { taskId: "t2", proposal: { projectPath: "/p", instruction: "add a test", composedPrompt: "add a test", cli: "claude" as const } };
    const { items, loopbacks } = continuedDelegateItems(c, "d2", [
      { taskId: "t2", type: "started", projectPath: "/p", instruction: "add a test" },
      { taskId: "t2", type: "failed", message: "boom" },
      { taskId: "t2", type: "failed", message: "boom" }, // replayed
    ]);
    expect(items).toEqual([expect.objectContaining({ id: "d2", taskId: "t2", continued: true, state: "failed", error: "boom" })]);
    expect(loopbacks).toHaveLength(1);
  });

  it("a dropped chat reply: the replayed started push alone gives the card, once, and its outcome loops back once", () => {
    const proposal = { projectPath: "/p", instruction: "add a test", composedPrompt: "add a test", cli: "claude" as const };
    const started = { taskId: "t2", type: "started", projectPath: "/p", instruction: "add a test", continued: proposal } satisfies DelegateEvent;
    const items = adoptContinued([delegate], started, "d2")!;
    expect(items[1]).toMatchObject({ id: "d2", kind: "delegate", taskId: "t2", state: "running", continued: true });
    expect(adoptContinued(items, started, "d3")).toBeUndefined(); // replayed after reconnect
    expect(adoptContinued([delegate], { ...started, continued: undefined }, "d4")).toBeUndefined(); // a carded run
    const done = applyDelegateEventToItems(items, { taskId: "t2", type: "done", result: "ok" });
    expect(done.loopback).toBeDefined();
    expect(applyDelegateEventToItems(done.items, { taskId: "t2", type: "done", result: "ok" }).loopback).toBeUndefined();
  });

  it("the reply's continuation lands after Bean's sentence: a pushed card moves there, else the reply's own is added", () => {
    const card = { ...delegate, id: "d2", taskId: "t2", continued: true } satisfies ChatItem;
    const reply = { kind: "reply", id: "r", text: "On it." } satisfies ChatItem;
    expect(placeContinued([card, reply], "t2", []).map((i) => i.id)).toEqual(["r", "d2"]);
    expect(placeContinued([reply], "t2", [card]).map((i) => i.id)).toEqual(["r", "d2"]);
  });

  it("Bean's own follow-up that can't resume asks the user — no new card, no loopback (#1132)", () => {
    const cont = { ...delegate, continued: true, proposal: { ...delegate.proposal, continue: true, followUp: 1 } } satisfies ChatItem;
    const r = applyDelegateEventToItems([cont], { taskId: "t1", type: "failed", message: "Couldn't resume", resumeRefused: true });
    expect(r.loopback).toBeUndefined();
    expect(r.items).toHaveLength(2);
    expect(r.items[1]).toMatchObject({ kind: "status", text: expect.stringMatching(/^Bean stopped following up on its own/) });
  });

  it("a refused resume ends the compact card and offers the same instruction as a normal card, no loopback", () => {
    const cont = { ...delegate, continued: true, proposal: { ...delegate.proposal, continue: true } } satisfies ChatItem;
    const r = applyDelegateEventToItems([cont], { taskId: "t1", type: "failed", message: "Couldn't resume the earlier claude session — nothing ran.", resumeRefused: true });
    expect(r.loopback).toBeUndefined();
    expect(r.items[0]).toMatchObject({ state: "failed", continued: true });
    expect(r.items[1]).toMatchObject({ kind: "delegate", state: "pending", proposal: { instruction: "check it", composedPrompt: "go" } });
    expect(r.items[1]).not.toHaveProperty("continued");
    expect((r.items[1] as { proposal: object }).proposal).not.toHaveProperty("continue");
  });

  it("the grant line sits on the confirmed card while the host says its grant anchors the run", () => {
    const cont = { ...delegate, id: "d2", taskId: "t2", continued: true } satisfies ChatItem;
    const items = [delegate, cont];
    expect(grantCardAfter(undefined, items, { taskId: "t1", type: "done", result: "", granted: true })).toBe("d1");
    expect(grantCardAfter("d1", items, { taskId: "t2", type: "done", result: "", granted: true })).toBe("d1");
    expect(grantCardAfter("d1", items, { taskId: "t2", type: "failed", message: "", resumeRefused: true })).toBeUndefined();
    expect(grantCardAfter("d1", items, { taskId: "t1", type: "output", line: "x" })).toBe("d1");
    expect(grantCardAfter(undefined, items, { taskId: "t1", type: "done", result: "" })).toBeUndefined();
  });
});

describe("chat composer drops", () => {
  it("inserts a dropped path at the cursor with spacing", () => {
    expect(insertDroppedPath("summarize ", "/tmp/image.png", 10, 10)).toEqual({
      value: "summarize /tmp/image.png ",
      cursor: 25,
    });
  });

  it("replaces the current selection with the dropped path", () => {
    expect(insertDroppedPath("read this file", "/tmp/folder", 5, 9)).toEqual({
      value: "read /tmp/folder file",
      cursor: 17,
    });
  });
});

describe("Run again (#1376)", () => {
  const card = (id: string, state: Extract<ChatItem, { kind: "delegate" }>["state"], extra: Partial<Extract<ChatItem, { kind: "delegate" }>> = {}): ChatItem =>
    ({ kind: "delegate", id, state, tail: [], proposal: { projectPath: "/p", instruction: "fix", composedPrompt: "fix" }, ...extra });
  const reply: ChatItem = { kind: "reply", id: "r", text: "ok" };

  it("offers the latest card-started delegate that failed, stopped, was interrupted or expired", () => {
    for (const state of ["failed", "cancelled", "interrupted", "expired"] as const) expect(runAgainCardId([card("a", state), reply], false)).toBe("a");
    for (const state of ["done", "dismissed", "pending", "starting", "running"] as const) expect(runAgainCardId([card("a", state)], false)).toBeUndefined();
    expect(runAgainCardId([card("a", "failed"), card("b", "done")], false)).toBeUndefined(); // only the latest card
    expect(runAgainCardId([card("a", "failed"), card("b", "cancelled")], false)).toBe("b");
  });

  it("hides while a later follow-up is underway or a Bean turn (the outcome turn) is in flight or queued", () => {
    expect(runAgainCardId([card("a", "failed")], true)).toBeUndefined();
    expect(runAgainCardId([card("a", "failed"), card("f", "running", { continued: true })], false)).toBeUndefined();
    expect(runAgainCardId([card("a", "failed"), card("f", "pending")], false)).toBeUndefined();
    // The follow-up is the task's latest run: it is the one offered — never the older card, even once it finished.
    expect(runAgainCardId([card("a", "failed"), card("f", "failed", { continued: true })], false)).toBe("f");
    expect(runAgainCardId([card("a", "failed"), card("f", "done", { continued: true })], false)).toBeUndefined();
  });

  it("Start saves what ran; Run again adds a fresh pending card with it after a lead, leaving the old card as it was", () => {
    const pending = card("a", "pending", { proposal: { projectPath: "/p", instruction: "fix", composedPrompt: "draft", model: "old" } });
    const started = commitDelegateStart([pending], "a", "edited", { projectPath: "/q", cli: "codex", model: "gpt", effort: "high" });
    expect(started[0]).toEqual({ ...pending, effort: "high", proposal: { projectPath: "/q", instruction: "fix", composedPrompt: "edited", cli: "codex", model: "gpt" } });
    // A CLI with no listed models runs its default: no stale model is kept.
    expect(commitDelegateStart([pending], "a", "x", { projectPath: "" })[0]).toMatchObject({ proposal: { projectPath: "", composedPrompt: "x" } });
    expect((commitDelegateStart([pending], "a", "x", { projectPath: "" })[0] as { proposal: object }).proposal).not.toHaveProperty("model");

    const failed: ChatItem = { ...(started[0] as Extract<ChatItem, { kind: "delegate" }>), state: "failed", taskId: "t1", error: "boom",
      proposal: { ...(started[0] as Extract<ChatItem, { kind: "delegate" }>).proposal, followUp: 1, continue: true } };
    const lead: ChatItem = { kind: "reply", id: "lead", text: "Here." };
    const next = runAgainItems([failed, reply], "a", "b", lead);
    expect(next.slice(0, 3)).toEqual([failed, reply, lead]);
    expect(next[3]).toEqual({
      kind: "delegate", id: "b", state: "pending", tail: [], effort: "high",
      proposal: { projectPath: "/q", instruction: "fix", composedPrompt: "edited", cli: "codex", model: "gpt" },
    });
    expect(runAgainCardId(next, false)).toBeUndefined();
  });
});

describe("pending cards keep their chat (#1402)", () => {
  const cards: ChatItem[] = [
    { kind: "proposal", id: "p", run: {} as never, state: "pending" },
    { ...delegate, state: "pending" },
    { kind: "note", id: "n", note: {} as never, state: "pending" },
    { kind: "skill", id: "s", skill: {} as never, state: "pending" },
    { kind: "offer", id: "o", offer: {} as never, state: "pending" },
    { kind: "todo", id: "t", todo: {} as never, state: "pending" },
    { kind: "sprout", id: "sp", plan: {} as never, state: "pending" },
    { kind: "send", id: "se", card: {} as never, state: "pending" },
    { kind: "routine", id: "r", card: {} as never, state: "pending" },
  ];
  const reply: ChatItem = { kind: "reply", id: "x", text: "Here's what I'd do:" };

  it("holds the chat while its latest card of any kind waits for an answer", () => {
    for (const card of cards) expect(hasPendingCard([reply, card, reply]), card.kind).toBe(true);
  });

  it("lets it go once the latest card is answered, dismissed or expired", () => {
    expect(hasPendingCard([])).toBe(false);
    expect(hasPendingCard([reply])).toBe(false);
    expect(hasPendingCard([{ kind: "note", id: "n", note: {} as never, state: "saved" }])).toBe(false);
    expect(hasPendingCard([{ kind: "send", id: "s", card: {} as never, state: "sending" }])).toBe(false);
    expect(hasPendingCard([{ ...delegate, state: "dismissed" }])).toBe(false);
    expect(hasPendingCard([{ kind: "skill", id: "s", skill: {} as never, state: "expired" }])).toBe(false);
  });

  it("counts only the latest card: an older pending one behind an answered one doesn't hold", () => {
    expect(hasPendingCard([cards[2]!, { kind: "todo", id: "t2", todo: {} as never, state: "dismissed" }])).toBe(false);
    // A receipt after the card isn't a card: the card still waits.
    expect(hasPendingCard([cards[2]!, { kind: "memory", id: "m", saved: [], state: "saved" }])).toBe(true);
  });
});

describe("a failed turn's error row (#1422)", () => {
  const ask: ChatItem = { kind: "user", id: "u", text: "remind me", source: "typed" };

  it("a stopped turn that attached a document keeps its unpinned notice beside Edit & resend (#1866)", () => {
    expect(stoppedTurnRow("e", "u", true, undefined, "r.pdf")).toEqual({
      kind: "status", id: "e", tone: "info", retry: { turn: "u", edit: true },
      text: "Stopped by you. 📄 r.pdf unpinned — drop it again to retry. An action may already have run, so check before you resend.",
    });
  });

  it("offers Try again only for a clean failure; an action that ran or an unreachable core gets Edit & resend", () => {
    expect(failedTurnRow("e", "u", { reply: "I couldn't reach the model (m): down" }))
      .toEqual({ kind: "status", id: "e", tone: "error", text: "I couldn't reach the model (m): down", retry: { turn: "u" } });
    const ran = failedTurnRow("e", "u", { reply: "I couldn't reach the model (m): down", actionsRan: true });
    expect(ran).toMatchObject({ retry: { turn: "u", edit: true } });
    expect((ran as { text: string }).text).toContain("An action already ran, so check before you resend.");
    expect(failedTurnRow("e", "u", { unreachable: "Failed to reach Bean." }))
      .toEqual({ kind: "status", id: "e", tone: "error", text: "Failed to reach Bean.", retry: { turn: "u", edit: true } });
  });

  it("is offered only while its failed turn is still the chat's last, and never joins model history or a save", () => {
    const row = failedTurnRow("e", "u", { reply: "I couldn't reach the model (m): down" });
    expect(retryRow([ask, row])?.row.id).toBe("e");
    expect(retryRow([ask, row])?.turn).toBe(ask);
    expect(retryRow([ask, row, { kind: "user", id: "u2", text: "next" }, { kind: "reply", id: "r", text: "ok" }])).toBeUndefined();
    expect(retryRow([ask, { kind: "status", id: "s", tone: "error", text: "plain" }])).toBeUndefined();
    // Two failures in a row: only the newer one.
    const row2 = failedTurnRow("e2", "u2", { reply: "again" });
    expect(retryRow([ask, row, { kind: "user", id: "u2", text: "next" }, row2])?.row.id).toBe("e2");
    expect(modelHistory([ask, row]).turns).toEqual([{ role: "user", content: "remind me", source: "typed" }]);
    expect(normalizeForSave([ask, row])[1]).not.toHaveProperty("retry");
    // Edit & resend refills only typed words: a loopback or skill turn gets Try again only.
    const loop: ChatItem = { kind: "user", id: "l", text: "[delegate result]", source: "loopback" };
    expect(retryRow([loop, failedTurnRow("e", "l", { reply: "x", actionsRan: true })])).toBeUndefined();
    expect(retryRow([loop, failedTurnRow("e", "l", { unreachable: "Failed to reach Bean." })])).toBeUndefined();
    expect(retryRow([loop, failedTurnRow("e", "l", { reply: "x" })])?.row.id).toBe("e");
    expect(retryRow([ask, failedTurnRow("e", "u", { reply: "x", actionsRan: true })])?.row.retry.edit).toBe(true);
  });
});
