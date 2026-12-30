// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { getDesktopChat } from "@bean/core";
import { ChatWindow } from "../src/renderer/components/chat/ChatWindow.js";
import { LOCAL_CORE, roomBean } from "./room-bean.js";

// #516: the history sidebar switches chats inside the one window — evict (release),
// then mount the pick with a new mount id. #517: a chat with work in flight stays mounted, hidden.
describe("ChatWindow switches chats in place", () => {
  const OTHER = "9f1d7c2e-3b4a-4e6f-8a1b-5c2d3e4f5a6b";
  const listeners: Record<string, (...args: unknown[]) => void> = {};
  const calls: string[] = [];
  let bean: Record<string, ReturnType<typeof vi.fn>>;
  let root: HTMLDivElement;
  let chats: ReturnType<typeof roomBean>;

  const flush = async (): Promise<void> => { await act(async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); }); };
  const shownChat = (): Element => root.querySelector(".bean-chat:not([hidden])")!;
  const send = async (text: string): Promise<void> => {
    const ta = shownChat().querySelector("textarea.bean-input--composer") as HTMLTextAreaElement;
    ta.value = text;
    await act(async () => { ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    await flush();
  };
  const clickEl = async (el: Element | null | undefined): Promise<void> => {
    if (!el) throw new Error("no element");
    await act(async () => { (el as HTMLElement).click(); });
    await flush();
  };
  const rowOf = (title: string): Element | undefined => [...root.querySelectorAll(".bean-chat-sidebar-row")].find((b) => b.textContent?.includes(title));
  const otherRow = (): Element | undefined => rowOf("other chat")?.querySelector(".bean-chat-sidebar-open") ?? undefined;
  const openRow = (title: string): Element | undefined => rowOf(title)?.querySelector(".bean-chat-sidebar-open") ?? undefined;
  const button = (label: string, within: Element = root): Element | undefined =>
    [...within.querySelectorAll("button")].find((b) => b.textContent?.trim() === label);
  const delegateReply = { reply: "on it", model: "m", proposedDelegate: { projectPath: "/p", instruction: "audit", composedPrompt: "audit" } };
  const mounts = (ch: string): string[] => bean[ch]!.mock.calls.map((c) => c[0] as string);

  beforeEach(() => {
    calls.length = 0;
    bean = {
      ...LOCAL_CORE,
      getModel: vi.fn(async () => "m"),
      listProjects: vi.fn(async () => []),
      listSkills: vi.fn(async () => []),
      availableClis: vi.fn(async () => ["claude"]),
      availableModels: vi.fn(async () => []),
      chat: vi.fn(async () => ({ reply: "first reply", model: "m" })),
      chatThreadList: vi.fn(async () => [{ id: OTHER, title: "other chat", updatedAt: new Date().toISOString(), agents: [], starred: false }]),
      savedChat: vi.fn(async () => ({ id: OTHER, title: "other chat", items: [{ kind: "reply", id: "item-1", text: "restored reply" }], noteSlug: null })),
      roomSubscribe: vi.fn(),
      chatAttach: vi.fn((m: string) => { calls.push(`attach ${m}`); }),
      chatRelease: vi.fn((m: string) => { calls.push(`release ${m}`); }),
      allowChatClose: vi.fn(),
      claimChatClose: vi.fn(async () => true),
    };
    chats = roomBean(bean, listeners);
    root = document.createElement("div");
    document.body.appendChild(root);
  });
  afterEach(() => { render(null, root); document.body.innerHTML = ""; localStorage.clear(); });

  it("a pushed prompt (Continue in chat) starts a new chat instead of landing in the one on screen", async () => {
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    const first = mounts("chatAttach")[0]!;
    await send("hello there");
    await act(async () => { bean.getPendingChatPrompt = vi.fn().mockResolvedValueOnce({ prompt: "pick up the note", label: "Continue: n" }); listeners.onChatPrompt!(undefined); });
    await flush();
    const second = mounts("chatAttach")[1]!;
    expect(second).not.toBe(first);
    expect(bean.chat!.mock.calls.map((c) => [(c[0] as { message: string }).message, c[1]])).toEqual([["hello there", first], ["pick up the note", second]]);
    expect(shownChat().textContent).toContain("Continue: n");
    expect(shownChat().textContent).not.toContain("hello there");

    // A later New chat is a plain empty one — the prompt was used up.
    await clickEl(root.querySelector(".bean-chat-sidebar-new"));
    expect(bean.chatAttach).toHaveBeenCalledTimes(3);
    expect(bean.chat).toHaveBeenCalledTimes(2);
    expect(rowOf("Continue: n")).toBeDefined(); // a chat of its own, so it's in history
  });

  it("a restored chat whose note lookup failed keeps its link (#1541), and so does one whose note is gone for now", async () => {
    for (const lookup of [() => Promise.reject(new Error("Not connected to the core — reconnecting.")), async () => []]) {
      bean.savedChat!.mockResolvedValue({ id: OTHER, title: "other chat", items: [{ kind: "reply", id: "item-1", text: "restored reply" }], noteSlug: "n1" });
      bean.listNotes = vi.fn(lookup);
        await act(async () => { render(h(ChatWindow, {}), root); });
      await flush();
      await clickEl(otherRow());
      await send("more on this");
      expect(getDesktopChat(chats.dbFile, OTHER)?.noteSlug).toBe("n1");
      render(null, root);
    }
  });

  it("a push runs only the stored copy it claims, so an already-claimed prompt never replays", async () => {
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    bean.getPendingChatPrompt = vi.fn(async () => undefined);
    await act(async () => { listeners.onChatPrompt!({ prompt: "already run", label: "x" }); });
    await flush();
    expect(bean.getPendingChatPrompt).toHaveBeenCalledTimes(1);
    expect(bean.chat).not.toHaveBeenCalled();
  });

  it("Add to current chat (here) lands in the chat on screen, used or not", async () => {
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    const first = mounts("chatAttach")[0]!;
    await send("hello there");
    await act(async () => { bean.getPendingChatPrompt = vi.fn().mockResolvedValueOnce({ prompt: "pick up the note", label: "Continue: n", here: true }); listeners.onChatPrompt!(undefined); });
    await flush();
    expect(mounts("chatAttach")).toEqual([first]);
    expect(bean.chat!.mock.calls.map((c) => c[1])).toEqual([first, first]);
    expect(shownChat().textContent).toContain("hello there");
  });

  // #947: a restoring chat has no thread and no items yet, but it isn't blank — a prompt run there
  // would merge into the restored thread once it loads.
  it("a pushed prompt during a history restore starts a new chat; the late restore changes nothing", async () => {
    let restore: (v: unknown) => void = () => {};
    bean.savedChat!.mockImplementationOnce(() => new Promise((r) => { restore = r; }));
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    await clickEl(otherRow());
    const restoring = mounts("chatAttach")[1]!;
    await act(async () => { bean.getPendingChatPrompt = vi.fn().mockResolvedValueOnce({ prompt: "pick up the note", label: "Continue: n" }); listeners.onChatPrompt!(undefined); });
    await flush();
    const fresh = mounts("chatAttach")[2];
    expect(fresh).toBeDefined();
    expect(calls).toContain(`release ${restoring}`);
    expect(bean.chat!.mock.calls.map((c) => c[1])).toEqual([fresh]);

    await act(async () => { restore({ id: OTHER, title: "other chat", items: [{ kind: "reply", id: "item-1", text: "restored reply" }], noteSlug: null }); });
    await flush();
    expect(root.textContent).not.toContain("restored reply");
    expect(shownChat().textContent).toContain("Continue: n");
    expect(rowOf("other chat")?.classList.contains("bean-chat-sidebar-row--active")).toBe(false);
    expect(bean.chat).toHaveBeenCalledTimes(1);
  });

  it("New chat during a history restore switches instead of doing nothing", async () => {
    let restore: (v: unknown) => void = () => {};
    bean.savedChat!.mockImplementationOnce(() => new Promise((r) => { restore = r; }));
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    await clickEl(otherRow());
    await clickEl(root.querySelector(".bean-chat-sidebar-new"));
    expect(bean.chatAttach).toHaveBeenCalledTimes(3);
    await act(async () => { restore({ id: OTHER, title: "other chat", items: [{ kind: "reply", id: "item-1", text: "restored reply" }], noteSlug: null }); });
    await flush();
    expect(root.textContent).not.toContain("restored reply");
  });

  it("Add to current chat while Bean is answering is refused with a note, not queued", async () => {
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    let answer: (v: unknown) => void = () => {};
    bean.chat!.mockImplementationOnce(() => new Promise((r) => { answer = r; }));
    const ta = shownChat().querySelector("textarea.bean-input--composer") as HTMLTextAreaElement;
    ta.value = "hello there";
    await act(async () => { ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    await act(async () => { bean.getPendingChatPrompt = vi.fn().mockResolvedValueOnce({ prompt: "pick up the note", label: "Continue: n", here: true }); listeners.onChatPrompt!(undefined); });
    await flush();
    expect(shownChat().textContent).toContain('send "Continue: n" again');
    await act(async () => { answer({ reply: "first reply", model: "m" }); });
    await flush();
    expect(bean.chat).toHaveBeenCalledTimes(1);
  });

  it("evicts the shown chat (release) and restores the pick under a new mount", async () => {
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    const first = mounts("chatAttach")[0]!;
    await send("hello there");
    expect(root.textContent).toContain("first reply");
    expect(bean.chat!.mock.calls[0]![1]).toBe(first);

    await clickEl(otherRow());
    const second = mounts("chatAttach")[1]!;
    expect(second).not.toBe(first);
    expect(calls).toEqual([`attach ${first}`, `release ${first}`, `attach ${second}`]);
    expect(bean.roomSubscribe).toHaveBeenLastCalledWith(OTHER, { mountId: second });
    expect(root.textContent).toContain("restored reply");
    expect(root.textContent).not.toContain("first reply");
    expect(document.activeElement).toBe(root.querySelector("textarea.bean-input--composer"));
  });

  it("New chat on an untouched empty chat does nothing; on a used one it mounts an empty chat", async () => {
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    await clickEl(root.querySelector(".bean-chat-sidebar-new"));
    expect(bean.chatRelease).not.toHaveBeenCalled();
    await send("hello there");
    await clickEl(root.querySelector(".bean-chat-sidebar-new"));
    expect(bean.chatRelease).toHaveBeenCalledTimes(1);
    expect(bean.chatAttach).toHaveBeenCalledTimes(2);
    expect(bean.savedChat).not.toHaveBeenCalled();
    expect(root.querySelectorAll(".bean-bubble")).toHaveLength(0);
  });

  it("a delegate runs on in a saved chat switched away from: the window lets go of it, the row spins then dots, its summary is there on return", async () => {
    bean.delegateStart = vi.fn(async () => "task1");
    bean.chat!.mockResolvedValueOnce(delegateReply);
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    const first = mounts("chatAttach")[0]!;
    await send("hello there");
    await clickEl(button("Delegate", shownChat()));
    expect(bean.delegateStart).toHaveBeenCalledWith(expect.anything(), first);

    await clickEl(otherRow());
    expect(calls).toEqual([`attach ${first}`, `release ${first}`, `attach ${mounts("chatAttach")[1]}`]);
    expect(shownChat().textContent).toContain("restored reply");
    expect(rowOf("hello there")!.querySelector(".bean-chat-sidebar-spinner")).not.toBeNull();

    // It ends while B is shown: its outcome turn runs in A at once, with no window on it.
    bean.chat!.mockResolvedValueOnce({ reply: "the audit found nothing", model: "m" });
    await act(async () => { listeners.onDelegateEvent!({ taskId: "task1", type: "done", result: "clean", mountId: first }); });
    await flush();
    // It names its settled task: the host's only key to an automatic follow-up (#1132).
    expect(bean.chat!.mock.calls.at(-1)![0]).toMatchObject({ source: "loopback", settledTask: "task1" });
    expect(shownChat().textContent).not.toContain("the audit found nothing");
    expect(rowOf("hello there")!.querySelector(".bean-chat-sidebar-spinner")).toBeNull();
    expect(rowOf("hello there")!.querySelector(".bean-chat-sidebar-dot")).not.toBeNull();

    await clickEl(openRow("hello there"));
    expect(shownChat().textContent).toContain("the audit found nothing");
    expect(root.querySelector(".bean-chat-sidebar-dot")).toBeNull();
  });

  it("a set-time sprout card schedules its frozen time once and never runs now; a refusal or a lost answer isn't offered again (#1762)", async () => {
    const once = { at: "2026-12-26T03:00:00.000Z", replaces: "2026-12-27T03:00:00.000Z", when: "Fri, Dec 25, 10:00 PM (America/Toronto)" };
    const plan = { routine: "digest", action: "run", actionLine: `Runs once ${once.when}`, resultsTo: "this chat", paused: false, queuesNew: false, once };
    bean.chatSproutRun = vi.fn();
    bean.routinesRunOnce = vi.fn();
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    const ask = async (answer: () => Promise<unknown>): Promise<string> => {
      bean.routinesRunOnce!.mockImplementationOnce(answer);
      bean.chat!.mockResolvedValueOnce({ reply: "want me to?", model: "m", sproutRun: plan });
      await send("run digest at 10");
      await clickEl(button("Schedule", shownChat()));
      await flush();
      expect(button("Schedule", shownChat())).toBeUndefined();
      return [...shownChat().querySelectorAll(".bean-card")].at(-1)!.textContent!;
    };
    expect(await ask(async () => ({ status: "scheduled", name: "digest", at: once.at }))).toContain(`Scheduled for ${once.when}`);
    expect(bean.routinesRunOnce).toHaveBeenLastCalledWith("digest", { at: once.at, replaces: once.replaces });
    expect(await ask(async () => ({ status: "refused", reason: "changed" }))).toContain("Not scheduled: its pending run changed since this card. Ask me again");
    expect(await ask(async () => ({ status: "refused", reason: "invalid" }))).toContain("that time has passed");
    // The answer is lost on its way here: the chat has it.
    chats.wire.roomCard = () => { throw new Error("Lost the connection to mac — reconnecting"); };
    expect(await ask(async () => ({ status: "scheduled", name: "digest", at: once.at }))).toContain(`Scheduled for ${once.when}`);
    expect(bean.chatSproutRun).not.toHaveBeenCalled();
  });

  it("a sprout card answers at admission; it runs on without the window, and the result turn lands there, after a busy turn (#921)", async () => {
    const plan = { routine: "digest", action: "run", actionLine: "Runs its steps once now", resultsTo: "a note", paused: false, queuesNew: false };
    bean.chatSproutRun = vi.fn(async () => ({ jobId: "job1" }));
    bean.chat!.mockResolvedValueOnce({ reply: "want me to?", model: "m", sproutRun: plan });
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    const first = mounts("chatAttach")[0]!;
    await send("run digest");
    await clickEl(button("Run", shownChat()));
    const [, thread, mount] = bean.chatSproutRun.mock.calls[0]!;
    expect(mount).toBe(first);
    expect(thread).toMatch(/^[0-9a-f-]{36}$/);
    const running = (): string | null | undefined => shownChat().querySelector(".bean-delegate-state--running")?.textContent;
    expect(running()).toBe("Running"); // answered; still running, no Stop

    await clickEl(otherRow());
    expect(bean.chatRelease).toHaveBeenCalledWith(first); // the core goes on with it
    expect(rowOf("run digest")!.querySelector(".bean-chat-sidebar-spinner")).not.toBeNull();

    // Back in A, a Bean turn is running when the result arrives: it runs after that turn.
    await clickEl(openRow("run digest"));
    let reply: (r: unknown) => void = () => {};
    bean.chat!.mockImplementationOnce(() => new Promise((r) => { reply = r; }));
    await send("meanwhile");
    await act(async () => { chats.sproutEnded({ jobId: "job1", status: "ok", text: "digest finished ✓" }); });
    await flush();
    expect(bean.chat!.mock.calls.at(-1)![0].message).toBe("meanwhile");
    bean.chat!.mockResolvedValueOnce({ reply: "the digest went out", model: "m" });
    await act(async () => { reply({ reply: "sure", model: "m" }); });
    await flush();
    expect(bean.chat!.mock.calls.at(-1)).toEqual([expect.objectContaining({ source: "loopback", message: expect.stringContaining('[sprout result for "digest"]: digest finished ✓') }), mounts("chatAttach").at(-1)]);
    expect(shownChat().textContent).toContain("the digest went out");
    expect(shownChat().textContent).toContain("Finished");
    // A repeated push loops nothing back again.
    await act(async () => { chats.sproutEnded({ jobId: "job1", status: "ok", text: "digest finished ✓" }); });
    await flush();
    expect(bean.chat!.mock.calls.filter((c) => c[0].source === "loopback")).toHaveLength(1);
  });

  it("a restored chat's running sprout card shows how the run really ended and loops it back (#921)", async () => {
    const plan = { routine: "digest", action: "run", actionLine: "Runs its steps once now", resultsTo: "a note", paused: false, queuesNew: false };
    bean.savedChat!.mockResolvedValueOnce({
      id: OTHER, title: "other chat", noteSlug: null,
      items: [{ kind: "sprout", id: "item-1", plan, state: "running", jobId: "job1" }],
    });
    bean.chat!.mockResolvedValueOnce({ reply: "it was cut off by a restart", model: "m" });
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    await clickEl(otherRow());
    // The core brings what is owed once a window shows the chat.
    await act(async () => { chats.sproutEnded({ jobId: "job1", status: "interrupted", text: "digest was interrupted ✗" }); });
    await flush();
    expect(shownChat().textContent).toContain("Interrupted — Bean restarted before it finished");
    expect(bean.chat!.mock.calls.at(-1)![0]).toMatchObject({ source: "loopback", message: expect.stringContaining("digest was interrupted ✗") });
    expect(shownChat().textContent).toContain("it was cut off by a restart");
  });

  it("a loopback queued behind a gap-marked turn sends that turn with its marker and reply (#977)", async () => {
    const plan = { routine: "digest", action: "run", actionLine: "Runs its steps once now", resultsTo: "a note", paused: false, queuesNew: false };
    const then = new Date(Date.now() - 5 * 3_600_000).toISOString();
    bean.savedChat!.mockResolvedValueOnce({
      id: OTHER, title: "other chat", noteSlug: null,
      items: [
        { kind: "user", id: "item-0", text: "earlier", at: then },
        { kind: "sprout", id: "item-1", plan, state: "running", jobId: "job1" },
        { kind: "sprout", id: "item-2", plan, state: "running", jobId: "job2" },
      ],
    });
    bean.chat!.mockResolvedValueOnce({ reply: "one", model: "m", gapMarker: "[— M —]" });
    bean.chat!.mockResolvedValueOnce({ reply: "two", model: "m" });
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    await clickEl(otherRow());
    await act(async () => { for (const [jobId, text] of [["job1", "first ✓"], ["job2", "second ✓"]]) chats.sproutEnded({ jobId: jobId!, status: "ok", text: text! }); });
    await flush();
    await vi.waitFor(() => expect(bean.chat).toHaveBeenCalledTimes(2));
    const [first, second] = bean.chat!.mock.calls.map((c) => c[0] as { gap?: boolean; history: Array<{ role: string; content: string }> });
    expect(first!.gap).toBe(true);
    expect(second!.gap).toBeUndefined();
    const marked = second!.history.findIndex((t) => t.content.startsWith("[— M —]\n[sprout result"));
    expect(marked).toBeGreaterThanOrEqual(0);
    expect(second!.history[marked + 1]).toMatchObject({ role: "assistant", content: "one" });
  });

  it("trimming older rows keeps the kept rows mounted, so their state survives (#977)", async () => {
    const facts = (tag: string) => Array.from({ length: 300 }, (_, i) => ({ text: `${tag} ${i}` }));
    bean.chat!.mockResolvedValueOnce({ reply: "filler", model: "m", remembered: facts("early") });
    bean.chat!.mockResolvedValueOnce({ reply: "keep me", model: "m" });
    bean.chat!.mockResolvedValueOnce({ reply: "more", model: "m", remembered: facts("late") });
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    await send("one");
    await send("two");
    const kept = [...shownChat().querySelectorAll(".bean-bubble--bean")].find((b) => b.textContent?.includes("keep me"))!;
    await send("three"); // past THREAD_ITEMS_MAX + slack: the oldest rows go
    await flush();
    expect(shownChat().textContent).not.toContain("early 0");
    expect(kept.isConnected).toBe(true);
  });

  it("a chat left while Bean answers is let go: the late answer lands in it, unread", async () => {
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    const first = mounts("chatAttach")[0]!;
    await send("hello there");
    let reply: (r: unknown) => void = () => {};
    bean.chat!.mockImplementationOnce(() => new Promise((r) => { reply = r; }));
    await send("and then");
    await clickEl(otherRow()); // the core has the message
    expect(calls).toContain(`release ${first}`);
    await act(async () => { reply({ reply: "late answer", model: "m" }); });
    await flush();
    expect(rowOf("hello there")!.querySelector(".bean-chat-sidebar-dot")).not.toBeNull();
    expect(root.querySelectorAll(".bean-chat")).toHaveLength(1);
  });

  it("leaving an off-the-record chat with a running task asks first; Stop & switch stops it and discards the chat", async () => {
    bean.delegateStart = vi.fn(async () => "task1");
    bean.delegateCancel = vi.fn();
    bean.chat!.mockResolvedValueOnce(delegateReply);
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    const first = mounts("chatAttach")[0]!;
    await send("hello there");
    await clickEl(button("Delegate", shownChat()));
    await clickEl(button("Off the record", shownChat()));
    await clickEl(otherRow());
    expect(root.textContent).toContain("Leaving discards this chat and stops its task.");
    await clickEl(button("Keep working"));
    expect(root.querySelector(".bean-memory-review")).toBeNull();
    expect(bean.chatAttach).toHaveBeenCalledTimes(1);

    await clickEl(otherRow());
    await clickEl(button("Stop & switch"));
    expect(bean.delegateCancel).toHaveBeenCalledWith("task1");
    expect(calls.slice(-2)).toEqual([`release ${first}`, `attach ${mounts("chatAttach")[1]}`]);
    expect(root.querySelectorAll(".bean-chat")).toHaveLength(1);
  });

  it("an open agent session marks its row (spinner only mid-turn); an avatar bubble brings the chat back", async () => {
    bean.liveStart = vi.fn(async () => ({ sessionId: "s1", handedOver: 0 }));
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    const first = mounts("chatAttach")[0]!;
    await send("hello there");
    await send("@claude fix X");
    const row = (): Element => rowOf("hello there")!;
    expect(row().classList.contains("bean-chat-sidebar-row--live")).toBe(true);
    expect(row().querySelector(".bean-chat-sidebar-spinner")).not.toBeNull(); // the opening turn runs
    await act(async () => { listeners.onLiveEvent!({ sessionId: "s1", agent: "claude", mountId: first, seq: 1, type: "turn", result: "done X" }); });
    await flush();
    expect(row().querySelector(".bean-chat-sidebar-spinner")).toBeNull(); // waiting for you
    expect(row().classList.contains("bean-chat-sidebar-row--live")).toBe(true);
    // A queued follow-up's turn starts on its own: its output spins the row again.
    await act(async () => { listeners.onLiveEvent!({ sessionId: "s1", agent: "claude", mountId: first, seq: 2, type: "output", line: "Edit y.ts" }); });
    await flush();
    expect(row().querySelector(".bean-chat-sidebar-spinner")).not.toBeNull();
    await act(async () => { listeners.onLiveEvent!({ sessionId: "s1", agent: "claude", mountId: first, seq: 3, type: "turn", result: "done Y" }); });
    await flush();

    await clickEl(otherRow());
    expect(shownChat().textContent).toContain("restored reply");
    expect(row().classList.contains("bean-chat-sidebar-row--live")).toBe(true); // left, still open
    await act(async () => { listeners.onShowChatMount!(first); });
    await flush();
    expect(shownChat().textContent).toContain("done X");
    expect(root.querySelector(".bean-chat-sidebar-row--active")!.textContent).toContain("hello there");

    // Session over, chat left (idle, so evicted): a lingering bubble still reopens its thread.
    await act(async () => { listeners.onLiveEvent!({ sessionId: "s1", agent: "claude", mountId: first, seq: 4, type: "ended", reason: "stopped" }); });
    await flush();

    expect(row().classList.contains("bean-chat-sidebar-row--live")).toBe(false);
    await clickEl(otherRow());
    expect(bean.chatRelease).toHaveBeenCalledWith(first);
    await act(async () => { listeners.onShowChatMount!(first); });
    await flush();
    expect(mounts("chatAttach").at(-1)).not.toBe(first);
    expect(shownChat().textContent).toContain("done X");
  });

  it("closing the window counts and stops an off-the-record chat's task; a saved chat's run on (#1951)", async () => {
    let n = 0;
    bean.delegateStart = vi.fn(async () => `task${++n}`);
    bean.delegateCancel = vi.fn();
    bean.chat!.mockResolvedValueOnce(delegateReply);
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    await send("hello there");
    await clickEl(button("Delegate", shownChat()));
    await clickEl(otherRow());
    bean.chat!.mockResolvedValueOnce(delegateReply);
    await send("audit this one too");
    await clickEl(button("Delegate", shownChat()));
    await clickEl(button("Off the record", shownChat()));

    await act(async () => { listeners.onReviewBeforeClose!({ mode: "review", requestId: 1 }); });
    await flush();
    expect(root.textContent).toContain("A delegated task is still running — closing will stop it.");
    expect(bean.allowChatClose).not.toHaveBeenCalled();
    await clickEl(button("Stop & close"));
    expect(bean.delegateCancel!.mock.calls.map((c) => c[0])).toEqual(["task2"]);
    expect(bean.allowChatClose).toHaveBeenCalledTimes(1);
  });

  // A saved chat with a delegate and an agent, and an off-the-record one with a delegate.
  it.each([
    { core: { kind: "local" }, title: "A delegated task is still running — closing will stop it." },
    { core: { kind: "remote", host: "me@box", state: "attached" }, title: "A delegated task is still running — closing will stop it. Bean's other work continues on me@box." },
  ])("closing on a $core.kind core counts and stops only what ends with the window (#1951)", async ({ core, title }) => {
    let n = 0;
    bean.coreStatus = vi.fn(async () => core);
    bean.delegateStart = vi.fn(async () => `task${++n}`);
    bean.delegateCancel = vi.fn();
    bean.liveStart = vi.fn(async () => ({ sessionId: "s1", handedOver: 0 }));
    bean.liveStop = vi.fn();
    vi.resetModules(); // the core status is kept per module
    const fresh = (await import("../src/renderer/components/chat/ChatWindow.js")).ChatWindow;
    await act(async () => { render(h(fresh, {}), root); });
    await flush();
    bean.chat!.mockResolvedValueOnce(delegateReply);
    await send("hello there");
    await clickEl(button("Delegate", shownChat()));
    await send("@claude fix X");
    await clickEl(otherRow());
    bean.chat!.mockResolvedValueOnce(delegateReply);
    await send("audit this one too");
    await clickEl(button("Delegate", shownChat()));
    await clickEl(button("Off the record", shownChat()));

    await act(async () => { listeners.onReviewBeforeClose!({ mode: "review", requestId: 1 }); });
    await flush();
    expect(root.querySelector(".bean-memory-review")!.textContent).toContain(title);
    await clickEl(button("Stop & close"));
    expect(bean.delegateCancel!.mock.calls.map((c) => c[0]).sort()).toEqual(["task2"]);
    expect(bean.liveStop).not.toHaveBeenCalled();
    expect(bean.allowChatClose).toHaveBeenCalledTimes(1);
  });

  it.each([
    { core: { kind: "local" } },
    { core: { kind: "remote", host: "me@box", state: "attached" } },
  ])("Bean answering in a saved chat: closing on a $core.kind core asks nothing (#1951)", async ({ core }) => {
    bean.coreStatus = vi.fn(async () => core);
    bean.chat = vi.fn(() => new Promise(() => {}));
    vi.resetModules();
    const fresh = (await import("../src/renderer/components/chat/ChatWindow.js")).ChatWindow;
    await act(async () => { render(h(fresh, {}), root); });
    await flush();
    await send("hello there");
    await act(async () => { listeners.onReviewBeforeClose!({ mode: "review", requestId: 1 }); });
    await flush();
    expect(root.querySelector(".bean-memory-review")).toBeNull();
    expect(bean.allowChatClose).toHaveBeenCalledTimes(1);
  });

  // #1951: the work of a saved chat goes on while no window is open.
  describe("a window opened after a close", () => {
    const row = (activity: object) => ({ id: OTHER, title: "other chat", updatedAt: new Date().toISOString(), agents: [], starred: false, activity: { working: false, live: false, awaiting: false, ...activity } });
    const reopen = async (activity: object): Promise<void> => {
      bean.chatThreadList!.mockResolvedValue([row(activity)]);
      await act(async () => { render(h(ChatWindow, {}), root); });
      await flush();
      await clickEl(otherRow());
      render(null, root);
      await act(async () => { render(h(ChatWindow, {}), root); });
      await flush();
    };
    const shows = (): boolean => root.querySelector(".bean-chat-sidebar-row--active")?.textContent?.includes("other chat") ?? false;

    it.each([[{ working: true }, true], [{ live: true }, true], [{ awaiting: true }, true], [{}, false]])("with %o in the chat it showed last: back on it = %s", async (activity, back) => {
      await reopen(activity);
      expect(shows()).toBe(back);
      if (back) await flush();
      expect(shownChat().textContent!.includes("restored reply")).toBe(back);
    });

    it("opened with no place in mind (the Chat tile, the shortcut): that chat while it works, else Home", async () => {
      const home = (): boolean => root.querySelector(".bean-chat-sidebar-home--active") !== null;
      bean.getPendingChatHome = vi.fn(async () => "default");
      await reopen({ live: true });
      expect([shows(), home()]).toEqual([true, false]);
      render(null, root);
      await reopen({});
      expect([shows(), home()]).toEqual([false, true]);
      render(null, root);
      localStorage.clear();
      bean.chatThreadList = vi.fn(() => new Promise(() => {})); // nothing to go back to: Home at once
      await act(async () => { render(h(ChatWindow, {}), root); });
      await flush();
      expect(home()).toBe(true);
    });

    it("stays where it was sent: a pushed prompt, a drop, Home or a chat's bubble", async () => {
      for (const pending of [
        { getPendingChatPrompt: async () => ({ prompt: "pick up the note", label: "Continue: n" }) },
        { getPendingDroppedUrl: async () => "https://example.com/a" },
        { getPendingChatHome: async () => true },
        { getPendingChatSynced: async () => ({ surface: "discord", conversationId: "c1" }) },
      ]) {
        const was = { ...bean };
        for (const [k, v] of Object.entries(pending)) bean[k] = vi.fn().mockResolvedValueOnce(undefined).mockImplementationOnce(v as never).mockResolvedValue(undefined);
        await reopen({ live: true });
        expect(shows(), Object.keys(pending)[0]).toBe(false);
        render(null, root);
        for (const k of Object.keys(pending)) if (k in was) bean[k] = was[k]!; else delete bean[k];
      }
    });

    it("a new chat on screen at the close leaves none to go back to; nor is typed text left behind", async () => {
      bean.chatThreadList!.mockResolvedValue([row({ live: true })]);
      await act(async () => { render(h(ChatWindow, {}), root); });
      await flush();
      await clickEl(otherRow());
      await clickEl(root.querySelector(".bean-chat-sidebar-new"));
      render(null, root);
      await act(async () => { render(h(ChatWindow, {}), root); });
      await flush();
      expect(shows()).toBe(false);

      await clickEl(otherRow());
      render(null, root);
      let list: (v: unknown) => void = () => {};
      bean.chatThreadList!.mockImplementationOnce(() => new Promise((r) => { list = r; }));
      await act(async () => { render(h(ChatWindow, {}), root); });
      await flush();
      (shownChat().querySelector("textarea.bean-input--composer") as HTMLTextAreaElement).value = "half a thought";
      await act(async () => { list([row({ live: true })]); });
      await flush();
      expect(shows()).toBe(false);
    });
  });
});
