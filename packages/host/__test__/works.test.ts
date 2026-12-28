import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { expect, test, vi } from "vitest";
import { addTodo, dbFile, openLeg, settleLeg, storeFile, WORK_FILE_MAX_BYTES, workFilesDir, type WorkDetail, type WorkFileData, type WorkPage } from "@bean/core";
import { buildHandshake, CONTRACT_VERSION } from "../src/contract.js";
import { createHost } from "../src/host.js";
import { attachStdio, encodeFrame, frameReader, listenRemote } from "../src/remote.js";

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
    expect(existsSync(server.path)).toBe(true);
    db.close();
  } finally {
    stdin.end();
    for (const fn of quit) fn();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
