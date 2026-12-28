import { describe, expect, it } from "vitest";
import { argsOk, buildHandshake, checkHandshake, CONTRACT_VERSION, guard, WORK_TEXT_MAX, workActionGuard } from "../src/contract.js";
import { coreSupportsOp, LEGACY_V9_OPS, SHELL_REMOTE_OPS } from "../src/legacy-ops.js";
import { REMOTE_OPS } from "../src/remote.js";

describe("handshake (#807)", () => {
  it("round-trips a host's handshake", () => {
    const h = buildHandshake("1.2.3", "darwin", ["pty", "pathOpen"]);
    expect(h).toEqual({ contract: CONTRACT_VERSION, core: "1.2.3", platform: "darwin", capabilities: ["pty", "pathOpen"] });
    expect(checkHandshake(JSON.parse(JSON.stringify(h)))).toEqual({ ok: true, handshake: h });
  });

  it("reports a contract version mismatch as such, apart from a malformed reply", () => {
    const newer = { ...buildHandshake("9.0.0", "linux", []), contract: CONTRACT_VERSION + 1 };
    expect(checkHandshake(newer)).toEqual({
      ok: false, reason: "version", message: expect.stringMatching(new RegExp(`core speaks v${CONTRACT_VERSION + 1}, this shell speaks v${CONTRACT_VERSION}`)),
    });
    expect(checkHandshake(undefined)).toMatchObject({ ok: false, reason: "malformed" });
    expect(checkHandshake({ ...buildHandshake("1", "darwin", []), capabilities: [7] })).toMatchObject({ ok: false, reason: "malformed" });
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
    expect(checkHandshake({ ...base, contract: 7 }, 7)).toMatchObject({ ok: true, handshake: { contract: 7 } });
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

  it("v10 (#1576): a v9 core is refused; chatBoundSince is advertised, never assumed of a legacy core", () => {
    expect(CONTRACT_VERSION).toBe(10);
    expect(checkHandshake({ ...buildHandshake("1", "linux", []), contract: 9 })).toMatchObject({ ok: false, reason: "version" });
    expect(LEGACY_V9_OPS).not.toContain("chatBoundSince");
    expect(coreSupportsOp(buildHandshake("1", "linux", []), "chatBoundSince")).toBe(false);
    expect(coreSupportsOp(buildHandshake("1", "linux", [], { ops: ["chatBoundSince"] }), "chatBoundSince")).toBe(true);
    expect(argsOk(REMOTE_OPS.chatBoundSince!.args, [0, "g1", "m1"])).toBe(true);
    expect(argsOk(REMOTE_OPS.chatBoundSince!.args, [0, 1, "m1"])).toBe(false);
  });
});
