// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { ChatWindow } from "../src/renderer/components/chat/ChatWindow.js";
import { HOME_THREAD_ID, continuedTo, conversationKeys, normalizeForSave, restoreItems, withBootstrapSummary } from "../src/renderer/components/chat/chat-thread.js";
import { TASK_BACKGROUND, chatTurns, handoffItems, keyedTurns, liveHandoff, modelHistory, placeSummary } from "../src/renderer/components/chat/agent-mode.js";
import type { ChatItem } from "../src/renderer/shared/chat-types.js";
import { roomBean } from "./room-bean.js";

// #1329: Home's Open as task — the gathered brief as a task chat's opening summary, and Home's
// inert `task-link` pointer row.
const TASK = "0b7f3a52-6c1d-4e8f-9a2b-3c4d5e6f7a8b";
const link: ChatItem = { kind: "task-link", id: "l1", threadId: TASK, title: "Plan the move" };

describe("withBootstrapSummary", () => {
  const user: ChatItem = { kind: "user", id: "u1", text: "go", source: "typed" };
  const reply: ChatItem = { kind: "reply", id: "r1", text: "ok" };

  it("lands at index 0, so a turn sent while it was gathered is still history", () => {
    const items = withBootstrapSummary([user, reply], "brief");
    expect(items[0]).toMatchObject({ kind: "summary", text: "brief" });
    expect(modelHistory(items)).toMatchObject({ summary: "brief", turns: [{ role: "user", content: "go" }, { role: "assistant", content: "ok" }] });
  });

  it("is dropped once the chat has a summary of its own (compaction's is newer), or when empty", () => {
    const compacted = placeSummary([user, reply], ["u1"], { text: "rolled", covers: 1 });
    expect(withBootstrapSummary(compacted, "brief")).toBe(compacted);
    expect(withBootstrapSummary([user], "  ")).toEqual([user]);
  });

  it("a later compaction summary takes over from it", () => {
    const items = placeSummary(withBootstrapSummary([user, reply], "brief"), ["u1", "r1"], { text: "rolled", covers: 2 });
    expect(modelHistory(items)).toEqual({ summary: "rolled", turns: [], owners: [] });
  });
});

describe("agent handoff", () => {
  it("carries a leading summary as framed background, never a later one", () => {
    const items: ChatItem[] = [{ kind: "summary", id: "s", text: "the move is in May" }, { kind: "user", id: "u", text: "book it" }, { kind: "summary", id: "s2", text: "rolled" }];
    expect(handoffItems(items)).toEqual([{ role: "user", text: `${TASK_BACKGROUND}\nthe move is in May` }, { role: "user", text: "book it" }]);
  });

  it("a live start hands the background over in the newest slot, so the host's tail never drops it", () => {
    const turns: ChatItem[] = Array.from({ length: 30 }, (_, i): ChatItem => ({ kind: "user", id: `u${i}`, text: `ask ${i}` }));
    const handed = liveHandoff([{ kind: "summary", id: "s", text: "the move is in May" }, ...turns]);
    expect(handed).toHaveLength(31);
    expect(handed.at(-1)).toEqual({ role: "user", text: `${TASK_BACKGROUND}\nthe move is in May` });
    expect(liveHandoff(turns)).toEqual(handoffItems(turns));
  });
});

describe("task-link item", () => {
  it("normalizes to known fields, caps the title, and drops a pointer to Home or a non-UUID", () => {
    const saved = normalizeForSave([
      { ...link, title: "x".repeat(150), extra: 1 } as ChatItem,
      { ...link, id: "l2", threadId: HOME_THREAD_ID.toUpperCase() },
      { ...link, id: "l3", threadId: "not-a-uuid" },
    ]);
    expect(saved).toEqual([{ kind: "task-link", id: "l1", threadId: TASK, title: "x".repeat(100) }]);
  });

  it("restores with a fresh id and the same thread id", () => {
    const [back] = restoreItems([link]);
    expect(back).toMatchObject({ kind: "task-link", threadId: TASK, title: "Plan the move" });
    expect(back!.id).not.toBe("l1");
  });

  it("is never model history, memory, the main log, a sidebar touch, a handoff, or read-only", () => {
    const items: ChatItem[] = [{ kind: "user", id: "u", text: "hi", source: "typed" }, link];
    expect(chatTurns(items)).toHaveLength(1);
    expect(chatTurns(items, { memory: true })).toHaveLength(1);
    expect(keyedTurns(items).map((t) => t.key)).toEqual(["u"]);
    expect(handoffItems(items)).toHaveLength(1);
    expect([...conversationKeys(items)]).toEqual(["u:u"]);
    expect(continuedTo(items)).toBeUndefined();
  });
});

describe("ChatWindow Open as task", () => {
  const HOME = HOME_THREAD_ID;
  const listeners: Record<string, (...args: unknown[]) => void> = {};
  let bean: Record<string, ReturnType<typeof vi.fn>>;
  let chats: ReturnType<typeof roomBean>;
  let root: HTMLDivElement;
  const now = new Date().toISOString();
  const homeThread = () => ({
    id: HOME, title: "Home", noteSlug: null,
    items: [{ kind: "reply", id: "r", text: "Your lease ends in May", at: now }],
  });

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
  const openAsTask = (): Element | null => shownChat().querySelector(".bean-quote-draft-task");
  const stageReply = async (): Promise<void> => click(shownChat().querySelector('[aria-label="Reply to this message"]'));
  const gather = (): { resolve: (v: unknown) => void; reject: (e: unknown) => void } => {
    let resolve!: (v: unknown) => void;
    let reject!: (e: unknown) => void;
    bean.chatGatherContext!.mockReturnValueOnce(new Promise((res, rej) => { resolve = res; reject = rej; }));
    return { resolve: (v) => resolve(v), reject: (e) => reject(e) };
  };
  const homeLink = (): ChatItem | undefined => chats.saved(HOME)?.find((it) => it.kind === "task-link");

  beforeEach(() => {
    bean = {
      getModel: vi.fn(async () => "m"),
      listProjects: vi.fn(async () => []),
      listSkills: vi.fn(async () => []),
      availableClis: vi.fn(async () => ["claude"]),
      availableModels: vi.fn(async () => []),
      chat: vi.fn(async () => ({ reply: "on it", model: "m" })),
      chatThreadList: vi.fn(async () => []),
      syncedChatList: vi.fn(async () => []),
      savedChat: vi.fn(async (id: string) => (id === HOME ? homeThread() : undefined)),
      chatGatherContext: vi.fn(async () => ({ brief: "Lease ends May 31; movers not booked.", title: "Book the movers" })),
      chatAttach: vi.fn(),
      chatRelease: vi.fn(),
      homePending: vi.fn(async () => 0),
    };
    chats = roomBean(bean, listeners);
    root = document.createElement("div");
    document.body.appendChild(root);
  });
  afterEach(() => { render(null, root); document.body.innerHTML = ""; localStorage.clear(); });

  const openHome = async (): Promise<void> => {
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    await click(homeRow());
  };

  it("spins a quote off into a task chat: staged unsent, context gathered from Home's mount at index 0, linked back after the first save", async () => {
    await openHome();
    const homeMount = bean.chatAttach!.mock.calls.at(-1)![0];
    await stageReply();
    const g = gather();
    await click(openAsTask());

    // A fresh task chat, shown at once, with the quote staged (no jump target) and nothing sent.
    expect(root.querySelector(".bean-chat-sidebar-home--active")).toBeNull();
    expect(bean.chatGatherContext).toHaveBeenCalledWith({ from: "Bean", text: "Your lease ends in May" }, homeMount);
    expect(shownChat().querySelector(".bean-quote-draft")?.textContent).toContain("Your lease ends in May");
    expect((shownChat().querySelector(".bean-quote-draft-body") as HTMLButtonElement).disabled).toBe(true);
    expect(openAsTask()).toBeNull(); // only Home offers it
    expect(shownChat().textContent).toContain("Gathering context from your chat with Bean…");
    expect(bean.chat).not.toHaveBeenCalled();

    g.resolve({ brief: "Lease ends May 31; movers not booked.", title: "Book the movers" });
    await flush();
    const row = shownChat().querySelector("details.bean-status--details");
    expect(row?.textContent).toContain("Brought context from your chat with Bean");
    expect(row?.textContent).toContain("Lease ends May 31");

    await send("find movers for the 30th");
    expect(bean.chat!.mock.calls[0]![0]).toMatchObject({ message: "find movers for the 30th" });
    const task = chats.room();
    expect(task.title).toBe("Book the movers");
    expect(task.state.items[0]).toMatchObject({ kind: "summary", text: "Lease ends May 31; movers not booked." });
    expect(JSON.stringify(task.state.items)).toContain("Your lease ends in May"); // the quote goes with it

    // Home (hidden, still mounted) gets the pointer, saved with it; it opens the task chat.
    expect(homeLink()).toMatchObject({ threadId: task.chatId, title: "Book the movers" });
    await click(homeRow());
    const pointer = shownChat().querySelector(`[aria-label="Open task chat Book the movers"]`);
    expect(pointer?.parentElement?.textContent).toContain("Moved to a task chat · Book the movers");
    expect(shownChat().querySelector("textarea.bean-input--composer")).not.toBeNull(); // Home stays writable
    await click(pointer);
    expect(root.querySelector(".bean-chat-sidebar-home--active")).toBeNull();
    expect(shownChat().textContent).toContain("find movers for the 30th");
  });

  it("a brief that lands after the first send still leads the history, and a failed gather says so", async () => {
    await openHome();
    await stageReply();
    const g = gather();
    await click(openAsTask());
    await send("first ask");
    g.resolve({ brief: "late brief" });
    await flush();
    await send("second ask"); // takes it along
    const items = chats.items();
    expect(items[0]).toMatchObject({ kind: "summary", text: "late brief" });
    expect(items.some((it) => it.kind === "user" && it.text.endsWith("first ask"))).toBe(true);

    await click(homeRow());
    await stageReply();
    const g2 = gather();
    await click(openAsTask());
    g2.reject(new Error("unknown op"));
    await flush();
    expect(shownChat().textContent).toContain("Couldn't gather context — your quote goes along.");
    expect(shownChat().querySelector(".bean-quote-draft")).not.toBeNull();
  });

  it("a spin-off left unsent links nothing, and its late brief changes nothing", async () => {
    await openHome();
    await stageReply();
    const g = gather();
    await click(openAsTask());
    await click(shownChat().querySelector(".bean-quote-draft-close")); // nothing left to keep
    await click(homeRow());
    g.resolve({ brief: "too late" });
    await flush();
    expect(shownChat().textContent).not.toContain("Moved to a task chat");
    expect(homeLink()).toBeUndefined();
    expect([...chats.rooms.activeIds()]).toEqual([HOME]);
  });

  it("is disabled while the remote core is offline", async () => {
    await openHome();
    await stageReply();
    expect((openAsTask() as HTMLButtonElement).disabled).toBe(false);
    await act(async () => { listeners.onCoreStatus?.({ kind: "remote", state: "reconnecting", host: "box" }); });
    expect((openAsTask() as HTMLButtonElement).disabled).toBe(true);
    await act(async () => { listeners.onCoreStatus?.({ kind: "local" }); });
  });
});
