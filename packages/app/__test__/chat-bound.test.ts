// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { ChatWindow } from "../src/renderer/components/chat/ChatWindow.js";
import { normalizeForSave, TRIM_NOTICE } from "../src/renderer/components/chat/chat-thread.js";
import { reactionRequest } from "../src/renderer/components/chat/reactions.js";
import { deliveryLabel } from "../src/renderer/components/chat/ChatPanel.js";

// #1577: a desk chat bound to a Discord thread pulls the thread's rows into its transcript ("via
// Discord") and sends its model history as keyed deltas, like Home on the main log.
describe("ChatWindow bound chat", () => {
  const ID = "9a1d7c2e-3b4a-4e6f-8a1b-5c2d3e4f5a6b";
  const GEN = "gen-1";
  const listeners: Record<string, (...args: unknown[]) => void> = {};
  let bean: Record<string, ReturnType<typeof vi.fn>>;
  let root: HTMLDivElement;
  const now = new Date().toISOString();
  const thread = (cursor = 0) => ({
    id: ID, title: "thread", items: [], noteSlug: null,
    binding: { surface: "discord", conversationId: "c1", title: "thread", generation: GEN, cursor, delivery: { state: "ok" } },
  });
  const row = (seq: number, role: string, text: string, name?: string) => ({ seq, via: "discord", row: { role, text, ...(name ? { name } : {}) } });
  const page = (rows: unknown[], cursor: number, extra: Record<string, unknown> = {}) => ({ rows, cursor, trimmed: false, generation: GEN, ...extra });

  const flush = async (): Promise<void> => { await act(async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); }); };
  const shownChat = (): Element => root.querySelector(".bean-chat:not([hidden])")!;
  const open = async (): Promise<void> => {
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    const r = [...root.querySelectorAll(".bean-chat-sidebar-row")].find((b) => b.textContent?.includes("thread"));
    await act(async () => { (r!.querySelector(".bean-chat-sidebar-open") as HTMLElement ?? r as HTMLElement).click(); });
    await flush();
  };
  const send = async (text: string): Promise<void> => {
    const ta = shownChat().querySelector("textarea.bean-input--composer") as HTMLTextAreaElement;
    ta.value = text;
    await act(async () => { ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    await flush();
  };
  const ping = async (): Promise<void> => {
    await act(async () => { listeners.onChatMainChanged!(bean.chatAttach!.mock.calls.at(-1)![0]); });
    await flush();
  };

  beforeEach(() => {
    bean = {
      getModel: vi.fn(async () => "m"),
      listProjects: vi.fn(async () => []),
      listSkills: vi.fn(async () => []),
      availableClis: vi.fn(async () => ["claude"]),
      availableModels: vi.fn(async () => []),
      chat: vi.fn(async () => ({ reply: "noted", model: "m" })),
      chatThreadList: vi.fn(async () => [{ id: ID, title: "thread", updatedAt: now, agents: [] as string[], starred: false }]),
      chatThreadSave: vi.fn(async (req: { id: string; title: string }) => ({ id: req.id, title: req.title, updatedAt: new Date().toISOString() })),
      chatThreadGet: vi.fn(async () => thread()),
      chatAttach: vi.fn(),
      chatRelease: vi.fn(),
      setChatIncognito: vi.fn(),
      rememberOnClose: vi.fn(),
      homePending: vi.fn(async () => 0),
      chatMainSince: vi.fn(async () => ({ rows: [], cursor: 0, trimmed: false })),
      chatBoundSince: vi.fn(async () => page([], 0)),
    };
    (window as unknown as { bean: unknown }).bean = new Proxy(bean, {
      get: (t, k: string) => t[k] ?? (k === "chatThreadTake" && t.chatThreadGet ? (id: string, mountId: string) => (t.chatThreadGet as (...a: string[]) => unknown)(id, mountId) : k.startsWith("on") ? (cb: (...a: unknown[]) => void) => { listeners[k] = cb; } : async () => undefined),
    });
    root = document.createElement("div");
    document.body.appendChild(root);
  });
  afterEach(() => { render(null, root); document.body.innerHTML = ""; localStorage.clear(); });

  it("applies a multi-page pull in order as via-Discord rows, adds nothing on a repeat, and saves the cursor with the generation", async () => {
    bean.chatBoundSince!
      .mockResolvedValueOnce(page([row(1, "user", "from my phone"), row(2, "user", "me too", "Alex")], 2, { hasMore: true }))
      .mockResolvedValueOnce(page([row(3, "bean", "got it")], 3))
      .mockResolvedValue(page([row(3, "bean", "got it")], 3));
    await open();
    expect(bean.chatBoundSince!.mock.calls.slice(0, 2).map((c) => [c[0], c[1]])).toEqual([[0, GEN], [2, GEN]]);
    expect(bean.chatMainSince).not.toHaveBeenCalled();
    const chat = shownChat();
    await vi.waitFor(() => expect(chat.textContent).toContain("got it"));
    const text = chat.textContent ?? "";
    expect(text.indexOf("from my phone")).toBeLessThan(text.indexOf("me too"));
    expect(text.indexOf("me too")).toBeLessThan(text.indexOf("got it"));
    expect(chat.querySelector(".bean-dm-via")?.textContent).toBe("via Discord");
    expect([...chat.querySelectorAll(".bean-dm strong")].map((s) => s.textContent)).toEqual(["Alex: "]);
    await vi.waitFor(() => expect(bean.chatThreadSave!.mock.calls.at(-1)?.[0]).toMatchObject({ bindingGeneration: GEN, bindingCursor: 3 }));
    expect(bean.chatThreadSave!.mock.calls.at(-1)?.[0]).not.toHaveProperty("mainCursor");

    await ping(); // the repeat row isn't doubled
    expect(chat.textContent?.match(/got it/g)).toHaveLength(1);
  });

  it("ignores an answer for an older generation, and shows the trim notice on reset with a fresh seq dedupe", async () => {
    bean.chatBoundSince!
      .mockResolvedValueOnce(page([row(5, "user", "first")], 5))
      .mockResolvedValueOnce({ ...page([row(6, "user", "stale")], 6), generation: "gen-0" })
      .mockResolvedValueOnce(page([], 1, { reset: true }))
      .mockResolvedValueOnce(page([row(5, "user", "after reset")], 5));
    await open();
    await ping();
    expect(shownChat().textContent).not.toContain("stale");
    await ping();
    expect(shownChat().textContent).toContain(TRIM_NOTICE);
    await ping();
    expect(bean.chatBoundSince!.mock.calls.at(-1)?.[0]).toBe(1);
    expect(shownChat().textContent).toContain("after reset"); // seq 5 again, under the new dedupe
  });

  it("sends keyed deltas with its generation — pulled rows never ride — and goes on unbound when the host says so", async () => {
    bean.chatThreadGet!.mockResolvedValue({ ...thread(), items: [{ kind: "user", id: "old", text: "before" }] });
    bean.chatBoundSince!.mockResolvedValueOnce(page([row(1, "user", "from my phone"), row(2, "bean", "got it")], 2));
    bean.chat!.mockResolvedValueOnce({ reply: "sure", model: "m" }).mockResolvedValueOnce({ reply: "ok", model: "m", unbound: true });
    await open();
    await send("hello");
    const first = bean.chat!.mock.calls[0]![0] as { history: unknown[]; delta?: Array<{ content: string }>; bindingGeneration?: string };
    expect(first).toMatchObject({ history: [], delta: [], bindingGeneration: GEN });
    await send("again");
    const second = bean.chat!.mock.calls[1]![0] as { delta?: Array<{ content: string }> };
    expect((second.delta ?? []).map((t) => t.content).join("\n")).not.toMatch(/from my phone|got it/);
    await send("third"); // unbound now: an ordinary chat's history, no generation
    const third = bean.chat!.mock.calls[2]![0] as { history: Array<{ content: string }>; delta?: unknown; bindingGeneration?: string };
    expect(third.delta).toBeUndefined();
    expect(third.bindingGeneration).toBeUndefined();
    expect(third.history.map((t) => t.content)).toContain("before");
  });

  it("#1581: the chip follows each pull's delivery — offline with the waiting count, unreachable with its Unlink row, then normal", async () => {
    bean.chatBoundSince!
      .mockResolvedValueOnce(page([], 0, { delivery: { state: "offline", waiting: 2 } }))
      .mockResolvedValueOnce(page([], 0, { delivery: { state: "unreachable" } }))
      .mockResolvedValueOnce(page([], 0, { delivery: { state: "ok" } }));
    await open();
    const chip = (): string => shownChat().querySelector(".bean-chat-linked-chip")?.textContent ?? "";
    expect(chip()).toContain("#thread · Discord offline · 2 waiting to post");
    expect(shownChat().querySelector(".bean-chat-linked-chip--offline")).not.toBeNull();
    await ping();
    expect(chip()).toContain("thread unreachable");
    expect(shownChat().querySelector(".bean-chat-unreachable")?.textContent).toContain("Can't reach #thread in Discord (deleted or no access).");
    await ping();
    expect(chip().trim()).toBe("⇄ #thread");
    expect(shownChat().querySelector(".bean-chat-unreachable")).toBeNull();
  });

  it("#1581: an owner change keeps the chip, read-only; Unlink ends it under the generation and the composer comes back", async () => {
    bean.chatThreadGet!.mockResolvedValue({ ...thread(), binding: { ...thread().binding, delivery: { state: "owner-changed" } } });
    bean.chatUnbind = vi.fn(async () => ({ summary: "", reason: "unlinked", title: "thread" }));
    await open();
    expect(shownChat().querySelector("textarea.bean-input--composer")).toBeNull();
    expect(shownChat().querySelector(".bean-chat-owner-changed")?.textContent).toContain("This thread belongs to a different Discord owner now — unlink to keep chatting here.");
    expect(bean.chatBoundSince).not.toHaveBeenCalled();
    await act(async () => { (shownChat().querySelector(".bean-chat-owner-changed button") as HTMLElement).click(); });
    await flush();
    expect(bean.chatUnbind).toHaveBeenCalledWith(GEN, expect.any(String));
    expect(shownChat().querySelector(".bean-chat-linked-chip")).toBeNull();
    expect(shownChat().querySelector("textarea.bean-input--composer")).not.toBeNull();
    expect(shownChat().textContent).toContain("Unlinked from #thread");
  });

  it("#1581: a plain Continue's pointer reconnects — the pointer goes, the chip shows, and nothing it held is sent again", async () => {
    const items = [
      { kind: "user", id: "u1", text: "plan my week" }, { kind: "reply", id: "r1", text: "Sure" },
      { kind: "continued", id: "c", surface: "discord", conversationId: "c1", title: "thread" },
    ];
    bean.chatThreadGet!.mockResolvedValue({ id: ID, title: "thread", items, noteSlug: null, reconnectable: true });
    bean.chatReconnect = vi.fn(async () => ({ linked: { ...thread(7).binding } }));
    bean.chatBoundSince!.mockResolvedValue(page([row(8, "user", "later, in discord")], 8));
    await open();
    expect(shownChat().querySelector("textarea.bean-input--composer")).toBeNull();
    const button = [...shownChat().querySelectorAll(".bean-chat-continued button")].find((b) => b.textContent === "Reconnect here") as HTMLElement;
    expect([...shownChat().querySelectorAll(".bean-chat-continued button")].map((b) => b.textContent)).toEqual(["Reconnect here", "View thread"]);
    await act(async () => { button.click(); });
    await flush();
    expect(bean.chatReconnect).toHaveBeenCalledWith("c1", expect.any(String));
    expect(bean.chatBoundSince!.mock.calls[0]?.[0]).toBe(7);
    expect(shownChat().querySelector(".bean-chat-continued")).toBeNull();
    expect(shownChat().querySelector(".bean-chat-linked-chip")?.textContent).toContain("#thread");
    await vi.waitFor(() => expect(shownChat().textContent).toContain("later, in discord"));
    await vi.waitFor(() => expect(bean.chatThreadSave!.mock.calls.at(-1)?.[0]).toMatchObject({ bindingGeneration: GEN, bindingCursor: 8 }));
    const saved = bean.chatThreadSave!.mock.calls.at(-1)![0] as { items: Array<{ kind: string }>; turns?: unknown[] };
    expect(saved.items.some((it) => it.kind === "continued")).toBe(false);
    expect(saved.turns ?? []).toEqual([]);
    await send("next");
    expect((bean.chat!.mock.calls[0]![0] as { delta?: Array<{ content: string }> }).delta?.map((t) => t.content).join("\n") ?? "").not.toMatch(/plan my week|Sure/);
  });

  it("#1589: an agent-mode Continue's pointer reconnects with its thread's session to Continue live; the listing re-reads", async () => {
    const items = [{ kind: "user", id: "u1", text: "fix the build" }, { kind: "continued", id: "c", surface: "discord", conversationId: "c1", title: "thread" }];
    bean.chatThreadGet!.mockResolvedValue({ id: ID, title: "thread", items, noteSlug: null, reconnectable: true });
    bean.chatReconnect = vi.fn(async () => ({ linked: { ...thread(7).binding }, session: { agent: "claude", sessionId: "s1" } }));
    const list = vi.fn(async () => []);
    (bean as Record<string, unknown>).syncedChatList = list;
    await open();
    const lists = list.mock.calls.length;
    const button = [...shownChat().querySelectorAll(".bean-chat-continued button")].find((b) => b.textContent === "Reconnect here") as HTMLElement;
    await act(async () => { button.click(); });
    await flush();
    expect(shownChat().textContent).toContain("Claude Code session from #thread");
    expect(list.mock.calls.length).toBeGreaterThan(lists);
  });

  it("#1582: a reopened linked chat takes back its host-held agent session — the banner shows it, and a live event reaches it", async () => {
    bean.liveBoundAttach = vi.fn(async () => ({ sessions: [{ sessionId: "s9", cli: "claude", busy: true, turns: 2, projectPath: "/proj" }] }));
    await open();
    const mountId = bean.chatAttach!.mock.calls.at(-1)![0];
    expect(bean.liveBoundAttach).toHaveBeenCalledWith(mountId);
    expect(shownChat().querySelector(".bean-agent-banner")?.textContent).toContain("Claude");
    await act(async () => { listeners.onLiveEvent!({ sessionId: "s9", agent: "claude", mountId, seq: 9, type: "turn", result: "done while you were away" }); });
    await flush();
    expect(shownChat().textContent).toContain("done while you were away");
  });

  it("#1583: a reopened linked chat shows what its session said meanwhile once, under one 'While you were away' row; a final the desk holds is never sent or added again", async () => {
    bean.liveBoundAttach = vi.fn(async () => ({ sessions: [{ sessionId: "s9", cli: "claude", busy: false, turns: 1, projectPath: "/proj" }], threadAgent: { sessionId: "s9", cli: "claude" } }));
    const live = (seq: number, n: number | "end", text: string, role = "agent") => ({ seq, via: "discord", row: { role, text, ...(role === "agent" ? { agent: "claude" } : {}) }, turnKey: `live:s9:${n}` });
    bean.chatBoundSince!
      .mockResolvedValueOnce(page([row(1, "user", "from my phone"), live(2, 1, "done while closed")], 2, { hasMore: true }))
      .mockResolvedValueOnce(page([live(3, "end", "Claude Code session ended", "status")], 3))
      .mockResolvedValue(page([], 3));
    await open();
    await vi.waitFor(() => expect(shownChat().textContent).toContain("While you were away · 3"));
    const mountId = bean.chatAttach!.mock.calls.at(-1)![0];
    // A turn the desk sees live: its reply carries the key, the save leaves it to the host, a pulled copy is dropped.
    await act(async () => { listeners.onLiveEvent!({ sessionId: "s9", agent: "claude", mountId, seq: 2, type: "turn", result: "seen at the desk", key: "live:s9:2" }); });
    await flush();
    bean.chatBoundSince!.mockResolvedValue(page([live(4, 2, "seen at the desk")], 4));
    await ping();
    expect(shownChat().textContent!.split("seen at the desk").length - 1).toBe(1);
    expect(shownChat().textContent!.split("done while closed").length - 1).toBe(1);
    expect(shownChat().textContent).toContain("While you were away · 3"); // later pulls aren't counted as away
    await vi.waitFor(() => expect(bean.chatThreadSave).toHaveBeenCalled());
    for (const [req] of bean.chatThreadSave!.mock.calls as Array<[{ turns?: Array<{ content: string }> }]>) {
      expect((req.turns ?? []).map((t) => t.content).join("\n")).not.toContain("seen at the desk");
    }
  });

  it("#1583: with two sessions open, the one Discord doesn't steer says so; Steer from Discord switches both", async () => {
    bean.liveBoundAttach = vi.fn(async () => ({
      sessions: [{ sessionId: "s9", cli: "claude", busy: false, turns: 0, projectPath: "/proj" }, { sessionId: "s8", cli: "codex", busy: false, turns: 0, projectPath: "/proj" }],
      threadAgent: { sessionId: "s9", cli: "claude" },
    }));
    bean.availableClis = vi.fn(async () => ["claude", "codex"]);
    bean.liveBoundSelect = vi.fn(async () => ({ threadAgent: { sessionId: "s8", cli: "codex" } }));
    await open();
    const chip = (name: string) => [...shownChat().querySelectorAll(".bean-agent-roster-chip")].find((c) => c.textContent!.includes(name))!;
    await vi.waitFor(() => expect(chip("Codex").textContent).toContain("Not in #thread"));
    expect(chip("Claude").textContent).toContain("on this Mac");
    expect(chip("Claude").textContent).not.toContain("Not in");
    await act(async () => { ([...chip("Codex").querySelectorAll("button")].find((b) => b.textContent === "Steer from Discord") as HTMLElement).click(); });
    await flush();
    expect(bean.liveBoundSelect).toHaveBeenCalledWith("s8", GEN, bean.chatAttach!.mock.calls.at(-1)![0]);
    expect(chip("Claude").textContent).toContain("Not in #thread");
    expect(chip("Codex").textContent).not.toContain("Not in");
  });

  it("#1583: resuming two agents in a linked chat (their `started` before the IPC reply) still shows which one Discord steers", async () => {
    const receipt = (agent: string, id: string) => ({ kind: "status", id: `st-${agent}`, text: "ended", tone: "info", receipt: { sessionId: id, agent, label: `${agent} · x` } });
    bean.chatThreadGet = vi.fn(async () => ({ ...thread(), items: [receipt("claude", "cli-a"), receipt("codex", "cli-b")] }));
    bean.availableClis = vi.fn(async () => ["claude", "codex"]);
    bean.listProjects = vi.fn(async () => [{ name: "p", path: "/proj" }]);
    const open2: Array<{ sessionId: string; cli: string; busy: boolean; turns: number; projectPath: string }> = [];
    bean.liveBoundAttach = vi.fn(async () => ({ sessions: [...open2], ...(open2[0] ? { threadAgent: { sessionId: open2[0].sessionId, cli: open2[0].cli } } : {}) }));
    bean.liveSend = vi.fn(async () => ({ caughtUp: 0, truncated: false }));
    const ids: Record<string, string> = { "cli-a": "s1", "cli-b": "s2" };
    bean.liveResume = vi.fn(async (cliId: string, mountId: string) => {
      const sessionId = ids[cliId]!, agent = cliId === "cli-a" ? "claude" : "codex";
      open2.push({ sessionId, cli: agent, busy: false, turns: 0, projectPath: "/proj" });
      // The host's `started` lands before this reply — the renderer doesn't know the session yet.
      listeners.onLiveEvent!({ sessionId, agent, mountId, seq: 1, type: "started", projectPath: "/proj", handedOver: 0, waiting: true });
      return { sessionId, agent, projectPath: "/proj" };
    });
    await open();
    // Continue live on each ended session's row.
    for (let i = 0; i < 2; i++) {
      const btn = [...shownChat().querySelectorAll("button")].find((b) => b.textContent?.includes("Continue live") && !(b as HTMLButtonElement).disabled) as HTMLElement;
      await act(async () => { btn.click(); });
      await flush();
    }
    expect(bean.liveResume).toHaveBeenCalledTimes(2);
    const chip = (name: string) => [...shownChat().querySelectorAll(".bean-agent-roster-chip")].find((c) => c.textContent!.includes(name))!;
    await vi.waitFor(() => expect(chip("Codex").textContent).toContain("Not in #thread"));
    expect(chip("Claude").textContent).not.toContain("Not in");
    expect(chip("Codex").querySelector("button")?.textContent).toBe("Steer from Discord");
  });

  it("#1582: a reconnect after the core released the chat's mount (grace expired) reopens the thread in a fresh mount and takes its session back", async () => {
    bean.liveBoundAttach = vi.fn(async () => ({ sessions: [{ sessionId: "s9", cli: "claude", busy: true, turns: 0, projectPath: "/proj" }] }));
    await open();
    const old = bean.chatAttach!.mock.calls.at(-1)![0];
    bean.chatThreadGet!.mockImplementation(async (_id: string, mountId: string) => {
      if (mountId === old) throw new Error("Error invoking remote method 'bean:chat-thread-get': Error: unknown chat session");
      return thread();
    });
    try {
      await act(async () => { listeners.onCoreStatus!({ kind: "remote", host: "me@box", state: "attached" }); });
      await flush();
      const fresh = bean.chatAttach!.mock.calls.at(-1)![0];
      expect(fresh).not.toBe(old);
      expect(bean.chatThreadGet).toHaveBeenLastCalledWith(ID, fresh);
      expect(bean.liveBoundAttach).toHaveBeenLastCalledWith(fresh);
      await flush();
      expect(shownChat().querySelector(".bean-agent-banner")?.textContent).toContain("Claude");
    } finally {
      await act(async () => { listeners.onCoreStatus!({ kind: "local" }); });
    }
  });

  it("#1582: a draft holds the expired chat — no remount until Reopen, so nothing unsent is lost", async () => {
    bean.liveBoundAttach = vi.fn(async () => ({ sessions: [] }));
    await open();
    const old = bean.chatAttach!.mock.calls.at(-1)![0];
    const ta = shownChat().querySelector("textarea.bean-input--composer") as HTMLTextAreaElement;
    await act(async () => { ta.value = "half-typed"; ta.dispatchEvent(new Event("input", { bubbles: true })); });
    bean.chatThreadGet!.mockImplementation(async (_id: string, mountId: string) => {
      if (mountId === old) throw new Error("unknown chat session");
      return thread();
    });
    try {
      await act(async () => { listeners.onCoreStatus!({ kind: "remote", host: "me@box", state: "attached" }); });
      await flush();
      expect(bean.chatAttach!.mock.calls.at(-1)![0]).toBe(old); // still the same chat
      expect((shownChat().querySelector("textarea.bean-input--composer") as HTMLTextAreaElement).value).toBe("half-typed");
      const reopen = shownChat().querySelector(".bean-chat-reopen button") as HTMLButtonElement;
      await act(async () => { reopen.click(); });
      await flush();
      const fresh = bean.chatAttach!.mock.calls.at(-1)![0];
      expect(fresh).not.toBe(old);
      expect(bean.liveBoundAttach).toHaveBeenLastCalledWith(fresh);
    } finally {
      await act(async () => { listeners.onCoreStatus!({ kind: "local" }); });
    }
  });

  it("#1581: deliveryLabel", () => {
    expect(deliveryLabel({ state: "offline", waiting: 3 })).toBe("Discord offline · 3 waiting to post");
    expect(deliveryLabel({ state: "offline", waiting: 0 })).toBe("Discord offline");
    expect(deliveryLabel({ state: "unreachable" })).toBe("thread unreachable");
    expect(deliveryLabel({ state: "owner-changed" })).toBe("owner changed");
  });

  it("a bound row takes no reactions: `main:<seq>` names Home's log", () => {
    const dm = { kind: "dm", id: "d", seq: 3, via: "discord", role: "bean", text: "got it" } as const;
    expect(reactionRequest(dm)?.messageId).toBe("main:3");
    expect(reactionRequest({ ...dm, gen: GEN })).toBeUndefined();
  });

  it("a save keeps a bound row's generation, speaker and live key", () => {
    const it = { kind: "dm", id: "d", seq: 4, via: "discord", role: "user", text: "hi", gen: GEN, name: "Alex", turnKey: "live:x", extra: 1 };
    expect(normalizeForSave([it as never])).toEqual([{ kind: "dm", id: "d", seq: 4, via: "discord", role: "user", text: "hi", gen: GEN, name: "Alex", turnKey: "live:x" }]);
  });
});
