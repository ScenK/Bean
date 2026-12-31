// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { ChatWindow } from "../src/renderer/components/chat/ChatWindow.js";
import { HOME_THREAD_ID } from "../src/renderer/components/chat/chat-thread.js";
import { LOCAL_CORE, roomBean } from "./room-bean.js";

// #960: Home — the pinned row opens it, and its posts are rows the core added (no model turn, #1891).
describe("ChatWindow Home", () => {
  const HOME = "4f1d7c2e-3b4a-4e6f-8a1b-5c2d3e4f5a6b";
  const listeners: Record<string, (...args: unknown[]) => void> = {};
  let bean: Record<string, ReturnType<typeof vi.fn>>;
  let chats: ReturnType<typeof roomBean>;
  let root: HTMLDivElement;
  const now = new Date().toISOString();
  const posts = [
    { id: "p1", sprout: "digest", body: "**3** PRs merged", createdAt: now },
    { id: "p2", sprout: "inbox", body: '[card: run "deploy" — started]', createdAt: now },
  ];
  const homeThread = (p = posts) => ({ id: HOME, title: "Home", items: [], noteSlug: null, posts: p });

  const flush = async (): Promise<void> => { await act(async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); }); };
  const shownChat = (): Element => root.querySelector(".bean-chat:not([hidden])")!;
  const click = async (el: Element | null | undefined): Promise<void> => {
    await act(async () => { (el as HTMLElement).click(); });
    await flush();
  };
  const homeRow = (): Element | null => root.querySelector(".bean-chat-sidebar-home .bean-chat-sidebar-open");
  const send = async (text: string): Promise<void> => {
    const ta = shownChat().querySelector("textarea.bean-input--composer") as HTMLTextAreaElement;
    ta.value = text;
    await act(async () => { ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    await flush();
  };
  beforeEach(() => {
    bean = {
      getModel: vi.fn(async () => "m"),
      listProjects: vi.fn(async () => []),
      ...LOCAL_CORE,
      listSkills: vi.fn(async () => []),
      availableClis: vi.fn(async () => ["claude"]),
      availableModels: vi.fn(async () => []),
      chat: vi.fn(async () => ({ reply: "noted", model: "m" })),
      chatThreadList: vi.fn(async () => []),
      syncedChatList: vi.fn(async () => [{ surface: "discord", conversationId: "d1", kind: "dm", title: "DM", updatedAt: now, live: false }]),
      syncedChatGet: vi.fn(async () => []),
      savedChat: vi.fn(async () => homeThread()),
      chatAttach: vi.fn(),
      chatRelease: vi.fn(),
      homePending: vi.fn(async () => 0),
    };
    chats = roomBean(bean, listeners);
    root = document.createElement("div");
    document.body.appendChild(root);
  });
  afterEach(() => { render(null, root); document.body.innerHTML = ""; localStorage.clear(); });

  it("a post in a batch that lands 3 h+ after everything before it gets its divider inside the fold (#977)", async () => {
    const ago = (h: number): string => new Date(Date.now() - h * 3_600_000).toISOString();
    bean.savedChat!.mockResolvedValue({
      ...homeThread([{ id: "p1", sprout: "digest", body: "early", createdAt: ago(9) }, { id: "p2", sprout: "inbox", body: "late", createdAt: ago(0) }]),
      items: [{ kind: "user", id: "u", text: "morning", at: ago(10) }],
    });
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    await click(homeRow());
    expect(shownChat().querySelectorAll(".bean-chat-divider")).toHaveLength(1);
    expect(shownChat().querySelector(".bean-post-batch .bean-chat-divider + .bean-chat-row")?.textContent).toContain("late");
  });

  // #1197: the unsaved-draft slot holds a new chat only until its first save gives it a sidebar row.
  it("a parked new chat comes back from + New task chat, and its first landed save frees the slot", async () => {
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    const composer = (): HTMLTextAreaElement => shownChat().querySelector("textarea.bean-input--composer") as HTMLTextAreaElement;
    const newButton = (): HTMLElement => root.querySelector(".bean-chat-sidebar-new") as HTMLElement;
    const first = bean.chatAttach!.mock.calls.at(-1)![0];
    composer().value = "plan the move\nwith details";
    await click(homeRow());
    expect(root.querySelector(".bean-chat-sidebar-home--active")).not.toBeNull();
    expect(newButton().querySelector(".bean-chat-sidebar-new-preview")?.textContent).toBe("plan the move");
    await click(newButton());
    expect(composer().value).toBe("plan the move\nwith details");
    expect(bean.chatAttach!.mock.calls.filter((c) => c[0] === first)).toHaveLength(1);
    await send("plan the move");
    await flush();
    expect(root.querySelector(".bean-chat-sidebar-row")?.textContent).toContain("plan the move");
    await click(homeRow());
    expect(newButton().querySelector(".bean-chat-sidebar-badge")).toBeNull();
    const mounts = bean.chatAttach!.mock.calls.length;
    await click(newButton());
    expect(bean.chatAttach!.mock.calls.length).toBe(mounts + 1);
    expect(composer().value).toBe("");
  });

  // #1327: a staged quote with an empty composer is a draft — leaving keeps Home mounted, so it survives.
  it("a staged quote alone keeps Home's draft across a switch", async () => {
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    await click(homeRow());
    await click(shownChat().querySelector('.bean-post [aria-label="Reply to this message"]'));
    expect(shownChat().querySelector(".bean-quote-draft")).not.toBeNull();
    await click(root.querySelector(".bean-chat-sidebar-new"));
    expect(root.querySelector(".bean-chat-sidebar-home--active")).toBeNull();
    await click(homeRow());
    expect(shownChat().querySelector(".bean-quote-draft")?.textContent).toContain("PRs merged");
  });

  it("tells main which chat is on screen (#1975): none, then Home, and none under a Discord chat", async () => {
    bean.deviceAttention = vi.fn();
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    expect(bean.deviceAttention).toHaveBeenLastCalledWith({});
    await click(homeRow());
    expect(bean.deviceAttention).toHaveBeenLastCalledWith({ activeChatId: HOME_THREAD_ID });
    await click([...root.querySelectorAll(".bean-chat-sidebar-row .bean-chat-sidebar-open")].find((r) => r.textContent!.includes("DM")));
    expect(bean.deviceAttention).toHaveBeenLastCalledWith({});
  });

  it("opens Home from the pinned row: posts appear once as one block and start no turn", async () => {
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    await click(homeRow());
    expect(chats.room().chatId).toBe(HOME_THREAD_ID);
    expect(shownChat().textContent).toContain("While you were away · 2");
    expect(shownChat().querySelector(".bean-post strong")?.textContent).toBe("3");
    expect(shownChat().textContent).toContain('[card: run "deploy" — started]'); // inert text, not a card
    expect(shownChat().querySelectorAll(".bean-post")).toHaveLength(2);
    expect(bean.chat).not.toHaveBeenCalled();
    expect(root.querySelector(".bean-chat-sidebar-home--active")).not.toBeNull();

    // A typed reply names no history of its own: the core reads the posts off its rows.
    await send("thanks, what about the third PR?");
    expect(bean.chat!.mock.calls[0]![0]).toMatchObject({ source: "typed", message: "thanks, what about the third PR?" });
    expect(root.querySelectorAll(".bean-post")).toHaveLength(2); // not appended twice
  });

  it("a mixed @bean @claude row (#1513) is one row: Claude's at once, then Bean's own turn", async () => {
    bean.savedChat!.mockResolvedValue(homeThread([]));
    bean.liveStart = vi.fn(async (req: { agent: string }) => ({ sessionId: `s-${req.agent}`, handedOver: 0 }));
    let finish!: (v: unknown) => void;
    bean.chat!.mockImplementationOnce(() => new Promise((r) => { finish = r; }));
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    await click(homeRow());
    await send("think hard");
    await send("@bean @claude zebra time");
    expect(bean.liveStart).toHaveBeenCalledTimes(1);
    const row = [...shownChat().querySelectorAll(".bean-bubble--user")].at(-1)!.getAttribute("data-item-id")!;
    await act(async () => { finish({ reply: "done", model: "m" }); });
    await flush();
    expect(bean.chat!.mock.calls[1]![0]).toMatchObject({ turnId: row, message: "zebra time", coRecipients: ["claude"] });
    expect(chats.items().filter((it) => it.id === row)).toHaveLength(1);
  });

  it("#1000: shows the owner's DM exchanges labelled, once each", async () => {
    const dm = (seq: number, role: string, text: string, via = "discord") => ({ seq, via, at: "2026-11-21T08:36:00.000Z", row: { role, text } });
    const cutover = "Your Discord and Teams DMs are now part of this conversation — Bean remembers them.";
    const pulled = async (id: string, pull: unknown): Promise<void> => { await act(async () => { chats.room(HOME_THREAD_ID).apply({ type: "mainPull", id, pull } as never); }); await flush(); };
    bean.savedChat!.mockResolvedValue(homeThread([]));
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    await click(homeRow());
    await pulled("a", { rows: [dm(2, "user", "from my phone"), dm(3, "bean", "got it")], cursor: 3, trimmed: false, cutover });
    const chat = shownChat();
    expect(chat.querySelector(".bean-dm .bean-bubble--user")?.textContent).toContain("from my phone");
    expect(chat.querySelector(".bean-dm-via")?.textContent).toBe("via Discord");
    expect([...chat.querySelectorAll(".bean-dm .bean-bubble-time, .bean-chat-stack .bean-bubble-time")]).toHaveLength(2);
    expect(chat.textContent).toContain(cutover);

    // The next pull: the seen row isn't doubled, the new one shows labelled.
    await pulled("b", { rows: [dm(3, "bean", "got it"), dm(5, "status", "Card: note — saved", "teams")], cursor: 6, trimmed: false });
    expect(chat.textContent?.match(/got it/g)).toHaveLength(1);
    expect(chat.textContent).toContain("Card: note — saved · via Teams");
    expect(chat.textContent?.split(cutover)).toHaveLength(2); // once
  });

  it("#1095: a window opened while the core connects re-runs its refused pulls on attach", async () => {
    const offline = new Error("Not connected to the core — reconnecting.");
    bean.savedChat!.mockRejectedValueOnce(offline).mockResolvedValue({ ...homeThread([]), posts: [] });
    bean.chatThreadList!.mockRejectedValueOnce(offline).mockResolvedValue([{ id: "t1", title: "Earlier", updatedAt: now, agents: [] as string[], starred: false }]);
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    await click(homeRow());
    await vi.waitFor(() => expect(shownChat().textContent).toContain("Couldn't open that chat"));
    expect(root.querySelector(".bean-chat-sidebar-home--active")).toBeNull();
    const skills = bean.listSkills!.mock.calls.length;
    try {
      await act(async () => { listeners.onCoreStatus!({ kind: "remote", host: "me@box", state: "attached" }); });
      await flush();
      expect(bean.savedChat).toHaveBeenCalledTimes(2);
      expect(root.querySelector(".bean-chat-sidebar-home--active")).not.toBeNull();
      expect(shownChat().textContent).not.toContain("Couldn't open that chat");
      expect(root.textContent).toContain("Earlier");
      expect(bean.listSkills!.mock.calls.length).toBeGreaterThan(skills);
    } finally {
      await act(async () => { listeners.onCoreStatus!({ kind: "local" }); });
    }
  });

  it("#961: a post landing in a shown Home is there at once, and once", async () => {
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    await click(homeRow());
    expect(shownChat().querySelectorAll(".bean-post")).toHaveLength(2);
    await act(async () => { chats.post([{ id: "p3", sprout: "digest", body: "late one", createdAt: now }]); });
    await flush();
    expect(shownChat().textContent).toContain("late one");
    await act(async () => { chats.post([{ id: "p3", sprout: "digest", body: "late one", createdAt: now }]); });
    await flush();
    expect(shownChat().querySelectorAll(".bean-post")).toHaveLength(3);
  });

  it("#961: a failed Home restore isn't Home — the Home row retries it", async () => {
    bean.savedChat!.mockRejectedValueOnce(new Error("Not connected to me@box — reconnecting."));
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    await click(homeRow());
    await vi.waitFor(() => expect(root.querySelector(".bean-chat-sidebar-home--active")).toBeNull());
    await click(homeRow());
    expect(bean.savedChat).toHaveBeenCalledTimes(2);
    expect(root.querySelector(".bean-chat-sidebar-home--active")).not.toBeNull();
    expect(shownChat().querySelectorAll(".bean-post")).toHaveLength(2);
  });

  it("#961: the Home row's dot follows the pending count, also beside another chat", async () => {
    bean.homePending!.mockResolvedValueOnce(2);
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    expect(root.querySelector(".bean-chat-sidebar-home .bean-chat-sidebar-dot")?.getAttribute("aria-label")).toBe("New posts");
    await act(async () => { listeners.onTaskStatus!([]); });
    await flush();
    expect(root.querySelector(".bean-chat-sidebar-home .bean-chat-sidebar-dot")).toBeNull();
  });

  it("Home's Off the record opens a separate off-the-record chat; Home is never taken off the record", async () => {
    bean.deviceAttention = vi.fn();
    bean.savedChat!.mockResolvedValueOnce(homeThread([]));
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    await click(homeRow());
    expect(shownChat().textContent).toContain("Sprouts set to post to your chat with Bean land here.");
    await click(shownChat().querySelector(".bean-chat-incognito"));
    expect(chats.room(HOME_THREAD_ID).ephemeral).toBe(false);
    expect(bean.deviceAttention).toHaveBeenLastCalledWith({}); // blank: no room yet
    await send("just between us");
    expect(chats.room().chatId).not.toBe(HOME_THREAD_ID);
    expect(chats.room()).toMatchObject({ ephemeral: true, incognito: true });
    // On screen like any other (#1975), though it is in no sidebar.
    expect(bean.deviceAttention).toHaveBeenLastCalledWith({ activeChatId: chats.room().chatId });
    expect(shownChat().querySelector(".bean-chat-incognito--on")).not.toBeNull();
    expect(root.querySelector(".bean-chat-sidebar-home--active")).toBeNull();
  });

  // #1178: a skill petal drop / Open in new chat lands as `/skill:<slug> <param> `, focused, in a task chat.
  it("a skill drop prefills the qualified /skill: command, focused, outside the main conversation", async () => {
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    await click(homeRow());
    await act(async () => { listeners.onComponentDroppedUrl!({ kind: "skill", skill: "Review Code", param: "https://example.com/a" }); });
    await flush();
    expect(root.querySelector(".bean-chat-sidebar-home--active")).toBeNull();
    const composer = shownChat().querySelector("textarea.bean-input--composer") as HTMLTextAreaElement;
    expect(composer.value).toBe("/skill:review-code https://example.com/a ");
    expect(document.activeElement).toBe(composer);
    expect(composer.selectionStart).toBe(composer.value.length);
    expect(shownChat().querySelector(".bean-slash-menu")).toBeNull();
  });

  // #1001: the main conversation is the avatar's default, never where a pushed task or a drop lands.
  it("on the main conversation, a pushed prompt (even Add to current chat) and a dropped URL open a task chat", async () => {
    bean.savedChat!.mockResolvedValue(homeThread([]));
    bean.getPersona = vi.fn(async () => ({ name: "Pip", tags: ["Warm"] }));
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    await click(homeRow());
    expect(root.querySelector(".bean-chat-sidebar-home-title")?.textContent).toBe("Pip");
    await vi.waitFor(() => expect(shownChat().textContent).toContain("Sprouts set to post to your chat with Pip land here."));
    const mainMount = bean.chatAttach!.mock.calls.at(-1)![0];
    await act(async () => { bean.getPendingChatPrompt = vi.fn().mockResolvedValueOnce({ prompt: "pick up the note", label: "Continue: n", here: true }); listeners.onChatPrompt!(undefined); });
    await flush();
    expect(bean.chat!.mock.calls.map((c) => c[1])).toHaveLength(1);
    expect(bean.chat!.mock.calls[0]![1]).not.toBe(mainMount);
    expect(root.querySelector(".bean-chat-sidebar-home--active")).toBeNull();

    await click(homeRow());
    expect(root.querySelector(".bean-chat-sidebar-home--active")).not.toBeNull();
    await act(async () => { listeners.onComponentDroppedUrl!("https://example.com/a"); });
    await flush();
    expect(root.querySelector(".bean-chat-sidebar-home--active")).toBeNull();
    expect((shownChat().querySelector("textarea.bean-input--composer") as HTMLTextAreaElement).value).toContain("https://example.com/a");

    // An unused task chat's unsent draft is parked behind + New task chat (#1197): the drop opens its
    // own chat, nothing is refused and no error row is written.
    const composer = (): HTMLTextAreaElement => shownChat().querySelector("textarea.bean-input--composer") as HTMLTextAreaElement;
    const newButton = (): Element => root.querySelector(".bean-chat-sidebar-new")!;
    composer().value = "half a thought";
    const parked = bean.chatAttach!.mock.calls.at(-1)![0];
    await act(async () => { listeners.onComponentDroppedUrl!("https://example.com/c"); });
    await flush();
    expect(composer().value).toContain("https://example.com/c");
    expect(root.querySelector(".bean-chat[hidden] textarea.bean-input--composer") as HTMLTextAreaElement | null).not.toBeNull();
    expect(newButton().querySelector(".bean-chat-sidebar-badge")?.textContent).toBe("Draft");
    expect(newButton().querySelector(".bean-chat-sidebar-new-preview")?.textContent).toBe("half a thought");
    expect(root.textContent).not.toContain("Send or clear");
    // The drop's chat holds a draft too (the URL), and the slot is taken: leaving it asks first.
    await act(async () => { listeners.onChatShowHome!(); });
    await flush();
    expect(shownChat().textContent).not.toContain("Leaving discards");
    expect(root.querySelector(".bean-memory-review-title")?.textContent).toBe("Leaving discards this chat and your unsent draft.");
    await click([...root.querySelectorAll(".bean-memory-review button")].find((b) => b.textContent === "Keep working"));
    expect(root.querySelector(".bean-memory-review")).toBeNull();
    expect(composer().value).toContain("https://example.com/c");
    await act(async () => { listeners.onChatShowHome!(); });
    await flush();
    await click([...root.querySelectorAll(".bean-memory-review button")].find((b) => b.textContent === "Leave & discard"));
    await vi.waitFor(() => expect(root.querySelector(".bean-chat-sidebar-home--active")).not.toBeNull());
    // + New task chat goes back to the parked draft; again while it's shown changes nothing.
    await click(newButton());
    expect(composer().value).toBe("half a thought");
    expect(bean.chatAttach!.mock.calls.filter((c) => c[0] === parked)).toHaveLength(1);
    expect(newButton().querySelector(".bean-chat-sidebar-badge")).toBeNull();
    const mounts = bean.chatAttach!.mock.calls.length;
    await click(newButton());
    expect(composer().value).toBe("half a thought");
    expect(bean.chatAttach!.mock.calls.length).toBe(mounts);
    composer().value = "";

    // A used task chat doesn't take the next drop either: it starts another one.
    await send("work on a");
    const used = bean.chat!.mock.calls.at(-1)![1];
    await act(async () => { listeners.onComponentDroppedUrl!("https://example.com/b"); });
    await flush();
    expect(bean.chatAttach!.mock.calls.at(-1)![0]).not.toBe(used);
    expect(shownChat().textContent).not.toContain("work on a");
    expect((shownChat().querySelector("textarea.bean-input--composer") as HTMLTextAreaElement).value).toContain("https://example.com/b");

    // A saved task chat's draft that's only a staged image stays mounted on a switch (#1197): nothing is
    // lost, so the avatar's main conversation opens and the chat keeps it for the way back.
    composer().value = "";
    await send("work on b");
    const paste = new Event("paste", { bubbles: true, cancelable: true });
    const png = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "shot.png", { type: "image/png" });
    Object.defineProperty(paste, "clipboardData", { value: { items: [{ kind: "file", type: "image/png", getAsFile: () => png }] } });
    await act(async () => { composer().dispatchEvent(paste); });
    await vi.waitFor(() => expect(shownChat().querySelector(".bean-chat-pending-image img")).not.toBeNull());
    await act(async () => { listeners.onChatShowHome!(); });
    await flush();
    await vi.waitFor(() => expect(root.querySelector(".bean-chat-sidebar-home--active")).not.toBeNull());
    const kept = root.querySelector(".bean-chat[hidden] .bean-chat-pending-image img")?.closest(".bean-chat");
    expect(kept?.querySelector<HTMLTextAreaElement>("textarea.bean-input--composer")?.value).toBe("");
    expect(root.querySelector(".bean-chat-sidebar-new .bean-chat-sidebar-badge")).toBeNull(); // a saved thread comes back by its row
  });

  it("uses the persona name across new chat UI and updates live on personaChanged", async () => {
    const personaCbs = new Set<(name: string) => void>();
    bean.getPersona = vi.fn(async () => ({ name: "Pip", tags: ["Warm"] }));
    bean.onPersonaChanged = vi.fn((cb: (name: string) => void) => {
      personaCbs.add(cb);
      return () => { personaCbs.delete(cb); };
    });
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();

    const header = (): string | null => shownChat().querySelector(".bean-chat-name")?.textContent ?? null;
    const pill = (): string | null => shownChat().querySelector(".bean-agent-seg--agent .bean-agent-seg-text")?.textContent ?? null;
    const placeholder = (): string => (shownChat().querySelector("textarea.bean-input--composer") as HTMLTextAreaElement).placeholder;

    await vi.waitFor(() => expect(header()).toBe("Pip"));
    expect(pill()).toBe("Pip");
    expect(placeholder()).toBe("Message Pip · type / for skills · @ for agents");
    expect(shownChat().textContent).toContain("Ask Pip to do something, or just say hi.");
    expect(root.querySelector(".bean-chat-sidebar-home-title")?.textContent).toBe("Pip");

    await act(async () => { for (const cb of personaCbs) cb("Mochi"); });
    await flush();
    expect(header()).toBe("Mochi");
    expect(pill()).toBe("Mochi");
    expect(placeholder()).toBe("Message Mochi · type / for skills · @ for agents");
    expect(shownChat().textContent).toContain("Ask Mochi to do something, or just say hi.");
    expect(root.querySelector(".bean-chat-sidebar-home-title")?.textContent).toBe("Mochi");
  });
});
