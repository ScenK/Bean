// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { ChatWindow } from "../src/renderer/components/chat/ChatWindow.js";
import { normalizeForSave } from "../src/renderer/components/chat/chat-thread.js";
import { reactionRequest } from "../src/renderer/components/chat/reactions.js";
import { deliveryLabel } from "../src/renderer/components/chat/ChatPanel.js";
import { LOCAL_CORE, roomBean } from "./room-bean.js";

// #1577: a desk chat bound to a Discord thread pulls the thread's rows into its transcript ("via
// Discord"). Since #1891 the core pulls them into the chat's room; here is what the window makes of it.
describe("ChatWindow bound chat", () => {
  const ID = "9a1d7c2e-3b4a-4e6f-8a1b-5c2d3e4f5a6b";
  const GEN = "gen-1";
  const listeners: Record<string, (...args: unknown[]) => void> = {};
  let bean: Record<string, ReturnType<typeof vi.fn>>;
  let chats: ReturnType<typeof roomBean>;
  let root: HTMLDivElement;
  const now = new Date().toISOString();
  const thread = (cursor = 0) => ({
    id: ID, title: "thread", items: [], noteSlug: null,
    binding: { surface: "discord", conversationId: "c1", title: "thread", generation: GEN, cursor, delivery: { state: "ok" } },
  });
  const row = (seq: number, role: string, text: string, name?: string) => ({ seq, via: "discord", row: { role, text, ...(name ? { name } : {}) } });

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
  const pulled = async (rows: unknown[], gen = GEN): Promise<void> => {
    await act(async () => { chats.room(ID).apply({ type: "boundPull", id: String(++pulls), pull: { rows, trimmed: false }, gen, reset: false } as never); });
    await flush();
  };
  let pulls = 0;

  beforeEach(() => {
    bean = {
      ...LOCAL_CORE as never as typeof bean,
      getModel: vi.fn(async () => "m"),
      listProjects: vi.fn(async () => []),
      listSkills: vi.fn(async () => []),
      availableClis: vi.fn(async () => ["claude"]),
      availableModels: vi.fn(async () => []),
      chat: vi.fn(async () => ({ reply: "noted", model: "m" })),
      chatThreadList: vi.fn(async () => [{ id: ID, title: "thread", updatedAt: now, agents: [] as string[], starred: false }]),
      savedChat: vi.fn(async () => thread()),
      chatAttach: vi.fn(),
      chatRelease: vi.fn(),
      homePending: vi.fn(async () => 0),
    };
    chats = roomBean(bean, listeners);
    root = document.createElement("div");
    document.body.appendChild(root);
  });
  afterEach(() => { render(null, root); document.body.innerHTML = ""; localStorage.clear(); });

  it("shows a pull's rows in order as via-Discord rows, each once", async () => {
    await open();
    await pulled([row(1, "user", "from my phone"), row(2, "user", "me too", "Alex"), row(3, "bean", "got it")]);
    const chat = shownChat();
    const text = chat.textContent ?? "";
    expect(text.indexOf("from my phone")).toBeLessThan(text.indexOf("me too"));
    expect(text.indexOf("me too")).toBeLessThan(text.indexOf("got it"));
    expect(chat.querySelector(".bean-dm-via")?.textContent).toBe("via Discord");
    expect([...chat.querySelectorAll(".bean-dm strong")].map((s) => s.textContent)).toEqual(["Alex: "]);
    await pulled([row(3, "bean", "got it")]); // the repeat row isn't doubled
    expect(chat.textContent?.match(/got it/g)).toHaveLength(1);
  });

  it("#1581: the chip follows each pull's delivery — offline with the waiting count, unreachable with its Unlink row, then normal", async () => {
    const say = async (delivery: unknown): Promise<void> => { await act(async () => { chats.bind(ID, { ...thread().binding, delivery } as never); }); await flush(); };
    await open();
    await say({ state: "offline", waiting: 2 });
    const chip = (): string => shownChat().querySelector(".bean-chat-linked-chip")?.textContent ?? "";
    expect(chip()).toContain("#thread · Discord offline · 2 waiting to post");
    expect(shownChat().querySelector(".bean-chat-linked-chip--offline")).not.toBeNull();
    await say({ state: "unreachable" });
    expect(chip()).toContain("thread unreachable");
    expect(shownChat().querySelector(".bean-chat-unreachable")?.textContent).toContain("Can't reach #thread in Discord (deleted or no access).");
    await say({ state: "ok" });
    expect(chip().trim()).toBe("⇄ #thread");
    expect(shownChat().querySelector(".bean-chat-unreachable")).toBeNull();
  });

  it("#1581: an owner change keeps the chip, read-only; Unlink ends it under the generation and the composer comes back", async () => {
    bean.savedChat!.mockResolvedValue({ ...thread(), binding: { ...thread().binding, delivery: { state: "owner-changed" } } });
    bean.chatUnbind = vi.fn(async () => ({ summary: "", reason: "unlinked", title: "thread" }));
    await open();
    expect(shownChat().querySelector("textarea.bean-input--composer")).toBeNull();
    expect(shownChat().querySelector(".bean-chat-owner-changed")?.textContent).toContain("This thread belongs to a different Discord owner now — unlink to keep chatting here.");
    await act(async () => { (shownChat().querySelector(".bean-chat-owner-changed button") as HTMLElement).click(); });
    await flush();
    expect(bean.chatUnbind).toHaveBeenCalledWith(GEN, expect.any(String));
    expect(shownChat().querySelector(".bean-chat-linked-chip")).toBeNull();
    expect(shownChat().querySelector("textarea.bean-input--composer")).not.toBeNull();
    expect(shownChat().textContent).toContain("Unlinked from #thread");
  });

  it("#1581: a plain Continue's pointer reconnects — the pointer goes, the chip shows", async () => {
    const items = [
      { kind: "user", id: "u1", text: "plan my week" }, { kind: "reply", id: "r1", text: "Sure" },
      { kind: "continued", id: "c", surface: "discord", conversationId: "c1", title: "thread" },
    ];
    bean.savedChat!.mockResolvedValue({ id: ID, title: "thread", items, noteSlug: null });
    bean.chatThreadGet = vi.fn(async () => ({ id: ID, title: "thread", items: [], noteSlug: null, reconnectable: true }));
    bean.chatReconnect = vi.fn(async () => ({ linked: { ...thread(7).binding } }));
    await open();
    expect(shownChat().querySelector("textarea.bean-input--composer")).toBeNull();
    const button = [...shownChat().querySelectorAll(".bean-chat-continued button")].find((b) => b.textContent === "Reconnect here") as HTMLElement;
    expect([...shownChat().querySelectorAll(".bean-chat-continued button")].map((b) => b.textContent)).toEqual(["Reconnect here", "View thread"]);
    await act(async () => { button.click(); });
    await flush();
    expect(bean.chatReconnect).toHaveBeenCalledWith("c1", expect.any(String));
    await act(async () => { chats.bind(ID, thread(7).binding as never); });
    await flush();
    expect(shownChat().querySelector(".bean-chat-continued")).toBeNull();
    expect(shownChat().querySelector(".bean-chat-linked-chip")?.textContent).toContain("#thread");
    expect(chats.items().some((it) => it.kind === "continued")).toBe(false);
  });

  it("#1589: an agent-mode Continue's pointer reconnects with its thread's session to Continue live; the listing re-reads", async () => {
    const items = [{ kind: "user", id: "u1", text: "fix the build" }, { kind: "continued", id: "c", surface: "discord", conversationId: "c1", title: "thread" }];
    bean.savedChat!.mockResolvedValue({ id: ID, title: "thread", items, noteSlug: null });
    bean.chatThreadGet = vi.fn(async () => ({ id: ID, title: "thread", items: [], noteSlug: null, reconnectable: true }));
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
    chats.live(mountId, { sessionId: "s9", agent: "claude", type: "started", projectPath: "/proj", handedOver: 0 }); // before this window was here
    await act(async () => { listeners.onLiveEvent!({ sessionId: "s9", agent: "claude", mountId, seq: 9, type: "turn", result: "done while you were away" }); });
    await flush();
    expect(shownChat().textContent).toContain("done while you were away");
  });

  it("#1583: with two sessions open, the one Discord doesn't steer says so; Steer from Discord switches both", async () => {
    bean.liveBoundAttach = vi.fn(async () => ({
      sessions: [{ sessionId: "s9", cli: "claude", busy: false, turns: 0, projectPath: "/proj" }, { sessionId: "s8", cli: "codex", busy: false, turns: 0, projectPath: "/proj" }],
      threadAgent: { sessionId: "s9", cli: "claude" },
    }));
    bean.availableClis = vi.fn(async () => ["claude", "codex"]);
    bean.liveBoundSelect = vi.fn(async () => ({ threadAgent: { sessionId: "s8", cli: "codex" } }));
    await open();
    for (const [sessionId, agent] of [["s9", "claude"], ["s8", "codex"]]) chats.live(bean.chatAttach!.mock.calls.at(-1)![0], { sessionId, agent, type: "started", projectPath: "/proj", handedOver: 0, waiting: true });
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
    bean.savedChat = vi.fn(async () => ({ ...thread(), items: [receipt("claude", "cli-a"), receipt("codex", "cli-b")] }));
    bean.availableClis = vi.fn(async () => ["claude", "codex"]);
    bean.listProjects = vi.fn(async () => [{ name: "p", path: "/proj" }]);
    const open2: Array<{ sessionId: string; cli: string; busy: boolean; turns: number; projectPath: string }> = [];
    bean.liveBoundAttach = vi.fn(async () => ({ sessions: [...open2], ...(open2[0] ? { threadAgent: { sessionId: open2[0].sessionId, cli: open2[0].cli } } : {}) }));
    bean.liveSend = vi.fn(() => ({ caughtUp: 0, truncated: false }));
    const ids: Record<string, string> = { "cli-a": "s1", "cli-b": "s2" };
    bean.liveResume = vi.fn((cliId: string, mountId: string) => {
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
    bean.roomSubscribe = vi.fn(async (_id: string, { mountId }: { mountId: string }) => {
      if (mountId === old) throw new Error("Error invoking remote method 'bean:room-subscribe': Error: unknown chat session");
    });
    try {
      await act(async () => { listeners.onCoreStatus!({ kind: "remote", host: "me@box", state: "attached" }); });
      await flush();
      const fresh = bean.chatAttach!.mock.calls.at(-1)![0];
      expect(fresh).not.toBe(old);
      expect(bean.roomSubscribe).toHaveBeenLastCalledWith(ID, expect.objectContaining({ mountId: fresh }));
      await flush();
      expect(bean.liveBoundAttach).toHaveBeenLastCalledWith(fresh);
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
    bean.roomSubscribe = vi.fn(async (_id: string, { mountId }: { mountId: string }) => {
      if (mountId === old) throw new Error("unknown chat session");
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
