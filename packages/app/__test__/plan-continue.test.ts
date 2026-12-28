// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import type { InteractivePlan } from "@bean/core";
import type { PlanStateEvent } from "@bean/host";
import { ChatWindow } from "../src/renderer/components/chat/ChatWindow.js";

// #1643: an expired plan offered on its card, through the real chat window.
describe("continuing an expired plan in the chat window", () => {
  let bean: Record<string, ReturnType<typeof vi.fn>>;
  const listeners: Record<string, (e: unknown) => void> = {}; // kept across tests: core status subscribes once per module
  let root: HTMLDivElement;
  let mountId: string;
  const plan: InteractivePlan = { projectPath: "/dev/bean", steps: [
    { kind: "command", id: "test", command: "pnpm test" },
    { kind: "command", id: "ship", command: "make ship", checkpoint: "push" },
  ] };

  const flush = async (): Promise<void> => { await act(async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0)); }); };
  const shown = (): Element => root.querySelector(".bean-chat:not([hidden])")!;
  const click = async (el: Element | null | undefined): Promise<void> => {
    await act(async () => { (el as HTMLElement).click(); });
    await flush();
  };
  const button = (text: string): HTMLButtonElement | undefined =>
    [...shown().querySelectorAll("button")].find((b) => b.textContent === text) as HTMLButtonElement | undefined;
  const say = async (text: string): Promise<void> => {
    const ta = shown().querySelector("textarea.bean-input--composer") as HTMLTextAreaElement;
    ta.value = text;
    await act(async () => { ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    await flush();
  };
  const push = async (over: Partial<PlanStateEvent>): Promise<void> => {
    await act(async () => { listeners.onPlanState!({ mountId, planId: "p1", generation: 2, state: "checkpoint", stepIndex: 1, cause: "system",
      steps: [{ id: "test", status: "passed", rounds: 1 }, { id: "ship", status: "waiting", rounds: 0 }], ...over } satisfies PlanStateEvent); });
    await flush();
  };
  const expire = (over: Partial<PlanStateEvent> = {}): Promise<void> => push({ generation: 3, state: "interrupted", stepIndex: null,
    steps: [{ id: "test", status: "passed", rounds: 1 }, { id: "ship", status: "pending", rounds: 0 }],
    expired: { stepIndex: 1 }, continuable: true, reason: "Expired at step 2 — waiting for approval", ...over });
  const OFFER = "Continue from step 2…";

  beforeEach(async () => {
    let starts = 0;
    bean = {
      getModel: vi.fn(async () => "m"),
      listProjects: vi.fn(async () => []),
      listSkills: vi.fn(async () => []),
      availableClis: vi.fn(async () => ["claude"]),
      availableModels: vi.fn(async () => []),
      chatThreadList: vi.fn(async () => []),
      syncedChatList: vi.fn(async () => []),
      chatRelease: vi.fn(),
      chatThreadSave: vi.fn(async (t: { id: string; title: string }) => ({ id: t.id, title: t.title, updatedAt: new Date().toISOString() })),
      chat: vi.fn(async () => ({ reply: "Here's a plan:", model: "m", proposedPlan: { plan } })),
      planStart: vi.fn(async (_p: unknown, m: string) => { mountId = m; return { planId: `p${++starts}` }; }),
      planControl: vi.fn(async () => ({ ok: true })),
      hideChat: vi.fn(),
      showChatForReview: vi.fn(),
    };
    (window as unknown as { bean: unknown }).bean = new Proxy(bean, {
      get: (t, k: string) => t[k] ?? (k.startsWith("on") ? (cb: (e: unknown) => void) => { listeners[k] = cb; } : async () => undefined),
    });
    root = document.createElement("div");
    document.body.appendChild(root);
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    await say("ship it");
    await click(button("Start"));
    await push({});
    await expire();
  });
  afterEach(() => { render(null, root); document.body.innerHTML = ""; localStorage.clear(); });

  it("pressing it asks the core, and the card and bar follow the plan that replaces it", async () => {
    await click(button(OFFER));
    expect(bean.planControl).toHaveBeenCalledExactlyOnceWith("p1", "continueExpired", 3, "", mountId);
    await push({ planId: "p2", replaces: "p1", generation: 4, cause: "user" });
    expect(button(OFFER)).toBeUndefined();
    expect(shown().querySelector(".bean-plan-bar")?.textContent).toContain("Step 2 of 2 · Waiting for approval");
    await click(button("Continue"));
    expect(bean.planControl).toHaveBeenLastCalledWith("p2", "approve", 4, "ship", mountId);
  });

  it("a refusal shows why and keeps the button", async () => {
    bean.planControl!.mockResolvedValue({ error: "That project isn't configured in Bean." });
    await click(button(OFFER));
    expect(shown().textContent).toContain("That project isn't configured in Bean.");
    expect(button(OFFER)?.disabled).toBe(false);
  });

  it("the chat stays mounted on a switch, and a close never asks about it", async () => {
    await click(root.querySelector(".bean-chat-sidebar-new"));
    expect(button(OFFER)).toBeUndefined();
    expect(bean.chatRelease).not.toHaveBeenCalledWith(mountId);
    await act(async () => { listeners.onReviewBeforeClose!({ mode: "review", requestId: 1 }); });
    await flush();
    expect(bean.showChatForReview).not.toHaveBeenCalled();
  });

  it("it's back, still working, when its chat is", async () => {
    await click(root.querySelector(".bean-chat-sidebar-new"));
    await click(root.querySelector(".bean-chat-sidebar-row .bean-chat-sidebar-open"));
    await click(button(OFFER));
    expect(bean.planControl).toHaveBeenCalledWith("p1", "continueExpired", 3, "", mountId);
  });

  it("a newer plan in the chat takes the button away", async () => {
    await say("another");
    expect(button(OFFER)).toBeDefined(); // only proposed so far
    await click(button("Start"));
    expect(button(OFFER)).toBeUndefined();
  });

  it("a reattach asks for its state; a core that lost the plan takes the button away without a word", async () => {
    bean.planControl!.mockResolvedValue({ error: "This plan isn't running on the core any more.", gone: true });
    await act(async () => { listeners.onCoreStatus!({ kind: "remote", host: "me@box", state: "attached" }); });
    await flush();
    expect(bean.planControl).toHaveBeenCalledExactlyOnceWith("p1", "status", 3, "", mountId);
    expect(button(OFFER)).toBeUndefined();
    expect(shown().textContent).toContain("Expired at step 2");
    expect(shown().textContent).not.toContain("isn't running on the core");
  });

  it("a plan the core lost goes on as a new card, which starts nothing by itself (#1793)", async () => {
    const work = { id: "w1", title: "ship it", state: "waiting", ask: "stuck", entryId: "e1", openChildren: [], createdAt: "", updatedAt: "", chat: { startedAt: "" } };
    const payload = { planId: "p1", steps: [{ id: "test", who: "command" }, { id: "ship", who: "command" }], statuses: ["passed", "interrupted"], rounds: [1, 0], current: 1, state: "interrupted" };
    bean.workGet = vi.fn(async () => ({ work, entries: [{ id: "e1", kind: "plan", payload }], older: 0, children: [], files: [] }));
    bean.planControl!.mockResolvedValue({ error: "This plan isn't running on the core any more.", gone: true });
    // Through "none", so the window reads this core's handshake (it is kept module-wide).
    bean.handshake = vi.fn(async () => ({ contract: 10, core: "1.0.0", platform: "darwin", capabilities: [] }));
    await act(async () => { listeners.onCoreStatus!({ kind: "none" }); });
    await act(async () => { listeners.onCoreStatus!({ kind: "local" }); });
    await flush();
    await click(button(OFFER));
    expect(shown().textContent).toContain("Step 2 may already have done some of this.");
    await click(button("Continue from step 2"));
    expect(button("Continue from step 2")).toBeUndefined();
    expect(bean.planStart).toHaveBeenCalledTimes(1); // the first plan's own
    await click(button("Start"));
    expect(bean.planStart).toHaveBeenLastCalledWith({ ...plan, steps: [plan.steps[1]] }, mountId);
  });
});
