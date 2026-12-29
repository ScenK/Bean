import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createCoordinationCards, definitionSnapshot, deleteDesktopChat, destinationLabel, inheritRoutineFields, listDestinations, matchDestination, recordDestination, getDesktopChat, groupDesktopChats, listDesktopChats, listPendingHomePosts, renameDesktopChat, renameDesktopChatGroup,
  saveDesktopChat, saveDesktopChatDraining, starDesktopChat, type ChatRequest, type ConverseResult, type ProposedRoutine, type Routine,
} from "@bean/core";
import { createAttachments, DISCONNECT_GRACE_MS, HEARTBEAT_TIMEOUT_MS, type AttachmentMessage } from "../src/attachments.js";
import { buildChatThreadHandlers, HOME_TARGET } from "../src/chat.js";
import { createChatSessions, HANDOVER_MS, type KeepReason } from "../src/chat-sessions.js";
import { buildSendHandlers } from "../src/destinations.js";
import { buildRoutineDraftHandlers } from "../src/routine-drafts.js";
import { argsOk, type ShellFeature } from "../src/contract.js";
import { REMOTE_OPS } from "../src/remote.js";

const SHELL = "5a000000-0000-4000-8000-00000000000a";
const MAC = 1; // the in-process chat window
const mount = (n: number): string => `a0000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const [M1, M2, P1, P2] = [mount(1), mount(2), mount(3), mount(4)];
const CHAT = "c0000000-0000-4000-8000-000000000001";

/** One chat, a Mac window and a phone: real sessions, attachments and threads over a real bean.db, wired as createHost does. */
function setup(features: ShellFeature[] = ["handover"]) {
  const dbFile = join(mkdtempSync(join(tmpdir(), "bean-handover-")), "bean.db");
  const running = new Set<string>(); // mounts with a delegate or a working agent
  const macAsks: string[] = [];
  const phone: { msgs: AttachmentMessage[]; asks: string[] } = { msgs: [], asks: [] };
  let turn = async (_signal: AbortSignal): Promise<ConverseResult> => ({ reply: "ok" });
  const memory = { release: vi.fn(), noteTurn: vi.fn(() => false), isIncognito: vi.fn(() => false), setIncognito: vi.fn(), rememberOnClose: vi.fn(async () => []) };
  const threads = buildChatThreadHandlers({
    dbFile, saveDesktopChat, getDesktopChat, deleteDesktopChat, starDesktopChat, renameDesktopChat, groupDesktopChats,
    renameDesktopChatGroup, listDesktopChats, listPendingHomePosts: (f) => listPendingHomePosts(f), saveDesktopChatDraining,
  });
  // The real claim stores behind the send, sprout-draft and signal cards.
  const [sent, savedSprouts] = [vi.fn(async () => {}), vi.fn(async () => "saved" as const)];
  let n = 0;
  const newId = (): string => `claim${++n}`;
  recordDestination(dbFile, { surface: "discord", conversationId: "c1", kind: "dm", platformName: "Family" });
  const sends = buildSendHandlers({ dbFile, listDestinations: (f) => listDestinations(f), destinationLabel, matchDestination, enqueue: sent, newId });
  const routineDrafts = buildRoutineDraftHandlers({
    loadRoutines: async () => [], unreadable: async () => [], save: savedSprouts, enableWatch: vi.fn(), cliModels: () => [], destinations: () => [], newId,
  });
  const coordination = createCoordinationCards({ dbFile, stateFile: join(dbFile, "..", ".state.json"), routines: async () => [], newId });
  const delegateTasks = { start: vi.fn(async () => "t"), cancelMount: vi.fn(), hasMount: (id: string) => running.has(id) };
  const attachments = createAttachments({
    holder: (id) => sessions.holder(id), ofClient: (c) => sessions.ofClient(c), abortTurn: (id) => sessions.abortTurn(id),
    expire: (c) => sessions.expireClient(c), release: (c) => sessions.releaseClient(c),
    working: (c) => sessions.ofClient(c).some((id) => running.has(id)),
  });
  const push = attachments.push((id, kind) => { if (kind === "handover") macAsks.push(id); });
  const sessions = createChatSessions({
    isChatClient: (c) => c === MAC || attachments.isClient(c),
    chat: ((_r: ChatRequest, _c: number, _k: string, signal: AbortSignal) => turn(signal)) as never,
    memory: memory as never, threads, delegateTasks, liveTasks: { stopMount: vi.fn() } as never, push, sends, routineDrafts, coordination,
    handover: {
      link: (c) => (attachments.isClient(c) ? attachments.handover(c) : "ask"),
      device: (c) => (attachments.isClient(c) ? "phone" : "mac"),
      working: (k) => running.has(k) || sessions.hasBeanTurn(k),
      unconfirmed: attachments.unconfirmed,
    },
  });
  const connect = (acks: Record<string, number> = {}): number => {
    const a = attachments.attach(SHELL, (m) => {
      phone.msgs.push(m);
      if (m.type === "push" && m.kind === "handover") phone.asks.push(m.mountId);
    }, { features });
    if (!a.ok) throw new Error("busy");
    attachments.resume(a.generation, acks);
    generation = a.generation;
    return a.clientId;
  };
  let generation = 0;
  const PHONE = connect();
  const open = (c: number, m: string, target: string, lookOnly?: boolean) => {
    sessions.attach(c, m);
    return sessions.threadTake(c, m, target, lookOnly);
  };
  const save = (c: number, m: string, id: string, text: string) =>
    sessions.threadSave(c, m, { id, title: "Trip", items: [{ kind: "user", text }], turns: [] } as never);
  return {
    sent, savedSprouts, sends, routineDrafts, coordination,
    dbFile, running, macAsks, phone, memory, threads, delegateTasks, attachments, sessions, push, PHONE, connect, open, save,
    beat: (acks: Record<string, number> = {}) => attachments.heartbeat(generation, acks),
    drop: () => vi.advanceTimersByTime(HEARTBEAT_TIMEOUT_MS),
    setTurn: (fn: typeof turn) => { turn = fn; },
  };
}

const heldAs = (by: "mac" | "phone", why: KeepReason) => ({ held: { by, why } });

describe("one chat, two devices", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it.each([["Home", HOME_TARGET], ["a saved chat", CHAT]])("an idle %s moves from the Mac to the phone and back, with what was said", async (_name, target) => {
    const t = setup();
    if (target === CHAT) saveDesktopChat(t.dbFile, { id: CHAT, title: "Trip", itemsJson: "[]", noteSlug: null } as never);
    const first = await t.open(MAC, M1, target);
    const id = (first as { id: string }).id;

    const phone = t.open(t.PHONE, P1, target);
    expect(t.macAsks).toEqual([M1]);
    t.save(MAC, M1, id, "from the Mac"); // the window saves, then lets go
    expect(t.sessions.yield(MAC, M1)).toBe(true);
    expect(await phone).toMatchObject({ id, items: [{ text: "from the Mac" }] });
    expect(t.threads.holderOfTarget(target)).toBe(P1);
    expect(() => t.save(MAC, M1, id, "too late")).toThrow(); // only the holder writes

    const back = t.open(MAC, M2, target);
    expect(t.phone.asks).toEqual([P1]);
    t.save(t.PHONE, P1, id, "from the phone");
    expect(t.sessions.yield(t.PHONE, P1)).toBe(true);
    expect(await back).toMatchObject({ id, items: [{ text: "from the phone" }] });
    expect(t.threads.holderOfTarget(target)).toBe(M2);
  });

  it.each(["working", "draft", "card"] as const)("a chat that says %s stays, and the other device gets why and the last saved transcript", async (why) => {
    const t = setup();
    const { id } = await t.open(MAC, M1, HOME_TARGET) as { id: string };
    t.save(MAC, M1, id, "saved so far");
    const phone = t.open(t.PHONE, P1, HOME_TARGET);
    expect(t.sessions.yield(MAC, M1, why)).toBe(false);
    expect(await phone).toMatchObject({ ...heldAs("mac", why), thread: { id, home: true, items: [{ text: "saved so far" }] } });
    expect(t.threads.holderOfTarget(HOME_TARGET)).toBe(M1);
    expect(t.threads.pinnedOf(P1)).toBeUndefined(); // looking pins nothing
    // Asked again once it's idle, it moves.
    const again = t.sessions.threadTake(t.PHONE, P1, HOME_TARGET);
    t.sessions.yield(MAC, M1);
    expect(await again).toMatchObject({ id });
  });

  it("lookOnly never asks: the device that just lost a chat doesn't pull it back", async () => {
    const t = setup();
    await t.open(t.PHONE, P1, HOME_TARGET);
    expect(await t.open(MAC, M1, HOME_TARGET, true)).toMatchObject(heldAs("phone", "open"));
    t.running.add(P1);
    expect(await t.open(MAC, M2, HOME_TARGET, true)).toMatchObject(heldAs("phone", "working"));
    expect(t.phone.asks).toEqual([]);
  });

  it("a disconnected phone's idle chat is free at once, with its close catch-up; with work running it stays", async () => {
    const t = setup();
    await t.open(t.PHONE, P1, HOME_TARGET);
    await t.sessions.chat(t.PHONE, P1, { history: [], message: "I live in Camas", source: "typed", turnId: "u1" });
    t.running.add(P1);
    t.drop();
    expect(await t.open(MAC, M1, HOME_TARGET)).toMatchObject(heldAs("phone", "working"));
    expect(t.delegateTasks.cancelMount).not.toHaveBeenCalled();

    t.running.clear();
    expect(await t.sessions.threadTake(MAC, M1, HOME_TARGET)).toHaveProperty("home");
    expect(t.memory.rememberOnClose).toHaveBeenCalledTimes(1);
    // Back again, the phone finds its chat gone rather than two writers.
    const phone = t.connect();
    expect(() => t.sessions.yield(phone, P1, "open")).toThrow(/unknown chat session/);
    vi.advanceTimersByTime(DISCONNECT_GRACE_MS);
    expect(t.threads.holderOfTarget(HOME_TARGET)).toBe(M1);
  });

  it("an agent's answer the phone never confirmed isn't dropped with the chat", async () => {
    const t = setup();
    await t.open(t.PHONE, P1, HOME_TARGET);
    t.push(P1, "delegate", { taskId: "t1", type: "output", line: "just a line" });
    t.push(P1, "delegate", { taskId: "t1", type: "done", result: "fixed" });
    t.drop();
    expect(await t.open(MAC, M1, HOME_TARGET)).toMatchObject(heldAs("phone", "unsaved"));
    t.connect({ [P1]: 2 }); // it came back, showed and saved it
    t.drop();
    expect(await t.sessions.threadTake(MAC, M1, HOME_TARGET)).toHaveProperty("home");
  });

  it("a phone locked but still counted as connected: no answer in 5 s frees an idle chat; a window that doesn't answer keeps its own", async () => {
    const t = setup();
    await t.open(t.PHONE, P1, HOME_TARGET);
    const taking = t.open(MAC, M1, HOME_TARGET);
    await vi.advanceTimersByTimeAsync(HANDOVER_MS);
    expect(await taking).toHaveProperty("home");
    expect(t.sessions.holder(P1)).toBeUndefined();

    const phone = t.open(t.PHONE, P2, HOME_TARGET);
    await vi.advanceTimersByTimeAsync(HANDOVER_MS);
    expect(await phone).toMatchObject(heldAs("mac", "open"));
    expect(t.sessions.yield(MAC, M1)).toBe(false); // too late: the chat is still the window's
    expect(t.threads.holderOfTarget(HOME_TARGET)).toBe(M1);
  });

  it("an ask isn't replayed to a phone that comes back", async () => {
    const t = setup();
    await t.open(t.PHONE, P1, HOME_TARGET);
    void t.open(MAC, M1, HOME_TARGET, false);
    t.sessions.yield(t.PHONE, P1, "draft");
    t.phone.asks.length = 0;
    t.drop();
    t.connect();
    expect(t.phone.asks).toEqual([]);
  });

  it("two devices asking at the same moment end with one holder, and the other is told who", async () => {
    const t = setup();
    // The Mac's old window chat holds it; a second one there and the phone both open it.
    await t.open(MAC, M1, HOME_TARGET);
    const phone = t.open(t.PHONE, P1, HOME_TARGET);
    const again = t.open(t.PHONE, P2, HOME_TARGET);
    expect(t.macAsks).toEqual([M1]); // asked once
    t.sessions.yield(MAC, M1);
    const [a, b] = await Promise.allSettled([phone, again]);
    expect(a).toMatchObject({ status: "fulfilled", value: { home: {} } });
    expect(b.status).toBe("rejected"); // the same device: today's "already open"
    expect(t.threads.holderOfTarget(HOME_TARGET)).toBe(P1);

    // The phone lets it go to the Mac and opens it again before the Mac has it.
    const mac = t.open(MAC, M2, HOME_TARGET);
    t.sessions.yield(t.PHONE, P1);
    const race = t.sessions.threadTake(t.PHONE, P2, HOME_TARGET);
    expect(await race).toHaveProperty("home");
    expect(await mac).toMatchObject(heldAs("phone", "open"));
    expect(t.threads.holderOfTarget(HOME_TARGET)).toBe(P2);
  });

  it("an app without the feature keeps today's answer, connected or not", async () => {
    const t = setup(["noteLink"]);
    await t.open(t.PHONE, P1, HOME_TARGET);
    await expect(t.open(MAC, M1, HOME_TARGET)).rejects.toThrow("that chat is already open");
    t.drop();
    await expect(t.sessions.threadTake(MAC, M1, HOME_TARGET)).rejects.toThrow("that chat is already open");
    expect(t.phone.asks).toEqual([]);
    expect(t.threads.holderOfTarget(HOME_TARGET)).toBe(P1);
  });

  describe("cards waiting for an answer go with the chat", () => {
    const routine = { name: "album", enabled: true, cron: "0 9 * * *", steps: [{ kind: "chat", id: "a", instruction: "Is it out?" }], sinks: {} } as unknown as Routine;
    const handOver = async (t: ReturnType<typeof setup>, cards: string[]) => {
      const phone = t.open(t.PHONE, P1, HOME_TARGET);
      expect(t.sessions.yield(MAC, M1, cards)).toBe(true);
      return phone;
    };

    it("send, sprout draft and signal: only the new holder's tap counts, and only the first", async () => {
      const t = setup();
      await t.open(MAC, M1, HOME_TARGET);
      const send = t.sends.propose("Family", "Dinner at 7", M1);
      const draft = await t.routineDrafts.propose({ updating: false, ...inheritRoutineFields(undefined, routine), prior: definitionSnapshot("album", []) } as ProposedRoutine, M1);
      const signal = await t.coordination.propose({ kind: "signal", action: "set", key: "deploy", value: "green", ttlMinutes: null }, M1);
      if (!("card" in signal)) throw new Error(signal.problem);
      expect(await handOver(t, ["i1", "i2", "i3"])).toMatchObject({ cards: ["i1", "i2", "i3"] });

      const answer = {
        send: (c: number, m: string) => t.sessions.sendToDestination(c, m, send.id, send.pick),
        draft: (c: number, m: string) => t.sessions.routineDraftSave(c, m, draft.id),
        signal: (c: number, m: string) => t.sessions.coordinationAnswer(c, m, "signal", signal.card.id),
      };
      for (const tap of Object.values(answer)) {
        // The old holder's late tap, two on the new one at once, then the old holder on a fresh mount.
        await expect((async () => tap(MAC, M1))()).rejects.toThrow("unknown chat session");
        await Promise.all([tap(t.PHONE, P1), tap(t.PHONE, P1)]);
        t.sessions.attach(MAC, M2);
        await tap(MAC, M2);
      }
      expect(t.sent).toHaveBeenCalledTimes(1);
      expect(t.savedSprouts).toHaveBeenCalledTimes(1);
      expect(await answer.signal(t.PHONE, P1)).toHaveProperty("problem"); // used up
    });

    it("a card answered before the move isn't open again after it", async () => {
      const t = setup();
      await t.open(MAC, M1, HOME_TARGET);
      const send = t.sends.propose("Family", "Dinner at 7", M1);
      await t.sessions.sendToDestination(MAC, M1, send.id, send.pick);
      await handOver(t, []);
      expect(await t.sessions.sendToDestination(t.PHONE, P1, send.id, send.pick)).toMatchObject({ ok: false });
      expect(t.sent).toHaveBeenCalledTimes(1);
    });

    it("cards run by their chat (delegate, plan, sprout, todo, offer, run here): the old mount starts nothing more", async () => {
      const t = setup();
      await t.open(MAC, M1, HOME_TARGET);
      await handOver(t, ["i1"]);
      const { sessions: s } = t;
      for (const tap of [
        () => s.delegateStart(MAC, M1, { projectPath: "/p", prompt: "x", instruction: "x" } as never),
        () => s.planStart(MAC, M1, {}), () => s.sproutRun(MAC, M1, "album", CHAT), () => s.todoDispatch(MAC, M1, "album", "x", "run", CHAT),
        () => s.chat(MAC, M1, { history: [], message: "run it", source: "skill", turnId: "t" }),
      ]) await expect((async () => tap())()).rejects.toThrow("unknown chat session");
      expect(s.liveStart(MAC, M1, {})).toHaveProperty("error");
      expect(t.delegateTasks.start).not.toHaveBeenCalled();
      await s.delegateStart(t.PHONE, P1, { projectPath: "/p", prompt: "x", instruction: "x" } as never);
      expect(t.delegateTasks.start).toHaveBeenCalledTimes(1);
    });

    it("a card tapped just before keeps the chat: the core sees its work", async () => {
      const t = setup();
      await t.open(MAC, M1, HOME_TARGET);
      const phone = t.open(t.PHONE, P1, HOME_TARGET);
      t.running.add(M1);
      expect(t.sessions.yield(MAC, M1, ["i1"])).toBe(false);
      expect(await phone).toMatchObject(heldAs("mac", "working"));
    });

    it("the opener left meanwhile: the chat and its cards stay", async () => {
      const t = setup();
      await t.open(MAC, M1, HOME_TARGET);
      const send = t.sends.propose("Family", "Dinner at 7", M1);
      const phone = t.open(t.PHONE, P1, HOME_TARGET);
      t.sessions.release(t.PHONE, P1);
      expect(t.sessions.yield(MAC, M1, ["i1"])).toBe(false);
      await expect(phone).rejects.toThrow("unknown chat session");
      expect(await t.sessions.sendToDestination(MAC, M1, send.id, send.pick)).toMatchObject({ ok: true });
    });

    it("reopened from disk, or freed because its phone is gone, a chat brings no open cards", async () => {
      const t = setup();
      await t.open(MAC, M1, HOME_TARGET);
      const send = t.sends.propose("Family", "Dinner at 7", M1);
      t.sessions.release(MAC, M1);
      expect(await t.open(t.PHONE, P1, HOME_TARGET)).not.toHaveProperty("cards");
      expect(await t.sessions.sendToDestination(t.PHONE, P1, send.id, send.pick)).toMatchObject({ ok: false });
      t.drop();
      expect(await t.open(MAC, M2, HOME_TARGET)).not.toHaveProperty("cards");
    });
  });

  it("over the wire only known reasons pass", () => {
    expect(argsOk(REMOTE_OPS.chatThreadTake!.args, [HOME_TARGET, P1, true])).toBe(true);
    expect(argsOk(REMOTE_OPS.chatThreadTake!.args, [HOME_TARGET, P1, "yes"])).toBe(false);
    expect(argsOk(REMOTE_OPS.chatYield!.args, [P1])).toBe(true);
    expect(argsOk(REMOTE_OPS.chatYield!.args, [P1, "draft"])).toBe(true);
    expect(argsOk(REMOTE_OPS.chatYield!.args, [P1, "whatever"])).toBe(false);
    expect(argsOk(REMOTE_OPS.chatYield!.args, [P1, ["i1"]])).toBe(true);
    expect(argsOk(REMOTE_OPS.chatYield!.args, [P1, [1]])).toBe(false);
  });
});
