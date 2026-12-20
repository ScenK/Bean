// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { ChatWindow } from "../src/renderer/components/chat/ChatWindow.js";
import { expirePending } from "../src/renderer/components/chat/ChatSession.js";
import type { ChatItem } from "../src/renderer/shared/chat-types.js";

// #697: Continue in Discord from the chat header — a close while the bot's ack is pending waits for
// it, so the pointer is saved; cards still awaiting a tap expire once the chat moved.
describe("Continue in Discord", () => {
  const listeners: Record<string, (...args: unknown[]) => void> = {};
  let bean: Record<string, ReturnType<typeof vi.fn>>;
  let root: HTMLDivElement;
  let ack!: (r: unknown) => void;

  const flush = async (): Promise<void> => { await act(async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); }); };
  const shownChat = (): Element => root.querySelector(".bean-chat:not([hidden])")!;
  const click = async (el: Element | null | undefined): Promise<void> => {
    if (!el) throw new Error("no element");
    await act(async () => { (el as HTMLElement).click(); });
    await flush();
  };
  const send = async (text: string): Promise<void> => {
    const ta = shownChat().querySelector("textarea.bean-input--composer") as HTMLTextAreaElement;
    ta.value = text;
    await act(async () => { ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    await flush();
  };
  const lastSaved = (): ChatItem[] => (bean.chatThreadSave!.mock.calls.at(-1)![0] as { items: ChatItem[] }).items;

  beforeEach(() => {
    bean = {
      getModel: vi.fn(async () => "m"),
      listProjects: vi.fn(async () => []),
      listSkills: vi.fn(async () => []),
      availableClis: vi.fn(async () => ["claude"]),
      availableModels: vi.fn(async () => []),
      chat: vi.fn(async () => ({ reply: "on it", model: "m", proposedDelegate: { projectPath: "/p", instruction: "audit", composedPrompt: "audit" } })),
      chatThreadList: vi.fn(async () => []),
      chatThreadSave: vi.fn(async (req: { id: string; title: string }) => ({ id: req.id, title: req.title, updatedAt: new Date().toISOString() })),
      chatopsStatus: vi.fn(async () => ({ discord: { running: true }, teams: { running: false } })),
      destinationsList: vi.fn(async () => [{ surface: "discord", conversationId: "c1", kind: "channel", label: "general", usedBy: [], lastSeen: "" }]),
      deskContinue: vi.fn(() => new Promise((r) => { ack = r; })),
      syncedChatList: vi.fn(async () => []),
      chatBoundSince: vi.fn(async (_c: number, generation: string) => ({ rows: [], cursor: 0, trimmed: false, generation })),
      allowChatClose: vi.fn(),
      claimChatClose: vi.fn(async () => true),
    };
    (window as unknown as { bean: unknown }).bean = new Proxy(bean, {
      get: (t, k: string) => t[k] ?? (k.startsWith("on") ? (cb: (...a: unknown[]) => void) => { listeners[k] = cb; } : async () => undefined),
    });
    root = document.createElement("div");
    document.body.appendChild(root);
  });
  afterEach(() => { render(null, root); document.body.innerHTML = ""; localStorage.clear(); });

  const linkedView = { surface: "discord", conversationId: "th-1", title: "audit the repo", generation: "g1", cursor: 0, delivery: { state: "ok" } };
  const go = (): Element | undefined => [...root.querySelectorAll(".bean-continue-card button")].find((b) => b.textContent === "Continue in Discord");

  // #1579: a plain chat links — no pointer, no expiry, no switch; the composer stays and the chip shows.
  it("a plain chat links in place: cards stay tappable, the chip shows, the composer stays", async () => {
    let answer!: (r: unknown) => void;
    bean.deskContinueLink = vi.fn(() => new Promise((r) => { answer = r; }));
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    await send("audit the repo");
    await click(shownChat().querySelector(".bean-chat-continue"));
    expect(root.querySelector(".bean-continue-card")!.textContent).toContain("This chat stays here — reply from either side.");
    expect(root.querySelector(".bean-continue-card")!.textContent).toContain("not your private memories");
    await click(go());
    expect(bean.deskContinue).not.toHaveBeenCalled();
    expect(bean.deskContinueLink).toHaveBeenCalledTimes(1);
    const req = bean.deskContinueLink!.mock.calls[0]![0] as { channelId: string; title: string; turns: Array<{ key: string; role: string }> };
    expect(req).toMatchObject({ channelId: "c1", title: "audit the repo" });
    // Raw item keys: the host prefixes them once.
    expect(req.turns.length).toBeGreaterThan(0);
    expect(req.turns.every((t) => !t.key.startsWith("desktop:"))).toBe(true);

    await act(async () => { answer({ linked: linkedView }); });
    await flush();
    // The card is still tappable (a window close would expire it — that's the close, not the link).
    expect([...shownChat().querySelectorAll("button")].some((x) => x.textContent === "Dismiss")).toBe(true);
    await act(async () => { listeners.onReviewBeforeClose!({ mode: "review", requestId: 1 }); });
    await flush();
    expect(bean.allowChatClose).toHaveBeenCalledTimes(1);
    const items = lastSaved();
    expect(items.some((it) => it.kind === "continued")).toBe(false);
    expect(items.at(-1)).toMatchObject({ kind: "status", text: "Linked to Discord · #audit the repo", link: { action: "open", conversationId: "th-1" } });
    // The save runs on the thread's log, and what the chat held (the seed) isn't sent again.
    const saved = bean.chatThreadSave!.mock.calls.at(-1)![0] as { bindingGeneration?: string; turns?: unknown[] };
    expect(saved.bindingGeneration).toBe("g1");
    expect(saved.turns ?? []).toEqual([]);
    expect(shownChat().querySelector("textarea.bean-input--composer")).not.toBeNull();
    expect(shownChat().querySelector(".bean-chat-linked-chip")!.textContent).toBe("⇄ #audit the repo");
    expect((shownChat().querySelector(".bean-chat-incognito") as HTMLButtonElement).disabled).toBe(true);
    expect(bean.syncedChatGet).toBeUndefined(); // no switch to the synced view
  });

  it("Off the record can't be switched on while a link or its retry waits on Discord (#1579)", async () => {
    bean.setChatIncognito = vi.fn();
    bean.deskContinueLink = vi.fn(async () => ({ unlinked: { threadId: "th-1" } }));
    let answer!: (r: unknown) => void;
    bean.deskContinueRelink = vi.fn(() => new Promise((r) => { answer = r; }));
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    await send("audit the repo");
    await click(shownChat().querySelector(".bean-chat-continue"));
    await click(go());
    await click([...shownChat().querySelectorAll(".bean-chat-link-row button")].find((b) => b.textContent === "Retry link"));
    // The retry is pending: the toggle does nothing.
    await click(shownChat().querySelector(".bean-chat-incognito"));
    expect(bean.setChatIncognito).not.toHaveBeenCalled();
    await act(async () => { answer({ linked: linkedView }); });
    await flush();
    expect(shownChat().querySelector(".bean-chat-linked-chip")!.textContent).toBe("⇄ #audit the repo");
    expect((shownChat().querySelector(".bean-chat-incognito") as HTMLButtonElement).getAttribute("aria-checked")).toBe("false");
    expect(bean.setChatIncognito).not.toHaveBeenCalled();
  });

  it("a thread that opened unlinked offers Retry link; an unknown outcome offers Check again (#1579)", async () => {
    bean.deskContinueLink = vi.fn(async () => ({ unlinked: { threadId: "th-1" } }));
    bean.deskContinueRelink = vi.fn().mockResolvedValueOnce({ unknown: true }).mockResolvedValueOnce({ linked: linkedView });
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    await send("audit the repo");
    await click(shownChat().querySelector(".bean-chat-continue"));
    await click(go());
    const button = (name: string): Element | undefined => [...shownChat().querySelectorAll(".bean-chat-link-row button")].find((b) => b.textContent === name);
    expect(shownChat().textContent).toContain("Thread opened, not linked");
    expect((shownChat().querySelector(".bean-chat-continue") as HTMLButtonElement).title).toBe("Retry the link first.");
    await click(button("Retry link"));
    expect(shownChat().textContent).toContain("Couldn't confirm the link");
    expect(button("Retry link")).toBeUndefined();
    await click(button("Check again"));
    expect(bean.deskContinueRelink).toHaveBeenCalledTimes(2);
    expect(bean.deskContinueLink).toHaveBeenCalledTimes(1); // never a second thread
    expect(shownChat().querySelectorAll(".bean-chat-link-row")).toHaveLength(1);
    expect(shownChat().querySelector(".bean-chat-linked-chip")!.textContent).toBe("⇄ #audit the repo");
  });

  it("an older remote core refusing chatopsStatus asks for a core update, not a bot start (#1330)", async () => {
    const remote = { kind: "remote", host: "me@box", state: "attached" };
    bean.coreStatus = vi.fn(async () => remote);
    bean.chatopsStatus = vi.fn(async () => { throw new Error("Error invoking remote method 'chatopsStatus': Error: chatopsStatus is not allowed over a remote attach."); });
    await act(async () => { render(h(ChatWindow, {}), root); });
    // The core-status hook is per window: an earlier test may already have subscribed it.
    await act(async () => { listeners.onCoreStatus?.(remote); });
    await flush();
    const button = shownChat().querySelector(".bean-chat-continue") as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.title).toBe("Update the core on me@box to continue in Discord.");
    await act(async () => { listeners.onCoreStatus?.({ kind: "local" }); });
  });

  it("with two agent sessions: waits for both to be idle, moves the addressed one with its own exchange, stops the sibling (#1452)", async () => {
    bean.availableClis = vi.fn(async () => ["claude", "codex"]);
    bean.chat = vi.fn(async () => ({ reply: "sure", model: "m" }));
    bean.liveStart = vi.fn().mockResolvedValueOnce({ sessionId: "s1", handedOver: 0 }).mockResolvedValueOnce({ sessionId: "s2", handedOver: 0 });
    bean.liveStop = vi.fn();
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    const ev = async (e: Record<string, unknown>): Promise<void> => {
      await act(async () => { listeners.onLiveEvent!({ seq: 1, ...e }); });
      await flush();
    };
    await send("plan the fix");
    await send("@claude fix it");
    await ev({ sessionId: "s1", agent: "claude", type: "consumed", count: 1 });
    await ev({ sessionId: "s1", agent: "claude", type: "turn", result: "fixed" });
    await send("@codex review it");
    await ev({ sessionId: "s2", agent: "codex", type: "consumed", count: 1 });
    await ev({ sessionId: "s2", agent: "codex", type: "session", receipt: { sessionId: "cx-1", agent: "codex", label: "l" } });
    const button = (): HTMLButtonElement => shownChat().querySelector(".bean-chat-continue") as HTMLButtonElement;
    expect(button().disabled).toBe(true);
    expect(button().title).toBe("Wait for the current turn to finish.");
    await ev({ sessionId: "s2", agent: "codex", type: "turn", result: "lgtm" });
    expect(button().disabled).toBe(false);

    await click(button());
    const go = (): Element | undefined => [...root.querySelectorAll(".bean-continue-card button")].find((b) => b.textContent === "Continue in Discord");
    // A message to Claude lands while the picker is open — not picked up yet, so it isn't busy: submitting
    // rechecks and refuses; so does the consumed→turn-start gap, and once turn-start lights busy.
    bean.liveSend = vi.fn(async () => ({ caughtUp: 0, truncated: false }));
    await send("@claude one more");
    await send("@codex");
    await click(go() ?? button());
    if (go()) await click(go());
    expect(bean.deskContinue).not.toHaveBeenCalled();
    // After consumed clears the unread marker, before turn-start sets busy: both picker and submit still block.
    await ev({ sessionId: "s1", agent: "claude", type: "consumed", count: 1 });
    expect(button().disabled).toBe(true);
    expect(button().title).toBe("Wait for the current turn to finish.");
    if (go()) await click(go());
    expect(bean.deskContinue).not.toHaveBeenCalled();
    await ev({ sessionId: "s1", agent: "claude", type: "turn-start" });
    if (go()) await click(go());
    expect(bean.deskContinue).not.toHaveBeenCalled();
    await ev({ sessionId: "s1", agent: "claude", type: "turn", result: "fixed again" });
    if (!go()) await click(button());
    await click(go());
    expect(bean.deskContinue!.mock.calls[0]![0]).toMatchObject({ sessionId: "s2", lastAsk: "review it", lastFinal: "lgtm" });
    await act(async () => { ack({ ok: true, threadId: "th-1" }); });
    await flush();
    // The host stopped the moved session; the sibling ends here, cleanly.
    expect(bean.liveStop!.mock.calls.map((c) => c[0])).toEqual(["s1"]);
    expect(root.textContent).toContain("Claude Code ended (2 turns)");
  });

  it("expirePending leaves finished cards and receipts alone", () => {
    const items = [
      { kind: "todo", id: "a", todo: { routine: "r", text: "t" }, state: "pending" },
      { kind: "todo", id: "b", todo: { routine: "r", text: "t" }, state: "queued" },
      { kind: "memory", id: "c", saved: [], state: "saved" },
    ] as unknown as ChatItem[];
    expect(expirePending(items).map((it) => ("state" in it ? it.state : undefined))).toEqual(["expired", "queued", "saved"]);
  });
});
