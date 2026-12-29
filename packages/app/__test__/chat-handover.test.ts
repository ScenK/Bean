// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { KEEP_REASONS } from "@bean/host";
import { ChatWindow } from "../src/renderer/components/chat/ChatWindow.js";
import { heldText } from "../src/renderer/components/chat/held-chat.js";

// One chat on two devices: the window lets an idle chat go, shows it read-only, and takes it back.
describe("a chat that moves between devices", () => {
  const HOME = "4f1d7c2e-3b4a-4e6f-8a1b-5c2d3e4f5a6b";
  const OTHER = "9f1d7c2e-3b4a-4e6f-8a1b-5c2d3e4f5a6b";
  const listeners: Record<string, (...args: unknown[]) => void> = {};
  let bean: Record<string, ReturnType<typeof vi.fn>>;
  let root: HTMLDivElement;
  const idOf = (target: string): string => (target === "home" ? HOME : target);
  const thread = (target: string, text: string) => ({
    id: idOf(target), title: target === "home" ? "Home" : "other chat", items: [{ kind: "reply", id: "item-1", text }], noteSlug: null,
    ...(target === "home" ? { home: { posts: [] } } : {}),
  });
  const held = (target: string, why = "open") => ({ held: { by: "phone", why }, thread: thread(target, "as last saved") });

  const flush = async (): Promise<void> => { await act(async () => { for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0)); }); };
  const shownChat = (): Element => root.querySelector(".bean-chat:not([hidden])")!;
  const composer = (): HTMLTextAreaElement => shownChat().querySelector("textarea.bean-input--composer") as HTMLTextAreaElement;
  const usable = (): boolean => !composer().closest("[hidden]");
  const away = (): Element | null => shownChat().querySelector(".bean-chat-away");
  const click = async (el: Element | null | undefined): Promise<void> => {
    if (!el) throw new Error("no element");
    await act(async () => { (el as HTMLElement).click(); });
    await flush();
  };
  const type = async (text: string): Promise<void> => {
    await act(async () => { composer().value = text; composer().dispatchEvent(new Event("input", { bubbles: true })); });
  };
  const send = async (text: string): Promise<void> => {
    await type(text);
    await act(async () => { composer().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    await flush();
  };
  const homeRow = (): Element | null => root.querySelector(".bean-chat-sidebar-home .bean-chat-sidebar-open");
  const otherRow = (): Element | undefined => [...root.querySelectorAll(".bean-chat-sidebar-row")].find((b) => b.textContent?.includes("other chat"))
    ?.querySelector(".bean-chat-sidebar-open") ?? undefined;
  /** The chat on screen: the last one this window opened. */
  const mount = (): string => bean.chatAttach!.mock.calls.at(-1)![0] as string;
  const ask = async (m = mount()): Promise<void> => { await act(async () => { listeners.onChatHandover!(m); }); await flush(); };
  const reattach = async (): Promise<void> => {
    await act(async () => { listeners.onCoreStatus!({ kind: "remote", host: "me@box", state: "attached" }); });
    await flush();
  };
  const openWindow = async (row: () => Element | null | undefined): Promise<void> => {
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    await click(row());
  };

  beforeEach(() => {
    bean = {
      getModel: vi.fn(async () => "m"),
      listProjects: vi.fn(async () => []),
      listSkills: vi.fn(async () => []),
      availableClis: vi.fn(async () => ["claude"]),
      availableModels: vi.fn(async () => []),
      chat: vi.fn(async () => ({ reply: "noted", model: "m" })),
      chatThreadList: vi.fn(async () => [{ id: OTHER, title: "other chat", updatedAt: new Date().toISOString(), agents: [], starred: false }]),
      chatThreadSave: vi.fn(async (req: { id: string; title: string }) => ({ id: req.id, title: req.title, updatedAt: new Date().toISOString() })),
      chatThreadGet: vi.fn(async (target: string) => thread(target, "from chatThreadGet")),
      chatThreadTake: vi.fn(async (target: string, _m: string, lookOnly?: boolean) => (lookOnly ? held(target) : thread(target, "restored reply"))),
      chatYield: vi.fn(async (_m: string, keep?: string) => keep === undefined),
      chatAttach: vi.fn(),
      chatRelease: vi.fn(),
      rememberOnClose: vi.fn(),
      homePending: vi.fn(async () => 0),
      liveStop: vi.fn(async () => {}),
    };
    (window as unknown as { bean: unknown }).bean = new Proxy(bean, {
      get: (t, k: string) => t[k] ?? (k.startsWith("on") ? (cb: (...a: unknown[]) => void) => { listeners[k] = cb; } : async () => undefined),
    });
    root = document.createElement("div");
    document.body.appendChild(root);
  });
  afterEach(async () => {
    await act(async () => { listeners.onCoreStatus?.({ kind: "local" }); });
    render(null, root); document.body.innerHTML = ""; localStorage.clear();
  });

  it.each([["Home", "home", homeRow], ["a saved chat", OTHER, otherRow]] as const)("%s, idle: saved, let go, shown read-only, and back with Take back", async (_n, target, row) => {
    await openWindow(row);
    await send("one more thing");
    const first = mount();
    await ask();
    // Everything said is saved before the core may hand it on.
    const save = bean.chatThreadSave!.mock.calls.findLastIndex((c) => c[1] === first);
    expect(JSON.stringify(bean.chatThreadSave!.mock.calls[save]![0])).toContain("noted");
    expect(bean.chatYield).toHaveBeenLastCalledWith(first);
    expect(bean.chatThreadSave!.mock.invocationCallOrder[save]!).toBeLessThan(bean.chatYield!.mock.invocationCallOrder.at(-1)!);
    expect(bean.chatThreadTake).toHaveBeenLastCalledWith(target, mount(), true);
    expect(mount()).not.toBe(first);
    expect(away()!.textContent).toBe("Open on your phone. Take back");
    expect(shownChat().textContent).toContain("as last saved");
    expect(usable()).toBe(false);
    // Coming back to the window doesn't pull it off the other device.
    const takes = bean.chatThreadTake!.mock.calls.length;
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    await flush();
    expect(bean.chatThreadTake).toHaveBeenCalledTimes(takes);

    await click(away()!.querySelector("button"));
    expect(bean.chatThreadTake!.mock.calls.at(-1)).toEqual([target, mount(), undefined]);
    expect(away()).toBeNull();
    expect(usable()).toBe(true);
    const n = bean.chat!.mock.calls.length;
    await send("and we go on");
    expect(bean.chat).toHaveBeenCalledTimes(n + 1);
  });

  it("an unsent message, a waiting card or a running task keeps the chat here, as it was", async () => {
    await openWindow(otherRow);
    await type("half a thou");
    await ask();
    expect(bean.chatYield).toHaveBeenLastCalledWith(mount(), "draft");
    expect(composer().value).toBe("half a thou");
    expect(usable()).toBe(true);

    let answer!: (v: unknown) => void;
    bean.chat!.mockImplementationOnce(() => new Promise((r) => { answer = r; }));
    await send("think hard");
    await ask();
    expect(bean.chatYield).toHaveBeenLastCalledWith(mount(), "working");
    await act(async () => { answer({ reply: "on it", model: "m", proposedDelegate: { projectPath: "/p", instruction: "audit", composedPrompt: "audit" } }); });
    await flush();
    await ask();
    expect(bean.chatYield).toHaveBeenLastCalledWith(mount(), "card");
    expect(bean.chatThreadTake!.mock.calls.some((c) => c[2] === true)).toBe(false);
    expect(usable()).toBe(true);
  });

  it("a failed save keeps the chat here", async () => {
    await openWindow(otherRow);
    await send("one more thing");
    bean.chatThreadSave!.mockRejectedValue(new Error("disk full"));
    await send("and another");
    await ask();
    expect(bean.chatYield).toHaveBeenLastCalledWith(mount(), "open");
    expect(usable()).toBe(true);
  });

  it("an agent waiting for you doesn't: its session ends, with Continue live in what the other device gets", async () => {
    bean.liveStart = vi.fn(async () => ({ sessionId: "s1", handedOver: 0 }));
    await openWindow(otherRow);
    await send("@claude fix X");
    const first = mount();
    await ask();
    expect(bean.chatYield).toHaveBeenLastCalledWith(first, "working"); // its turn runs
    await act(async () => {
      listeners.onLiveEvent!({ sessionId: "s1", agent: "claude", mountId: first, seq: 1, type: "consumed", count: 1 });
      listeners.onLiveEvent!({ sessionId: "s1", agent: "claude", mountId: first, seq: 2, type: "turn", result: "done X" });
    });
    await flush();
    await ask();
    expect(bean.liveStop).toHaveBeenCalled();
    expect(bean.chatYield).toHaveBeenLastCalledWith(first);
    expect(JSON.stringify(bean.chatThreadSave!.mock.calls.findLast((c) => c[1] === first)![0])).toContain("done X");
    expect(away()).not.toBeNull();
  });

  it("the core stops waiting before the save is done: the chat stays usable here", async () => {
    await openWindow(otherRow);
    await send("one more thing");
    bean.chatYield!.mockResolvedValue(false);
    await ask();
    expect(away()).toBeNull();
    expect(usable()).toBe(true);
    const n = bean.chat!.mock.calls.length;
    await send("still mine");
    expect(bean.chat).toHaveBeenCalledTimes(n + 1);
  });

  it("a chat opened while the other device works: why, the saved transcript, and Try again", async () => {
    bean.chatThreadTake!.mockResolvedValueOnce(held("home", "working"));
    await openWindow(homeRow);
    expect(away()!.textContent).toBe("Working on your phone. Shown as last saved: what still runs reads as interrupted. Try again");
    expect(shownChat().textContent).toContain("as last saved");
    await send("typed anyway");
    expect(bean.chat).not.toHaveBeenCalled();
    expect(bean.chatThreadSave).not.toHaveBeenCalled();
    await click(away()!.querySelector("button"));
    expect(away()).toBeNull();
    expect(shownChat().textContent).toContain("restored reply");
  });

  it("the chat was taken while this device was away: the unsent message follows it, back on Take back", async () => {
    await openWindow(otherRow);
    await type("written on the train");
    bean.chatYield!.mockRejectedValueOnce(new Error("Error invoking remote method: unknown chat session"));
    await reattach();
    expect(bean.chatThreadTake).toHaveBeenLastCalledWith(OTHER, mount(), true);
    expect(usable()).toBe(false);
    await click(away()!.querySelector("button"));
    expect(usable()).toBe(true);
    expect(composer().value).toBe("written on the train");
    expect(bean.chat).not.toHaveBeenCalled(); // never sent by itself
  });

  it("Home that couldn't be opened takes no message; Try again opens it", async () => {
    bean.chatThreadTake!.mockRejectedValueOnce(new Error("database is locked"));
    await openWindow(homeRow);
    expect(shownChat().textContent).toContain("Couldn't open that chat: database is locked");
    expect(usable()).toBe(false);
    await send("meant for Home");
    expect(bean.chat).not.toHaveBeenCalled();
    expect(bean.chatThreadSave).not.toHaveBeenCalled();
    await click(away()!.querySelector("button"));
    expect(root.querySelector(".bean-chat-sidebar-home--active")).not.toBeNull();
    expect(away()).toBeNull();
    expect(usable()).toBe(true);
  });

  it("a message sent while the chat is still opening waits for it, and stays in the composer if another device has it", async () => {
    for (const [answer, sent] of [[thread("home", "restored reply"), 1], [held("home", "working"), 0]] as const) {
      let open!: (v: unknown) => void;
      bean.chatThreadTake!.mockImplementationOnce(() => new Promise((r) => { open = r; }));
      bean.chat!.mockClear();
      await openWindow(homeRow);
      await send("quick one");
      expect(bean.chat).not.toHaveBeenCalled();
      await act(async () => { open(answer); });
      await flush();
      expect(bean.chat).toHaveBeenCalledTimes(sent);
      if (sent) expect(bean.chatThreadSave!.mock.calls.every((c) => (c[0] as { id: string }).id === HOME)).toBe(true);
      else expect(composer().value).toBe("quick one");
      render(null, root);
    }
  });

  it("such a message uses the skills that loaded while it waited", async () => {
    let open!: (v: unknown) => void;
    let skills!: (v: unknown) => void;
    bean.chatThreadTake!.mockImplementationOnce(() => new Promise((r) => { open = r; }));
    bean.listSkills = vi.fn(() => new Promise((r) => { skills = r; }));
    await openWindow(homeRow);
    await send("/review-pr fix X");
    await act(async () => { skills([{ name: "review-pr", description: "", body: "Review it.", target: "delegate" }]); });
    await act(async () => { open(thread("home", "restored reply")); });
    await flush();
    expect(shownChat().querySelector(".bean-card")?.textContent).toContain("background agent");
  });

  it("an older core opens chats as before", async () => {
    bean.chatThreadTake!.mockRejectedValue(new Error("chatThreadTake is not allowed over a remote attach"));
    await openWindow(otherRow);
    expect(shownChat().textContent).toContain("from chatThreadGet");
    expect(usable()).toBe(true);
  });

  it("says where the chat is, and why it stays, without a device name", () => {
    expect(KEEP_REASONS.map((why) => heldText({ by: "mac", why }))).toEqual([
      "Working on your Mac. Shown as last saved: what still runs reads as interrupted.",
      "There's an unsent message in this chat on your Mac.",
      "A card in this chat is waiting for your answer on your Mac.",
      "Open on your Mac, with newer replies that aren't saved yet. Open Bean there first.",
      "Open on your Mac.",
    ]);
    expect(heldText({ by: "device", why: "open" })).toBe("Open on another device.");
  });
});
