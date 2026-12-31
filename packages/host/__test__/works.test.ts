import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { expect, test, vi } from "vitest";
import { addTodo, bindWork, dbFile, openLeg, settleLeg, storeFile, WORK_FILE_MAX_BYTES, workFilesDir, type WorkDetail, type WorkFileData, type WorkPage } from "@bean/core";
import { buildHandshake, CONTRACT_VERSION } from "../src/contract.js";
import { createHost } from "../src/host.js";
import { attachStdio } from "../src/attach-stdio.js";
import { encodeFrame, frameReader, listenRemote } from "../src/remote.js";

// #1784: the same works on the local core and through the real socket and bridge.
test("reads a live step, a hold, a verdict and a 10 MB file, locally and over the wire", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bean-works-"));
  chmodSync(dir, 0o700);
  mkdirSync(join(dir, "routines"));
  const go = join(dir, "go");
  const save = (name: string, command: string, more: object = {}): void => writeFileSync(join(dir, "routines", `${name}.json`), JSON.stringify({
    name, enabled: true, cron: "0 9 1 1 *", todoDriven: true, steps: [{ kind: "command", command: "true" }, { kind: "command", command }], sinks: {}, ...more,
  }));
  save("slow", `while [ ! -e '${go}' ]; do sleep 0.05; done`, { asks: { for: "accept", sendTo: "guarded" } });
  save("guarded", "true", { requires: [{ mode: "needs", key: "ci", is: "green" }] });
  const quit: (() => void)[] = [];
  const host = await createHost({
    dir, builtinDir: dir, push: vi.fn(), onJobs: vi.fn(), notification: { name: "x", available: () => false, send: vi.fn(async () => {}) },
    isChatClient: () => false, onQuit: (fn) => quit.push(fn), bots: { root: dir, onEvent: vi.fn(), onSynced: vi.fn() },
  });
  const server = await listenRemote(dir, { handshake: buildHandshake("1.0.0", "linux", []), attachments: host.attachments, handlers: host.handlers });
  quit.push(server.close);
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const waiting = new Map<unknown, (m: { ok: boolean; value: unknown; error?: string }) => void>();
  stdout.on("data", frameReader((m) => { const f = m as { type: string; id?: number }; waiting.get(f.id ?? f.type)?.(m as never); }, (why) => { throw new Error(why); }));
  void attachStdio(server.path, stdin, stdout);
  const send = (key: unknown, m: object) => new Promise<{ ok: boolean; value: unknown; error?: string }>((r) => { waiting.set(key, r); stdin.write(encodeFrame(m)!); });
  let id = 0;
  const call = async <T>(op: string, ...args: unknown[]): Promise<T> => {
    const m = await send(++id, { type: "call", id, op, args });
    if (!m.ok) throw new Error(m.error);
    return m.value as T;
  };
  /** The remote answer, once it equals the local one. */
  const moving = async (): Promise<WorkPage> => {
    const page = await call<WorkPage>("workList", { section: "moving" });
    expect(page).toEqual(await host.handlers.work.list({ section: "moving" }));
    return page;
  };
  try {
    await send("attached", { type: "attach", shellId: "3f1c2b4a-5d6e-4f70-8a9b-0c1d2e3f4a5b", contract: CONTRACT_VERSION });
    await vi.waitFor(() => expect(host.schedulerLease.held()).toBe(true));
    await addTodo(dbFile(dir), "slow", "Slow task");
    await new Promise((r) => setTimeout(r, 2)); // works made in the same millisecond have no fixed order
    await addTodo(dbFile(dir), "guarded", "Held task");
    expect((await moving()).queued).toEqual([{ routine: "slow", count: 1 }]);
    expect(await call("routinesRunNow", "slow")).toEqual({ started: true });
    await vi.waitFor(async () => expect((await moving()).items).toMatchObject([
      { title: "Held task", hold: { text: "needs ci = green (never set)", canForce: true } },
      { title: "Slow task", running: { who: "command", step: 2, steps: 2, startedAt: expect.any(String) } },
    ]), 10_000);
    writeFileSync(go, "");
    await vi.waitFor(async () => expect((await call<WorkPage>("workList", { section: "waiting" })).items).toMatchObject([{ title: "Slow task", ask: "accept", sendTo: { name: "guarded" } }]), 10_000);

    const row = (await call<WorkPage>("workList", { section: "waiting" })).items[0]!;
    const db = new DatabaseSync(dbFile(dir));
    mkdirSync(workFilesDir(dir), { recursive: true });
    const path = join(workFilesDir(dir), "staged");
    writeFileSync(path, Buffer.alloc(WORK_FILE_MAX_BYTES, 7));
    expect(storeFile(db, row.entryId!, { path, name: "walk.mp4", kind: "mp4", bytes: WORK_FILE_MAX_BYTES })).toBe(true);
    const detail = await call<Exclude<WorkDetail, { gone: true }>>("workGet", row.id);
    const file = await call<Exclude<WorkFileData, { missing: true }>>("workFile", row.id, detail.files[0]!.id);
    expect(file.mime).toBe("video/mp4");
    expect(Buffer.from(file.data, "base64").equals(Buffer.alloc(WORK_FILE_MAX_BYTES, 7))).toBe(true);

    await expect(call("workAct", row.id, { kind: "accept", entryId: row.entryId, force: true })).rejects.toThrow(/Malformed/);
    settleLeg(db, openLeg(db, row.id, { routine: "slow", asks: "accept" }), "ok");
    expect(await call("workAct", row.id, { kind: "accept", entryId: row.entryId })).toMatchObject({ refused: "This changed while you were looking" });
    const { work } = await call<{ work: { entryId: string } }>("workGet", row.id);
    expect(await call("workAct", row.id, { kind: "accept", entryId: work.entryId })).toMatchObject({ ok: true, work: { closeReason: "accepted" } });
    expect((await host.handlers.work.list({ section: "recent" })).items).toMatchObject([{ id: row.id }]);
    // #1795: what announced that run finds the same work, by the record's id or by its start.
    const [record] = (await host.handlers.routines.state()).slow!.history;
    for (const run of [{ runId: record!.id! }, { routine: "slow", startedAt: record!.startedAt }]) {
      expect((await call<WorkPage>("workList", { section: "run", run })).items).toMatchObject([{ id: row.id, closeReason: "accepted" }]);
    }
    expect((await call<WorkPage>("workList", { section: "run", run: { routine: "slow", startedAt: "2020-01-01T00:00:00.000Z" } })).items).toEqual([]);
    await expect(call("workList", { section: "run", run: { routine: "slow" } })).rejects.toThrow(/Malformed/);
    expect(existsSync(server.path)).toBe(true);
    db.close();
  } finally {
    stdin.end();
    for (const fn of quit) fn();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

// #1785: the stop handle is the live run's own, and a stopped run shows as such.
test("stops the run of a work, only after naming the others it works on, and sends work back", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bean-works-"));
  mkdirSync(join(dir, "routines"));
  const save = (name: string, command: string, more: object = {}): void => writeFileSync(join(dir, "routines", `${name}.json`), JSON.stringify({
    name, enabled: true, cron: "0 9 1 1 *", todoDriven: true, steps: [{ kind: "command", command }], sinks: {}, ...more,
  }));
  save("slow", "sleep 30");
  save("check", "true", { asks: { for: "accept", sendTo: "dev" } });
  save("dev", "true");
  const quit: (() => void)[] = [];
  const host = await createHost({
    dir, builtinDir: dir, push: vi.fn(), onJobs: vi.fn(), notification: { name: "x", available: () => false, send: vi.fn(async () => {}) },
    isChatClient: () => false, onQuit: (fn) => quit.push(fn), bots: { root: dir, onEvent: vi.fn(), onSynced: vi.fn() },
  });
  const { work, routines } = host.handlers;
  const db = new DatabaseSync(dbFile(dir));
  try {
    await vi.waitFor(() => expect(host.schedulerLease.held()).toBe(true));
    const todo = await addTodo(dbFile(dir), "slow", "Shared task");
    const other = bindWork(db, { title: "Other" }).id;
    openLeg(db, other, { routine: "slow", todoId: todo.id });
    expect(await routines.runNow("slow")).toEqual({ started: true });
    const row = await vi.waitFor(async () => {
      const w = (await work.list({ section: "moving" })).items.find((x) => x.title === "Shared task");
      expect(w?.running).toBeDefined();
      return w!;
    }, 10_000);
    const detail = await work.get(row.id);
    const entryId = "entries" in detail ? detail.entries.at(-1)!.id : "";
    expect(await work.act(row.id, { kind: "stop", entryId })).toMatchObject({ others: [{ id: other, title: "Other" }] });
    expect(await work.act(row.id, { kind: "stop", entryId, all: true })).toMatchObject({ ok: true });
    await vi.waitFor(async () => expect((await work.list({ section: "waiting" })).items.map((w) => [w.title, w.reason]).sort()).toEqual([
      ["Other", "You stopped this at step 1"], ["Shared task", "You stopped this at step 1"],
    ]), 10_000);

    const checked = bindWork(db, { title: "Checked" }).id;
    const leg = openLeg(db, checked, { routine: "check", asks: "accept" });
    settleLeg(db, leg, "ok");
    expect(await work.act(checked, { kind: "sendBack", entryId: leg, text: "Use blue" })).toMatchObject({ ok: true, started: "started" });
    await vi.waitFor(async () => expect(await work.get(checked)).toMatchObject({ work: { ask: "accept", sendTo: { name: "dev" } } }), 10_000);
  } finally {
    db.close();
    for (const fn of quit) fn();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
