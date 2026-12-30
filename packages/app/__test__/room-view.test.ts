import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { claimSchedulerLease, createDesktopChat, type ChatItem, type TranscriptAction } from "@bean/core";
import { newestAt, timeDividers } from "@bean/core/chat-transcript";
import { buildRoomHandlers, ChatRoomStore, ROOM_PAGE_BYTES, type ChatRoom, type RoomChange, type RoomMeta, type RoomPage, type RoomPush, type WireRow } from "@bean/host";
import { createRoomLink, followRoom, type RoomLink, type RoomView } from "../src/renderer/components/chat/room-view.js";

// #1953: a window that holds only a room's newest rows, on the host's real rooms.
const A = "a0000000-0000-4000-8000-000000000001";
const INC = "11111111-1111-4111-8111-111111111111";
const at = (hour: number): string => new Date(Date.UTC(2026, 11, 1, hour)).toISOString();
const user = (id: string, extra: object = {}): ChatItem => ({ kind: "user", id, text: id, source: "typed", ...extra }) as ChatItem;
const post = (id: string, batch: string, text = id): ChatItem => ({ kind: "post", id, postId: id, sprout: "s", at: at(1), text, batch });
const summary = (id: string): ChatItem => ({ kind: "summary", id, text: "so far" });
const ids = (v: RoomView | undefined): string[] => v?.items.map((it) => it.id) ?? [];

describe("following a tail", () => {
  const row = (id: string, more: object = {}): WireRow => ({ id, kind: "reply", text: id, ...more });
  const tail = (...held: string[]): RoomView => ({
    cursor: { chatId: A, incarnation: INC, rev: 1 }, items: held.map((id) => row(id) as unknown as ChatItem), meta: {} as RoomMeta, hasMoreBefore: true, newestAtBefore: at(2), totalCount: 10,
  });
  const follow = (v: RoomView, ...ops: RoomChange[]) => followRoom(v, { type: "room", ...v.cursor, rev: 2, ops }, (r) => r as unknown as ChatItem);

  it("keeps the count and the time above right as rows come, go and change", () => {
    const next = follow(tail("a", "b"), { op: "put", row: row("c"), afterId: "b" }, { op: "remove", id: "a" }, { op: "put", row: row("b", { text: "new" }) }, { op: "put", row: row("b"), afterId: "c" });
    expect(next).toMatchObject({ items: [{ id: "c" }, { id: "b" }], totalCount: 10, hasMoreBefore: true, newestAtBefore: at(2) });
  });

  it("a change to a row above it moves nothing here, and only a newer time counts", () => {
    expect(follow(tail("a"), { op: "put", row: row("old", { at: at(1) }) })).toMatchObject({ items: [{ id: "a" }], totalCount: 10, newestAtBefore: at(2) });
    expect(follow(tail("a"), { op: "put", row: row("old", { at: at(5) }) })).toMatchObject({ items: [{ id: "a" }], totalCount: 10, newestAtBefore: at(5) });
  });

  it("asks afresh whenever a place, or what is left above, isn't known here", () => {
    expect(follow(tail("a"), { op: "put", row: row("x"), afterId: "above" })).toBe("again");
    expect(follow(tail("a", "b"), { op: "put", row: row("b"), afterId: null })).toBe("again");
    expect(follow(tail("a"), { op: "remove", id: "above" })).toBe("again");
    expect(follow(tail("a"), { op: "remove", id: "a" })).toBe("again");
    expect(follow(tail("trim:a", "a"), { op: "remove", id: "a" })).toBe("again"); // the notice is no row to page from
    const whole = { ...tail("a"), hasMoreBefore: false };
    expect(follow(whole, { op: "remove", id: "a" })).toMatchObject({ items: [] });
    expect(follow(whole, { op: "put", row: row("x"), afterId: null })).toMatchObject({ items: [{ id: "x" }, { id: "a" }] });
  });
});

describe("a tail of a real room", () => {
  let store: ChatRoomStore;
  let file: string;
  let links: Map<string, { link: RoomLink; views: RoomView[] }>;
  let subscribed: { mountId: string; tailLimit?: number }[];
  /** Stands between the core's page and the window. */
  let onPage: (ask: () => RoomPage) => Promise<RoomPage>;
  let sent: string[];

  const seed = (items: ChatItem[], id = A): ChatRoom => {
    createDesktopChat(file, { id, title: "Chat", itemsJson: JSON.stringify(items) }, new Date(at(10)));
    return store.open(id)!;
  };
  const open = (mountId: string, tailLimit?: number): { link: RoomLink; views: RoomView[] } => {
    const views: RoomView[] = [];
    const link = createRoomLink(mountId, { view: (v) => views.push(v), lost: (err) => { throw err; } }, tailLimit);
    const it = { link, views };
    links.set(mountId, it);
    return it;
  };
  const say = (id: string): TranscriptAction => ({ type: "live", step: "appendUserTargets", row: { kind: "user", id, text: id, source: "typed", at: at(20) } });
  /** Any state of the rows: what a room's own steps can come to, and more. */
  const put = (room: ChatRoom, items: ChatItem[]): void => { (room as { state: ChatRoom["state"] }).state = { ...room.state, items }; room.publish(); };
  const settle = async (): Promise<void> => { for (let i = 0; i < 40; i++) await Promise.resolve(); };

  beforeEach(() => {
    file = join(mkdtempSync(join(tmpdir(), "bean-room-tail-")), "bean.db");
    claimSchedulerLease(file, "me", "me", Date.now(), 3600_000);
    links = new Map();
    subscribed = [];
    sent = [];
    onPage = async (ask) => ask();
    store = new ChatRoomStore({
      dbFile: file, leaseHolder: () => "me",
      push: (mountId, m: RoomPush) => { sent.push(JSON.stringify(m)); links.get(mountId)?.link.push(structuredClone(m)); return true; },
    });
    const handlers = buildRoomHandlers(store, { key: (_c, m) => m as string, holder: () => 1 });
    const wire = <T,>(v: T): T => { sent.push(JSON.stringify(v)); return structuredClone(v); };
    vi.stubGlobal("window", { bean: {
      roomSubscribe: async (chatId: string, opts: { mountId: string; tailLimit?: number }) => { subscribed.push(opts); return wire(handlers.subscribe(1, chatId, opts)); },
      roomLoadOlder: (...a: [RoomView["cursor"], string, number]) => onPage(() => wire(handlers.loadOlder(1, ...a))),
    } });
  });
  afterEach(() => { store.closeAll(); vi.unstubAllGlobals(); });

  /** A tail shows its part of a whole view: the last rows, the count, and the dividers they have there. */
  const fits = (tail: RoomLink, full: RoomLink): void => {
    const whole = full.view()!;
    const v = tail.view()!;
    expect(v.totalCount).toBe(whole.totalCount);
    expect(whole.totalCount).toBe(whole.items.length);
    const held = v.items.filter((it) => !it.id.startsWith("trim:"));
    expect(held).toEqual(whole.items.slice(-held.length));
    expect(v.newestAtBefore).toBe(newestAt(whole.items.slice(0, -held.length)));
    const all = timeDividers(whole.items);
    expect([...timeDividers(held, v.newestAtBefore)]).toEqual(held.flatMap((it) => (all.has(it.id) ? [[it.id, all.get(it.id)]] : [])));
    expect(v.hasMoreBefore).toBe(held.length < whole.items.length);
  };

  it("whatever happens in the room, a tail and its pages are what a whole view shows", async () => {
    for (let seedNo = 1; seedNo <= 25; seedNo++) {
      let s = seedNo;
      const rand = (n: number): number => { s = (s * 1103515245 + 12345) & 0x7fffffff; return (s >> 8) % n; };
      const chat = `a0000000-0000-4000-8000-0000000001${String(seedNo).padStart(2, "0")}`;
      const room = seed([summary("s0"), ...Array.from({ length: 40 }, (_, i) => user(`old${i}`, { at: at(i % 3 ? i : 2 * i) }))], chat);
      const full = open(`full${seedNo}`).link;
      const tails = [open(`one${seedNo}`, 1).link, open(`five${seedNo}`, 5).link];
      for (const l of [full, ...tails]) await l.join(chat);
      let n = 0;
      const edit = (change: (items: ChatItem[]) => ChatItem[]): void => put(room, change([...room.state.items]));
      const any = (): number => rand(room.state.items.length);
      const acts: (() => unknown)[] = [
        () => room.apply(say(`u${n++}`)),
        () => edit((it) => it.toSpliced(any(), 1)),
        () => edit((it) => it.slice(0, -1)),
        () => edit((it) => { const i = any(); const x = it[i]; return x?.kind === "user" ? it.with(i, user(x.id, { text: `edited ${n}`, at: rand(2) ? x.at : at(80 + n++) })) : it; }), // a row's time never goes back
        () => edit((it) => it.toSpliced(any(), 0, user(`in${n++}`, { at: at(rand(40)) }))),
        () => edit((it) => { const [moved] = it.splice(any(), 1); return moved ? it.toSpliced(rand(it.length + 1), 0, moved) : it; }),
        () => edit((it) => it.toSpliced(any(), 0, summary(`sum${n++}`))),
        () => rand(3) === 0 && tails[rand(2)]!.older(1 + rand(4)),
        () => settle(),
      ];
      for (let step = 0; step < 40; step++) {
        void acts[rand(acts.length)]!();
        if (step % 4 !== 3) continue;
        await settle();
        for (const t of tails) fits(t, full);
      }
      for (const t of tails) {
        while (t.view()!.hasMoreBefore) await t.older(3);
        expect(t.view()).toEqual({ ...full.view(), newestAtBefore: undefined });
      }
      for (const [m] of links) store.releaseMount(m);
    }
    expect(sent.some((m) => m.includes('"summary"'))).toBe(false);
  });

  it("a page overtaken by a change, or by a fresh view, is asked for again; one the core can't give starts over", async () => {
    const room = seed(Array.from({ length: 9 }, (_, i) => user(`u${i}`)));
    const { link } = open("m", 2);
    await link.join(A);
    const asked = vi.fn();
    onPage = async (ask) => { const r = ask(); if (asked.mock.calls.length === 0) room.apply(say("new")); asked(); return r; };
    await link.older(2);
    expect(asked).toHaveBeenCalledTimes(2);
    expect(ids(link.view())).toEqual(ids(link.view()).filter((id, i, all) => all.indexOf(id) === i));
    expect(ids(link.view()).at(-1)).toBe("new");
    const held = ids(link.view()).length;
    // The core lost track of what this window holds.
    onPage = async (ask) => { onPage = async (again) => again(); const r = ask(); return { mode: "snapshotRequired", cursor: r.cursor }; };
    await link.older(2);
    expect(subscribed.at(-1)).toEqual({ mountId: "m", tailLimit: held }); // what was paged in stays
    expect(ids(link.view())).toHaveLength(held + 2);
    // A page of an earlier opening of the room is never put in.
    onPage = async (ask) => { onPage = async (again) => again(); const r = ask(); return { ...r, cursor: { ...r.cursor, incarnation: INC } }; };
    await link.older(2);
    expect(ids(link.view())).toEqual(room.state.items.slice(-ids(link.view()).length).map((it) => it.id));
  });

  it("the notice over a cut batch goes once its earlier posts are in", async () => {
    const room = seed([user("a")]);
    put(room, [user("a"), ...Array.from({ length: 6 }, (_, i) => post(`p${i}`, "b", "é".repeat(ROOM_PAGE_BYTES / 8)))]);
    const { link } = open("m", 2);
    await link.join(A);
    expect(ids(link.view())).toEqual(["trim:p3", "p3", "p4", "p5"]);
    await link.older(10);
    expect(link.view()).toMatchObject({ hasMoreBefore: false, totalCount: 7 });
    expect(ids(link.view())).toEqual(["a", "p0", "p1", "p2", "p3", "p4", "p5"]);
  });

  it("reaches a row above the tail, and the running plan's card by itself", async () => {
    const plan = { kind: "plan", id: "card", state: "started", planId: "p", plan: { projectPath: "", steps: [{ id: "s", title: "S", cli: "claude", instruction: "i" }] }, run: { state: "running", generation: 1, stepIndex: 0, steps: [] } } as unknown as ChatItem;
    const room = seed([user("first")]);
    put(room, [user("first"), plan, ...Array.from({ length: 30 }, (_, i) => user(`u${i}`))]);
    expect(room.meta.plan).toMatchObject({ cardId: "card" });
    const { link } = open("m", 4);
    await link.join(A);
    await vi.waitFor(() => expect(ids(link.view())).toContain("card"));
    expect(await link.reach("first")).toBe(true);
    expect(await link.reach("nowhere")).toBe(false);
  });

  it("without a tail limit it asks for the whole room", async () => {
    seed(Array.from({ length: 60 }, (_, i) => user(`u${i}`)));
    const { link } = open("m");
    await link.join(A);
    expect(subscribed).toEqual([{ mountId: "m" }]);
    expect(link.view()).toMatchObject({ hasMoreBefore: false, totalCount: 61 }); // with the line that nobody answered
    await link.older();
    expect(ids(link.view())).toHaveLength(61);
  });
});
