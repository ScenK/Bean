import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { activePlan, ASK_LIMIT, claimSchedulerLease, HOME_THREAD_ID, ownsSchedulerLease, RETRY_GONE, saveDesktopChat, type ChatItem, type ConverseResult, type DeviceKind, type LiveCli, type LiveSessionCallbacks, type LiveSessionRequest } from "@bean/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ChatRoomStore, ROOM_GONE } from "../src/chat-rooms.js";
import { roomAgentSendGuard, type RoomAgentSend, type RoomAgentSendReply, type RoomCard } from "../src/contract.js";
import { createLiveTasks } from "../src/live-tasks.js";
import { createRoomAdapters } from "../src/room-adapters.js";
import { buildProjectGate, buildRoomAgentSendHandler } from "../src/room-agent-send.js";
import { buildRoomCardHandler } from "../src/room-cards.js";
import type { TurnOrigin } from "../src/shell-ops.js";

// A message to a chat's agents (#1945), on real rooms and a real session registry; only the CLIs are fake.
const C = "a0000000-0000-4000-8000-00000000000a";
const NEW = "a0000000-0000-4000-8000-00000000000c";
const TAKEN = "Already working in p. Send again to use it there, or end its agents to switch.";
const HI = { from: "bean" as const, id: "r", text: "quoted" };
let rooms: ChatRoomStore;
let adapters: ReturnType<typeof createRoomAdapters>;
let live: ReturnType<typeof createLiveTasks>;
let handle: ReturnType<typeof buildRoomAgentSendHandler>;
let card: ReturnType<typeof buildRoomCardHandler>;
let started: LiveSessionRequest[];
let sent: string[];
let cbs: LiveSessionCallbacks[];
let turns: ((r: ConverseResult) => void)[];
let beanAsked: unknown;
let takes: boolean; // what an engine's send answers
let allowed: (path: string) => Promise<boolean>;
let missing: string | undefined; // a configured project whose folder is gone
let latch: string | undefined;
let beanLatch: string | undefined;
let device: DeviceKind | undefined;
let beanOrigin: TurnOrigin | undefined;

beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), "bean-room-agent-send-"));
  const dbFile = join(dir, "bean.db");
  ownsSchedulerLease(dbFile, "me"); // makes the tables
  claimSchedulerLease(dbFile, "me", "me", Date.now(), 90_000);
  [started, sent, cbs, turns, takes, latch, beanLatch, missing] = [[], [], [], [], true, undefined, undefined, undefined];
  device = "mac";
  allowed = async (p) => ["/p", "/q", "/scratch"].includes(p);
  const view = (path: string) => (!path || path === "/scratch" ? { path: "", name: "Scratch" } : { path, name: path.slice(1) });
  let n = 0;
  live = createLiveTasks({
    dir, enabledClis: () => ["claude", "codex", "opencode"], cliModels: () => [{ provider: "claude", models: ["opus"] }], projectAllowed: (p) => allowed(p), scratchPath: "/scratch",
    findResumable: (id) => (id.startsWith("cli-") ? { run: { cli: id.split("-")[1] as LiveCli, projectPath: id.endsWith("q") ? "/q" : "/p", sessionId: id } as never } : { refusal: "I have no record of that run." }),
    send: (e, chatId) => adapters.observeLive(chatId, e), onChange: (id) => adapters.syncLives(id), newId: () => `s${++n}`,
    engine: (req, cb) => {
      started.push(req);
      cbs.push(cb);
      return { pid: undefined, send: (t) => { if (takes) sent.push(t); return takes; }, interrupt: () => true, stop: () => cb.onExit() };
    },
  });
  rooms = new ChatRoomStore({ dbFile, leaseHolder: () => "me", liveOf: (id) => live.liveOf(id), projectOf: live.projectOf, projectView: view, deviceOf: () => device });
  const gate = buildProjectGate({
    sessionsIn: live.pinnedIn, planIn: (id) => activePlan(rooms.peek(id)?.state.items ?? [])?.plan.projectPath,
    openRefusal: live.openRefusal, projectAllowed: (p) => allowed(p), projectView: view, isFolder: (p) => p !== missing,
  });
  const o = (k: string) => ({ chatId: adapters.chatOf(k)!, clientId: 1, mountId: k });
  const sessions = {
    key: (_c: number, m: unknown) => m as string,
    liveStart: vi.fn((_c: number, k: string, req: unknown) => adapters.liveStart(k, req, (r) => live.start(o(k), r))),
    liveSend: vi.fn((_c: number, k: string, id: string, text: string, d: unknown, ref: never) => adapters.liveSend(k, id, text, d, ref, (delta, t) => live.send(o(k), id, t, delta))),
    liveResume: vi.fn((_c: number, k: string, id: string) => adapters.liveResume(k, id, undefined, (d) => live.resume(o(k), id, d))),
  };
  adapters = createRoomAdapters({
    rooms, livesIn: live.openIn, beanName: () => "Bean", isIncognito: () => false, setIncognito: () => {},
    threads: { bind: vi.fn(), offRecord: () => false, logOf: () => undefined, holdersOf: () => [], logged: vi.fn() } as never,
    runner: { run: (_k, req, _c, _n, origin) => { beanAsked = req; beanOrigin = origin; return new Promise((done) => turns.push(done)); }, refuse: () => beanLatch, cancelTask: () => {} },
    cards: {
      offerRefusal: async (chatId, { cli, projectPath }) => gate.taken(chatId, projectPath)?.refused ?? (await gate.unusable(projectPath) ?? gate.refusal(chatId, cli, projectPath))?.refused,
      offer: async (_c, k, chatId, { cli, projectPath }, ask) => sessions.liveStart(1, k, { chatId, row: { text: ask, skill: true }, agent: cli, projectPath, ask }),
    } as never,
  });
  card = buildRoomCardHandler(adapters.cards, (_c, m) => m as string);
  handle = buildRoomAgentSendHandler({
    rooms, adapters, sessions: sessions as never, gate, refuseStart: () => latch, pickRefusal: live.pickRefusal,
    sessionOf: (chatId, agent) => live.sessionOf({ chatId, clientId: -1, mountId: "" }, agent), projectOf: (id) => (id.startsWith("cli-") ? (id.endsWith("q") ? "/q" : "/p") : undefined),
    skills: async () => [{ name: "audit", body: "Audit it.", path: "", description: "", target: "terminal" }, { name: "browse", body: "Look.", path: "", description: "", target: "chat", browser: true }] as never,
    note: async (slug) => (slug === "n" ? { slug, title: "Plans", version: 2, body: "see ![a](bean-image:a0000000-0000-4000-8000-0000000000ff)" } as never : undefined),
    noteImage: async () => ({ data: Buffer.from("89504e470d0a1a0a", "hex").toString("base64"), mimeType: "image/png" }), beanName: () => "Bean",
  });
  saveDesktopChat(dbFile, { id: C, title: "work", itemsJson: JSON.stringify([{ kind: "user", id: "said", text: "hi" }]) });
  rooms.subscribe(C, { mountId: "m1" });
  rooms.subscribe(C, { mountId: "m2" });
});
afterEach(() => rooms.closeAll());

const room = (id = C) => rooms.peek(id)!;
const items = (id = C) => room(id).state.items;
const row = (id: string) => items().find((it): it is Extract<ChatItem, { kind: "user" }> => it.kind === "user" && it.id === id);
const texts = () => items().flatMap((it) => (it.kind === "status" ? [it.text] : []));
const ask = (what: Partial<Extract<RoomAgentSend, { message: string }>> = {}, client = 1): Promise<RoomAgentSendReply> =>
  handle(client, { chatId: C, incarnation: room().incarnation, mountId: "m1", clientMsgId: randomUUID(), message: "go", to: ["claude"], projectPath: "/p", ...what } as RoomAgentSend);
const cold = (what: object = {}) => handle(1, { chatId: NEW, mountId: "m9", clientMsgId: randomUUID(), message: "go", to: ["claude"], projectPath: "/p", create: {}, ...what } as RoomAgentSend);
const retry = (rowId: string, agent: LiveCli | "bean", clientMsgId = randomUUID()) => handle(1, { chatId: C, incarnation: room().incarnation, mountId: "m1", clientMsgId, retry: { rowId, agent } });
const legs = (r: RoomAgentSendReply) => ("legs" in r ? r.legs.map((l) => `${l.agent}:${l.state}`) : r.refused);
const receipt = (id: string, sessionId: string, agent: LiveCli, project?: string) => {
  room().apply({ type: "live", step: "appendUserTargets", row: { kind: "user", id: `${id}-u`, text: "before", source: "live", to: agent, ...(project === undefined ? {} : { live: { session: sessionId, project } }) } });
  room().apply({ type: "appendSystem", row: { id, text: "ended", tone: "info", receipt: { sessionId, agent, label: agent } } });
};

it("takes only the shapes it knows, whole", () => {
  const key = { chatId: C, mountId: "m1", clientMsgId: randomUUID() };
  const send = { ...key, message: "go", to: ["claude"] };
  for (const ok of [send, { ...send, bean: true, picks: { claude: { model: "opus", fresh: true } }, noteSlug: null, create: {} }, { ...key, incarnation: C, retry: { rowId: "r", agent: "bean" } }]) expect(roomAgentSendGuard(ok), JSON.stringify(ok)).toBe(true);
  for (const bad of [{ ...send, to: [] }, { ...send, to: ["claude", "claude"] }, { ...send, to: ["bean"] }, { ...send, picks: { bean: {} } }, { ...send, picks: { claude: { fresh: false } } }, { ...send, staged: [{ id: "/a.png", label: 1 }] },
    { ...key, retry: { rowId: "r", agent: "claude" } }, { ...send, incarnation: C, retry: { rowId: "r", agent: "claude" } }, { ...send, history: [] }]) expect(roomAgentSendGuard(bad), JSON.stringify(bad)).toBe(false);
});

it("Bean's leg keeps the device it was sent from, though its shell goes while the message is checked", async () => {
  device = "ipad";
  const sending = ask({ bean: true });
  device = undefined;
  expect(legs(await sending)).toEqual(["bean:sent", "claude:starting"]);
  expect(beanOrigin).toMatchObject({ device: "ipad" });
});

it("opens an agent, then sends to its session; the room has each message once", async () => {
  const [one, two] = [randomUUID(), randomUUID()];
  expect(legs(await ask({ clientMsgId: one, quote: HI }))).toEqual(["claude:starting"]);
  expect(started[0]).toMatchObject({ cli: "claude", projectPath: "/p" });
  expect(started[0]!.prompt).toContain("> quoted\n\ngo");
  expect(row(one)).toMatchObject({ text: "go", to: "claude", quote: { text: "quoted" } });
  expect(room().meta.project).toMatchObject({ path: "/p", pinned: true });
  cbs[0]!.onConsumed!(1);
  cbs[0]!.onTurnComplete({ result: "done" });
  expect(legs(await ask({ clientMsgId: two, message: "more" }))).toEqual(["claude:sent"]);
  expect(sent).toEqual(["more"]);
  expect(legs(await ask({ message: "again" }))).toEqual(["claude:queued"]);
});

it("the same id again gets the first answer, also while it is on its way; with other words it is refused", async () => {
  const clientMsgId = randomUUID();
  const [a, b] = await Promise.all([ask({ clientMsgId }), ask({ clientMsgId })]);
  expect(b).toEqual(a);
  expect(await ask({ clientMsgId })).toEqual(a);
  expect(started).toHaveLength(1);
  expect(await ask({ clientMsgId, message: "other" })).toHaveProperty("refused");
  expect(items().filter((it) => it.kind === "user")).toHaveLength(2);
});

it("only for a window in the chat, on the room it has", async () => {
  const gone = { refused: ROOM_GONE, code: "gone" };
  expect(await ask({ incarnation: randomUUID() })).toEqual(gone);
  expect(await ask({ incarnation: undefined, create: {} })).toEqual(gone);
  expect(await cold({ create: undefined })).toEqual(gone);
  expect(await ask({ mountId: "m7" })).toMatchObject(gone);
  expect(started).toEqual([]);
});

it("two launches at once in different projects: the first pins it, the second keeps its draft until it is asked there", async () => {
  const other = randomUUID();
  const [first, second] = await Promise.all([ask(), ask({ clientMsgId: other, mountId: "m2", to: ["codex"], projectPath: "/q", quote: HI }, 2)]);
  expect(legs(first)).toEqual(["claude:starting"]);
  expect(second).toEqual({ refused: TAKEN, code: "project" });
  expect(row(other)).toBeUndefined();
  expect(legs(await ask({ to: ["codex"], projectPath: "/p" }, 2))).toEqual(["codex:starting"]);
  // A launch that failed holds nothing.
  for (const s of ["s1", "s2"]) live.stop({ chatId: C, clientId: 1, mountId: "m1" }, s);
  const [bad, good] = await Promise.all([ask({ projectPath: "/nope" }), ask({ to: ["codex"], projectPath: "/q", picks: { codex: { fresh: true } } })]);
  expect(bad).toMatchObject({ code: "project" });
  expect(legs(good)).toEqual(["codex:starting"]);
});

it("the same agent asked for in two projects at once: the second isn't sent into the first one's session", async () => {
  const other = randomUUID();
  const [first, second] = await Promise.all([ask(), ask({ clientMsgId: other, mountId: "m2", projectPath: "/q" }, 2)]);
  expect(legs(first)).toEqual(["claude:starting"]);
  expect(second).toEqual({ refused: TAKEN, code: "project" });
  expect(row(other)).toBeUndefined();
  expect(started).toHaveLength(1);
  expect(sent).toEqual([]);
  expect(legs(await ask({ projectPath: undefined }, 2))).toEqual(["claude:queued"]); // no project named: where it is
});

it("a Retry stays in the project it was asked in", async () => {
  await ask({ to: ["claude", "codex"] });
  const id = randomUUID();
  vi.spyOn(live, "send").mockReturnValueOnce({ error: "Full." } as never).mockReturnValueOnce({ ok: true } as never);
  expect(legs(await ask({ clientMsgId: id, to: ["claude", "codex"] }))).toEqual(["claude:refused", "codex:queued"]);
  for (const s of ["s1", "s2"]) live.stop({ chatId: C, clientId: 1, mountId: "m1" }, s);
  missing = "/p";
  expect(await retry(id, "claude")).toEqual({ refused: "The project folder /p doesn't exist anymore.", code: "project" });
  missing = undefined;
  expect(legs(await ask({ projectPath: "/q", picks: { claude: { fresh: true } } }))).toEqual(["claude:starting"]);
  expect(await retry(id, "claude")).toEqual({ refused: TAKEN.replace("in p", "in q"), code: "project" });
  expect(sent).toEqual([]);
});

it("a configured project whose folder is gone makes no chat", async () => {
  missing = "/p";
  expect(await cold()).toEqual({ refused: "The project folder /p doesn't exist anymore.", code: "project" });
  expect(await cold({ bean: true })).toMatchObject({ code: "project" });
  expect(rooms.peek(NEW)).toBeUndefined();
  expect(started).toEqual([]);
  missing = undefined;
  expect(legs(await cold())).toEqual(["claude:starting"]);
});

it("the project is free again only with no session and no plan", async () => {
  await ask();
  room().apply({ type: "card", step: "propose", cards: [{ kind: "plan", id: "plan", state: "started", planId: "x", plan: { projectPath: "/p", steps: [] }, run: { state: "running", steps: [] } } as never] });
  live.stop({ chatId: C, clientId: 1, mountId: "m1" }, "s1");
  expect(room().meta.project).toMatchObject({ path: "/p", pinned: true });
  expect(await ask({ to: ["codex"], projectPath: "/q" })).toEqual({ refused: TAKEN, code: "project" });
  room().apply({ type: "plan", step: "gone", id: "plan", planId: "x", error: "over" });
  expect(room().meta.project).toMatchObject({ path: "/p", pinned: false });
  expect(legs(await ask({ to: ["codex"], projectPath: "/q" }))).toEqual(["codex:starting"]);
});

it("Home forgets its project with its last session", async () => {
  rooms.subscribe(HOME_THREAD_ID, { mountId: "h" });
  const home = rooms.peek(HOME_THREAD_ID)!;
  await handle(1, { chatId: HOME_THREAD_ID, incarnation: home.incarnation, mountId: "h", clientMsgId: randomUUID(), message: "go", to: ["claude"], projectPath: "/p" });
  expect(home.meta.project).toMatchObject({ path: "/p", pinned: true });
  live.stop({ chatId: HOME_THREAD_ID, clientId: 1, mountId: "h" }, "s1");
  expect(home.meta.project).toBeUndefined();
});

it("a refused first message makes no chat, and the next one does", async () => {
  const made = vi.spyOn(rooms, "create");
  for (const [bad, why] of [
    [{ projectPath: "/nope" }, "/nope isn't a configured project."], [{ picks: { claude: { model: "gpt" } } }, 'Claude Code doesn\'t offer the model "gpt" in clis.json.'],
    [{ to: ["agy"] }, /turned off in Settings/], [{ message: "x".repeat(ASK_LIMIT + 1) }, /too long to send/], [{ message: " " }, "There is nothing to send."],
    [{ skill: { name: "nope", rest: "" } }, 'There\'s no skill "nope".'], [{ skill: { name: "browse", rest: "" }, to: ["opencode"] }, /needs the browser/],
    [{ skill: { name: "audit", rest: "" }, bean: true }, /runs as a background agent/], [{ documentId: "d" }, /no longer attached/], [{ noteSlug: "gone" }, /archived or gone/],
    [{ staged: [{ id: randomUUID(), label: 3 }], message: "[Image #3]" }, /Image #3/],
  ] as const) expect(await cold(bad), JSON.stringify(bad).slice(0, 80)).toMatchObject({ refused: typeof why === "string" ? why : expect.stringMatching(why) });
  expect(await cold({ staged: [{ id: randomUUID(), label: 1 }], create: { incognito: true } })).toMatchObject({ code: "private" });
  latch = "Bean is updating.";
  expect(await cold()).toEqual({ refused: latch });
  latch = undefined;
  expect(made).not.toHaveBeenCalled();
  expect(legs(await cold())).toEqual(["claude:starting"]);
  expect(room(NEW).title).toBe("go");
});

it("a window viewing a new chat waits only until its first message made it, or was refused", async () => {
  const checks: (() => void)[] = [];
  allowed = async () => { await new Promise<void>((r) => { checks.push(r); }); return true; };
  const pass = (nth: number): Promise<void> => vi.waitFor(() => checks[nth - 1]!());
  const job = cold();
  const made = handle.made(NEW)!.then(() => rooms.peek(NEW) !== undefined);
  await pass(1);
  expect(await made).toBe(true); // before the answer: the agent's own project check still runs
  await pass(2);
  await job;
  expect(handle.made(NEW)).toBeUndefined();
  latch = "Bean is updating.";
  const other = "a0000000-0000-4000-8000-00000000000d";
  const refused = handle(1, { chatId: other, mountId: "m8", clientMsgId: randomUUID(), message: "go", to: ["claude"], create: {} });
  await handle.made(other);
  expect([rooms.peek(other), await refused]).toEqual([undefined, { refused: latch }]);
});

it("composes a skill, and a note with its images, itself", async () => {
  const id = randomUUID();
  await ask({ clientMsgId: id, message: "/audit the login", skill: { name: "audit", rest: "the login" }, noteSlug: "n" });
  expect(started[0]!.prompt).toMatch(/Audit it\.\n\n## Task\nthe login\n\n\[The linked note "Plans" \(v2\)[\s\S]*see \[Image #1\][\s\S]*\[Image #1\]: \/.*bean-images-/);
  expect(row(id)).toMatchObject({ display: "▶ audit — the login", source: "skill" });
  expect(JSON.stringify(items())).not.toContain("bean-images-"); // no path in the chat
  expect(room().noteSlug).toBe("n");
});

it("picks up the newest session of the agent again, unless asked for a fresh one or it ran elsewhere", async () => {
  receipt("r1", "cli-claude-1", "claude", "/p");
  expect(legs(await ask())).toEqual(["claude:sent"]);
  expect(started[0]).toMatchObject({ resume: "cli-claude-1", prompt: "" });
  receipt("r2", "cli-codex-q", "codex", "/q");
  expect(legs(await ask({ to: ["codex"] }))).toEqual(["codex:starting"]);
  expect(started[1]).not.toHaveProperty("resume");
  expect(texts()).toContain("Codex's last session here ran in q — starting a fresh one in p.");
  live.stop({ chatId: C, clientId: 1, mountId: "m1" }, "s1");
  receipt("r3", "cli-claude-3", "claude", "/p");
  expect(legs(await ask({ picks: { claude: { fresh: true } } }))).toEqual(["claude:starting"]);
});

it("a session that won't reopen refuses the message, and the next one starts fresh", async () => {
  receipt("r1", "gone", "claude", "/p");
  const id = randomUUID();
  expect(await ask({ clientMsgId: id })).toEqual({ refused: "I have no record of that run. Send it again to start a fresh Claude Code session.", code: "gone" });
  expect(row(id)).toBeUndefined();
  expect(started).toEqual([]);
  expect(legs(await ask())).toEqual(["claude:starting"]);
});

it("Bean and agents share one row; what is sent again never runs a leg twice", async () => {
  const id = randomUUID();
  const both = () => ask({ clientMsgId: id, bean: true, to: ["claude", "codex"] });
  const [a, b] = await Promise.all([both(), both()]);
  expect(legs(a)).toEqual(["bean:sent", "claude:starting", "codex:starting"]);
  expect(b).toEqual(a);
  expect(await both()).toEqual(a);
  expect([turns.length, started.length]).toEqual([1, 2]);
  expect(row(id)).toMatchObject({ targets: ["bean", "claude", "codex"] });
  expect(started[0]!.prompt).toContain("(Also sent to Bean, Codex — each replies separately.)");
  // While Bean answers its leg waits, on the row the agents have.
  const next = randomUUID();
  expect(legs(await ask({ clientMsgId: next, bean: true, to: ["codex"] }))).toEqual(["bean:queued", "codex:queued"]);
  expect(row(next)).toMatchObject({ targets: ["bean", "codex"], beanQueued: true });
});

it("the agents' own words go to them alone, and the effort to Bean; the row says Bean's (#1946)", async () => {
  const id = randomUUID();
  await ask({ clientMsgId: id, message: "sum it up", agentText: "/x/r.pdf sum it up", bean: true, effort: "high" });
  expect(started[0]!.prompt).toContain("/x/r.pdf sum it up\n\n(Also sent to Bean");
  expect(beanAsked).toMatchObject({ message: "sum it up", effort: "high" });
  expect(row(id)).toMatchObject({ text: "sum it up" });
  await ask({ message: "ignored", skill: { name: "audit", rest: "it" }, agentText: "/x/r.pdf it", to: ["codex"] });
  expect(started[1]!.prompt).toMatch(/Audit it\.[^]*\/x\/r\.pdf it/);
});

it("a refused agent leg keeps the row for the others, and its Retry sends it once", async () => {
  await ask();
  takes = false; // Claude Code's queue is full
  const id = randomUUID();
  const r = await ask({ clientMsgId: id, message: "both", to: ["claude", "codex"] });
  expect(legs(r)).toEqual(["claude:refused", "codex:starting"]);
  expect(row(id)).toMatchObject({ to: "codex" });
  const offered = () => items().filter((it) => it.kind === "status" && it.deliveryRetry);
  expect(offered()).toMatchObject([{ deliveryRetry: { rowId: id, agent: "claude" } }]);
  takes = true;
  const again = randomUUID();
  const [x, y, z] = await Promise.all([retry(id, "claude", again), retry(id, "claude", again), retry(id, "claude")]);
  expect(legs(x)).toEqual(["claude:queued"]);
  expect(y).toEqual(x);
  expect(z).toEqual({ refused: RETRY_GONE, code: "gone" });
  expect(sent).toEqual([expect.stringContaining("both")]);
  expect(row(id)!.targets).toEqual(["codex", "claude"]);
  expect(offered()).toEqual([]);
});

it("a reopened session that fails before it reports itself: each shared message's Retry works, and the others aren't asked again", async () => {
  const offered = () => items().flatMap((it) => (it.kind === "status" && it.deliveryRetry ? [it.deliveryRetry] : []));
  receipt("r1", "cli-claude-1", "claude", "/p");
  const [one, two] = [randomUUID(), randomUUID()];
  expect(legs(await ask({ clientMsgId: one, message: "first", to: ["claude", "codex"] }))).toEqual(["claude:sent", "codex:starting"]);
  expect(legs(await ask({ clientMsgId: two, message: "second", to: ["claude", "codex"] }))).toEqual(["claude:queued", "codex:queued"]);
  expect(await retry(one, "claude")).toEqual({ refused: RETRY_GONE, code: "gone" }); // it may have it
  cbs[0]!.onExit(new Error("No conversation found"));
  expect(offered()).toEqual([{ rowId: one, agent: "claude" }, { rowId: two, agent: "claude" }]);
  sent = [];
  expect(legs(await retry(one, "claude"))).toEqual(["claude:starting"]);
  expect(started.map((r) => r.cli)).toEqual(["claude", "codex", "claude"]);
  expect(started[2]).not.toHaveProperty("resume");
  expect(started[2]!.prompt).toContain("first");
  expect(legs(await retry(two, "claude"))).toEqual(["claude:queued"]);
  expect(sent).toEqual([expect.stringContaining("second")]); // Codex got nothing twice
  expect(row(one)!.targets).toEqual(["codex", "claude"]);
  expect(offered()).toEqual([]);
});

it("a reopened session that reported itself keeps nothing for a Retry", async () => {
  receipt("r1", "cli-claude-1", "claude", "/p");
  const id = randomUUID();
  await ask({ clientMsgId: id, to: ["claude", "codex"] });
  cbs[0]!.onSessionId!("cli-claude-1");
  cbs[0]!.onExit(new Error("crashed"));
  expect(items().some((it) => it.kind === "status" && it.deliveryRetry)).toBe(false);
  expect(await retry(id, "claude")).toEqual({ refused: RETRY_GONE, code: "gone" });
});

it("every agent refused: nothing of it stays, whatever the order", async () => {
  await ask({ to: ["claude", "codex"] });
  takes = false;
  const id = randomUUID();
  expect(await ask({ clientMsgId: id, to: ["claude", "codex"] })).toHaveProperty("refused");
  expect(row(id)).toBeUndefined();
  expect(items().some((it) => it.kind === "status" && it.deliveryRetry)).toBe(false);
});

it("Bean's refused leg offers Retry on the agents' row, and the answer joins it", async () => {
  beanLatch = "Bean is updating.";
  const id = randomUUID();
  expect(legs(await ask({ clientMsgId: id, bean: true }))).toEqual(["bean:refused", "claude:starting"]);
  expect(items().at(-1)).toMatchObject({ kind: "status", deliveryRetry: { rowId: id, agent: "bean" } });
  expect(await retry(id, "bean")).toEqual({ refused: beanLatch }); // still there
  beanLatch = undefined;
  expect(legs(await retry(id, "bean"))).toEqual(["bean:sent"]);
  expect(turns).toHaveLength(1);
  expect(row(id)!.targets).toEqual(expect.arrayContaining(["claude", "bean"]));
  expect(items().some((it) => it.kind === "status" && it.deliveryRetry)).toBe(false);
  expect(await retry(id, "bean")).toMatchObject({ code: "gone" });
});

it("a send nobody knows the end of says so in the chat, and is never sent again", async () => {
  await ask();
  const id = randomUUID();
  vi.spyOn(live, "send").mockImplementation(() => { throw new Error("pipe broke."); });
  expect(await ask({ clientMsgId: id })).toMatchObject({ legs: [{ agent: "claude", state: "sent", reason: "Delivery unknown" }] });
  expect(row(id)).toBeDefined();
  expect(texts().at(-1)).toBe("Delivery unknown — Claude Code may not have this message (pipe broke). Check its reply before sending it again.");
  expect(await retry(id, "claude")).toMatchObject({ code: "gone" });
  expect(live.send).toHaveBeenCalledTimes(1);
});

const offerCard = () => { room().apply({ type: "card", step: "propose", cards: [{ kind: "offer", id: "o", state: "pending", offer: { projectPath: "/q", instruction: "fix it" } }] }); };
const tap = (over: Partial<RoomCard> = {}) => card(1, { chatId: C, incarnation: room().incarnation, mountId: "m1", clientMsgId: randomUUID(), cardId: "o", do: "confirm", edits: { kind: "offer", cli: "claude", projectPath: "/p" }, ...over });
const offer = () => items().find((it) => it.kind === "offer");
const settled = () => vi.waitFor(() => expect(offer()).not.toMatchObject({ state: "starting" }));

it("an offer starts once, for the first tap", async () => {
  offerCard();
  const clientMsgId = randomUUID();
  const [a, b] = await Promise.all([tap({ clientMsgId }), tap({ mountId: "m2" })]);
  expect(a).toMatchObject({ accepted: true });
  expect(b).toMatchObject({ accepted: false, actedBy: "mac" });
  await settled();
  expect(offer()).toMatchObject({ state: "started", actedBy: "mac", offer: { cli: "claude", projectPath: "/p" } });
  expect(await tap({ clientMsgId })).toEqual(a);
  expect(started).toHaveLength(1);
  expect(started[0]!.prompt).toContain("fix it");
});

it("an offer that can't start isn't claimed; one that fails after the tap can be tapped again", async () => {
  await ask({ to: ["codex"], projectPath: "/q" });
  offerCard();
  expect(await tap()).toMatchObject({ accepted: false, reason: "Already working in q. Send again to use it there, or end its agents to switch." });
  expect(await tap({ incarnation: undefined })).toMatchObject({ accepted: false, reason: ROOM_GONE });
  expect(await tap({ edits: undefined })).toMatchObject({ accepted: false });
  expect(offer()).toMatchObject({ state: "pending" });
  expect(offer()).not.toHaveProperty("actedBy");
  const edits = { kind: "offer" as const, cli: "claude" as const, projectPath: "/q" };
  let checks = 0;
  allowed = async () => ++checks === 1; // gone between the check and the start
  const clientMsgId = randomUUID();
  const first = await tap({ edits, clientMsgId });
  expect(first).toMatchObject({ accepted: true });
  await settled();
  expect(offer()).toMatchObject({ state: "pending", actedBy: undefined, error: "That project isn't configured in Bean." });
  expect(await tap({ edits, clientMsgId })).toEqual(first); // told again, not run again
  allowed = async () => true;
  expect(started).toHaveLength(1);
  expect(await tap({ edits })).toMatchObject({ accepted: true });
  await settled();
  expect(offer()).toMatchObject({ state: "started", error: undefined });
});
