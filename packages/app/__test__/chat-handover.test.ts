// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { h, render } from "preact";
import { useEffect } from "preact/hooks";
import { act } from "preact/test-utils";
import { KEEP_REASONS, STILL_ANSWERING } from "@bean/host";
import { ChatWindow } from "../src/renderer/components/chat/ChatWindow.js";
import { hasPendingCard, WAIT_MS } from "../src/renderer/components/chat/ChatSession.js";
import { liveItems, normalizeForSave, restoreItems } from "../src/renderer/components/chat/chat-thread.js";
import type { ChatItem } from "../src/renderer/shared/chat-types.js";
import { heldText } from "../src/renderer/components/chat/held-chat.js";

/** Shells open in the chat's terminal pane. */
let shells = 0;
vi.mock("../src/renderer/components/chat/TerminalPane.js", async (real) => ({
  ...(await real<object>()), TerminalPane: ({ onShells }: { onShells: (n: number) => void }) => { useEffect(() => onShells(shells), []); return null; },
}));

// One chat on two devices: the window lets an idle chat go, shows it read-only, and takes it back.
describe("a chat that moves between devices", () => {
  const LOST = new Error("Lost the connection to me@box");
  const GONE = new Error("Error invoking remote method: unknown chat session");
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
    for (const state of ["reconnecting", "attached"]) await act(async () => { listeners.onCoreStatus!({ kind: "remote", host: "me@box", state }); });
    await flush();
  };
  const openWindow = async (row: () => Element | null | undefined): Promise<void> => {
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    await click(row());
  };

  beforeEach(() => {
    bean = {
      handshake: vi.fn(async () => ({ contract: 10, core: "1.0.0", platform: "darwin", capabilities: ["pty"], ops: ["chatThreadTake"] })),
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
      chatYield: vi.fn(async (_m: string, answer: unknown) => answer === undefined),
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

  it("an unsent message or a running turn keeps the chat here, as it was", async () => {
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
    await act(async () => { answer({ reply: "done", model: "m" }); });
    await flush();
    expect(bean.chatThreadTake!.mock.calls.some((c) => c[2] === true)).toBe(false);
    expect(usable()).toBe(true);
  });

  it("an idle shell goes with the chat; a command running in it, or no answer about it, keeps the chat", async () => {
    shells = 1;
    try {
      bean.terminalRunning = vi.fn(async () => []);
      await openWindow(otherRow);
      const first = mount();
      bean.terminalRunning.mockResolvedValue(["npm"]);
      await ask();
      expect(bean.chatYield!.mock.calls).toEqual([[first, "terminal"]]);
      bean.terminalRunning.mockRejectedValueOnce(new Error("ps failed"));
      await ask();
      expect(bean.chatYield).toHaveBeenLastCalledWith(first, "terminal");
      expect(usable()).toBe(true);
      await send("still here");
      expect(shownChat().textContent).toContain("noted");
      bean.terminalRunning.mockResolvedValue([]);
      await ask();
      expect(bean.chatYield).toHaveBeenLastCalledWith(first);
      expect(away()!.textContent).toContain("Open on your phone.");
    } finally { shells = 0; }
  });

  // Every kind of card that waits for a tap, as it's proposed.
  const CARDS: Record<string, object> = {
    proposal: { run: { skillName: "s", target: "chat", composedPrompt: "go" } }, delegate: { proposal: { projectPath: "/p", instruction: "audit", composedPrompt: "audit" }, tail: [] },
    note: { note: { title: "N", body: "b" } }, skill: { skill: { name: "sk", body: "b" } }, offer: { offer: { projectPath: "/p" } },
    todo: { todo: { routine: "r", text: "x" } }, sprout: { plan: { routine: "r", action: "run", actionLine: "Run r" } },
    send: { card: { id: "c1", destination: "Family", body: "b", options: [] } }, routine: { card: { id: "c2", name: "r", steps: [], tellYou: [] } },
    coordination: { card: { id: "c3", kind: "signal", action: "set", title: "Set x", change: "x", lines: [] } },
    plan: { plan: { title: "P", steps: [{ kind: "command", id: "a", command: "true" }] } },
  };
  it("a handed-over card of every kind waits again; reopened from disk it's expired", () => {
    const live = Object.entries(CARDS).map(([kind, rest]) => ({ kind, id: `c-${kind}`, state: "pending", ...rest })) as unknown as ChatItem[];
    expect(hasPendingCard(live)).toBe(true);
    const saved = JSON.parse(JSON.stringify(normalizeForSave(live))) as unknown[];
    const states = (items: ChatItem[]): unknown[] => items.map((it) => [it.kind, (it as { state?: string }).state]);
    const kinds = Object.keys(CARDS);
    expect(states(restoreItems(saved))).toEqual(kinds.map((k) => [k, "expired"]));
    const moved = restoreItems(saved, liveItems(live, true));
    expect(states(moved)).toEqual(kinds.map((k) => [k, "pending"]));
    // What the tap acts on came along whole.
    for (const [i, it] of moved.entries()) expect({ ...it, id: live[i]!.id }).toEqual(live[i]);
    expect(states(restoreItems(saved, liveItems(live.filter((it) => it.kind === "note")))).filter(([, st]) => st === "pending")).toEqual([["note", "pending"]]);
  });

  const propose = async (reply: object): Promise<void> => {
    bean.chat!.mockResolvedValueOnce({ reply: "here", model: "m", ...reply });
    await send("draft it");
  };
  const NOTE = { proposedNote: { title: "Trip", body: "Pack light" } };

  it("a waiting card goes with the chat: no tap here once it's leaving, open where it arrives, and it can go on from there", async () => {
    bean.saveNote = vi.fn(async () => "trip");
    await openWindow(otherRow);
    await propose(NOTE);
    const first = mount();
    let release!: (v: boolean) => void;
    bean.chatYield!.mockImplementationOnce(() => new Promise((r) => { release = r; }));
    await ask();
    const saveOf = (m: string) => bean.chatThreadSave!.mock.calls.findLast((c) => c[1] === m)![0] as { items: unknown[]; resume: { items: unknown[] } };
    const saved = saveOf(first);
    expect(saved.items).toContainEqual(expect.objectContaining({ kind: "note", state: "expired" })); // what a reload gets
    expect(saved.resume.items).toEqual([expect.objectContaining({ kind: "note", state: "pending" })]);
    expect([...shownChat().querySelectorAll(".bean-card button")].filter((b) => !(b as HTMLButtonElement).disabled)).toEqual([]);
    await act(async () => { release(true); });
    await flush();
    expect(away()).not.toBeNull();

    // Taken back, still open, and it can move once more.
    bean.chatThreadTake!.mockResolvedValueOnce({ ...thread(OTHER, ""), items: saved.items, resume: saved.resume });
    await click(away()!.querySelector("button"));
    const second = mount();
    await ask();
    const again = saveOf(second);
    bean.chatThreadTake!.mockResolvedValueOnce({ ...thread(OTHER, ""), items: again.items, resume: again.resume });
    await click(away()!.querySelector("button"));
    await click([...shownChat().querySelectorAll(".bean-card button")].find((b) => /Save/.test(b.textContent!)));
    expect(bean.saveNote).toHaveBeenCalledTimes(1);
  });

  it("a card that stays after all can be answered here again, unless the core's answer got lost", async () => {
    await openWindow(otherRow);
    await propose(NOTE);
    const buttons = (): number => shownChat().querySelectorAll(".bean-card button").length;
    const before = buttons();
    expect(before).toBeGreaterThan(0);
    bean.chatYield!.mockResolvedValueOnce(false);
    await ask();
    expect(buttons()).toBe(before);
    bean.chatYield!.mockRejectedValueOnce(new Error("Lost the connection to me@box"));
    await ask();
    expect(buttons()).toBe(0);
  });

  it("a card with text edited here keeps the chat: only this screen has it", async () => {
    await openWindow(otherRow);
    await propose(NOTE);
    const body = shownChat().querySelector(".bean-card textarea") as HTMLTextAreaElement;
    await act(async () => { body.value = "Pack light, and a hat"; body.dispatchEvent(new Event("input", { bubbles: true })); });
    await ask();
    expect(bean.chatYield).toHaveBeenLastCalledWith(mount(), "card");
    await click([...shownChat().querySelectorAll(".bean-card button")].find((b) => /Dismiss|Cancel|Not now/.test(b.textContent!)));
    await ask();
    expect(bean.chatYield).toHaveBeenLastCalledWith(expect.any(String));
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

  const live = (m: string, seq: number, e: object): void => listeners.onLiveEvent!({ sessionId: "s1", agent: "claude", mountId: m, seq, ...e });
  const agentChat = async (): Promise<string> => {
    bean.liveStart = vi.fn(async () => ({ sessionId: "s1", handedOver: 0 }));
    bean.liveSend = vi.fn(async () => ({ caughtUp: 0, truncated: false }));
    await openWindow(otherRow);
    await send("@claude fix X");
    return mount();
  };
  const savedBy = (m: string) => bean.chatThreadSave!.mock.calls.findLast((c) => c[1] === m)![0] as
    { items: unknown[]; resume: { upTo: number; mode: string; items: unknown[]; lives: Array<{ agent: string; sessionId: string; busy: boolean }> } };

  it("an agent's turn holds the chat, which says so here; then it goes with the session still open", async () => {
    const first = await agentChat();
    expect(shownChat().querySelector(".bean-chat-moving")).toBeNull();
    await ask();
    expect(bean.chatYield).toHaveBeenLastCalledWith(first, "working");
    expect(shownChat().querySelector(".bean-chat-moving")!.textContent).toContain("It moves there when this turn ends");
    expect(usable()).toBe(true);
    await act(async () => { live(first, 1, { type: "consumed", count: 1 }); live(first, 2, { type: "turn", result: "done X", n: 7 }); });
    await flush();
    await ask(); // the other device asks again
    expect(bean.liveStop).not.toHaveBeenCalled();
    expect(bean.chatYield).toHaveBeenLastCalledWith(first);
    const save = savedBy(first);
    expect(JSON.stringify(save.items)).toContain("done X");
    expect(save.resume).toMatchObject({ upTo: 7, mode: "claude", lives: [{ agent: "claude", sessionId: "s1", busy: false }] });
    expect(away()).not.toBeNull();
  });

  it("it opens there on the same session: the next message goes to it, and its turns show", async () => {
    const first = await agentChat();
    await act(async () => { live(first, 1, { type: "consumed", count: 1 }); live(first, 2, { type: "turn", result: "done X", n: 1 }); });
    await flush();
    await ask();
    const save = savedBy(first);
    bean.liveBoundAttach = vi.fn(async () => ({ sessions: [{ sessionId: "s1", cli: "claude", projectPath: "/p", turns: 1, busy: false }] }));
    bean.chatThreadTake!.mockResolvedValueOnce({ ...thread(OTHER, ""), items: save.items, resume: save.resume, missed: [] });
    await click(away()!.querySelector("button"));
    await send("and Y");
    expect(bean.liveSend).toHaveBeenCalledWith("s1", "and Y", mount());
    expect(bean.liveStart).toHaveBeenCalledTimes(1);
    await act(async () => { live(mount(), 3, { type: "consumed", count: 1 }); live(mount(), 4, { type: "turn", result: "done Y", n: 2 }); });
    await flush();
    expect(shownChat().textContent).toContain("done X");
    expect(shownChat().textContent).toContain("done Y");
  });

  it.each([["never came to be: its message stays, the agent isn't working", [], undefined], ["is running: this chat has it", [{ sessionId: "s1", cli: "claude", projectPath: "/p", turns: 0, busy: true }], "working"]] as const)(
    "a start whose answer was lost with the other device: %s", async (_n, sessions, why) => {
      bean.liveBoundAttach = vi.fn(async () => ({ sessions }));
      bean.chatThreadTake!.mockResolvedValueOnce({ ...thread(OTHER, ""), missed: [], resume: { upTo: 0, mode: "claude",
        items: [{ kind: "user", id: "u1", text: "fix X", source: "live", to: "claude", pending: { claude: "k1" }, at: new Date().toISOString() }],
        lives: [{ key: "k1", agent: "claude", projectPath: "", turns: 0, busy: true, queued: [], rows: [] }] } });
      let opened = "";
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        await openWindow(otherRow);
        await act(async () => { await vi.advanceTimersByTimeAsync(5 * WAIT_MS + 100); });
        expect(shownChat().textContent).toContain("fix X");
        opened = mount();
        await ask();
      } finally { vi.useRealTimers(); }
      expect(bean.chatYield).toHaveBeenLastCalledWith(opened, ...(why ? [why] : []));
      if (!why) expect(JSON.stringify(savedBy(opened).items)).toContain("fix X");
    });

  it("what a lost device never showed is put in as it would have been there, once", async () => {
    const first = await agentChat();
    const save = savedBy(first); // its turn still runs in this save
    expect(save.resume.lives[0]!.busy).toBe(true);
    bean.liveBoundAttach = vi.fn(async () => ({ sessions: [{ sessionId: "s1", cli: "claude", projectPath: "/p", turns: 1, busy: false }] }));
    const items = [...save.items, { kind: "user", id: "u9", text: "and you?", source: "typed" }, { kind: "delegate", id: "d1", taskId: "t1", state: "interrupted", proposal: { projectPath: "/p", instruction: "audit", composedPrompt: "audit" }, tail: [] }];
    const running = { ...(items.at(-1) as object), state: "running" };
    const reply = { kind: "reply", payload: { mountId: first, turnId: "u9", n: 4, result: { reply: "Bean's answer", model: "m" } } };
    bean.chatThreadTake!.mockResolvedValue({ ...thread(OTHER, ""), items, resume: { ...save.resume, items: [...save.resume.items, running] }, missed: [
      { kind: "live", payload: { sessionId: "s1", agent: "claude", mountId: first, seq: 2, type: "turn", result: "done X", n: 2 } },
      { kind: "delegate", payload: { taskId: "t1", type: "done", result: "audit ok", n: 3 } }, reply,
    ] });
    render(null, root);
    await openWindow(otherRow);
    await flush();
    const text = shownChat().textContent!;
    for (const said of ["fix X", "done X", "Finished", "Bean's answer"]) expect(text.split(said)).toHaveLength(2);
    expect(text).not.toMatch(/interrupted/i);
    // The delegate's result goes on to Bean from here.
    expect(bean.chat!.mock.calls.at(-1)![0]).toMatchObject({ source: "loopback", settledTask: "t1" });
    await vi.waitFor(() => expect(savedBy(mount()).resume.upTo).toBe(4));
  });

  it("the connection drops during Bean's turn: the answer pushed later takes the failure's place; one already here isn't doubled", async () => {
    await openWindow(otherRow);
    const push = async (turnId: string, reply: string): Promise<void> => {
      await act(async () => { listeners.onChatReply!({ mountId: mount(), turnId, n: 1, result: { reply, model: "m" } }); });
      await flush();
    };
    const turn = (): string => (bean.chat!.mock.calls.at(-1)![0] as { turnId: string }).turnId;
    bean.chat!.mockRejectedValueOnce(new Error("Lost the connection to me@box"));
    await send("think");
    const failed = shownChat().querySelectorAll(".bean-status").length;
    await push(turn(), "forty-two");
    expect(shownChat().textContent).toContain("forty-two");
    expect(shownChat().querySelectorAll(".bean-status").length).toBeLessThan(failed);
    await send("again");
    await push(turn(), "noted");
    expect(shownChat().textContent!.split("noted")).toHaveLength(2);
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

  it("a chat opened while the other device works: why, the saved transcript, and it comes by itself; leaving it ends the wait", async () => {
    bean.chatThreadTake!.mockResolvedValue(held("home", "working"));
    await openWindow(homeRow);
    expect(away()!.textContent!.trim()).toBe("Working on your phone. The chat opens here when this turn ends.");
    expect(away()!.querySelector("button")).toBeNull();
    expect(shownChat().textContent).toContain("as last saved");
    await send("typed anyway");
    expect(bean.chat).not.toHaveBeenCalled();
    expect(bean.chatThreadSave).not.toHaveBeenCalled();
    bean.chatThreadTake!.mockResolvedValue(thread("home", "restored reply"));
    await vi.waitFor(() => expect(away()).toBeNull(), WAIT_MS + 1000);
    await flush();
    expect(shownChat().textContent).toContain("restored reply");
    expect(shownChat().textContent).not.toContain("as last saved");
    expect(composer().value).toBe("typed anyway");
    expect(usable()).toBe(true);

    bean.chatThreadTake!.mockResolvedValue(held(OTHER, "working"));
    await act(async () => { composer().value = ""; });
    await click(otherRow());
    await click(homeRow());
    const asked = (): number => bean.chatThreadTake!.mock.calls.filter((c) => c[0] === OTHER).length;
    const n = asked();
    await new Promise((r) => setTimeout(r, WAIT_MS + 300));
    expect(asked()).toBe(n);
  });

  it("the chat was taken while this device was away: the unsent message follows it, back on Take back", async () => {
    await openWindow(otherRow);
    await type("written on the train");
    const first = mount();
    bean.chatThreadTake!.mockRejectedValueOnce(GONE);
    await reattach();
    expect(bean.chatThreadTake).toHaveBeenCalledWith(OTHER, first, true);
    expect(bean.chatThreadTake).toHaveBeenLastCalledWith(OTHER, mount(), true);
    expect(usable()).toBe(false);
    await click(away()!.querySelector("button"));
    expect(usable()).toBe(true);
    await vi.waitFor(() => expect(composer().value).toBe("written on the train"));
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

  it("the core gave this mount up while the chat was opening: Try again opens it afresh", async () => {
    bean.chatThreadTake!.mockRejectedValueOnce(GONE);
    await openWindow(otherRow);
    const first = mount();
    await click(away()!.querySelector("button"));
    expect(mount()).not.toBe(first);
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

  /** The next ask finds the chat here: the core has it as this window last saved it. */
  const stillHere = (): void => { bean.chatThreadTake!.mockImplementationOnce(async () => ({ ...thread(OTHER, "restored reply"), resume: { upTo: 0, items: [], mode: "bean", lives: [] }, missed: [] })); };
  const cardButtons = (): HTMLButtonElement[] => [...shownChat().querySelectorAll<HTMLButtonElement>(".bean-card button")];

  it.each([
    ["the next save says so", async () => { bean.chatThreadSave!.mockRejectedValue(GONE); await send("one more thing"); }],
    ["its answer to the ask says so", async () => { await type("half a thou"); bean.chatYield!.mockRejectedValueOnce(GONE); await ask(); }],
    ["its last answer says so", async () => { bean.chatYield!.mockRejectedValueOnce(GONE); await ask(); }],
  ])("the chat was taken while this device slept, on the same connection: %s, and it isn't usable here", async (_n, act2) => {
    await openWindow(otherRow);
    await act2();
    expect(bean.chatThreadTake).toHaveBeenLastCalledWith(OTHER, mount(), true);
    expect(away()).not.toBeNull();
    expect(usable()).toBe(false);
    expect(bean.chatThreadTake!.mock.calls.filter((c) => c[2] === true)).toHaveLength(1);
  });

  it("after a core restart this chat's thread is its again; opened elsewhere meanwhile, it isn't", async () => {
    await openWindow(otherRow);
    const first = mount();
    bean.chatThreadSave!.mockRejectedValueOnce(LOST);
    await send("one more thing");
    const saves = bean.chatThreadSave!.mock.calls.length;
    stillHere();
    await reattach();
    expect(bean.chatThreadTake).toHaveBeenLastCalledWith(OTHER, first, true);
    expect(usable()).toBe(true);
    expect(bean.chatThreadSave!.mock.calls.length).toBe(saves + 1); // what the lost connection kept from it
    expect(JSON.stringify(bean.chatThreadSave!.mock.calls.at(-1)![0])).toContain("one more thing");
    await reattach();
    expect(bean.chatThreadTake).toHaveBeenLastCalledWith(OTHER, mount(), true);
    expect(usable()).toBe(false);
  });

  it("back after a core restart, with the chat further along on disk: this copy is old, never saved over it", async () => {
    await openWindow(otherRow);
    await send("one more thing");
    await type("half a thou");
    const first = mount();
    bean.chatThreadTake!.mockResolvedValueOnce({ ...thread(OTHER, "restored reply"), items: [{ kind: "reply", id: "item-9", text: "newer" }] });
    await reattach();
    await flush();
    expect(mount()).not.toBe(first);
    const saves = bean.chatThreadSave!.mock.calls;
    expect(saves.filter((c) => c[1] === first)).toHaveLength(saves.length);
    expect(saves.length).toBeLessThanOrEqual(3);
    await click(away()!.querySelector("button"));
    expect(composer().value).toBe("half a thou");
  });

  it("after a core restart what ran in it is over: the chat isn't kept here for an agent that's gone", async () => {
    const first = await agentChat();
    await ask();
    expect(bean.chatYield).toHaveBeenLastCalledWith(first, "working");
    bean.chatThreadTake!.mockImplementationOnce(async () => ({ ...thread(OTHER, ""), items: savedBy(first).items }));
    await reattach();
    expect(mount()).toBe(first);
    expect(shownChat().textContent).toContain("fix X");
    await ask();
    expect(bean.chatYield).toHaveBeenLastCalledWith(first);
  });

  it("nothing is saved between the connection's return and the core's word that the chat is still here", async () => {
    await openWindow(otherRow);
    await send("one more thing");
    let answer!: (v: unknown) => void;
    bean.chatThreadTake!.mockImplementationOnce(() => new Promise((r) => { answer = r; }));
    await reattach();
    const saves = bean.chatThreadSave!.mock.calls.length;
    await act(async () => { listeners.onChatReply!({ mountId: mount(), turnId: "u-elsewhere", n: 6, result: { reply: "later", model: "m" } }); });
    await flush();
    expect(bean.chatThreadSave).toHaveBeenCalledTimes(saves);
    await act(async () => { answer({ ...thread(OTHER, ""), missed: [] }); });
    await flush();
    expect(JSON.stringify(savedBy(mount()).items)).toContain("later");
  });

  it("a message sent before the core's word goes once the chat is still here, and stays in the composer when it isn't", async () => {
    await openWindow(otherRow);
    let answer!: (v: unknown) => void;
    const hold = (): void => { bean.chatThreadTake!.mockImplementationOnce(() => new Promise((r) => { answer = r; })); };
    hold();
    await reattach();
    await send("still mine?");
    expect(bean.chat).not.toHaveBeenCalled();
    await act(async () => { answer({ ...thread(OTHER, ""), missed: [] }); });
    await flush();
    expect(bean.chat).toHaveBeenCalledTimes(1);

    hold();
    await reattach();
    await send("and now?");
    await act(async () => { answer(held(OTHER)); });
    await flush();
    await flush(); // the composer's refill
    await click(away()!.querySelector("button"));
    await vi.waitFor(() => expect(composer().value).toBe("and now?"));
    expect(bean.chat).toHaveBeenCalledTimes(1);
  });

  it("the core restarted while this device was away and has only what's on disk: what went along with a save is a draft again", async () => {
    await openWindow(otherRow);
    bean.liveStart = vi.fn(() => new Promise(() => {}));
    await send("@claude look into it"); // its agent never confirms it: only in the save's `resume`
    expect(JSON.stringify(savedBy(mount()).resume!.items)).toContain("look into it");
    bean.chatThreadTake!.mockResolvedValueOnce(held(OTHER));
    await reattach();
    await click(away()!.querySelector("button"));
    await vi.waitFor(() => expect(composer().value).toBe("look into it"));
  });

  it("a message that waited for the chat to open doesn't take the draft that came with it", async () => {
    await openWindow(otherRow);
    await type("written on the train");
    bean.chatThreadTake!.mockRejectedValueOnce(GONE);
    await reattach();
    let answer!: (v: unknown) => void;
    bean.chatThreadTake!.mockImplementationOnce(() => new Promise((r) => { answer = r; }));
    await click(away()!.querySelector("button"));
    await send("quick one");
    await act(async () => { answer(thread(OTHER, "")); });
    await vi.waitFor(() => expect(bean.chat).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(composer().value).toBe("written on the train"));
  });

  it("a drop and the reattach landing together (a phone that wakes) still ask the core for the chat", async () => {
    await openWindow(otherRow);
    bean.chatThreadTake!.mockResolvedValue({ ...thread(OTHER, ""), missed: [] });
    await reattach();
    bean.chatThreadTake!.mockClear();
    await act(async () => { for (const state of ["reconnecting", "attached"]) listeners.onCoreStatus!({ kind: "remote", host: "me@box", state }); });
    await flush();
    expect(bean.chatThreadTake).toHaveBeenCalledWith(OTHER, expect.any(String), true);
  });

  it.each([["never saved, goes along unsent", LOST, "are you there?"], ["saved, stays in the transcript only", undefined, ""]] as const)(
    "a message Bean couldn't be reached with: %s", async (_n, saving, draft) => {
      await openWindow(otherRow);
      if (saving) bean.chatThreadSave!.mockRejectedValue(saving);
      bean.chat!.mockRejectedValueOnce(LOST);
      await send("are you there?");
      bean.chatThreadTake!.mockRejectedValueOnce(GONE);
      await reattach();
      await click(away()!.querySelector("button"));
      expect(composer().value).toBe(draft);
    });

  it("the core's answer got lost but the chat is still here: its card can be answered, and what goes along next is as it is then", async () => {
    await openWindow(otherRow);
    await propose(NOTE);
    const before = cardButtons().length;
    bean.chatYield!.mockRejectedValueOnce(LOST);
    await ask();
    expect(cardButtons()).toHaveLength(0);
    stillHere();
    await reattach();
    expect(cardButtons()).toHaveLength(before);
    await click(cardButtons().find((b) => /Dismiss|Cancel|Not now/.test(b.textContent!)));
    await send("go on");
    expect(savedBy(mount()).resume.items).toEqual([]);
  });

  it("the close catch-up is sent only once the chat is really gone", async () => {
    await openWindow(otherRow);
    await send("I live in Camas");
    const first = mount();
    bean.chatYield!.mockResolvedValueOnce(false);
    await ask();
    expect(bean.rememberOnClose).not.toHaveBeenCalled();
    await ask();
    expect(bean.rememberOnClose).toHaveBeenCalledTimes(1);
    expect(bean.rememberOnClose!.mock.calls[0]![1]).toMatchObject({ mountId: first });
  });

  it("a message its agent hasn't taken yet is saved at once, and shows where the chat opens next", async () => {
    let started!: (v: unknown) => void;
    bean.liveStart = vi.fn(() => new Promise((r) => { started = r; }));
    await openWindow(otherRow);
    await send("@claude fix X");
    const save = savedBy(mount());
    expect(JSON.stringify(save.items)).not.toContain("fix X"); // a refusal takes it out again
    expect(save.resume.items).toContainEqual(expect.objectContaining({ kind: "user", text: "fix X" }));
    const moved = restoreItems(save.items, save.resume.items);
    expect(moved.map((it) => (it as { text?: string }).text)).toEqual(["restored reply", "fix X"]);
    expect(new Set(moved.map((it) => it.id)).size).toBe(moved.length);
    await act(async () => { started({ error: "too many sessions" }); });
    await flush();
    expect(savedBy(mount()).resume.items).toEqual([]);
  });

  it("Bean still answers the message before: said so, and that answer shows when it comes", async () => {
    await openWindow(otherRow);
    bean.chat!.mockRejectedValueOnce(LOST);
    await send("think hard");
    const { turnId } = bean.chat!.mock.calls.at(-1)![0] as { turnId: string };
    bean.chat!.mockRejectedValueOnce(new Error(`Error invoking remote method 'bean:chat': Error: ${STILL_ANSWERING}`));
    await send("and?");
    expect(shownChat().textContent).toContain(STILL_ANSWERING);
    expect(shownChat().textContent!.split("Failed to reach")).toHaveLength(2); // the first one's
    await act(async () => { listeners.onChatReply!({ mountId: mount(), turnId, n: 1, result: { reply: "forty-two", model: "m" } }); });
    await flush();
    expect(shownChat().textContent).toContain("forty-two");
    expect(shownChat().textContent).not.toContain("Failed to reach");
  });

  it("a card's images go along within the budget of one message, never past it", () => {
    const note = (id: string, mb: number) => ({ kind: "note", id, state: "pending", note: { title: id, body: "b" }, images: ["x".repeat(mb * 1024 * 1024)] }) as unknown as ChatItem;
    const items = liveItems([note("a", 3), note("b", 6), note("c", 4)], true) as Array<{ images?: string[] }>;
    expect(items.map((it) => it.images !== undefined)).toEqual([true, false, true]);
  });

  it("a result whose card isn't there yet counts as not shown, whatever came after it", async () => {
    await openWindow(otherRow);
    await act(async () => {
      listeners.onDelegateEvent!({ mountId: mount(), taskId: "t9", type: "done", result: "audit ok", n: 5 });
      listeners.onChatReply!({ mountId: mount(), turnId: "u-elsewhere", n: 6, result: { reply: "later", model: "m" } });
    });
    await flush();
    await send("go on");
    expect(savedBy(mount()).resume).toMatchObject({ upTo: 6, except: [5] });
  });

  it("what comes while the chat still opens is shown after what the other device missed, once", async () => {
    const first = await agentChat();
    const save = savedBy(first);
    const event = (seq: number, e: object) => ({ sessionId: "s1", agent: "claude", mountId: first, seq, ...e });
    let notes!: (v: unknown) => void;
    bean.listNotes = vi.fn(() => new Promise((r) => { notes = r; }));
    bean.liveBoundAttach = vi.fn(async () => ({ sessions: [{ sessionId: "s1", cli: "claude", projectPath: "/p", turns: 2, busy: false }] }));
    bean.chatThreadTake!.mockResolvedValue({ ...thread(OTHER, ""), noteSlug: "trip", items: save.items, resume: save.resume, missed: [
      { kind: "live", payload: event(1, { type: "consumed", count: 1, n: 1 }) }, { kind: "live", payload: event(2, { type: "turn", result: "done X", n: 2 }) },
    ] });
    render(null, root);
    await openWindow(otherRow);
    await act(async () => { live(mount(), 2, { type: "turn", result: "done X", n: 2 }); live(mount(), 3, { type: "turn", result: "done Y", n: 3 }); });
    await act(async () => { notes([]); });
    await flush();
    const text = shownChat().textContent!;
    expect(text.split("done X")).toHaveLength(2);
    expect(text.split("done Y")).toHaveLength(2);
    expect(text.indexOf("done X")).toBeLessThan(text.indexOf("done Y"));
    await send("hello");
    expect(savedBy(mount()).resume.upTo).toBe(3);
  });

  it("says where the chat is, and why it stays, without a device name", () => {
    expect(KEEP_REASONS.map((why) => heldText({ by: "mac", why }))).toEqual([
      "Working on your Mac. Shown as last saved.",
      "There's an unsent message in this chat on your Mac.",
      "You were editing a card in this chat on your Mac.",
      "A command is still running in this chat's terminal on your Mac. Stop it there to open the chat here.",
      "Open on your Mac.",
    ]);
    expect(heldText({ by: "device", why: "open" })).toBe("Open on another device.");
  });
});
