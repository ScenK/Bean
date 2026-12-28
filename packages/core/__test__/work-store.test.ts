import { mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeDb, openDb } from "../src/db.js";
import {
  addQuestion, addVerdict, bindWork, deriveState, entriesOf, getWork, listWorks, openLeg, settleLeg, settleQuestion, startLeg,
  type LegAsk, type LegPayload, type SettledLegStatus,
} from "../src/work-store.js";

let dir: string;
let file: string;
let db: DatabaseSync;
let clock: number;
const HOUR = 3_600_000;
const T0 = Date.parse("2026-12-27T12:00:00.000Z");
/** Every write is one second after the last. */
const now = () => new Date((clock += 1000));
const at = (hours: number) => new Date(T0 + hours * HOUR);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bean-work-"));
  file = join(dir, "bean.db");
  db = openDb(file);
  clock = T0;
});
afterEach(() => { closeDb(file); rmSync(dir, { recursive: true, force: true }); });

const make = (ref?: string) => bindWork(db, { ...(ref ? { ref } : {}), title: "Work" }, now).id;
const open = (work: string, routine: string, asks?: LegAsk) => openLeg(db, work, { routine, status: "running", ...(asks ? { asks } : {}) }, now);
const settle = (leg: string, status: SettledLegStatus = "ok", payload?: LegPayload) => settleLeg(db, leg, status, payload, now);
const run = (work: string, routine: string, asks?: LegAsk, status: SettledLegStatus = "ok", payload?: LegPayload) => {
  const leg = open(work, routine, asks);
  settle(leg, status, payload);
  return leg;
};
const get = (id: string) => getWork(db, id, new Date(clock))!.work;
/** "waiting:stuck", "closed:auto", "moving". */
const state = (id: string) => { const w = get(id); return [w.state, w.ask ?? w.closeReason].filter(Boolean).join(":"); };
const question = { title: "Q", questions: [{ text: "Which?", options: ["a", "b"] }] };

describe("state table", () => {
  const outcomes: [name: string, finish: { asks?: LegAsk; status?: SettledLegStatus; payload?: LegPayload; ask?: true }, alone: string, rank: number][] = [
    ["failed", { status: "failed" }, "waiting:stuck", 0],
    ["needs attention", { status: "needs-attention" }, "waiting:stuck", 0],
    ["stopped", { status: "stopped" }, "waiting:stuck", 0],
    ["interrupted", { status: "interrupted" }, "waiting:stuck", 0],
    ["cancelled", { status: "cancelled" }, "waiting:stuck", 0],
    ["handoff refused", { asks: "pass", payload: { handoff: "none", problem: "Couldn't hand this to Dev" } }, "waiting:stuck", 0],
    ["asked a question", { ask: true }, "waiting:decide", 1],
    ["accept", { asks: "accept" }, "waiting:accept", 2],
    ["read", { asks: "read" }, "waiting:read", 3],
    ["pass", { asks: "pass" }, "moving", 4],
    ["close", { asks: "close" }, "closed:auto", 5],
    ["undeclared", {}, "closed:auto", 5],
  ];
  const finish = (work: string, leg: string, routine: string, f: (typeof outcomes)[number][1]) => {
    if (f.ask) addQuestion(db, work, question, { routine }, now);
    settle(leg, f.status, f.payload);
  };

  it.each(outcomes)("%s on its own", (_n, f, alone) => {
    const w = make();
    const leg = open(w, "a", f.asks);
    expect(state(w)).toBe("moving");
    finish(w, leg, "a", f);
    expect(state(w)).toBe(alone);
  });

  const pairs = outcomes.flatMap((a) => outcomes.map((b) => [a[0], b[0], a, b] as const));
  it.each(pairs)("%s then %s, in both finishing orders", (_a, _b, a, b) => {
    // The second sprout picked the work up, so the first one's pass is used up.
    const expected = a[1].asks === "pass" && !a[1].payload ? b[2] : a[3] <= b[3] ? a[2] : b[2];
    for (const firstDone of [0, 1]) {
      const w = make();
      const legs = [open(w, "a", a[1].asks), open(w, "b", b[1].asks)] as const;
      const order = firstDone === 0 ? [0, 1] as const : [1, 0] as const;
      for (const i of order) finish(w, legs[i], i === 0 ? "a" : "b", i === 0 ? a[1] : b[1]);
      expect(state(w)).toBe(expected);
    }
  });

  it("is moving and not started without entries", () => {
    expect(get(make())).toMatchObject({ state: "moving", reason: "Not started" });
  });

  it("keeps a failure while the retry is queued and running, and names the leg that asks", () => {
    const w = make();
    const failed = run(w, "a", "close", "failed", { problem: "boom" });
    const retry = openLeg(db, w, { routine: "a" }, now);
    expect(get(w)).toMatchObject({ ask: "stuck", entryId: failed, reason: "boom" });
    expect(startLeg(db, retry, { runId: "r", asks: "accept" }, now)).toBe(true);
    expect(startLeg(db, retry, {}, now)).toBe(false);
    expect(state(w)).toBe("waiting:stuck");
    settle(retry);
    expect(get(w)).toMatchObject({ ask: "accept", entryId: retry });
  });
});

describe("chains", () => {
  it("pass, pass, close ends closed", () => {
    const w = make();
    run(w, "a", "pass");
    expect(state(w)).toBe("moving");
    run(w, "b", "pass");
    expect(state(w)).toBe("moving");
    run(w, "c", "close");
    expect(state(w)).toBe("closed:auto");
  });
  it("pass, accept ends waiting", () => {
    const w = make();
    run(w, "a", "pass");
    run(w, "b", "accept");
    expect(state(w)).toBe("waiting:accept");
  });
  it("only an ok leg of the same sprout clears a failure", () => {
    const w = make();
    run(w, "a", undefined, "failed");
    run(w, "b");
    expect(state(w)).toBe("waiting:stuck");
    run(w, "a", undefined, "quiet");
    expect(state(w)).toBe("waiting:stuck");
    run(w, "a");
    expect(state(w)).toBe("closed:auto");
  });
  it("a quiet leg changes nothing", () => {
    const w = make();
    const accept = run(w, "a", "accept");
    run(w, "a", "accept", "quiet");
    run(w, "b", undefined, "quiet");
    expect(get(w)).toMatchObject({ state: "waiting", ask: "accept", entryId: accept });
    const passed = make();
    run(passed, "a", "pass");
    run(passed, "b", undefined, "quiet");
    expect(state(passed)).toBe("moving");
  });
  it("counts close and undeclared as pass while a handoff is pending or sent", () => {
    const w = make();
    const leg = run(w, "a", undefined, "ok", { handoff: "pending" });
    expect(state(w)).toBe("moving");
    settle(leg, "ok", { handoff: "sent" });
    expect(state(w)).toBe("moving");
    settle(leg, "ok", { handoff: "none" });
    expect(state(w)).toBe("closed:auto");
  });
});

describe("verdicts", () => {
  it("accept closes, and a late result is stored but changes nothing", () => {
    const w = make();
    const late = open(w, "b");
    const leg = run(w, "a", "accept");
    addVerdict(db, w, { action: "accepted", answers: leg }, now);
    const closed = get(w);
    expect(state(w)).toBe("closed:accepted");
    settle(late, "failed");
    expect(get(w)).toEqual(closed);
    expect(getWork(db, w)!.entries.find((e) => e.id === late)).toMatchObject({ status: "failed" });
    expect(() => addVerdict(db, w, { action: "dismissed" }, now)).toThrow("closed");
  });
  it("after a send-back only a verdict closes", () => {
    const w = make();
    const leg = run(w, "a", "accept");
    addVerdict(db, w, { action: "sent-back", answers: leg, to: "dev", text: "again" }, now);
    expect(state(w)).toBe("moving");
    run(w, "dev", undefined, "ok", { handoff: "sent" });
    expect(state(w)).toBe("moving");
    const review = run(w, "review", "close");
    expect(state(w)).toBe("waiting:accept");
    for (let i = 0; i < 2; i++) {
      addVerdict(db, w, { action: "accepted", answers: review }, now);
      expect(state(w)).toBe("closed:accepted");
      addVerdict(db, w, { action: "reopened" }, now);
      expect(get(w)).toMatchObject({ ask: "accept", entryId: review });
    }
    // Another sprout's leg doesn't answer that ask; a new one of its own does, and the old send-back no longer counts.
    run(w, "dev");
    expect(get(w)).toMatchObject({ ask: "accept", entryId: review });
    run(w, "review");
    expect(state(w)).toBe("closed:auto");
  });
  it("a leg still running at a send-back counts when it settles", () => {
    const w = make();
    const other = open(w, "b");
    addVerdict(db, w, { action: "sent-back", answers: run(w, "a", "accept") }, now);
    settle(other, "failed");
    expect(get(w)).toMatchObject({ ask: "stuck", entryId: other });
  });
  it("a late result for an answered leg doesn't ask again", () => {
    const w = make();
    const leg = run(w, "a", "accept", "interrupted", { problem: "Bean stopped" });
    settle(leg);
    expect(state(w)).toBe("waiting:accept");
    addVerdict(db, w, { action: "sent-back", answers: leg }, now);
    settle(leg, "failed");
    expect(state(w)).toBe("moving");
  });
  it("reopening an accepted work brings the ask back, twice too", () => {
    const w = make("r#1");
    const leg = run(w, "a", "accept");
    for (let i = 0; i < 2; i++) {
      addVerdict(db, w, { action: "accepted", answers: leg }, now);
      addVerdict(db, w, { action: "reopened" }, now);
      expect(get(w)).toMatchObject({ state: "waiting", ask: "accept", entryId: leg });
      expect(get(w).closedAt).toBeUndefined();
    }
    expect(bindWork(db, { ref: "r#1", title: "x" }, now).id).toBe(w);
  });
  it("reopening an automatically closed or a dismissed work is stuck, until a new leg", () => {
    const auto = make();
    run(auto, "a");
    const dismissed = make();
    run(dismissed, "a", "accept");
    addVerdict(db, dismissed, { action: "dismissed" }, now);
    for (const w of [auto, dismissed]) {
      addVerdict(db, w, { action: "reopened" }, now);
      expect(get(w)).toMatchObject({ state: "waiting", ask: "stuck", reason: "Reopened" });
      expect(() => addVerdict(db, w, { action: "reopened" }, now)).toThrow("already open");
      run(w, "a");
      expect(state(w)).toBe("closed:auto");
    }
  });
});

describe("reopening a dismissed work with a leg still going", () => {
  const reopened = () => {
    const w = make();
    const old = open(w, "a");
    addVerdict(db, w, { action: "dismissed" }, now);
    addVerdict(db, w, { action: "reopened" }, now);
    return { w, old };
  };
  const derived = (w: string) => deriveState(entriesOf(db, w));

  it.each<LegAsk | undefined>([undefined, "close", "pass", "read", "accept"])("asks until a new leg, also when the old one ends with %s", (asks) => {
    const { w, old } = reopened();
    expect(derived(w)).toEqual({ state: "waiting", ask: "stuck", reason: "Reopened", live: true });
    expect(state(w)).toBe("waiting:stuck");
    settle(old, "ok", asks ? { asks } : undefined);
    expect(derived(w)).toEqual({ state: "waiting", ask: "stuck", reason: "Reopened", live: false });
    const next = open(w, "a");
    expect(state(w)).toBe("moving");
    settle(next);
    expect(state(w)).toBe("closed:auto");
  });
  it("a new leg takes over while the old one still runs", () => {
    const { w, old } = reopened();
    run(w, "b");
    expect(state(w)).toBe("moving");
    settle(old);
    expect(state(w)).toBe("closed:auto");
  });
  it("names the old leg when it fails", () => {
    const { w, old } = reopened();
    settle(old, "failed", { problem: "boom" });
    expect(get(w)).toMatchObject({ ask: "stuck", entryId: old, reason: "boom" });
  });
});

it("settles a question once", () => {
  const w = make();
  run(w, "a", "pass");
  const q = addQuestion(db, w, question, { routine: "a" }, now);
  expect(get(w)).toMatchObject({ ask: "decide", entryId: q });
  expect(settleQuestion(db, q, { by: "ticket" }, now)).toBe(true);
  expect(settleQuestion(db, q, { by: "desk", choices: [1] }, now)).toBe(false);
  expect(state(w)).toBe("moving");
  expect(getWork(db, w)!.entries.at(-1)).toMatchObject({ payload: { settled: { by: "ticket" } } });
});

it("limits the summary and the outline", () => {
  const w = make();
  run(w, "a", undefined, "ok", {
    summary: "x".repeat(3000), outline: Array.from({ length: 50 }, (_, i) => ({ who: "claude", label: `${i}`, ok: true })),
  });
  const payload = getWork(db, w)!.entries[0]!.payload as LegPayload;
  expect(payload.summary).toHaveLength(2000);
  expect(payload.outline).toHaveLength(40);
  expect(payload.outline!.at(-1)!.label).toBe("49");
});

describe("refs", () => {
  it("returns the open work, and follows a closed one with a new work", () => {
    const w = bindWork(db, { ref: "r#1", title: "One", url: "https://x/1", project: "P", routine: "a" }, now);
    expect(bindWork(db, { ref: "r#1", title: "Other" }, now)).toEqual(w);
    expect(getWork(db, w.id)!.refs).toEqual([{ ref: "r#1", url: "https://x/1" }]);
    run(w.id, "a");
    const next = bindWork(db, { ref: "r#1", title: "One" }, now);
    expect(next).toMatchObject({ state: "moving", followsId: w.id });
    expect(() => addVerdict(db, w.id, { action: "reopened" }, now)).toThrow("another open work");
    expect(getWork(db, w.id)!.entries).toHaveLength(1);
  });
  it("can't be held by two open works", () => {
    make("r#1");
    expect(() => db.prepare("INSERT INTO work_refs (ref, work_id) VALUES ('r#1', ?)").run(make())).toThrow("UNIQUE");
  });
  it("binds the parent by the same rule, and never into a loop", () => {
    const child = bindWork(db, { ref: "r#2", title: "Child", parent: { ref: "r#1", title: "Epic" } }, now);
    const epic = bindWork(db, { ref: "r#1", title: "Epic" }, now);
    expect(child.parentId).toBe(epic.id);
    expect(bindWork(db, { ref: "r#1", title: "Epic", parent: { ref: "r#2", title: "Child" } }, now).parentId).toBeUndefined();
    run(epic.id, "a");
    const moved = bindWork(db, { ref: "r#2", title: "Child", parent: { ref: "r#1", title: "Epic" } }, now);
    expect(moved).toMatchObject({ id: child.id });
    expect(getWork(db, moved.parentId!)!.work.followsId).toBe(epic.id);
  });
});

describe("the 48-hour stall", () => {
  const stateAt = (id: string, hours: number) => {
    const listed = listWorks(db, at(hours)).find((w) => w.id === id)!;
    expect(getWork(db, id, at(hours))!.work).toEqual(listed);
    return listed.ask ?? listed.state;
  };
  it("turns a pass, and a work that never started, stuck", () => {
    const never = make();
    const w = make();
    run(w, "a", "pass");
    clock = T0 + 40 * HOUR;
    run(w, "a", "pass", "quiet");
    for (const id of [never, w]) {
      expect(stateAt(id, 47)).toBe("moving");
      expect(stateAt(id, 49)).toBe("stuck");
    }
    expect(listWorks(db, at(49)).filter((w) => w.state === "waiting").length).toBe(2);
    expect(listWorks(db, at(49)).filter((w) => w.state === "moving").length).toBe(0);
  });
  it("waits while a leg is queued or a child is moving", () => {
    const child = bindWork(db, { ref: "r#2", title: "Child", parent: { ref: "r#1", title: "Epic" } }, now);
    run(child.parentId!, "a", "pass");
    const leg = open(child.id, "b");
    expect(stateAt(child.id, 49)).toBe("moving");
    expect(stateAt(child.parentId!, 49)).toBe("moving");
    settle(leg);
    expect(stateAt(child.parentId!, 49)).toBe("stuck");
  });
});

it("adds the tables to an existing bean.db and changes nothing else in it", () => {
  const schema = (d: DatabaseSync) => d.prepare("SELECT name, sql FROM sqlite_master WHERE name NOT LIKE 'work%' AND tbl_name NOT LIKE 'work%' ORDER BY name").all();
  db.prepare("INSERT INTO todos (id, routine, text, status, created_at, ord) VALUES ('t', 'a', 'x', 'pending', 'now', 1)").run();
  db.exec("DROP TABLE works; DROP TABLE work_refs; DROP TABLE work_entries; DROP TABLE work_files");
  const before = [schema(db), db.prepare("SELECT * FROM todos").all()];
  closeDb(file);
  db = openDb(file);
  expect([schema(db), db.prepare("SELECT * FROM todos").all()]).toEqual(before);
  expect(listWorks(db)).toEqual([]);
  expect(db.prepare("SELECT * FROM work_files").all()).toEqual([]);
});

describe("a series of reports (#1781)", () => {
  const issue = (over: { status?: SettledLegStatus; routine?: string; runId?: string; work?: string } = {}) => {
    const work = over.work ?? make();
    const leg = openLeg(db, work, { routine: over.routine ?? "news", status: "running", asks: "read", series: true, runId: over.runId ?? `r${clock}` }, now);
    if (over.status) settle(leg, over.status);
    return { work, leg };
  };

  it("a newer issue closes the unread older one as replaced; a failed or quiet one replaces nothing", () => {
    const first = issue({ status: "ok" }).work;
    expect(state(issue({ status: "failed" }).work)).toBe("waiting:stuck");
    issue({ status: "quiet" });
    expect(state(first)).toBe("waiting:read");
    const next = issue({ status: "ok" }).work;
    expect([state(first), state(next)]).toEqual(["closed:replaced", "waiting:read"]);
  });

  it("goes by the order they were added, not the order they ended", () => {
    const [slow, fast] = [issue(), issue()];
    settle(fast.leg);
    settle(slow.leg);
    expect([state(slow.work), state(fast.work)]).toEqual(["closed:replaced", "waiting:read"]);
  });

  it("leaves other sprouts, works still going, answers to a send-back and the same run's other works alone", () => {
    const other = issue({ status: "ok", routine: "else" }).work;
    const shared = issue({ status: "ok" }).work;
    run(shared, "review", "read");
    const going = issue({ status: "ok" }).work;
    const live = open(going, "dev");
    const back = make();
    run(back, "news", "read");
    addVerdict(db, back, { action: "sent-back" }, now);
    issue({ status: "ok", work: back });
    const [a, b] = [issue({ status: "ok", runId: "one" }).work, issue({ status: "ok", runId: "one" }).work];
    expect([other, shared, a, b].map(state)).toEqual(Array(4).fill("waiting:read"));
    expect(state(back)).toBe("waiting:accept"); // what was sent back is accepted, not just read
    expect(state(going)).toBe("moving");
    settle(live, "failed");
    expect(state(going)).toBe("waiting:stuck");
  });

  it("closes as replaced also when another sprout's leg on that work just closes, on either side of it", () => {
    const [before, after] = [make(), make()];
    const dev = open(before, "dev");
    issue({ status: "ok", work: before });
    settle(dev);
    issue({ status: "ok", work: after });
    run(after, "dev");
    issue({ status: "ok" });
    expect([state(before), state(after)]).toEqual(["closed:replaced", "closed:replaced"]);
  });

  it("without `series`, every report waits", () => {
    const works = [make(), make()];
    for (const w of works) run(w, "news", "read");
    expect(works.map(state)).toEqual(["waiting:read", "waiting:read"]);
  });
});
