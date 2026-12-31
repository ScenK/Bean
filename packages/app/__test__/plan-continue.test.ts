// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import type { InteractivePlan } from "@bean/core";
import type { PlanStateEvent } from "@bean/host";
import { SHELL_REMOTE_OPS } from "@bean/host/legacy-ops";
import { ChatWindow } from "../src/renderer/components/chat/ChatWindow.js";
import { LOCAL_CORE, roomBean } from "./room-bean.js";

const listeners: Record<string, (e: unknown) => void> = {}; // kept across tests: core status subscribes once per module

// #1643: an expired plan offered on its card, through the real chat window.
describe("continuing an expired plan in the chat window", () => {
  let bean: Record<string, ReturnType<typeof vi.fn>>;
  let root: HTMLDivElement;
  let mountId: string;
  let rig: ReturnType<typeof roomBean>;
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
      ...LOCAL_CORE as never as typeof bean,
      getModel: vi.fn(async () => "m"),
      listProjects: vi.fn(async () => []),
      listSkills: vi.fn(async () => []),
      availableClis: vi.fn(async () => ["claude"]),
      availableModels: vi.fn(async () => []),
      chatThreadList: vi.fn(async () => []),
      syncedChatList: vi.fn(async () => []),
      chatRelease: vi.fn(),
      chat: vi.fn(async () => ({ reply: "Here's a plan:", model: "m", proposedPlan: { plan } })),
      planStart: vi.fn(async (_p: unknown, m: string) => { mountId = m; return { planId: `p${++starts}` }; }),
      planControl: vi.fn(async () => ({ ok: true })),
      hideChat: vi.fn(),
      showChatForReview: vi.fn(),
    };
    rig = roomBean(bean, listeners);
    root = document.createElement("div");
    document.body.appendChild(root);
    await act(async () => { render(h(ChatWindow, {}), root); });
    await act(async () => { listeners.onCoreStatus!({ kind: "none" }); });
    await act(async () => { listeners.onCoreStatus!({ kind: "local" }); });
    await flush();
    await say("ship it");
    await click(button("Start"));
    await push({});
    await expire();
  });
  afterEach(() => { render(null, root); document.body.innerHTML = ""; localStorage.clear(); });

  it("pressing it asks the core, and the card and bar follow the plan that replaces it", async () => {
    await click(button(OFFER));
    expect(bean.planControl).toHaveBeenCalledExactlyOnceWith("p1", "continueExpired", 3);
    await push({ planId: "p2", replaces: "p1", generation: 4, cause: "user" });
    expect(button(OFFER)).toBeUndefined();
    expect(shown().querySelector(".bean-plan-bar")?.textContent).toContain("Step 2 of 2 · Waiting for approval");
    await click(button("Continue"));
    expect(bean.planControl).toHaveBeenLastCalledWith("p2", "approve", 4, "ship");
  });

  it("a refusal shows why and keeps the button", async () => {
    bean.planControl!.mockResolvedValue({ error: "That project isn't configured in Bean." });
    await click(button(OFFER));
    expect(shown().textContent).toContain("That project isn't configured in Bean.");
    expect(button(OFFER)?.disabled).toBe(false);
  });

  it("a switch lets the chat go (the core keeps the offer), and a close never asks about it", async () => {
    await click(root.querySelector(".bean-chat-sidebar-new"));
    expect(button(OFFER)).toBeUndefined();
    expect(bean.chatRelease).toHaveBeenCalledWith(mountId);
    await act(async () => { listeners.onReviewBeforeClose!({ mode: "review", requestId: 1 }); });
    await flush();
    expect(bean.showChatForReview).not.toHaveBeenCalled();
  });

  it("it's back, still working, when its chat is", async () => {
    await click(root.querySelector(".bean-chat-sidebar-new"));
    await click(root.querySelector(".bean-chat-sidebar-row .bean-chat-sidebar-open"));
    await click(button(OFFER));
    expect(bean.planControl).toHaveBeenCalledWith("p1", "continueExpired", 3);
  });

  it("a newer plan in the chat takes the button away", async () => {
    await say("another");
    expect(button(OFFER)).toBeDefined(); // only proposed so far
    await click(button("Start"));
    expect(button(OFFER)).toBeUndefined();
  });

  it("a core that lost the plan takes the button away", async () => {
    bean.planControl!.mockResolvedValue({ error: "This plan isn't running on the core any more.", gone: true });
    await click(button(OFFER));
    expect(button(OFFER)).toBeUndefined();
    expect(shown().textContent).toContain("Expired at step 2");
  });

  it("another device was first: says which", async () => {
    await click(button(OFFER));
    await push({ planId: "p2", replaces: "p1", generation: 4, cause: "user" });
    vi.spyOn(rig.rooms, "deviceOf").mockReturnValue("ipad");
    const { cursor } = rig.room();
    await (window as never as { bean: { roomPlan: (r: object) => Promise<unknown> } }).bean.roomPlan({ chatId: cursor.chatId, incarnation: cursor.incarnation, mountId, clientMsgId: crypto.randomUUID(), do: "approve", planId: "p2", stepId: "ship", generation: 4 });
    bean.planControl!.mockResolvedValue({ error: "That step was already approved." });
    await click(button("Continue"));
    expect(shown().textContent).toContain("Approved on iPad");
  });

  it("a plan the core lost goes on as a new card, which starts nothing by itself (#1793)", async () => {
    const work = { id: "w1", title: "ship it", state: "waiting", ask: "stuck", entryId: "e1", openChildren: [], createdAt: "", updatedAt: "", chat: { startedAt: "" } };
    const payload = { planId: "p1", steps: [{ id: "test", who: "command" }, { id: "ship", who: "command" }], statuses: ["passed", "interrupted"], rounds: [1, 0], current: 1, state: "interrupted" };
    bean.workGet = vi.fn(async () => ({ work, entries: [{ id: "e1", kind: "plan", payload }], older: 0, children: [], files: [] }));
    bean.planControl!.mockResolvedValue({ error: "This plan isn't running on the core any more.", gone: true });
    bean.planProgress = vi.fn(() => payload);
    await click(button(OFFER));
    expect(shown().textContent).toContain("Step 2 may already have done some of this.");
    await click(button("Continue from step 2"));
    expect(button("Continue from step 2")).toBeUndefined();
    expect([...shown().querySelectorAll(".bean-plan-card")].at(-1)!.textContent).toContain("Step 1 may already have done some of this."); // it counts from 1
    expect(bean.planStart).toHaveBeenCalledTimes(1); // the first plan's own
    await click(button("Start"));
    expect(bean.planStart).toHaveBeenLastCalledWith({ ...plan, steps: [plan.steps[1]] }, mountId, expect.any(String));
    expect(shown().querySelectorAll(".bean-plan-card")).toHaveLength(2); // the chat's own card took over
  });
});

// #1850: a step whose agent failed goes to another agent, from the bar.
describe("Use another agent in the chat window", () => {
  let bean: Record<string, ReturnType<typeof vi.fn>>;
  let root: HTMLDivElement;
  let mountId: string;
  const plan: InteractivePlan = { projectPath: "/dev/bean", steps: [
    { kind: "delegate", id: "spec", cli: "codex", instruction: "write the spec" },
    { kind: "delegate", id: "impl", cli: "claude", instruction: "implement it" },
  ] };
  const flush = async (): Promise<void> => { await act(async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0)); }); };
  const shown = (): Element => root.querySelector(".bean-chat:not([hidden])")!;
  const bar = (): Element => shown().querySelector(".bean-plan-bar")!;
  const button = (text: string): HTMLButtonElement | undefined =>
    [...bar().querySelectorAll("button")].find((b) => b.textContent === text) as HTMLButtonElement | undefined;
  const click = async (el: HTMLElement | null | undefined): Promise<void> => { await act(async () => { el!.click(); }); await flush(); };
  const push = async (over: Partial<PlanStateEvent> = {}): Promise<void> => {
    await act(async () => { listeners.onPlanState!({ mountId, planId: "p1", generation: 2, state: "paused", stepIndex: 1, cause: "system", reassignable: true,
      reason: "Claude Code's turn failed: boom", steps: [{ id: "spec", status: "passed", rounds: 1 }, { id: "impl", status: "pending", rounds: 0 }], ...over } satisfies PlanStateEvent); });
    await flush();
  };
  const menu = (): HTMLButtonElement | null => bar().querySelector(".bean-chip-menu-trigger");
  const pick = async (name: string): Promise<void> => { await click(menu()); await click(button(name)); };
  /** The chat window with the plan paused on step 2; `core` = what kind of core answers. */
  const open = async (clis: string[], core: { status: object; handshake: object }): Promise<void> => {
    bean = {
      getModel: vi.fn(async () => "m"), listProjects: vi.fn(async () => []), listSkills: vi.fn(async () => []),
      availableClis: vi.fn(async () => clis), availableModels: vi.fn(async () => []),
      chatThreadList: vi.fn(async () => []), syncedChatList: vi.fn(async () => []), chatRelease: vi.fn(),
      chat: vi.fn(async () => ({ reply: "Here's a plan:", model: "m", proposedPlan: { plan } })),
      planStart: vi.fn(async (_p: unknown, m: string) => { mountId = m; return { planId: "p1" }; }),
      planControl: vi.fn(async () => ({ ok: true })),
      handshake: vi.fn(async () => core.handshake),
    };
    roomBean(bean, listeners);
    root = document.createElement("div");
    document.body.appendChild(root);
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    // Through "none", so the window reads this core's handshake (it is kept module-wide).
    await act(async () => { listeners.onCoreStatus!({ kind: "none" }); });
    await act(async () => { listeners.onCoreStatus!(core.status); });
    await flush();
    const ta = shown().querySelector("textarea.bean-input--composer") as HTMLTextAreaElement;
    ta.value = "ship it";
    await act(async () => { ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    await flush();
    await click([...shown().querySelectorAll("button")].find((b) => b.textContent === "Start"));
    await push();
  };
  const local = { status: { kind: "local" }, handshake: { contract: 11, core: "1.0.0", platform: "darwin", capabilities: ["ops"], ops: [...SHELL_REMOTE_OPS] } };
  afterEach(() => { render(null, root); document.body.innerHTML = ""; localStorage.clear(); });

  it("lists the other agents; Cancel changes nothing; the keyboard focus follows", async () => {
    await open(["claude", "codex", "opencode"], local);
    await click(menu());
    expect([...bar().querySelectorAll(".bean-chip-menu-row")].map((b) => b.textContent)).toEqual(["Codex", "opencode"]);
    await act(async () => { button("Codex")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(bar().querySelector(".bean-chip-menu-row")).toBeNull();
    expect(document.activeElement).toBe(menu());
    await pick("Codex");
    expect(bar().textContent).toContain("Run step 2 with Codex instead of Claude Code?");
    expect(bar().textContent).toContain("Codex also did step 1.");
    expect(document.activeElement).toBe(button("Cancel"));
    await click(button("Cancel"));
    expect(bean.planControl).not.toHaveBeenCalled();
    expect(button("Resume")).toBeDefined();
    expect(document.activeElement).toBe(menu());
  });

  it("confirming twice sends one call; the bar, row and card then name the new agent", async () => {
    await open(["claude", "opencode"], local);
    let answer = (_: unknown): void => {};
    bean.planControl!.mockImplementation(() => new Promise((r) => { answer = r; }));
    await pick("opencode");
    await click(button("Run with opencode"));
    await click(button("Run with opencode"));
    expect(bean.planControl).toHaveBeenCalledExactlyOnceWith("p1", "reassign", 2, "impl", "opencode");
    await push({ planId: "p2", replaces: "p1", generation: 3, state: "running", reassignable: undefined, reason: undefined, cause: "user",
      active: { kind: "delegate", agent: "opencode" }, reassigned: [{ stepId: "impl", from: "claude", cli: "opencode" }] });
    await act(async () => { answer({ ok: true }); });
    expect(bar().textContent).toContain("Step 2 of 2 · opencode working");
    expect(shown().textContent).toContain("Bean → opencode");
    expect(shown().querySelector(".bean-plan-card")?.textContent).toContain("opencode (was Claude Code)");
  });

  it("an error shows and keeps the plan paused; a moved plan closes the question", async () => {
    await open(["claude", "opencode"], local);
    bean.planControl!.mockResolvedValue({ error: "opencode is still working on a turn" });
    await pick("opencode");
    await click(button("Run with opencode"));
    expect(shown().textContent).toContain("opencode is still working on a turn");
    expect(button("Resume")).toBeDefined();
    await pick("opencode");
    await push({ generation: 3 });
    expect(button("Run with opencode")).toBeUndefined();
    expect(button("Resume")).toBeDefined();
  });

  it("a core that lost the plan ends the card", async () => {
    await open(["claude", "opencode"], local);
    bean.planControl!.mockResolvedValue({ error: "This plan isn't running on the core any more.", gone: true });
    await pick("opencode");
    await click(button("Run with opencode"));
    expect(shown().querySelector(".bean-plan-bar")).toBeNull();
    expect(shown().querySelector(".bean-plan-card")?.textContent).toContain("Interrupted");
  });

  it("hidden for any other pause and with no other agent", async () => {
    await open(["claude"], local);
    expect(button("Resume")).toBeDefined();
    expect(menu()).toBeNull();
    render(null, root);
    root.remove();
    await open(["claude", "opencode"], local);
    expect(menu()).not.toBeNull();
    await push({ generation: 3, reassignable: undefined });
    expect(menu()).toBeNull();
  });

  it("on a remote core that doesn't run roomPlan its Start says so", async () => {
    const remote = (without?: string) => ({ status: { kind: "remote", host: "me@box", state: "attached" }, handshake: { ...local.handshake, ops: SHELL_REMOTE_OPS.filter((op) => op !== without) } });
    await open(["claude", "opencode"], remote());
    expect(menu()).not.toBeNull();
    render(null, root);
    root.remove();
    await expect(open(["claude", "opencode"], remote("roomPlan"))).resolves.toBeUndefined();
    expect(shown().querySelector(".bean-plan-bar")).toBeNull();
    expect(bean.planStart).not.toHaveBeenCalled();
    expect(([...shown().querySelectorAll("button")].find((b) => b.textContent === "Start") as HTMLButtonElement).disabled).toBe(true);
  });
});
