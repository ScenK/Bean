import { test, expect, type Page } from "@playwright/test";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claimSchedulerLease, HOME_THREAD_ID, listDesktopChats, ownsSchedulerLease, saveDesktopChat, type ConverseResult } from "@bean/core";
import { buildProjectGate, buildRoomAgentSendHandler, buildRoomCardHandler, buildRoomHandlers, buildRoomIntents, buildRoomLiveHandler, buildRoomTurnHandlers, ChatRoomStore, CONTRACT_VERSION, createRoomAdapters } from "@bean/host";
import { LEGACY_V9_OPS, SHELL_REMOTE_OPS } from "@bean/host/legacy-ops";
import { createRemoteCore, type RemoteCore, type RoomMessage } from "../src/remote-core.js";
import { CLIP } from "./fixtures/bean-home.js";
import { launchBean } from "./fixtures/launch-app.js";
import { startTaskChat } from "./fixtures/task-chat.js";

type Bean = { bean: { openComponent: (k: string) => Promise<void>; coreStatus: () => Promise<{ kind: string; state?: string }> } };

// A stand-in for `ssh <host> bean-core attach`: a relay to `fakeCore`, a core in this process that outlives each connection, as a
// real one does. It speaks the attach wire (4-byte length + JSON) and keeps its chats in the host's own rooms (#1891).
// A chat message drives it: "drop" kills its sender's tunnel mid-turn. Several shells may be attached (#1973): what
// happens in a chat goes to each one's mounts there. Each spawn logs its argv. `<log>.core` (JSON, optional) is the core's update state (#838):
// its version, the latest release, its busy list; mode "old" predates the update ops, "gone" never
// comes back after an update; `attachDelay` (ms) holds the attach reply, so a window opens while connecting;
// `discord` runs its Discord bot with one known channel, for Continue in Discord and the synced view (#1331);
// `full` refuses every attach with `shell_limit`. Each attach frame goes to `<log>.attach`.
// `adopt` lists an owner's live thread that opens as a desk chat (chatAdopt, #1588).
// `dests` lists that channel in Settings without running the bot (#1537). `clis` = the core's enabled CLIs. The agents a message goes to (#1514) are started on the
// core but it is never answered: the second start drops the tunnel, and the next attach's resume replays their `started`.
// #1532: strict like a real core — an op it doesn't run is refused, never answered `undefined`. A current
// core advertises its ops in the handshake; mode "old" omits them (the shell assumes the v9 set) and runs
// that set minus the update ops it predates. Mode "no-check" runs every op but doesn't know `then: check` (#1741), and its work rows
// name no run (#1786). Mode "v12" is a newer core that still speaks this contract, with a kind of row this Bean doesn't know.
const fakeSsh = (log: string): string => `#!${process.execPath}
const { appendFileSync, readFileSync } = require("node:fs");
appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + "\\n");
try { if (JSON.parse(readFileSync(${JSON.stringify(`${log}.core`)}, "utf8")).down) process.exit(1); } catch {}
const s = require("node:net").connect(${JSON.stringify(`${log}.sock`)});
process.stdin.pipe(s).pipe(process.stdout);
s.on("error", () => process.exit(1));
s.on("close", () => process.exit(1));
`;

const ADOPTED = "5a1d7c2e-3b4a-4e6f-8a1b-5c2d3e4f5a6c";
/** Answers `log`'s fake ssh until `close`. */
async function fakeCore(log: string): Promise<{ rooms: ChatRoomStore; cardRuns: string[]; close: () => void }> {
const dbFile = `${log}.db`;
ownsSchedulerLease(dbFile, "me"); // makes the tables
claimSchedulerLease(dbFile, "me", "me", Date.now(), 24 * 3_600_000);
/** One per install (`shellId`), kept through its reconnects, as a real core does; `client` is who it is to the handlers. */
type Peer = { client: number; conn: Socket };
const peers = new Map<string, Peer>();
const mounts = new Map<string, Peer>();
const connOf = (mountId: string): Socket | undefined => mounts.get(mountId)?.conn;
const holder = (mountId: string): number | undefined => mounts.get(mountId)?.client;
const cardRuns: string[] = [];
const sendTo = (c: Socket | undefined, m: object, then?: () => void): boolean => {
  if (!c || c.destroyed) return false;
  const body = Buffer.from(JSON.stringify(m)), head = Buffer.alloc(4);
  head.writeUInt32BE(body.length);
  c.write(Buffer.concat([head, body]), then);
  return true;
};
const threads = (e: object): void => { for (const p of peers.values()) sendTo(p.conn, { type: "event", kind: "threads", payload: e }); };
const rooms: ChatRoomStore = new ChatRoomStore({
  dbFile, leaseHolder: () => "me", effects: (room, e) => adapters.effects(room, e), homeName: () => persona.name, listChanged: threads,
  liveOf: (id) => [...sessions].flatMap(([sessionId, s]) => (s.chatId === id ? [{ sessionId, agent: s.agent, project: "", state: "open" as const, turns: 1 }] : [])),
  push: (m, change) => sendTo(connOf(m), change), roomDeleted: (m, e) => void sendTo(connOf(m), { type: "roomDeleted", ...e }),
});
const off = new Set<string>();
const sessions = new Map<string, { chatId: string; agent: "claude" | "codex" }>();
const adapters = createRoomAdapters({
  livesIn: (id) => [...sessions].flatMap(([sessionId, s]) => (s.chatId === id ? [{ sessionId, agent: s.agent, project: "", turns: 0, started: false }] : [])),
  rooms, beanName: () => persona.name, isIncognito: (k) => off.has(k), setIncognito: (k, on) => void (on ? off.add(k) : off.delete(k)),
  threads: { bind: () => {}, offRecord: () => false, logOf: () => undefined, holderOf: () => undefined, logged: () => {} } as never,
  runner: { refuse: () => undefined, cancelTask: () => {}, run: (k, req) => reply(k, req.message) },
  cards: { coordination: async (id: string) => { cardRuns.push(id); await new Promise((r) => setTimeout(r, 500)); return { done: true }; } } as never,
});
const card = buildRoomCardHandler(adapters.cards, (_c, k) => k as string);
const control = buildRoomLiveHandler({
  rooms, adapters, isOpen: () => false, projectOf: () => undefined, projectAllowed: async () => true, projectView: (path) => ({ path, name: path }),
  sessions: {
    key: (_c: unknown, k: unknown) => k as string,
    liveStop: (_c: unknown, k: string, sessionId: string) => {
      const s = sessions.get(sessionId);
      if (s) setTimeout(() => sendTo(connOf(k), observe("live", k, { sessionId, agent: s.agent, type: "ended", reason: "stopped" })), 0);
    },
  } as never,
});
const turns = buildRoomTurnHandlers(rooms, adapters.turns, { key: (_c, k) => k as string, mountIn: (c, id) => rooms.peek(id)?.viewerIds().find((m) => holder(m) === c) });
const handlers = buildRoomHandlers(rooms, { key: (_c, k) => k as string, holder, view: adapters.view });
const view = (path: string): { path: string; name: string } => ({ path, name: path });
// Both sessions start, then the tunnel dies before the answer.
const agentSend = buildRoomAgentSendHandler({
  rooms, adapters, refuseStart: () => undefined, pickRefusal: () => undefined, sessionOf: () => undefined, projectOf: () => undefined,
  skills: async () => [], note: async () => undefined, noteImage: async () => undefined, beanName: () => persona.name,
  gate: buildProjectGate({ sessionsIn: () => undefined, planIn: () => undefined, openRefusal: () => undefined, projectAllowed: async () => true, isFolder: () => true, projectView: view }),
  sessions: {
    key: (_c: unknown, k: unknown) => k as string,
    liveStart: (_c: unknown, mountId: string, req: { agent: string }) => adapters.liveStart(mountId, req, async () => {
      const id = `s-${req.agent}`;
      const live = (type: string, extra: object): void => void orphans.push(observe("live", mountId, { sessionId: id, agent: req.agent, type, ...extra }));
      live("started", { projectPath: "/srv/scratch", scratch: true, handedOver: 0 });
      live("consumed", { count: 1 });
      live("turn", { result: `recovered ${req.agent}` });
      if (++orphaned === 2) setTimeout(() => connOf(mountId)?.destroy(), 0);
      return { sessionId: id, handedOver: 0 };
    }),
  } as never,
});
const intent = buildRoomIntents({
  rooms, holder, incognito: (_c, k, on) => adapters.setIncognito(k, on, () => false), revokeGrant: () => {}, cancelChange: () => {},
  react: (async () => ({ outcome: "logged" })) as never, mainLogOn: () => false, deleteMemories: async () => {}, restoreMemory: async () => {},
} as never);
let pushSeq = 0, orphaned = 0, pinged = false;
/** What the core did in a chat: its room hears it first, then the shell. */
const observe = (kind: "live" | "delegate", mountId: string, payload: object): object => {
  const e = { ...payload, mountId, seq: ++pushSeq };
  if (kind === "live") {
    const s = e as unknown as { type: string; sessionId: string; agent: "claude" | "codex" };
    const chatId = adapters.chatOf(mountId);
    if (s.type === "started") sessions.set(s.sessionId, { chatId, agent: s.agent });
    if (s.type === "ended") sessions.delete(s.sessionId);
    if (s.type === "started") adapters.syncLives(chatId);
    adapters.observeLive(chatId, e as never);
  }
  else adapters.observe(mountId, kind, e);
  return { type: "push", mountId, seq: pushSeq, kind, payload: e };
};
const orphans: object[] = [];
/** Bean's answer to a chat message. */
const reply = async (mountId: string, text: string): Promise<ConverseResult> => {
  const push = (kind: "live" | "delegate", payload: object): void => void sendTo(connOf(mountId), observe(kind, mountId, payload));
  const wait = (ms: number): Promise<void> => new Promise((ok) => setTimeout(ok, ms));
  // The tunnel dies before the core could say it took the message, or while it answers.
  if (text === "drop") { connOf(mountId)?.destroy(); return { reply: "answered while you were away" }; }
  if (text === "drop later") { await wait(300); connOf(mountId)?.destroy(); await wait(100); return { reply: "answered while you were away" }; }
  if (text === "slow") await wait(1_500);
  // #1440: a failed turn's reply carries its error. What "work" started is over: nothing left for a quit's Keep/Stop card.
  if (text === "fail") { setTimeout(() => {
    push("delegate", { taskId: "t1", type: "done", result: "ok" });
    if (sessions.has("s1")) push("live", { sessionId: "s1", agent: "claude", type: "ended", reason: "stopped" });
  }, 0); return { reply: "", error: "The model refused." }; }
  if (text === "signal") return { reply: "Here:", coordinationCard: { id: `c-${++pushSeq}`, kind: "signal", action: "clear", title: "Clear ci", change: "red → not set", lines: ["Lets 1 sprout run: nightly"] } };
  // #1440: the "work" turn takes a moment (the avatar's Thinking… bubble), then starts work in this chat
  // on the core — a live session (one turn, then waiting) and a delegate.
  if (text !== "work") return { reply: `remote echo: ${text}` };
  await wait(1_500);
  const live = (type: string, extra: object): void => push("live", { sessionId: "s1", agent: "claude", type, ...extra });
  setTimeout(() => {
    live("started", { projectPath: "/srv/secret/app", handedOver: 0 });
    push("delegate", { taskId: "t1", type: "started", projectPath: "/srv/api", instruction: "the secret instruction",
      continued: { projectPath: "/srv/api", instruction: "the secret instruction", composedPrompt: "the secret instruction" } });
    setTimeout(() => live("turn", { result: "ok" }), 200);
  }, 0);
  return { reply: "remote echo: work" };
};
const link = (conversationId: string, title: string) => ({ surface: "discord", conversationId, title, generation: "g1", cursor: 0, delivery: { state: "ok" } });
// #1000: Home on the core's main log: the owner's DMs, before this shell came.
const dm = (seq: number, via: string, role: string, text: string) => ({ seq, via, row: { role, text } });
const pull = (rows: object[], cursor: number, cutover?: string): void =>
  void rooms.open(HOME_THREAD_ID)!.apply({ type: "mainPull", id: `p${cursor}`, pull: { rows, cursor, trimmed: false, ...(cutover ? { cutover } : {}) } } as never);
const coreFile = `${log}.core`;
const core = (): Record<string, any> => { try { return JSON.parse(readFileSync(coreFile, "utf8")); } catch { return {}; } };
const OPS: readonly string[] = SHELL_REMOTE_OPS;
const runs = (op: string): boolean => (core().mode === "old" ? LEGACY_V9_OPS as readonly string[] : OPS).includes(op) && !(core().mode === "old" && op.startsWith("coreUpdate"));
// #1534: a new core's sprout with a failed run whose last step can retry; an old core has only old-ask.
const ago = new Date(Date.now() - 60000).toISOString();
const nightly = { name: "nightly", enabled: false, cron: "0 3 * * *", sinks: {}, steps: [{ kind: "chat", instruction: "a" }, { kind: "delegate", instruction: "b" }] };
const chain = { name: "chain", enabled: true, cron: "0 4 * * *", sinks: {}, steps: [{ kind: "chat", instruction: "a" }], then: [{ id: "c", target: "nightly", action: "check" }] };
const nightlyRun = { id: "rec-1", startedAt: ago, finishedAt: ago, status: "failed", digest: "", steps: [{ kind: "chat", ok: true, summary: "one" }, { kind: "delegate", ok: false, summary: "boom" }] };
// #1541: a new core's persona, memories and notes, edited over the wire (in-process: one ssh child per session).
let persona = { name: "Pip", tags: ["Warm"] };
const notes: any[] = [{ slug: "n1", title: "Trip plan", body: "Pack the passport.", version: 1, created: ago, updated: ago, source: "manual" }];
const images: Record<string, string> = {};
const noteSave = (d: any): string => {
  const n = d.slug && notes.find((x) => x.slug === d.slug);
  if (d.slug && !n) throw new Error("note " + d.slug + " not found");
  if (n && d.expectedVersion !== undefined && d.expectedVersion !== n.version) throw new Error("note " + n.slug + " changed since Bean read it");
  if (n) { Object.assign(n, { title: d.title, body: d.body, version: n.version + 1, updated: new Date().toISOString() }); return n.slug; }
  notes.push({ slug: "n" + (notes.length + 1), title: d.title, body: d.body, version: 1, created: ago, updated: ago, source: d.source ?? "manual" });
  return notes[notes.length - 1].slug;
};
pull([dm(2, "discord", "user", "written on the bus"), dm(3, "discord", "bean", "noted from the bus")], 3, "Your Discord and Teams DMs are now part of this conversation — Bean remembers them.");
const server = createServer((shell) => {
let me: Peer = { client: 0, conn: shell };
const send = (m: object, then?: () => void): void => void sendTo(shell, m, then);
const answer = (id: number, value: Promise<unknown>): void => void value.then((v) => send({ type: "result", id, ok: true, value: v }), (e: Error) => send({ type: "result", id, ok: false, error: e.message }));
let buf = Buffer.alloc(0);
shell.on("error", () => {});
shell.on("data", (d: Buffer) => {
  buf = Buffer.concat([buf, d]);
  while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32BE(0)) {
    const n = buf.readUInt32BE(0);
    const m = JSON.parse(buf.subarray(4, 4 + n).toString());
    buf = buf.subarray(4 + n);
    if (m.type === "attach") {
      appendFileSync(log + ".attach", JSON.stringify(m) + "\n");
      if (core().full) { send({ type: "error", code: "shell_limit", message: "10 devices are already connected." }, () => shell.end()); continue; }
      me = peers.get(m.shellId) ?? { client: peers.size + 1, conn: shell };
      me.conn = shell;
      peers.set(m.shellId, me);
    }
    if (m.type === "attach") setTimeout(() => send({ type: "attached", handshake: { contract: CONTRACT_VERSION, ...(core().mode === "v12" ? { contract: 12, minContract: 11, maxContract: 12 } : {}), core: core().version ?? "test", platform: "linux", capabilities: [], ...(core().mode === "old" ? {} : { ops: OPS, ...(core().mode === "no-check" ? {} : { handoffCheck: true, workRows: true }) }) }, generation: 1, clientId: -1 }), core().attachDelay ?? 0);
    if (m.type === "detach") { shell.end(); return; }
    if (m.type === "resume") for (const e of orphans.splice(0)) send(e);
    if (m.type !== "call") continue;
    appendFileSync(log + ".calls", JSON.stringify({ op: m.op, args: m.args }) + "\n");
    if (m.op === "chatAttach") mounts.set(m.args[0], me);
    if (m.op === "roomSubscribe") mounts.set(m.args[1].mountId, me);
    if (!runs(m.op)) { send({ type: "result", id: m.id, ok: false, error: m.op + " is not allowed over a remote attach." }); continue; }
    if (m.op === "coreUpdateStatus" || m.op === "coreUpdateApply") {
      const c = core();
      const busy = c.busy ?? [];
      if (m.op === "coreUpdateStatus") { send({ type: "result", id: m.id, ok: true, value: { current: c.version, latest: c.latest, busy } }); continue; }
      if (busy.length > 0 && !m.args[0]) { send({ type: "result", id: m.id, ok: true, value: { status: "busy", version: c.latest, busy } }); continue; }
      writeFileSync(coreFile, JSON.stringify(c.mode === "gone" ? { ...c, down: true } : { version: c.latest, ...(c.next ? { mode: c.next } : {}) }));
      send({ type: "result", id: m.id, ok: true, value: { status: "updated", from: c.version, version: c.latest, stopped: busy } }, () => shell.end());
      continue;
    }
    if (m.op === "syncedChatSend" && m.args[2] === "drop") { shell.destroy(); return; }
    if (m.op === "roomAgentSend") { answer(m.id, agentSend(me.client, m.args[0])); continue; }
    // Bean's turns are the core's own (#1923): the answer to a send only says it was taken.
    if (m.op === "roomSend" || m.op === "roomStop" || m.op === "roomQueue" || m.op === "roomDocument") {
      const act = { roomSend: turns.send, roomStop: turns.stop, roomQueue: turns.queue, roomDocument: turns.document }[m.op as "roomSend"];
      answer(m.id, (async () => act(me.client, m.args[0]))());
      continue;
    }
    // Rooms (#1891): the host's own handlers, over this core's own chats.
    if (m.op === "chatRelease") { adapters.release(m.args[0]); rooms.releaseMount(m.args[0]); }
    if (m.op === "roomSubscribe") {
      const r = handlers.subscribe(me.client, m.args[0], m.args[1]) as { items: unknown[] };
      // A row only a newer core has.
      answer(m.id, Promise.resolve(core().mode === "v12" ? { ...r, items: [...r.items, { kind: "hologram", id: "h1", fallbackText: "A hologram of the trip plan" }] } : r));
      if (m.args[0] === HOME_THREAD_ID && !pinged) { // a bot's write a moment later: nothing it repeats shows twice
        pinged = true;
        setTimeout(() => pull([dm(3, "discord", "bean", "noted from the bus"), dm(4, "teams", "user", "and one from Teams")], 4), 300);
      }
      continue;
    }
    if (m.op === "roomIntent") { answer(m.id, intent(me.client, m.args[0])); continue; }
    if (m.op === "roomCard") { answer(m.id, (async () => card(me.client, m.args[0]))()); continue; }
    if (m.op === "roomLive") { answer(m.id, control(me.client, m.args[0])); continue; }
    // #1579: a plain chat links in place.
    if (m.op === "deskContinueLink") {
      const linked = link("th-1", "Week plan");
      adapters.linked(m.args[1], { linked } as never, "Week plan");
      rooms.viewedBy(m.args[1])!.setBinding(linked as never);
      answer(m.id, Promise.resolve({ linked }));
      continue;
    }
    // #1588: the adopted thread's history comes with its first pull.
    if (m.op === "chatAdopt") {
      saveDesktopChat(dbFile, { id: ADOPTED, title: "Fix CI", itemsJson: "[]" });
      const session = { agent: "claude", sessionId: "0f8c2b1e-1111-4222-8333-944455556666" } as const;
      const room = rooms.open(ADOPTED)!;
      room.apply({ type: "boundPull", id: "b1", pull: { rows: [dm(1, "discord", "user", "fix it from my phone")], trimmed: false }, gen: "g1", reset: false } as never);
      adapters.adopted(ADOPTED, session, "Fix CI");
      room.setBinding({ ...link("th-9", "Fix CI"), project: "/srv/app" } as never);
      answer(m.id, Promise.resolve({ id: ADOPTED, title: "Fix CI", adopted: { session } }));
      continue;
    }
    if (m.op === "saveNote") {
      try { send({ type: "result", id: m.id, ok: true, value: noteSave(m.args[0]) }); } catch (e) { send({ type: "result", id: m.id, ok: false, error: e.message }); }
      continue;
    }
    const config = {
      openaiApiKey: "", apiKeySet: true, model: "gpt-remote", terminalApp: "", editorApp: "", delegateCli: "", systemControls: false,
      disabledClis: [], webSearch: false, autoMemory: true, gitName: "", gitEmail: "",
      paths: { config: "/srv/.bean/config.json", skills: "/srv/.bean/skills", projects: "/srv/.bean/projects.json", persona: "/srv/.bean/persona.json" },
    };
    const value = m.op === "getModel" ? "gpt-remote" : m.op === "getConfig" ? config
      : m.op === "listSkills" ? [{ name: "remote-skill", description: "On the core.", body: "Do it." }]
      : m.op === "routinesList" ? [{ name: "old-ask", description: "ping me when it lands", enabled: false, until: "2020-01-02", group: "Ops", cron: "0 9 * * *", sinks: {}, steps: [{ kind: "chat", instruction: "x" }] }, ...(core().mode === "old" ? [] : [nightly]), ...(core().mode === "no-check" ? [chain] : [])]
      : m.op === "routinesState" ? { "old-ask": { history: [], running: false, runningCount: 0, ended: { archived: true, text: "Nothing by Jan 2" } },
        ...(core().mode === "old" ? {} : { nightly: { history: [nightlyRun], running: false, runningCount: 0, retryLast: "rec-1" } }) }
      : m.op === "routinesRunNow" || m.op === "routinesRetryLast" ? { started: true }
      : m.op === "boardList" ? { section: m.args[0].section, items: m.args[0].section === "signals" ? [{ key: "ci", value: "red", setBy: "nightly", updatedAt: ago, version: 3 }] : m.args[0].section === "groups" ? [{ group: "Ops", pausedAt: ago, version: 2 }] : [] }
      : m.op === "workList" ? { items: m.args[0].section === "waiting" ? [{ id: "w1", title: "Fix CI", state: "waiting", ask: "accept", entryId: "e1", ...(core().mode === "no-check" ? {} : { leg: { id: "e1", routine: "nightly", startedAt: ago, finishedAt: ago } }), openChildren: [], updatedAt: ago }] : [], waiting: [{ count: 1 }], queued: [], undeclared: [], hidden: 0, bytes: 0 }
      : m.op === "workGet" ? (m.args[0] === "w1" ? { work: { id: "w1", title: "Fix CI", state: "waiting", ask: "accept", entryId: "e1", openChildren: [], updatedAt: ago }, entries: [], older: 0, children: [], deliverable: "e1", files: [{ id: "v", entryId: "e1", name: "a.mp4", kind: "mp4", bytes: 3000 }, { id: "h", entryId: "e1", name: "a.html", kind: "html", bytes: 900 }] } : { gone: true })
      : m.op === "workFile" ? { mime: "video/mp4", data: readFileSync(CLIP).toString("base64") }
      : m.op === "groupHold" ? { conflict: true, current: { group: "Ops", pausedAt: ago, version: 2 } }
      : m.op === "boardSet" ? { conflict: true, current: { key: "ci", value: "red", setBy: "nightly", updatedAt: ago, version: 3 } }
      : m.op === "routinesDropHeld" ? true
      : m.op === "routinesAttempts" ? [{ stepIndex: 1, round: 0, kind: "delegate", cli: "claude", ok: false, output: "…the tail of a long run", truncated: true, resume: "claude --resume 0f8c2b1e-1111-4222-8333-944455556666" }]
      : m.op === "routinesBuilds" ? []
      : m.op === "getPersona" ? persona
      : m.op === "savePersona" ? void (persona = m.args[0])
      : m.op === "listMemories" ? [{ id: "m1", text: "Likes tea", createdAt: ago }]
      : m.op === "memoryOwnerIds" ? []
      : m.op === "listNotes" ? notes
      : m.op === "saveNoteImage" ? ((id) => { images[id] = m.args[0]; return id; })("11111111-1111-4111-8111-11111111111" + Object.keys(images).length)
      : m.op === "noteImage" ? (images[m.args[0]] ? "data:image/png;base64," + images[m.args[0]] : undefined)
      // #1330: the core's bots and its known conversations; #1331: the thread a Continue opened.
      : m.op === "chatopsStatus" ? { discord: { running: !!core().discord, enabled: !!core().discord }, teams: { running: false, enabled: false } }
      // #1537: one retro proposal on a new core; Settings' known conversation with "dests" too; name/approve answer ok.
      : m.op === "skillProposalsList" ? { pending: [{ id: "p1", routine: "retro", skill: "remote-skill", baseHash: "h", body: "Do it twice.", rationale: "It kept stopping early.", evidence: [], createdAt: ago, current: "Do it.", stale: false }], applied: [] }
      : m.op === "skillProposalsApprove" || m.op === "destinationsName" ? { ok: true }
      : m.op === "destinationsList" && (core().discord || core().dests) ? [{ surface: "discord", conversationId: "c1", kind: "channel", platformName: "general", label: "#general", lastSeen: "2026-12-01T00:00:00Z", usedBy: [] }]
      : m.op === "chatThreadList" ? listDesktopChats(dbFile)
      : m.op === "roomLoadOlder" ? handlers.loadOlder(me.client, m.args[0], m.args[1], m.args[2])
      : m.op === "roomUnsubscribe" ? handlers.unsubscribe(me.client, m.args[0], m.args[1])
      : m.op === "homeMarkSeen" ? { pending: 0 }
      : m.op === "syncedChatList" && core().adopt ? [{ surface: "discord", conversationId: "th-9", kind: "thread", title: "Fix CI", updatedAt: "2026-12-01T00:00:00Z", live: false, liveCli: "claude", resumable: true, archived: false, adoptable: true }]
      : m.op === "syncedChatList" ? [{ surface: "discord", conversationId: "th-1", kind: "thread", title: "Week plan", updatedAt: "2026-12-01T00:00:00Z", live: false, resumable: false, archived: false }]
      : m.op === "syncedChatGet" ? [{ role: "bean", text: "Picked up from the desktop." }]
      : m.op === "syncedChatSend" ? { ok: true }
      : m.op === "availableClis" ? core().clis ?? []
      : ["listProjects", "availableClis", "availableModels", "detectedClis", "destinationsList", "channelProjectsList"].includes(m.op) ? [] : undefined;
    send({ type: "result", id: m.id, ok: true, value });
    // The bot saved the desk turn: the core's synced-chat event, which re-reads the shown thread.
    if (m.op === "syncedChatSend") setTimeout(() => send({ type: "event", kind: "synced", payload: { surface: "discord", conversationId: "th-1", saved: true } }), 100);
  }
});
});
await new Promise<void>((r) => server.listen(`${log}.sock`, r));
return { rooms, cardRuns, close: () => { for (const p of peers.values()) p.conn.destroy(); server.close(); rooms.closeAll(); } };
}

/** Another computer on the same core, over its own fake ssh: the app's own connection code, driven by the test. */
function secondShell(ssh: string): { core: RemoteCore; shellId: string; rooms: RoomMessage[]; states: string[] } {
  const shellId = randomUUID();
  const rooms: RoomMessage[] = [], states: string[] = [];
  const core = createRemoteCore({
    label: "second", shellId, setupCommand: "", spawn: () => spawn(ssh, ["second"]),
    onPush: () => {}, onRoom: (m) => rooms.push(m), onStatus: (s) => { if (s.kind === "remote") states.push(s.state); },
  });
  return { core, shellId, rooms, states };
}

// A 1×1 PNG: what a pasted note image carries.
const PNG_1PX = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

// Opens a window only once the core is attached, so the spec doesn't depend on how fast the fake `ssh`
// starts (its first exec on macOS can take most of a second, #1095).
const whenAttached = (avatar: Page): Promise<void> => expect.poll(() => avatar.evaluate(() =>
  (window as unknown as { bean: { coreStatus: () => Promise<{ state?: string }> } }).bean.coreStatus().then((s) => s.state)), { timeout: 10_000 }).toBe("attached");

// #811: a shell attached to a remote core over ssh — host badge, a chat turn over the wire, the
// reconnect bar with a read-only composer. #1973: a second computer in the same chat, which neither pushes off the other.
// #1331: then Continue in Discord switches into the core's synced thread view, which reads and sends.
test("remote core: chat over ssh, reconnect bar, a second computer in the same chat", async () => {
  const homeDir = await mkdtemp(join(tmpdir(), "bean-e2e-home-"));
  const userDataDir = await mkdtemp(join(tmpdir(), "bean-e2e-userdata-"));
  const bin = await mkdtemp(join(tmpdir(), "bean-e2e-bin-"));
  const log = join(bin, "ssh.log");
  await writeFile(join(bin, "ssh"), fakeSsh(log));
  const fake = await fakeCore(log);
  await chmod(join(bin, "ssh"), 0o755);
  await writeFile(join(userDataDir, "cores.json"), JSON.stringify({ selected: "r1", cores: [{ id: "r1", host: "me@box" }] }));
  await writeFile(`${log}.core`, JSON.stringify({ discord: true, clis: ["claude", "codex"] }));
  const app = await launchBean({ HOME: homeDir, PATH: `${bin}:${process.env.PATH ?? ""}` }, userDataDir);
  const second = secondShell(join(bin, "ssh"));
  const errors: string[] = [];
  const watch = (p: Page): void => { p.on("pageerror", (e) => errors.push(`${p.url()}: ${e.message}`)); };
  app.on("window", watch);
  try {
    const avatar = await app.firstWindow();
    watch(avatar);
    await whenAttached(avatar);
    await expect(avatar.locator("#bean")).toHaveAttribute("title", "Pip on me@box");
    const [chat] = await Promise.all([
      app.waitForEvent("window"),
      avatar.evaluate(() => (window as unknown as Bean).bean.openComponent("chat")),
    ]);
    await chat.waitForLoadState("domcontentloaded");
    await expect(chat.locator(".bean-chat-host")).toHaveText("me@box");
    await startTaskChat(chat);
    const composer = chat.locator(".bean-input--composer");

    // The tunnel dies on a new chat's first message, before the chat could be read back: the reconnect shows it, and nothing is left to send again.
    const answered = chat.getByText("answered while you were away");
    await composer.fill("drop");
    await chat.locator(".bean-send").click();
    await expect(chat.locator(".bean-core-bar")).toBeVisible();
    await expect(chat.locator(".bean-core-bar")).toBeHidden({ timeout: 10_000 });
    await expect(answered).toHaveCount(1);
    await expect(chat.locator(".bean-chat:not([hidden]) .bean-bubble--user")).toHaveCount(1);
    await expect(composer).toHaveValue("");

    await composer.fill("hi");
    await chat.locator(".bean-send").click();
    await expect(chat.locator(".bean-bubble--bean").last()).toContainText("remote echo: hi");

    // The tunnel dies mid-reply: the reconnect bar, a read-only composer; the next ssh attaches again.
    await composer.fill("drop later");
    await chat.locator(".bean-send").click();
    await expect(chat.locator(".bean-core-bar")).toBeVisible();
    await expect(chat.locator(".bean-core-bar")).toBeHidden({ timeout: 10_000 });
    await expect(composer).not.toHaveAttribute("readonly");
    // The turn went on without this shell: what it said is here once, and the message isn't back in the composer.
    await expect(chat.locator(".bean-chat:not([hidden]) .bean-bubble--bean").last()).toContainText("answered while you were away");
    await expect(answered).toHaveCount(2);
    await expect(chat.locator(".bean-chat:not([hidden]) .bean-bubble--user")).toHaveCount(3);
    await expect(composer).toHaveValue("");
    await composer.fill("again");
    await chat.locator(".bean-send").click();
    await expect(chat.locator(".bean-bubble--bean").last()).toContainText("remote echo: again");

    // #1514, #1946: a fan-out is one message to the core, which starts both agents (no projects there: scratch, no picker); then the
    // tunnel drops before its answer. The room says who got it: both sessions open, nothing re-sent, no "never confirmed".
    await composer.fill("orphan check @claude @codex");
    await chat.locator(".bean-send").click();
    await expect(chat.locator(".bean-core-bar")).toBeVisible();
    await expect(chat.locator(".bean-core-bar")).toBeHidden({ timeout: 10_000 });
    const shownChat = chat.locator(".bean-chat:not([hidden])");
    await expect(shownChat.locator(".bean-agent-roster-chip")).toHaveCount(2);
    await expect(shownChat).toContainText("recovered claude");
    await expect(shownChat).toContainText("recovered codex");
    await expect(shownChat.locator(".bean-bubble--user").last()).toContainText("Claude Code ✓");
    await expect(shownChat.locator(".bean-bubble--user").last()).toContainText("Codex ✓");
    await expect(shownChat).not.toContainText("never confirmed");
    await expect(shownChat).not.toContainText("Lost the connection");
    const sends = (await readFile(`${log}.calls`, "utf8")).trim().split("\n").map((l) => JSON.parse(l) as { op: string; args: Array<{ to?: string[]; message?: string }> });
    expect(sends.filter((c) => c.op === "roomAgentSend").map((c) => c.args[0])).toEqual([expect.objectContaining({ to: ["claude", "codex"], message: "orphan check" })]);
    // The core's own row says the same, and there is one of it.
    const asked = [...fake.rooms.activeIds()].flatMap((id) => fake.rooms.peek(id)!.state.items).filter((it) => it.kind === "user" && it.text.startsWith("orphan check"));
    expect(asked.map((it) => it.kind === "user" && [...it.targets ?? []].sort())).toEqual([["claude", "codex"]]);
    await shownChat.getByRole("button", { name: "End all" }).click();
    await expect(shownChat.locator(".bean-agent-roster")).toHaveCount(0);
    await expect(shownChat.getByRole("button", { name: "Continue live" })).toHaveCount(0); // neither had a CLI session to reopen
    const controls = (await readFile(`${log}.calls`, "utf8")).trim().split("\n").map((l) => JSON.parse(l) as { op: string; args: Array<Record<string, unknown>> });
    expect(controls.filter((c) => c.op === "roomLive").map((c) => ({ ...c.args[0], sessionIds: [...c.args[0]!.sessionIds as string[]].sort() }))).toEqual([expect.objectContaining({ do: "end", sessionIds: ["s-claude", "s-codex"] })]);

    // #1973: another computer joins this chat, and both write at once: one order for both, nobody pushed off.
    const bar = chat.locator(".bean-core-bar");
    const spawns = (await readFile(log, "utf8")).trim().split("\n");
    const attaches = async (): Promise<Array<Record<string, unknown>>> =>
      (await readFile(`${log}.attach`, "utf8")).trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    const own = (await attaches()).length;
    const chatId = [...fake.rooms.activeIds()].find((id) => fake.rooms.peek(id)!.state.items.some((it) => it.kind === "user" && it.text.startsWith("orphan check")))!;
    const there = { chatId, mountId: randomUUID() };
    second.core.connect();
    await expect.poll(() => second.states.at(-1), { timeout: 10_000 }).toBe("attached");
    await second.core.call("chatAttach", [there.mountId]);
    const rows = async (): Promise<Array<{ kind: string; id: string; text?: string }>> =>
      ((await second.core.call("roomSubscribe", [chatId, { mountId: there.mountId }])) as { items: Array<{ kind: string; id: string; text?: string }> }).items;
    await rows();
    await composer.fill("from the desk");
    await Promise.all([
      chat.locator(".bean-send").click(),
      second.core.call("roomSend", [{ ...there, clientMsgId: randomUUID(), message: "from the laptop", source: "typed" }]),
    ]);
    const said = (texts: Array<string | undefined>): string[] => texts.flatMap((t) => /(remote echo: )?from the (desk|laptop)/.exec(t ?? "")?.[0] ?? []);
    const here = async (): Promise<string[]> => said(await shownChat.locator(".bean-bubble--user, .bean-bubble--bean").allInnerTexts());
    await expect.poll(async () => [...await here()].sort()).toEqual(["from the desk", "from the laptop", "remote echo: from the desk", "remote echo: from the laptop"]);
    expect(JSON.stringify(second.rooms)).toContain("remote echo: from the desk"); // pushed, not only read back
    expect(await here()).toEqual(said((await rows()).map((r) => r.text)));

    // A card both could press runs once: the second press hears it was used.
    await composer.fill("signal");
    await chat.locator(".bean-send").click();
    const change = shownChat.locator(".bean-card", { hasText: "Clear ci" });
    await change.getByRole("button", { name: "Clear", exact: true }).click();
    await expect.poll(() => fake.cardRuns.length).toBe(1);
    const cardId = (await rows()).find((r) => r.kind === "coordination")!.id;
    expect(await second.core.call("roomCard", [{ ...there, clientMsgId: randomUUID(), cardId, do: "confirm" }])).toMatchObject({ accepted: false });
    await expect(change.getByRole("status")).toHaveText("Cleared");
    expect(fake.cardRuns).toHaveLength(1);

    // The other computer goes while Bean answers here: the answer comes, and this shell never lost its connection.
    await composer.fill("slow");
    await chat.locator(".bean-send").click();
    await expect(shownChat.locator(".bean-bubble--user").last()).toContainText("slow");
    second.core.detach();
    await expect(shownChat.locator(".bean-bubble--bean").last()).toContainText("remote echo: slow");
    await expect(bar).toHaveCount(0);
    await expect(composer).not.toHaveAttribute("readonly");
    await expect(avatar.locator("#bean")).toHaveAttribute("title", "Pip on me@box");
    expect(second.states).toEqual(["attached"]);
    const all = await attaches();
    expect(all.filter((a) => a.shellId !== second.shellId)).toHaveLength(own);
    expect(all.every((a) => a.ifFree === true && !("takeoverGeneration" in a))).toBe(true); // an older core's one shell stays on it

    // #1331: Continue in Discord on the core's bot, then the thread's synced view — read, send, re-read.
    await chat.locator(".bean-chat:not([hidden]) .bean-chat-continue").click();
    const card = chat.locator(".bean-continue-card");
    await expect(card.getByLabel("Channel")).toHaveValue("c1");
    await card.getByRole("button", { name: "Continue in Discord" }).click();
    // #1579: a plain chat links and stays: the chip, the success row, a writable composer; Open in Discord shows the thread.
    const shown = chat.locator(".bean-chat:not([hidden]):not(.bean-chat--synced)");
    await expect(shown.locator(".bean-chat-linked-chip")).toHaveText("⇄ #Week plan");
    await expect(shown.locator(".bean-chat-link-row")).toContainText("Linked to Discord · #Week plan");
    await expect(shown.locator(".bean-input--composer")).toBeEditable();
    await shown.locator(".bean-chat-link-row").getByRole("button", { name: "Open in Discord" }).click();
    const synced = chat.locator(".bean-chat--synced");
    await expect(synced.locator(".bean-bubble--bean")).toContainText("Picked up from the desktop.");
    await synced.locator(".bean-input--composer").fill("from the desk");
    await synced.locator(".bean-send").click();
    const ops = async (): Promise<Array<{ op: string; args: unknown[] }>> =>
      (await readFile(`${log}.calls`, "utf8")).trim().split("\n").map((l) => JSON.parse(l) as { op: string; args: unknown[] });
    // The core's synced event re-reads the shown thread.
    await expect.poll(async () => (await ops()).filter((c) => c.op === "syncedChatGet").length).toBeGreaterThan(1);
    const send = (await ops()).find((c) => c.op === "syncedChatSend");
    expect(send?.args.slice(0, 3)).toEqual(["discord", "th-1", "from the desk"]);
    expect((await ops()).find((c) => c.op === "deskContinueLink")?.args[0]).toEqual({ channelId: "c1", title: expect.any(String) }); // the core reads the history (#1944)
    // The core drops: the synced composer is read-only until it's back (#1379), like the chat's.
    const syncedComposer = synced.locator(".bean-input--composer");
    await syncedComposer.fill("drop");
    await synced.locator(".bean-send").click();
    await expect(syncedComposer).toBeDisabled();
    await expect(syncedComposer).toHaveAttribute("placeholder", "Waiting for me@box…");
    await expect(syncedComposer).toBeEnabled({ timeout: 10_000 });

    // Fixed argv: key auth only, host keys checked, the host after `--`.
    const argv = JSON.parse(spawns[0]!) as string[];
    expect(argv).toEqual(expect.arrayContaining(["BatchMode=yes", "StrictHostKeyChecking=yes"]));
    expect(argv.slice(argv.indexOf("--"))).toEqual(["--", "me@box", "/usr/local/bin/bean-core", "attach"]);
    expect(errors).toEqual([]);
    expect(existsSync(join(homeDir, ".bean"))).toBe(false);
  } finally {
    second.core.detach();
    await app.close().catch(() => {});
    fake.close();
    await Promise.allSettled([homeDir, userDataDir, bin].map((d) => rm(d, { recursive: true, force: true })));
  }
});

// #812: a Linux core — no terminal pane, no system controls or Terminal/Editor apps in Settings, and a
// Settings save is a patch that never carries (so never clears) the API key.
// #1537: Skills edit/save, the Proposals inbox's Approve and Settings' destination naming run on the core.
// #1440: the core's live session and delegate show as avatar bubbles (with the agent badge); a tucked
// chat comes back on its bubble's click, on that chat; a failed turn's bubble dismisses locally. A
// reconnect to a full core (#1973) says so, and gets in by itself once there's room.
test("remote core: capability-gated chat, key-preserving Settings, work bubbles", async () => {
  const homeDir = await mkdtemp(join(tmpdir(), "bean-e2e-home-"));
  const userDataDir = await mkdtemp(join(tmpdir(), "bean-e2e-userdata-"));
  const bin = await mkdtemp(join(tmpdir(), "bean-e2e-bin-"));
  const log = join(bin, "ssh.log");
  await writeFile(join(bin, "ssh"), fakeSsh(log));
  const fake = await fakeCore(log);
  await chmod(join(bin, "ssh"), 0o755);
  await writeFile(`${log}.core`, JSON.stringify({ dests: true }));
  await writeFile(join(userDataDir, "cores.json"), JSON.stringify({ selected: "r1", cores: [{ id: "r1", host: "me@box" }] }));
  const app = await launchBean({ HOME: homeDir, PATH: `${bin}:${process.env.PATH ?? ""}` }, userDataDir);
  try {
    const avatar = await app.firstWindow();
    await whenAttached(avatar);
    await expect(avatar.locator("#bean")).toHaveAttribute("title", "Pip on me@box");
    const open = async (kind: string): Promise<Page> => {
      const [w] = await Promise.all([
        app.waitForEvent("window"),
        avatar.evaluate((k) => (window as unknown as Bean).bean.openComponent(k), kind),
      ]);
      await w.waitForLoadState("domcontentloaded");
      return w;
    };
    const callsOf = async (op: string): Promise<unknown[][]> => (await readFile(`${log}.calls`, "utf8")).trim().split("\n")
      .map((l) => JSON.parse(l) as { op: string; args: unknown[] }).filter((c) => c.op === op).map((c) => c.args);

    const chat = await open("chat");
    await expect(chat.locator(".bean-chat-host")).toHaveText("me@box");
    await expect(chat.locator(".bean-chat-term-toggle")).toHaveCount(0);
    await chat.keyboard.press("Control+`");
    await expect(chat.locator(".bean-term")).toHaveCount(0);

    // #1673: a signal card is answered by its id on the core that made it.
    await chat.locator(".bean-input--composer").fill("signal");
    await chat.locator(".bean-send").click();
    const signal = chat.locator(".bean-card", { hasText: "Clear ci" });
    await signal.getByRole("button", { name: "Clear", exact: true }).click();
    await expect(signal.getByRole("status")).toHaveText("Cleared");
    expect(await callsOf("roomCard")).toEqual([[expect.objectContaining({ do: "confirm", cardId: expect.any(String) })]]);

    // #1537: the skills live on the core — edit/save goes over the wire, and its retro proposal approves there.
    const skills = await open("skills");
    await expect(skills.locator(".bean-skills-path")).toHaveText("Skills on me@box");
    await skills.locator(".bean-skills-row-name", { hasText: "remote-skill" }).click();
    await skills.getByRole("button", { name: "Edit .md" }).click();
    await skills.locator(".bean-skills-editor").fill("---\ntarget: chat\n---\nDo it, then check.");
    await skills.getByRole("button", { name: "Save", exact: true }).click();
    await expect.poll(() => callsOf("saveSkill")).toEqual([["remote-skill", "---\ntarget: chat\n---\nDo it, then check."]]);
    await skills.locator(".bean-skills-proposals-tab").click();
    await skills.getByRole("button", { name: "Approve" }).click();
    await expect.poll(() => callsOf("skillProposalsApprove")).toEqual([["p1"]]);

    // #1541: the shell announced it keeps note links; Persona, memories and Notes are edited on the core.
    const attaches = (await readFile(`${log}.attach`, "utf8")).trim().split("\n").map((l) => JSON.parse(l) as { features?: string[] });
    expect(attaches.at(-1)!.features).toEqual(expect.arrayContaining(["noteLink", "coordinationCards", "sproutRunOnce"]));
    const persona = await open("persona");
    await expect(persona.locator(".bean-persona-name")).toHaveText("Pip");
    const memory = persona.locator('[data-memory-id="m1"] .bean-memory-input');
    await expect(memory).toHaveValue("Likes tea");
    await memory.fill("Likes green tea");
    await memory.blur();
    await expect.poll(() => callsOf("updateMemory")).toEqual([["m1", "Likes green tea"]]);
    await persona.getByRole("button", { name: "Edit", exact: true }).click();
    await persona.locator(".bean-persona-name-input").fill("Pix");
    await persona.getByRole("button", { name: "Save", exact: true }).click();
    await expect.poll(() => callsOf("savePersona")).toEqual([[expect.objectContaining({ name: "Pix" })]]);
    await expect(avatar.locator("#bean")).toHaveAttribute("title", "Pix on me@box"); // personaChanged
    const notes = await open("notes");
    await notes.locator(".bean-notes-idx", { hasText: "Trip plan" }).click();
    await notes.getByRole("button", { name: "Edit note" }).click();
    // A pasted image goes to the core as base64, its ref lands in the draft, and the saved note renders it.
    const editor = notes.locator(".bean-skills-editor");
    await editor.evaluate((el, b64) => {
      const dt = new DataTransfer();
      dt.items.add(new File([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], "shot.png", { type: "image/png" }));
      el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
    }, PNG_1PX);
    await expect(editor).toHaveValue(/!\[image\]\(bean-image:11111111-1111-4111-8111-111111111110\)/);
    expect(await callsOf("saveNoteImage")).toEqual([[PNG_1PX]]);
    await notes.getByRole("button", { name: "Save", exact: true }).click();
    await expect.poll(() => callsOf("saveNote")).toEqual([[expect.objectContaining({ slug: "n1", expectedVersion: 1 })]]);
    await expect(notes.locator(".bean-notes-detail img")).toHaveAttribute("src", /^data:image\/png;base64,/);
    // Continue in chat links the chat to the note on the core.
    await notes.getByRole("button", { name: /Continue in chat/ }).click();
    await expect(chat.locator(".bean-chat:not([hidden]) .bean-chat-notechip-title")).toHaveText("Trip plan");
    await expect.poll(() => [...fake.rooms.activeIds()].some((id) => fake.rooms.peek(id)!.noteSlug === "n1")).toBe(true);
    await chat.locator(".bean-chat-sidebar-home").click(); // back on Home for the task chat below

    // #983: the Sprouts list reads over the wire; Archived is the core's call, not the shell clock's.
    const sprouts = await open("routines");
    const archived = sprouts.locator('.bean-routines-section[data-section="!archived"]');
    await archived.locator(".bean-notes-group").click();
    await expect(archived.locator(".bean-routines-row", { hasText: "old-ask" })).toContainText("Nothing by Jan 2");
    // #1535: authoring is remote too — Restore → Save sprout sends routinesSave to the core, turned back on, no end.
    await archived.locator(".bean-routines-row", { hasText: "old-ask" }).getByRole("button", { name: "Restore" }).click();
    await expect(sprouts.getByLabel("End date")).toHaveValue("");
    await sprouts.getByRole("button", { name: "Save sprout" }).click();
    await expect.poll(async () => (await readFile(`${log}.calls`, "utf8")).trim().split("\n").map((l) => JSON.parse(l) as { op: string; args: unknown[] })
      .filter((c) => c.op === "routinesSave").map((c) => c.args[0] as { name: string; enabled: boolean; until?: string }))
      .toEqual([expect.objectContaining({ name: "old-ask", enabled: true })]);
    const restored = (await readFile(`${log}.calls`, "utf8")).trim().split("\n").map((l) => JSON.parse(l) as { op: string; args: { until?: string }[] })
      .find((c) => c.op === "routinesSave")!.args[0]!;
    expect(restored.until).toBeUndefined();

    // #1534: a new core runs its sprouts from their History — answered on admission — and a run's output
    // reads with its remote truncation marked and its resume command for the core's machine.
    const dashboard = await open("dashboard");
    sprouts.once("dialog", (d) => void d.accept()); // the fake core keeps no saves, so old-ask still reads as unsaved
    await sprouts.locator(".bean-routines-row", { hasText: "nightly" }).click();
    await sprouts.getByRole("tab", { name: "History" }).click();
    await sprouts.getByRole("button", { name: "Retry last step" }).click();
    await expect(sprouts.locator(".bean-dash-notice")).toHaveText("Started — running in background");
    await sprouts.getByRole("button", { name: "Run from the start" }).click();
    await expect(sprouts.locator(".bean-dash-notice")).toHaveText("Started — running in background");
    await sprouts.locator(".bean-dash-digest-head", { hasText: "FULL OUTPUT" }).click();
    await expect(sprouts.locator(".bean-dash-attempt")).toContainText("Output truncated for remote view");
    await expect(sprouts.locator(".bean-dash-resume")).toContainText("On me@box:");
    await expect(sprouts.getByRole("button", { name: "Copy as ssh command" })).toBeVisible();
    const runCalls = (await readFile(`${log}.calls`, "utf8")).trim().split("\n").map((l) => JSON.parse(l) as { op: string; args: unknown[] });
    expect(runCalls.filter((c) => c.op === "routinesRetryLast").map((c) => c.args)).toEqual([["nightly", "rec-1"]]);
    expect(runCalls.filter((c) => c.op === "routinesRunNow").map((c) => c.args)).toEqual([["nightly"]]);
    expect(runCalls.some((c) => c.op === "routinesAttempts" && c.args[0] === "rec-1")).toBe(true);
    // #1668: the signals board, a held run's Drop and `force` cross the wire; an omitted force adds no argument (above).
    const board = await dashboard.evaluate(() => {
      const { bean } = window as unknown as { bean: Window["bean"] };
      return Promise.all([
        bean.boardList({ section: "signals" }), bean.boardSet({ action: "clear", key: "ci", version: 2 }),
        bean.routinesDropHeld("nightly", "2026-12-01T07:00:00.000Z"), bean.routinesRunNow("nightly", true),
      ]);
    });
    expect(board).toMatchObject([{ section: "signals", items: [{ key: "ci" }] }, { conflict: true, current: { version: 3 } }, true, { started: true }]);
    expect((await callsOf("routinesRunNow")).at(-1)).toEqual(["nightly", true]);
    // #1671: group pauses cross the wire too; a stale version comes back as a conflict.
    expect(await dashboard.evaluate(() => {
      const { bean } = window as unknown as { bean: Window["bean"] };
      return Promise.all([bean.boardList({ section: "groups" }), bean.groupHold({ action: "resume", group: "Ops", version: 1 })]);
    })).toMatchObject([{ section: "groups", items: [{ group: "Ops" }] }, { conflict: true, current: { version: 2 } }]);
    expect(await callsOf("groupHold")).toEqual([[{ action: "resume", group: "Ops", version: 1 }]]);
    // #1784: a work is read over the wire.
    expect(await dashboard.evaluate(() => {
      const { bean } = window as unknown as { bean: Window["bean"] };
      return Promise.all([bean.workGet("w1"), bean.workGet("w2")]);
    })).toMatchObject([{ work: { id: "w1", ask: "accept" } }, { gone: true }]);
    // #1786: the Desk reads the works over the wire.
    await dashboard.getByRole("button", { name: /^Desk/ }).click();
    await expect(dashboard.locator(".bean-desk-heading")).toHaveText("1 thing needs you");
    await expect(dashboard.locator(".bean-desk-wait")).toContainText("Fix CI");
    // #1787: its video comes over the wire, plays and seeks; an HTML file only says where it is.
    await dashboard.getByRole("button", { name: "Review: Fix CI" }).click();
    const video = dashboard.locator("video.bean-work-media");
    await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState), { timeout: 15_000 }).toBeGreaterThanOrEqual(2);
    expect(await video.evaluate(async (v: HTMLVideoElement) => {
      const sought = new Promise((r) => v.addEventListener("seeked", r, { once: true }));
      v.currentTime = 1;
      await sought;
      v.muted = true;
      await v.play();
      v.pause();
      return v.currentTime >= 1 && v.paused;
    })).toBe(true);
    await expect(dashboard.locator(".bean-work-listed")).toHaveText(/a\.html.*Only on me@box/);
    // #1670: a signal's deep link opens Sprouts' Signals on it; an edit the core refuses keeps what was typed.
    await sprouts.evaluate(() => (window as unknown as { bean: Window["bean"] }).bean.openComponent("routines", { view: "signals", signal: "ci" }));
    const ci = sprouts.locator('[data-signal="ci"]');
    await expect(ci).toHaveClass(/bean-dash-signal--lit/);
    await ci.getByRole("button", { name: "Edit ci" }).click();
    await ci.getByLabel("Value of ci").fill("ok");
    await ci.getByRole("button", { name: "Save" }).click();
    await expect(ci.getByRole("button", { name: "Set anyway" })).toBeVisible();
    await expect(ci.getByLabel("Value of ci")).toHaveValue("ok");
    await ci.getByRole("button", { name: "Keep current" }).click();
    await expect(ci).toBeFocused();
    expect((await callsOf("boardSet")).at(-1)).toEqual([{ action: "set", key: "ci", version: 3, value: "ok" }]);

    const settings = await open("settings");
    const key = settings.locator('input[type="password"]');
    await expect(key).toHaveAttribute("placeholder", "Saved on me@box — type to replace");
    await expect(key).toHaveValue("");
    await expect(settings.locator(".bean-settings-row-label", { hasText: "Model name" })).toBeVisible();
    for (const gone of ["System controls", "Terminal", "Editor"]) {
      await expect(settings.locator(".bean-settings-row-label", { hasText: new RegExp(`^${gone}$`) })).toHaveCount(0);
    }
    // No reachability hint over SSH (not a remote op), and no DM toggles anywhere (#1184).
    await expect(settings.locator(".bean-settings-home-dm")).toHaveCount(0);
    // #1538: a new core runs bot Start — the click is an invoke on the core, and the button comes back once it settles.
    const start = settings.getByRole("button", { name: "Start" }).first();
    await start.click();
    await expect.poll(() => callsOf("chatopsStart")).toEqual([["discord"]]);
    await expect(start).toBeEnabled();
    // #1537: naming a known conversation runs on the core.
    const general = settings.locator('[data-destination="discord:c1"]');
    await general.getByRole("button", { name: "Name" }).click();
    await general.getByRole("textbox", { name: "Destination name" }).fill("Team chat");
    await general.getByRole("textbox", { name: "Destination name" }).press("Enter");
    await expect.poll(() => callsOf("destinationsName")).toEqual([["discord", "c1", "Team chat"]]);
    // Save patches only what was edited here: a field changed on the core meanwhile keeps its value.
    await settings.locator('input[placeholder="gpt-4o-mini"]').fill("gpt-remote-2");
    await settings.getByRole("button", { name: "Save" }).click();
    await expect(settings.getByRole("button", { name: "Saved ✓" })).toBeVisible();
    const calls = (await readFile(`${log}.calls`, "utf8")).trim().split("\n").map((l) => JSON.parse(l) as { op: string; args: unknown[] });
    const saves = calls.filter((c) => c.op === "saveConfig");
    expect(saves).toHaveLength(1);
    expect(saves[0]!.args[0]).toEqual({ model: "gpt-remote-2" });

    // #1440: work on the core in a task chat → its bubbles on the avatar.
    const chatVisible = (): Promise<boolean | undefined> => app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith("/chat.html"))?.isVisible());
    await chat.bringToFront();
    await startTaskChat(chat);
    const shown = chat.locator(".bean-chat:not([hidden])");
    await shown.locator(".bean-input--composer").fill("work");
    await shown.locator(".bean-send").click();
    await expect(avatar.locator('.bean-bubble[data-id^="chat:"]')).toContainText("Thinking…");
    await expect(shown.locator(".bean-bubble--bean").first()).toContainText("remote echo: work"); // the live session's own row follows
    await expect(avatar.locator('.bean-bubble[data-id^="chat:"]')).toHaveCount(0);
    const liveBubble = avatar.locator('.bean-bubble[data-id="live:s1"]');
    await expect(liveBubble).toContainText("Claude Code · app");
    await expect(liveBubble.locator(".bean-bubble-line")).toHaveText("Waiting for you");
    await expect(avatar.locator(".bean-orb-badge")).toBeVisible();
    await expect(avatar.locator('.bean-bubble[data-id="t1"]')).toContainText("api");
    await expect(avatar.locator(".bean-bubble-stack")).not.toContainText("secret");
    // Back on Home, a draft left in the task chat: the close tucks the window, and the bubble brings it back on that chat.
    await shown.locator(".bean-input--composer").fill("half a thought");
    await chat.locator(".bean-chat-sidebar-home").click();
    await expect(chat.locator(".bean-chat-sidebar-home")).toHaveClass(/bean-chat-sidebar-home--active/);
    await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith("/chat.html"))!.close(); });
    await expect.poll(chatVisible).toBe(false);
    await avatar.locator(".bean-bubble-stack").dispatchEvent("pointerleave");
    await liveBubble.click();
    await expect.poll(chatVisible).toBe(true);
    await expect(chat.locator(".bean-chat-sidebar-home")).not.toHaveClass(/bean-chat-sidebar-home--active/);
    await expect(shown.locator(".bean-bubble--bean").first()).toContainText("remote echo: work");
    // A failed turn: a sticky bubble on that chat; its click clears it here, nothing sent to the core.
    await shown.locator(".bean-input--composer").fill("fail");
    await shown.locator(".bean-send").click();
    const failed = avatar.locator('.bean-bubble[data-id^="chat:error:"]');
    await avatar.locator(".bean-bubble-stack").dispatchEvent("pointerleave"); // the stack holds while hovered
    await expect(failed).toContainText("Failed — details in the chat"); // the error text stays in the chat
    await failed.click();
    await expect(failed).toHaveCount(0);
    // #1973: the link drops, and meanwhile ten other devices took the core's places: the bar says so, and it keeps trying.
    await writeFile(`${log}.core`, JSON.stringify({ dests: true, full: true }));
    await shown.locator(".bean-input--composer").fill("drop");
    await shown.locator(".bean-send").click();
    const bar = chat.locator(".bean-core-bar");
    await expect(bar).toContainText("10 devices are already connected to me@box. Disconnect one to continue.", { timeout: 10_000 });
    await expect(bar).not.toContainText("ssh-copy-id");
    await expect(bar.getByRole("button")).toHaveCount(0);
    await expect(shown.locator(".bean-input--composer")).toHaveAttribute("readonly", "");
    await writeFile(`${log}.core`, JSON.stringify({ dests: true }));
    await expect(bar).toBeHidden({ timeout: 15_000 });
    await expect(shown.locator(".bean-input--composer")).not.toHaveAttribute("readonly");
    await expect(shown.locator(".bean-bubble--bean").last()).toContainText("answered while you were away");
    expect((await readFile(`${log}.calls`, "utf8")).includes("dismissTask")).toBe(false);
  } finally {
    await app.close().catch(() => {});
    fake.close();
    await Promise.allSettled([homeDir, userDataDir, bin].map((d) => rm(d, { recursive: true, force: true })));
  }
});

// #1000: the core ran headless with no shell while the owner DMed it; a shell attaches, opens Home and
// sees those exchanges labelled with their surface, then a bot's ping brings the next one — once each.
// #1095: the chat and Skills windows open while the core is still connecting; their refused first
// pulls run again on attach, without reopening anything.
test("remote core: Home shows the owner's DM exchanges", async () => {
  const homeDir = await mkdtemp(join(tmpdir(), "bean-e2e-home-"));
  const userDataDir = await mkdtemp(join(tmpdir(), "bean-e2e-userdata-"));
  const bin = await mkdtemp(join(tmpdir(), "bean-e2e-bin-"));
  const log = join(bin, "ssh.log");
  await writeFile(join(bin, "ssh"), fakeSsh(log));
  const fake = await fakeCore(log);
  await chmod(join(bin, "ssh"), 0o755);
  await writeFile(join(userDataDir, "cores.json"), JSON.stringify({ selected: "r1", cores: [{ id: "r1", host: "me@box" }] }));
  await writeFile(`${log}.core`, JSON.stringify({ attachDelay: 4_000, mode: "v12" }));
  const app = await launchBean({ HOME: homeDir, PATH: `${bin}:${process.env.PATH ?? ""}` }, userDataDir);
  try {
    const avatar = await app.firstWindow();
    await expect(avatar.locator("#bean")).toHaveAttribute("title", "Bean on me@box");
    const open = async (kind: string): Promise<Page> => {
      const [w] = await Promise.all([
        app.waitForEvent("window"),
        avatar.evaluate((k) => (window as unknown as Bean).bean.openComponent(k), kind),
      ]);
      await w.waitForLoadState("domcontentloaded");
      return w;
    };
    const chat = await open("chat");
    const skills = await open("skills");
    await expect(chat.locator(".bean-core-bar")).toContainText("Connecting to me@box");
    await expect(chat.locator(".bean-core-bar")).toBeHidden({ timeout: 10_000 });
    await expect(skills.locator(".bean-skills-row-name", { hasText: "remote-skill" })).toBeVisible();
    await expect(chat.locator(".bean-chat-sidebar-home")).toHaveClass(/bean-chat-sidebar-home--active/);
    await expect(chat.locator(".bean-chat:not([hidden])")).not.toContainText("Couldn't open that chat");
    // Named after the core's persona, read over the wire (#1001).
    await expect(chat.locator(".bean-chat-sidebar-home-title")).toHaveText("Pip");
    await expect(avatar.locator("#bean")).toHaveAttribute("title", "Pip on me@box");
    const shown = chat.locator(".bean-chat:not([hidden])");
    await expect(shown.locator(".bean-dm .bean-bubble--user").first()).toContainText("written on the bus");
    await expect(shown.locator(".bean-dm-via").first()).toHaveText("via Discord");
    await expect(shown).toContainText("noted from the bus");
    await expect(shown).toContainText("now part of this conversation — Bean remembers them");
    // The ping: the next exchange, labelled; nothing already shown repeats.
    await expect(shown.locator(".bean-dm-via", { hasText: "via Teams" })).toBeVisible();
    await expect(shown.locator(".bean-dm .bean-bubble--user").last()).toContainText("and one from Teams");
    await expect(shown.getByText("noted from the bus")).toHaveCount(1);
    // The core is newer: a kind of row this Bean doesn't know says what it is, with nothing to press.
    const unknown = shown.locator(".bean-chat-unknown-row");
    await expect(unknown).toContainText("A hologram of the trip plan");
    await expect(unknown).toContainText("Update Bean on this device");
    await expect(unknown.getByRole("button")).toHaveCount(0);
  } finally {
    await app.close().catch(() => {});
    fake.close();
    await Promise.allSettled([homeDir, userDataDir, bin].map((d) => rm(d, { recursive: true, force: true })));
  }
});

// #1588: over a remote shell, an owner's live Discord thread opens as a desk chat linked to it (chatAdopt over the wire).
test("remote core: an owner's live Discord thread opens as a linked desk chat", async () => {
  const homeDir = await mkdtemp(join(tmpdir(), "bean-e2e-home-"));
  const userDataDir = await mkdtemp(join(tmpdir(), "bean-e2e-userdata-"));
  const bin = await mkdtemp(join(tmpdir(), "bean-e2e-bin-"));
  const log = join(bin, "ssh.log");
  await writeFile(join(bin, "ssh"), fakeSsh(log));
  const fake = await fakeCore(log);
  await chmod(join(bin, "ssh"), 0o755);
  await writeFile(join(userDataDir, "cores.json"), JSON.stringify({ selected: "r1", cores: [{ id: "r1", host: "me@box" }] }));
  await writeFile(`${log}.core`, JSON.stringify({ adopt: true, discord: true }));
  const app = await launchBean({ HOME: homeDir, PATH: `${bin}:${process.env.PATH ?? ""}` }, userDataDir);
  try {
    const avatar = await app.firstWindow();
    await whenAttached(avatar);
    const [chat] = await Promise.all([
      app.waitForEvent("window"),
      avatar.evaluate(() => (window as unknown as Bean).bean.openComponent("chat")),
    ]);
    await chat.waitForLoadState("domcontentloaded");
    // A bare open lands on Home first (.memory/convention-e2e-tiers.md, #1043): pick the row after that.
    await expect(chat.locator(".bean-chat-sidebar-home")).toHaveClass(/bean-chat-sidebar-home--active/);
    const row = chat.locator(".bean-chat-sidebar-row", { hasText: "Fix CI" });
    await expect(row.locator(".bean-chat-sidebar-link")).toBeVisible();
    await row.locator(".bean-chat-sidebar-open").click();
    const shown = chat.locator(".bean-chat:not([hidden]):not(.bean-chat--synced)");
    await expect(shown).toContainText("fix it from my phone");
    await expect(shown).toContainText("Claude Code session from #Fix CI");
    await expect(chat.locator(".bean-chat--synced")).toHaveCount(0);
    const calls = (await readFile(`${log}.calls`, "utf8")).trim().split("\n").map((l) => JSON.parse(l) as { op: string; args: unknown[] });
    expect(calls.find((c) => c.op === "chatAdopt")?.args[0]).toBe("th-9");
    expect(calls.some((c) => c.op === "syncedChatGet")).toBe(false);
  } finally {
    await app.close().catch(() => {});
    fake.close();
    await Promise.allSettled([homeDir, userDataDir, bin].map((d) => rm(d, { recursive: true, force: true })));
  }
});

// #838: updating the remote core from About — an older core's refusal, the busy list, apply → the core
// restarts → the reattached handshake's version, and a core that never comes back.
test("remote core: update the core from About", async () => {
  const homeDir = await mkdtemp(join(tmpdir(), "bean-e2e-home-"));
  const userDataDir = await mkdtemp(join(tmpdir(), "bean-e2e-userdata-"));
  const bin = await mkdtemp(join(tmpdir(), "bean-e2e-bin-"));
  const log = join(bin, "ssh.log");
  const setCore = (state: object): Promise<void> => writeFile(`${log}.core`, JSON.stringify(state));
  await writeFile(join(bin, "ssh"), fakeSsh(log));
  const fake = await fakeCore(log);
  await chmod(join(bin, "ssh"), 0o755);
  await setCore({ version: "1.0.0", mode: "old" });
  await writeFile(join(userDataDir, "cores.json"), JSON.stringify({ selected: "r1", cores: [{ id: "r1", host: "me@box" }] }));
  const app = await launchBean({ HOME: homeDir, PATH: `${bin}:${process.env.PATH ?? ""}` }, userDataDir);
  const errors: string[] = [];
  app.on("window", (p) => { p.on("pageerror", (e) => errors.push(`${p.url()}: ${e.message}`)); });
  try {
    const avatar = await app.firstWindow();
    await whenAttached(avatar);
    await expect(avatar.locator("#bean")).toHaveAttribute("title", "Pip on me@box");
    const open = async (kind: string): Promise<Page> => {
      const [w] = await Promise.all([app.waitForEvent("window"), avatar.evaluate((k) => (window as unknown as Bean).bean.openComponent(k), kind)]);
      await w.waitForLoadState("domcontentloaded");
      return w;
    };

    // #1532: an older core (no `ops` in its handshake): Sprouts and Dashboard read what it runs, say what
    // it doesn't, and the shell never sends it an op outside the v9 set — no unhandled refusal anywhere.
    const sprouts = await open("routines");
    await expect(sprouts.locator('.bean-routines-section[data-section="!archived"]')).toBeVisible();
    await expect(sprouts.locator(".bean-routines-catalog-error, .bean-routines-list-error")).toHaveCount(0);
    // #1671: it has a group, but this core can't pause one: no switch, no control.
    await expect(sprouts.locator(".bean-routines-rail-view")).toHaveCount(0);
    const dashboard = await open("dashboard");
    // #1786: nor the Desk.
    await expect(dashboard.getByRole("button", { name: "Desk" })).toBeDisabled();
    await expect(dashboard.locator("main")).toContainText("This core is too old for that — update it in About.");
    await expect(dashboard.getByRole("button", { name: "Open Sprouts" })).toBeVisible();
    // #1537: no proposals op on an older core — the skill list loads, the inbox tab stays hidden.
    const skills = await open("skills");
    await expect(skills.locator(".bean-skills-row-name", { hasText: "remote-skill" })).toBeVisible();
    await expect(skills.locator(".bean-skills-proposals-tab")).toHaveCount(0);
    // #1529: an older core runs only getPersona — the persona shows read-only, without the memory reads; Notes say where they are.
    const persona = await open("persona");
    await expect(persona.locator(".bean-persona-name")).toHaveText("Pip");
    await expect(persona.locator(".bean-memory-search")).toHaveCount(0);
    await expect(persona.locator("body")).toContainText("The persona and memories can be edited only on the core's machine.");
    await persona.getByRole("button", { name: "Recent", exact: true }).click();
    await expect(persona.locator(".bean-memory-empty")).toHaveText("This core is too old for that — update it in About.");
    const notes = await open("notes");
    await expect(notes.locator(".bean-panel-empty-text")).toHaveText(/core's machine/);
    // #1670: an older core's Sprouts has no Signals; its deep link says why, with nothing to press.
    await expect(sprouts.locator("[data-signals-row]")).toHaveCount(0);
    await sprouts.evaluate(() => (window as unknown as { bean: Window["bean"] }).bean.openComponent("routines", { view: "signals", signal: "ci" }));
    await expect(sprouts.locator(".bean-dash-signals")).toContainText("This core ignores holds and handoffs");
    await expect(sprouts.locator(".bean-dash-signals .bean-routines-todo-link")).toHaveCount(0);
    // #1668: refused in the shell, never sent.
    expect(await dashboard.evaluate(() => (window as unknown as { bean: Window["bean"] }).bean.boardList({ section: "signals" }).then(() => "answered", (e: Error) => e.message)))
      .not.toBe("answered");
    const sent = (await readFile(`${log}.calls`, "utf8")).trim().split("\n").map((l) => (JSON.parse(l) as { op: string }).op);
    expect(sent.filter((op) => !LEGACY_V9_OPS.includes(op))).toEqual([]);
    expect(errors).toEqual([]);

    const [about] = await Promise.all([
      app.waitForEvent("window"),
      avatar.evaluate(() => (window as unknown as Bean).bean.openComponent("about")),
    ]);
    await about.waitForLoadState("domcontentloaded");
    const section = about.locator(".bean-about-core");
    await expect(section.locator(".bean-about-version")).toHaveText("Core on me@box · v1.0.0");

    // A core from before the update ops refuses them like any unknown op.
    await section.getByRole("button", { name: "Check core for updates" }).click();
    await expect(section).toContainText("This core predates remote update — run install.sh on it once.");

    // Busy: the list, then Stop them and update → the core restarts on the new version.
    await setCore({ version: "1.0.0", latest: "1.1.0", busy: ["delegate bean", "delegate api", "sprout Morning"], next: "no-check" });
    await section.getByRole("button", { name: "Check again" }).click();
    await expect(section).toContainText("Core version 1.1.0 is available.");
    await expect(section).toContainText("Running on the core: 2 delegates, sprout Morning");
    await expect(section.getByRole("button", { name: "Not now" })).toBeVisible();
    await section.getByRole("button", { name: "Stop them and update" }).click();
    await expect(section).toContainText("Core updated to v1.1.0.", { timeout: 15_000 });
    await expect(section.locator(".bean-about-version")).toHaveText("Core on me@box · v1.1.0");
    const applies = (await readFile(`${log}.calls`, "utf8")).trim().split("\n").map((l) => JSON.parse(l) as { op: string; args: unknown[] })
      .filter((c) => c.op === "coreUpdateApply");
    expect(applies.map((c) => c.args)).toEqual([[true]]);

    // #1786: that one has workList, but its rows don't name their run: still no Desk.
    await expect(dashboard.getByRole("button", { name: "Desk" })).toBeDisabled();
    await expect(dashboard.locator("main")).toContainText("This core is too old for that — update it in About.");
    expect((await readFile(`${log}.calls`, "utf8")).includes('"workList"')).toBe(false);

    // #1741: that one runs handoffs but not `then: check`: no button to add one, and a saved one can be removed.
    await sprouts.locator(".bean-routines-row", { hasText: "chain" }).click();
    await sprouts.locator('[data-recipe-edit="report"]').click();
    const handoffs = sprouts.locator(".bean-routines-handoffs");
    await expect(handoffs).toContainText("checks nightly");
    await expect(handoffs).toContainText("This core can't check other sprouts");
    await expect(handoffs.getByRole("button", { name: "+ Then start another sprout…" })).toBeVisible();
    await expect(handoffs.getByRole("button", { name: "+ Then check a watch…" })).toHaveCount(0);
    await handoffs.getByRole("button", { name: "Remove handoff 1" }).click();
    await sprouts.getByRole("button", { name: "Save sprout" }).click();
    const savedSprouts = async (): Promise<{ name: string; then?: unknown }[]> => (await readFile(`${log}.calls`, "utf8")).trim().split("\n")
      .map((l) => JSON.parse(l) as { op: string; args: { name: string; then?: unknown }[] }).filter((c) => c.op === "routinesSave").map((c) => c.args[0]!);
    await expect.poll(async () => (await savedSprouts()).map((r) => r.name)).toEqual(["chain"]);
    expect((await savedSprouts())[0]!.then).toBeUndefined();

    // A core that doesn't come back within two minutes: the rollback command.
    await setCore({ version: "1.1.0", latest: "1.2.0", mode: "gone" });
    await section.getByRole("button", { name: "Check again" }).click();
    await about.clock.install();
    await section.getByRole("button", { name: "Update core" }).click();
    await expect(section.getByRole("button", { name: "Restarting core…" })).toBeVisible();
    // The two-minute timer is armed only once the apply reply lands, which can be after
    // "Restarting core…" shows — so fast-forward again until it has fired.
    await expect(async () => {
      await about.clock.fastForward(2 * 60_000 + 1_000);
      await expect(section).toContainText("Core didn't come back after updating.", { timeout: 500 });
    }).toPass({ timeout: 10_000 });
    await expect(section.locator(".bean-cores-command")).toHaveText("ssh me@box /usr/local/bin/bean-core rollback");
  } finally {
    await app.close().catch(() => {});
    fake.close();
    await Promise.allSettled([homeDir, userDataDir, bin].map((d) => rm(d, { recursive: true, force: true })));
  }
});
