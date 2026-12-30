import { describe, expect, it } from "vitest";
import type { PlanNotice } from "@bean/core";
import type { PlanStateEvent } from "@bean/host";
import { createDelegateNotices, createPlanNotices, delegateNotice, planNotice, waitingNotice, type NoticeChat } from "../src/plan-notices.js";

const CHAT = "a0000000-0000-4000-8000-000000000001";
const NOW = new Date(2026, 11, 30, 9, 14);
const AT = new Date(2026, 11, 31, 9, 14).getTime();
const ev = (over: Partial<PlanStateEvent> = {}): PlanStateEvent => ({
  mountId: "m1", planId: "p1", generation: 1, state: "running", stepIndex: 0, cause: "system",
  steps: [{ id: "impl", status: "passed", rounds: 1 }, { id: "test", status: "running", rounds: 0 }, { id: "push", status: "pending", rounds: 0 }], ...over,
});
const notice = (over: Partial<PlanNotice> = {}): PlanNotice => ({ planId: "p1", generation: 1, stepId: "push", step: 3, state: "checkpoint", expiresAt: AT, cause: "system", ...over });
const row = (planNotice?: PlanNotice, id = CHAT) => ({
  id, title: "secret title", updatedAt: "2026-12-30T00:00:00.000Z", agents: [], starred: false, groupName: null,
  activity: { working: false, live: false, awaiting: planNotice !== undefined, ...(planNotice ? { planNotice } : {}) },
});

const setup = () => {
  const shown: [NoticeChat, string][] = [];
  const state = { focused: false, open: [CHAT] };
  return { shown, state, notices: createPlanNotices({ focused: (c) => state.focused && (c.chatId === undefined || state.open.includes(c.chatId)), show: (chat, body) => shown.push([chat, body]) }) };
};

describe("plan notifications", () => {
  it("fixed wording with the step and when it ends; never the user's own moves", () => {
    expect(planNotice(ev({ state: "done", stepIndex: null }))?.body).toBe("Plan finished · 3 steps");
    expect(planNotice(ev({ state: "failed", stepIndex: null }))?.body).toBe("Plan stopped — a step failed");
    expect(planNotice(ev({ state: "paused", stepIndex: 1, expiresAt: AT, reason: "secret command output" }), NOW)?.body).toBe("Plan paused at step 2 · expires tomorrow 9:14");
    expect(planNotice(ev({ state: "checkpoint", stepIndex: 2, expiresAt: AT }), NOW)?.body).toBe("Plan waiting for approval at step 3 · expires tomorrow 9:14");
    expect(waitingNotice(notice(), new Date(AT - 60_000))?.body).toBe("Plan waiting for approval at step 3 · expires today 9:14");
    expect(planNotice(ev({ state: "interrupted", stepIndex: null, expired: { stepIndex: 2 } }))?.body).toBe("Plan expired at step 3 — continue it from its card.");
    expect(planNotice(ev({ state: "interrupted", stepIndex: null }))).toBeUndefined();
    expect(planNotice(ev({ state: "paused", cause: "user" }))).toBeUndefined();
    expect(planNotice(ev({ state: "stopped", stepIndex: null, cause: "user" }))).toBeUndefined();
    expect(planNotice(ev({ state: "running" }))).toBeUndefined();
  });

  it("on this machine: told by its chat, window or not, once per stop; silent while the chat window is focused", () => {
    const { shown, state, notices } = setup();
    notices.moved(CHAT, ev({ state: "paused", stepIndex: 1 }));
    notices.moved(CHAT, ev({ state: "paused", stepIndex: 1 }));
    notices.moved(CHAT, ev({ state: "checkpoint", stepIndex: 2 })); // another stop in the same generation still notifies
    notices.moved(CHAT, ev({ generation: 2, state: "interrupted", stepIndex: null, expired: { stepIndex: 2 } }));
    notices.moved(CHAT, ev({ generation: 2, state: "interrupted", stepIndex: null, expired: { stepIndex: 2 } }));
    state.focused = true;
    notices.moved(CHAT, ev({ state: "done", stepIndex: null }));
    state.focused = false;
    notices.moved(CHAT, ev({ state: "done", stepIndex: null }));
    expect(shown).toEqual([
      [{ chatId: CHAT }, "Plan paused at step 2"], [{ chatId: CHAT }, "Plan waiting for approval at step 3"], [{ chatId: CHAT }, "Plan expired at step 3 — continue it from its card."],
    ]);
  });

  it("on another machine: a sidebar row tells it with no window on the chat, and the window's own push not again", () => {
    const { shown, notices } = setup();
    const change = (n?: PlanNotice): void => notices.listChanged({ kind: "upsert", row: row(n) });
    change(notice({ expiresAt: undefined }));
    change(notice({ expiresAt: undefined }));
    notices.pushed(ev({ state: "checkpoint", stepIndex: 2 }));
    change();
    change(notice({ generation: 2, state: "paused", cause: "user" }));
    change(notice({ generation: 3, state: "expired", expiresAt: undefined }));
    for (const junk of [null, { kind: "refresh" }, { kind: "delete", id: CHAT }, { kind: "upsert", row: { ...row(), activity: { working: false, live: false, awaiting: true, planNotice: { state: "paused" } } } }]) notices.listChanged(junk);
    expect(shown).toEqual([
      [expect.objectContaining({ chatId: CHAT }), "Plan waiting for approval at step 3"], [expect.objectContaining({ chatId: CHAT }), "Plan expired at step 3 — continue it from its card."],
    ]);
  });

  it("a chat open in no window is told even while the chat window is focused on another one", () => {
    const { shown, state, notices } = setup();
    state.focused = true;
    state.open = [];
    notices.listChanged({ kind: "upsert", row: row(notice({ expiresAt: undefined })) });
    expect(shown).toEqual([[expect.objectContaining({ chatId: CHAT }), "Plan waiting for approval at step 3"]]);
  });

  it("an attach tells what still waits, and what expired only when this app was there before", () => {
    const { shown, notices } = setup();
    const other = "a0000000-0000-4000-8000-000000000002";
    const rows = [row(notice({ expiresAt: undefined })), row(notice({ planId: "p2", state: "expired", expiresAt: undefined }), other)];
    notices.seed(rows);
    notices.seed(rows);
    expect(shown.map(([, body]) => body)).toEqual(["Plan waiting for approval at step 3"]);
    notices.seed([row(notice({ generation: 2, state: "expired", expiresAt: undefined }))]);
    expect(shown.at(-1)![1]).toBe("Plan expired at step 3 — continue it from its card.");
    expect(shown).toHaveLength(2);
    notices.seed("not a list");
  });
});

describe("delegate notifications (#1561)", () => {
  it("a delegate run notifies only when it ended on its own, with fixed output-free wording", () => {
    const m = "m1";
    expect(delegateNotice({ mountId: m, taskId: "t", type: "done", result: "secret output /Users/x" })?.body).toBe("Agent run finished");
    expect(delegateNotice({ mountId: m, taskId: "t", type: "failed", message: "secret error /Users/x" })?.body).toBe("Agent run failed");
    expect(delegateNotice({ mountId: m, taskId: "t", type: "started", projectPath: "/p", instruction: "i" })).toBeUndefined();
    expect(delegateNotice({ mountId: m, taskId: "t", type: "output", line: "l" })).toBeUndefined();
    expect(delegateNotice({ mountId: m, taskId: "t", type: "cancelled" })).toBeUndefined();
  });

  it("a delegate run notifies once per taskId across a replay; silent while the chat is focused", () => {
    const shown: [string, string][] = [];
    let focused = false;
    const observe = createDelegateNotices({ focused: () => focused, show: (chat, body) => shown.push([chat.mountId!, body]) });
    observe({ mountId: "m1", taskId: "t1", type: "done", result: "r" });
    observe({ mountId: "m1", taskId: "t1", type: "done", result: "r" }); // a remote reconnect's replay
    observe({ mountId: "m2", taskId: "t2", type: "cancelled" });
    focused = true;
    observe({ mountId: "m2", taskId: "t3", type: "failed", message: "x" });
    focused = false;
    observe({ mountId: "m2", taskId: "t4", type: "failed", message: "x" });
    expect(shown).toEqual([["m1", "Agent run finished"], ["m2", "Agent run failed"]]);
  });
});
