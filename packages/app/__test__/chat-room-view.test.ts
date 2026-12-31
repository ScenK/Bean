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
import { LOCAL_CORE } from "./room-bean.js";
import { activityMarks, addresseeOf, keepAddressee, patchThreads } from "../src/renderer/components/chat/room-list.js";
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
  const view = (...ids: string[]): RoomView => ({ cursor: { chatId: CHAT, incarnation: INC, rev: 3 }, items: ids.map((id) => item(reply(id, id))), meta: meta(), hasMoreBefore: false, totalCount: ids.length });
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

  it("an action never changes the room's rows: it goes out as an intent", () => {
    const items = [{ kind: "note", id: "n1", state: "pending", note: { title: "t", body: "b" } } as unknown as ChatItem];
    const dismissed = stepTranscript(items, { type: "card", step: "dismiss", id: "n1" });
    expect(dismissed.items).toBe(items);
    expect(dismissed.intent).toEqual({ type: "cardDismiss", cardId: "n1" });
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

it("the sidebar marks a chat this window doesn't hold by its row, an open one by what it shows, and one with no row too (#1943)", () => {
  const on = { working: true, live: true, awaiting: false };
  const rows = [{ ...listing("a", "A"), activity: on }, { ...listing("b", "B"), activity: on }, listing("c", "C")];
  expect([...activityMarks(rows, "working", new Set(["b", "private"]), ["private"])]).toEqual(["a", "private"]);
  expect([...activityMarks(rows, "live", new Set(["b"]), ["b"])]).toEqual(["a", "b"]);
  expect([...activityMarks(rows, "awaiting", new Set(), [])]).toEqual([]);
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

  /** A message the core gets; it answers where the room is then. */
  type Sent = { chatId: string; clientMsgId: string; message: string; cardId?: string };
  const ran = (chatId: string): unknown => ({ chatId, incarnation: INC, rev: rooms[chatId]?.rev ?? 1, state: "running" });
  const told = (req: Sent): (typeof rooms)[string] => ({ items: [{ id: req.clientMsgId, kind: "user", text: req.message }, reply(`${req.clientMsgId}:reply`, "hello back")], meta: meta({ title: req.message }), rev: 1 });
  const status = async (state: string): Promise<void> => {
    await act(async () => { listeners.onCoreStatus!({ kind: "remote", host: "me@box", state }); });
    await flush();
  };
  const LOST = "Lost the connection to me@box.";
  const said = (el: Element = shown()): string => el.textContent!;

  beforeEach(() => {
    rooms = { [CHAT]: { items: [reply("r1", "from the room")], meta: meta(), rev: 1 } };
    bean = {
      ...LOCAL_CORE,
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
      roomStageImage: vi.fn(async () => ({ ok: true })), roomLive: vi.fn(async () => ({ ok: true })), roomRelay: vi.fn(async () => ({ ok: true })),
      roomSend: vi.fn(async (r: Sent) => ran(r.chatId)), roomQueue: vi.fn(async () => ({ ok: true })), roomStop: vi.fn(async () => ({ ok: true })),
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
    bean.roomSend = vi.fn(async (req: Sent) => { rooms[req.chatId] = told(req); return ran(req.chatId); }) as never;
    await send("first words");
    const sent = bean.roomSend!.mock.calls[0]![0] as Sent;
    expect(sent.chatId).toMatch(/^[0-9a-f-]{36}$/);
    expect(bean.roomSubscribe!.mock.calls.at(-1)![0]).toBe(sent.chatId);
    expect(shown().textContent).toContain("hello back");
  });

  it("a first message whose answer the connection took says Checking…; the reconnect shows the chat, or gives back what never arrived", async () => {
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    const load = bean.roomSubscribe!.getMockImplementation()!;
    let took = false;
    bean.roomSend = vi.fn(async (req: Sent) => {
      if (took) rooms[req.chatId] = told(req);
      throw new Error(LOST);
    }) as never;
    const drop = async (): Promise<void> => {
      bean.roomSubscribe!.mockImplementation(async () => { throw new Error(LOST); });
      await send("first words");
      await status("reconnecting");
      expect(composer().value).toBe("");
      expect(said()).toContain("first words");
      expect(said()).toContain("Checking…");
      expect(said(shown().querySelector(".bean-chat-status")!)).toContain("error");
      bean.roomSubscribe!.mockImplementation(load);
      await status("attached");
      expect(said()).not.toContain("Checking…");
      expect(said(shown().querySelector(".bean-chat-status")!)).toContain("idle");
    };
    try {
      await drop();
      expect(composer().value).toBe("first words"); // the core never had it
      took = true;
      await drop();
      expect(said()).toContain("hello back");
      expect(composer().value).toBe("");
      const ids = bean.roomSend!.mock.calls.map((c) => (c[0] as Sent).clientMsgId);
      expect(new Set(ids).size).toBe(2); // sent twice, by you both times, each its own message
    } finally {
      await act(async () => { listeners.onCoreStatus!({ kind: "local" }); });
    }
  });

  it("a message lost on its way that the core has waiting is a waiting one after the reconnect", async () => {
    await open();
    try {
      bean.roomSend = vi.fn(async (req: Sent) => {
        rooms[CHAT]!.meta = meta({ turn: { id: "t0", rowId: "t0" }, queue: [{ id: req.clientMsgId, text: req.message }] });
        rooms[CHAT]!.rev++;
        throw new Error(LOST);
      }) as never;
      await send("later");
      expect(said()).toContain("Checking…");
      await status("reconnecting");
      await status("attached");
      expect(said()).not.toContain("Checking…");
      expect(shown().querySelector(".bean-pending")!.textContent).toContain("later");
      expect(composer().value).toBe("");
      expect(bean.roomSend).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => { listeners.onCoreStatus!({ kind: "local" }); });
    }
  });

  it("messages this page didn't send wait in every window; those not sent offer Send again, Edit and Remove", async () => {
    rooms[CHAT]!.meta = meta({ queue: [{ id: "q1", text: "waits", unsent: true }, { id: "q2", text: "with a picture", imageCount: 1, unsent: true }] });
    await open();
    expect(composer().value).toBe(""); // another page's, or this one's before a reload: never pulled back by itself
    expect(bean.roomQueue).not.toHaveBeenCalled();
    const lines = (): string[] => [...shown().querySelectorAll(".bean-status")].map((e) => e.textContent!);
    expect(lines()).toEqual(["Not sent · Send again · Edit · Remove", "Not sent · Send again · Remove"]); // the picture isn't here
    await click(button("Send again", shown()));
    expect(bean.roomQueue!.mock.calls).toEqual([[{ chatId: CHAT, id: "q1", do: "resend" }]]);
    bean.roomQueue!.mockResolvedValueOnce({ refused: "Already started" });
    await click(button("Edit", shown()));
    expect(composer().value).toBe(""); // only once the core let it go
    expect(said()).toContain("Already started");
    await click(button("Edit", shown()));
    expect(bean.roomQueue!.mock.calls.at(-1)).toEqual([{ chatId: CHAT, id: "q1", do: "cancel" }]);
    expect(composer().value).toBe("waits");
  });

  it("Edit on a Not sent message whose answer the connection took: the words come back after the reconnect, once", async () => {
    const waits = { id: "q1", text: "waits", unsent: true as const };
    try {
      for (const cancelled of [true, false]) { // whether the core got to it before the drop
        rooms[CHAT]!.meta = meta({ queue: [waits] });
        await open();
        bean.roomQueue = vi.fn(async () => {
          if (cancelled) { rooms[CHAT]!.meta = meta(); rooms[CHAT]!.rev++; }
          throw new Error(LOST);
        }) as never;
        await click(button("Edit", shown()));
        await status("reconnecting");
        expect(composer().value).toBe("");
        bean.roomQueue = vi.fn(async () => ({ ok: true })) as never;
        await status("attached");
        expect(composer().value).toBe("waits");
        expect(bean.roomQueue).toHaveBeenCalledTimes(cancelled ? 0 : 1);
        await act(async () => { render(null, root); listeners.onCoreStatus!({ kind: "local" }); });
      }
    } finally {
      await act(async () => { listeners.onCoreStatus!({ kind: "local" }); });
    }
  });

  it("Stop on a message still attaching its document takes it back: it never goes out", async () => {
    await open();
    let attached!: (r: unknown) => void;
    bean.roomDocument = vi.fn(() => new Promise((r) => { attached = r; })) as never;
    await act(async () => {
      const drop = new Event("drop", { bubbles: true, cancelable: true });
      Object.assign(drop, { dataTransfer: { files: [new File(["%PDF-1.4\n%%EOF\n"], "plan.pdf", { type: "application/pdf" })], items: [], types: ["Files"], getData: () => "" } });
      composer().dispatchEvent(drop);
    });
    await vi.waitFor(() => expect(bean.roomDocument).toHaveBeenCalled());
    await send("read it");
    for (let i = 0; i < 2; i++) await act(async () => { composer().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    await flush();
    expect(bean.roomStop).not.toHaveBeenCalled();
    expect(composer().value).toBe("read it");
    await act(async () => { attached({ ok: true, document: { id: "d1", name: "plan.pdf", size: 10 } }); });
    await flush();
    expect(bean.roomSend).not.toHaveBeenCalled();
    expect(composer().value).toBe("read it");
  });

  it("a card that comes after its turn is over still brings its skill's remembered model", async () => {
    bean.getModelMemory = vi.fn(async () => undefined) as never;
    rooms[CHAT]!.meta = meta({ turn: { id: "t1", rowId: "t1" } });
    await open();
    await change(CHAT, [{ op: "meta", meta: meta() }]);
    await change(CHAT, [{ op: "put", row: { kind: "delegate", id: "d1", state: "pending", tail: [], proposal: { projectPath: "/p", instruction: "x", skillName: "deploy", composedPrompt: "x" } } as unknown as WireRow, afterId: "r1" }]);
    expect(bean.getModelMemory!.mock.calls.map((c) => c[0])).toEqual(expect.arrayContaining(["deploy", "effort:deploy"]));
  });

  it("a card another device confirmed first says which", async () => {
    rooms[CHAT]!.items.push({ kind: "proposal", id: "p1", state: "pending", run: { skillName: "shop", composedPrompt: "buy", target: "chat" } } as unknown as WireRow);
    await open();
    bean.roomSend = vi.fn(async () => ({ refused: "That card was already used.", actedBy: "ios" })) as never;
    await click(shown().querySelector(".bean-proposal .bean-btn, .bean-card-actions .bean-btn"));
    expect(bean.roomSend!.mock.calls[0]![0]).toMatchObject({ chatId: CHAT, cardId: "p1", source: "skill" });
    expect(said()).toContain("Confirmed on iPhone");
    expect(composer().value).toBe("");
  });

  it("a delegate card another device started first says which, and the edits made here can be copied (#1925)", async () => {
    const card = { kind: "delegate", id: "d1", state: "pending", tail: [], proposal: { projectPath: "", instruction: "fix it", composedPrompt: "fix the bug" } } as unknown as WireRow;
    rooms[CHAT]!.items.push(card);
    await open();
    await click(button("Edit prompt", shown()));
    const prompt = shown().querySelector<HTMLTextAreaElement>(".bean-delegate textarea")!;
    prompt.value = "fix both";
    await act(async () => { prompt.dispatchEvent(new Event("input", { bubbles: true })); });
    bean.roomCard = vi.fn(async () => ({ accepted: false, reason: "That card was already used.", actedBy: "ios" })) as never;
    await click(button("Delegate", shown()));
    expect(bean.roomCard!.mock.calls[0]![0]).toMatchObject({ chatId: CHAT, cardId: "d1", edits: { kind: "delegate", prompt: "fix both", projectPath: "" } });
    expect(bean.roomCard!.mock.calls[0]![0]).not.toHaveProperty("local");
    expect(said()).toContain("Confirmed on iPhone");
    await change(CHAT, [{ op: "put", row: { ...card, state: "running", taskId: "t1", actedBy: "ios" } as unknown as WireRow }]);
    expect(said()).toContain("Already started on iPhone · Copy my edits");
    // Its Cancel is the room's too.
    await click(button("Cancel", shown()));
    expect(bean.roomStop).toHaveBeenCalledWith({ chatId: CHAT, taskId: "t1" });
  });

  it("the task grant's line follows the room, on its card only (#1925)", async () => {
    const line = "Follow-ups continue this session without asking";
    for (const id of ["d1", "d2"]) rooms[CHAT]!.items.push({ kind: "delegate", id, state: "done", tail: [], result: "ok", taskId: id, proposal: { projectPath: "", instruction: "fix", composedPrompt: "fix" } } as unknown as WireRow);
    await open();
    expect(said()).not.toContain(line);
    await change(CHAT, [{ op: "meta", meta: meta({ grantCardId: "d2" }) }]);
    expect([...shown().querySelectorAll(".bean-delegate")].map((el) => el.textContent!.includes(line))).toEqual([false, true]);
    await change(CHAT, [{ op: "meta", meta: meta() }]);
    expect(said()).not.toContain(line);
  });

  it("an attached document stays through a reload without its path, and a restarted core says it is gone", async () => {
    rooms[CHAT]!.meta = meta({ document: { id: "d1", name: "plan.pdf", size: 10 } });
    await open();
    expect(said(shown().querySelector(".bean-chat-pdf, .bean-chat-doc") ?? shown())).toContain("plan.pdf");
    expect(button("Use path instead", shown())).toBeUndefined();
    rooms[CHAT] = { ...rooms[CHAT]!, meta: meta(), rev: 1 };
    const other = "33333333-3333-4333-8333-333333333333";
    bean.roomSubscribe!.mockImplementation(async (chatId: string) => ({ mode: "snapshot", chatId, incarnation: other, rev: 1, meta: meta(), items: rooms[CHAT]!.items, totalCount: 1, hasMoreBefore: false }));
    await act(async () => { listeners.onRoomChanged!({ type: "room", reset: true, chatId: CHAT, incarnation: other, rev: 1 }); });
    await flush();
    expect(said()).toContain("plan.pdf was unpinned because Bean restarted. Drop it again.");
  });

  it("a refused first message goes back to the composer, with the reason", async () => {
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    bean.roomSend = vi.fn(async () => ({ refused: "Couldn't save this chat: disk full" })) as never;
    await send("keep me");
    expect(composer().value).toBe("keep me");
    expect(shown().textContent).toContain("disk full");
    // There is no such chat: the draft waits behind + New task chat, and the next try is the same chat to the core.
    const refused = (bean.roomSend!.mock.calls[0]![0] as Sent).chatId;
    await click(row("other chat").querySelector(".bean-chat-sidebar-open"));
    expect(shown().textContent).toContain("from the room");
    expect(root.querySelector(".bean-chat-sidebar-new-preview")!.textContent).toBe("keep me");
    await click(root.querySelector(".bean-chat-sidebar-new"));
    expect(composer().value).toBe("keep me");
    await send("keep me");
    expect((bean.roomSend!.mock.calls[1]![0] as Sent).chatId).toBe(refused);
  });

  it("a first message the core took and then couldn't save: the discarded room leaves the window, the draft stays", async () => {
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    bean.roomSend = vi.fn(async (req: Sent) => {
      rooms[req.chatId] = { items: [{ id: req.clientMsgId, kind: "user", text: req.message }], meta: meta({ title: req.message }), rev: 1 };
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
    bean.roomSend = vi.fn(() => new Promise((_, no) => { refuse = no; })) as never;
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
      const answers: ((r: { error: string; refused: string }) => void)[] = [];
      bean.liveStart = bean.roomAgentSend = vi.fn(() => new Promise((r) => { answers.push(r); })) as never;
      return async (why) => { for (const a of answers.splice(0)) await act(async () => { a({ error: why, refused: why }); }); await flush(); };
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
      bean.roomSend = vi.fn(() => new Promise((_, no) => { refuse = no; })) as never;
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

    it("a /skill's card waits there too, and is offered again, with its edits, when its run is refused", async () => {
      await start();
      await send("/audit now");
      expect(shown().querySelector(".bean-delegate")).not.toBeNull();
      await leave();
      expect(preview()).toBe("A card waiting for your answer");
      await back();
      expect(shown().querySelector(".bean-delegate")).not.toBeNull();
      let refuse = (_: object): void => {};
      bean.roomCard = vi.fn(() => new Promise((r) => { refuse = r; })) as never;
      await click(button("Edit prompt", shown()));
      const prompt = (): HTMLTextAreaElement => shown().querySelector(".bean-delegate textarea")!;
      prompt().value = "audit twice";
      await act(async () => { prompt().dispatchEvent(new Event("input", { bubbles: true })); });
      await click(shown().querySelector(".bean-delegate .bean-card-actions .bean-btn"));
      expect(bean.roomCard!.mock.calls).toEqual([[expect.objectContaining({
        chatId: expect.any(String), do: "confirm", local: { skillName: "audit", rest: "now" }, create: {}, edits: expect.objectContaining({ kind: "delegate", prompt: "audit twice" }),
      })]]);
      // Not answered yet: it may be starting, so it can't be dismissed.
      expect(button("Dismiss", shown())!.disabled).toBe(true);
      await leave();
      await act(async () => { refuse({ accepted: false, reason: "claude is turned off in Settings — nothing was run." }); });
      await flush();
      await back();
      expect(shown().textContent).toContain("claude is turned off in Settings");
      expect(shown().querySelector(".bean-delegate .bean-card-actions .bean-btn")).not.toBeNull();
      expect(prompt().value).toBe("audit twice");
      await click(button("Dismiss", shown()));
      expect(shown().querySelector(".bean-delegate")).toBeNull();
    });
  });

  it("(a) a hint stays in this window: out of the room, its history and any save", async () => {
    await open();
    bean.roomIntent = vi.fn(async () => ({ accepted: false, reason: "This card was already answered." })) as never;
    await click(shown().querySelector(".bean-chat-incognito"));
    expect(shown().textContent).toContain("This card was already answered.");
    expect(rooms[CHAT]!.items.map((it) => it.id)).toEqual(["r1"]);
    await send("next");
    expect(JSON.stringify(bean.roomSend!.mock.calls)).not.toContain("already answered");
  });

  it("(b) a chat that can't be read says so and takes nothing", async () => {
    rooms[CHAT] = { items: [], meta: meta({ unreadable: true }), rev: 1 };
    await open();
    expect(shown().querySelector(".bean-chat-unreadable")!.textContent).toBe("This chat couldn't be read");
    expect(composer().readOnly).toBe(true);
    await send("hello?");
    expect(bean.roomSend).not.toHaveBeenCalled();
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

  it("the core shut this device out and let it in again (#1977): a private chat isn't brought back, and what was typed stays", async () => {
    // Every mount from before is unknown now, and the private chat is over.
    const shutOut = (): void => {
      const old = new Set(bean.roomSubscribe!.mock.calls.map((c) => (c[1] as { mountId: string }).mountId));
      const load = bean.roomSubscribe!.getMockImplementation()!;
      bean.roomSubscribe!.mockImplementation(async (id: string, o: { mountId: string }) => {
        if (old.has(o.mountId)) throw new Error("unknown chat session");
        return load(id, o);
      });
    };
    try {
      await act(async () => { render(h(ChatWindow, {}), root); });
      await flush();
      await click(shown().querySelector(".bean-chat-incognito"));
      bean.roomSend = vi.fn(async (req: Sent) => { rooms[req.chatId] = { ...told(req), meta: meta({ incognito: true, notSaved: true }) }; return ran(req.chatId); }) as never;
      await send("a secret");
      const secret = (bean.roomSend!.mock.calls[0]![0] as Sent).chatId;
      composer().value = "typed since";
      composer().dispatchEvent(new Event("input", { bubbles: true }));
      shutOut();
      delete rooms[secret];
      await status("attached");
      expect(composer().value).toBe("typed since");
      const mounts = bean.roomSubscribe!.mock.calls.map((c) => (c[1] as { mountId: string }).mountId);
      expect(new Set(mounts).size).toBe(1); // no fresh one asked for it
      expect(said()).toContain("This off-the-record chat ended on the core.");
      expect(button("Reopen", shown())).toBeUndefined();
    } finally {
      await act(async () => { listeners.onCoreStatus!({ kind: "local" }); });
    }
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

  describe("agent sessions the room lists (#1943)", () => {
    const claude = { agent: "claude" as const, sessionId: "s1", project: "/srv/api", state: "busy" as const, turns: 2, model: "opus", effort: "high" };
    const pinned = { path: "/srv/api", name: "api", pinned: true };
    const set = (more: Partial<RoomMeta>): Promise<void> => change(CHAT, [{ op: "meta", meta: meta(more) }]);
    const pill = (): Element | null => shown().querySelector(".bean-agent-banner");
    beforeEach(() => { bean.listProjects!.mockResolvedValue([{ name: "api", path: "/srv/api" }]); });

    it("a reopened window shows the ones it didn't start, follows them, and lets go once they are gone", async () => {
      rooms[CHAT]!.meta = meta({ live: [claude], project: pinned });
      await open();
      expect(pill()!.textContent).toMatch(/Claude Code.*api/);
      expect(pill()!.textContent).toMatch(/opus/i);
      await click(button("Stop", pill()!));
      expect(bean.roomLive!.mock.calls).toEqual([[{ chatId: CHAT, incarnation: INC, mountId: expect.any(String), clientMsgId: expect.any(String), do: "interrupt", sessionId: "s1", turns: 2 }]]);
      await set({ live: [{ ...claude, state: "stopping" }], project: pinned });
      expect(button("Stopping…", pill()!)?.disabled).toBe(true);
      await set({ live: [{ ...claude, state: "open", turns: 3 }], project: pinned });
      expect(button("Stop", pill()!)).toBeUndefined();
      await set({ project: { ...pinned, pinned: false } });
      expect(pill()).toBeNull();
    });

    it("one another window holds doesn't keep this one: leaving the chat asks nothing and ends nothing", async () => {
      rooms[CHAT]!.meta = meta({ live: [{ ...claude, mountId: "another" }], project: pinned });
      bean.liveStop = vi.fn() as never;
      await open();
      expect(pill()).not.toBeNull();
      await act(async () => { listeners.onReviewBeforeClose!({ mode: "review", requestId: 1 }); });
      await flush();
      expect(root.textContent).not.toContain("still running");
      expect(bean.allowChatClose).toHaveBeenCalledWith(1);
      expect(bean.liveStop).not.toHaveBeenCalled();
    });

    const reload = async (): Promise<void> => {
      root.remove(); // the page goes without unmounting
      root = document.createElement("div");
      document.body.appendChild(root);
      await open();
    };
    const chip = (): string => shown().querySelector(".bean-agent-chip")!.textContent!;

    it("a reloaded page holds nothing up over its own idle session: it runs on in the core (#1951)", async () => {
      rooms[CHAT]!.meta = meta({ live: [{ ...claude, state: "open" }], project: pinned });
      await open();
      const { mountId } = bean.roomSubscribe!.mock.calls.at(-1)![1] as { mountId: string };
      await set({ live: [{ ...claude, state: "open", mountId }], project: pinned });
      await reload();
      await act(async () => { listeners.onReviewBeforeClose!({ mode: "review", requestId: 1 }); });
      await flush();
      expect(root.textContent).not.toContain("still running");
      expect(bean.allowChatClose).toHaveBeenCalledWith(1);
    });

    it("a reload talks to the same agent while it runs, on its own model; else to Bean, and never over what you typed (#1945)", async () => {
      rooms[CHAT]!.meta = meta({ live: [claude], project: pinned });
      await open();
      expect(chip()).toContain("Bean");
      await send("@claude");
      expect(chip()).toMatch(/Claude Code.*api.*opus.*high/i);
      await reload();
      expect(chip()).toMatch(/Claude Code.*api.*opus.*high/i);
      rooms[CHAT]!.meta = meta({});
      await reload();
      expect(chip()).toContain("Bean");
      // Off the record: nothing about it stays on this device.
      rooms[CHAT]!.meta = meta({ live: [claude], project: pinned });
      await reload();
      expect(chip()).toContain("Claude Code");
      await set({ live: [claude], project: pinned, notSaved: true, incognito: true });
      expect(localStorage.getItem("bean.chat.addressee")).toBe("{}");
    });

    it("remembers who the newest chats talk to, and only those (#1945)", () => {
      for (let i = 0; i < 205; i++) keepAddressee(`c${i}`, "claude");
      expect([addresseeOf("c4"), addresseeOf("c5"), addresseeOf("c204")]).toEqual(["bean", "claude", "claude"]);
      keepAddressee("c5", "codex");
      keepAddressee("c205", "claude"); // c5 is the newer one now
      expect([addresseeOf("c5"), addresseeOf("c6")]).toEqual(["codex", "bean"]);
      keepAddressee("c5", "bean");
      expect(addresseeOf("c5")).toBe("bean");
    });

    it("a message still on its way keeps the window (Cmd+W hides it); a refused one comes back whole, and its picks aren't remembered (#1945)", async () => {
      let answer!: (r: object) => void;
      bean.roomAgentSend = vi.fn(() => new Promise((r) => { answer = r; })) as never;
      bean.setModelMemory = vi.fn(async () => undefined) as never;
      rooms[CHAT]!.meta = meta({ live: [{ ...claude, mountId: "another" }], project: pinned }); // its session is another window's: only the message holds this one
      await open();
      await send("@claude look");
      expect(bean.roomAgentSend!.mock.calls[0]![0]).toEqual({ chatId: CHAT, incarnation: INC, mountId: expect.any(String), clientMsgId: expect.any(String), message: "look", to: ["claude"], projectPath: "/srv/api" });
      const tuck = async (requestId: number): Promise<void> => { await act(async () => { listeners.onReviewBeforeClose!({ mode: "tuck", requestId }); }); await flush(); };
      await tuck(1);
      expect(bean.hideChat).toHaveBeenCalledWith(1);
      await act(async () => { answer({ refused: "Not now." }); });
      await flush();
      expect(composer().value).toBe("look");
      expect(said()).toContain("Not now.");
      expect(bean.setModelMemory).not.toHaveBeenCalled();
    });

    it("an answer lost on the way is said, never sent again by itself, and the draft is back (#1945)", async () => {
      rooms[CHAT]!.meta = meta({ live: [claude], project: pinned });
      bean.roomAgentSend = vi.fn(async () => { throw new Error(LOST); }) as never;
      await open();
      await send("@claude look");
      expect(said()).toContain("Delivery unknown — Claude Code may already have this message.");
      expect(composer().value).toBe("look");
      expect(bean.roomAgentSend).toHaveBeenCalledTimes(1);
    });

    it("Retry asks the core for the leg that didn't get there, Bean's too (#1945)", async () => {
      rooms[CHAT]!.items = [{ id: "u1", kind: "user", text: "go", targets: ["bean", "claude"] }, { id: "no", kind: "status", text: "Bean didn't get this: busy", tone: "error", deliveryRetry: { rowId: "u1", agent: "bean" } }];
      bean.roomAgentSend = vi.fn(async () => ({ refused: "Still busy." })) as never;
      await open();
      await click(button("Retry", shown()));
      expect(bean.roomAgentSend!.mock.calls).toEqual([[{ chatId: CHAT, incarnation: INC, mountId: expect.any(String), clientMsgId: expect.any(String), retry: { rowId: "u1", agent: "bean" } }]]);
      expect(said()).toContain("Still busy.");
    });

    it("one told to end says Stopping… until the room drops it, also one whose start the core still checks", async () => {
      rooms[CHAT]!.meta = meta({ live: [{ agent: "claude", sessionId: "s2", state: "starting", turns: 0 }] });
      await open();
      expect(shown().querySelectorAll(".bean-agent-banner")).toHaveLength(1);
      await click(button("End", pill()!));
      expect(bean.roomLive!.mock.calls.at(-1)![0]).toMatchObject({ do: "end", sessionIds: ["s2"] });
      await set({ live: [{ ...claude, sessionId: "s2", state: "stopping" }], project: pinned });
      expect(button("Stopping…", pill()!)?.disabled).toBe(true);
      await set({});
      expect(pill()).toBeNull();
    });

    describe("Let them talk (#1947)", () => {
      const codex = { ...claude, agent: "codex" as const, sessionId: "s3", state: "open" as const };
      const both = { live: [claude, codex], project: pinned };
      const toggle = (): HTMLElement | null => shown().querySelector(".bean-agent-relay");

      it("is offered once two open agents were messaged, and asks the core", async () => {
        rooms[CHAT]!.items = [{ id: "u1", kind: "user", text: "go", targets: ["claude"] }];
        rooms[CHAT]!.meta = meta({ live: [claude], project: pinned });
        await open();
        expect(toggle()).toBeNull();
        await set(both);
        expect(toggle()).toBeNull(); // nothing was asked of Codex
        await change(CHAT, [{ op: "put", row: { id: "u2", kind: "user", text: "you too", to: "codex" }, afterId: "u1" }]);
        expect(toggle()!.textContent).toBe("Let them talk");
        expect(toggle()!.getAttribute("aria-checked")).toBe("false");
        await click(toggle());
        expect(bean.roomRelay!.mock.calls).toEqual([[{ chatId: CHAT, incarnation: INC, mountId: expect.any(String), clientMsgId: expect.any(String), enabled: true }]]);
        expect(toggle()!.getAttribute("aria-checked")).toBe("false"); // on once the room says so
      });

      it("shows how far it is, or that it is paused, and turns it off", async () => {
        rooms[CHAT]!.meta = meta({ ...both, relay: { enabled: true, passed: 3, max: 10 } });
        await open();
        expect(toggle()!.textContent).toBe("Let them talk · 3 of 10");
        expect(toggle()!.getAttribute("aria-checked")).toBe("true");
        await set({ ...both, relay: { enabled: true, passed: 3, max: 10, paused: true } });
        expect(toggle()!.textContent).toBe("Let them talk · paused");
        bean.roomRelay!.mockResolvedValueOnce({ refused: "Not now." });
        await click(toggle());
        expect(bean.roomRelay!.mock.calls[0]![0]).toMatchObject({ enabled: false });
        expect(said()).toContain("Not now.");
        await set(both);
        expect(toggle()).toBeNull();
      });
    });

    it("a running plan holds the project too: the picker says so and changes nothing", async () => {
      bean.listProjects!.mockResolvedValue([{ name: "api", path: "/srv/api" }, { name: "web", path: "/srv/web" }]);
      rooms[CHAT]!.meta = meta({ project: pinned });
      await open();
      await click(shown().querySelector(".bean-agent-seg"));
      await click([...root.querySelectorAll(".bean-chip-menu-row")].find((b) => b.textContent!.includes("Claude Code")));
      const seg = (): Element => shown().querySelector(".bean-agent-seg--project")!;
      expect(seg().getAttribute("title")).toBe("Project: api · Stop the plan to change project");
      await click(seg());
      const web = (): HTMLButtonElement => [...root.querySelectorAll<HTMLButtonElement>(".bean-chip-menu-row")].find((b) => b.textContent === "web")!;
      expect(web().disabled).toBe(true);
      await set({ project: { ...pinned, pinned: false } });
      expect(web().disabled).toBe(false);
      await click(web());
      expect(seg().textContent).toContain("web");
    });

    it("one the core still checks shows at once, with no project until it has one, and leaves none behind", async () => {
      const { project: _, ...unchecked } = claude;
      rooms[CHAT]!.meta = meta({ live: [{ ...unchecked, state: "starting", turns: 0 }] });
      bean.roomAgentSend = vi.fn(async () => ({ refused: "no" })) as never;
      await open();
      expect(pill()!.textContent).toMatch(/Claude Code · .*opus/i);
      expect(pill()!.textContent).not.toMatch(/scratch|api/);
      expect(button("Stop", pill()!)).toBeDefined();
      await set({}); // refused
      expect(pill()).toBeNull();
      await send("@claude go");
      expect(bean.roomAgentSend).not.toHaveBeenCalled(); // no project was chosen: the picker asks
      await set({ live: [{ ...unchecked, state: "starting", turns: 0 }] });
      await set({ live: [claude], project: pinned });
      expect(pill()!.textContent).toMatch(/Claude Code.*api/);
    });

    it("Continue live names its row; the core's refusal shows, and the agent isn't here", async () => {
      rooms[CHAT]!.items = [{ id: "st", kind: "status", text: "Claude Code ended", tone: "info", receipt: { sessionId: "c1", agent: "claude", label: "claude" } }];
      bean.roomLive!.mockResolvedValueOnce({ refused: "Claude Code's last session ran in web, not in this chat's api.", code: "project" });
      bean.liveResume = vi.fn() as never;
      await open();
      await click(button("Continue live", shown()));
      expect(bean.roomLive!.mock.calls).toEqual([[expect.objectContaining({ do: "resume", rowId: "st" })]]);
      expect(said()).toContain("ran in web, not in this chat's api. @claude starts a fresh one.");
      expect(pill()).toBeNull();
      // One already open here is no reason to start afresh.
      bean.roomLive!.mockResolvedValueOnce({ refused: "Already open in this chat." });
      await click(button("Continue live", shown()));
      expect(said()).toMatch(/Already open in this chat\.(?! @claude)/);
      expect(bean.liveResume).not.toHaveBeenCalled();
    });

    it("an End the core refused brings the session back, and says why", async () => {
      rooms[CHAT]!.meta = meta({ live: [claude], project: pinned });
      bean.roomLive!.mockResolvedValueOnce({ refused: "Lost the connection." });
      await open();
      await click(button("End", pill()!));
      expect(said()).toContain("Lost the connection.");
      expect(pill()!.textContent).toContain("Claude Code");
    });

    it("says who the Discord bot runs, and offers to go on with it once the bot let go", async () => {
      rooms[CHAT]!.meta = meta({ botHeld: { agent: "claude" } });
      await open();
      expect(pill()!.textContent).toContain("Claude Code · running in Discord bot");
      await set({ botHeld: { agent: "claude", ended: true } });
      expect(pill()!.textContent).toContain("Claude Code · ended · Continue live");
      await set({});
      expect(pill()).toBeNull();
    });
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

  it("a core that can't run Bean's turns says so once, up front, and keeps the words", async () => {
    Object.assign(bean, {
      coreStatus: vi.fn(async () => ({ kind: "remote", host: "me@box", state: "attached" })),
      handshake: vi.fn(async () => ({ contract: 11, core: "1.0.0", platform: "linux", capabilities: [], ops: ["roomSubscribe"] })),
    });
    vi.resetModules(); // the core status and handshake are kept per module
    const fresh = (await import("../src/renderer/components/chat/ChatWindow.js")).ChatWindow;
    await act(async () => { render(h(fresh, {}), root); });
    await flush();
    await vi.waitFor(() => expect(said()).toContain("Update the core on me@box to chat with Bean from this version."));
    await send("hello");
    expect(bean.roomSend).not.toHaveBeenCalled();
    expect(composer().value).toBe("hello");
    expect(said().split("Update the core on me@box").length).toBe(2);
  });
});
