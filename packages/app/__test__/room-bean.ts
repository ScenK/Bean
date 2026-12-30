import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claimSchedulerLease, getDesktopChat, HOME_THREAD_ID, ownsSchedulerLease, saveDesktopChat, type ChatItem, type HomePost, type LiveCli, type SproutEnd } from "@bean/core";
import type { BoundView } from "../../host/dist/chat.js";
import { CAPABILITIES } from "../../host/dist/contract.js";
import { SHELL_REMOTE_OPS } from "@bean/host/legacy-ops";
import { buildProjectGate, buildRoomAgentSendHandler, buildRoomCardHandler, buildRoomHandlers, buildRoomImageHandler, buildRoomIntents, buildRoomLiveHandler, buildRoomPlanHandler, buildRoomRelayHandler, buildRoomTurnHandlers, ChatRoomStore, createRoomAdapters, type ChatRoom, type RoomMeta } from "@bean/host";

/** A local core with its handshake in: what the confirm cards need before they can run (#1540). */
export const LOCAL_CORE = {
  coreStatus: async () => ({ kind: "local" }),
  handshake: async () => ({ contract: 11, core: "1.0.0", platform: "darwin", capabilities: [...CAPABILITIES, "ops"], ops: SHELL_REMOTE_OPS }),
};

type Fn = (...args: any[]) => any; // the fakes below stand for every shape on window.bean

/** `window.bean` for a chat window test, on the host's real rooms: each start, send and tap goes through the room and then
 * to the test's fake in `bean`, and a push given to `listeners` reaches the room before the window. The fakes for `liveSend`
 * and `liveResume` answer synchronously, as the host's do. `savedChat(id)` answers what a chat holds before it is first opened. */
export function roomBean(bean: Record<string, any>, listeners: Record<string, Fn> = {}) {
  const wire: Record<string, Fn> = {};
  const raw: Record<string, Fn> = {};
  const dbFile = join(mkdtempSync(join(tmpdir(), "bean-room-window-")), "bean.db");
  ownsSchedulerLease(dbFile, "me"); // makes the tables
  claimSchedulerLease(dbFile, "me", "me", Date.now(), 24 * 3600_000);
  const off = new Set<string>();
  const unsaved = new Set<string>();
  const mountOf = new Map<string, string>(); // a session, run or plan → the chat that started it
  /** The sessions that run, as the host's registry answers its rooms (`liveOf`). */
  const lives = new Map<string, { chatId: string; view: NonNullable<RoomMeta["live"]>[number]; reopened?: string; ending?: true }>();
  /** Starts the core still checks: listed at once, with no project until allowed. End answers one. */
  const checking = new Map<string, { chatId: string; view: NonNullable<RoomMeta["live"]>[number]; cancel: () => void }>();
  const botHeld = new Map<string, LiveCli>(); // a thread's conversation → the session the bot runs there
  let last = "";
  const rooms: ChatRoomStore = new ChatRoomStore({
    dbFile, leaseHolder: () => "me", effects: (room, e) => adapters.effects(room, e), saved: (room) => adapters.saved(room.chatId),
    push: (_m, change) => { listeners.onRoomChanged?.(change); return true; },
    listChanged: (e) => listeners.onRoomListChanged?.(e),
    roomDeleted: (_m, e) => listeners.onRoomDeleted?.(e),
    liveOf: (id) => [...lives.values(), ...checking.values()].filter((l) => l.chatId === id).map((l) => ({ ...l.view })), botHeldOf: (id) => botHeld.get(id),
    unmade: (id) => adapters.images.unmade(id), closed: (id) => adapters.images.closed(id),
  });
  /** Sprout ends their chats still have to take, as the host's dispatch rows. */
  const ends = new Map<string, SproutEnd>();
  const deliver = (): void => {
    for (const e of ends.values()) for (const id of rooms.activeIds()) {
      const it = rooms.peek(id)?.state.items.find((x) => (x.kind === "sprout" || x.kind === "todo") && x.jobId === e.jobId);
      if (it && adapters.deliverSprout(id, e, it.kind === "sprout" ? it.plan.routine : it.kind === "todo" ? it.todo.routine : "")) ends.delete(e.jobId);
    }
  };
  const adapters = createRoomAdapters({
    livesIn: (id) => [...lives.values()].filter((l) => l.chatId === id).map(({ view, reopened }) => ({
      sessionId: view.sessionId, agent: view.agent, project: view.project ?? "", turns: view.turns, started: false, ...(reopened ? { cli: reopened, reopened: true as const } : {}),
    })),
    relaySend: (_chatId, s, text, delta) => send(s, mountOf.get(s) ?? last)(delta, text),
    redeliver: deliver, rooms, beanName: () => "Bean", isIncognito: (k) => off.has(k),
    setIncognito: (k, on) => { if (on) { off.add(k); unsaved.add(k); } else off.delete(k); },
    threads: { bind: () => {}, offRecord: (k: string) => unsaved.has(k), logOf: () => bean.logOf?.(), holdersOf: () => [], logged: () => {} } as never,
    cards: {
      note: (draft, images) => fake("saveNote", draft, images), notes: async () => (await fake("listNotes")) ?? [], skill: (name, body) => fake("saveSkill", name, body),
      send: (id, pick) => fake("sendToDestination", id, pick), routine: (id) => fake("routineDraftSave", id),
      coordination: (id, kind) => fake(kind === "signal" ? "chatBoardConfirm" : "chatGroupPauseConfirm", id),
      terminalSkill: async (name) => ((await fake("listSkills")) ?? []).find((s: { name: string; target?: string }) => s.name === name && s.target !== "chat"),
      delegateRefusal: async (req) => fake("delegateRefusal", req), delegate: (k, req) => own(fake("delegateStart", req, k), k),
      offerRefusal: async (chatId, choice) => ([...lives.values()].some((l) => l.chatId === chatId && l.view.agent === choice.cli) ? "This chat already has a session of it — end it first." : fake("offerRefusal", choice)),
      offer: (_c, k, chatId, { cli, projectPath, model, effort }, ask) =>
        calls.liveStart!({ chatId, row: { text: ask, skill: true }, agent: cli, projectPath, ask, ...(model ? { model } : {}), ...(effort ? { effort } : {}) }, k),
      sproutRun: (k, chatId, name, _keepBrief, force) => fake("chatSproutRun", name, chatId, k, force), sproutCheck: (name, force) => fake("routinesCheckNow", name, force),
      plan: (_chatId, plan, cardId) => own(fake("planStart", plan, last, cardId), last, "planId"), planProgress: () => bean.planProgress?.(),
      sproutOnce: (name, once) => fake("routinesRunOnce", name, once), todo: (k, chatId, t, mode, force) => fake("chatTodoDispatch", t.routine, t.text, mode, chatId, k, force),
    },
    // Bean's turns are the core's: each asks the test's `chat`, or answers nothing. A Stop ends it at once, unless the test says `stopWaits` and answers itself.
    runner: {
      refuse: () => undefined, cancelTask: (id) => { fake("delegateCancel", id); },
      run: (k, req, ctl) => new Promise((resolve, reject) => {
        if (!bean.stopWaits) ctl.signal.addEventListener("abort", () => resolve({ reply: "", stopped: true, actionsRan: false }));
        Promise.resolve(fake("chat", req, k)).then((r) => resolve(r ?? { reply: "" }), reject);
      }),
    },
  });
  const card = buildRoomCardHandler(adapters.cards, (_c, m) => m as string);
  const stageImage = buildRoomImageHandler(adapters.images, (_c, m) => m as string);
  const fake = (name: string, ...args: unknown[]): any => (bean[name] ?? (async () => undefined))(...args);
  const given = (args: unknown[]): unknown[] => { while (args.length && args.at(-1) === undefined) args.pop(); return args; };
  const publish = (): void => { for (const id of rooms.activeIds()) rooms.peek(id)?.publish(); };
  const own = async (id: Promise<any>, k: string, field?: string): Promise<any> => {
    const r = await id;
    const key = field ? r?.[field] : r;
    if (typeof key === "string") mountOf.set(key, k);
    return r;
  };
  const post = (posts: HomePost[]): void => { rooms.open(HOME_THREAD_ID)!.apply({ type: "homePosts", id: randomUUID(), posts }); };
  // As the host's pull does. An unlink through `roomBean` ends it.
  const steers = (sessionId: string): void => {
    const chat = lives.get(sessionId)?.chatId;
    for (const [id, l] of lives) if (l.chatId === chat) { if (id === sessionId) l.view.steersDiscord = true; else delete l.view.steersDiscord; }
    publish();
  };
  const bind = (id: string, binding: BoundView): void => { rooms.open(id)!.setBinding(binding); rooms.peek(id)!.publish(); };
  const seed = (id: string, was: { title?: string; items?: unknown[]; noteSlug?: string | null; posts?: HomePost[]; binding?: BoundView } | undefined): void => {
    if (was?.items) saveDesktopChat(dbFile, { id, title: was.title || "chat", itemsJson: JSON.stringify(was.items), noteSlug: was.noteSlug ?? null });
    if (was?.posts) post(was.posts);
    if (was?.binding) bind(id, was.binding);
  };
  const live = (k: string, e: any, picks: { model?: string; effort?: string } = {}): void => {
    if (e.type === "started" && lives.has(e.sessionId)) return;
    const chatId = lives.get(e.sessionId)?.chatId ?? adapters.chatOf(k); // its window may have left
    if (e.type === "started") lives.set(e.sessionId, { chatId, view: { agent: e.agent, sessionId: e.sessionId, project: e.scratch ? "" : e.projectPath ?? "", state: "open", turns: 0, mountId: k, ...picks } });
    if (e.type === "started") adapters.syncLives(chatId);
    const view = lives.get(e.sessionId)?.view;
    if (view && e.type === "turn") { view.turns++; view.state = "open"; }
    else if (view && (e.type === "turn-start" || e.type === "output" || e.type === "text")) view.state = "busy";
    if (e.type === "ended") lives.delete(e.sessionId);
    adapters.observeLive(chatId, e);
    rooms.livesChanged(chatId);
  };
  const handlers = buildRoomHandlers(rooms, { key: (_c, m) => m as string, holder: () => 1, view: adapters.view });
  const intent = buildRoomIntents({
    rooms, holder: () => 1, incognito: (_c, k, on) => adapters.setIncognito(k, on, () => false), revokeGrant: () => {}, cancelChange: (id, kind) => { fake("cancelChange", id, kind); },
    react: (async (_chat: unknown, req: unknown) => (await fake("chatReact", req)) ?? { outcome: "logged" }) as never, mainLogOn: () => false,
    deleteMemories: (ids) => fake("deleteMemories", ids), restoreMemory: (row) => fake("appendMemories", [row]),
  });
  const turns = buildRoomTurnHandlers(rooms, adapters.turns, {
    key: (_c, m) => m as string,
    mountIn: (_c, id) => rooms.peek(id)?.viewerIds()[0],
  });
  const send = (s: string, k: string) => (d: unknown, t: unknown): any => {
    const r = fake("liveSend", ...given([s, t, k, d]));
    const l = lives.get(s);
    if (l && !r?.error) l.view.state = "busy";
    return r;
  };
  /** Told to end: it stays listed until its `ended`. */
  const stop = (s: string, ...rest: unknown[]): void => {
    fake("liveStop", s, ...rest);
    const l = lives.get(s);
    if (l) { l.ending = true; l.view.state = "stopping"; rooms.livesChanged(l.chatId); }
    checking.get(s)?.cancel();
  };
  const calls: Record<string, Fn> = {
    roomSend: async (req: any) => { last = req.mountId; await bean.roomSend?.(req); return turns.send(1, req); },
    roomStop: async (req: any) => { await bean.roomStop?.(req); return turns.stop(1, req); },
    roomQueue: async (req: any) => { await bean.roomQueue?.(req); return turns.queue(1, req); },
    roomDocument: async (req: any) => { await bean.roomDocument?.(req); return turns.document(1, req); },
    chatAttach: (k: string) => { last = k; return fake("chatAttach", k); },
    chatRelease: (k: string) => { adapters.release(k); rooms.releaseMount(k); return fake("chatRelease", k); },
    liveStart: (req: unknown, k: string) => { last = k; return own(adapters.liveStart(k, req, async (r) => {
      const { agent, projectPath, model, effort } = req as { agent: LiveCli; projectPath: string; model?: string; effort?: string };
      const id = `checking-${randomUUID()}`;
      const chatId = adapters.chatOf(k)!;
      const res = await new Promise<any>((resolve, reject) => {
        checking.set(id, { chatId, view: { agent, sessionId: id, state: "starting", turns: 0, mountId: k }, cancel: () => resolve({ error: "Stopped before it started." }) });
        rooms.livesChanged(chatId);
        Promise.resolve(fake("liveStart", r, k)).then(resolve, reject);
      }).finally(() => { checking.delete(id); });
      rooms.livesChanged(chatId);
      if (res?.sessionId) live(k, { type: "started", sessionId: res.sessionId, agent, projectPath, handedOver: res.handedOver ?? 0 }, { ...(model ? { model } : {}), ...(effort ? { effort } : {}) }); // as the host does, whether or not a test says so
      const l = lives.get(res?.sessionId);
      if (l && l.view.turns === 0) l.view.state = "busy";
      return res;
    }), k, "sessionId"); },
    liveSend: async (s: string, text: string, k: string, delta: unknown, ref: any) => adapters.liveSend(k, s, text, delta, ref, send(s, k)),
    liveResume: async (s: string, k: string, delta: unknown) => { last = k; return own(adapters.liveResume(k, s, delta, () => {
      const r = fake("liveResume", s, k);
      if (r?.sessionId && !lives.has(r.sessionId)) {
        const chatId = adapters.chatOf(k);
        lives.set(r.sessionId, { chatId, reopened: s, view: { agent: r.agent, sessionId: r.sessionId, project: r.scratch ? "" : r.projectPath, state: "open", turns: 0, mountId: k, ...(r.model ? { model: r.model } : {}) } });
        adapters.syncLives(chatId);
        adapters.observeLive(chatId, { type: "started", sessionId: r.sessionId, agent: r.agent, projectPath: r.projectPath, handedOver: 0, waiting: true, ...(r.scratch ? { scratch: true } : {}) } as never);
      }
      return r;
    }) as never, k, "sessionId"); },
    liveStop: async (s: string, ...rest: unknown[]) => { stop(s, ...rest); },
    liveInterrupt: async (s: string, ...rest: unknown[]) => {
      const l = lives.get(s);
      if (l) l.view.state = "stopping";
      const ok = await fake("liveInterrupt", s, ...rest);
      if (l && ok === false && l.view.state === "stopping") l.view.state = "busy";
      if (l) rooms.livesChanged(l.chatId);
      return ok;
    },
    roomPlan: async (req: any) => { await bean.roomPlan?.(req); return plan(1, req); },
    roomStageImage: async (req: any) => { await bean.roomStageImage?.(req); return stageImage(1, req); },
    roomLive: async (req: any) => { await bean.roomLive?.(req); return control(1, req); },
    roomRelay: async (req: any) => { await bean.roomRelay?.(req); return relay(1, req); },
    roomAgentSend: async (req: any) => { last = req.mountId; await bean.roomAgentSend?.(req); return agentSend(1, req); },
    roomCard: async (req: any) => { last = req.mountId; await bean.roomCard?.(req); return card(1, req); },
    deskContinueLink: async (req: any, k: string) => { const r = await fake("deskContinueLink", req, k); if (r && !("failed" in r)) adapters.linked(k, r, req.title); return r; },
    deskContinueRelink: async (k: string) => { const r = await fake("deskContinueRelink", k); if (r) adapters.linked(k, r); return r; },
    chatReconnect: async (id: string, k: string) => { const r = await fake("chatReconnect", id, k); if (r && !("failed" in r)) adapters.linked(k, r); return r; },
    chatAdopt: async (id: string, k: string) => {
      const r = await fake("chatAdopt", id, k);
      if (r?.id && !rooms.peek(r.id)) seed(r.id, r);
      if (r?.adopted?.session) adapters.adopted(r.id, r.adopted.session, r.title);
      return r;
    },
    chatUnbind: async (generation: string, k: string) => { const r = await fake("chatUnbind", generation, k); if (r && !("failed" in r)) adapters.unlinked(k, r); return r; },
    roomSubscribe: async (chatId: string, opts: any) => { last = opts.mountId; await fake("roomSubscribe", chatId, opts); if (!rooms.peek(chatId) && !getDesktopChat(dbFile, chatId)) seed(chatId, await fake("savedChat", chatId)); const made = agentSend.made(chatId); if (made) await made; return handlers.subscribe(1, chatId, opts); },
    roomLoadOlder: async (...a: any[]) => handlers.loadOlder(1, a[0], a[1], a[2]),
    roomUnsubscribe: async (key: any, k: string) => handlers.unsubscribe(1, key, k),
    roomIntent: async (req: any) => { await fake("roomIntent", req); return intent(1, req); },
  };
  const projectView = (path: string): { path: string; name: string } => ({ path, name: path.split("/").at(-1) || "Scratch" });
  const agentSend = buildRoomAgentSendHandler({
    rooms, adapters, refuseStart: () => undefined, pickRefusal: () => undefined, projectOf: (id) => bean.ranIn?.(id), beanName: () => "Bean",
    gate: buildProjectGate({
      sessionsIn: (id) => [...lives.values()].find((l) => l.chatId === id)?.view.project, planIn: () => undefined,
      openRefusal: () => undefined, projectView, isFolder: () => true,
      projectAllowed: async (path) => ((await fake("listProjects")) ?? []).some((p: { path: string }) => p.path === path),
    }),
    sessionOf: (id, agent) => { const l = [...lives.values()].find((x) => x.chatId === id && x.view.agent === agent && !x.ending)?.view; return l && { sessionId: l.sessionId, busy: l.state === "busy" }; },
    skills: async () => (await fake("listSkills")) ?? [], note: async (slug) => ((await fake("listNotes")) ?? []).find((n: { slug: string }) => n.slug === slug),
    noteImage: async (id) => { const url: string | undefined = await fake("noteImage", id); return url ? { mimeType: url.slice(5, url.indexOf(";")), data: url.slice(url.indexOf(",") + 1) } : undefined; },
    sessions: {
      key: (_c: unknown, m: unknown) => m as string,
      liveStart: (_c: unknown, k: string, req: unknown) => calls.liveStart!(req, k),
      liveResume: async (_c: unknown, k: string, s: string) => {
        return calls.liveResume!(s, k, undefined);
      },
      liveSend: (_c: unknown, k: string, s: string, text: string, _d: unknown, ref: unknown) => adapters.liveSend(k, s, text, undefined, ref as never, send(s, k)),
    } as never,
  });
  // The controls reach the test's fakes of the calls they came from.
  const control = buildRoomLiveHandler({
    rooms, adapters, projectAllowed: async (path) => path !== "/gone", projectOf: (id) => bean.ranIn?.(id),
    projectView,
    isOpen: (id, agent) => [...lives.values()].some((l) => l.chatId === id && l.view.agent === agent),
    sessions: {
      key: (_c: unknown, m: unknown) => m as string,
      liveStop: (_c: unknown, k: string, s: string, end?: true) => { stop(s, k, ...(end ? [true] : [])); },
      liveInterrupt: (_c: unknown, k: string, s: string, turns: number) => calls.liveInterrupt!(s, k, turns).then((ok: unknown) => { if (ok !== false) adapters.relay.stopped(adapters.chatOf(k)!); return ok; }),
      liveResume: (_c: unknown, k: string, s: string) => calls.liveResume!(s, k, undefined),
      liveBoundSelect: (_c: unknown, k: string, s: string, gen: string) => {
        const r = fake("liveBoundSelect", s, gen, k);
        steers(s);
        return r;
      },
      liveBotSteer: (_c: unknown, k: string, text: string, gen: string) => fake("liveBotSteer", text, k, gen),
    } as never,
  });
  const relay = buildRoomRelayHandler({ rooms, adapters, sessions: { key: (_c, m) => m as string }, relay: adapters.relay, refuseStart: () => undefined });
  // Each control reaches the test's `planControl`, by its name; it answers as the executor does.
  const did = async (...args: unknown[]): Promise<any> => (await fake("planControl", ...args)) ?? { ok: true };
  const plan = buildRoomPlanHandler({
    rooms, adapters, sessions: { key: (_c, m) => m as string }, refuseStart: () => undefined,
    plans: {
      stop: (_id, of) => did(of.planId ?? of.cardId, "stop"), pause: (_id, planId, { generation, stepId }) => did(planId, "pause", generation, stepId) as never,
      control: (_id, planId, act, generation, stepId) => did(planId, act, generation, ...(stepId ? [stepId] : [])), undoNote: (_id, planId, version) => did(planId, "undoNote", version),
      reassign: (_id, planId, stepId, cli, generation) => did(planId, "reassign", generation, stepId, cli), graduate: (_id, planId, name) => did(planId, "graduate", name),
    },
  });
  /** The core hears these itself; a live event reaches no chat window. */
  const heard: Record<string, (e: any) => void> = {
    onLiveEvent: (e) => live(mountOf.get(e.sessionId) ?? e.mountId ?? last, e),
    onDelegateEvent: (e) => adapters.observe(mountOf.get(e.taskId) ?? e.mountId ?? last, "delegate", e),
    onPlanState: ({ mountId, ...e }) => { const id = adapters.chatOf(mountOf.get(e.planId) ?? mountId ?? last); if (id) adapters.observePlan(id, e); },
  };
  for (const k in heard) listeners[k] = (e: unknown) => { heard[k]!(e); publish(); }; // the room hears these whether or not the window does
  const window_ = new Proxy(bean, {
    get: (t, k: string) => {
      if (k in calls) return async (...args: unknown[]) => { const r = await calls[k]!(...args); return k in wire ? wire[k]!(r) : r; };
      if (k in t) return t[k];
      if (!k.startsWith("on")) return async () => undefined;
      return (cb: Fn) => { raw[k] = cb; listeners[k] = k in heard ? (e: unknown) => { heard[k]!(e); publish(); cb(e); } : cb; };
    },
  });
  (window as unknown as { bean: unknown }).bean = window_;
  return {
    rooms, adapters, dbFile, seed,
    /** A link's view of the chat: its thread, and how delivery to it goes. */
    bind,
    /** The bot runs `cli`'s session in that thread; undefined = it let go. */
    botHolds: (conversationId: string, cli: LiveCli | undefined): void => { if (cli) botHeld.set(conversationId, cli); else botHeld.delete(conversationId); publish(); },
    /** The one of a chat's sessions its linked thread talks to. */
    steers,
    /** The core's own live event, which no window heard. */
    live,
    /** By call: what becomes of an answer on its way back to the window (late, or lost). The room has it already. */
    wire,
    /** A push only this window gets again: a remote core's replay. */
    replay: (name: string, e: unknown): void => raw[name]!(e),
    /** A sprout run ended. */
    sproutEnded: (e: SproutEnd): void => { ends.set(e.jobId, e); deliver(); publish(); },
    /** Posts reach Home. */
    post,
    /** The chat's room; no `id` = the one shown last. */
    room: (id?: string): ChatRoom => (id === undefined ? rooms.viewedBy(last) : rooms.open(id))!,
    items: (id?: string): readonly ChatItem[] => (id === undefined ? rooms.viewedBy(last) : rooms.open(id))?.state.items ?? [],
    /** What is saved of a chat. */
    saved: (id: string): ChatItem[] | undefined => { const r = getDesktopChat(dbFile, id); return r && JSON.parse(r.itemsJson) as ChatItem[]; },
  };
}
