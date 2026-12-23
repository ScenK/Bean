import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeDb, openDb } from "../src/db.js";
import { insertHomePost } from "../src/home-posts.js";
import {
  MIND_ACTIVE_CAP, applyPulsePlan, countPulsePostsToday, getMindItem, listMindItems, ownerTouchedSeedSince,
  plantMindItem, plantSeedTool, resolveMindItem, resolveMindItemByTopic, resolveSeedTool, rewordMindItem, seedsData,
  isSnoozed, snoozeDay, snoozeMindItem, snoozeMindItemByTopic, snoozeSeedTool, undoMindItem,
} from "../src/mind-store.js";
import type { Routine } from "../src/routine-store.js";

let dir: string;
let file: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "bean-mind-")); file = join(dir, "bean.db"); });
afterEach(() => { closeDb(file); rmSync(dir, { recursive: true, force: true }); });

const day = (d: number, h = 12) => new Date(2026, 10, d, h, 0);
let n = 0;
const newId = () => `m${n++}`;
const seed = (topicKey: string, extra: Record<string, unknown> = {}) => ({ topicKey, text: `about ${topicKey}`, ...extra });

describe("bean.db migration (#1156)", () => {
  it("adds home_posts.kind and mind_items to an older bean.db, and re-opens cleanly", () => {
    const old = new DatabaseSync(file);
    old.exec("CREATE TABLE home_posts (id TEXT PRIMARY KEY, sprout TEXT NOT NULL, body TEXT NOT NULL, created_at TEXT NOT NULL, expires_at TEXT, drained_at TEXT)");
    old.prepare("INSERT INTO home_posts (id, sprout, body, created_at) VALUES ('old', 's', 'b', ?)").run(day(27).toISOString());
    old.close();
    const db = openDb(file);
    expect((db.prepare("SELECT kind FROM home_posts WHERE id = 'old'").get() as { kind: string }).kind).toBe("sprout");
    expect(listMindItems(file)).toEqual([]);
    closeDb(file);
    expect(() => openDb(file)).not.toThrow();
    const cols = (openDb(file).prepare("PRAGMA table_info(home_posts)").all() as { name: string }[]).filter((c) => c.name === "kind");
    expect(cols).toHaveLength(1);
  });
});

describe("mind store", () => {
  beforeEach(() => { n = 0; });

  it("adds new topics up to the active cap and never duplicates an active key", () => {
    const keys = Array.from({ length: MIND_ACTIVE_CAP + 2 }, (_, i) => seed(`k${i}`));
    const out = applyPulsePlan(file, { upserts: [...keys, seed("k0")], resolve: [] }, day(27), newId);
    expect(out.added).toHaveLength(MIND_ACTIVE_CAP);
    expect(listMindItems(file).filter((s) => s.topicKey === "k0")).toHaveLength(1);
  });

  it("a dismissed topic stays let go; a done one comes back only from a newer run", () => {
    applyPulsePlan(file, { upserts: [seed("bill"), seed("trip")], resolve: [] }, day(20), newId);
    resolveMindItem(file, "m0", "done", undefined, day(21));
    resolveMindItem(file, "m1", "dismissed", "not-interested", day(21));
    expect(getMindItem(file, "m1")?.dismissReason).toBe("not-interested");
    const again = applyPulsePlan(file, {
      upserts: [seed("bill", { sourceStartedAt: day(19).toISOString() }), seed("trip", { sourceStartedAt: day(26).toISOString() })], resolve: [],
    }, day(27), newId);
    expect(again.added).toEqual([]);
    const later = applyPulsePlan(file, { upserts: [seed("bill", { sourceStartedAt: day(26).toISOString() })], resolve: [] }, day(27), newId);
    expect(later.added).toHaveLength(1);
  });

  it("the owner's Done between a pulse's read and its commit wins (version check)", () => {
    applyPulsePlan(file, { upserts: [seed("a"), seed("b")], resolve: [] }, day(27, 9), newId);
    const snapshot = listMindItems(file);
    const [a, b] = [snapshot[0]!, snapshot[1]!];
    resolveMindItem(file, a.id, "dismissed", "wrong", day(27, 10));
    resolveMindItem(file, b.id, "done", undefined, day(27, 10));
    const out = applyPulsePlan(file, {
      upserts: [{ id: a.id, version: a.version, topicKey: "a", text: "reworded" }],
      resolve: [{ id: b.id, version: b.version, status: "expired" }],
    }, day(27, 11), newId);
    expect(out.conflicts.sort()).toEqual([a.id, b.id].sort());
    expect(getMindItem(file, a.id)).toMatchObject({ status: "dismissed", text: "about a" });
    expect(getMindItem(file, b.id)?.status).toBe("done");
  });

  it("rewords and resolves at the current version, and undo brings a seed back", () => {
    applyPulsePlan(file, { upserts: [seed("a")], resolve: [] }, day(27, 9), newId);
    const a = listMindItems(file)[0]!;
    applyPulsePlan(file, { upserts: [{ id: a.id, version: a.version, topicKey: "a", text: "new words" }], resolve: [] }, day(27, 10), newId);
    const b = getMindItem(file, a.id)!;
    expect(b).toMatchObject({ text: "new words", version: 2 });
    expect(applyPulsePlan(file, { upserts: [], resolve: [{ id: a.id, version: b.version, status: "done" }] }, day(27, 11)).resolved).toEqual([a.id]);
    expect(ownerTouchedSeedSince(file, day(27, 8).toISOString())).toBe(false);
    expect(undoMindItem(file, a.id, day(27, 12))).toMatchObject({ status: "active", version: 4 });
    expect(ownerTouchedSeedSince(file, day(27, 8).toISOString())).toBe(true);
  });

  it("rewordMindItem (#1372): the owner's wording at the seen version only — never re-plants, keeps provenance", () => {
    applyPulsePlan(file, { upserts: [seed("a", { sourceSprout: "Flights" })], resolve: [] }, day(27, 9), newId);
    const a = listMindItems(file)[0]!;
    expect(a.reconciledAt).toBeDefined();
    expect(rewordMindItem(file, a.id, "  owner   words ", 2, day(27, 10))).toBeUndefined(); // stale version
    const b = rewordMindItem(file, a.id, "owner   words", 1, day(27, 10))!;
    expect(b).toMatchObject({ id: a.id, topicKey: "a", text: "owner words", sourceSprout: "Flights", status: "active", version: 2, reconciledAt: a.reconciledAt, updatedAt: day(27, 10).toISOString() });
    expect(ownerTouchedSeedSince(file, day(27, 9).toISOString())).toBe(true);
    expect(rewordMindItem(file, a.id, "x".repeat(400), 2)!.text).toHaveLength(300);
    expect(() => rewordMindItem(file, a.id, "   ", 3)).toThrow();
    resolveMindItem(file, a.id, "done", undefined, day(27, 11));
    expect(rewordMindItem(file, a.id, "after close", 4)).toBeUndefined(); // closed: no re-plant
    expect(listMindItems(file, { recentDays: 7, now: day(27, 12) })).toHaveLength(1);
    expect(getMindItem(file, a.id)).toMatchObject({ status: "done", version: 4 });
  });

  it("prunes terminal rows 90 days after their last update; lists recent ones on request", () => {
    applyPulsePlan(file, { upserts: [seed("old"), seed("new")], resolve: [] }, new Date(2026, 5, 1), newId);
    resolveMindItem(file, "m0", "done", undefined, new Date(2026, 5, 2));
    resolveMindItem(file, "m1", "done", undefined, day(25));
    expect(listMindItems(file, { now: day(27) })).toEqual([]);
    expect(listMindItems(file, { recentDays: 7, now: day(27) }).map((s) => s.id)).toEqual(["m1"]);
    applyPulsePlan(file, { upserts: [], resolve: [] }, day(27));
    expect(getMindItem(file, "m0")).toBeUndefined();
    expect(getMindItem(file, "m1")).toBeDefined();
  });

  it("counts only today's pulse posts", () => {
    insertHomePost(file, { sprout: "bean", body: "yesterday", kind: "pulse" }, newId, () => day(26, 20));
    insertHomePost(file, { sprout: "bean", body: "today", kind: "pulse" }, newId, () => day(27, 8));
    insertHomePost(file, { sprout: "digest", body: "a sprout" }, newId, () => day(27, 9));
    expect(countPulsePostsToday(file, day(27, 15))).toBe(1);
  });

  it("seedsData includes excerpt evidence so Home can act on a seed", () => {
    applyPulsePlan(file, { upserts: [{ topicKey: "contract", text: "Alice Q4 renewal", sourceSprout: "inbox-triage", excerpt: "alice@acme.com: confirm 25 seats by Fri" }], resolve: [] }, day(27), newId);
    const block = seedsData(listMindItems(file, { now: day(27) }));
    expect(block).toContain('[contract] Alice Q4 renewal (from sprout "inbox-triage") — alice@acme.com: confirm 25 seats by Fri');
  });
});

describe("plantMindItem — the owner's own seeds (#1172)", () => {
  beforeEach(() => { n = 0; });

  it("adds an owner seed with no pulse provenance, rewords the active one with its key, and refuses at the cap", () => {
    const first = plantMindItem(file, { topicKey: "refund", text: "watch the GitHub refund" }, day(27), newId);
    expect("added" in first && first.added).toMatchObject({ topicKey: "refund", status: "active", version: 1 });
    expect(getMindItem(file, "m0")?.reconciledAt).toBeUndefined();
    const again = plantMindItem(file, { topicKey: "refund", text: "watch the GitHub refund #5039269" }, day(28), newId);
    expect("updated" in again && again.updated).toMatchObject({ id: "m0", text: "watch the GitHub refund #5039269", version: 2 });
    expect(listMindItems(file)).toHaveLength(1);
    for (let i = 1; i < MIND_ACTIVE_CAP; i++) plantMindItem(file, { topicKey: `t${i}`, text: `t${i}` }, day(28), newId);
    expect(plantMindItem(file, { topicKey: "one-more", text: "x" }, day(28), newId)).toEqual({ full: true });
  });

  it("brings back a topic the owner once let go — their word, unlike the pulse", () => {
    plantMindItem(file, { topicKey: "refund", text: "a" }, day(27), newId);
    resolveMindItem(file, "m0", "dismissed", undefined, day(27, 13));
    const back = plantMindItem(file, { topicKey: "refund", text: "b" }, day(28), newId);
    expect("added" in back && back.added.id).toBe("m1");
  });

  it("plant_seed reports what happened and refuses bad args or a dial that's off", async () => {
    const tool = plantSeedTool(async (s) => plantMindItem(file, s, day(27), newId));
    expect(tool.spec.name).toBe("plant_seed");
    expect(await tool.run({ topicKey: "refund", text: "watch it" })).toBe("seed planted: watch it");
    expect(await tool.run({ topicKey: "refund", text: "watch it closely" })).toBe("existing seed reworded: watch it closely");
    expect(await tool.run({ text: "no key" })).toMatch(/^error/);
    expect(await plantSeedTool(async () => "off").run({ topicKey: "a", text: "b" })).toMatch(/Seeds are off/);
  });
});

describe("resolve_seed — the owner crosses a seed off by asking (#1235)", () => {
  beforeEach(() => { n = 0; });
  const pulseSeed = () => applyPulsePlan(file, { upserts: [seed("parcel", { sourceSprout: "Parcel Watch", sourceStartedAt: day(26).toISOString() })], resolve: [] }, day(27), newId);

  it("closes the active seed owner-wins: version and updated_at bumped, reconciled_at kept, a pending pulse write misses", () => {
    pulseSeed();
    const before = getMindItem(file, "m0")!;
    const done = resolveMindItemByTopic(file, "parcel", "done", day(28));
    expect(done).toMatchObject({ id: "m0", status: "done", version: before.version + 1, updatedAt: day(28).toISOString(), reconciledAt: before.reconciledAt });
    expect(ownerTouchedSeedSince(file, day(27, 13).toISOString())).toBe(true);
    // The pulse read version 1 before the owner's word: its reword loses.
    const late = applyPulsePlan(file, { upserts: [{ ...seed("parcel"), id: "m0", version: before.version }], resolve: [] }, day(28, 13), newId);
    expect(late.conflicts).toEqual(["m0"]);
    expect(resolveMindItemByTopic(file, "parcel", "done", day(29))).toBeUndefined(); // already closed
    expect(resolveMindItemByTopic(file, "nope", "dismissed", day(29))).toBeUndefined();
  });

  it("reports the seed, names its sprout only while that one is on, and is idempotent", async () => {
    pulseSeed();
    plantMindItem(file, { topicKey: "refund", text: "watch the refund" }, day(27), newId);
    let sprouts = [{ name: "Parcel Watch", enabled: true }] as Routine[];
    const tool = resolveSeedTool(async (k, st) => resolveMindItemByTopic(file, k, st, day(28)), async () => sprouts);
    expect(tool.spec.name).toBe("resolve_seed");
    const out = await tool.run({ topicKey: "parcel" });
    expect(out).toMatch(/^seed done: \[parcel\] about parcel — the sprout "Parcel Watch" that raised it is still on/);
    expect(out).toContain("set_sprout_enabled");
    expect(await tool.run({ topicKey: "parcel" })).toBe('no active seed "parcel" — it may already be crossed off; nothing changed');
    sprouts = [];
    expect(await tool.run({ topicKey: "refund", status: "dismissed" })).toBe("seed dismissed: [refund] watch the refund");
    expect(getMindItem(file, "m1")?.status).toBe("dismissed");
  });

  it("leaves the sprout out when it's paused, and refuses bad args or a dial that's off", async () => {
    pulseSeed();
    const tool = resolveSeedTool(async (k, st) => resolveMindItemByTopic(file, k, st, day(28)), async () => [{ name: "Parcel Watch", enabled: false }] as Routine[]);
    expect(await tool.run({ topicKey: "parcel", status: "deleted" })).toMatch(/^error/);
    expect(await tool.run({})).toMatch(/^error/);
    expect(await tool.run({ topicKey: "parcel" })).toBe("seed done: [parcel] about parcel");
    expect(await resolveSeedTool(async () => "off").run({ topicKey: "a" })).toMatch(/Seeds are off/);
  });

  it("seedsData tells the model it can resolve seeds", () => {
    expect(seedsData([])).toContain("resolve_seed");
  });
});

describe("snoozing a seed (#1654)", () => {
  beforeEach(() => { n = 0; });
  const plant = (key: string, when = day(20)) => plantMindItem(file, { topicKey: key, text: `about ${key}` }, when, newId);

  it("snoozes, wakes, misses a stale version and a closed seed; an owner write like the others", () => {
    applyPulsePlan(file, { upserts: [seed("a", { sourceSprout: "Mail" })], resolve: [] }, day(20), newId);
    const before = getMindItem(file, "m0")!;
    const s = snoozeMindItem(file, "m0", day(25, 0), 1, day(21))!;
    expect(s).toMatchObject({ status: "active", version: 2, topicKey: "a", sourceSprout: "Mail", suppressedUntil: day(25, 0).toISOString(), updatedAt: day(21).toISOString(), reconciledAt: before.reconciledAt });
    expect([isSnoozed(s, day(24, 23)), isSnoozed(s, day(25, 0))]).toEqual([true, false]);
    expect(snoozeMindItem(file, "m0", null, 1, day(22))).toBeUndefined(); // stale version
    expect(getMindItem(file, "m0")).toEqual(s);
    const awake = snoozeMindItem(file, "m0", null, 2, day(22))!;
    expect(awake.version).toBe(3);
    expect(awake.suppressedUntil).toBeUndefined();
    resolveMindItem(file, "m0", "done", undefined, day(22));
    expect(snoozeMindItem(file, "m0", day(25, 0), undefined, day(22))).toBeUndefined();
    expect(snoozeMindItemByTopic(file, "a", day(25, 0), day(22))).toBeUndefined();
  });

  it("rewording (owner edit, plant_seed, pulse) and undoing a close keep the snooze", () => {
    plant("a");
    const until = day(28, 0).toISOString();
    snoozeMindItemByTopic(file, "a", day(28, 0), day(21));
    expect(rewordMindItem(file, "m0", "edited", 2, day(21))?.suppressedUntil).toBe(until);
    const again = plant("a", day(21));
    expect("updated" in again && again.updated.suppressedUntil).toBe(until);
    applyPulsePlan(file, { upserts: [{ id: "m0", version: 4, topicKey: "a", text: "pulse words" }], resolve: [] }, day(22));
    expect(getMindItem(file, "m0")).toMatchObject({ text: "pulse words", suppressedUntil: until });
    const closed = resolveMindItem(file, "m0", "done", undefined, day(23))!;
    expect(isSnoozed(closed, day(23))).toBe(false);
    expect(isSnoozed(undoMindItem(file, "m0", day(23))!, day(23))).toBe(true);
  });

  it("the cap counts awake seeds only, for the pulse and the owner; a returning seed may go over it", () => {
    for (let i = 0; i < MIND_ACTIVE_CAP; i++) plant(`k${i}`);
    const pulseAdd = (key: string, when: Date) => applyPulsePlan(file, { upserts: [seed(key)], resolve: [] }, when, newId).added.length;
    expect(plant("x")).toEqual({ full: true });
    expect(pulseAdd("x", day(20))).toBe(0);
    snoozeMindItemByTopic(file, "k0", day(25, 0), day(20));
    expect(pulseAdd("x", day(21))).toBe(1); // 9 awake + 1 snoozed
    expect(plant("y", day(21))).toEqual({ full: true });
    snoozeMindItemByTopic(file, "k1", day(25, 0), day(21));
    expect(plant("y", day(21))).toHaveProperty("added"); // 9 awake + 2 snoozed
    snoozeMindItemByTopic(file, "k1", null, day(21)); // waking is never refused: 11 awake
    resolveMindItemByTopic(file, "k1", "done", day(21));
    expect(listMindItems(file, { now: day(26) }).filter((s) => s.status === "active" && !isSnoozed(s, day(26)))).toHaveLength(MIND_ACTIVE_CAP + 1);
    expect(plant("z", day(26))).toEqual({ full: true });
    expect(pulseAdd("z", day(26))).toBe(0);
  });

  it("snooze_seed takes a real day after today, at most a year out, or null; a refusal changes nothing", async () => {
    plant("a");
    const tool = snoozeSeedTool(async (k, until) => snoozeMindItemByTopic(file, k, until, day(21)), () => day(21));
    expect(tool.spec.name).toBe("snooze_seed");
    for (const until of ["2026-11-21", "2026-11-20", "2026-02-30", "2027-11-22", "Monday", "", 5]) {
      expect(await tool.run({ topicKey: "a", until })).toMatch(/^error: the day it comes back .*; nothing changed$/);
    }
    expect(await tool.run({ topicKey: "a" })).toMatch(/^error/); // a missing day never wakes it
    expect(getMindItem(file, "m0")?.version).toBe(1);
    expect(await tool.run({ topicKey: "a", until: "2026-11-23" })).toBe("seed snoozed until Monday, Nov 23, 2026: a\nabout a");
    expect(getMindItem(file, "m0")?.suppressedUntil).toBe(day(23, 0).toISOString());
    expect(await tool.run({ topicKey: "a", until: null })).toBe("seed awake again: a\nabout a");
    expect(getMindItem(file, "m0")?.suppressedUntil).toBeUndefined();
    expect(await tool.run({ topicKey: "gone", until: null })).toBe('no active seed "gone" — it may already be crossed off; nothing changed');
    expect(await snoozeSeedTool(async () => "off").run({ topicKey: "a", until: null })).toMatch(/Seeds are off/);
  });

  it("the day starts at local midnight across a daylight-saving change", async () => {
    const tz = process.env.TZ;
    process.env.TZ = "America/New_York";
    try {
      const got: (Date | null)[] = [];
      const tool = snoozeSeedTool(async (_k, until) => { got.push(until); return undefined; }, () => new Date("2026-10-30T16:00:00Z"));
      await tool.run({ topicKey: "a", until: "2026-11-01" }); // clocks go back at 2 AM that day
      await tool.run({ topicKey: "a", until: "2026-11-02" });
      await tool.run({ topicKey: "a", until: "2027-03-15" }); // the day after they go forward
      expect(got.map((d) => d?.toISOString())).toEqual(["2026-11-01T04:00:00.000Z", "2026-11-02T05:00:00.000Z", "2027-03-15T04:00:00.000Z"]);
    } finally {
      if (tz === undefined) delete process.env.TZ; else process.env.TZ = tz;
    }
  });

  it("seedsData dates a snoozed seed; plant_seed says a reworded one is still snoozed", async () => {
    plant("a");
    plant("b");
    snoozeMindItemByTopic(file, "a", day(25, 0), day(21));
    const block = seedsData(listMindItems(file), day(21));
    expect(block).toContain("- [a] (snoozed until Wednesday, Nov 25, 2026) about a");
    expect(block).toContain("- [b] about b");
    expect(block).toContain("snooze_seed");
    expect(seedsData(listMindItems(file), day(25))).not.toContain("(snoozed until");
    const ahead = new Date(Date.now() + 3 * 24 * 60 * 60_000); // the tool's reply uses the real clock
    const s = snoozeMindItemByTopic(file, "a", ahead)!;
    expect(await plantSeedTool(async (x) => plantMindItem(file, x)).run({ topicKey: "a", text: "new words" }))
      .toBe(`existing seed reworded: new words\nIt's still snoozed until ${snoozeDay(s)} — tell the owner.`);
  });
});
