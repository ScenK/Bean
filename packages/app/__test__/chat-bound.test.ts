// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { ChatWindow } from "../src/renderer/components/chat/ChatWindow.js";
import { normalizeForSave, TRIM_NOTICE } from "../src/renderer/components/chat/chat-thread.js";
import { reactionRequest } from "../src/renderer/components/chat/reactions.js";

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
      get: (t, k: string) => t[k] ?? (k.startsWith("on") ? (cb: (...a: unknown[]) => void) => { listeners[k] = cb; } : async () => undefined),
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
