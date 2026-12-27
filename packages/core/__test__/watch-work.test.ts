import { mkdtempSync, rmSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeDb, openDb } from "../src/db.js";
import { listTodos } from "../src/todo-store.js";
import type { WatchWork } from "../src/watch.js";
import { countSeen, isWatchSeeded, queueWatchItems, seedWatch, unseenIds } from "../src/watch-store.js";
import { addVerdict, getWork, listWorks } from "../src/work-store.js";

let dir: string;
let file: string;
let db: DatabaseSync;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bean-watch-work-"));
  file = join(dir, "bean.db");
  db = openDb(file);
});
afterEach(() => { closeDb(file); rmSync(dir, { recursive: true, force: true }); });

const item = (id: string, work?: WatchWork) => ({ id, text: `item ${id}`, ...(work ? { work } : {}) });
const titled = (title: string) => listWorks(db).items.filter((w) => w.title === title);

describe("watch items on their ticket's work (#1779)", () => {
  it("two watches with the same ref, under different ids, give one work with two legs", () => {
    const work = { ref: "o/r#1", title: "Ticket", url: "https://x.example/1" };
    queueWatchItems(file, "dev", [item("1", work)], { project: "Bean" });
    queueWatchItems(file, "review", [item("pr-9", work)]);
    const [w, ...others] = listWorks(db).items;
    expect(others).toEqual([]);
    expect(w).toMatchObject({ title: "Ticket", project: "Bean", state: "moving" });
    const { refs, entries } = getWork(db, w!.id)!;
    expect(refs).toEqual([{ ref: "o/r#1", url: "https://x.example/1" }]);
    expect(entries.map((e) => e.routine)).toEqual(["dev", "review"]);

    addVerdict(db, w!.id, { action: "accepted" });
    queueWatchItems(file, "dev", [item("2", work)]);
    expect(listWorks(db, { state: "moving" }).items).toMatchObject([{ followsId: w!.id }]);
  });

  it("a parent gets its own work, reused by a second child", () => {
    const parent = { ref: "o/r#1", title: "Epic" };
    queueWatchItems(file, "dev", [item("2", { ref: "o/r#2", title: "A", parent }), item("3", { ref: "o/r#3", title: "B", parent })]);
    const [epic, ...others] = titled("Epic");
    expect(others).toEqual([]);
    expect([titled("A")[0]?.parentId, titled("B")[0]?.parentId]).toEqual([epic!.id, epic!.id]);
  });

  it("an item without work gets one of its own, titled with its text", () => {
    queueWatchItems(file, "dev", [item("1"), item("2")]);
    expect(listWorks(db).items.map((w) => w.title).sort()).toEqual(["item 1", "item 2"]);
  });

  it.each([["a poll", undefined], ["Queue existing", "command:x"]])("a failed seen mark leaves no todo, leg or work: %s", async (_name, seed) => {
    if (seed === undefined) seedWatch(file, "dev", "command:x", []);
    db.exec("CREATE TRIGGER boom BEFORE INSERT ON watch_seen WHEN NEW.item_id = '2' BEGIN SELECT RAISE(ABORT, 'crash'); END");
    const queue = () => queueWatchItems(file, "dev", [item("1", { ref: "o/r#1", title: "Ticket" }), item("2")], { seed });
    expect(queue).toThrow("crash");
    expect([await listTodos(file, "dev"), listWorks(db).total, countSeen(file, "dev")]).toEqual([[], 0, 0]);
    expect(isWatchSeeded(file, "dev", "command:x")).toBe(seed === undefined);
    db.exec("DROP TRIGGER boom");
    queue();
    expect((await listTodos(file, "dev")).map((t) => t.text)).toEqual(["item 1", "item 2"]);
    expect(unseenIds(file, "dev", ["1", "2", "3"])).toEqual(["3"]);
    expect(isWatchSeeded(file, "dev", "command:x")).toBe(true);
  });
});
