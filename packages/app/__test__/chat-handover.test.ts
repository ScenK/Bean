// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { KEEP_REASONS } from "@bean/host";
import { ChatWindow } from "../src/renderer/components/chat/ChatWindow.js";
import { hasPendingCard, WAIT_MS } from "../src/renderer/components/chat/ChatSession.js";
import { liveItems, normalizeForSave, restoreItems } from "../src/renderer/components/chat/chat-thread.js";
import type { ChatItem } from "../src/renderer/shared/chat-types.js";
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
      handshake: vi.fn(async () => ({ contract: 10, core: "1.0.0", platform: "darwin", capabilities: [] })),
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
      "Working on your Mac. Shown as last saved.",
      "There's an unsent message in this chat on your Mac.",
      "You were editing a card in this chat on your Mac.",
      "This chat's terminal is running on your Mac.",
      "Open on your Mac.",
    ]);
    expect(heldText({ by: "device", why: "open" })).toBe("Open on another device.");
  });
});
