import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseAttention } from "../src/attention.js";
import {
  argsOk, attachDeviceGuard, bridgeAckGuard, bridgeGuard, checkHandshake, contractRange, guard, homeSeenGuard, nameList, roomDeletedGuard, roomIntentReplyGuard, roomListChangeGuard, roomPageGuard, roomPushGuard,
  roomSubscribedGuard, type Guard,
} from "../src/contract.js";
import { encodeFrame, frameReader, REMOTE_OPS } from "../src/remote.js";

// The same files ios/BeanLink's FrameCodecTests.swift reads: both sides must agree on every byte.
const fixture = (name: string): string => readFileSync(new URL(`./fixtures/wire/${name}`, import.meta.url), "utf8");

type Msg = Record<string, unknown>;
const golden = fixture("frames.txt").split("\n").filter((l) => l && !l.startsWith("#")).map((line) => {
  const [name, header] = line.split(" ", 2) as [string, string];
  const body = line.slice(name.length + header.length + 2);
  return { name, header, body, msg: JSON.parse(body) as Msg };
});
const read = (chunks: Buffer[]): { frames: unknown[]; error?: string } => {
  const frames: unknown[] = [];
  let error: string | undefined;
  const reader = frameReader((m) => frames.push(m), (why) => { expect(error).toBeUndefined(); error = why; });
  for (const c of chunks) reader(c);
  reader.end();
  return { frames, ...(error !== undefined ? { error } : {}) };
};

// What BeanLink's Ops.swift reads out of each op's answer. The contract has guards for some; the rest are of this test, as the desktop takes the handlers' types on trust.
const { str, num, bool, arr, opt, nullable, oneOf, either, shape, exact } = guard;
const none: Guard = (v) => v === undefined;
const cursor = { chatId: str, incarnation: str, rev: num };
const refused = shape({ refused: str, code: opt(str), actedBy: opt(str) });
const done = either(exact({ ok: oneOf(true) }), refused);
const answers: Record<string, Guard> = {
  chatAttach: none, roomSubscribe: roomSubscribedGuard, roomLoadOlder: roomPageGuard, roomIntent: roomIntentReplyGuard, homeMarkSeen: homeSeenGuard, homePending: num,
  roomUnsubscribe: exact({ ok: oneOf(true) }), roomLive: done, roomPlan: done, roomStop: done, roomQueue: done,
  roomSend: either(shape({ ...cursor, state: oneOf("running", "queued") }), refused),
  roomCard: either(shape({ ...cursor, accepted: oneOf(true) }), shape({ accepted: oneOf(false), reason: str, actedBy: opt(str) })),
  roomAgentSend: either(shape({ ...cursor, legs: arr(shape({ agent: str, state: oneOf("starting", "sent", "queued", "refused"), reason: opt(str) })) }), refused),
  roomStageImage: either(shape({ ok: oneOf(true), id: str, label: num }), done),
  roomDocument: either(shape({ ok: oneOf(true), document: opt(shape({ id: str, name: str, size: num })) }), refused),
  chatPreviewFile: either(
    shape({ kind: oneOf("text"), path: str, name: str, content: str, truncated: bool, lineRange: opt(shape({ start: num, end: num })) }),
    shape({ kind: oneOf("image"), path: str, name: str, dataUrl: str }), shape({ kind: oneOf("binary"), reason: str }), shape({ kind: oneOf("error"), message: str }),
  ),
  chatRelease: none, chatAdopt: either(shape({ id: str, title: str }), shape({ missing: oneOf(true) })),
  chatThreadList: arr(shape({ id: str, title: str, updatedAt: str, agents: arr(str), starred: bool, groupName: nullable(str), home: opt(bool), linkedTo: opt(str) })),
  chatThreadSearch: arr(shape({ id: str, excerpt: str })), chatThreadStar: opt(str), chatThreadRename: opt(str),
  chatThreadDelete: either(shape({ deleted: oneOf(true) }), shape({ openOn: arr(str) }), shape({ running: oneOf(true), reason: str })),
  syncedChatList: arr(shape({ surface: str, conversationId: str, kind: str, title: str, updatedAt: str, live: bool, liveCli: opt(str), resumable: bool, archived: bool, adoptable: bool, boundDesktopId: opt(str) })),
  syncedChatGet: arr(shape({ role: oneOf("user", "bean", "agent", "status"), text: str, name: opt(str), agent: opt(str) })),
  pushRegister: none, pushUnregister: none, translate: str, availableClis: arr(str), getPersona: shape({ name: str, tags: arr(str) }),
  listSkills: arr(shape({ name: str, description: str, enabled: opt(bool), target: opt(str) })), listProjects: arr(shape({ name: str, path: str, skills: opt(arr(str)) })),
  availableModels: arr(shape({ id: str, label: str, availableOn: arr(str), effortsByCli: opt(shape({ claude: opt(shape({ efforts: arr(str), defaultEffort: opt(str) })) })) })),
  workGet: either(shape({ gone: oneOf(true) }), shape({
    entries: arr(either(shape({ kind: oneOf("leg", "question", "verdict") }), shape({ kind: oneOf("plan"), payload: shape({
      planId: str, steps: arr(shape({ id: str, who: str })), statuses: arr(str), rounds: arr(num), current: num, state: str, expired: opt(oneOf(true)),
    }) }))),
  })),
  routinesList: arr(shape({ name: str, description: opt(str), enabled: bool, cron: opt(str), todoDriven: opt(bool), projects: opt(arr(str)), steps: arr(shape({ kind: str })) })),
  routinesState: (v) => arr(shape({
    running: bool, runningCount: num, history: arr(shape({ id: opt(str), startedAt: str, finishedAt: str, status: oneOf("ok", "failed", "needs-attention"), digest: str })),
    queue: opt(shape({ pending: num, running: num })), unreadable: opt(shape({ file: str, error: str })),
  }))(Object.values(v as Msg)),
  routinesRunNow: either(shape({ started: oneOf(true) }), shape({ started: oneOf(false), reason: str })), routineStop: none,
  routinesAttempts: arr(shape({ stepIndex: num, stepId: opt(str), round: num, kind: str, cli: opt(str), ok: bool, verdict: opt(str), output: str, truncated: opt(bool) })),
  listNotes: arr(shape({ slug: str, title: str, body: str, project: opt(str), updated: str, version: num, source: str, openCount: num, starred: bool, archivedAt: opt(str) })),
  saveNote: str, archiveNote: none, starNote: none, noteImage: opt(str), saveNoteImage: str,
};
/** `call-roomSend.full` → `roomSend`. */
const opOf = (name: string): string | undefined => { const op = /^(?:call|result)-(\w+)/.exec(name)?.[1]; return op !== undefined && Object.hasOwn(REMOTE_OPS, op) ? op : undefined; };

describe("golden frames", () => {
  it.each(golden)("$name", ({ header, body, msg }) => {
    const bytes = Buffer.concat([Buffer.from(header, "hex"), Buffer.from(body, "utf8")]);
    expect(read([bytes])).toEqual({ frames: [msg] });
    expect(encodeFrame(msg)!.subarray(0, 4).toString("hex")).toBe(header);
    expect(read([encodeFrame(msg)!])).toEqual({ frames: [msg] });
  });

  it("each op a phone's typed helper has: its call and its answer", () => {
    const named = (type: string): string[] => [...new Set(golden.filter((g) => g.name.startsWith(`${type}-`)).flatMap((g) => opOf(g.name) ?? []))].sort();
    expect(named("call")).toEqual(Object.keys(answers).sort());
    expect(named("result")).toEqual(named("call"));
    for (const { name, msg } of golden) {
      if (!opOf(name)) continue;
      if (msg.type === "call") expect(msg.op, name).toBe(opOf(name));
      else expect([name, answers[opOf(name)!]!(msg.value)]).toEqual([name, true]);
    }
  });

  // The fixtures are what a v11 peer really sends, not what this file thinks it does.
  it("each is a frame of the contract, and every type is there", () => {
    const { isSafeInteger } = Number;
    const handshake = (m: Msg): boolean => { const c = checkHandshake(m.handshake); return c.ok || c.reason === "version"; };
    const valid: Record<string, Guard> = {
      bridge: bridgeGuard, bridgeAck: bridgeAckGuard, room: roomPushGuard, roomDeleted: roomDeletedGuard,
      attach: (v) => { const m = v as Msg; return contractRange(m) !== undefined && attachDeviceGuard(m.device) && (m.features === undefined || nameList(m.features, 32) !== undefined); },
      attached: (v) => checkHandshake((v as Msg).handshake).ok && isSafeInteger((v as Msg).generation),
      call: (v) => argsOk(REMOTE_OPS[(v as Msg).op as string]!.args, (v as Msg).args as unknown[]),
      result: (v) => { const m = v as Msg; return isSafeInteger(m.id) && (m.ok === true || typeof m.error === "string"); },
      update: (v) => typeof (v as Msg).force === "boolean" || typeof ((v as Msg).result as Msg).status === "string",
      push: (v) => isSafeInteger((v as Msg).seq),
      event: (v) => (v as Msg).kind !== "threads" || roomListChangeGuard((v as Msg).payload),
      error: (v) => typeof (v as Msg).message === "string" && ((v as Msg).handshake === undefined || handshake(v as Msg)),
      heartbeat: (v) => (v as Msg).foreground === undefined || parseAttention(v) !== undefined,
      resume: (v) => typeof (v as Msg).acks === "object", detach: () => true,
      busy: () => true, revoked: () => true, hologram: () => true, // an older core's, and one nobody knows yet
    };
    for (const { name, msg } of golden) if (msg.type === "result" && !opOf(name) && msg.value != null) expect([name, roomSubscribedGuard(msg.value)]).toEqual([name, true]);
    expect(golden.filter(({ msg }) => !valid[msg.type as string]?.(msg)).map((g) => g.name)).toEqual([]);
    expect(new Set(golden.map((g) => g.msg.type))).toEqual(new Set(Object.keys(valid)));
  });

  it("half an emoji is sent as the replacement character, a whole one and a written-out escape as they are", () => {
    const { header, body } = golden.find((g) => g.name === "cut-emoji")!;
    expect(encodeFrame({ type: "error", message: "cut \ud83d" })!.toString("latin1")).toBe(Buffer.concat([Buffer.from(header, "hex"), Buffer.from(body)]).toString("latin1"));
    expect(read([encodeFrame({ "k\ud83d": "\udc00\\\ud83d" })!]).frames).toEqual([{ "k\uFFFD": "\uFFFD\\\uFFFD" }]);
    for (const text of ["🏔️", String.raw`\ud83d`]) expect(read([encodeFrame({ text })!]).frames).toEqual([{ text }]);
  });
});

describe("golden streams", () => {
  const errors: Record<string, RegExp> = { empty: /^empty frame$/, oversized: /over the .* cap/, malformed: /^malformed frame$/, truncated: /ended inside a frame/ };
  it.each(JSON.parse(fixture("streams.json")) as { name: string; chunks: string[]; frames: string[]; error?: string }[])("$name", ({ chunks, frames, error }) => {
    const got = read(chunks.map((c) => Buffer.from(c, "hex")));
    expect(got.frames).toEqual(frames.map((f) => JSON.parse(f) as unknown));
    if (error === undefined) expect(got.error).toBeUndefined();
    else expect(got.error).toMatch(errors[error]!);
  });
});
