// The one table rebuild in `openDb()` (#1738): handoff_events' CHECK learns `check`.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, expect, it } from "vitest";
import { closeDb, openDb } from "../src/db.js";

/** As shipped before `then: check`. */
const OLD_DDL = `CREATE TABLE IF NOT EXISTS handoff_events (
  id              TEXT PRIMARY KEY,
  source          TEXT NOT NULL,
  run_id          TEXT NOT NULL,
  edge_id         TEXT NOT NULL,
  target          TEXT NOT NULL,
  action          TEXT NOT NULL CHECK (action IN ('start', 'queue')),
  task            TEXT,
  source_todo_id  TEXT,
  correlation_id  TEXT NOT NULL,
  hop_count       INTEGER NOT NULL,
  dedupe_key      TEXT,
  created_by      TEXT,
  definition_hash TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('pending', 'starting', 'held', 'delivered', 'deduped', 'refused', 'failed')),
  reason          TEXT,
  target_todo_id  TEXT,
  hold_expires_at TEXT,
  created_at      TEXT NOT NULL,
  claimed_at      TEXT,
  settled_at      TEXT,
  UNIQUE (run_id, edge_id)
);
CREATE INDEX IF NOT EXISTS he_due ON handoff_events(status, created_at);
CREATE INDEX IF NOT EXISTS he_rate ON handoff_events(source, edge_id, claimed_at);`;
const COLUMNS = 20;

let dir: string;
let file: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "bean-he-")); file = join(dir, "bean.db"); });
afterEach(() => { closeDb(file); rmSync(dir, { recursive: true, force: true }); });

const all = (db: DatabaseSync) => db.prepare("SELECT rowid, * FROM handoff_events ORDER BY rowid").all();
const ddl = (db: DatabaseSync) => (db.prepare("SELECT sql FROM sqlite_master WHERE name = 'handoff_events'").get() as { sql: string }).sql;
const insert = (db: DatabaseSync, rowid: number, id: string, action: string, run = id) =>
  db.prepare(`INSERT INTO handoff_events (rowid, id, source, run_id, edge_id, target, action, correlation_id, hop_count, definition_hash, status, created_at)
    VALUES (?, ?, 'a', ?, 'e', 'b', ?, 'c', 1, 'h', 'pending', 't')`).run(rowid, id, run, action);

/** A current bean.db whose handoff_events is the old one, with a full row and rowid gaps. */
function legacy() {
  openDb(file);
  closeDb(file);
  const db = new DatabaseSync(file);
  db.exec(`DROP TABLE handoff_events; ${OLD_DDL}`);
  const names = (db.prepare("PRAGMA table_info(handoff_events)").all() as { name: string }[]).map((c) => c.name);
  expect(names).toHaveLength(COLUMNS);
  // Every column its own value, so a copy that mixes two up shows.
  const full: Record<string, string | number> = { ...Object.fromEntries(names.map((n) => [n, `v-${n}`])), action: "queue", status: "held", hop_count: 3 };
  db.prepare(`INSERT INTO handoff_events (rowid, ${names.join()}) VALUES (3, ${names.map(() => "?").join()})`).run(...names.map((n) => full[n]!));
  insert(db, 70, "aaa", "start");
  insert(db, 41, "zzz", "start");
  const rows = all(db);
  db.close();
  return rows;
}
function expectMigrated(rows: unknown[]): void {
  const db = openDb(file);
  expect(all(db)).toEqual(rows);
  expect(db.prepare("PRAGMA table_info(handoff_events)").all()).toHaveLength(COLUMNS);
  expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'handoff_events' AND name LIKE 'he_%' ORDER BY name").all()).toEqual([{ name: "he_due" }, { name: "he_rate" }]);
  expect(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'handoff_events_new'").get()).toBeUndefined();
  insert(db, 100, "new", "check");
  expect(() => insert(db, 101, "bad", "nope")).toThrow(/CHECK/);
  expect(() => insert(db, 101, "new", "check", "other")).toThrow(/UNIQUE/);
  expect(() => insert(db, 101, "other", "check", "new")).toThrow(/UNIQUE/);
}

it("a fresh bean.db takes check, and isn't rebuilt", () => {
  expect(ddl(openDb(file))).toMatch(/^CREATE TABLE handoff_events \(/); // a rebuilt one's name is quoted
  expectMigrated([]);
});

it("upgrades an old table with every row, rowid, constraint and index; once", () => {
  expectMigrated(legacy());
  const before = ddl(openDb(file));
  const version = () => openDb(file).prepare("PRAGMA schema_version").get();
  const v = version();
  closeDb(file);
  expect(version()).toEqual(v);
  expect(ddl(openDb(file))).toBe(before);
});

it("the previous build still opens an upgraded bean.db", () => {
  expectMigrated(legacy());
  closeDb(file);
  const old = new DatabaseSync(file);
  old.exec(OLD_DDL);
  insert(old, 200, "from-old", "start");
  const rows = all(old);
  old.close();
  expect(all(openDb(file))).toEqual(rows);
});

it("a failed rebuild changes nothing, isn't cached, and is tried again", () => {
  const rows = legacy();
  const raw = new DatabaseSync(file);
  raw.exec("CREATE VIEW v AS SELECT id FROM handoff_events"); // fails the rename, after the copy and the drop
  const before = ddl(raw);
  expect(() => openDb(file)).toThrow(/view v/);
  expect(() => openDb(file)).toThrow(/view v/);
  expect([ddl(raw), all(raw)]).toEqual([before, rows]);
  raw.exec("DROP VIEW v"); // would be locked out by a handle left mid-transaction
  raw.close();
  expectMigrated(rows);
});

it("processes opening an old bean.db at once: one rebuilds, the others see it done", async () => {
  const rows = legacy();
  const lock = new DatabaseSync(file);
  lock.exec("BEGIN IMMEDIATE");
  const opener = (tag: string) => new Promise<number | null>((resolve, reject) => {
    // Any store opens the db; appending 0 turns does only that.
    const proc = spawn(process.execPath, [join(import.meta.dirname, "fixtures", "conversation-writer.mjs"), "append", file, "c", "0", tag], { stdio: "inherit" });
    proc.on("error", reject);
    proc.on("exit", resolve);
  });
  const done = Promise.all([opener("a"), opener("b"), opener("c")]);
  await sleep(1_500); // all have found the old table and wait for the lock
  lock.exec("COMMIT");
  lock.close();
  expect(await done).toEqual([0, 0, 0]);
  expectMigrated(rows);
}, 30_000);
