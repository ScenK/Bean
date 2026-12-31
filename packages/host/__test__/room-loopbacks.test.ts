import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { claimSchedulerLease, closeDispatch, deleteDesktopChat, deliverDispatches, getDesktopChat, openDispatch, undeliveredDispatches, ownsSchedulerLease, type ChatItem, type ChatRequest, type ConverseResult, type SproutEnd, type SproutOutcome } from "@bean/core";
import { ChatRoomStore } from "../src/chat-rooms.js";
import { busyLabel } from "../src/core-update.js";
import { createDelegateTasks } from "../src/delegate-tasks.js";
import { createHost } from "../src/host.js";
import { createRoomAdapters, type RoomAdapters } from "../src/room-adapters.js";
import { createRoomIngest } from "../src/room-ingest.js";
import { roomScope, type TurnOrigin } from "../src/shell-ops.js";

// The outcome turns of delegates and sprouts, as the core sends them (#1922).
const M = "c0000000-0000-4000-8000-000000000001";
const PHONE = "c0000000-0000-4000-8000-000000000002";
const A = "a0000000-0000-4000-8000-000000000001";
const PROPOSAL = { projectPath: "/p", instruction: "fix", composedPrompt: "fix it" };

interface Run { k: string; req: ChatRequest; origin: TurnOrigin | undefined; resolve: (r: ConverseResult) => void }
let file: string;
let rooms: ChatRoomStore;
let adapters: RoomAdapters;
let runs: Run[];
let latch: string | undefined;
/** What a confirmed card does. */
let act: () => Promise<unknown>;
let outcomes: SproutOutcome[];
const talked = vi.fn();

/** The host's sweep of its dispatch rows (`sprout_dispatches`), as it runs them. */
let sweeps: number;
const sweep = (): Promise<void> => {
  sweeps++;
  return deliverDispatches(file, async (d) => adapters.deliverSprout(d.conversation!, { jobId: d.id, status: d.status!, text: "All good" }, d.routine));
};
/** A run for chat A that just ended, recorded as `jobId`. */
const ran = (jobId = "j1"): void => {
  openDispatch(file, { surface: "desktop", routine: "nightly", conversation: A }, () => jobId);
  closeDispatch(file, jobId, { status: "ok", runIds: [] });
};
const undelivered = (): string[] => undeliveredDispatches(file).map((d) => d.id);

/** A core over the same data dir: again = it restarted. */
const boot = (): void => {
  const mine = new ChatRoomStore({
    dbFile: file, leaseHolder: () => "me", shellOf: (m) => (m === PHONE ? "phone" : "local"), talked, effects: (room, effects) => made.effects(room, effects), opened: (room) => ingest.opened(room),
    closed: (id, gone) => { if (gone) made.turns.forget(id); }, saved: (room) => made.saved(room.chatId), unfrozen: (id) => made.turns.wake(id),
  });
  const threads = { bind: vi.fn(), offRecord: () => false, logOf: () => undefined, holdersOf: () => [], logged: vi.fn(), boundOf: () => undefined, endedOf: () => undefined, log: vi.fn() } as never;
  const ingest = createRoomIngest({ rooms: mine, dbFile: file, threads, beanName: () => "Bean", outcomes: () => outcomes });
  const made = createRoomAdapters({
    redeliver: () => void sweep(),
    rooms: mine, threads, isIncognito: () => false, setIncognito: vi.fn(), beanName: () => "Bean",
    runner: { run: (k, req, _ctl, _note, origin) => new Promise((resolve) => { runs.push({ k, req, origin, resolve }); }), refuse: () => latch, cancelTask: vi.fn() },
    cards: { delegateRefusal: async () => undefined, delegate: () => act(), sproutRun: () => act() } as never,
  });
  rooms = mine;
  adapters = made;
};
beforeEach(() => {
  file = join(mkdtempSync(join(tmpdir(), "bean-loopbacks-")), "bean.db");
  ownsSchedulerLease(file, "me"); // makes the tables
  claimSchedulerLease(file, "me", "me", Date.now(), 90_000);
  runs = [];
  outcomes = [];
  sweeps = 0;
  latch = undefined;
  talked.mockClear();
  boot();
});
afterEach(() => { rooms.closeAll(); vi.restoreAllMocks(); });

const tick = async (): Promise<void> => { for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r)); };
const say = (message: string, more: object = {}) => adapters.turns.send(1, M, { chatId: A, mountId: M, clientMsgId: crypto.randomUUID(), message, source: "typed", ...(rooms.open(A) ? {} : { create: {} }), ...more });
const answer = async (r: Partial<ConverseResult> = {}): Promise<void> => { runs.at(-1)!.resolve({ reply: "ok", ...r }); await tick(); };
const items = (): readonly ChatItem[] => rooms.open(A)!.state.items;
const told = () => runs.filter((r) => r.req.source === "loopback").map((r) => r.req.turnId);
const saved = (): ChatItem[] => JSON.parse(getDesktopChat(file, A)!.itemsJson) as ChatItem[];
const tap = async (cardId: string, does: typeof act): Promise<void> => {
  act = does;
  expect(await adapters.cards.confirm(1, () => M, { chatId: A, mountId: M, clientMsgId: crypto.randomUUID(), cardId, do: "confirm" })).toMatchObject({ accepted: true });
  await Promise.resolve();
};
/** A chat whose delegate runs as `taskId`. */
const delegate = async (taskId = "k1"): Promise<void> => {
  say("hello");
  await answer({ proposedDelegate: PROPOSAL });
  const cardId = items().findLast((it) => it.kind === "delegate")!.id;
  await tap(cardId, async () => taskId);
};
const done = (taskId = "k1"): void => adapters.observe(M, "delegate", { taskId, type: "done", result: "fixed" });
const sprout = async (jobId = "j1"): Promise<void> => {
  say("run it");
  await answer({ sproutRun: { action: "run", routine: "nightly" } as never });
  await tap(items().findLast((it) => it.kind === "sprout")!.id, async () => ({ jobId }));
};
const end = (jobId = "j1"): SproutEnd => ({ jobId, status: "ok", text: "All good" });
const deliver = (e: SproutEnd): boolean => adapters.deliverSprout(A, e, "nightly");
const owes = (runId: string): boolean => adapters.turns.owes(A, `outcome:${runId}`);

test("an outcome goes before the messages that wait, also after a failed turn, and is told once", async () => {
  await delegate();
  say("one");
  say("two");
  done();
  done();
  await tick();
  expect(told()).toEqual([]);
  expect(adapters.turns.waiting().length).toBe(2);
  await answer();
  expect(runs.at(-1)).toMatchObject({ k: M, req: { source: "loopback", turnId: "outcome:k1", settledTask: "k1", display: "📦 Delegate finished" } });
  expect(runs.at(-1)!.req.message).toContain("fixed");
  await answer();
  expect(runs.at(-1)!.req.message).toBe("two");
  await answer({ error: "500" });
  expect(told()).toEqual(["outcome:k1"]);
});

test("a delegate another device confirmed in this Mac's chat ends in a turn that isn't this Mac's (#1977)", async () => {
  say("hello");
  await answer({ proposedDelegate: PROPOSAL });
  expect(runs.at(-1)!.origin).toBeDefined(); // the chat's last message is this Mac's
  rooms.subscribe(A, { mountId: PHONE });
  act = async () => "k1";
  const cardId = items().findLast((it) => it.kind === "delegate")!.id;
  expect(await adapters.cards.confirm(2, () => PHONE, { chatId: A, mountId: PHONE, clientMsgId: crypto.randomUUID(), cardId, do: "confirm" })).toMatchObject({ accepted: true });
  done();
  await tick();
  expect(runs.at(-1)).toMatchObject({ req: { source: "loopback", settledTask: "k1" } });
  expect(runs.at(-1)!.origin).toBeUndefined(); // so chat.ts refuses it system_control
});

test("after a failed turn messages stay unsent, an outcome still goes", async () => {
  await delegate();
  say("one");
  say("two");
  done();
  await answer({ error: "500" });
  expect(told()).toEqual(["outcome:k1"]);
  expect(rooms.peek(A)!.state.queue).toMatchObject([{ text: "two", unsent: true }]);
});

test("a run already told is never told again: past the claims kept, and in a core that restarted", async () => {
  await delegate();
  done();
  await tick();
  await answer();
  const again = (): void => adapters.effects(rooms.open(A)!, [{ type: "delegateLoopback", id: "x", taskId: "k1", outcome: "done", instruction: "fix", send: { text: "t", source: "loopback" } }]);
  for (let i = 0; i <= 1000; i++) adapters.claimLoopback(A, `other${i}`);
  again();
  await tick();
  rooms.closeAll();
  boot();
  again();
  await tick();
  expect(told()).toEqual(["outcome:k1"]);
  expect(owes("k1")).toBe(false);
});

test("a sprout that ended while Bean was closed is told when its chat opens, with no window: no memory episode, its cards and pictures kept", async () => {
  await sprout();
  rooms.closeAll();
  outcomes = [end()];
  boot();
  talked.mockClear();
  rooms.open(A);
  await tick();
  expect(runs.at(-1)).toMatchObject({ k: roomScope(A), req: { source: "loopback", turnId: "outcome:j1" } });
  expect(adapters.chatOf(roomScope(A))).toBe(A);
  await answer({ reply: "It went well", proposedNote: { title: "n", body: "b" } as never, generatedImages: [{ path: "/i/a.png", dataUrl: "data:image/png;base64,AAAA" }] });
  expect(talked.mock.calls).toEqual([[A, false]]);
  expect(saved().find((it) => it.id === "outcome:j1:reply")).toMatchObject({ agentImages: ["/i/a.png"] });
  expect(JSON.stringify(items())).not.toContain("base64");
  expect(items().at(-1)).toMatchObject({ kind: "note", state: "pending" });
  expect(told()).toHaveLength(1);
});

test("a chat that moved to Discord, or is read-only, takes no turn and stays owed; back here it is told", async () => {
  await sprout();
  rooms.open(A)!.apply({ type: "continued", step: "moved", id: "m", threadId: "th", title: "T", partial: false });
  deliver(end());
  await tick();
  expect([told(), owes("j1"), adapters.turns.waiting().length]).toEqual([[], true, 1]); 
  rooms.open(A)!.apply({ type: "continued", step: "reconnected" });
  rooms.leaseLost();
  adapters.turns.resume();
  await tick();
  expect([told(), owes("j1")]).toEqual([[], true]);
  rooms.open(A)!.readOnly = false;
  adapters.turns.resume();
  await tick();
  expect([told(), owes("j1")]).toEqual([["outcome:j1"], false]);
});

test("a chat whose thread has another owner now takes no turn and stays owed, until it is unlinked or the owner is back", async () => {
  const link = (state: string) => rooms.open(A)!.setBinding({ surface: "discord", conversationId: "th", title: "T", generation: "g", cursor: 0, delivery: { state } } as never);
  for (const [id, thaw] of [["j1", () => adapters.unlinked(M, { reason: "unlinked", title: "T", summary: "" })], ["j2", () => link("ok")]] as const) {
    await sprout(id);
    link("owner-changed");
    deliver(end(id));
    await tick();
    expect([told().includes(`outcome:${id}`), owes(id), adapters.turns.waiting().length]).toEqual([false, true, 1]);
    thaw();
    await tick();
    expect([told().includes(`outcome:${id}`), owes(id), adapters.turns.waiting().length]).toEqual([true, false, 0]);
    await answer();
  }
});

test("a stuck outcome goes with its deleted chat, so it doesn't hold an update", async () => {
  await sprout();
  rooms.open(A)!.apply({ type: "continued", step: "moved", id: "m", threadId: "th", title: "T", partial: false });
  deliver(end());
  await tick();
  expect(adapters.turns.waiting().length).toBe(1);
  deleteDesktopChat(file, A);
  rooms.deleted(A);
  expect(adapters.turns.waiting().length).toBe(0);
});

test("a deleted chat's outcome is dropped", async () => {
  await sprout();
  latch = "updating";
  deliver(end());
  deleteDesktopChat(file, A);
  rooms.deleted(A);
  await tick();
  expect([runs.length, adapters.turns.waiting().length, owes("j1"), deliver(end())]).toEqual([1, 0, false, true]);
});

test("a run stopped because its chat is over is told to nobody; the user's own Stop is", async () => {
  await delegate("k0"); // the chat, and a card for the run below
  const stops: (() => void)[] = [];
  let n = 0;
  const tasks = createDelegateTasks({
    projectAllowed: async () => true, resolveCli: () => ({ cli: "claude" }), newId: () => `k${++n}`, dir: join(file, ".."), send: (e) => adapters.observe(M, "delegate", e),
    run: () => ({ cancel: (cb: () => void) => { stops.push(cb); } }) as never,
  });
  const start = async (): Promise<string> => {
    const cardId = crypto.randomUUID();
    rooms.open(A)!.apply({ type: "delegate", step: "propose", id: cardId, proposal: PROPOSAL });
    let taskId = "";
    await tap(cardId, async () => (taskId = await tasks.start({ projectPath: "/p", prompt: "fix it", instruction: "fix", mountId: M, chatId: A })));
    await tick();
    return taskId;
  };
  const cancelled = () => items().filter((it) => it.kind === "delegate" && it.state === "cancelled").length;
  await start();
  tasks.cancelMount(M); // its window going stops nothing (#1926)
  expect(stops).toEqual([]);
  tasks.cancelChat(A);
  stops.pop()!();
  await tick();
  expect([cancelled(), told()]).toEqual([1, []]);
  tasks.cancel(await start());
  stops.pop()!();
  await tick();
  expect([cancelled(), told()]).toEqual([2, ["outcome:k2"]]);
});

test("a core update holds what waits, and it goes on when the update doesn't happen", async () => {
  await delegate();
  say("one");
  say("two");
  latch = "updating";
  done();
  await answer();
  expect(runs.at(-1)!.req.message).toBe("one");
  expect(rooms.peek(A)!.meta.queue).toEqual([expect.not.objectContaining({ unsent: true })]);
  expect(adapters.turns.waiting().length).toBe(2);
  latch = undefined;
  adapters.turns.resume();
  await tick();
  expect(told()).toEqual(["outcome:k1"]);
  await answer();
  expect(runs.at(-1)!.req.message).toBe("two");
  expect(adapters.turns.waiting().length).toBe(0);
});

test("Try again on a failed outcome turn sends it as one, on its own row", async () => {
  await delegate();
  done();
  await tick();
  await answer({ reply: "x", error: "500" });
  const row = items().at(-1)!;
  expect(say(runs.at(-1)!.req.message, { retryRowId: row.id })).toMatchObject({ state: "running" });
  expect(runs.at(-1)!.req).toMatchObject({ source: "loopback", turnId: "outcome:k1" });
  expect(items().filter((it) => it.id === "outcome:k1")).toHaveLength(1);
});

/** The core is over, and another starts: no room is open. */
const closeAndForget = (): void => { rooms.closeAll(); boot(); };

test("a run that ends with its chat closed: the room comes back, its card settles, Bean hears it once, and only then is it delivered", async () => {
  await sprout();
  outcomes = [{ jobId: "j1" }]; // it still ran when the chat was opened again
  closeAndForget();
  ran();
  await sweep();
  expect(undelivered()).toEqual(["j1"]); // the card settled; its turn isn't in yet
  await tick();
  expect(told()).toEqual(["outcome:j1"]);
  expect(undelivered()).toEqual([]);
  expect(items().find((it) => it.kind === "sprout")).toMatchObject({ state: "done", result: "Finished" });
  await answer({ reply: "went well" });
  expect(rooms.peek(A)).toBeUndefined(); // let go again
  await Promise.all([sweep(), sweep()]);
  expect(deliver(end())).toBe(true); // told twice by the host
  await tick();
  expect(told()).toHaveLength(1);
  expect(saved().at(-1)).toMatchObject({ kind: "reply", text: "went well" });
});

test("a crash after the card settled, before Bean's turn was in: told exactly once after the restart", async () => {
  await sprout();
  ran();
  latch = "updating"; // the turn can't start
  await sweep();
  await tick();
  expect(saved().find((it) => it.kind === "sprout")).toMatchObject({ state: "done", jobId: "j1" });
  expect(saved().some((it) => it.id === "outcome:j1")).toBe(false);
  latch = undefined;
  boot(); // everything in memory is gone
  await sweep();
  await tick();
  await answer();
  await sweep();
  await tick();
  expect([told(), undelivered()]).toEqual([["outcome:j1"], []]);
});

test("a busy chat's result waits for its turn, without a sweep of its own meanwhile; busy → idle delivers it once", async () => {
  await sprout();
  say("one");
  ran();
  await sweep();
  await tick();
  const was = sweeps;
  await tick();
  expect([told(), undelivered(), sweeps]).toEqual([[], ["j1"], was]);
  await answer();
  expect([told(), undelivered()]).toEqual([["outcome:j1"], []]);
  await answer();
  const after = sweeps;
  await tick();
  expect([told(), sweeps]).toEqual([["outcome:j1"], after]);
});

test("a chat that goes idle while the sweep still holds the claim: delivered by itself once the claim is released, told exactly once", async () => {
  await sprout();
  say("one");
  ran();
  const claimed = () => new DatabaseSync(file).prepare("SELECT claimed_at FROM sprout_dispatches WHERE id = 'j1'").get()!.claimed_at;
  let during: unknown;
  await deliverDispatches(file, async () => {
    const took = deliver(end());
    runs.at(-1)!.resolve({ reply: "ok" });
    for (let i = 0; i < 50 && told().length === 0; i++) await Promise.resolve(); // idle, so Bean's turn goes in: only microtasks, the claim is still held
    during = [told(), claimed()];
    return took;
  });
  expect(during).toEqual([["outcome:j1"], expect.any(String)]);
  expect([undelivered(), claimed(), sweeps]).toEqual([["j1"], null, 0]);
  await tick();
  expect([undelivered(), sweeps]).toEqual([[], 1]);
  await answer();
  await sweep();
  await tick();
  expect(told()).toEqual(["outcome:j1"]);
});

test("a turn whose row can't be saved leaves the result owed, without spinning; the save that works again delivers it", async () => {
  await sprout();
  ran();
  await sweep(); // the turn starts a tick later
  const db = new DatabaseSync(file);
  db.exec("CREATE TRIGGER no_save BEFORE UPDATE ON desktop_chats BEGIN SELECT RAISE(ABORT, 'disk full'); END");
  vi.spyOn(console, "error").mockImplementation(() => {});
  await tick();
  expect(told()).toEqual(["outcome:j1"]);
  await sweep();
  const was = sweeps;
  await tick();
  expect([undelivered(), sweeps]).toEqual([["j1"], was]);
  db.exec("DROP TRIGGER no_save");
  await answer();
  expect([told(), undelivered()]).toEqual([["outcome:j1"], []]);
});

test("a deleted or unreadable chat ends its result, said once; one moved to Discord keeps it, without being opened", async () => {
  await sprout();
  rooms.open(A)!.apply({ type: "continued", step: "moved", id: "m", threadId: "th", title: "T", partial: false });
  outcomes = [{ jobId: "j1" }];
  closeAndForget();
  ran();
  const open = vi.spyOn(rooms, "open");
  await sweep();
  await tick();
  expect([undelivered(), open.mock.calls, sweeps]).toEqual([["j1"], [], 1]);
  open.mockRestore();
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const db = new DatabaseSync(file);
  db.prepare("UPDATE desktop_chats SET items_json = '{' WHERE id = ?").run(A);
  await sweep();
  await sweep();
  expect([undelivered(), error.mock.calls.length]).toEqual([[], 1]);
  ran("j2");
  deleteDesktopChat(file, A);
  rooms.deleted(A);
  await sweep();
  await sweep();
  expect([undelivered(), error.mock.calls.length, told()]).toEqual([[], 2, []]);
});

test("an off-the-record chat has no save to wait for: its result is delivered once its turn is in", async () => {
  adapters.turns.send(1, M, { chatId: A, mountId: M, clientMsgId: crypto.randomUUID(), message: "run it", source: "typed", create: { incognito: true } });
  await answer({ sproutRun: { action: "run", routine: "nightly" } as never });
  await tap(items().findLast((it) => it.kind === "sprout")!.id, async () => ({ jobId: "j1" }));
  ran();
  await sweep();
  await tick();
  expect([told(), undelivered(), getDesktopChat(file, A)]).toEqual([["outcome:j1"], [], undefined]);
});

test("the host counts each message that waits as busy, without its chat's title", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bean-loopback-host-"));
  const quit: (() => void)[] = [];
  const host = await createHost({
    dir, builtinDir: dir, push: vi.fn(), onJobs: vi.fn(), notification: { name: "notification", available: () => false, send: vi.fn() },
    isChatClient: (id) => id === 1, onQuit: (fn) => quit.push(fn), bots: { root: dir, onEvent: vi.fn(), onSynced: vi.fn() },
  });
  host.handlers.chat.attach(1, M);
  const send = (message: string, create?: object) => host.handlers.rooms!.send(1, { chatId: A, mountId: M, clientMsgId: crypto.randomUUID(), message, source: "typed", ...(create ? { create } : {}) });
  send("secret plan", {});
  send("two");
  send("three");
  const busy = host.coreUpdate.busy();
  expect(busy.filter((b) => b.kind === "message").map(busyLabel)).toEqual(["message waiting for Bean", "message waiting for Bean"]);
  expect(JSON.stringify(busy)).not.toContain("secret");
  await vi.waitFor(() => expect(host.coreUpdate.busy()).toEqual([])); // no API key: the turn fails, so the rest is unsent
  for (const fn of quit) fn();
});
