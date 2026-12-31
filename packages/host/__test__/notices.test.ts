import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { addTodo, appendRunRecord, closeDispatch, HOME_THREAD_ID, interruptOpenDispatches, NOTHING_NEW, openDispatch, updateTodoStatus, type ChatItem, type ConverseResult, type PlanUpdate, type RunRecord } from "@bean/core";
import { createAttachments } from "../src/attachments.js";
import { createNotices, cutKey, jobNews, missedKey, preview, runKey, type JobNews, type Notices, type NoticesDeps } from "../src/notices.js";
import { createPhonePush, type Phone } from "../src/phones.js";
import { fakeApple, writeKey } from "./apple.js";

// Who is told what (#1979): the real policy over the real attention, with phones that keep what they get.
const CHAT = "c0000000-0000-4000-8000-000000000001";
const OTHER = "c0000000-0000-4000-8000-000000000002";
const RUN = "c0000000-0000-4000-8000-000000000003";
const [A, B, LAPTOP] = ["key:a0000000-0000-4000-8000-00000000000a", "key:b0000000-0000-4000-8000-00000000000b", "5c000000-0000-4000-8000-00000000000c"] as const;
const MAC = "d0000000-0000-4000-8000-00000000000d";

interface Sent { to: string; payload: { aps: { alert: Record<string, string>; sound: string }; mac: string; open: object }; still: () => boolean }
let out: Sent[]; // every push made up, whether or not it still goes
let phones: Phone[];
let chats: Map<string, { title: string; items?: ChatItem[] }>;
let privateOf: Map<string, string>;
let runs: Map<string, JobNews>;
let rows: NoticesDeps["job"] | undefined;
let view: ReturnType<typeof createAttachments>;
let notices: Notices;
let clock: number;

const phone = (shellId: string): Phone => ({ shellId, device: "ios", token: "ab", mac: MAC, version: `v-${shellId}`, ownerRole: "desktop", at: 0 }) as unknown as Phone;
/** The phones whose push goes out as things are now. */
const told = (): string[] => out.filter((s) => s.still()).map((s) => (s.to === A ? "A" : "B"));
const body = (): string | undefined => out.at(-1)?.payload.aps.alert.body;
/** `shell` in the foreground on `at`. */
const looks = (shell: string, at: object, idleS = 0): void => {
  const keyId = shell.startsWith("key:") ? shell.slice(4) : undefined;
  const r = view.attach(keyId ?? shell, () => {}, keyId === undefined ? {} : { keyId });
  if (!r.ok) throw new Error(r.message);
  view.heartbeat(r.generation, {}, { foreground: true, idleS, ...at });
};
const macLooks = (at: object, more: object = {}): void => view.localAttention({ foreground: true, idleS: 0, ...at, ...more });
const reply = (text: string, id = "r1"): ChatItem => ({ kind: "reply", id, text }) as ChatItem;
const card = (state = "pending", id = "k1"): ChatItem => ({ kind: "delegate", id, state, tail: [], proposal: { cli: "claude", prompt: "secret prompt", projectPath: "/p" } }) as unknown as ChatItem;
let n = 0;
const over = (text: string, more: { chatId?: string; added?: ChatItem[]; res?: Partial<ConverseResult>; outcomeOf?: string; op?: string } = {}): void => {
  const added = more.added ?? [reply(text)];
  const chat = chats.get(more.chatId ?? CHAT);
  if (chat) chat.items = [...(chat.items ?? []), ...added];
  notices.turnOver(more.chatId ?? CHAT, { op: more.op ?? `op${++n}`, rowId: `outcome:${more.outcomeOf}`, added, res: { reply: text, ...more.res }, ...(more.outcomeOf ? { outcomeOf: more.outcomeOf } : {}) });
};
/** A run's outcome turn, and what it looks up. */
const ended = async (outcomeOf: string): Promise<void> => { over("secret output", { outcomeOf, added: [reply("secret output", outcomeOf)] }); await vi.advanceTimersByTimeAsync(0); };
const post = (postId = "p1", runId?: string): void => notices.homePosted({ postId, kind: "reminder", title: "Bean", preview: "stretch", ...(runId ? { runId } : {}) });
const digest = (runId?: string, todoIds: string[] = []): void => notices.digest({ sprout: "brief", at: "2026-12-30T09:00:00Z", digest: "the news", todoIds, ...(runId ? { runId } : {}) });
const plan = (over: Partial<PlanUpdate> = {}): PlanUpdate => ({
  planId: "x", generation: 1, state: "checkpoint", stepIndex: 0, cause: "system", steps: [{ id: "impl", status: "running", rounds: 0 }], ...over,
}) as PlanUpdate;
const planCard = (run: PlanUpdate): ChatItem => ({ kind: "plan", id: "pc", state: "started", planId: "x", plan: { projectPath: "/p", steps: [{ id: "impl" }] }, run }) as unknown as ChatItem;

beforeEach(() => {
  vi.useFakeTimers();
  rows = undefined;
  [out, phones, runs, clock] = [[], [phone(A), phone(B)], new Map(), 1_800_000_000_000];
  chats = new Map([[CHAT, { title: "Trip", items: [] }], [OTHER, { title: "Work", items: [] }], [HOME_THREAD_ID, { title: "Bean", items: [] }]]);
  privateOf = new Map();
  view = createAttachments({
    holder: () => undefined, clientOf: () => undefined, ofClient: () => [], expire: () => {}, release: () => {},
    mayView: (shell, chat) => !privateOf.has(chat) || privateOf.get(chat) === shell,
  });
  notices = createNotices({
    phones: { reachable: () => phones, tell: async (p, payload, still) => { out.push({ to: p.shellId, payload: payload as Sent["payload"], still }); } },
    view, privateOwner: (id) => privateOf.get(id), chat: (id) => chats.get(id), job: async (id, wasQuiet) => rows?.(id, wasQuiet) ?? runs.get(id), now: () => clock,
  });
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("who hears of a chat", () => {
  test.each<[string, () => void, string[]]>([
    ["nobody looks", () => {}, ["A", "B"]],
    ["the Mac shows it", () => macLooks({ activeChatId: CHAT }), []],
    ["the Mac shows another chat", () => macLooks({ activeChatId: OTHER }), ["A", "B"]],
    ["the Mac shows it, 119 s idle", () => macLooks({ activeChatId: CHAT }, { idleS: 119 }), []],
    ["the Mac shows it, 120 s idle", () => macLooks({ activeChatId: CHAT }, { idleS: 120 }), ["A", "B"]],
    ["the Mac is locked", () => macLooks({ activeChatId: CHAT }, { foreground: false }), ["A", "B"]],
    ["another computer shows it", () => looks(LAPTOP, { activeChatId: CHAT }), []],
    ["phone A shows it", () => looks(A, { activeChatId: CHAT }), []],
    ["phone A shows Home", () => looks(A, { activeChatId: HOME_THREAD_ID }), ["A", "B"]],
    ["the Mac showed it 30 s ago", () => { macLooks({ activeChatId: CHAT }); vi.advanceTimersByTime(30_000); }, ["A", "B"]],
  ])("%s", (_n, look, who) => {
    look();
    over("ok");
    expect(told()).toEqual(who);
  });
});

test("Home news is each phone's own: only the one that shows Home, or that very report, is left out", () => {
  macLooks({ activeChatId: HOME_THREAD_ID }); // the Mac never counts
  looks(A, { activeChatId: HOME_THREAD_ID });
  post();
  expect(told()).toEqual(["B"]);
  out = [];
  digest(RUN);
  expect(told()).toEqual(["A", "B"]);
  looks(A, { activeReportId: RUN });
  expect(told()).toEqual(["B"]); // asked as it goes out
  looks(A, { activeReportId: OTHER });
  expect(told()).toEqual(["A", "B"]);
  expect(out[0]!.payload).toEqual({ aps: { alert: { title: "Sprout: brief", body: "the news" }, sound: "default" }, mac: MAC, open: { kind: "report", id: RUN } });
});

test("a reply in Home opens Home at it", () => {
  over("hi", { chatId: HOME_THREAD_ID });
  expect(out[0]!.payload).toMatchObject({ aps: { alert: { title: "Bean", body: "hi" } }, open: { kind: "home", itemId: "r1" } });
});

test("an off-the-record chat tells its own phone alone, with no word or id of it", () => {
  privateOf.set(CHAT, A);
  chats.set(CHAT, { title: "secret title", items: [] });
  over("secret reply");
  over("secret", { added: [reply("secret", "r2"), card()] });
  notices.agentWaits(CHAT, "claude", "s1:1");
  chats.get(CHAT)!.items!.push(planCard(plan()));
  notices.plan(CHAT, plan());
  expect(told()).toEqual(["A", "A", "A", "A"]);
  const alert = (key: string) => ({ aps: { alert: { "loc-key": key }, sound: "default" }, mac: MAC, open: { kind: "chat" } });
  expect(out.map((s) => s.payload)).toEqual([alert("BEAN_PRIVATE_FINISHED"), alert("BEAN_PRIVATE_NEED_YOU"), alert("BEAN_PRIVATE_NEED_YOU"), alert("BEAN_PRIVATE_NEED_YOU")]);
  looks(A, { activeChatId: CHAT });
  expect(told()).toEqual([]);
  out = [];
  privateOf.set(CHAT, "local"); // the Mac's own: no phone at all
  over("secret");
  expect(out).toEqual([]);
});

describe("asked again as it goes out", () => {
  test("the chat was deleted, or went off the record", () => {
    over("ok");
    privateOf.set(CHAT, A);
    expect(told()).toEqual([]);
    privateOf.clear();
    expect(told()).toEqual(["A", "B"]);
    chats.delete(CHAT);
    expect(told()).toEqual([]);
  });

  test("the card was answered", () => {
    over("Shall I?", { added: [reply("Shall I?"), card()] });
    expect(told()).toEqual(["A", "B"]);
    chats.get(CHAT)!.items = [reply("Shall I?"), card("started")];
    expect(told()).toEqual([]);
  });

  test("the plan went on; a finished one needs nothing more", () => {
    chats.get(CHAT)!.items = [planCard(plan())];
    notices.plan(CHAT, plan());
    expect(told()).toEqual(["A", "B"]);
    chats.get(CHAT)!.items = [planCard(plan({ state: "running", generation: 2 }))];
    expect(told()).toEqual([]);
    out = [];
    notices.plan(CHAT, plan({ state: "done", stepIndex: null }));
    expect([body(), told()]).toEqual(["Plan finished · 1 step", ["A", "B"]]);
  });

  test.each(["switch off", "registered anew"])("the phones: %s while others are on their way", async (how) => {
    vi.useRealTimers();
    const apple = await fakeApple();
    const dir = mkdtempSync(join(tmpdir(), "bean-notices-"));
    let on = true;
    writeKey(join(dir, "apns.json"));
    const push = createPhonePush({ dir, role: "desktop", allowed: () => on, apns: { origin: apple.origin } });
    const who = { shellId: A, device: "ios" as const };
    push.register(who, { token: "ab".repeat(32), mac: MAC });
    const real = createNotices({ phones: push, view, privateOwner: () => undefined, chat: (id) => chats.get(id), job: async () => undefined });
    const held: (() => void)[] = [];
    apple.answer = (s) => { held.push(() => { s.respond({ ":status": 200 }); s.end(); }); };
    try {
      for (let i = 0; i < 11; i++) real.homePosted({ postId: `p${i}`, kind: "reminder", title: "Bean", preview: `n${i}` });
      await vi.waitFor(() => expect(held).toHaveLength(10)); // the eleventh waits for one of them
      if (how === "switch off") on = false; else push.register(who, { token: "cd".repeat(32), mac: MAC });
      for (const go of held) go();
      await new Promise((r) => setTimeout(r, 100));
      expect(apple.got.map((g) => (JSON.parse(g.body) as Sent["payload"]).aps.alert.body).sort()).toEqual(Array.from({ length: 10 }, (_, i) => `n${i}`).sort());
    } finally { apple.close(); }
  });
});

describe("each thing once", () => {
  test("a run's report, its Home post, its cut-off notice and the chat that asked for it are one", async () => {
    digest(RUN);
    post("p1", RUN);
    notices.owner([runKey(RUN)], "Bean", "cut off");
    runs.set("job", { keys: [runKey(RUN)], failed: false });
    await ended("job");
    expect(out.map((s) => s.to)).toEqual([A, B]);
    notices.owner([runKey(RUN), runKey("another")], "Bean", "cut off"); // one of them is new
    expect(out).toHaveLength(4);
  });

  describe("a sprout a chat asked for, by its saved rows", () => {
    let db: string;
    let states: string;
    let looked: Promise<unknown>;
    beforeEach(() => {
      const dir = mkdtempSync(join(tmpdir(), "bean-notices-"));
      [db, states] = [join(dir, "bean.db"), join(dir, "state.json")];
      rows = (id, wasQuiet) => (looked = jobNews(db, states, id, wasQuiet));
    });
    const saved = (...quiet: string[]): void => writeFileSync(states, JSON.stringify({ brief: { history: quiet.map((id) => ({ id, status: "ok", quiet: "nothing", steps: [] })) } }));
    const tell = async (job: string): Promise<void> => {
      await ended(job);
      await looked; // the state file is really read
      await vi.advanceTimersByTimeAsync(0);
    };
    /** A task a chat asked for, done by `runId`. */
    const task = async (text: string, runId: string, summary = "did it"): Promise<{ id: string; job: string }> => {
      const { id } = await addTodo(db, "brief", text);
      const job = openDispatch(db, { surface: "desktop", conversation: CHAT, routine: "brief", todoId: id });
      await updateTodoStatus(db, id, "done", summary, undefined, { runId });
      return { id, job };
    };

    test("a task is told once, by the report or the chat, whichever is first; two chats' tasks of one run are two", async () => {
      const a = await task("a", RUN);
      digest(RUN, [a.id]);
      await tell(a.job);
      expect(out.map((s) => s.payload.aps.alert.body)).toEqual(["the news", "the news"]);
      out = [];
      const b = await task("b", "run-2");
      await tell(b.job);
      digest("run-2", [b.id]);
      expect(out.map((s) => s.payload.aps.alert.body)).toEqual(["An agent finished", "An agent finished"]);
      out = [];
      const [c, d] = [await task("c", "run-3"), await task("d", "run-3")]; // no notify sink: no report
      await tell(c.job);
      await tell(d.job);
      expect(out).toHaveLength(4);
    });

    test("one with nothing new says nothing: a run, a task, and a quiet task beside one with news", async () => {
      saved("q1");
      const job = openDispatch(db, { surface: "desktop", conversation: CHAT, routine: "brief" });
      closeDispatch(db, job, { status: "ok", runIds: ["q1"] });
      await tell(job);
      await tell((await task("a", "q1")).job); // an answer a quiet run took
      const [quiet, news] = [await task("b", "mixed", `${NOTHING_NEW}same as before`), await task("c", "mixed")];
      await tell(quiet.job);
      expect(out).toEqual([]);
      await tell(news.job);
      expect(out).toHaveLength(2);
      const two = openDispatch(db, { surface: "desktop", conversation: CHAT, routine: "brief" });
      closeDispatch(db, two, { status: "ok", runIds: ["q1", "told"] });
      digest("told");
      out = [];
      await tell(two); // its only news was the report
      expect(out).toEqual([]);
    });

    test("a drain of more quiet runs than a sprout's history keeps says nothing, and one with news among them still does", async () => {
      const ids = Array.from({ length: 21 }, (_, i) => `q${i}`);
      let history: { history: RunRecord[] } | undefined;
      for (const id of ids) {
        history = appendRunRecord(history, { id, startedAt: "x", finishedAt: "x", status: "ok", digest: "", steps: [], quiet: "nothing" });
        notices.quiet(id);
      }
      expect(history!.history).toHaveLength(20);
      writeFileSync(states, JSON.stringify({ brief: history }));
      const drain = (...runIds: string[]): string => {
        const job = openDispatch(db, { surface: "desktop", conversation: CHAT, routine: "brief" });
        closeDispatch(db, job, { status: "ok", runIds });
        return job;
      };
      await tell(drain(...ids));
      expect(out).toEqual([]);
      await tell(drain(...ids, "news"));
      expect(out).toHaveLength(2);
    });

    test("one cut off when Bean stopped is told by the notice of it", async () => {
      const job = openDispatch(db, { surface: "desktop", conversation: CHAT, routine: "brief" });
      interruptOpenDispatches(db);
      notices.owner([runKey(RUN), cutKey("brief")], "Bean", "cut off");
      await tell(job);
      expect(out).toHaveLength(2);
      expect(await jobNews(db, states, "a delegate's", () => false)).toBeUndefined();
    });
  });

  test("what has no run: a post, an hour of a sprout's alarm, a batch of missed ones, a turn", () => {
    for (let i = 0; i < 2; i++) {
      post("p1");
      notices.alarm("feed", "down");
      notices.owner([missedKey([{ name: "a", at: "t" }])], "Bean", "missed");
      over("ok", { op: "same" });
    }
    expect(out).toHaveLength(8);
    clock += 3_600_000;
    notices.alarm("feed", "down");
    notices.alarm("other", "down");
    post("p2");
    expect(out).toHaveLength(14);
  });

  test("what was on screen when it came isn't told later, and a phone that comes later is told on its own", () => {
    macLooks({ activeChatId: CHAT });
    over("ok", { op: "same" });
    expect(told()).toEqual([]);
    out = [];
    macLooks({}, { foreground: false });
    over("ok", { op: "same" });
    expect(out).toEqual([]);
    phones = [phone(A)];
    post("p9");
    phones = [phone(A), phone(B)];
    post("p9");
    expect(out.map((s) => s.to)).toEqual([A, B]);
  });
});

describe("the words", () => {
  test("a reply with a card says the card only; a plan is said to be one", () => {
    over("Here is my idea", { added: [reply("Here is my idea"), card()] });
    expect(out).toHaveLength(2);
    expect(out[0]!.payload).toEqual({ aps: { alert: { title: "Trip", body: "Bean needs your OK" }, sound: "default" }, mac: MAC, open: { kind: "chat", id: CHAT, itemId: "k1" } });
    over("A plan", { added: [reply("A plan", "r2"), { ...planCard(plan()), id: "k2", state: "pending" } as ChatItem] });
    expect(body()).toBe("A plan is ready to review");
  });

  test("how a run ended is said in fixed words, never its own", async () => {
    chats.get(CHAT)!.items = [{ ...card("done", "d1"), taskId: "t1" } as ChatItem, { ...card("failed", "d2"), taskId: "t2" } as ChatItem];
    runs.set("job", { keys: ["job:job"], failed: true });
    const said: unknown[] = [];
    for (const id of ["t1", "t2", "job"]) { await ended(id); said.push(body()); }
    expect(said).toEqual(["An agent finished", "An agent failed", "An agent failed"]);
    expect(JSON.stringify(out)).not.toContain("secret");
  });

  test("a picture, a failure, a lost turn, an agent; a stopped turn and one without words say nothing", () => {
    over("");
    expect(body()).toBe("Sent an image");
    over("", { added: [], res: { error: "secret: 401" } });
    expect(body()).toBe("Bean couldn't finish a reply");
    notices.turnOver(CHAT, { op: "lost", rowId: "u", added: [] });
    expect(body()).toBe("Bean couldn't finish a reply");
    notices.agentWaits(CHAT, "codex", "s:1");
    expect(body()).toBe("Codex is waiting for you");
    const before = out.length;
    over("half", { res: { stopped: true } });
    over("", { added: [] });
    notices.plan(CHAT, plan({ state: "paused", cause: "user" }));
    expect(out).toHaveLength(before);
  });

  test("a preview is the words alone, on one line, cut between characters", () => {
    expect(preview("# Hi **there**\n\n- [x] see [the docs](https://x.example/a)\n- `code_name` and _this_\n\n```ts\nconst a = 1;\n```\n![pic](a.png)\n\n| a | b |\n|---|---|\n| 1 | 2 |"))
      .toBe("Hi there see the docs code_name and this const a = 1; a b 1 2");
    expect(preview("2 * 3 * 4 and snake_case_name")).toBe("2 * 3 * 4 and snake_case_name");
    expect(preview("![pic](a.png)")).toBe("");
    const family = "👨‍👩‍👧‍👦";
    const cut = preview(family.repeat(40));
    expect(cut.length).toBeLessThanOrEqual(140);
    expect(cut.replaceAll(family, "")).toBe("…");
    post();
    notices.homePosted({ postId: "long", kind: "pulse", title: "漢".repeat(5_000), preview: "漢".repeat(50_000) });
    expect(Buffer.byteLength(JSON.stringify(out.at(-1)!.payload))).toBeLessThan(4096);
  });

  test("a sprout that expired has no run to open", () => {
    digest();
    expect(out[0]!.payload.open).toEqual({ kind: "home" });
  });
});
