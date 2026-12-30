// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import type { RoomChange, RoomMeta, RoomPush, WireRow } from "@bean/host";
import type { DesktopChatListing } from "@bean/core";
import type { ChatItem } from "../src/renderer/shared/chat-types.js";
import { ChatWindow } from "../src/renderer/components/chat/ChatWindow.js";
import { HOME_THREAD_ID } from "../src/renderer/components/chat/chat-thread.js";
import { homeSeen, HOME_ACTIVE_MS } from "../src/renderer/components/chat/home-seen.js";
import { followRoom, stepTranscript, type RoomView } from "../src/renderer/components/chat/room-view.js";
import { withoutText } from "../src/renderer/components/chat/chat-session-util.js";
import { patchThreads } from "../src/renderer/components/chat/room-list.js";
import { leadOf, localRow, withLocalRows } from "../src/renderer/components/chat/local-rows.js";

// #1890: a chat's transcript is the core's room.
const CHAT = "9f1d7c2e-3b4a-4e6f-8a1b-5c2d3e4f5a6b";
const INC = "11111111-1111-4111-8111-111111111111";
const meta = (more: Partial<RoomMeta> = {}): RoomMeta => ({
  title: "other chat", noteSlug: null, incognito: false, notSaved: false, unreadable: false, readOnly: false, dirty: false, savedRev: 0,
  activity: { working: false, live: false, awaiting: false }, ...more,
});
const reply = (id: string, text: string): WireRow => ({ id, kind: "reply", text });
const listing = (id: string, title: string, more: Partial<DesktopChatListing> = {}): DesktopChatListing =>
  ({ id, title, updatedAt: new Date().toISOString(), agents: [], starred: false, groupName: null, ...more });

describe("a room's changes", () => {
  const item = (r: WireRow): ChatItem => r as unknown as ChatItem;
  const view = (...ids: string[]): RoomView => ({ cursor: { chatId: CHAT, incarnation: INC, rev: 3 }, items: ids.map((id) => item(reply(id, id))), meta: meta() });
  const push = (rev: number, ops: RoomChange[], incarnation = INC): RoomPush => ({ type: "room", chatId: CHAT, incarnation, rev, ops });
  const ids = (v: RoomView | "again" | undefined): string[] => (typeof v === "object" ? v.items.map((it) => it.id) : []);

  it("applies in order, skips what it has, and asks afresh on a gap, a reset or another opening of the room", () => {
    const v = view("a", "b", "c");
    expect(ids(followRoom(v, push(4, [{ op: "put", row: reply("d", "d"), afterId: "a" }, { op: "remove", id: "b" }]), item))).toEqual(["a", "d", "c"]);
    expect(ids(followRoom(v, push(4, [{ op: "put", row: reply("c", "c"), afterId: null }]), item))).toEqual(["c", "a", "b"]);
    const same = followRoom(v, push(4, [{ op: "put", row: reply("b", "new") }, { op: "meta", meta: meta({ title: "t" }) }]), item) as RoomView;
    expect([ids(same), (same.items[1] as { text: string }).text, same.meta.title, same.cursor.rev]).toEqual([["a", "b", "c"], "new", "t", 4]);
    expect(followRoom(v, push(3, []), item)).toBeUndefined();
    expect(followRoom(v, push(5, []), item)).toBe("again");
    expect(followRoom(v, push(4, [], "22222222-2222-4222-8222-222222222222"), item)).toBe("again");
    expect(followRoom(v, { type: "room", reset: true, chatId: CHAT, incarnation: INC, rev: 9 }, item)).toBe("again");
    // A room that closes resets at the rev everyone has.
    expect(followRoom(v, { type: "room", reset: true, chatId: CHAT, incarnation: INC, rev: 3 }, item)).toBe("again");
  });

  it("an action never changes the room's rows: it goes out as an intent, or only a run's outcome turn stays", () => {
    const card = { kind: "note", id: "n1", state: "pending", note: { title: "t", body: "b" } } as unknown as ChatItem;
    const run = { kind: "delegate", id: "d1", state: "done", taskId: "k1", tail: [], proposal: { projectPath: "/p", instruction: "audit", composedPrompt: "audit" } } as unknown as ChatItem;
    const state = { items: [card, run], queue: [] };
    const dismissed = stepTranscript(state, { type: "card", step: "dismiss", id: "n1" });
    expect(dismissed.state.items).toBe(state.items);
    expect(dismissed.intent).toEqual({ type: "cardDismiss", cardId: "n1" });
    // The room had the end first; this window still sends the outcome turn (#1872).
    const ended = stepTranscript(state, { type: "delegate", step: "event", event: { type: "done", taskId: "k1", result: "ok", code: 0 } as never } as never);
    expect(ended.state.items).toBe(state.items);
    expect(ended.effects?.map((e) => e.type)).toEqual(["delegateLoopback"]);
  });
});

it("a window's own rows show under the row they came after, never among the chat's", () => {
  const items = [reply("a", "a"), reply("b", "b")] as unknown as ChatItem[];
  const hint = localRow(items.slice(0, 1), { kind: "status", id: "h", text: "hint", tone: "info" });
  expect(withLocalRows(items, [hint]).map((it) => it.id)).toEqual(["a", "h", "b"]);
  expect(withLocalRows(items.slice(1), [hint]).map((it) => it.id)).toEqual(["b", "h"]);
  expect(withLocalRows([], [localRow([], hint.row)]).map((it) => it.id)).toEqual(["h"]);
  expect(items).toHaveLength(2);
  // A card it offered is the chat's once it runs, and so is the line above it.
  const card = [{ kind: "reply", id: leadOf("c"), text: "Here's what I'd do:" }, { kind: "delegate", id: "c" }].map((r) => localRow(items, r as ChatItem));
  expect(withLocalRows(items, card).map((it) => it.id)).toEqual(["a", "b", "c:lead", "c"]);
  expect(withLocalRows([...items, reply("c", "c") as unknown as ChatItem], card).map((it) => it.id)).toEqual(["a", "b", "c"]);
});

it("a pushed sidebar row is patched where it is; a new one goes first; what the core doesn't say stays", () => {
  const rows = [listing("a", "A"), { ...listing("b", "B"), newestConversationalId: "m1" }];
  const activity = { working: false, live: false, awaiting: false };
  const next = patchThreads(rows, { kind: "upsert", row: { ...listing("b", "B2"), activity } });
  expect(next.map((t) => t.title)).toEqual(["A", "B2"]);
  expect(next[1]).toMatchObject({ newestConversationalId: "m1" });
  expect(next[0]).toBe(rows[0]);
  expect(patchThreads(rows, { kind: "upsert", row: { ...listing("c", "C"), activity } }).map((t) => t.id)).toEqual(["c", "a", "b"]);
  expect(patchThreads(rows, { kind: "delete", id: "a" }).map((t) => t.id)).toEqual(["b"]);
});

it("Home counts as seen only in the foreground, near its end, and by someone active in the last 2 minutes", () => {
  const look = { foreground: true, nearBottom: true, activeAt: 1000, now: 1000 + HOME_ACTIVE_MS };
  expect(homeSeen(look)).toBe(true);
  for (const off of [{ foreground: false }, { nearBottom: false }, { now: look.now + 1 }]) expect(homeSeen({ ...look, ...off })).toBe(false);
});

describe("a chat window on the core's rooms", () => {
  const listeners: Record<string, (...args: unknown[]) => void> = {};
  let bean: Record<string, unknown> & { [k: string]: ReturnType<typeof vi.fn> };
  let rooms: Record<string, { items: WireRow[]; meta: RoomMeta; rev: number }>;
  let root: HTMLDivElement;

  // A switch mounts the pick after the click's own act, so its effects wait for Preact's frame fallback.
  const flush = async (): Promise<void> => { await act(async () => { await new Promise((r) => setTimeout(r, 40)); }); await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
  const shown = (): Element => root.querySelector(".bean-chat:not([hidden])")!;
  const composer = (): HTMLTextAreaElement => shown().querySelector("textarea.bean-input--composer")!;
  const click = async (el: Element | null | undefined): Promise<void> => {
    if (!el) throw new Error("no element");
    await act(async () => { (el as HTMLElement).click(); });
    await flush();
  };
  const button = (label: string, within: Element = root): HTMLButtonElement | undefined => [...within.querySelectorAll("button")].find((b) => b.textContent?.trim() === label);
  const row = (title: string): Element => [...root.querySelectorAll(".bean-chat-sidebar-row")].find((b) => b.textContent?.includes(title))!;
  const send = async (text: string): Promise<void> => {
    composer().value = text;
    await act(async () => { composer().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    await flush();
  };
  const change = async (chatId: string, ops: RoomChange[]): Promise<void> => {
    const r = rooms[chatId]!;
    for (const op of ops) {
      if (op.op === "meta") r.meta = op.meta;
      else if (op.op === "put") r.items = [...r.items.filter((it) => it.id !== op.row.id), op.row];
    }
    r.rev++;
    await act(async () => { listeners.onRoomChanged!({ type: "room", chatId, incarnation: INC, rev: r.rev, ops }); });
    await flush();
  };
  const open = async (): Promise<void> => {
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    await click(row("other chat").querySelector(".bean-chat-sidebar-open"));
  };

  beforeEach(() => {
    rooms = { [CHAT]: { items: [reply("r1", "from the room")], meta: meta(), rev: 1 } };
    bean = {
      getModel: vi.fn(async () => "m"), listProjects: vi.fn(async () => []), listSkills: vi.fn(async () => []),
      availableClis: vi.fn(async () => ["claude"]), availableModels: vi.fn(async () => []),
      chatThreadList: vi.fn(async () => [listing(CHAT, "other chat")]),
      chatThreadGet: vi.fn(async () => ({ missing: true })),
      roomSubscribe: vi.fn(async (chatId: string) => {
        const r = rooms[chatId];
        if (!r) throw new Error("That chat isn't here any more.");
        return { mode: "snapshot", chatId, incarnation: INC, rev: r.rev, meta: r.meta, items: r.items, totalCount: r.items.length, hasMoreBefore: false };
      }),
      roomIntent: vi.fn(async (r: { rev: number }) => ({ accepted: true, rev: r.rev })),
      chat: vi.fn(async () => ({ reply: "ok", model: "m" })),
      homeMarkSeen: vi.fn(async () => ({ pending: 0 })),
      hideChat: vi.fn(), allowChatClose: vi.fn(), claimChatClose: vi.fn(async () => true),
    } as never;
    (window as unknown as { bean: unknown }).bean = new Proxy(bean, {
      get: (t, k: string) => t[k] ?? (k.startsWith("on") ? (cb: (...a: unknown[]) => void) => { listeners[k] = cb; } : async () => undefined),
    });
    root = document.createElement("div");
    document.body.appendChild(root);
  });
  afterEach(() => { render(null, root); document.body.innerHTML = ""; localStorage.clear(); sessionStorage.clear(); vi.restoreAllMocks(); });

  it("shows the whole room, follows its changes, and never saves a transcript itself", async () => {
    await open();
    expect(bean.roomSubscribe!.mock.calls.at(-1)).toEqual([CHAT, { mountId: expect.any(String) }]);
    expect(shown().textContent).toContain("from the room");
    await change(CHAT, [{ op: "put", row: reply("r2", "a second one"), afterId: "r1" }]);
    expect(shown().textContent).toContain("a second one");
    // A reset, or a rev it can't follow: the room is read again.
    const asked = bean.roomSubscribe!.mock.calls.length;
    rooms[CHAT]!.items = [reply("r9", "read again")];
    rooms[CHAT]!.rev = 40;
    await act(async () => { listeners.onRoomChanged!({ type: "room", reset: true, chatId: CHAT, incarnation: INC, rev: 40 }); });
    await flush();
    expect(bean.roomSubscribe!.mock.calls.length).toBe(asked + 1);
    expect(shown().textContent).toContain("read again");
    expect(shown().textContent).not.toContain("a second one");
  });

  it("an unsaved chat stays on this device until its first message makes the room", async () => {
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    composer().value = "not sent";
    composer().dispatchEvent(new Event("input", { bubbles: true }));
    await flush();
    expect(bean.roomSubscribe).not.toHaveBeenCalled();
    bean.chat = vi.fn(async (req: { chatId: string; message: string; turnId: string }) => {
      rooms[req.chatId] = { items: [{ id: req.turnId, kind: "user", text: req.message }, reply(`${req.turnId}:reply`, "hello back")], meta: meta({ title: req.message }), rev: 1 };
      return { reply: "hello back", model: "m" };
    }) as never;
    await send("first words");
    const sent = bean.chat!.mock.calls[0]![0] as { chatId: string; history: unknown[] };
    expect(sent.chatId).toMatch(/^[0-9a-f-]{36}$/);
    expect(bean.roomSubscribe!.mock.calls.at(-1)![0]).toBe(sent.chatId);
    expect(shown().textContent).toContain("hello back");
  });

  it("a first message whose answer the connection took: the reconnect shows the chat, and only what never arrived stays to send", async () => {
    const status = async (state: string): Promise<void> => {
      await act(async () => { listeners.onCoreStatus!({ kind: "remote", host: "me@box", state }); });
      await flush();
    };
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    const load = bean.roomSubscribe!.getMockImplementation()!;
    let took = false;
    bean.chat = vi.fn(async (req: { chatId: string; message: string; turnId: string }) => {
      if (took) rooms[req.chatId] = { items: [{ id: req.turnId, kind: "user", text: req.message }, reply(`${req.turnId}:reply`, "hello back")], meta: meta({ title: req.message }), rev: 1 };
      throw new Error("Lost the connection to me@box.");
    }) as never;
    const drop = async (): Promise<void> => {
      bean.roomSubscribe!.mockImplementation(async () => { throw new Error("Lost the connection to me@box."); });
      await send("first words");
      await status("reconnecting");
      expect(composer().value).toBe("first words");
      expect(shown().textContent).toContain("Lost the connection");
      bean.roomSubscribe!.mockImplementation(load);
      await status("attached");
    };
    try {
      await drop();
      expect(composer().value).toBe("first words"); // the core never had it
      took = true;
      await drop();
      expect(shown().textContent).toContain("hello back");
      expect(composer().value).toBe("");
      expect(shown().textContent!.split("Lost the connection").length).toBe(2); // the first try's line alone
    } finally {
      await act(async () => { listeners.onCoreStatus!({ kind: "local" }); });
    }
  });

  it("the header's Error after a lost connection goes once that turn's reply is in the chat, and only then", async () => {
    await open();
    const load = bean.roomSubscribe!.getMockImplementation()!;
    const header = (): string => shown().querySelector(".bean-chat-status")!.textContent!;
    const status = async (state: string): Promise<void> => {
      await act(async () => { listeners.onCoreStatus!({ kind: "remote", host: "me@box", state }); });
      await flush();
    };
    const user = (id: string, text: string): RoomChange => ({ op: "put", row: { id, kind: "user", text } });
    const answer = (id: string): RoomChange => ({ op: "put", row: reply(`${id}:reply`, `answer to ${id}`) });
    /** Sends, and the connection drops once the room has `then`; returns the turn's id. */
    const lose = async (text: string, then: (id: string) => RoomChange[] = () => []): Promise<string> => {
      let turn = "";
      bean.chat = vi.fn(async (req: { message: string; turnId: string }) => {
        turn = req.turnId;
        await change(CHAT, [user(turn, req.message), ...then(turn)]);
        throw new Error("Lost the connection to me@box.");
      }) as never;
      await send(text);
      return turn;
    };
    const reconnect = async (missed: RoomChange[] = []): Promise<void> => {
      bean.roomSubscribe!.mockImplementation(async () => { throw new Error("Lost the connection to me@box."); });
      await status("reconnecting");
      const r = rooms[CHAT]!;
      for (const op of missed) if (op.op === "put") { r.items = [...r.items, op.row]; r.rev++; }
      bean.roomSubscribe!.mockImplementation(load);
      await status("attached");
    };
    try {
      const first = await lose("one");
      expect(header()).toContain("error");
      await reconnect([answer(first)]);
      expect(shown().textContent).toContain(`answer to ${first}`);
      expect(header()).toContain("idle");

      await lose("two", (id) => [answer(id)]); // the reply was here before the call failed
      expect(header()).toContain("idle");

      const third = await lose("three");
      await reconnect(); // no reply (yet)
      expect(header()).toContain("error");
      await lose("four"); // a newer message: the older turn's reply says nothing of it
      await change(CHAT, [answer(third)]);
      expect(header()).toContain("error");

      const fifth = await lose("five");
      await reconnect();
      await change(CHAT, [answer(fifth)]); // still running at the reconnect
      expect(header()).toContain("idle");
    } finally {
      await act(async () => { listeners.onCoreStatus!({ kind: "local" }); });
    }
  });

  it("taking a sent message out of the composer leaves the other words there", () => {
    expect(withoutText("a\nb", "a\nb")).toBe("");
    expect(withoutText("sent\nmine", "sent")).toBe("mine");
    expect(withoutText("queued\nsent", "sent")).toBe("queued");
    expect(withoutText("sent more", "sent")).toBe("sent more");
  });

  it("a refused first message goes back to the composer, with the reason", async () => {
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    bean.chat = vi.fn(async () => { throw new Error("Couldn't save this chat: disk full"); }) as never;
    await send("keep me");
    expect(composer().value).toBe("keep me");
    expect(shown().textContent).toContain("disk full");
    // There is no such chat: the draft waits behind + New task chat, and the next try is the same chat to the core.
    const refused = (bean.chat!.mock.calls[0]![0] as { chatId: string }).chatId;
    await click(row("other chat").querySelector(".bean-chat-sidebar-open"));
    expect(shown().textContent).toContain("from the room");
    expect(root.querySelector(".bean-chat-sidebar-new-preview")!.textContent).toBe("keep me");
    await click(root.querySelector(".bean-chat-sidebar-new"));
    expect(composer().value).toBe("keep me");
    await send("keep me");
    expect((bean.chat!.mock.calls[1]![0] as { chatId: string }).chatId).toBe(refused);
  });

  it("a first message the core took and then couldn't save: the discarded room leaves the window, the draft stays", async () => {
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    bean.chat = vi.fn(async (req: { chatId: string; message: string; turnId: string }) => {
      rooms[req.chatId] = { items: [{ id: req.turnId, kind: "user", text: req.message }], meta: meta({ title: req.message }), rev: 1 };
      listeners.onRoomChanged!({ type: "room", chatId: req.chatId, incarnation: INC, rev: 1, reset: true }); // asked again: views it now
      await new Promise((r) => setTimeout(r, 5));
      delete rooms[req.chatId];
      listeners.onRoomChanged!({ type: "room", chatId: req.chatId, incarnation: INC, rev: 1, reset: true });
      throw new Error("Couldn't save this chat: disk full");
    }) as never;
    await send("keep me");
    expect(shown().querySelector(".bean-bubble--user")).toBeNull();
    expect(composer().value).toBe("keep me");
    await click(row("other chat").querySelector(".bean-chat-sidebar-open"));
    expect(root.querySelector(".bean-chat-sidebar-new-preview")!.textContent).toBe("keep me");
  });

  it("a first message refused after switching away leaves its draft behind + New task chat", async () => {
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    let refuse = (_: Error): void => {};
    bean.chat = vi.fn(() => new Promise((_, no) => { refuse = no; })) as never;
    await send("keep me");
    await click(row("other chat").querySelector(".bean-chat-sidebar-open"));
    await act(async () => { refuse(new Error("disk full")); });
    await flush();
    await click(root.querySelector(".bean-chat-sidebar-new"));
    expect(composer().value).toBe("keep me");
  });

  describe("a chat with no room yet, left for another", () => {
    const start = async (): Promise<void> => {
      bean.listProjects = vi.fn(async () => [{ name: "p", path: "/p" }]) as never;
      bean.listSkills = vi.fn(async () => [{ name: "audit", description: "", body: "Audit it", target: "terminal" }]) as never;
      bean.availableClis = vi.fn(async () => ["claude", "codex"]) as never;
      await act(async () => { render(h(ChatWindow, {}), root); });
      await flush();
    };
    const leave = (): Promise<void> => click(row("other chat").querySelector(".bean-chat-sidebar-open"));
    const back = (): Promise<void> => click(root.querySelector(".bean-chat-sidebar-new"));
    const preview = (): string | null | undefined => root.querySelector(".bean-chat-sidebar-new-preview")?.textContent;
    const type = async (text: string): Promise<void> => {
      composer().value = text;
      await act(async () => { composer().dispatchEvent(new Event("input", { bubbles: true })); });
      await flush();
    };
    /** Starts that wait for `refuse`. */
    const holdStarts = (): ((why: string) => Promise<void>) => {
      const answers: ((r: { error: string }) => void)[] = [];
      bean.liveStart = vi.fn(() => new Promise((r) => { answers.push(r); })) as never;
      return async (why) => { for (const a of answers.splice(0)) await act(async () => { a({ error: why }); }); await flush(); };
    };
    const useScratch = async (): Promise<void> => { const b = [...shown().querySelectorAll("button")].find((x) => /scratch/i.test(x.textContent ?? "")); if (b) await click(b); };

    for (const [name, text] of [["an agent", "@claude fix it"], ["several agents", "@claude @codex fix it"]] as const) {
      it(`${name} refusing the first message after you left: it waits behind + New task chat`, async () => {
        await start();
        const refuse = holdStarts();
        await send(text);
        await useScratch();
        if (!bean.liveStart!.mock.calls.length) await send(text);
        expect(bean.liveStart).toHaveBeenCalled();
        await leave();
        await refuse("no room for it");
        expect(preview()).toContain("fix it");
        await back();
        expect(composer().value).toContain("fix it");
      });
    }

    it("a refused message joins the draft that already waits there", async () => {
      await start();
      let refuse = (_: Error): void => {};
      bean.chat = vi.fn(() => new Promise((_, no) => { refuse = no; })) as never;
      await send("refused words");
      await leave();
      await back();
      await type("another draft");
      await leave();
      await act(async () => { refuse(new Error("disk full")); });
      await flush();
      await back();
      expect(composer().value).toContain("refused words");
      expect(composer().value).toContain("another draft");
    });

    it("a bare @agent makes no chat: a draft typed after it still parks", async () => {
      await start();
      await send("@claude");
      await type("half a thought");
      await leave();
      expect(preview()).toBe("half a thought");
      await back();
      expect(composer().value).toBe("half a thought");
    });

    it("a /skill's card waits there too, and is offered again when its run is refused", async () => {
      await start();
      await send("/audit now");
      expect(shown().querySelector(".bean-delegate")).not.toBeNull();
      await leave();
      expect(preview()).toBe("A card waiting for your answer");
      await back();
      expect(shown().querySelector(".bean-delegate")).not.toBeNull();
      let refuse = (_: Error): void => {};
      bean.delegateStart = vi.fn(() => new Promise((_, no) => { refuse = no; })) as never;
      await click(shown().querySelector(".bean-delegate .bean-card-actions .bean-btn"));
      expect(bean.delegateStart).toHaveBeenCalled();
      await leave();
      await act(async () => { refuse(new Error("disk full")); });
      await flush();
      await back();
      expect(shown().textContent).toContain("disk full");
      expect(shown().querySelector(".bean-delegate .bean-card-actions .bean-btn")).not.toBeNull();
    });
  });

  it("(a) a hint stays in this window: out of the room, its history and any save", async () => {
    await open();
    bean.roomIntent = vi.fn(async () => ({ accepted: false, reason: "This card was already answered." })) as never;
    await click(shown().querySelector(".bean-chat-incognito"));
    expect(shown().textContent).toContain("This card was already answered.");
    expect(rooms[CHAT]!.items.map((it) => it.id)).toEqual(["r1"]);
    await send("next");
    expect(JSON.stringify(bean.chat!.mock.calls)).not.toContain("already answered");
  });

  it("(b) a chat that can't be read says so and takes nothing", async () => {
    rooms[CHAT] = { items: [], meta: meta({ unreadable: true }), rev: 1 };
    await open();
    expect(shown().querySelector(".bean-chat-unreadable")!.textContent).toBe("This chat couldn't be read");
    expect(composer().readOnly).toBe(true);
    await send("hello?");
    expect(bean.chat).not.toHaveBeenCalled();
  });

  it("(c) a failed save stays on screen with Try again, and Cmd+W hides instead of closing until it lands", async () => {
    await open();
    await change(CHAT, [{ op: "meta", meta: meta({ dirty: true, saveError: "disk full" }) }]);
    expect(shown().querySelector(".bean-chat-save-error")!.textContent).toContain("disk full");
    await click(button("Try again", shown()));
    expect(bean.roomIntent!.mock.calls.at(-1)![0]).toMatchObject({ chatId: CHAT, intent: { type: "retrySave" } });
    await act(async () => { listeners.onReviewBeforeClose!({ mode: "tuck", requestId: 1 }); });
    await flush();
    expect(bean.hideChat).toHaveBeenCalledWith(1);
    expect(bean.allowChatClose).not.toHaveBeenCalled();
    await change(CHAT, [{ op: "meta", meta: meta() }]);
    expect(shown().querySelector(".bean-chat-save-error")).toBeNull();
    await act(async () => { listeners.onReviewBeforeClose!({ mode: "tuck", requestId: 2 }); });
    await flush();
    expect(bean.allowChatClose).toHaveBeenCalledWith(2);
  });

  it("(d) a chat that was off the record once is labelled Not saved", async () => {
    await open();
    await change(CHAT, [{ op: "meta", meta: meta({ incognito: true, notSaved: true }) }]);
    const chip = (): Element => shown().querySelector(".bean-chat-incognito")!;
    expect([chip().textContent!.trim(), chip().getAttribute("aria-checked")]).toEqual(["Off the record", "true"]);
    await change(CHAT, [{ op: "meta", meta: meta({ notSaved: true }) }]);
    expect([chip().textContent!.trim(), chip().getAttribute("aria-checked")]).toEqual(["Not saved", "false"]);
  });

  it("(d) a new chat switched off the record and back says Not saved before its first message", async () => {
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    const chip = (): HTMLElement => shown().querySelector(".bean-chat-incognito")!;
    expect(chip().textContent!.trim()).toBe("Off the record");
    await click(chip());
    await click(chip());
    expect([chip().textContent!.trim(), chip().getAttribute("aria-checked")]).toEqual(["Not saved", "false"]);
  });

  it("(d) off the record switched on while the core is still opening the chat holds, even switched off again", async () => {
    let answer!: () => void;
    const load = bean.roomSubscribe!.getMockImplementation()!;
    bean.roomSubscribe!.mockImplementationOnce((...a: unknown[]) => new Promise((r) => { answer = () => r(load(...a)); }));
    await open();
    const chip = (): HTMLElement => shown().querySelector(".bean-chat-incognito")!;
    await click(chip());
    await click(chip());
    expect(bean.roomIntent).not.toHaveBeenCalled();
    await act(async () => { answer(); });
    await flush();
    expect(bean.roomIntent!.mock.calls.map((c) => (c[0] as { intent: unknown }).intent)).toEqual([{ type: "setIncognito", on: true }, { type: "setIncognito", on: false }]);
  });

  it("(e) a chat deleted elsewhere closes here, and its unsent draft moves to a new one", async () => {
    await open();
    composer().value = "half a thought";
    composer().dispatchEvent(new Event("input", { bubbles: true }));
    await act(async () => { listeners.onRoomDeleted!({ chatId: CHAT, incarnation: INC, reason: "deleted", device: "Studio" }); });
    await flush();
    expect(shown().textContent).toContain("Deleted on Studio");
    expect(shown().textContent).not.toContain("from the room");
    expect(composer().value).toBe("half a thought");
    expect(root.querySelectorAll(".bean-chat-sidebar-row").length).toBe(0);
  });

  it("(f) deleting a chat open on another device asks first", async () => {
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    bean.chatThreadDelete = vi.fn(async (_id: string, o?: { force?: boolean }) => (o?.force ? { deleted: true } : { openOn: ["Studio"] })) as never;
    await click(row("other chat").querySelector(".bean-chat-sidebar-row-delete"));
    expect(root.querySelector("[role=alertdialog]")!.textContent).toContain("Also open on Studio");
    await click(button("Cancel"));
    expect([bean.chatThreadDelete!.mock.calls.length, root.querySelector("[role=alertdialog]")]).toEqual([1, null]);
    await click(row("other chat").querySelector(".bean-chat-sidebar-row-delete"));
    await click(button("Delete", root.querySelector("[role=alertdialog]")!));
    expect(bean.chatThreadDelete!.mock.calls.at(-1)).toEqual([CHAT, { force: true }]);
    expect(root.querySelector(".bean-chat-sidebar-row")).toBeNull();
  });

  it("(g) Home tells the core which posts were seen, once it is in front", async () => {
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const front = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    rooms[HOME_THREAD_ID] = { items: [{ id: "p-row", kind: "post", postId: "post-1", sprout: "digest", text: "news", at: new Date().toISOString() }], meta: meta({ title: "Bean" }), rev: 1 };
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    await act(async () => { listeners.onChatShowHome!(); });
    await flush();
    expect(bean.roomSubscribe!.mock.calls.at(-1)![0]).toBe(HOME_THREAD_ID);
    expect(bean.homeMarkSeen).not.toHaveBeenCalled();
    front.mockReturnValue(true);
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(bean.homeMarkSeen!.mock.calls).toEqual([["post-1"]]);
    // Scrolled up, a new post isn't seen; scrolling back down to it is what counts, once the panel knows.
    const el = shown().querySelector(".bean-chat-scroll")!;
    let top = 0;
    Object.defineProperties(el, { scrollHeight: { get: () => 1000 }, clientHeight: { get: () => 100 }, scrollTop: { get: () => top, set: () => {} } });
    await act(async () => { el.dispatchEvent(new Event("scroll")); });
    await change(HOME_THREAD_ID, [{ op: "put", row: { id: "p2-row", kind: "post", postId: "post-2", sprout: "digest", text: "more", at: new Date().toISOString() }, afterId: "p-row" }]);
    expect(bean.homeMarkSeen).toHaveBeenCalledTimes(1);
    top = 900;
    await act(async () => { el.dispatchEvent(new Event("scroll")); });
    await flush();
    expect(bean.homeMarkSeen!.mock.calls.at(-1)).toEqual(["post-2"]);
  });

  it("(h) a row of a kind this Bean doesn't know shows its text and an update hint, with nothing to press", async () => {
    rooms[CHAT]!.items.push({ id: "x1", kind: "poll", fallbackText: "Lunch at 12 or 1?", state: "pending" });
    await open();
    const el = shown().querySelector(".bean-chat-unknown-row")!;
    expect(el.textContent).toContain("Lunch at 12 or 1?");
    expect(el.textContent).toContain("Update Bean on this device");
    expect(el.textContent).toContain("Answer it on");
    expect(el.querySelector("button")).toBeNull();
  });

  it("(i) a pushed sidebar row leaves a rename in progress and a drag as they are", async () => {
    bean.chatThreadList = vi.fn(async () => [listing(CHAT, "other chat", { starred: true })]) as never;
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    const over = new Event("dragover", { bubbles: true });
    Object.assign(over, { dataTransfer: { types: ["application/x-bean-chat"] }, clientY: 0 });
    const el = row("other chat");
    await act(async () => { el.dispatchEvent(over); });
    const marked = el.className;
    expect(marked).toMatch(/drop/);
    const upsert = async (title: string): Promise<void> => {
      await act(async () => { listeners.onRoomListChanged!({ kind: "upsert", row: { ...listing(CHAT, title, { starred: true }), activity: { working: false, live: false, awaiting: false }, newestConversationalId: title } }); });
      await flush();
    };
    await upsert("renamed there");
    expect(row("renamed there")).toBe(el);
    expect(el.className).toBe(marked);
    expect(el.querySelector(".bean-chat-sidebar-dot")).not.toBeNull(); // a message this device hasn't shown
    await click(el.querySelector(".bean-chat-sidebar-row-rename"));
    const input = el.querySelector("input")!;
    await act(async () => { input.value = "my na"; input.dispatchEvent(new Event("input", { bubbles: true })); });
    await upsert("renamed again");
    expect(root.querySelector(`[data-row="${CHAT}"] input`)).toBe(input);
    expect(input.value).toBe("my na");
  });

  it("a reloaded page takes back the mount its chat worked in", async () => {
    await open();
    const mount = (bean.roomSubscribe!.mock.calls.at(-1)![1] as { mountId: string }).mountId;
    root.remove(); // the page goes without unmounting
    root = document.createElement("div");
    document.body.appendChild(root);
    await open();
    expect((bean.roomSubscribe!.mock.calls.at(-1)![1] as { mountId: string }).mountId).toBe(mount);
  });
});
