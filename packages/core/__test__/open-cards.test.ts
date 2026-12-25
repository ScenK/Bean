import { expect, test } from "vitest";
import { CARD_EXPIRY_MS, createOpenCards } from "../src/index.js";

/** A tracker on a fake clock: `tick` moves it and fires what's due, `sleep` only moves it. */
function setup(opts: { record?: () => void } = {}) {
  let now = 0;
  const timers: { at: number; fn: () => void }[] = [];
  const log: string[] = [];
  const errors: string[] = [];
  const h: { failEdit: boolean; dropped: number; gate?: Promise<void> } = { failEdit: false, dropped: 0 };
  const cards = createOpenCards({
    now: () => now,
    setTimer: (fn, ms) => { const t = { at: now + ms, fn }; timers.push(t); return () => { timers.splice(timers.indexOf(t), 1); }; },
    expiredCard: (c, prompt) => ({ expired: c, prompt }),
    record: (_c, state) => { opts.record?.(); log.push(state); },
    log: (err) => { errors.push(String(err)); },
  });
  const settle = (): Promise<void> => new Promise((done) => { setTimeout(done, 0); });
  return {
    cards, log, errors, h, timers, settle,
    open: () => cards.open({
      id: "a", conversationId: "c1", kind: "note", card: { v: 1 }, prompt: "fix it", drop: () => { h.dropped++; },
      update: async (id, card) => { await h.gate; if (h.failEdit) throw new Error("edit failed"); log.push(`edit ${id} ${JSON.stringify(card)}`); },
    }),
    sleep: (ms: number) => { now += ms; },
    tick: async (ms: number) => { now += ms; for (const t of timers.filter((x) => x.at <= now)) { timers.splice(timers.indexOf(t), 1); t.fn(); } await settle(); },
  };
}
const EDIT = 'edit act {"expired":{"v":1}}';

test("the timer first: recorded and edited once, and a later answer changes nothing", async () => {
  const t = setup();
  t.open();
  t.cards.posted("a", "act");
  await t.tick(CARD_EXPIRY_MS - 1);
  expect(t.cards.state("a")).toBe("open");
  await t.tick(1);
  t.cards.answer("a");
  expect(t.cards.state("a")).toBe("expired");
  expect(await t.cards.expire("a")).toBe(true);
  expect(t.cards.rendered("a", {})).toBe(false);
  expect(t.log).toEqual(["pending", "expired", EDIT]);
  expect(t.h.dropped).toBe(1);
});

test("the answer first: the timer is stopped and expire does nothing", async () => {
  const t = setup();
  t.open();
  t.cards.posted("a", "act");
  t.cards.answer("a");
  expect(t.timers).toEqual([]);
  await t.tick(CARD_EXPIRY_MS);
  expect(await t.cards.expire("a")).toBe(false);
  expect(t.cards.state("a")).toBe("answered");
  expect(t.log).toEqual(["pending"]);
  expect(t.h.dropped).toBe(0);
});

test("a post that lands after the answer records nothing; after the deadline, pending then expired then the edit", async () => {
  const answered = setup();
  answered.open();
  answered.cards.answer("a");
  answered.cards.posted("a", "act");
  expect(answered.log).toEqual([]);

  const late = setup();
  late.open();
  await late.tick(CARD_EXPIRY_MS);
  expect(await late.cards.expire("a")).toBe(false);
  expect(late.log).toEqual([]);
  late.cards.posted("a", "act");
  await late.settle();
  expect(late.log).toEqual(["pending", "expired", EDIT]);
  expect(late.h.dropped).toBe(1);
});

test("a failed post: the proposal is dropped, nothing recorded or edited", async () => {
  const t = setup();
  t.open();
  expect(await t.cards.expire("a")).toBe(false);
  expect(t.h.dropped).toBe(1);
  expect(t.timers).toEqual([]);
  expect(t.log).toEqual([]);
});

test("a failed edit is retried without a second record; overlapping calls share one edit", async () => {
  const t = setup();
  t.open();
  t.cards.posted("a", "act");
  t.h.failEdit = true;
  expect(await t.cards.expire("a")).toBe(false);
  expect(t.errors).toEqual(["Error: edit failed"]);
  expect(t.cards.matches("a", "c1", "note")).toBe(true);
  expect(t.cards.matches("a", "c2", "note")).toBe(false);
  expect(t.cards.matches("a", "c1", "skill")).toBe(false);
  t.h.failEdit = false;
  expect(await Promise.all([t.cards.expire("a"), t.cards.expire("a")])).toEqual([true, true]);
  expect(t.log).toEqual(["pending", "expired", EDIT]);
  expect(t.h.dropped).toBe(1);
});

test("the deadline is set once, survives a redraw, and is gone once the card isn't open (#1722)", async () => {
  const t = setup();
  expect(t.open()).toBe(CARD_EXPIRY_MS);
  t.cards.posted("a", "act");
  t.sleep(60_000);
  t.cards.rendered("a", { v: 2 });
  expect(t.cards.deadline("a")).toBe(CARD_EXPIRY_MS);
  t.sleep(CARD_EXPIRY_MS);
  expect(t.cards.deadline("a")).toBeUndefined();

  const answered = setup();
  answered.open();
  answered.cards.answer("a");
  expect(answered.cards.deadline("a")).toBeUndefined();
  expect(answered.cards.deadline("nope")).toBeUndefined();
});

test("a throwing history write is logged and doesn't stop the edit", async () => {
  const t = setup({ record: () => { throw new Error("db locked"); } });
  t.open();
  t.cards.posted("a", "act");
  await t.tick(CARD_EXPIRY_MS);
  expect(t.log).toEqual([EDIT]);
  expect(t.errors).toEqual(["Error: db locked", "Error: db locked"]);
});

test("state past the deadline starts the expiry itself, on the card as last drawn; an empty activity id can't be edited", async () => {
  const t = setup();
  t.open();
  t.cards.posted("a", "act");
  expect(t.cards.rendered("a", { v: 2 })).toBe(true);
  t.sleep(CARD_EXPIRY_MS + 1);
  expect(t.cards.state("a")).toBe("expired");
  await t.settle();
  expect(t.log).toEqual(["pending", "expired", 'edit act {"expired":{"v":2}}']);

  const noId = setup();
  noId.open();
  noId.cards.posted("a", "");
  expect(await noId.cards.expire("a")).toBe(false);
  expect(noId.log).toEqual(["pending", "expired"]);
  expect(noId.cards.state("nope")).toBe("unknown");
  expect(await noId.cards.expire("nope")).toBe(false);
});

const typedEdit = (text: string): string => `edit act {"expired":{"v":1},"prompt":"${text}"}`;

test("typed text goes on the expired card; a failed edit says no and keeps it for the retry (#1729)", async () => {
  const t = setup();
  t.open();
  t.cards.posted("a", "act");
  t.h.failEdit = true;
  expect(await t.cards.expire("a", "mine")).toBe(false);
  t.h.failEdit = false;
  expect(await t.cards.expire("a")).toBe(true);
  expect(t.log).toEqual(["pending", "expired", typedEdit("mine")]);
  // Settled: the same text is what it shows, any other can't get on it any more.
  expect(t.cards.typedOver("a", "c1", "note", "mine")).toBeUndefined();
  expect(await t.cards.expire("a", "other")).toBe(false);
  expect(t.log).toHaveLength(3);
});

test("typed text that arrives while the edit is in flight is drawn after it; a second person's is refused (#1729)", async () => {
  const t = setup();
  t.open();
  t.cards.posted("a", "act");
  let land = (): void => {};
  t.h.gate = new Promise((done) => { land = done; });
  const timer = t.cards.expire("a");
  const mine = t.cards.expire("a", "mine");
  const other = t.cards.expire("a", "other");
  land();
  expect(await Promise.all([timer, mine, other])).toEqual([true, true, false]);
  expect(t.log).toEqual(["pending", "expired", EDIT, typedEdit("mine")]);
});

test("typedOver: only edited text, from the card's own conversation and kind, open or expired (#1729)", async () => {
  const t = setup();
  t.open();
  t.cards.posted("a", "act");
  const check = (): void => {
    expect(t.cards.typedOver("a", "c1", "note", " mine\n")).toBe("mine");
    for (const same of [" fix it ", "  ", undefined, 4]) expect(t.cards.typedOver("a", "c1", "note", same)).toBeUndefined();
    expect(t.cards.typedOver("a", "c2", "note", "mine")).toBeUndefined();
    expect(t.cards.typedOver("a", "c1", "skill", "mine")).toBeUndefined();
  };
  check();
  await t.cards.expire("a");
  check();
  expect(t.cards.typedOver("nope", "c1", "note", "mine")).toBeUndefined();

  const answered = setup();
  answered.open();
  answered.cards.answer("a");
  expect(answered.cards.typedOver("a", "c1", "note", "mine")).toBeUndefined();
});
