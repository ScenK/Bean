// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { ChatWindow } from "../src/renderer/components/chat/ChatWindow.js";

// #530: the owner's Discord/Teams conversations in the history sidebar — a read view plus desk
// turns through the bot; never desktop history, incognito or memory.
describe("ChatWindow synced chats", () => {
  const listeners: Record<string, (...args: unknown[]) => void> = {};
  let bean: Record<string, ReturnType<typeof vi.fn>>;
  let root: HTMLDivElement;
  const now = new Date().toISOString();
  const dm = { surface: "discord", conversationId: "d1", kind: "dm", title: "DM", updatedAt: now, live: false };
  const post = { surface: "teams", conversationId: "t1", kind: "post", title: "Standup", updatedAt: now, live: true, liveCli: "claude" };

  const flush = async (): Promise<void> => { await act(async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); }); };
  const synced = (): Element => root.querySelector(".bean-chat--synced")!;
  const composer = (): HTMLTextAreaElement => synced().querySelector("textarea.bean-input--composer") as HTMLTextAreaElement;
  const openRow = async (text: string): Promise<void> => {
    const row = [...root.querySelectorAll(".bean-chat-sidebar-row")].find((r) => r.textContent?.includes(text));
    await act(async () => { (row!.querySelector(".bean-chat-sidebar-open") as HTMLElement).click(); });
    await flush();
  };
  const send = async (text: string): Promise<void> => {
    const ta = composer();
    ta.value = text;
    await act(async () => { ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    await flush();
  };
  const mount = async (): Promise<void> => {
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
  };

  beforeEach(() => {
    bean = {
      getModel: vi.fn(async () => "m"),
      listProjects: vi.fn(async () => []),
      listSkills: vi.fn(async () => []),
      availableClis: vi.fn(async () => ["claude"]),
      availableModels: vi.fn(async () => []),
      chatThreadList: vi.fn(async () => []),
      syncedChatList: vi.fn(async () => [dm, post]),
      syncedChatGet: vi.fn(async () => [{ role: "user", text: "from my phone" }, { role: "bean", text: "**hi** back" }]),
      syncedChatSend: vi.fn(async () => ({ ok: true })),
      chatopsStatus: vi.fn(async () => ({ discord: { running: true, enabled: true }, teams: { running: true, enabled: true } })),
      chatAttach: vi.fn(),
      chatRelease: vi.fn(),
      chatThreadSave: vi.fn(),
      rememberOnClose: vi.fn(),
      setChatIncognito: vi.fn(),
      chat: vi.fn(),
    };
    (window as unknown as { bean: unknown }).bean = new Proxy(bean, {
      get: (t, k: string) => t[k] ?? (k.startsWith("on") ? (cb: (...a: unknown[]) => void) => { listeners[k] = cb; } : async () => undefined),
    });
    root = document.createElement("div");
    document.body.appendChild(root);
  });
  afterEach(() => { render(null, root); document.body.innerHTML = ""; localStorage.clear(); });

  it("Translate on a synced row shows its card under the bubble and a second click hides it (#1323)", async () => {
    bean.translate = vi.fn(async () => "**你好** 回来");
    await mount();
    await openRow("DM");
    const beanBubble = synced().querySelector(".bean-bubble--bean")!;
    await act(async () => { (beanBubble.querySelector(".bean-reaction--translate") as HTMLElement).click(); });
    await flush();
    expect(bean.translate).toHaveBeenCalledWith("**hi** back");
    const card = beanBubble.nextElementSibling!;
    expect(card.classList.contains("bean-translation")).toBe(true);
    expect(card.querySelector("strong")?.textContent).toBe("你好");
    expect(card.textContent).toContain("✓ Translated by");
    expect(synced().querySelectorAll(".bean-bubble--user .bean-reaction--translate")).toHaveLength(1);
    await act(async () => { (beanBubble.querySelector(".bean-reaction--translate") as HTMLElement).click(); });
    expect(synced().querySelector(".bean-translation")).toBeNull();
  });

  it("lists synced rows with their badge, opens the transcript, and sends a desk turn", async () => {
    await mount();
    expect(root.querySelector(".bean-chat-sidebar")!.textContent).toContain("Discord");
    expect(root.querySelector(".bean-chat-sidebar")!.textContent).toContain("Standup · live");
    await openRow("DM");
    const mountId = bean.chatAttach!.mock.calls.at(-1)![0];
    expect(bean.syncedChatGet).toHaveBeenCalledWith("discord", "d1", mountId);
    expect(synced().textContent).toContain("from my phone");
    expect(synced().querySelector("strong")?.textContent).toBe("hi");
    expect(composer().placeholder).toBe("Message Bean");
    expect(synced().textContent).toContain("Cards, approvals and memory receipts stay in Discord.");
    // The desktop chat underneath is hidden, not replaced.
    expect(root.querySelector(".bean-chat:not([hidden]):not(.bean-chat--synced)")).toBeNull();

    await send("from the desk");
    expect(bean.syncedChatSend).toHaveBeenCalledWith("discord", "d1", "from the desk", mountId);
    expect(synced().textContent).toContain("from the desk");
    // Never desktop history, incognito, memory or a Bean turn of its own.
    expect(bean.chatThreadSave).not.toHaveBeenCalled();
    expect(bean.rememberOnClose).not.toHaveBeenCalled();
    expect(bean.setChatIncognito).not.toHaveBeenCalled();
    expect(bean.chat).not.toHaveBeenCalled();
  });

  // #1197: an unsent reply is kept per synced chat for the window's lifetime.
  it("a typed reply survives switching away and back; a send clears it; a listing without the chat drops it", async () => {
    const type = async (text: string): Promise<void> => {
      composer().value = text;
      await act(async () => { composer().dispatchEvent(new Event("input", { bubbles: true })); });
    };
    await mount();
    await openRow("DM");
    await type("half a reply");
    await openRow("Standup");
    expect(composer().value).toBe("");
    await openRow("DM");
    expect(composer().value).toBe("half a reply");
    await send("half a reply");
    await openRow("Standup");
    await openRow("DM");
    expect(composer().value).toBe("");

    await type("gone soon");
    bean.syncedChatList!.mockRejectedValueOnce(new Error("offline"));
    await act(async () => { listeners.onSyncedChatEvent!({ surface: "teams", conversationId: "t1" }); });
    await flush();
    expect(composer().value).toBe("gone soon");
    bean.syncedChatList!.mockResolvedValueOnce([post]);
    await act(async () => { listeners.onSyncedChatEvent!({ surface: "teams", conversationId: "t1" }); });
    await flush();
    await act(async () => { listeners.onSyncedChatEvent!({ surface: "teams", conversationId: "t1" }); });
    await flush();
    await openRow("DM");
    expect(composer().value).toBe("");
  });

  // #1439: an unsent synced-chat reply is unsaved state: Cmd+W hides the window instead of closing it.
  it("a typed synced reply makes Cmd+W hide the window", async () => {
    bean.hideChat = vi.fn();
    bean.allowChatClose = vi.fn();
    await mount();
    await openRow("DM");
    composer().value = "half a reply";
    await act(async () => { composer().dispatchEvent(new Event("input", { bubbles: true })); });
    await act(async () => { listeners.onReviewBeforeClose!({ mode: "tuck", requestId: 1 }); });
    await flush();
    expect(bean.hideChat).toHaveBeenCalledWith(1);
    expect(bean.allowChatClose).not.toHaveBeenCalled();
  });

  // #1197: an off-the-record draft asks before a synced chat takes the window, like any other switch.
  it("an off-the-record draft asks first; Leave & discard shows the synced chat over a fresh one", async () => {
    const desk = (): Element => root.querySelector(".bean-chat:not([hidden]):not(.bean-chat--synced)")!;
    await mount();
    const offRecord = bean.chatAttach!.mock.calls.at(-1)![0];
    await act(async () => { (desk().querySelector(".bean-chat-incognito") as HTMLElement).click(); });
    await flush();
    (desk().querySelector("textarea.bean-input--composer") as HTMLTextAreaElement).value = "secret";
    await openRow("DM");
    expect(root.querySelector(".bean-chat--synced")).toBeNull();
    expect(root.querySelector(".bean-memory-review-title")?.textContent).toBe("Leaving discards this chat and your unsent draft.");
    const pick = async (label: string): Promise<void> => {
      await act(async () => { ([...root.querySelectorAll(".bean-memory-review button")].find((b) => b.textContent === label) as HTMLElement).click(); });
      await flush();
    };
    await pick("Keep working");
    expect((desk().querySelector("textarea.bean-input--composer") as HTMLTextAreaElement).value).toBe("secret");
    await openRow("DM");
    await pick("Leave & discard");
    expect(synced().textContent).toContain("from my phone");
    expect(bean.chatRelease).toHaveBeenCalledWith(offRecord);
    // Onward from the synced chat: the fresh chat under it is shown, never the discarded one.
    await act(async () => { (root.querySelector(".bean-chat-sidebar-new") as HTMLElement).click(); });
    await flush();
    expect(root.querySelector(".bean-chat--synced")).toBeNull();
    expect((desk().querySelector("textarea.bean-input--composer") as HTMLTextAreaElement).value).toBe("");
    expect(desk().querySelector(".bean-chat-incognito--on")).toBeNull();
  });

  it("a refused or unanswered turn becomes an error row", async () => {
    bean.syncedChatSend!.mockResolvedValueOnce({ refused: "post-failed" }).mockResolvedValueOnce({ failed: "discord bot didn't answer" });
    await mount();
    await openRow("DM");
    await send("one");
    expect(synced().querySelector(".bean-status--error")?.textContent).toBe("Couldn't post the message there — nothing was sent.");
    await send("two");
    expect(synced().textContent).toContain("Not confirmed by the Discord bot (discord bot didn't answer). Check Discord before sending again.");
    expect(synced().querySelector(".bean-bubble--pending")).toBeNull();
  });

  it("composer states: live steers, an ended session says so, bot down is read-only", async () => {
    await mount();
    await openRow("Standup");
    expect(composer().placeholder).toBe("Steer the live session…");
    expect(composer().disabled).toBe(false);

    bean.syncedChatList!.mockResolvedValue([dm, { ...post, live: false }]);
    await act(async () => { listeners.onSyncedChatEvent!({ surface: "teams", conversationId: "t1" }); });
    await flush();
    expect(composer().placeholder).toBe("Session ended — Continue live, or message Bean");

    await act(async () => { listeners.onChatopsEvent!({ bot: "teams", running: false, enabled: true }); });
    await flush();
    expect(composer().disabled).toBe(true);
    expect(synced().textContent).toContain("The Teams bot isn't running");
    await send("ignored");
    expect(bean.syncedChatSend).not.toHaveBeenCalled();
  });

  it("the composer grows with Shift+Enter lines and shrinks back after a send", async () => {
    await mount();
    await openRow("Standup");
    const ta = composer();
    // jsdom has no layout: scrollHeight follows the line count.
    Object.defineProperty(ta, "scrollHeight", { configurable: true, get: () => 20 * ta.value.split("\n").length });
    ta.value = "one\ntwo\nthree";
    await act(async () => { ta.dispatchEvent(new Event("input", { bubbles: true })); });
    expect(ta.style.height).toBe("60px");
    await send(ta.value);
    expect(ta.style.height).toBe("20px");
  });

  it("a saved ping re-reads the shown chat and marks another one unread", async () => {
    await mount();
    await openRow("DM");
    const reads = bean.syncedChatGet!.mock.calls.length;
    await act(async () => { listeners.onSyncedChatEvent!({ surface: "discord", conversationId: "d1", saved: true }); });
    await flush();
    expect(bean.syncedChatGet!.mock.calls.length).toBe(reads + 1);
    await act(async () => { listeners.onSyncedChatEvent!({ surface: "teams", conversationId: "t1", saved: true }); });
    await flush();
    const row = [...root.querySelectorAll(".bean-chat-sidebar-row")].find((r) => r.textContent?.includes("Standup"))!;
    expect(row.querySelector(".bean-chat-sidebar-dot")).not.toBeNull();
  });

  it("Continue live: shown on an ended recorded session, Opening… until live, one request for a double click", async () => {
    let ack!: (r: unknown) => void;
    bean.syncedChatResume = vi.fn(() => new Promise((r) => { ack = r; }));
    bean.syncedChatList!.mockResolvedValue([dm, { ...post, live: false, resumable: true }]);
    await mount();
    await openRow("DM");
    expect(synced().textContent).not.toContain("Continue live");
    await openRow("Standup");
    const button = (): HTMLButtonElement | undefined =>
      [...synced().querySelectorAll("button.bean-status-action")].find((b) => /Continue live|Opening/.test(b.textContent ?? "")) as HTMLButtonElement | undefined;
    expect(button()?.textContent).toBe("Continue live");
    const mountId = bean.chatAttach!.mock.calls.at(-1)![0];

    await act(async () => { button()!.click(); button()!.click(); });
    await flush();
    expect(bean.syncedChatResume).toHaveBeenCalledTimes(1);
    expect(bean.syncedChatResume).toHaveBeenCalledWith("teams", "t1", mountId);
    expect(button()?.textContent).toBe("Opening…");
    expect(button()?.disabled).toBe(true);
    await act(async () => { ack({ ok: true }); });
    await flush();
    expect(button()?.textContent).toBe("Opening…");

    // The bot's `live start` lands: hidden while live.
    bean.syncedChatList!.mockResolvedValue([dm, { ...post, live: true, resumable: true }]);
    await act(async () => { listeners.onSyncedChatEvent!({ surface: "teams", conversationId: "t1" }); });
    await flush();
    expect(button()).toBeUndefined();
    expect(composer().placeholder).toBe("Steer the live session…");
  });

  it("End: the live banner sends `stop` once, keeps the draft, and goes away when the session ends", async () => {
    await mount();
    await openRow("Standup");
    const end = (): HTMLButtonElement | undefined =>
      [...synced().querySelectorAll(".bean-agent-banner button")].find((b) => /End/.test(b.textContent ?? "")) as HTMLButtonElement | undefined;
    expect(synced().querySelector(".bean-agent-banner")!.textContent).toContain("Claude Code · live in Teams");
    const mountId = bean.chatAttach!.mock.calls.at(-1)![0];
    const ta = composer();
    await act(async () => { ta.value = "draft"; ta.dispatchEvent(new Event("input", { bubbles: true })); });
    await act(async () => { end()!.click(); end()!.click(); });
    await flush();
    expect(bean.syncedChatSend).toHaveBeenCalledTimes(1);
    expect(bean.syncedChatSend).toHaveBeenCalledWith("teams", "t1", "stop", mountId);
    expect(end()?.textContent).toBe("Ending…");
    expect(composer().value).toBe("draft");

    bean.syncedChatList!.mockResolvedValue([dm, { ...post, live: false, resumable: true }]);
    await act(async () => { listeners.onSyncedChatEvent!({ surface: "teams", conversationId: "t1" }); });
    await flush();
    expect(end()).toBeUndefined();
    expect(synced().textContent).toContain("Continue live");
  });

  it("a refused End comes back so it can be tried again", async () => {
    bean.syncedChatSend!.mockResolvedValueOnce({ refused: "post-failed" });
    await mount();
    await openRow("Standup");
    const end = (): HTMLButtonElement => synced().querySelector(".bean-agent-banner button") as HTMLButtonElement;
    await act(async () => { end().click(); });
    await flush();
    expect(synced().querySelector(".bean-status--error")?.textContent).toBe("Couldn't post the message there — nothing was sent.");
    expect(end().textContent).toBe("End");
    expect(end().disabled).toBe(false);
  });

  it("a refused Continue live becomes an error row and the button comes back", async () => {
    bean.syncedChatResume = vi.fn(async () => ({ refused: "channel-busy" }));
    bean.syncedChatList!.mockResolvedValue([dm, { ...post, live: false, resumable: true }]);
    await mount();
    await openRow("Standup");
    const button = synced().querySelector("button.bean-status-action") as HTMLButtonElement;
    await act(async () => { button.click(); });
    await flush();
    expect(synced().querySelector(".bean-status--error")?.textContent).toBe("A live session is already running there.");
    expect((synced().querySelector("button.bean-status-action") as HTMLButtonElement).textContent).toBe("Continue live");
  });

  // #1588: an owner's Discord live thread opens as a desk chat linked to it.
  describe("adoption", () => {
    const DESK = "21111111-2222-4333-8444-555555555555";
    const thread = { surface: "discord", conversationId: "th1", kind: "thread", title: "Fix CI", updatedAt: now, live: false, liveCli: "claude", resumable: true, archived: false, adoptable: true };
    const adopted = {
      id: DESK, title: "Fix CI", items: [], noteSlug: null,
      binding: { surface: "discord", conversationId: "th1", title: "Fix CI", generation: "g1", cursor: 0, delivery: { state: "ok" }, project: "/work/app" },
      adopted: { session: { agent: "claude", sessionId: "s1" } },
    };
    beforeEach(() => {
      bean.syncedChatList!.mockResolvedValue([dm, thread]);
      bean.chatAdopt = vi.fn(async () => adopted);
      bean.chatBoundSince = vi.fn(async () => ({ rows: [], cursor: 0, trimmed: false, generation: "g1", delivery: { state: "ok" } }));
      bean.liveBoundAttach = vi.fn(async () => ({ sessions: [] }));
      bean.chatThreadGet = vi.fn(async () => adopted);
    });
    const shownChat = (): Element => root.querySelector(".bean-chat:not([hidden]):not(.bean-chat--synced)")!;

    it("an adoptable row carries ⇄ and opens a desk chat with the thread's session to continue", async () => {
      await mount();
      const row = [...root.querySelectorAll(".bean-chat-sidebar-row")].find((r) => r.textContent?.includes("Fix CI"))!;
      expect(row.querySelector(".bean-chat-sidebar-link")?.getAttribute("title")).toBe("Opens as a desk chat linked to this thread");
      await openRow("Fix CI");
      const mountId = bean.chatAttach!.mock.calls.at(-1)![0];
      expect(bean.chatAdopt).toHaveBeenCalledWith("th1", mountId);
      expect(bean.syncedChatGet).not.toHaveBeenCalled();
      expect(synced()).toBeNull();
      expect(shownChat().textContent).toContain("Claude Code session from #Fix CI");
      expect(bean.chatBoundSince).toHaveBeenCalledWith(0, "g1", mountId);
    });

    it("a refused adopt shows the thread read-only, saying why: no desk turns, no session controls", async () => {
      bean.chatAdopt = vi.fn(async () => { throw new Error("That thread can't open as a desk chat."); });
      await mount();
      await openRow("Fix CI");
      expect(synced().textContent).toContain("Couldn't open #Fix CI here — showing it read-only.");
      expect(composer().disabled).toBe(true);
      expect(synced().querySelector("button.bean-status-action")).toBeNull(); // no Continue live / End
    });

    it("a bound conversation lists once, as its desk chat; its bubble opens that chat", async () => {
      bean.syncedChatList!.mockResolvedValue([dm, { ...thread, boundDesktopId: DESK }]);
      bean.chatThreadList!.mockResolvedValue([{ id: DESK, title: "Fix CI", updatedAt: now, agents: [], starred: false, groupName: null, linkedTo: "Fix CI" }]);
      await mount();
      const rows = [...root.querySelectorAll(".bean-chat-sidebar-row")].filter((r) => r.textContent?.includes("Fix CI"));
      expect(rows).toHaveLength(1);
      expect(rows[0]!.querySelector(".bean-chat-sidebar-badge")).toBeNull();
      expect(rows[0]!.querySelector(".bean-chat-sidebar-link")).not.toBeNull();
      bean.getPendingChatSynced = vi.fn(async () => ({ surface: "discord", conversationId: "th1" }));
      await act(async () => { listeners.onChatShowSynced!(); });
      await flush();
      expect(bean.chatThreadGet).toHaveBeenCalledWith(DESK, expect.any(String));
      expect(synced()).toBeNull();
    });

    it("a work's Open chat opens a saved chat by its id, with no live mount (#1792)", async () => {
      bean.chatThreadList!.mockResolvedValue([{ id: DESK, title: "Fix CI", updatedAt: now, agents: [], starred: false, groupName: null }]);
      await mount();
      bean.getPendingChatSynced = vi.fn(async () => ({ surface: "desktop", conversationId: DESK }));
      await act(async () => { listeners.onChatShowSynced!(); });
      await flush();
      expect(bean.chatThreadGet).toHaveBeenCalledWith(DESK, expect.any(String));
    });

    it("a task's click: a gone chat opens by its thread, one still here is shown as mounted (#1887)", async () => {
      await mount();
      const own = bean.chatAttach!.mock.calls.at(-1)![0] as string;
      const loads = bean.chatThreadGet!.mock.calls.length;
      bean.getPendingChatSynced = vi.fn(async () => ({ surface: "desktop", conversationId: DESK, mountId: own }));
      await act(async () => { listeners.onChatShowSynced!(); });
      await flush();
      expect(bean.chatThreadGet!.mock.calls).toHaveLength(loads);
      bean.getPendingChatSynced = vi.fn(async () => ({ surface: "desktop", conversationId: DESK, mountId: "gone" }));
      await act(async () => { listeners.onChatShowSynced!(); });
      await flush();
      expect(bean.chatThreadGet).toHaveBeenCalledWith(DESK, expect.any(String));
    });

    it("looking at a chat marks its agent's answer as seen, and its header closes the work (#1792)", async () => {
      const row = { id: "w1", title: "Fix CI", state: "waiting", ask: "read", entryId: "leg1", openChildren: [], createdAt: now, updatedAt: now, chat: { threadId: DESK, agent: "codex", startedAt: now } };
      let visible: DocumentVisibilityState = "hidden";
      vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visible);
      bean.workGet = vi.fn(async () => ({ work: row, entries: [] }));
      bean.workAct = vi.fn(async (_id: string, a: { kind: string }) => ({ ok: true, work: { ...row, state: a.kind === "done" ? "closed" : "moving", ask: undefined } }));
      bean.getPendingChatSynced = vi.fn(async () => ({ surface: "desktop", conversationId: DESK }));
      await mount();
      // Through "none", so the window reads this core's handshake (it is kept module-wide).
      bean.handshake = vi.fn(async () => ({ contract: 10, core: "1.0.0", platform: "darwin", capabilities: [] }));
      await act(async () => { listeners.onCoreStatus!({ kind: "none" }); });
      await act(async () => { listeners.onCoreStatus!({ kind: "local" }); });
      await flush();
      expect(bean.chatThreadGet).toHaveBeenCalledWith(DESK, expect.any(String));
      expect(bean.workAct).not.toHaveBeenCalled(); // the window is hidden: nobody looked
      visible = "visible";
      await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
      await flush();
      expect(bean.workAct.mock.calls).toEqual([["w1", { kind: "seen", entryId: "leg1" }]]);
      const done = [...shownChat().querySelectorAll("button")].find((b) => b.textContent === "Done")!;
      await act(async () => { done.click(); });
      await flush();
      expect(bean.workAct.mock.calls).toContainEqual(["w1", { kind: "done" }]);
      vi.restoreAllMocks();
    });

    it("#1589: while the bot still runs the session the desk steers and stops it there; once it lets go, Continue live", async () => {
      bean.syncedChatList!.mockResolvedValue([dm, { ...thread, live: true, boundDesktopId: DESK }]);
      bean.chatThreadList!.mockResolvedValue([{ id: DESK, title: "Fix CI", updatedAt: now, agents: [], starred: false, groupName: null, linkedTo: "Fix CI" }]);
      bean.liveBotSteer = vi.fn(async () => ({ ok: true as const }));
      bean.listSkills!.mockResolvedValue([{ name: "review", description: "r", body: "# review\nSECRET local steps.", target: "chat" }]);
      bean.liveResume = vi.fn(async () => ({ error: "It's mid-task in Discord — Continue live here once it's idle." }));
      await mount();
      await openRow("Fix CI");
      await act(async () => { listeners.onSyncedChatEvent!({ surface: "discord", conversationId: "th1" }); });
      await flush();
      const banner = (): Element => shownChat().querySelector(".bean-agent-banner--bot")!;
      expect(banner().textContent).toContain("Claude Code · running in Discord bot");
      expect(banner().getAttribute("title")).toBe("Tool steps show in Discord until this session ends; then Continue live moves it to this Mac.");
      const mountId = bean.chatAttach!.mock.calls.at(-1)![0];
      // A message to the agent steers it through the bot; Stop sends `stop` the same way.
      const ta = shownChat().querySelector("textarea.bean-input--composer") as HTMLTextAreaElement;
      // A pending PDF's local path never rides along: the steer is the typed words only.
      bean.getPathForFile = vi.fn(() => "/Users/me/private/r.pdf");
      const drop = new Event("drop", { bubbles: true, cancelable: true });
      Object.defineProperty(drop, "dataTransfer", { value: { files: [new File(["%PDF-1.4\n%%EOF\n"], "r.pdf", { type: "application/pdf" })] } });
      await act(async () => { ta.dispatchEvent(drop); });
      await flush();
      await vi.waitFor(() => expect(shownChat().querySelector(".bean-chat-pending-file")).not.toBeNull());
      ta.value = "@claude also fix the lint";
      await act(async () => { ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
      await flush();
      expect(bean.liveBotSteer).toHaveBeenCalledWith("also fix the lint", mountId);
      expect(JSON.stringify(bean.liveBotSteer!.mock.calls)).not.toContain("/Users/me");
      // A skill's body (or a note, or a quote) would be echoed in the thread: refused, never sent.
      ta.value = "@claude /review it";
      await act(async () => { ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
      await flush();
      expect(bean.liveBotSteer).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(bean.liveBotSteer!.mock.calls)).not.toContain("SECRET");
      expect(shownChat().textContent).toContain("only plain messages reach it there");
      const button = (label: string): HTMLButtonElement => [...banner().querySelectorAll("button")].find((b) => b.textContent === label) as HTMLButtonElement;
      await act(async () => { button("Stop").click(); });
      await flush();
      expect(bean.liveBotSteer).toHaveBeenLastCalledWith("stop", mountId);
      // Continue live here resumes the thread's session (the host moves it first); a refusal says why.
      await act(async () => { button("Continue live here").click(); });
      await flush();
      expect(bean.liveResume).toHaveBeenCalledWith("s1", mountId);
      expect(shownChat().textContent).toContain("It's mid-task in Discord — Continue live here once it's idle.");
      // The bot let it go (exited, or the session ended there): ended · Continue live.
      bean.syncedChatList!.mockResolvedValue([dm, { ...thread, live: false, boundDesktopId: DESK }]);
      await act(async () => { listeners.onSyncedChatEvent!({ surface: "discord", conversationId: "th1" }); });
      await flush();
      expect(banner().textContent).toContain("Claude Code · ended · Continue live");
      expect(button("Continue live")).toBeTruthy();
    });

    it("other rows open read-only with the footer; Open here shows only when the row turns adoptable", async () => {
      const plain = { ...thread, conversationId: "th2", title: "Ideas", liveCli: undefined, resumable: false, adoptable: false };
      bean.syncedChatList!.mockResolvedValue([dm, plain]);
      await mount();
      await openRow("Ideas");
      expect(synced().textContent).toContain("Read-only here: only your threads with a live session open as desk chats.");
      expect(synced().querySelector(".bean-chat-adopt-offer")).toBeNull();
      bean.syncedChatList!.mockResolvedValue([dm, { ...plain, liveCli: "claude", adoptable: true }]);
      await act(async () => { listeners.onSyncedChatEvent!({ surface: "discord", conversationId: "th2" }); });
      await flush();
      const offer = synced().querySelector(".bean-chat-adopt-offer")!;
      expect(offer.textContent).toContain("This thread has a live session — open it as a desk chat to work on it here");
      expect(synced().textContent).not.toContain("Read-only here");
      await act(async () => { (offer.querySelector("button") as HTMLElement).click(); });
      await flush();
      expect(bean.chatAdopt).toHaveBeenCalledWith("th2", expect.any(String));
    });
  });
});
