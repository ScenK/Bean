import { describe, expect, test, vi } from "vitest";
import { definitionSnapshot, inheritRoutineFields, sproutChanges, withDefaultUntil, type ProposedRoutine, type Routine } from "@bean/core";
import { createAttachments, shellAt } from "../src/attachments.js";
import type { ShellFeature } from "../src/contract.js";
import { HOST_CLIENT } from "../src/shell-ops.js";
import { buildRoutineDraftHandlers, canSaveDrafts } from "../src/routine-drafts.js";

const check = { kind: "chat" as const, id: "check", instruction: "Is it out?",
  route: { paths: [{ when: "found", goto: "done" }, { when: "nothing", goto: "quiet" }] } };
const cron: Routine = { name: "album", enabled: true, cron: "0 9 * * *", webSearch: true, until: "2026-12-20", steps: [check], feedBrain: true, sinks: {} };
const feed: Routine = { ...cron, cron: undefined, watch: { kind: "feed", url: "https://example.com/feed.xml" }, todoDriven: true };
const now = new Date(2026, 10, 20, 12);

function setup(saved: Routine[] = [], extra: { notify?: boolean; proactivity?: () => "off" | "medium" } = {}) {
  let n = 0;
  const store = [...saved];
  const unreadable: { file: string; error: string }[] = [];
  const save = vi.fn(async (r: Routine, _prior: string | undefined): Promise<"saved" | "changed"> => {
    const i = store.findIndex((x) => x.name === r.name);
    if (i >= 0) store[i] = { ...r }; else store.push({ ...r });
    return "saved";
  });
  const enableWatch = vi.fn(async (name: string, until: string | null) => {
    const r = store.find((x) => x.name === name)!;
    if (until === null) delete r.until;
    Object.assign(r, { enabled: true, ...(until !== null ? { until } : {}) });
  });
  const h = buildRoutineDraftHandlers({
    loadRoutines: async () => store.map((r) => ({ ...r })), unreadable: async () => unreadable, save, enableWatch,
    cliModels: () => [], destinations: () => [], newId: () => `d${++n}`, now: () => now, ...extra,
  });
  /** As converse() hands it over: inherited from `from`, the sprouts it saw. */
  const propose = (routine: Routine, problem?: string, from: Routine[] = store) =>
    h.propose({
      updating: false, ...inheritRoutineFields(from.find((r) => r.name === routine.name), routine), prior: definitionSnapshot(routine.name, from),
      ...(problem ? { problem } : {}),
    } as ProposedRoutine, "m1");
  const confirm = (id: string) => h.save(id, "m1", () => true);
  return { h, store, unreadable, save, enableWatch, propose, confirm };
}

describe("desktop sprout drafts (#982)", () => {
  test("Save turns a scheduled draft on; the renderer hands back only the id", async () => {
    const s = setup();
    const card = await s.propose(cron);
    expect(card).toMatchObject({ id: "d1", name: "album", stops: "Dec 20, 2026, or sooner if found", tellYou: ["Seeds & check-ins (your chat with Bean)"] });
    expect(await s.confirm("d1")).toEqual({ ok: true, name: "album" });
    expect(s.store).toEqual([cron]);
    expect(await s.confirm("d1")).toEqual({ ok: false, error: expect.stringMatching(/expired/) });
  });

  test("notify is offered and shown as what this core has: a desktop or phones; no until reads as running until off; check-ins off is said (#1222)", async () => {
    const { until: _until, ...ongoing } = cron;
    const notifying: Routine = { ...ongoing, sinks: { notify: true } };
    const local = setup([], { notify: "desktop", proactivity: () => "medium" });
    expect(local.h.authoring([]).notify).toBe("desktop");
    expect(await local.propose(notifying)).toMatchObject({
      stops: "Runs until you turn it off", tellYou: ["Seeds & check-ins (your chat with Bean)", "Desktop notification"],
    });
    const headless = setup([], { proactivity: () => "off" });
    expect(headless.h.authoring([]).notify).toBeUndefined();
    expect((await headless.propose(notifying)).tellYou).toEqual([
      "Seeds & check-ins (your chat with Bean) — check-ins are off in Settings",
      "Desktop notification — not available on this core",
    ]);
    for (const [ready, line] of [[true, "Phone notification"], [false, "Phone notification — no phone gets them yet (see Settings)"]] as const) {
      const phones = setup([], { notify: "phone", phonesReady: () => ready, proactivity: () => "medium" });
      expect(phones.h.authoring([]).notify).toBe("phone"); // offered either way: a phone may come later
      expect((await phones.propose(notifying)).tellYou).toEqual(["Seeds & check-ins (your chat with Bean)", line]);
    }
  });

  test("a feed watch saves off, then is seeded from now and turned on", async () => {
    const s = setup();
    await s.propose(feed);
    expect(await s.confirm("d1")).toEqual({ ok: true, name: "album" });
    expect(s.save).toHaveBeenCalledWith({ ...feed, enabled: false }, undefined);
    expect(s.enableWatch).toHaveBeenCalledWith("album", "2026-12-20");
    expect(s.store[0]).toMatchObject({ enabled: true, until: "2026-12-20", feedBrain: true, sinks: {} });
  });

  test("replacing an ended watch saves it off with its old end; the seed commits the new one (#983)", async () => {
    const s = setup([{ ...feed, enabled: false, until: "2026-10-01" }]);
    await s.propose(feed);
    expect(await s.confirm("d1")).toEqual({ ok: true, name: "album" });
    expect(s.save).toHaveBeenCalledWith({ ...feed, enabled: false, until: "2026-10-01" }, JSON.stringify({ ...feed, enabled: false, until: "2026-10-01" }));
    expect(s.enableWatch).toHaveBeenCalledWith("album", "2026-12-20");
    expect(s.store[0]).toMatchObject({ enabled: true, until: "2026-12-20" });
  });

  test("a feed that can't be checked leaves the watch saved off, and says so", async () => {
    const s = setup();
    s.enableWatch.mockRejectedValueOnce(new Error("feed down"));
    await s.propose(feed);
    expect(await s.confirm("d1")).toEqual({ ok: false, partial: true, error: expect.stringMatching(/switched off — couldn't check its feed: feed down/) });
    expect(s.store[0]?.enabled).toBe(false);
  });

  test("a replacement whose saved definition changed after the card refuses, even in the same state", async () => {
    const s = setup([{ ...cron, enabled: true }]);
    expect((await s.propose({ ...cron, cron: "0 8 * * *" })).replaces).toBe("live");
    s.store[0] = { ...cron, enabled: true, sinks: { note: true } }; // edited in Sprouts meanwhile
    expect(await s.confirm("d1")).toEqual({ ok: false, error: '"album" changed since this card — ask me again.' });
    expect(s.save).not.toHaveBeenCalled();
  });

  test("a sprout edited, added or removed while Bean was drafting refuses on the card (#1664)", async () => {
    const guarded: Routine = { ...cron, requires: [{ mode: "needs", key: "quota", is: "ok" }] };
    for (const [saw, now] of [[[cron], [guarded]], [[], [cron]], [[cron], []]] as const) {
      const s = setup([...now]);
      expect((await s.propose({ ...cron, cron: "0 8 * * *" }, undefined, [...saw])).problem).toMatch(/changed while I was drafting/);
      expect(await s.confirm("d1")).toMatchObject({ ok: false });
      expect(s.save).not.toHaveBeenCalled();
    }
  });

  test("a name an unreadable file has is refused on the card, and at Save when it broke since (#1702)", async () => {
    const s = setup();
    expect((await s.propose(cron)).problem).toBeUndefined();
    s.unreadable.push({ file: "Album.json", error: "bad JSON" });
    expect((await s.propose(cron)).problem).toMatch(/can't read "Album\.json".*fix or remove the file, or pick another name/);
    for (const id of ["d1", "d2"]) expect(await s.confirm(id)).toEqual({ ok: false, error: expect.stringMatching(/can't read/) });
    expect(s.save).not.toHaveBeenCalled();
  });

  test("reusing an archived name shows as a replacement and keeps the saved Listed under", async () => {
    const s = setup([{ ...cron, enabled: false, until: "2026-10-01", projects: ["/p/app"] }]);
    expect((await s.propose(cron)).replaces).toBe("archived");
    expect((await s.propose({ ...cron, name: "Album" })).problem).toMatch(/"album" already exists/);
    expect(await s.confirm("d1")).toMatchObject({ ok: true });
    expect(s.store).toEqual([{ ...cron, projects: ["/p/app"] }]);
  });

  test("a replacement keeps the owner's Seeds opt-in (#1158) and shows it on the card before Save", async () => {
    const s = setup([{ ...cron, enabled: false, until: "2026-10-01", feedBrain: true }]);
    const { feedBrain: _omitted, ...drafted } = cron; // the model never writes it
    const card = await s.propose(drafted);
    expect(card.tellYou).toEqual(["Seeds & check-ins (your chat with Bean)"]);
    expect(await s.confirm("d1")).toMatchObject({ ok: true });
    expect(s.store).toEqual([{ ...cron, sinks: {}, feedBrain: true }]);
  });

  test("a replacement keeps coordination fields and shows them; a trigger change must be explicit (#1664)", async () => {
    const chained: Routine = {
      name: "album", enabled: true, triggered: true, group: "Nightly", steps: [check], sinks: {},
      requires: [{ mode: "blockIf", key: "quota", is: "low" }], writes: [{ key: "album", values: ["out"], ttlMinutes: null, on: "step", stepId: "check" }],
      then: [
        { id: "a", target: "notify-me", action: "start" }, { id: "b", target: "feed", action: "check" },
        { id: "c", target: "inbox", action: "queue", task: "Look" },
      ],
    };
    const { cron: _cron, feedBrain: _feed, until: _until, webSearch: _web, ...untimed } = cron;
    const s = setup([chained]);
    const kept = await s.propose({ ...untimed, description: "new" });
    expect(kept.how).toEqual(["After another sprout", "1. chat: Is it out?", "In group Nightly", "Holds while quota = low", "Can set album", "Then starts notify-me", "Then checks feed", "Then queues in inbox"]);
    expect(await s.confirm("d1")).toEqual({ ok: true, name: "album" });
    expect(s.store).toEqual([{ ...chained, description: "new" }]);

    expect((await s.propose({ ...untimed, cron: "0 9 * * *" })).problem).toMatch(/starts after another sprout/);
    const converted = await s.propose({ ...untimed, cron: "0 9 * * *", triggered: false } as unknown as Routine);
    expect(converted.how).toContain("No longer starts after another sprout");
    expect(await s.confirm("d3")).toMatchObject({ ok: true });
    expect(s.store[0]).toMatchObject({ cron: "0 9 * * *", group: "Nightly" });
    expect(s.store[0]).not.toHaveProperty("triggered");
  });

  test("a sprout edited between the check and the lane gives the card back", async () => {
    const s = setup([cron]);
    await s.propose({ ...cron, cron: "0 8 * * *" });
    s.save.mockResolvedValueOnce("changed");
    expect(await s.confirm("d1")).toEqual({ ok: false, error: '"album" changed since this card — ask me again.' });
    expect(s.store).toEqual([cron]);
  });

  test("Save re-checks the replace target, the end date and the draft itself", async () => {
    const s = setup();
    await s.propose(cron);
    s.store.push({ ...cron, enabled: true });
    expect(await s.confirm("d1")).toEqual({ ok: false, error: '"album" changed since this card — ask me again.' });
    const late = setup();
    await late.propose({ ...cron, until: "2026-11-19" });
    expect(await late.confirm("d1")).toEqual({ ok: false, error: expect.stringMatching(/end date has passed/) });
    const bad = setup();
    await bad.propose({ ...cron, sinks: { chatops: [{ transport: "discord", user: "x" }] } });
    expect(await bad.confirm("d1")).toEqual({ ok: false, error: expect.stringMatching(/only to named chat destinations/) });
    expect(bad.save).not.toHaveBeenCalled();
  });

  test("the card's changes are exactly what Save writes, for a cron and a watch (#1695)", async () => {
    const { until: _until, feedBrain: _feed, ...drafted } = cron; // the model wrote neither
    const cronDraft = withDefaultUntil({ ...drafted, enabled: false, cron: "0 8 * * *" }, now) as Routine;
    const cases: [Routine, Routine, string[]][] = [
      [{ ...cron, enabled: false, group: "Ops", needsOwnerApproval: true }, cronDraft, ["When", "Status", "Waiting for your approval"]],
      [{ ...feed, enabled: false, until: "2026-10-01" }, { ...feed, enabled: false }, ["Stops", "Status"]],
      [{ ...feed, until: undefined }, { ...feed, steps: [{ ...check, instruction: "Out yet?" }] }, ["Stops", "Step 1 instruction"]],
      [cron, cron, []],
    ];
    for (const [saved, draft, labels] of cases) {
      const s = setup([saved]);
      const { changes } = await s.propose(draft);
      expect(changes!.map((c) => c.label)).toEqual(expect.arrayContaining(labels));
      if (labels.length === 0) expect(changes).toEqual([]);
      expect(await s.confirm("d1")).toMatchObject({ ok: true });
      const { needsOwnerApproval: _approval, ...written } = s.store[0]!; // the real save drops it (ownerApproved)
      expect(changes).toEqual(sproutChanges(saved, written));
    }
  });

  test("a new sprout and a card that can't be saved list no changes (#1695)", async () => {
    expect(await setup().propose(cron)).not.toHaveProperty("changes");
    expect(await setup([cron]).propose({ ...cron, cron: "0 8 * * *" }, "bad")).not.toHaveProperty("changes");
  });

  test("a draft that failed validation never saves", async () => {
    const s = setup();
    expect((await s.propose(cron, "bad cron")).problem).toBe("bad cron");
    expect(await s.confirm("d1")).toEqual({ ok: false, error: "bad cron" });
    expect(s.save).not.toHaveBeenCalled();
  });

  test("only the chat that built the card saves it, once — a double tap saves once (#1539)", async () => {
    const s = setup();
    await s.propose(cron);
    expect(await s.h.save("d1", "m2", () => true)).toEqual({ ok: false, error: expect.stringMatching(/expired/) });
    const [a, b] = await Promise.all([s.confirm("d1"), s.confirm("d1")]);
    expect([a, b]).toEqual([{ ok: true, name: "album" }, { ok: false, error: expect.stringMatching(/expired/) }]);
    expect(s.save).toHaveBeenCalledTimes(1);
  });

  test("a refused Save keeps the card only while its chat is attached; a release drops it (#1539)", async () => {
    const s = setup();
    await s.propose(cron);
    s.store.push({ ...cron, enabled: true });
    expect(await s.h.save("d1", "m1", () => false)).toMatchObject({ ok: false, error: expect.stringMatching(/changed since/) });
    expect(await s.confirm("d1")).toEqual({ ok: false, error: expect.stringMatching(/expired/) }); // released mid-save: not given back
    const t = setup();
    await t.propose(cron);
    t.save.mockRejectedValueOnce(new Error("disk full"));
    expect(await t.confirm("d1")).toEqual({ ok: false, error: "disk full" });
    t.h.release("m2");
    expect(await t.confirm("d1")).toEqual({ ok: true, name: "album" }); // given back to its live chat; another chat's release kept it
    await t.propose({ ...cron, name: "two" });
    t.h.release("m1");
    expect(await t.confirm("d2")).toEqual({ ok: false, error: expect.stringMatching(/expired/) });
  });

  test("a save that fails after its write isn't offered again (#1924)", async () => {
    const s = setup();
    await s.propose(cron);
    s.save.mockImplementationOnce(async (r) => { s.store.push(r); throw new Error("no lease"); });
    expect(await s.confirm("d1")).toEqual({ ok: false, partial: true, error: expect.stringMatching(/was saved, but.*no lease/) });
    expect(await s.confirm("d1")).toEqual({ ok: false, error: expect.stringMatching(/expired/) });
  });

  test("the tool's names: every sprout, the live and archived lists sorted", () => {
    const s = setup();
    expect(s.h.authoring([{ ...cron, name: "b" }, { ...cron, name: "a" }, { ...cron, name: "old", enabled: false, until: "2026-01-01" }])).toMatchObject({
      transport: "desktop", existing: ["a", "b", "old"], listed: { live: ["a", "b"], archived: ["old"] },
    });
  });
});

test("propose_routine reaches local windows and only the remote shells that announce routineDrafts (#1539)", () => {
  const a = createAttachments({ holder: () => undefined, ofClient: () => [], expire: () => {}, release: () => {}, working: () => false });
  expect(canSaveDrafts(a, 1)).toBe(true);
  const old = a.attach("3f1c2b4a-5d6e-4f70-8a9b-0c1d2e3f4a5b", () => {});
  if (!old.ok) throw new Error(old.message);
  expect(canSaveDrafts(a, old.clientId)).toBe(false);
  const fresh = a.attach("3f1c2b4a-5d6e-4f70-8a9b-0c1d2e3f4a5b", () => {}, { features: new Set(["routineDrafts"] as const) });
  if (!fresh.ok) throw new Error(fresh.message);
  expect(canSaveDrafts(a, fresh.clientId)).toBe(true);
  // A message's own shell decides, whoever has the chat by the time its turn runs (#1974).
  const sentFrom = (features: ShellFeature[]) => shellAt(a, { device: "ios", features: new Set(features) });
  for (const client of [HOST_CLIENT, 1, fresh.clientId]) expect(canSaveDrafts(sentFrom([]), client)).toBe(false);
  expect(canSaveDrafts(sentFrom(["routineDrafts"]), old.clientId)).toBe(true);
  expect(canSaveDrafts(shellAt(a, undefined), 1)).toBe(true);
});

test("a new schedule keeps what the sprout asks for; the card shows a changed one, and sendTo stays (#1781)", async () => {
  const saved: Routine = { ...cron, asks: { for: "accept", sendTo: "dev" } };
  const s = setup([saved]);
  const kept = await s.propose({ ...cron, cron: "0 8 * * *" });
  expect(kept.changes).toEqual([expect.objectContaining({ label: "When" })]);
  await s.confirm(kept.id);
  expect(s.store[0]).toMatchObject({ cron: "0 8 * * *", asks: { for: "accept", sendTo: "dev" } });
  const changed = await s.propose({ ...cron, cron: "0 8 * * *", asks: { for: "read", sendTo: "other" } });
  expect(changed.changes).toEqual([{ label: "When a run succeeds", from: "Ask me to accept it, changes go to dev", to: "Give me a report to read, changes go to dev" }]);
  expect(changed.how).toContain("When a run succeeds: Give me a report to read");
});
