import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { claimSchedulerLease, createDesktopChat, type ChatItem, type TranscriptAction } from "@bean/core";
import { ChatRoomStore, ROOM_PUSH_MS, THREAD_SAVE_MS, type ChatRoom } from "../src/chat-rooms.js";
import { argsOk, roomPageGuard, roomPushGuard, roomSubscribedGuard, type RoomChange, type RoomCursor, type RoomMeta, type RoomPage, type RoomPush, type RoomSubscribed, type WireRow } from "../src/contract.js";
import { REMOTE_OPS } from "../src/remote.js";
import { clientItems, wireRow } from "../src/room-wire.js";

// A real room, the frames it sends, and what a client must ask at each point: ios/BeanLink's RoomReplica (RoomReplicaTests.swift) is held to
// the very same decisions. Written again only by hand, never through Turbo, and read over before it is committed:
//   UPDATE_ROOM_REPLAY=1 pnpm --filter @bean/host exec vitest run __test__/room-replay.test.ts
const FILE = new URL("./fixtures/wire/room-replay.json", import.meta.url);

type Step =
  | { do: "connect" } | { do: "disconnect" } | { do: "older"; limit: number }
  | { do: "push" | "dropped"; frame: RoomPush }
  /** The client's request, right after the step that made it ask. */
  | { do: "ask"; n: number; op: "roomSubscribe" | "roomLoadOlder"; args: unknown[] }
  /** Request `n`'s, as the core gave it. */
  | { do: "answer"; n: number; value: unknown };
interface Seed { seed: number; chatId: string; mountId: string; tailLimit: number | null; steps: Step[]; view: { cursor: RoomCursor; meta: RoomMeta; rows: WireRow[]; hasMoreBefore: boolean } }

const MOUNT = "6f7a8b9c-0d1e-4f2a-9b3c-4d5e6f7a8b9c";

/** The reference client: subscribe with what is held after a gap, afresh when only the core can say. */
class Client {
  cursor?: RoomCursor;
  rows: WireRow[] = [];
  meta?: RoomMeta;
  more = false;
  private asking?: { n: number; early: RoomPush[] };
  private paging?: { n: number | undefined; limit: number; before: string; tries: number };
  private asked = 0;
  constructor(readonly chatId: string, readonly tail: number | null, readonly send: (n: number, op: "roomSubscribe" | "roomLoadOlder", args: unknown[]) => void) {}
  get idle(): boolean { return !this.asking && !this.paging; }

  connect(): void { this.paging = undefined; this.subscribe(this.cursor); }
  disconnect(): void { this.asking = this.paging = undefined; }
  private subscribe(since?: RoomCursor): void {
    this.asking = { n: ++this.asked, early: [] };
    if (this.paging) this.paging.n = undefined;
    this.send(this.asked, "roomSubscribe", [this.chatId, {
      mountId: MOUNT, ...(since ? { sinceIncarnation: since.incarnation, sinceRev: since.rev } : {}), ...(this.tail ? { tailLimit: Math.min(500, Math.max(this.tail, this.rows.length)) } : {}),
    }]);
  }
  older(limit: number): void {
    if (this.paging || !this.cursor || !this.more) return;
    this.paging = { n: undefined, limit, before: "", tries: 0 };
    this.page();
  }
  private page(): void {
    const p = this.paging;
    if (!p || p.n !== undefined || this.asking) return;
    if (!this.more || p.tries === 3) { this.paging = undefined; return; }
    Object.assign(p, { n: ++this.asked, before: this.rows[0]!.id, tries: p.tries + 1 });
    this.send(this.asked, "roomLoadOlder", [this.cursor, p.before, p.limit]);
  }

  push(m: RoomPush): void {
    if (this.asking) { this.asking.early.push(m); return; }
    const step = this.follow(m);
    if (step !== "ok") this.subscribe(step === "gap" ? this.cursor : undefined);
  }
  answer(n: number, value: RoomSubscribed | RoomPage): void {
    if (this.asking?.n === n) {
      const { early } = this.asking, r = value as RoomSubscribed;
      this.asking = undefined;
      if (r.mode === "snapshot") {
        [this.cursor, this.rows, this.meta, this.more] = [{ chatId: r.chatId, incarnation: r.incarnation, rev: r.rev }, r.items, r.meta, r.hasMoreBefore];
      } else for (const d of r.deltas) if (this.follow({ type: "room", ...d }) !== "ok") return this.subscribe();
      for (const m of early) {
        const step = this.follow(m);
        if (step !== "ok") return this.subscribe(step === "gap" ? this.cursor : undefined);
      }
      return this.page();
    }
    if (this.paging?.n !== n) return;
    this.paging.n = undefined;
    const page = value as RoomPage;
    if (page.mode !== "page" || page.cursor.incarnation !== this.cursor!.incarnation || page.cursor.rev > this.cursor!.rev) return this.subscribe();
    if (page.cursor.rev < this.cursor!.rev || this.rows[0]!.id !== this.paging.before) return this.page();
    this.paging = undefined;
    this.rows = [...page.items, ...this.rows];
    this.more = page.hasMoreBefore;
  }
  private follow(m: RoomPush): "ok" | "gap" | "lost" {
    if ("reset" in m || m.incarnation !== this.cursor!.incarnation) return "lost";
    if (m.rev <= this.cursor!.rev) return "ok";
    if (m.rev !== this.cursor!.rev + 1) return "gap";
    const rows = [...this.rows];
    let meta = this.meta;
    for (const op of m.ops as RoomChange[]) {
      if (op.op === "meta") { meta = op.meta; continue; }
      const at = rows.findIndex((r) => r.id === (op.op === "put" ? op.row.id : op.id));
      if (op.op === "remove") { if (at < 0) return "lost"; rows.splice(at, 1); continue; }
      if (op.afterId === undefined) { if (at >= 0) rows[at] = op.row; else if (!this.more) return "lost"; continue; }
      if (at >= 0) rows.splice(at, 1);
      const after = rows.findIndex((r) => r.id === op.afterId);
      if (op.afterId === null ? this.more : after < 0) return "lost";
      rows.splice(after + 1, 0, op.row);
    }
    if (this.more && rows.length === 0) return "lost";
    [this.rows, this.meta, this.cursor] = [rows, meta, { ...this.cursor!, rev: m.rev }];
    return "ok";
  }
}

let file: string;
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-01T11:00:00.000Z"));
  file = join(mkdtempSync(join(tmpdir(), "bean-room-replay-")), "bean.db");
  claimSchedulerLease(file, "me", "me", Date.now(), 90_000);
});
afterEach(() => { vi.useRealTimers(); });

const SHORT = 45;
function play(seed: number): Seed {
  let s = seed;
  const rand = (n: number): number => { s = (s * 1103515245 + 12345) & 0x7fffffff; return (s >> 8) % n; };
  const chatId = `a0000000-0000-4000-8000-00000000010${seed}`, tailLimit = [6, null, 1][seed - 1]!;
  const user = (id: string, extra: object = {}): ChatItem => ({ kind: "user", id, text: id, source: "typed", ...extra }) as ChatItem;
  createDesktopChat(file, { id: chatId, title: "Chat", itemsJson: JSON.stringify(Array.from({ length: 14 }, (_, i) => user(`old${i}`, { at: `2026-12-01T10:${10 + i}:00.000Z` }))) }, new Date());
  const steps: Step[] = [];
  let up = false, drop = 0, openings = 0;
  const store = new ChatRoomStore({ dbFile: file, leaseHolder: () => "me", push: (_id, m) => {
    if (!up) return false;
    const frame = JSON.parse(JSON.stringify(m)) as RoomPush;
    expect(roomPushGuard(frame)).toBe(true);
    const lost = drop > 0;
    if (lost) drop--;
    steps.push({ do: lost ? "dropped" : "push", frame });
    if (!lost) client.push(structuredClone(frame));
    return true;
  } });
  const open = (): ChatRoom => {
    const room = store.open(chatId)!;
    (room as { incarnation: string }).incarnation = `7a8b9c0d-1e2f-4a3b-8c4d-00000000000${++openings}`;
    return room;
  };
  let room = open();
  /** Asked, and not yet reached the core; then answered by it, and not yet here. */
  let asked: Extract<Step, { do: "ask" }>[] = [], answered: Extract<Step, { do: "answer" }>[] = [];
  const client = new Client(chatId, tailLimit, (n, op, args) => {
    const ask = JSON.parse(JSON.stringify({ do: "ask", n, op, args })) as Extract<Step, { do: "ask" }>;
    expect(argsOk(REMOTE_OPS[op]!.args, ask.args)).toBe(true);
    steps.push(ask);
    asked.push(ask);
  });
  const connect = (): void => { up = true; steps.push({ do: "connect" }); client.connect(); };
  const serve = (): void => {
    const ask = asked.shift();
    if (!ask) return;
    const value = ask.op === "roomSubscribe" ? store.subscribe(chatId, ask.args[1] as Parameters<ChatRoomStore["subscribe"]>[1])
      : store.peek(chatId)!.loadOlder(...(ask.args as [RoomCursor, string, number]));
    expect((ask.op === "roomSubscribe" ? roomSubscribedGuard : roomPageGuard)(value)).toBe(true);
    answered.push({ do: "answer", n: ask.n, value: JSON.parse(JSON.stringify(value)) });
  };
  const deliver = (): void => {
    const it = answered.shift();
    if (!it) return;
    steps.push(it);
    client.answer(it.n, structuredClone(it.value) as RoomSubscribed);
  };
  const flush = (): void => { vi.advanceTimersByTime(ROOM_PUSH_MS); };
  const settle = (): void => { for (let i = 0; i < 20 && (asked.length || answered.length); i++) { serve(); deliver(); } };

  let n = 0;
  const ids = (kind: string): string[] => room.state.items.filter((it) => it.kind === kind).map((it) => it.id);
  const say = (id: string): TranscriptAction => ({ type: "live", step: "appendUserTargets", row: { kind: "user", id, text: id, source: "typed" } });
  const status = (): void => { room.apply({ type: "appendSystem", row: { id: `s${n++}`, text: "status", tone: "info" } }); };
  const acts: (() => void)[] = [
    () => { room.apply(say(`u${n++}`)); flush(); },
    () => { room.apply({ type: "live", step: "streamEvent", id: `b${n++}`, at: "2026-12-01T10:30:00.000Z", event: { sessionId: "s1", agent: "claude", type: "text", text: "word " } }); flush(); },
    () => { status(); flush(); },
    () => { const id = ids("status")[0]; if (id) room.apply({ type: "clearTransient", id }); flush(); },
    () => { room.apply({ type: "bean", step: "enqueueTyped", message: { id: `q${n++}`, text: "wait" } }); flush(); },
    () => { drop = 1; status(); flush(); room.apply(say(`u${n++}`)); flush(); },
    () => { steps.push({ do: "older", limit: 4 }); client.older(4); },
    serve, serve, deliver, deliver,
  ];
  connect();
  settle();
  for (let i = 0; i < SHORT; i++) {
    if (i === 15) { // the connection goes, with whatever was on its way
      up = false;
      asked = []; answered = [];
      steps.push({ do: "disconnect" });
      client.disconnect();
      status();
      if (seed === 2) for (let k = 0; k < 150; k++) { room.setLive(true); room.setLive(false); } // more than the core keeps
      flush();
      connect();
      settle();
    }
    if (i === 35 && seed === 3) { // the room closes under its viewer and opens again
      settle();
      steps.push({ do: "older", limit: 4 });
      client.older(4);
      vi.advanceTimersByTime(THREAD_SAVE_MS);
      room.close();
      room = open();
      settle();
    }
    acts[rand(acts.length)]!();
  }
  drop = 0;
  settle();
  room.apply(say("last"));
  flush();
  settle();
  while (client.more) { steps.push({ do: "older", limit: 4 }); client.older(4); settle(); }
  expect(client.idle).toBe(true);
  expect(client.cursor).toEqual(room.cursor);
  expect(client.rows).toEqual(JSON.parse(JSON.stringify(clientItems(room.state.items).map(wireRow))));
  store.closeAll();
  return { seed, chatId, mountId: MOUNT, tailLimit, steps, view: { cursor: client.cursor!, meta: client.meta!, rows: client.rows, hasMoreBefore: client.more } };
}

it("a client's every decision on what a room really sends is the recorded one", () => {
  const seeds = [1, 2, 3].map(play);
  if (process.env.UPDATE_ROOM_REPLAY === "1") {
    writeFileSync(FILE, `[\n${seeds.map(({ steps, view, ...head }) =>
      `${JSON.stringify(head).slice(0, -1)},"steps":[\n${steps.map((step) => JSON.stringify(step)).join(",\n")}\n],"view":${JSON.stringify(view)}}`).join(",\n")}\n]\n`);
  }
  const kept = JSON.parse(readFileSync(FILE, "utf8")) as Seed[];
  expect(JSON.parse(JSON.stringify(seeds))).toEqual(kept);

  // It has every case it is there for.
  const all = kept.flatMap((k) => k.steps);
  const values = all.flatMap((step) => (step.do === "answer" ? [step.value as { mode: string; deltas?: unknown[] }] : []));
  expect(new Set(values.map((v) => v.mode))).toEqual(new Set(["snapshot", "delta", "page", "snapshotRequired"]));
  expect(values.some((v) => (v.deltas?.length ?? 0) > 0)).toBe(true);
  expect(all.some((step) => step.do === "dropped")).toBe(true);
  expect(all.some((step) => step.do === "push" && "reset" in step.frame)).toBe(true);
  // A push came between a request and its answer, and an answer after its request was over.
  const early = kept.some(({ steps }) => steps.some((step, i) => step.do === "push" && steps.slice(0, i).filter((x) => x.do === "ask").length > steps.slice(0, i).filter((x) => x.do === "answer").length));
  expect(early).toBe(true);
});
