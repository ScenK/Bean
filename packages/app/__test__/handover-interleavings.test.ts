// @vitest-environment jsdom
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import {
  deleteDesktopChat, getDesktopChat, groupDesktopChats, listDesktopChats, listPendingHomePosts, renameDesktopChat, renameDesktopChatGroup,
  saveDesktopChat, saveDesktopChatDraining, starDesktopChat, type ChatRequest, type ConverseResult,
} from "@bean/core";
import { buildChatThreadHandlers, createAttachments, createChatSessions, REMOTE_OPS, StaleAttachmentError, type AttachmentMessage } from "@bean/host";

// One chat, a Mac window and a phone, both the real chat window, over the real sessions, attachments and bean.db.
// Seeded steps interleave them; afterwards every message is in the chat once (or back in a composer), and so is every answer.
const CHAT = "c0000000-0000-4000-8000-000000000001";
const PHONE_ID = "5a000000-0000-4000-8000-00000000000a";
const MAC = 1;
const LAT = 10; // ms each way
const SEEDS = Number(process.env.HANDOVER_SEEDS ?? 40);
const FIRST = Number(process.env.HANDOVER_FIRST ?? 1);
const STEPS = Number(process.env.HANDOVER_STEPS ?? 25);

/** One life of one page; its timers and promises run as its own (`window.bean` is whose code asks). `alone` = asleep: what's due waits. */
interface Page { shell: Shell; root: HTMLDivElement; bean: object; dead?: true; alone?: Array<() => void>; listeners: Record<string, (...a: unknown[]) => void> }
interface Shell {
  name: "mac" | "phone";
  render: (root: Element, on: boolean) => void;
  page?: Page;
}
const whose = new AsyncLocalStorage<Page>();
const as = (p: Page, fn: () => void): void => {
  if (p.alone) p.alone.push(fn); else whose.run(p, fn);
};

/** The core: the parts of createHost a chat's move goes through, with turns and agents that end when told. */
function startCore(dbFile: string, toMac: (kind: string, payload: unknown) => void) {
  const turns: Array<{ token: string; end: () => void; alive: () => boolean }> = [];
  const threads = buildChatThreadHandlers({
    dbFile, saveDesktopChat, getDesktopChat, deleteDesktopChat, starDesktopChat, renameDesktopChat, groupDesktopChats,
    renameDesktopChatGroup, listDesktopChats, listPendingHomePosts: (f) => listPendingHomePosts(f), saveDesktopChatDraining,
  });
  const attachments = createAttachments({
    holder: (id) => sessions.holder(id), ofClient: (c) => sessions.ofClient(c), abortTurn: (id) => sessions.abortTurn(id),
    expire: (c) => sessions.expireClient(c), release: (c) => sessions.releaseClient(c), working: () => false,
  });
  const send = attachments.push((_id, kind, payload) => toMac(kind, payload));
  const push: typeof send = (k, kind, payload) => send(k, kind, sessions.keep(k, kind, payload));
  const working = (k: string): boolean => live.hasWorkingMount(k) || sessions.hasBeanTurn(k);
  // Agent sessions, as live-tasks keeps them: one per mount here, its turns queued.
  const agents = new Map<string, { id: string; mountId: string; seq: number; turns: number; queue: string[] }>();
  const event = (s: { id: string; mountId: string; seq: number }, e: object): void => push(s.mountId, "live", { sessionId: s.id, agent: "claude", mountId: s.mountId, seq: ++s.seq, ...e });
  const runNext = (s: NonNullable<ReturnType<typeof agents.get>>): void => {
    const token = s.queue[0];
    if (token === undefined) return;
    event(s, { type: "consumed", count: 1 });
    turns.push({ token, alive: () => agents.has(s.id), end: () => {
      s.queue.shift(); s.turns++;
      event(s, { type: "turn", result: answer(token) });
      runNext(s);
    } });
  };
  const live = {
    start: async (o: { mountId: string }, req: { ask: string; requestId: string }) => {
      const s = { id: `s-${randomUUID()}`, mountId: o.mountId, seq: 0, turns: 0, queue: [tokenIn(req.ask)] };
      agents.set(s.id, s);
      event(s, { type: "started", projectPath: "", scratch: true, handedOver: 0, requestId: req.requestId });
      event(s, { type: "session", receipt: { agent: "claude", sessionId: `cli-${s.id}` } });
      runNext(s);
      return { sessionId: s.id, handedOver: 0 };
    },
    send: async (o: { mountId: string }, id: string, text: string) => {
      const s = agents.get(id);
      if (!s || s.mountId !== o.mountId) return { error: "That session has ended." };
      s.queue.push(tokenIn(text));
      if (s.queue.length === 1) runNext(s);
      return { caughtUp: 0, truncated: false };
    },
    resume: () => ({ error: "That session can't be continued." }),
    stop: () => {}, interrupt: () => false, holds: () => false,
    stopMount: (m: string) => { for (const [id, s] of agents) if (s.mountId === m) agents.delete(id); },
    move: (from: string, to: { mountId: string }) => { for (const s of agents.values()) if (s.mountId === from) s.mountId = to.mountId; },
    attachBound: (o: { mountId: string }) => ({ sessions: [...agents.values()].filter((s) => s.mountId === o.mountId)
      .map((s) => ({ sessionId: s.id, cli: "claude", projectPath: "", scratch: true, turns: s.turns, busy: s.queue.length > 0 })) }),
    hasWorkingMount: (k: string) => [...agents.values()].some((s) => s.mountId === k && s.queue.length > 0),
  };
  const sessions = createChatSessions({
    isChatClient: (c) => c === MAC || attachments.isClient(c),
    chat: ((req: ChatRequest, _c: number, _k: string, signal: AbortSignal) => new Promise<ConverseResult>((resolve) => {
      const token = tokenIn(req.message);
      signal.addEventListener("abort", () => resolve({ reply: "", stopped: true } as ConverseResult));
      turns.push({ token, alive: () => !signal.aborted, end: () => resolve({ reply: answer(token) }) });
    })) as never,
    memory: { release: () => {}, noteTurn: () => false, isIncognito: () => false, setIncognito: () => {}, rememberOnClose: async () => [] } as never,
    threads, delegateTasks: { start: async () => "t", cancelMount: () => {}, busy: () => false } as never, liveTasks: live as never, push,
    handover: {
      link: (c) => (attachments.isClient(c) ? attachments.handover(c) : "ask"),
      device: (c) => (attachments.isClient(c) ? "phone" : "mac"),
      remote: attachments.isClient, working,
    },
  });
  /** What a page may call, for client `c`. */
  const ops: Record<string, (c: number, ...a: never[]) => unknown> = {
    chatAttach: (c, m) => sessions.attach(c, m),
    chatRelease: (c, m) => sessions.release(c, m),
    chat: (c, req, m) => sessions.chat(c, m, req),
    chatStop: (c, m, turn) => sessions.stop(c, m, turn),
    chatThreadSave: (c, req, m) => sessions.threadSave(c, m, req),
    chatThreadGet: (c, target, m) => sessions.threadGet(c, m, target),
    chatThreadTake: (c, target, m, look) => sessions.threadTake(c, m, target, look),
    chatYield: (c, m, why) => sessions.yield(c, m, why),
    chatThreadList: (c) => sessions.history(c).list(),
    rememberOnClose: (c, t, o) => sessions.rememberOnClose(c, t, o),
    liveStart: (c, req, m) => sessions.liveStart(c, m, req),
    liveSend: (c, id, text, m, delta) => sessions.liveSend(c, m, id, text, delta),
    liveStop: (c, id, m) => sessions.liveStop(c, m, id),
    liveResume: (c, id, m, delta) => sessions.liveResume(c, m, id, delta),
    liveBoundAttach: (c, m) => sessions.liveBoundAttach(c, m),
  };
  return { ops, sessions, threads, attachments, turns, agents };
}
const answer = (token: string): string => token.replace("q", "a");
const tokenIn = (text: string): string => [...text.matchAll(/q\d+x/g)].at(-1)?.[0] ?? "none";

const shells: Shell[] = [];
beforeAll(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  Object.defineProperty(window, "bean", { configurable: true, get: () => {
    const p = whose.getStore();
    if (!p) throw new Error("window.bean read by no page");
    return p.bean;
  } });
  // Each page has its own copy of every module, as two apps do.
  const copies = new Set<unknown>();
  for (const name of ["mac", "phone"] as const) {
    vi.resetModules();
    const { h, render } = await import("preact");
    copies.add(h);
    const { ChatWindow } = await import("../src/renderer/components/chat/ChatWindow.js");
    shells.push({ name, render: (root, on) => render(on ? h(ChatWindow, {}) : null, root) });
  }
  expect(copies.size).toBe(2); // vitest.config.ts
}, 60_000);
const dir = mkdtempSync(join(tmpdir(), "bean-interleave-"));
afterAll(() => { vi.useRealTimers(); vi.restoreAllMocks(); rmSync(dir, { recursive: true, force: true }); });

const SENDS = new Set(["chatAttach", "chatRelease", "chatStop", "liveStop", "rememberOnClose"]); // no answer awaited (preload.ts)
const HANDSHAKE = { contract: 10, core: "1.0.0", platform: "darwin", capabilities: [], ops: Object.keys(REMOTE_OPS) };
const FIXED: Record<string, unknown> = {
  handshake: HANDSHAKE, getModel: "m", listProjects: [], listSkills: [], availableClis: ["claude"], availableModels: [], listNotes: [], homePending: 0,
};

async function scenario(seed: number): Promise<{ log: string[]; problems: string[] }> {
  let state = seed * 2654435761 >>> 0;
  const random = (): number => { state = (state + 0x6d2b79f5) >>> 0; let t = Math.imul(state ^ (state >>> 15), 1 | state); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32; };
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(random() * xs.length)]!;
  const log: string[] = [];
  const problems: string[] = [];
  const dbFile = join(dir, `${seed}.db`);
  saveDesktopChat(dbFile, { id: CHAT, title: "Trip", itemsJson: "[]", noteSlug: null } as never);

  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "requestAnimationFrame", "cancelAnimationFrame"] });
  const cleared = new Set<unknown>(); // also one a sleeping page hasn't come to yet
  for (const name of ["setTimeout", "setInterval", "requestAnimationFrame"] as const) {
    const fake = globalThis[name] as (fn: (...a: unknown[]) => void, ms?: number) => unknown;
    (globalThis as Record<string, unknown>)[name] = (fn: (...a: unknown[]) => void, ms?: number, ...args: unknown[]) => {
      const p = whose.getStore();
      const id = fake((...a: unknown[]) => (p ? as(p, () => { if (!cleared.has(id)) fn(...args, ...a); }) : whose.exit(() => fn(...args, ...a))), ms);
      return id;
    };
  }
  for (const name of ["clearTimeout", "clearInterval", "cancelAnimationFrame"] as const) {
    const fake = globalThis[name] as (id: unknown) => void;
    (globalThis as Record<string, unknown>)[name] = (id: unknown) => { cleared.add(id); fake(id); };
  }
  const wait = (ms: number): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);
  const outside = (fn: () => void, ms = LAT): void => whose.exit(() => { setTimeout(fn, ms); });

  const [mac, phone] = shells as [Shell, Shell];
  const deliver = (p: Page | undefined, kind: string, payload: unknown): void => {
    if (!p) return;
    const on = { delegate: "onDelegateEvent", live: "onLiveEvent", reply: "onChatReply", handover: "onChatHandover" }[kind]!;
    as(p, () => p.listeners[on]?.(payload));
  };
  let core: ReturnType<typeof startCore>;
  const boot = (): void => { core = startCore(dbFile, (kind, payload) => { const p = mac.page; outside(() => deliver(p, kind, payload), 1); }); };
  boot();

  // --- The wire to the phone, as remote-core.ts keeps it.
  type Call = { page: Page; op: string; args: unknown[]; sent?: true; resolve: (v: unknown) => void; reject: (e: Error) => void };
  let conn: { generation: number; client: number; calls: Set<Call> } | undefined;
  let acks: Record<string, number> = {};
  let mounts = new Set<string>();
  let orphans: Call[] = [];
  const LOST = "Lost the connection to core.";
  const callPhone = (page: Page, op: string, args: unknown[]): Promise<unknown> => {
    if (op === "chatAttach") mounts.add(args[0] as string);
    if (op === "chatRelease") mounts.delete(args[0] as string);
    const c = conn;
    if (!c) return Promise.reject(new Error("Not connected to core — reconnecting."));
    return new Promise((resolve, reject) => {
      const call: Call = { page, op, args, resolve, reject };
      c.calls.add(call);
      outside(() => { if (c.calls.has(call)) reach(c, call); });
    });
  };
  const reach = (c: NonNullable<typeof conn>, call: Call): void => {
    call.sent = true;
    const back = (settle: () => void): void => outside(() => { if (c.calls.delete(call)) as(call.page, settle); });
    const at = core;
    whose.exit(() => void core.attachments.run(c.generation, () => at.ops[call.op]!(c.client, ...call.args as never[]))
      .then((v) => back(() => call.resolve(structuredClone(v))), (e: Error) => {
        if (e instanceof StaleAttachmentError) outside(() => { if (conn === c) drop(); }); // remote.ts closes it
        else back(() => call.reject(e));
      }));
  };
  const statusOf = (s: string): void => { const p = phone.page; if (p) as(p, () => p.listeners.onCoreStatus?.({ kind: "remote", host: "core", state: s })); };
  const drop = (): void => {
    if (!conn) return;
    const c = conn;
    conn = undefined;
    const arrive = random() < 0.5; // what was on its way got there, but no answer came back
    for (const call of [...c.calls]) {
      if (!call.sent && arrive) reach(c, call);
      c.calls.delete(call);
      if (call.op === "liveStart" && (call.sent || arrive)) orphans.push(call); else call.reject(new Error(LOST));
    }
    statusOf("reconnecting");
  };
  const connect = (): void => {
    if (conn) return;
    const calls = new Set<Call>();
    const a = whose.exit(() => core.attachments.attach(PHONE_ID, (m: AttachmentMessage) => {
      if (m.type !== "push") return;
      const payload = structuredClone(m.payload);
      outside(() => {
        if (conn?.calls !== calls) return;
        acks[m.mountId] = m.seq;
        // Asked for a chat this app no longer has open: it's free (mobile/boot.ts, main.ts).
        if (m.kind === "handover" && !mounts.has(m.mountId)) { if (phone.page) callPhone(phone.page, "chatYield", [m.mountId]).catch(() => {}); return; }
        deliver(phone.page, m.kind, payload);
        const started = payload as { type?: string; requestId?: string; sessionId?: string };
        const o = orphans.find((x) => started.type === "started" && (x.args[0] as { requestId: string }).requestId === started.requestId);
        if (o) { orphans = orphans.filter((x) => x !== o); o.resolve({ sessionId: started.sessionId, handedOver: 0 }); }
      });
    }, { features: new Set(["handover"]) }));
    if (!a.ok) throw new Error("busy");
    conn = { generation: a.generation, client: a.clientId, calls };
    whose.exit(() => core.attachments.resume(a.generation, acks));
    for (const m of mounts) if (phone.page) callPhone(phone.page, "chatAttach", [m]).catch(() => {});
    outside(() => { for (const o of orphans.splice(0)) o.reject(new Error("The core never confirmed the start.")); }, 5_000);
    statusOf("attached");
  };
  const beat = setInterval(() => { if (conn && !phone.page?.alone) try { core.attachments.heartbeat(conn.generation, acks); } catch { drop(); } }, 10_000);

  // --- Pages.
  const openPage = (shell: Shell): void => {
    const listeners: Page["listeners"] = shellListeners.get(shell) ?? {};
    shellListeners.set(shell, listeners);
    const root = document.createElement("div");
    document.body.appendChild(root);
    const p: Page = { shell, root, listeners, bean: {} };
    p.bean = new Proxy({ availableClis: 0, availableModels: 0 }, { get: (_t, k: string) => {
      if (k.startsWith("on")) return (cb: (...a: unknown[]) => void) => { listeners[k] = cb; };
      if (k === "handshake" && shell === phone && !conn) return async () => { throw new Error("Not connected to the core — reconnecting."); };
      if (k in FIXED) return async () => structuredClone(FIXED[k]);
      if (k === "getModelMemory") return async () => undefined;
      return (...args: unknown[]) => {
        if (p.dead || !(k in core.ops)) return p.dead && !SENDS.has(k) ? Promise.reject(new Error(LOST)) : Promise.resolve(undefined);
        const sent = structuredClone(args);
        if (shell === phone) {
          const done = callPhone(p, k, sent);
          if (SENDS.has(k)) done.catch(() => {});
          return done;
        }
        const at = core;
        return new Promise((resolve, reject) => outside(() => {
          if (at !== core) return;
          Promise.resolve().then(() => at.ops[k]!(MAC, ...sent as never[])).then((v) => resolve(structuredClone(v)), reject);
        }, 1));
      };
    } });
    shell.page = p;
    as(p, () => { shell.render(root, true); listeners.onCoreStatus?.(shell === mac ? { kind: "local" } : { kind: "remote", host: "core", state: conn ? "attached" : "reconnecting" }); });
  };
  const kill = async (shell: Shell): Promise<void> => {
    const p = shell.page;
    if (!p) return;
    p.dead = true; // its code may run on (the modules outlive it here), but nothing reaches the core
    whose.run(p, () => { shell.render(p.root, false); for (const fn of p.alone?.splice(0) ?? []) fn(); });
    p.alone = undefined;
    p.root.remove();
    shell.page = undefined;
    await wait(100); // Preact runs effects as whoever scheduled them first: none may be left for the next life
  };
  const shown = (p: Page): Element | null => p.root.querySelector(".bean-chat:not([hidden])");
  const composer = (p: Page): HTMLTextAreaElement | null => shown(p)?.querySelector<HTMLTextAreaElement>("textarea.bean-input--composer") ?? null;
  const row = (p: Page): HTMLElement | undefined => [...p.root.querySelectorAll<HTMLElement>(".bean-chat-sidebar-row")].find((r) => r.textContent?.includes("Trip"));
  const onChat = (p: Page): boolean => row(p)?.classList.contains("bean-chat-sidebar-row--active") === true;
  const usable = (p: Page): boolean => { const c = composer(p); return onChat(p) && c !== null && !c.disabled && !c.readOnly && !c.closest("[hidden]") && !shown(p)!.querySelector(".bean-chat-away"); };
  const click = (p: Page, el: HTMLElement | null | undefined): void => { if (el) as(p, () => el.click()); };
  const takeBack = (p: Page): HTMLElement | null => shown(p)?.querySelector<HTMLElement>(".bean-chat-away button") ?? null;

  // --- What was said, and where it has to be in the end.
  const said = new Map<string, Page>();
  const returned = new Set<string>(); // back in a composer: the user has it
  const answered = new Set<string>();
  const forgotten = new Set<string>();
  const heard = new Set<string>(); // the core ran it
  let count = 0;
  const readDraft = (p: Page): void => {
    const c = composer(p);
    if (!c || !c.value) return;
    for (const [t] of c.value.matchAll(/q\d+x/g)) returned.add(t);
    as(p, () => { c.value = ""; c.dispatchEvent(new Event("input", { bubbles: true })); });
  };
  const say = (p: Page, agent: boolean): void => {
    readDraft(p);
    const c = composer(p)!;
    const token = `q${++count}x`;
    said.set(token, p);
    log.push(`${p.shell.name} says ${token}${agent ? " to claude" : ""}`);
    as(p, () => {
      c.value = `${agent ? "@claude" : "@bean"} ${token}`;
      c.dispatchEvent(new Event("input", { bubbles: true }));
      c.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
  };
  const endTurn = (): boolean => {
    for (const t of core.turns) heard.add(t.token);
    const open = core.turns.filter((t) => t.alive());
    if (!open.length) return false;
    const t = pick(open);
    core.turns.splice(core.turns.indexOf(t), 1);
    answered.add(t.token);
    log.push(`answer to ${t.token}`);
    whose.exit(t.end);
    return true;
  };
  const awake = (): Page | undefined => (phone.page?.alone ? undefined : phone.page);
  const wake = (): void => {
    const p = phone.page;
    if (!p?.alone) return;
    log.push("phone wakes");
    const due = p.alone;
    p.alone = undefined;
    as(p, () => { for (const fn of due) setTimeout(fn); });
  };

  const steps: Array<[number, () => void | Promise<void>]> = [
    [6, () => { const p = pick([mac.page, awake()]); if (p && !usable(p)) { log.push(`${p.shell.name} opens it`); click(p, takeBack(p) ?? row(p)?.querySelector<HTMLElement>(".bean-chat-sidebar-open")); } }],
    [8, () => { const p = pick([mac.page, awake()]); if (p && usable(p) && (p !== phone.page || conn)) say(p, random() < 0.4); }],
    [6, () => { endTurn(); }],
    [2, () => { if (conn) { log.push("connection drops"); drop(); } }],
    [3, () => { if (!conn && awake()) { log.push("phone reconnects"); connect(); } }],
    [2, () => { const p = awake(); if (p) { log.push("phone sleeps"); p.alone = []; } }],
    [3, () => wake()],
    [1, () => { const p = pick([mac.page, awake()]); if (p) { log.push(`${p.shell.name} goes Home`); click(p, p.root.querySelector<HTMLElement>(".bean-chat-sidebar-home .bean-chat-sidebar-open")); } }],
    [1, async () => { log.push("phone app killed"); lose(phone); const gone = kill(phone); drop(); mounts = new Set(); acks = {}; orphans = []; await gone; openPage(phone); connect(); }],
    [0.7, async () => { log.push("the Mac's Bean restarts"); lose(mac); forget(); const gone = kill(mac); boot(); drop(); await gone; openPage(mac); }],
  ];
  /** A page that dies takes what only it had: messages the core never got. */
  const lose = (s: Shell): void => { for (const t of core.turns) heard.add(t.token); for (const [t, p] of said) if (p === s.page && !heard.has(t) && !inChat().some((x) => x.includes(t))) returned.add(t); };
  /** A restarted core has only what was saved: an answer not in the chat yet is gone with it, and so is a message whose page is gone too. */
  const forget = (): void => {
    for (const [t, p] of said) if (heard.has(t) && !inChat().some((x) => x.includes(t))) { heard.delete(t); if (p.dead) returned.add(t); }
    for (const t of answered) if (!inChat().some((x) => x.includes(answer(t)))) forgotten.add(t);
  };
  const inChat = (): string[] => (core.threads.peek(CHAT)?.items as Array<{ text?: string; display?: string; kind: string }> ?? []).map((it) => `${it.kind} ${it.display ?? it.text ?? ""}`);

  openPage(mac);
  openPage(phone);
  connect();
  await wait(100);
  const total = steps.reduce((n, [w]) => n + w, 0);
  for (let i = 0; i < STEPS; i++) {
    let at = random() * total;
    const step = steps.find(([w]) => (at -= w) < 0)!;
    await step[1]();
    await wait(pick([30, 60, 60, 300, 1500, 6000, 12_000, 40_000]));
    // Asleep past the core's patience: the connection is gone when it wakes.
    if (conn) try { core.attachments.check(conn.generation); } catch { if (awake()) drop(); }
  }

  // --- All settles: the phone is back, everything ends, then each opens it in turn.
  wake();
  await wait(100);
  if (conn) try { core.attachments.check(conn.generation); } catch { drop(); }
  for (let i = 0; i < 50 && (endTurn() || i < 12); i++) {
    if (!conn) { await wait(100); connect(); }
    await wait(3000);
  }
  for (const p of [phone.page!, mac.page!, phone.page!]) {
    for (let i = 0; i < 12 && !usable(p); i++) {
      if (!conn) { connect(); await wait(100); }
      // An unsent message keeps it on the other one: the user goes there and takes it out.
      const other = p === mac.page ? phone.page! : mac.page!;
      if (!onChat(other) && /unsent/.test(shown(p)?.querySelector(".bean-chat-away")?.textContent ?? "")) { click(other, row(other)?.querySelector<HTMLElement>(".bean-chat-sidebar-open")); await wait(100); }
      if (onChat(other)) readDraft(other);
      click(p, takeBack(p) ?? row(p)?.querySelector<HTMLElement>(".bean-chat-sidebar-open"));
      await wait(3000);
      while (endTurn()) await wait(300);
      await wait(3000);
    }
    if (!usable(p)) problems.push(`${p.shell.name} can't get the chat: ${shown(p)?.querySelector(".bean-chat-away")?.textContent}`);
    readDraft(p);
    await wait(3000);
    const other = p === mac.page ? phone.page! : mac.page!;
    if (conn && usable(p) && usable(other)) problems.push("both have it");
  }
  const items = inChat();
  for (const t of said.keys()) {
    const asked = items.filter((x) => x.startsWith("user") && x.includes(t)).length;
    if (asked > 1) problems.push(`${t} is there ${asked} times`);
    if (asked === 0 && !returned.has(t)) problems.push(`${t} is lost`);
    const told = items.filter((x) => x.startsWith("reply") && x.includes(answer(t))).length;
    if (told > 1 || (told === 0 && answered.has(t) && !forgotten.has(t))) problems.push(`the answer to ${t} is there ${told} times`);
  }
  clearInterval(beat);
  await Promise.all([kill(mac), kill(phone)]);
  vi.useRealTimers();
  if (problems.length) log.push(...items);
  return { log, problems };
}
const shellListeners = new Map<Shell, Page["listeners"]>();

it("however two devices, a network and restarts interleave: one has the chat, nothing said is lost or doubled", async () => {
  const failed: string[] = [];
  for (let seed = FIRST; seed < FIRST + SEEDS; seed++) {
    const { log, problems } = await scenario(seed);
    if (problems.length) failed.push(`seed ${seed}: ${problems.join("; ")}\n  ${log.join("\n  ")}`);
  }
  expect(failed.join("\n\n")).toBe("");
}, 120_000);
