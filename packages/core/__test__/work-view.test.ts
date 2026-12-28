import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { dbFile, workFilesDir } from "../src/config.js";
import type { SignalEntry } from "../src/coordination-types.js";
import { closeDb, openDb } from "../src/db.js";
import type { Routine } from "../src/routine-store.js";
import { locateWorkFile, readWorkFile, storeFile, WORK_FILE_MAX_BYTES, workFilePath, type WorkFileKind } from "../src/work-files.js";
import {
  addQuestion, addVerdict, bindWork, openLeg, openRunLegs, sendLegs, settleLeg, settleRunLegs,
  type LegAsk, type LegPayload, type SettledLegStatus,
} from "../src/work-store.js";
import { WORK_CHANGED, WORK_ENTRIES, WORK_PAGE, workAct, workGet, workList, type WorkAction, type WorkFacts, type WorkListFilter, type WorkRow } from "../src/work-view.js";

let dir: string;
let db: DatabaseSync;
let clock: number;
let facts: WorkFacts;
const T0 = Date.parse("2026-12-27T12:00:00.000Z");
/** Every write is one second after the last. */
const now = () => new Date((clock += 1000));

const sprout = (name: string, more: Partial<Routine> = {}): Routine =>
  ({ name, enabled: true, cron: "0 9 * * *", todoDriven: true, steps: [{ kind: "chat", instruction: "a" }, { kind: "delegate", instruction: "b", cli: "codex" }], sinks: {}, ...more }) as Routine;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bean-work-view-"));
  db = openDb(dbFile(dir));
  clock = T0;
  facts = { routines: [], signals: [], groups: [], running: () => undefined };
});
afterEach(() => { closeDb(dbFile(dir)); rmSync(dir, { recursive: true, force: true }); });

const make = (title = "Work", more: Partial<Parameters<typeof bindWork>[1]> = {}) => bindWork(db, { title, ...more }, now).id;
const run = (work: string, routine: string, asks?: LegAsk, status: SettledLegStatus = "ok", payload?: LegPayload) => {
  const leg = openLeg(db, work, { routine, status: "running", ...(asks ? { asks } : {}) }, now);
  settleLeg(db, leg, status, payload, now);
  return leg;
};
const list = (filter: WorkListFilter, cursor?: string) => workList(dir, filter, cursor, facts, new Date(clock));
const act = (id: string, action: WorkAction) => workAct(dir, id, action, facts, now);
const row = (id: string): WorkRow => {
  const got = workGet(dir, id, facts, new Date(clock));
  if ("gone" in got) throw new Error("gone");
  return got.work;
};
const addFile = (entry: string, name: string, kind: WorkFileKind, body: string | Buffer = "x") => {
  mkdirSync(workFilesDir(dir), { recursive: true });
  const path = join(workFilesDir(dir), `tmp-${name}`);
  writeFileSync(path, body);
  expect(storeFile(db, entry, { path, name, kind, bytes: body.length })).toBe(true);
  return (db.prepare("SELECT id FROM work_files ORDER BY rowid DESC LIMIT 1").get() as { id: string }).id;
};
const pages = (filter: WorkListFilter, between: () => void = () => {}): string[] => {
  const ids: string[] = [];
  let next: string | undefined;
  do {
    const p = list(filter, next);
    ids.push(...p.items.map((w) => w.id));
    next = p.next;
    if (next) between();
  } while (next);
  return ids;
};

describe("rows", () => {
  it("say why a work waits, for every ask and way to be stuck", () => {
    const outline = [{ who: "claude", label: "build", ok: true, step: 1 }, { who: "codex", label: "review", ok: false, step: 2 }];
    const reasons = (["failed", "needs-attention", "stopped", "interrupted"] as const).map((status) => {
      const w = make();
      const entryId = run(w, "dev", undefined, status, { outline, summary: "## boom\nmore" });
      expect(row(w)).toMatchObject({ state: "waiting", ask: "stuck", entryId, stuck: status === "needs-attention" ? "check" : status, leg: { id: entryId, routine: "dev" } });
      return row(w).reason;
    });
    expect(reasons).toEqual(["Review failed: boom", "Review said no", "You stopped this at step 2", "Bean stopped before this finished. Nothing was re-run."]);
    const offline = make(); // the runner's fallback digest, when no model could write one
    run(offline, "stock-sync", undefined, "failed", { outline: [{ who: "command", label: "ask-supplier", ok: false, step: 1 }], summary: 'supplier unreachable\n\nSprout "stock-sync" failed.' });
    expect(row(offline).reason).toBe("Ask-supplier failed: supplier unreachable");
    const cancelled = make();
    run(cancelled, "dev", undefined, "cancelled", { problem: "Removed from the queue" });
    expect(row(cancelled)).toMatchObject({ stuck: "cancelled", reason: "Removed from dev's queue" });
    const lost = make();
    run(lost, "dev", undefined, "failed", { problem: "Couldn't use all of its report" });
    expect(row(lost).reason).toBe("The run failed · Couldn't use all of its report");
    const refused = make();
    run(refused, "dev", "close", "ok", { problem: "Couldn't hand this on", problemAt: new Date(clock).toISOString() });
    expect(row(refused)).toMatchObject({ stuck: "handoff", reason: "Couldn't hand this on" });
    const report = make();
    run(report, "dev", "close", "ok", { problem: "Couldn't use all of its report" });
    expect(row(report).stuck).toBe("report");
    const asked = make();
    const q = addQuestion(db, asked, { title: "Q", questions: [{ text: "a?", options: [] }, { text: "b?", options: [] }] }, { routine: "triage" }, now);
    expect(row(asked)).toMatchObject({ ask: "decide", entryId: q, reason: "triage has 2 questions" });
    const stalled = make();
    run(stalled, "dev", "pass");
    expect(row(stalled)).toMatchObject({ state: "moving", reason: "dev finished. Waiting for the next sprout." });
    clock += 49 * 3_600_000;
    expect(row(stalled)).toMatchObject({ ask: "stuck", stuck: "stalled", reason: "Nothing has picked this up for 2 days", leg: { routine: "dev", finishedAt: expect.any(String) } });
  });

  it("carry the live step of their own run, and say when another process runs it", () => {
    facts = { ...facts, routines: [sprout("dev")], running: (id) => (id === "r1" ? { step: 1, steps: 2 } : undefined) };
    const w = make();
    openLeg(db, w, { routine: "dev", status: "running", runId: "r1" }, now);
    expect(row(w).running).toEqual({ who: "codex", step: 2, steps: 2, startedAt: new Date(clock).toISOString() });
    const other = make();
    openLeg(db, other, { routine: "dev", status: "running", runId: "r2" }, now);
    expect(row(other)).toMatchObject({ state: "moving", reason: "Running in another Bean process" });
    expect(row(other).running).toBeUndefined();
  });

  it("show a queued work only when its sprout is held, else count it", () => {
    const red: SignalEntry = { key: "quota", value: "low", setBy: "owner", updatedAt: new Date(T0).toISOString(), version: 1 };
    facts = { ...facts, routines: [sprout("dev", { requires: [{ mode: "blockIf", key: "quota", is: "low" }] }), sprout("docs")] };
    const ids = ["dev", "docs", "docs"].map((routine) => { const w = make(routine, { project: "P" }); openLeg(db, w, { routine }, now); return w; });
    expect(list({ section: "moving" })).toMatchObject({ items: [], queued: [{ routine: "docs", count: 2 }, { routine: "dev", count: 1 }] });
    facts = { ...facts, signals: [red] };
    expect(list({ section: "moving" })).toMatchObject({ items: [{ id: ids[0], hold: { text: "quota = low", canForce: true, signal: "quota" } }], queued: [{ routine: "docs", count: 2 }] });
    expect(list({ section: "moving", project: "Q" }).queued).toEqual([]);
    facts = { ...facts, routines: [sprout("dev", { enabled: false }), sprout("docs")] };
    expect(list({ section: "moving" }).items).toMatchObject([{ id: ids[0], queued: true, leg: { routine: "dev" }, hold: { text: "dev is turned off, so this won't start.", canForce: false, off: true } }]);
  });

  it("names the signal that a handoff on hold waits on, while it does", () => {
    const w = make();
    settleLeg(db, openLeg(db, w, { routine: "dev", status: "running", runId: "r1" }, now), "ok", { handoff: "pending" }, now);
    db.prepare("INSERT INTO handoff_events (id, source, run_id, edge_id, target, action, correlation_id, hop_count, definition_hash, status, reason, created_at) VALUES ('h', 'dev', 'r1', 'e', 'docs', 'start', 'c', 1, 'x', 'held', 'on hold', ?)").run(now().toISOString());
    sendLegs(db, "h", "r1", undefined, now);
    facts = { ...facts, routines: [sprout("dev"), sprout("docs", { requires: [{ mode: "needs", key: "ci", is: "ok" }] })] };
    expect(row(w).hold).toEqual({ text: "docs: on hold", canForce: false, signal: "ci" });
    facts = { ...facts, signals: [{ key: "ci", value: "ok", setBy: "owner", updatedAt: now().toISOString(), version: 1 }] };
    expect(row(w).hold).toEqual({ text: "docs: on hold", canForce: false });
  });

  it("name where a send-back goes and why it can't", () => {
    facts = { ...facts, routines: [sprout("check", { asks: { for: "accept", sendTo: "dev" } })] };
    const w = make();
    run(w, "check", "accept");
    const problemWith = (...dev: Routine[]) => { facts = { ...facts, routines: [facts.routines[0]!, ...dev] }; return row(w).sendTo; };
    expect(problemWith()).toEqual({ name: "dev", problem: "was deleted" });
    expect(problemWith(sprout("dev"))).toEqual({ name: "dev" });
    expect(problemWith(sprout("dev", { enabled: false }))).toEqual({ name: "dev" });
    expect(problemWith(sprout("dev", { todoDriven: false }))).toEqual({ name: "dev", problem: "doesn't take tasks" });
    expect(problemWith(sprout("dev", { until: "2026-12-26T00:00:00Z" }))).toEqual({ name: "dev", problem: "has ended" });
    expect(problemWith(sprout("dev", { enabled: false, until: "2025-01-01" }))).toEqual({ name: "dev", problem: "is archived" });
    // Without a declared one: where the last send-back went.
    addVerdict(db, w, { action: "sent-back", to: "docs" }, now);
    run(w, "plain");
    facts = { ...facts, routines: [sprout("plain"), sprout("docs")] };
    expect(row(w)).toMatchObject({ ask: "accept", sendTo: { name: "docs" } });
  });

  it("carry the ticket, the open children and the newest image", () => {
    const child = bindWork(db, { ref: "o/r#2", title: "Child", parent: { ref: "o/r#1", title: "Epic", url: "https://x/1" } }, now);
    const leg = run(child.parentId!, "dev", "accept", "ok", { summary: "Done" });
    addFile(leg, "a.png", "png");
    const newest = addFile(leg, "b.jpg", "jpg", "xyz");
    addFile(leg, "c.mp4", "mp4");
    expect(row(child.parentId!)).toMatchObject({ ref: "o/r#1", url: "https://x/1", summary: "Done", openChildren: [{ id: child.id, ref: "o/r#2", title: "Child" }], thumb: { fileId: newest, bytes: 3 } });
    expect(row(child.id)).not.toHaveProperty("bytes");
    expect(workGet(dir, child.parentId!, facts)).toMatchObject({ older: 0, entries: [{ id: leg }], children: [{ id: child.id }], files: [{ name: "a.png" }, { name: "b.jpg" }, { name: "c.mp4" }] });
    act(child.id, { kind: "dismiss" });
    expect(row(child.parentId!).openChildren).toEqual([]);
  });
});

it("workGet cuts to the newest entries, and says so for a work that is gone", () => {
  const w = make();
  const ids = Array.from({ length: WORK_ENTRIES + 3 }, () => run(w, "dev", "pass"));
  const got = workGet(dir, w, facts, new Date(clock));
  expect(got).toMatchObject({ older: 3 });
  expect("entries" in got && got.entries.map((e) => e.id)).toEqual(ids.slice(3));
  expect(workGet(dir, "nope", facts)).toEqual({ gone: true });
});

describe("lists", () => {
  it("order what waits by ask, then oldest first, and count it by project whatever the filter", () => {
    expect(list({ section: "waiting" }).trackedSince).toBeUndefined();
    const read = make("read", { project: "P" }); run(read, "a", "read");
    expect(list({ section: "waiting", project: "Q" }).trackedSince).toBe(new Date(T0 + 1000).toISOString());
    const accept = make("accept"); run(accept, "a", "accept");
    const stuck = make("stuck", { project: "P" }); run(stuck, "a", undefined, "failed");
    const stuck2 = make("stuck2", { project: "P" }); run(stuck2, "a", undefined, "failed");
    expect(list({ section: "waiting" }).items.map((w) => w.title)).toEqual(["stuck", "stuck2", "accept", "read"]);
    expect(list({ section: "waiting", project: "Q" })).toMatchObject({ items: [], waiting: [{ project: "P", count: 3 }, { count: 1 }] });
  });

  it("keep work with no ending set out, but count it", () => {
    const declared = make("declared"); run(declared, "a", "close");
    for (let i = 0; i < 2; i++) run(make(`b${i}`), "butler");
    const chain = make("chain"); run(chain, "a", "pass"); run(chain, "docs");
    const kept = list({ section: "recent" });
    expect(kept.items.map((w) => w.title)).toEqual(["declared"]);
    expect(kept).toMatchObject({ hidden: 3, undeclared: [{ routine: "butler", count: 2 }, { routine: "docs", count: 1 }] });
    expect(list({ section: "library", undeclared: true })).toMatchObject({ hidden: 0, items: { length: 4 } });
    clock += 25 * 3_600_000;
    expect(list({ section: "recent" })).toMatchObject({ items: [], undeclared: [] });
    expect(list({ section: "recent", since: new Date(T0).toISOString() }).items).toHaveLength(1);
    expect(() => list({ section: "recent", since: "soon" })).toThrow("since");
  });

  it("filter by kind and search titles, refs and summaries", () => {
    const accepted = make("Alpha", { ref: "o/r#7" }); act(accepted, { kind: "accept", entryId: run(accepted, "a", "accept", "ok", { summary: "Shipped the Login page" }) });
    const report = make("Report"); act(report, { kind: "done", entryId: run(report, "a", "read") });
    const auto = make("Auto"); run(auto, "a", "close");
    const dropped = make("Dropped"); addQuestion(db, dropped, { title: "Q", questions: [] }, {}, now); act(dropped, { kind: "dismiss" });
    const titles = (f: Partial<WorkListFilter>) => list({ section: "library", ...f }).items.map((w) => w.title);
    expect(titles({ kind: "accepted" })).toEqual(["Alpha"]);
    expect(titles({ kind: "reports" })).toEqual(["Report"]);
    expect(titles({ kind: "auto" })).toEqual(["Auto"]);
    expect(titles({ kind: "unfinished" })).toEqual(["Dropped"]);
    expect(titles({ kind: "decisions" })).toEqual(["Dropped"]);
    expect(titles({ q: "login" })).toEqual(["Alpha"]);
    expect(titles({ q: "R#7" })).toEqual(["Alpha"]);
    expect(titles({ q: "rep" })).toEqual(["Report"]);
    expect(titles({})).toEqual(["Dropped", "Auto", "Report", "Alpha"]);
  });

  it.each(["waiting", "moving", "library"] as const)("page %s without skipping or repeating, with equal keys and while work closes", (section) => {
    const same = () => new Date(T0);
    const add = () => {
      const id = bindWork(db, { title: "x" }, same).id;
      if (section === "waiting") settleLeg(db, openLeg(db, id, { routine: "a", asks: "read" }, same), "ok", {}, same);
      if (section === "library") addVerdict(db, id, { action: "dismissed" }, same);
      return id;
    };
    const ids = Array.from({ length: 2 * WORK_PAGE + 20 }, add);
    const seen = pages({ section }, () => {
      // One already shown closes, or for the library, one more closes.
      if (section === "library") addVerdict(db, bindWork(db, { title: "late" }, now).id, { action: "dismissed" }, now);
      else addVerdict(db, list({ section }).items[0]!.id, { action: "dismissed" }, now);
    });
    expect(seen).toHaveLength(ids.length);
    expect([...seen].sort()).toEqual([...ids].sort());
  });

  it("page each Library filter and the search past the first page while work closes, and count only what they hide", () => {
    const end = (w: string, k: string) => {
      if (k === "unfinished") { addQuestion(db, w, { title: "Q", questions: [] }, {}, now); addVerdict(db, w, { action: "dismissed" }, now); }
      else if (k === "accepted") addVerdict(db, w, { action: "accepted", answers: run(w, "a", "accept") }, now);
      else if (k === "reports") addVerdict(db, w, { action: "read", answers: run(w, "a", "read") }, now);
      else run(w, k === "none" ? "butler" : "a", k === "none" ? undefined : "close");
    };
    const kinds = ["accepted", "reports", "auto", "unfinished"] as const;
    const ids: Record<string, string[]> = {};
    // One transaction: a commit per write would take seconds.
    db.exec("BEGIN");
    for (let i = 0; i < WORK_PAGE + 5; i++) for (const k of [...kinds, "none"] as const) {
      const w = make(`${k} ${i}`, i % 2 ? { project: "P" } : {});
      end(w, k);
      (ids[k] ??= []).unshift(w);
    }
    db.exec("COMMIT");
    const closeOne = () => { for (const k of ["accepted", "unfinished"]) end(make("late"), k); };
    for (const kind of kinds) {
      const before = pages({ section: "library", kind });
      expect(before.slice(-ids[kind]!.length), kind).toEqual(ids[kind]);
      expect(pages({ section: "library", kind }, closeOne), kind).toEqual(before);
    }
    expect(pages({ section: "library", kind: "decisions" }).filter((id) => ids["unfinished"]!.includes(id))).toEqual(ids["unfinished"]);
    expect(pages({ section: "library", q: "REPORTS" }, closeOne)).toEqual(ids["reports"]);
    const hidden = (f: Partial<WorkListFilter>) => list({ section: "library", ...f }).hidden;
    expect([hidden({}), hidden({ project: "P" }), hidden({ kind: "auto" }), hidden({ kind: "accepted" }), hidden({ q: "none 104" }), hidden({ undeclared: true })])
      .toEqual([WORK_PAGE + 5, 52, WORK_PAGE + 5, 0, 1, 0]);
    expect(pages({ section: "library", kind: "auto", undeclared: true }).sort()).toEqual([...ids["auto"]!, ...ids["none"]!].sort());
  });

  it("sort by size, sum the files, and refuse a cursor of another order", () => {
    const ids = Array.from({ length: WORK_PAGE + 2 }, (_, i) => {
      const w = make(`${i}`);
      const leg = run(w, "a", "accept");
      if (i < 2) addFile(leg, `${i}.md`, "md", "x".repeat(i + 1));
      act(w, { kind: "accept", entryId: leg });
      return w;
    });
    const seen = pages({ section: "library", sort: "bytes" });
    expect(seen.slice(0, 2)).toEqual([ids[1], ids[0]]);
    expect(new Set(seen).size).toBe(ids.length);
    const first = list({ section: "library", sort: "bytes" });
    expect(first.bytes).toBe(3);
    for (const bad of [first.next!, "{", "[]", '["closed",1,"x"]']) expect(() => list({ section: "library" }, bad)).toThrow("malformed page cursor");
  });
});

describe("actions", () => {
  it("accept and done close only what still asks, and repeat harmlessly", () => {
    const w = make();
    const old = run(w, "a", "accept");
    const current = run(w, "a", "accept");
    expect(act(w, { kind: "accept", entryId: old })).toMatchObject({ refused: WORK_CHANGED, work: { state: "waiting", entryId: current } });
    expect(act(w, { kind: "done", entryId: current })).toMatchObject({ refused: WORK_CHANGED });
    expect(workGet(dir, w, facts)).toMatchObject({ entries: { length: 2 } });
    for (let i = 0; i < 2; i++) expect(act(w, { kind: "accept", entryId: current })).toMatchObject({ ok: true, work: { state: "closed", closeReason: "accepted" } });
    expect(workGet(dir, w, facts)).toMatchObject({ entries: { length: 3 } });
    expect(act(w, { kind: "accept", entryId: old })).toMatchObject({ refused: WORK_CHANGED });
    expect(act(w, { kind: "dismiss" })).toMatchObject({ refused: "This work is already closed" });
    expect(act("nope", { kind: "dismiss" })).toEqual({ refused: "This work is gone" });
  });

  it("accepting a parent leaves its children alone", () => {
    const child = bindWork(db, { ref: "r#2", title: "Child", parent: { ref: "r#1", title: "Epic" } }, now);
    act(child.parentId!, { kind: "accept", entryId: run(child.parentId!, "a", "accept") });
    expect(row(child.id).state).toBe("moving");
  });

  it("reopen brings the ask back, unless a newer work has the ticket", () => {
    const w = make("Old", { ref: "r#1" });
    const leg = run(w, "a", "accept");
    act(w, { kind: "accept", entryId: leg });
    for (let i = 0; i < 2; i++) expect(act(w, { kind: "reopen" })).toMatchObject({ ok: true, work: { state: "waiting", ask: "accept", entryId: leg } });
    for (let i = 0; i < 2; i++) expect(act(w, { kind: "dismiss" })).toMatchObject({ ok: true, work: { closeReason: "dismissed" } });
    const newer = make("New", { ref: "r#1" });
    expect(act(w, { kind: "reopen" })).toMatchObject({ refused: "r#1 is already open in a newer work", work: { id: newer } });
    expect(row(w).state).toBe("closed");
    expect(act(newer, { kind: "reopen" })).toMatchObject({ refused: "This work is already open" });
  });

  it("a rename holds, also when the sprout fails again on that work", () => {
    const fail = (id: string) => settleRunLegs(db, openRunLegs(db, { routine: "a", runId: id }, now), "failed", {}, now);
    fail("r1");
    const w = list({ section: "waiting" }).items[0]!.id;
    expect(act(w, { kind: "rename", text: "  My\n title " })).toMatchObject({ ok: true, work: { title: "My title" } });
    for (const text of [" ", "x".repeat(201)]) expect(act(w, { kind: "rename", text })).toHaveProperty("refused");
    fail("r2");
    expect(row(w).title).toBe("My title");
  });

  it("removeFile takes only a file of that work, with Bean's copy", () => {
    const w = make();
    const id = addFile(run(w, "a", "accept"), "a.png", "png");
    expect(act(make(), { kind: "removeFile", fileId: id })).toHaveProperty("refused");
    expect(readdirSync(workFilesDir(dir))).toHaveLength(1);
    expect(act(w, { kind: "removeFile", fileId: id })).toMatchObject({ ok: true });
    expect(readdirSync(workFilesDir(dir))).toEqual([]);
    expect(act(w, { kind: "removeFile", fileId: id })).toMatchObject({ refused: "This file is already gone", work: { id: w } });
  });
});

it("workGet names the parent, the result to look at, and what ended after it (#1787)", () => {
  const child = make("Child", { ref: "o/r#2", parent: { ref: "o/r#1", title: "Epic" } });
  const epic = row(child).id && (workGet(dir, child, facts) as { parent?: { id: string } }).parent!.id;
  expect(workGet(dir, child, facts)).toMatchObject({ parent: { id: epic, ref: "o/r#1", title: "Epic" } });
  run(child, "early");
  const checked = openLeg(db, epic, { routine: "check", status: "running", runId: "r1", asks: "accept" }, now);
  const same = openLeg(db, child, { routine: "check", status: "running", runId: "r1" }, now);
  settleLeg(db, checked, "ok", {}, now);
  addFile(checked, "a.mp4", "mp4");
  settleLeg(db, same, "ok", {}, now); // the same run's result on the child
  run(epic, "watcher", undefined, "quiet");
  expect(workGet(dir, epic, facts)).toMatchObject({ deliverable: checked, changed: [] });

  run(child, "fix");
  const at = new Date(clock).toISOString();
  run(epic, "merge", "pass");
  expect(workGet(dir, epic, facts)).toMatchObject({
    deliverable: checked, changed: [{ name: "merge", at: new Date(clock).toISOString() }, { id: child, name: "o/r#2", at }],
  });
  // Files that couldn't be kept are a result too: the older recording isn't passed off as the newest.
  const lost = run(epic, "check", "accept", "ok", { notKept: [{ name: "b.mp4", reason: "it is over 10 MB" }] });
  expect(workGet(dir, epic, facts)).toMatchObject({ deliverable: lost, changed: [] });
  // Without files it is what asks; a failure is no result.
  const report = make("Report");
  const read = run(report, "news", "read");
  expect(workGet(dir, report, facts)).toMatchObject({ deliverable: read });
  const failed = make("Failed");
  run(failed, "news", "read", "failed");
  expect(workGet(dir, failed, facts)).not.toHaveProperty("deliverable");
});

it("locateWorkFile finds only that work's own regular file", () => {
  const w = make();
  const html = addFile(run(w, "a", "accept"), "a.html", "html", "<script>");
  const path = workFilePath(dir, { id: html, kind: "html" });
  expect(locateWorkFile(dir, w, html)).toBe(path);
  expect(locateWorkFile(dir, make(), html)).toBeUndefined();
  expect(locateWorkFile(dir, w, "../bean.db")).toBeUndefined();
  rmSync(path);
  expect(locateWorkFile(dir, w, html)).toBeUndefined();
  symlinkSync(dbFile(dir), path);
  expect(locateWorkFile(dir, w, html)).toBeUndefined();
});

it("readWorkFile reads only that work's own regular file, within the size limit", async () => {
  const w = make();
  const leg = run(w, "a", "accept");
  const md = addFile(leg, "a.md", "md", "# Hi");
  const html = addFile(leg, "a.html", "html", "<script>");
  const missing = { missing: true };
  expect(await readWorkFile(dir, w, md)).toEqual({ mime: "text/markdown", data: Buffer.from("# Hi").toString("base64") });
  expect(await readWorkFile(dir, w, html)).toMatchObject({ mime: "text/plain" });
  expect(await readWorkFile(dir, make(), md)).toEqual(missing);
  expect(await readWorkFile(dir, w, "../bean.db")).toEqual(missing);
  const path = workFilePath(dir, { id: md, kind: "md" });
  truncateSync(path, WORK_FILE_MAX_BYTES + 1);
  expect(await readWorkFile(dir, w, md)).toEqual(missing);
  rmSync(path);
  expect(await readWorkFile(dir, w, md)).toEqual(missing);
  symlinkSync(dbFile(dir), path);
  expect(await readWorkFile(dir, w, md).then((r) => [r, existsSync(path)])).toEqual([missing, true]);
});

describe("the works of one run (#1795)", () => {
  it("lists every work it had a leg on, in any state, and follows a combine", () => {
    const [accepted, open, silent, other] = ["Accepted", "Open", "Undeclared", "Other"].map((t) => make(t)) as [string, string, string, string];
    const legOf = (work: string, runId: string, asks?: LegAsk) => {
      const leg = openLeg(db, work, { routine: "dev", runId, status: "running", ...(asks ? { asks } : {}) }, now);
      settleLeg(db, leg, "ok", {}, now);
      return leg;
    };
    addVerdict(db, accepted, { action: "accepted", answers: legOf(accepted, "r1", "accept") }, now);
    legOf(open, "r1", "accept"); legOf(silent, "r1"); legOf(other, "r2", "accept");
    const of = (runId: string) => list({ section: "run", run: { runId } }).items.map((w) => [w.title, w.state]);
    expect(of("r1")).toEqual([["Undeclared", "closed"], ["Open", "waiting"], ["Accepted", "closed"]]);
    expect(of("none")).toEqual([]);
    // Its caller resolves a start to the record's id; one it couldn't finds nothing, never everything.
    expect(list({ section: "run", run: { routine: "dev", startedAt: "2026-12-27T12:00:00.000Z" } }).items).toEqual([]);
    expect(act(other, { kind: "combine", into: open })).toMatchObject({ ok: true });
    expect(of("r2")).toEqual([["Open", "waiting"]]);
  });
});
