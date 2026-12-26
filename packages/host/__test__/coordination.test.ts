import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, test, vi } from "vitest";
import type { HandoffRow, SignalEntry, SignalRejection } from "@bean/core";
import {
  argsOk, BOARD_PAGE_BYTES, boundStanding, buildBoardHandlers, createHost, REMOTE_OPS, STANDING_BYTES, type BoardDeps, type BoardPage, type RemoteDeps,
} from "../src/index.js";

const signal = (key: string, more: Partial<SignalEntry> = {}): SignalEntry => ({ key, value: "v", setBy: "s", updatedAt: "2026-12-01T00:00:00.000Z", version: 1, ...more });
const event = (id: string, target = "t"): HandoffRow => ({
  id, source: "a", runId: "r", edgeId: "e", target, action: "start", hopCount: 1, status: "delivered", createdAt: "2026-12-01T00:00:00.000Z", correlationId: "c", definitionHash: "h",
});
const board = (o: Partial<BoardDeps> = {}) => buildBoardHandlers({ signals: async () => [], events: () => [], rejections: () => [], change: () => ({ ok: true }), groups: () => [], hold: () => ({ ok: true }), ...o });

describe("boardList", () => {
  it("pages signals by key, 50 at a time unless asked", async () => {
    const signals = Array.from({ length: 120 }, (_, i) => signal(`k${String(i).padStart(3, "0")}`));
    const h = board({ signals: async () => signals });
    const first = await h.list({ section: "signals" });
    expect(first.items).toHaveLength(50);
    expect(first.next).toBe("k049");
    const rest = await h.list({ section: "signals", after: first.next!, limit: 100 }) as Extract<BoardPage, { section: "signals" }>;
    expect([rest.items.length, rest.items[0]?.key, rest.next]).toEqual([70, "k050", undefined]);
  });

  it("refuses a limit or cursor out of range", async () => {
    for (const limit of [0, 101, 1.5]) await expect(board().list({ section: "signals", limit })).rejects.toThrow(/limit/);
    await expect(board().list({ section: "events", after: "x".repeat(513) })).rejects.toThrow(/cursor/);
    await expect(board().list({ section: "events", after: "" })).rejects.toThrow(/cursor/);
  });

  it("keeps a page under 256 KiB, passes over a row too big for any page, and reaches every other one", async () => {
    const rows = Array.from({ length: 60 }, (_, i) => event(`e${i}`, "t".repeat(i === 3 ? BOARD_PAGE_BYTES : 10_000)));
    const h = board({ events: ({ after, limit }) => rows.slice(after === undefined ? 0 : rows.findIndex((r) => r.id === after) + 1).slice(0, limit) });
    const seen: string[] = [];
    let after: string | undefined;
    do {
      const page = await h.list({ section: "events", limit: 100, ...(after !== undefined ? { after } : {}) }) as Extract<BoardPage, { section: "events" }>;
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(BOARD_PAGE_BYTES);
      expect(page.items[0]).not.toHaveProperty("definitionHash");
      seen.push(...page.items.map((e) => e.id));
      after = page.next;
    } while (after !== undefined);
    expect(seen).toEqual(rows.filter((_, i) => i !== 3).map((r) => r.id));
  });

  it("lists a check handoff as one (#1740)", async () => {
    const h = board({ events: () => [{ ...event("c1"), action: "check" }] });
    expect(await h.list({ section: "events" })).toMatchObject({ section: "events", items: [{ id: "c1", source: "a", target: "t", action: "check" }] });
  });

  it("pages rejections by time, so one that repeats meanwhile doesn't lose the others", async () => {
    let rows: SignalRejection[] = ["1", "2", "3"].map((n) => ({ id: n, routine: "r", op: "set", key: "k", value: "v", sourceKind: "chat", count: 1, lastAt: `2026-12-0${n}T00:00:00.000Z` }));
    const h = board({ rejections: () => rows });
    const first = await h.list({ section: "rejections", limit: 1 }) as Extract<BoardPage, { section: "rejections" }>;
    expect(first.items.map((r) => r.id)).toEqual(["3"]);
    rows = rows.map((r) => (r.id === "3" ? { ...r, lastAt: "2026-12-09T00:00:00.000Z" } : r));
    expect((await h.list({ section: "rejections", after: first.next! })).items).toMatchObject([{ id: "2" }, { id: "1" }]);
  });
});

it("lists only the groups paused now, by name (#1671)", async () => {
  const groups = [{ group: "Ops", pausedAt: "t", version: 2 }, { group: "data", pausedAt: "t", version: 1 }, { group: "old", resumedAt: "t", version: 3 }];
  const h = board({ groups: () => groups });
  const first = await h.list({ section: "groups", limit: 1 });
  expect(first).toEqual({ section: "groups", items: [groups[1]], next: "data" });
  expect(await h.list({ section: "groups", after: "data" })).toEqual({ section: "groups", items: [groups[0]] });
});

it("boardSet answers a typed conflict and refuses an oversized change", () => {
  const change = vi.fn<BoardDeps["change"]>(() => ({ ok: false, current: signal("k") }));
  const h = board({ change });
  expect(h.set({ action: "clear", key: "k", version: 1 })).toEqual({ conflict: true, current: signal("k") });
  expect(() => h.set({ action: "set", key: "k", version: 1, value: "v", note: "n".repeat(5000) })).toThrow(/too large/);
  expect(change).toHaveBeenCalledOnce();
});

it("a standing stays within 1 KiB whatever its guards", () => {
  const blocked = Array.from({ length: 32 }, (_, i) => ({ guard: { mode: "needs" as const, key: `${"k".repeat(60)}${i}`, is: "v".repeat(40) }, why: "never-set" as const }));
  const out = boundStanding({ kind: "blocked", text: "é".repeat(4000), blocked, runningCount: 0 });
  expect(Buffer.byteLength(JSON.stringify(out))).toBeLessThanOrEqual(STANDING_BYTES);
  expect(out.blocked?.length).toBeGreaterThan(0);
  const small = { kind: "off" as const, text: "Paused", runningCount: 0 };
  expect(boundStanding(small)).toBe(small);
});

test("over the wire: the board, a held run's Drop, force, and switching a broken sprout off (#1668)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bean-board-"));
  mkdirSync(join(dir, "routines"));
  const save = (name: string, more: object): void => writeFileSync(join(dir, "routines", `${name}.json`), JSON.stringify({
    name, enabled: true, cron: "0 9 1 1 *", steps: [{ kind: "command", command: "true" }], sinks: {}, ...more,
  }));
  const broken = { name: "broken", enabled: true, cron: "0 9 1 1 *", steps: [{ kind: "command", command: "true" }], sinks: {}, requires: "nope" };
  save("guarded", { requires: [{ mode: "blockIf", key: "ci", is: "red" }] });
  save("broken", broken);
  writeFileSync(join(dir, "routines", "torn.json"), "{");
  const quit: (() => void)[] = [];
  const host = await createHost({
    dir, builtinDir: dir, push: vi.fn(), onJobs: vi.fn(), notification: { name: "x", available: () => false, send: vi.fn(async () => {}) },
    isChatClient: () => false, onQuit: (fn) => quit.push(fn), bots: { root: dir, onEvent: vi.fn(), onSynced: vi.fn() },
  });
  const call = async (op: string, ...args: unknown[]): Promise<unknown> => {
    if (!argsOk(REMOTE_OPS[op]!.args, args)) throw new Error("malformed");
    return JSON.parse(JSON.stringify(await REMOTE_OPS[op]!.run({ handlers: host.handlers } as RemoteDeps, -1 as never, ...args) ?? null));
  };
  try {
    await vi.waitFor(() => expect(host.schedulerLease.held()).toBe(true));
    const set = await call("boardSet", { action: "set", key: "ci", version: 0, value: "red" });
    expect(set).toMatchObject({ ok: true, signal: { key: "ci", value: "red", setBy: "owner" } });
    expect(await call("boardSet", { action: "set", key: "ci", version: 0, value: "green" })).toMatchObject({ conflict: true, current: { value: "red" } });
    expect(await call("boardList", { section: "signals" })).toMatchObject({ section: "signals", items: [{ key: "ci" }] });

    const state = await host.handlers.routines.state();
    expect(state.guarded?.standing).toMatchObject({ kind: "blocked", text: "Blocked · ci = red" });
    expect(state.broken?.standing?.kind).toBe("fix");
    expect(state["/torn.json"]?.unreadable).toMatchObject({ file: "torn.json" });

    // A group's pause overlays its sprouts without touching their files (#1671).
    save("grouped", { group: "Ops" });
    const file = readFileSync(join(dir, "routines", "grouped.json"), "utf8");
    const paused = await call("groupHold", { action: "pause", group: "ops", version: 0, until: null }) as { hold: { version: number } };
    expect(await call("boardList", { section: "groups" })).toMatchObject({ items: [{ group: "ops", version: paused.hold.version }] });
    expect((await host.handlers.routines.state()).grouped?.standing).toMatchObject({ kind: "group", text: "ops is paused" });
    expect(await call("routinesRunNow", "grouped")).toMatchObject({ started: false, blocked: { canForce: true } });
    expect(await call("groupHold", { action: "resume", group: "ops", version: 0 })).toMatchObject({ conflict: true, current: { group: "ops" } });
    expect(await call("groupHold", { action: "resume", group: "ops", version: paused.hold.version })).toMatchObject({ ok: true });
    expect((await host.handlers.routines.state()).grouped?.standing?.kind).toBe("scheduled");
    expect(readFileSync(join(dir, "routines", "grouped.json"), "utf8")).toBe(file);
    await expect(call("groupHold", { action: "pause", group: "ops", version: 0 })).rejects.toThrow("malformed");

    expect(await call("routinesRunNow", "guarded")).toMatchObject({ started: false, blocked: expect.anything() });
    expect(await call("routinesRunNow", "guarded", true)).toEqual({ started: true });
    await vi.waitFor(async () => expect((await host.handlers.routines.state()).guarded?.history).toHaveLength(1));
    expect(await call("routinesDropHeld", "guarded", "2026-12-01T09:00:00.000Z")).toBe(false);
    await expect(call("routinesDropHeld", "guarded")).rejects.toThrow("malformed");

    await expect(call("routinesSave", { ...broken, enabled: false, cron: "0 8 * * *" })).rejects.toThrow(/requires must be a list/);
    await call("routinesSave", { ...broken, enabled: false });
    expect(JSON.parse(readFileSync(join(dir, "routines", "broken.json"), "utf8"))).toMatchObject({ enabled: false, requires: "nope" });
  } finally {
    for (const fn of quit) fn();
  }
});
