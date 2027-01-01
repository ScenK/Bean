import { describe, expect, it, test } from "vitest";
import * as contract from "../src/contract.js";
import { argsOk, buildHandshake, checkHandshake, CONTRACT_VERSION, contractRange, guard, negotiateContract, WORK_TEXT_MAX, workActionGuard } from "../src/contract.js";
import { coreSupportsOp, LEGACY_V9_OPS, SHELL_REMOTE_OPS } from "../src/legacy-ops.js";
import { REMOTE_OPS } from "../src/remote.js";

describe("handshake (#807)", () => {
  it("round-trips a host's handshake", () => {
    const h = buildHandshake("1.2.3", "darwin", ["pty", "pathOpen"]);
    expect(h).toEqual({ contract: CONTRACT_VERSION, minContract: 11, maxContract: 11, core: "1.2.3", platform: "darwin", capabilities: ["pty", "pathOpen"] });
    expect(checkHandshake(JSON.parse(JSON.stringify(h)))).toEqual({ ok: true, handshake: h });
  });

  it("reports a contract version mismatch as such, apart from a malformed reply", () => {
    const newer = { contract: 12, minContract: 12, maxContract: 13, core: "9.0.0", platform: "linux", capabilities: [] };
    expect(checkHandshake(newer)).toEqual({
      ok: false, reason: "version", older: "shell", message: expect.stringMatching(/core speaks v12\.\.13, the shell speaks v11\. .*update the Bean app/),
    });
    expect(checkHandshake({ contract: 10, core: "0.9.0", platform: "linux", capabilities: [] })).toEqual({
      ok: false, reason: "version", older: "core", message: expect.stringMatching(/core speaks v10, .*The core is older/),
    });
    expect(checkHandshake(undefined)).toMatchObject({ ok: false, reason: "malformed" });
    expect(checkHandshake({ ...buildHandshake("1", "darwin", []), capabilities: [7] })).toMatchObject({ ok: false, reason: "malformed" });
  });

  it("reads a contract range: ordered integers around `contract`, absent ends = `contract` (#1883)", () => {
    expect(contractRange({ contract: 10 })).toEqual({ min: 10, max: 10 });
    expect(contractRange({ contract: 11, minContract: 10 })).toEqual({ min: 10, max: 11 });
    expect(contractRange({ contract: 10, minContract: 10, maxContract: 11 })).toEqual({ min: 10, max: 11 });
    for (const bad of [
      {}, { contract: "10" }, { contract: 10.5 }, { contract: 0 }, { contract: 10, minContract: 0 }, { contract: 10, minContract: 11 },
      { contract: 10, maxContract: 9 }, { contract: 11, minContract: 12, maxContract: 10 }, { contract: 10, minContract: null }, { contract: 10, maxContract: "11" },
    ]) {
      expect(contractRange(bad)).toBeUndefined();
      expect(checkHandshake({ core: "1", platform: "linux", capabilities: [], ...bad })).toMatchObject({ ok: false, reason: "malformed" });
    }
  });

  it("negotiates the newest version both speak, else names the older peer (#1883)", () => {
    const r = (min: number, max = min) => ({ min, max });
    expect(negotiateContract(r(11, 12), r(10, 11))).toEqual({ ok: true, contract: 11 });
    expect(negotiateContract(r(10, 11), r(11, 12))).toEqual({ ok: true, contract: 11 });
    expect(negotiateContract(r(10, 12), r(10, 12))).toEqual({ ok: true, contract: 12 });
    expect(negotiateContract(r(10, 11), r(10))).toEqual({ ok: true, contract: 10 });
    expect(negotiateContract(r(11), r(10))).toMatchObject({ ok: false, older: "shell" });
    expect(negotiateContract(r(10), r(11, 12))).toMatchObject({ ok: false, older: "core" });
    // A shell on 10..11 keeps the negotiated version, and the core's own range.
    expect(checkHandshake({ contract: 12, minContract: 11, maxContract: 12, core: "1", platform: "linux", capabilities: [] }, r(10, 11)))
      .toMatchObject({ ok: true, handshake: { contract: 11, minContract: 11, maxContract: 12 } });
  });

  it("drops a capability this shell doesn't know instead of refusing the core (#838)", () => {
    expect(checkHandshake({ ...buildHandshake("1", "darwin", ["pty"]), capabilities: ["pty", "teleport"] }))
      .toEqual({ ok: true, handshake: buildHandshake("1", "darwin", ["pty"]) });
  });

  it("guards check arity and shallow shape", () => {
    const { str, num, obj, arr, opt, nullable } = guard;
    expect(argsOk([str, opt(num)], ["a"])).toBe(true);
    expect(argsOk([str], ["a", "b"])).toBe(false);
    expect(argsOk([obj], [[]])).toBe(false);
    expect(argsOk([obj], [null])).toBe(false);
    expect(argsOk([num], [Number.NaN])).toBe(false);
    expect(argsOk([arr(str), nullable(str)], [["a"], null])).toBe(true);
    expect(argsOk([arr(str)], [["a", 1]])).toBe(false);
  });
});

describe("additive v9 handshake fields (#1531)", () => {
  const base = buildHandshake("1", "linux", []);
  const check = (extra: Record<string, unknown>) => checkHandshake({ ...base, ...extra });

  it("omits absent fields and keeps the present ones through the wire", () => {
    expect(buildHandshake("1", "linux", [], {})).toEqual(base);
    const h = buildHandshake("1", "linux", [], { ops: ["getModel"], tz: "America/Chicago", desktopNotify: false, textDocuments: true });
    expect(checkHandshake(JSON.parse(JSON.stringify(h)))).toEqual({ ok: true, handshake: h });
    expect(check({})).toEqual({ ok: true, handshake: base });
    // The contract checked against is the one kept, not this build's.
    expect(checkHandshake({ ...base, contract: 7, minContract: 7, maxContract: 7 }, { min: 7, max: 7 })).toMatchObject({ ok: true, handshake: { contract: 7 } });
  });

  it("dedupes ops, keeps an explicit [] and refuses out-of-bounds lists", () => {
    expect(check({ ops: ["a", "b", "a"] })).toMatchObject({ ok: true, handshake: { ops: ["a", "b"] } });
    expect(check({ ops: [] })).toMatchObject({ ok: true, handshake: { ops: [] } });
    for (const ops of ["a", [""], ["x".repeat(65)], [1], Array.from({ length: 513 }, (_, i) => `op${i}`)]) {
      expect(check({ ops })).toMatchObject({ ok: false, reason: "malformed" });
    }
    expect(check({ ops: Array.from({ length: 512 }, (_, i) => `op${i}`) })).toMatchObject({ ok: true });
  });

  it("validates tz as a real zone and desktopNotify as a boolean", () => {
    expect(check({ tz: "Europe/London" })).toMatchObject({ ok: true, handshake: { tz: "Europe/London" } });
    for (const tz of ["Not/AZone", "", "x".repeat(129), 5]) expect(check({ tz })).toMatchObject({ ok: false, reason: "malformed" });
    expect(check({ desktopNotify: true })).toMatchObject({ ok: true, handshake: { desktopNotify: true } });
    expect(check({ desktopNotify: "yes" })).toMatchObject({ ok: false, reason: "malformed" });
    expect(check({ textDocuments: true })).toMatchObject({ ok: true, handshake: { textDocuments: true } });
    expect(check({ textDocuments: "yes" })).toMatchObject({ ok: false, reason: "malformed" });
  });

  it("handoffCheck (#1740): round-trips true and false, absent stays absent, anything else is malformed", () => {
    for (const handoffCheck of [true, false]) {
      const h = buildHandshake("1", "linux", [], { handoffCheck });
      expect(h).toEqual({ ...base, handoffCheck });
      expect(checkHandshake(JSON.parse(JSON.stringify(h)))).toEqual({ ok: true, handshake: h });
    }
    expect(base).not.toHaveProperty("handoffCheck");
    expect(check({})).toEqual({ ok: true, handshake: base });
    for (const handoffCheck of ["yes", 1, null]) expect(check({ handoffCheck })).toMatchObject({ ok: false, reason: "malformed" });
  });

  it("workRows (#1786): round-trips, absent stays absent, anything else is malformed", () => {
    const h = buildHandshake("1", "linux", [], { workRows: true });
    expect(checkHandshake(JSON.parse(JSON.stringify(h)))).toEqual({ ok: true, handshake: { ...base, workRows: true } });
    expect(base).not.toHaveProperty("workRows");
    expect(check({ workRows: "yes" })).toMatchObject({ ok: false, reason: "malformed" });
  });

  it("coreSupportsOp: advertised ops, else the legacy v9 set; [] grants none; the shell's allowlist narrows", () => {
    expect(coreSupportsOp(undefined, "getModel")).toBe(false);
    expect(coreSupportsOp(base, "translate")).toBe(true);
    expect(coreSupportsOp(base, "futureOp")).toBe(false);
    expect(coreSupportsOp({ ...base, ops: [] }, "getModel")).toBe(false);
    expect(coreSupportsOp({ ...base, ops: ["futureOp"] }, "futureOp")).toBe(true);
    expect(coreSupportsOp({ ...base, ops: ["futureOp"] }, "futureOp", new Set(["getModel"]))).toBe(false);
  });

  it("the shell's op list is exactly this build's REMOTE_OPS; the legacy set is the 56 v9 ops", () => {
    expect([...SHELL_REMOTE_OPS].sort()).toEqual(Object.keys(REMOTE_OPS).sort());
    expect(LEGACY_V9_OPS).toHaveLength(56);
    expect(Object.isFrozen(LEGACY_V9_OPS)).toBe(true);
  });

  it("a core without the work ops (#1784) is told apart by the capability check", () => {
    for (const op of ["workList", "workGet", "workAct", "workFile"]) {
      expect(coreSupportsOp(base, op)).toBe(false);
      expect(coreSupportsOp({ ...base, ops: ["boardList"] }, op, new Set(SHELL_REMOTE_OPS))).toBe(false);
      expect(coreSupportsOp({ ...base, ops: Object.keys(REMOTE_OPS) }, op, new Set(SHELL_REMOTE_OPS))).toBe(true);
    }
  });

  it("the actions that start or stop work (#1785) are checked field by field", () => {
    for (const ok of [{ kind: "sendBack", entryId: "e", text: "x" }, { kind: "acceptAndTicket", entryId: "e", text: "x" }, { kind: "retry", entryId: "e" }, { kind: "runAnyway", entryId: "e" }, { kind: "stop", entryId: "e" }, { kind: "stop", entryId: "e", all: true }, { kind: "answer", entryId: "e", choices: [0, null], note: "x" }, { kind: "answer", entryId: "e", choices: [1] }, { kind: "combine", into: "w" }]) expect(workActionGuard(ok)).toBe(true);
    for (const bad of [{ kind: "combine" }, { kind: "combine", into: "w", entryId: "e" }, { kind: "sendBack", entryId: "e" }, { kind: "sendBack", entryId: "e", text: "x", to: "dev" }, { kind: "sendBack", entryId: "e", text: "x".repeat(WORK_TEXT_MAX + 1) }, { kind: "retry" }, { kind: "stop", entryId: "e", all: "yes" }, { kind: "answer", entryId: "e" }, { kind: "answer", entryId: "e", choices: ["0"] }, { kind: "answer", entryId: "e", choices: [0.5] }, { kind: "answer", entryId: "e", choices: Array(11).fill(0) }, { kind: "answer", entryId: "e", choices: [0], note: "x".repeat(WORK_TEXT_MAX + 1) }]) expect(workActionGuard(bad)).toBe(false);
  });

  it("v11 (#1891): a v10 core is refused, a v11..12 one is spoken to in v11, and no core is asked for the retired ops", () => {
    expect(CONTRACT_VERSION).toBe(11);
    const at = (contract: number, min = contract, max = contract) => checkHandshake({ ...base, contract, minContract: min, maxContract: max });
    expect(at(10)).toMatchObject({ ok: false, reason: "version", older: "core" });
    expect(at(12, 11, 12)).toMatchObject({ ok: true, handshake: { contract: 11, maxContract: 12 } });
    for (const op of [
      "chatThreadSave", "chatMainSince", "chatBoundSince", "rememberOnClose", "chatIncognito",
      "chat", "chatStop", "delegateStart", "delegateCancel", "delegateRevoke", "chatSproutRun", "chatTodoDispatch",
      "sendToDestination", "routineDraftSave", "chatBoardConfirm", "chatGroupPauseConfirm", // #1928, the last four never in a v9 core
      "liveStart", "liveSend", "liveStop", "liveInterrupt", "liveResume", "planStart", "planControl", "deskContinue", // #1952
      "liveBotSteer", "liveBoundAttach", "liveBoundSelect", "planGraduate", "planReassign", "chatStageImage", // #1952, never in a v9 core
    ]) {
      expect(REMOTE_OPS).not.toHaveProperty(op);
      expect(coreSupportsOp({ ...base, ops: [op] }, op, new Set(SHELL_REMOTE_OPS))).toBe(false);
    }
  });

  it("a chat's first request says how private the chat already is (#1891)", () => {
    const send = { chatId: "a0000000-0000-4000-8000-000000000001", mountId: "m1", clientMsgId: "a0000000-0000-4000-8000-000000000002", message: "hi", source: "typed" };
    expect(argsOk(REMOTE_OPS.roomSend!.args, [{ ...send, create: { incognito: true, notSaved: true } }])).toBe(true);
    expect(argsOk(REMOTE_OPS.roomSend!.args, [{ ...send, create: { notSaved: "yes" } }])).toBe(false);
  });
});

test("room requests: ids are UUIDs, a since comes whole, limits are bounded, nothing extra", () => {
  const key = { chatId: "a0000000-0000-4000-8000-000000000001", incarnation: "a0000000-0000-4000-8000-000000000002" };
  const cursor = { ...key, rev: 3 };
  expect([key, { ...key, rev: 1 }, { ...key, chatId: "home" }].map(contract.roomKeyGuard)).toEqual([true, false, false]);
  expect([cursor, { ...cursor, rev: -1 }, { ...cursor, rev: 1.5 }].map(contract.roomCursorGuard)).toEqual([true, false, false]);
  const m = { mountId: "m" };
  expect([m, { ...m, sinceIncarnation: key.incarnation, sinceRev: 0, tailLimit: 500 }].every(contract.roomSubscribeGuard)).toBe(true);
  expect([{}, { ...m, sinceRev: 0 }, { ...m, sinceIncarnation: key.incarnation }, { ...m, tailLimit: 0 }, { ...m, tailLimit: 501 }, { ...m, x: 1 }].some(contract.roomSubscribeGuard)).toBe(false);
  const intent = (i: unknown): boolean => contract.roomIntentGuard({ ...cursor, clientMsgId: key.chatId, intent: i });
  const good = [
    { type: "setNote", noteSlug: null }, { type: "setIncognito", on: true }, { type: "react", target: "r", reaction: "heart" }, { type: "cardDismiss", cardId: "c" },
    { type: "cardEdit", cardId: "c", edits: { kind: "note", title: "t", body: "b" } }, { type: "cardEdit", cardId: "c", edits: { kind: "delegate", prompt: "p", projectPath: "/p", cli: "codex" } },
    { type: "retryDismiss", rowId: "r" }, { type: "delegateRetry", cardId: "c", newCardId: "d" }, { type: "planCancel", cardId: "c" }, { type: "memoryUndo", rowId: "r" },
    { type: "forgotUndo", rowId: "r" }, { type: "continuedPointer", surface: "discord", conversationId: "1", title: "t", partial: false },
  ];
  expect(good.map(intent)).toEqual(good.map(() => true));
  const bad = [
    { type: "reply", text: "forged" }, { type: "react", target: "r", reaction: "shush" }, { type: "cardDismiss", cardId: "" }, { type: "cardDismiss", cardId: "c", state: "saved" },
    { type: "cardEdit", cardId: "c", edits: { kind: "delegate", prompt: "p", projectPath: "/p", cli: "bash" } }, { type: "cardEdit", cardId: "c", edits: { kind: "note", title: "t", body: "b", slug: "x" } },
  ];
  expect(bad.some(intent)).toBe(false);
  expect(contract.roomIntentGuard({ ...cursor, intent: good[0] })).toBe(false);
  // A linked note's name rides in every `meta`: held short wherever a client names one.
  const ids = { chatId: key.chatId, mountId: "m", clientMsgId: key.chatId, message: "x" };
  const named = (noteSlug: string): boolean[] => [
    intent({ type: "setNote", noteSlug }), contract.roomSendGuard({ ...ids, source: "typed", create: { noteSlug } }), contract.roomAgentSendGuard({ ...ids, to: ["claude"], noteSlug }),
  ];
  expect([named("n".repeat(256)), named("n".repeat(257))]).toEqual([[true, true, true], [false, false, false]]);
  expect(contract.homeMarkSeenGuard("post-1") && contract.homeSeenGuard({ pending: 0 }) && contract.roomDeletedGuard({ ...key, reason: "private" })).toBe(true);
  expect(contract.roomDeletedGuard({ ...key, reason: "gone" }) || contract.homeMarkSeenGuard(7)).toBe(false);
});
