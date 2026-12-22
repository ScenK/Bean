import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeDb } from "../src/db.js";
import { MIND_ACTIVE_CAP, applyPulsePlan, listMindItems } from "../src/mind-store.js";
import { loadPulseState, runProactivePulse, updatePulseState, type PulseDeps } from "../src/pulse.js";
import {
  SCHEDULE_CHAT_MAX, claimDueScheduleNudge, loadPulseSchedule, markImminentBlocksCovered, markMorningBriefPosted, muteEventTool,
  parseScheduleEvents, reconcilePulseSchedule, scheduleData, scheduleDigest, setEventMuted, type ScheduleInput,
} from "../src/pulse-schedule.js";
import type { ConvoMsg } from "../src/converse.js";
import type { Routine, RoutineState } from "../src/routine-store.js";

let dir: string;
let file: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "bean-sched-")); file = join(dir, "bean.db"); });
afterEach(() => { closeDb(file); rmSync(dir, { recursive: true, force: true }); });

const at = (d: number, h: number, m = 0) => new Date(2026, 10, d, h, m);
const RUN = "2026-11-27T13:00:00.000Z";
const ev = (key: string, start: Date, end: Date, extra: Partial<ScheduleInput> = {}): ScheduleInput =>
  ({ id: `cal:${key}`, sprout: "cal", startedAt: RUN, start: start.toISOString(), end: end.toISOString(), title: key, participation: "accepted", ...extra }) as ScheduleInput;
const claimAt = (now: Date) => claimDueScheduleNudge(file, now);

describe("parseScheduleEvents — validation", () => {
  const now = new Date("2026-11-27T16:00:00Z"); // 10:00 at -06:00, whatever the runner's TZ
  const runOf = (sprout: unknown, startedAt: unknown) => (sprout === "cal" && startedAt === RUN ? { sprout: "cal", startedAt: RUN } : undefined);
  const base = { key: "k", sprout: "cal", startedAt: RUN, start: "2026-11-27T12:00:00-06:00", end: "2026-11-27T12:30:00-06:00", title: "Sync", participation: "accepted" };

  it("keeps a valid offset-bearing event and normalizes it", () => {
    const [e] = parseScheduleEvents([{ ...base, title: "  Sync\n  up  ", context: "Room 4" }], runOf, now);
    expect(e).toMatchObject({ id: "cal:k", title: "Sync up", context: "Room 4", participation: "accepted", start: "2026-11-27T18:00:00.000Z" });
  });

  it("treats a key echoed back with the sprout prefix (from the digest) as the same event", () => {
    const out = parseScheduleEvents([{ ...base, key: "cal:k" }, { ...base, key: "cal:cal:k" }, { ...base, key: "cal:" }], runOf, now);
    expect(out.map((e) => e.id)).toEqual(["cal:k", "cal:k"]);
  });

  it("drops bad provenance, offset-less or invalid times, end < start, out-of-horizon, unknown participation", () => {
    const bad = [
      { ...base, sprout: "other" },
      { ...base, startedAt: "2026-11-27T00:00:00.000Z" },
      { ...base, start: "2026-11-27T12:00:00", end: "2026-11-27T12:30:00" },
      { ...base, start: "tomorrow at noon" },
      { ...base, end: "2026-11-27T11:00:00-06:00" },
      { ...base, start: "2026-11-29T12:00:00-06:00", end: "2026-11-29T13:00:00-06:00" },
      { ...base, start: "2026-11-27T08:00:00-06:00", end: "2026-11-27T08:30:00-06:00" },
      { ...base, start: "2026-11-28T00:00:00-06:00", end: "2026-11-29T00:00:00-06:00" }, // an all-day item as times
      { ...base, participation: "maybe" },
      { ...base, participation: undefined },
      { ...base, key: "" },
      { ...base, key: "k".repeat(201) }, // over-long: dropped, never clipped into another event's id
      "not an object",
    ];
    expect(parseScheduleEvents(bad, runOf, now)).toEqual([]);
    expect(parseScheduleEvents("nope", runOf, now)).toEqual([]);
  });

  it("turns cancelled and needs-action into removals, and caps a pass at 20", () => {
    const out = parseScheduleEvents([{ ...base, status: "cancelled" }, { key: "j", sprout: "cal", startedAt: RUN, participation: "Needs-Action" }], runOf, now);
    expect(out).toEqual([
      { id: "cal:k", sprout: "cal", startedAt: RUN, remove: true },
      { id: "cal:j", sprout: "cal", startedAt: RUN, remove: true },
    ]);
    expect(parseScheduleEvents(Array.from({ length: 30 }, (_, i) => ({ ...base, key: `k${i}` })), runOf, now)).toHaveLength(20);
  });
});

describe("reconcilePulseSchedule", () => {
  it("keeps the nudge receipt while start is unchanged, resets it on reschedule, removes cancelled, prunes past", () => {
    reconcilePulseSchedule(file, [ev("a", at(27, 10, 30), at(27, 11)), ev("b", at(27, 15), at(27, 16)), ev("old", at(27, 8), at(27, 8, 30))], at(27, 10));
    expect(claimAt(at(27, 10, 20))?.eventIds).toEqual(["cal:a"]);
    // A concurrent reconcile with the same start keeps the receipt (no re-fire).
    reconcilePulseSchedule(file, [ev("a", at(27, 10, 30), at(27, 11), { title: "renamed" } as Partial<ScheduleInput>)], at(27, 10, 21));
    expect(loadPulseSchedule(file).events.find((e) => e.id === "cal:a")).toMatchObject({ title: "renamed", nudgedForStartAt: at(27, 10, 30).toISOString() });
    expect(claimAt(at(27, 10, 22))).toBeUndefined();
    // Moved: receipt cleared, fires again at the new T−10.
    reconcilePulseSchedule(file, [ev("a", at(27, 13), at(27, 14)), { id: "cal:b", sprout: "cal", startedAt: RUN, remove: true }], at(27, 10, 25));
    const s = loadPulseSchedule(file);
    expect(s.events.map((e) => e.id)).toEqual(["cal:a"]); // b cancelled, old pruned an hour past its end
    expect(s.events[0]!.nudgedForStartAt).toBeUndefined();
    expect(claimAt(at(27, 12, 49))).toBeUndefined();
    expect(claimAt(at(27, 12, 50))?.eventIds).toEqual(["cal:a"]);
  });

  it("an older run never overwrites a newer run's version", () => {
    const newer = "2026-11-27T15:00:00.000Z";
    reconcilePulseSchedule(file, [ev("a", at(27, 14), at(27, 15), { startedAt: newer } as Partial<ScheduleInput>)], at(27, 10));
    reconcilePulseSchedule(file, [ev("a", at(27, 11), at(27, 12)), { id: "cal:a", sprout: "cal", startedAt: RUN, remove: true }], at(27, 10, 5));
    expect(loadPulseSchedule(file).events[0]).toMatchObject({ start: at(27, 14).toISOString() });
  });
});

describe("claimDueScheduleNudge — blocks and due times", () => {
  it("merges gap <= 15m (running max end, overlaps included) into one block nudged once at T−10", () => {
    reconcilePulseSchedule(file, [
      ev("a", at(27, 14), at(27, 15)),
      ev("in", at(27, 14, 10), at(27, 14, 20)), // overlaps; running max end stays 15:00
      ev("b", at(27, 15, 15), at(27, 16)), // gap exactly 15m → merged
      ev("c", at(27, 16, 16), at(27, 17)), // gap 16m → its own block
    ], at(27, 9));
    expect(claimAt(at(27, 13, 49))).toBeUndefined();
    const n = claimAt(at(27, 13, 50))!;
    expect(n.eventIds).toEqual(["cal:a", "cal:in", "cal:b"]);
    expect(n.title).toBe("In 10 min: 3 back-to-back, 14:00–16:00");
    expect(n.body.split("\n")[0]).toBe("14:00–15:00 a");
    expect(n.ttlMinutes).toBe(130);
    expect(claimAt(at(27, 13, 55))).toBeUndefined();
    expect(claimAt(at(27, 16, 5))).toBeUndefined();
    expect(claimAt(at(27, 16, 6))?.eventIds).toEqual(["cal:c"]);
  });

  it("an event added or moved within 30m of its start claims right away and doesn't re-fire at T−10", () => {
    reconcilePulseSchedule(file, [ev("soon", at(27, 10, 25), at(27, 10, 55))], at(27, 10));
    const n = claimAt(at(27, 10, 0))!;
    expect(n).toMatchObject({ title: "In 25 min: soon", eventIds: ["cal:soon"], ttlMinutes: 55 });
    expect(claimAt(at(27, 10, 15))).toBeUndefined();
    // 31 minutes out: waits for T−10.
    reconcilePulseSchedule(file, [ev("later", at(27, 11, 31), at(27, 12))], at(27, 11));
    expect(claimAt(at(27, 11, 1))).toBeUndefined();
  });

  it("never fires for an event that already started (sleep across a meeting)", () => {
    reconcilePulseSchedule(file, [ev("a", at(27, 14), at(27, 15))], at(27, 9));
    expect(claimAt(at(27, 14, 5))).toBeUndefined();
    expect(claimAt(at(27, 14))).toBeUndefined();
  });

  it("overnight: only accepted/organizer, a tentative neighbour stays out of the block, 3 per night", () => {
    reconcilePulseSchedule(file, [
      ev("flight", at(28, 3), at(28, 4), { participation: "organizer" } as Partial<ScheduleInput>),
      ev("cold", at(28, 4, 5), at(28, 5), { participation: "tentative" } as Partial<ScheduleInput>),
    ], at(27, 21));
    const n = claimAt(at(28, 2, 50))!;
    expect(n.eventIds).toEqual(["cal:flight"]);
    expect(claimAt(at(28, 3, 56))).toBeUndefined(); // tentative waits for daytime
    expect(claimAt(at(28, 7))).toBeUndefined(); // started by then — never late
    // The cap: three overnight claims per night, then nothing until 07:00.
    reconcilePulseSchedule(file, [1, 2, 3].map((i) => ev(`n${i}`, at(28, 4, i * 20 + 30), at(28, 4, i * 20 + 31))), at(27, 21));
    expect(claimAt(at(28, 4, 45))?.eventIds).toEqual(["cal:n1"]);
    expect(claimAt(at(28, 5, 5))?.eventIds).toEqual(["cal:n2"]);
    expect(claimAt(at(28, 5, 25))).toBeUndefined();
    expect(loadPulseSchedule(file).overnight).toEqual({ night: "2026-11-27", count: 3 });
  });

  it("a tentative event claims in the daytime", () => {
    reconcilePulseSchedule(file, [ev("t", at(27, 15), at(27, 16), { participation: "tentative" } as Partial<ScheduleInput>)], at(27, 9));
    expect(claimAt(at(27, 14, 50))?.body).toBe("15:00–16:00 t (tentative)");
  });
});

describe("covered blocks and the morning brief", () => {
  it("markImminentBlocksCovered marks blocks starting within 15m and returns them for the notification", () => {
    reconcilePulseSchedule(file, [ev("a", at(27, 10, 12), at(27, 11)), ev("b", at(27, 12), at(27, 13))], at(27, 9));
    const covered = markImminentBlocksCovered(file, at(27, 10));
    expect(covered.map((c) => c.eventIds)).toEqual([["cal:a"]]);
    expect(claimAt(at(27, 10, 2))).toBeUndefined();
    expect(markImminentBlocksCovered(file, at(27, 10, 3))).toEqual([]);
  });

  it("markMorningBriefPosted records the local day", () => {
    markMorningBriefPosted(file, at(27, 8));
    expect(loadPulseSchedule(file).briefedDay).toBe("2026-11-27");
  });
});

describe("muting an event (#1420)", () => {
  const LATER = "2026-11-27T14:00:00.000Z";

  it("survives a newer run with the same start; a moved start clears it and nudges again", () => {
    reconcilePulseSchedule(file, [ev("a", at(27, 15), at(27, 16))], at(27, 9));
    expect(setEventMuted(file, "cal:a", true)?.title).toBe("a");
    reconcilePulseSchedule(file, [ev("a", at(27, 15), at(27, 16), { startedAt: LATER })], at(27, 10));
    expect(claimAt(at(27, 14, 55))).toBeUndefined();
    reconcilePulseSchedule(file, [ev("a", at(27, 17), at(27, 18), { startedAt: LATER })], at(27, 11));
    expect(loadPulseSchedule(file).events[0]!.mutedForStartAt).toBeUndefined();
    expect(claimAt(at(27, 16, 50))?.eventIds).toEqual(["cal:a"]);
  });

  it("a muted event next to a live one is neither listed, nor sets the nudge time, nor marked nudged", () => {
    reconcilePulseSchedule(file, [ev("off", at(27, 15), at(27, 15, 30)), ev("live", at(27, 15, 30), at(27, 16))], at(27, 9));
    setEventMuted(file, "cal:off", true);
    expect(claimAt(at(27, 14, 55))).toBeUndefined();
    const nudge = claimAt(at(27, 15, 20));
    expect(nudge?.eventIds).toEqual(["cal:live"]);
    expect(nudge?.body).not.toContain("off");
    expect(loadPulseSchedule(file).events.find((e) => e.id === "cal:off")!.nudgedForStartAt).toBeUndefined();
  });

  it("markImminentBlocksCovered skips it; unmuting brings the heads-up back; an unknown id changes nothing", () => {
    reconcilePulseSchedule(file, [ev("a", at(27, 10, 12), at(27, 11))], at(27, 9));
    setEventMuted(file, "cal:a", true);
    expect(markImminentBlocksCovered(file, at(27, 10))).toEqual([]);
    const before = loadPulseSchedule(file);
    expect(setEventMuted(file, "cal:nope", false)).toBeUndefined();
    expect(loadPulseSchedule(file)).toEqual(before);
    setEventMuted(file, "cal:a", false);
    expect(claimAt(at(27, 10, 3))?.eventIds).toEqual(["cal:a"]);
  });

  it("Pulse's digest still lists it with its key, marked muted", () => {
    reconcilePulseSchedule(file, [ev("a", at(27, 15), at(27, 16))], at(27, 9));
    setEventMuted(file, "cal:a", true);
    const digest = scheduleDigest(loadPulseSchedule(file), at(27, 10));
    expect(digest).toMatch(/^\[muted by the owner\] .*key=cal:a/);
    expect(digest).not.toContain("[block");
  });

  it("the tool names the event and its time, and refuses bad args, an unknown id and the dial off", async () => {
    const start = new Date(Date.now() + 3 * 3_600_000);
    reconcilePulseSchedule(file, [ev("a", start, new Date(start.getTime() + 60_000))]);
    const tool = muteEventTool(async (id, muted) => setEventMuted(file, id, muted));
    const when = `${start.toDateString().slice(0, 10)} ${String(start.getHours()).padStart(2, "0")}:${String(start.getMinutes()).padStart(2, "0")}`;
    expect(await tool.run({ id: "cal:a", muted: true })).toBe(`heads-up muted: a (${when})`);
    expect(await tool.run({ id: "cal:a", muted: false })).toBe(`heads-up back on: a (${when})`);
    expect(await tool.run({ id: "cal:zzz", muted: true })).toMatch(/nothing changed/);
    expect(await tool.run({ id: "cal:a" })).toMatch(/^error/);
    expect(await muteEventTool(async () => "off").run({ id: "cal:a", muted: true })).toMatch(/^not changed/);
  });
});

describe("scheduleData — what chat sees (#1420)", () => {
  const RECENT = at(27, 6, 30).toISOString();
  const data = (inputs: ScheduleInput[], now: Date): string => {
    reconcilePulseSchedule(file, inputs, now);
    return scheduleData(loadPulseSchedule(file).events, now);
  };

  it("lists in-progress and muted events with the sync time and id, leaving out ended ones", () => {
    reconcilePulseSchedule(file, [ev("m", at(27, 15), at(27, 16), { startedAt: RECENT })], at(27, 9));
    setEventMuted(file, "cal:m", true);
    const out = data([ev("now", at(27, 9, 30), at(27, 10, 30), { startedAt: RECENT }), ev("done", at(27, 9), at(27, 9, 45), { startedAt: RECENT })], at(27, 10));
    expect(out).toContain('- Fri Nov 27 09:30–10:30 now (accepted; in progress; synced Fri Nov 27 06:30; id="cal:now")');
    expect(out).toContain('m (accepted; heads-up muted; synced Fri Nov 27 06:30; id="cal:m")');
    expect(out).not.toContain("cal:done");
  });

  it("keeps tentative events during quiet hours, across midnight", () => {
    expect(data([ev("t", at(27, 23, 30), at(28, 0, 30), { startedAt: RECENT, participation: "tentative" })], at(27, 23)))
      .toContain("- Fri Nov 27 23:30–Sat Nov 28 00:30 t (tentative;");
  });

  it("drops events from runs older than 24h, and then says the schedule is unknown", () => {
    const stale = ev("a", at(27, 15), at(27, 16), { startedAt: at(26, 9, 59).toISOString() });
    const out = data([stale], at(27, 10));
    expect(out).not.toContain("cal:a");
    expect(out).toContain("unknown, not empty");
    expect(data([{ ...stale, startedAt: at(26, 10).toISOString() } as ScheduleInput], at(27, 10))).toContain("cal:a");
  });

  it("caps at the soonest 12 in the next 24h", () => {
    const many = Array.from({ length: 14 }, (_, i) => ev(`e${i}`, at(27, 11, i), at(27, 12), { startedAt: RECENT }));
    const out = data([...many, ev("far", at(28, 12), at(28, 13), { startedAt: RECENT })], at(27, 10));
    expect(out.match(/^- /gm)).toHaveLength(SCHEDULE_CHAT_MAX);
    expect(out).toContain('"cal:e11"');
    expect(out).not.toContain('"cal:e12"');
    expect(scheduleData(loadPulseSchedule(file).events.filter((e) => e.id === "cal:far"), at(27, 10))).toContain("unknown, not empty");
  });
});

describe("runProactivePulse — events", () => {
  const cal = (startedAt: Date) => ({ id: `r-${startedAt.getTime()}`, startedAt: startedAt.toISOString(), finishedAt: startedAt.toISOString(), status: "ok", digest: "Calendar: 14:00 Design review (accepted)", steps: [] });
  const routine = { name: "cal", enabled: true, feedBrain: true, cron: "0 8 * * *", steps: [{ kind: "chat", instruction: "x" }], sinks: {} } as unknown as Routine;
  const event = (o: Record<string, unknown> = {}) => ({ key: "dr", sprout: "cal", startedAt: at(27, 8).toISOString(), start: at(27, 14).toISOString(), end: at(27, 15).toISOString(), title: "Design review", participation: "accepted", ...o });
  const deps = (replyObj: unknown, over: Partial<PulseDeps> = {}): PulseDeps => ({
    chat: vi.fn(async () => ({ content: JSON.stringify(replyObj), toolCalls: [] })),
    model: "m", dbFile: file, proactivity: "medium",
    loadRoutines: async () => [routine],
    loadRoutineStates: async () => ({ cal: { history: [cal(at(27, 8))] } }) as unknown as Record<string, RoutineState>,
    ownerSubjectIds: async () => [],
    now: () => at(27, 10),
    ...over,
  });

  it("tracks events from a fresh run even with the Seeds cap full, and flags the morning overview", async () => {
    applyPulsePlan(file, { upserts: Array.from({ length: MIND_ACTIVE_CAP }, (_, i) => ({ topicKey: `s${i}`, text: `seed ${i}` })), resolve: [] }, at(27, 9));
    const d = deps({ seeds: [], resolve: [], post: "Today: design review at 2.", includesMorningSchedule: true, events: [event(), event({ key: "x", sprout: "nope" })] });
    const res = await runProactivePulse(d);
    expect(res.includesMorningSchedule).toBe(true);
    expect(listMindItems(file).filter((s) => s.status === "active")).toHaveLength(MIND_ACTIVE_CAP);
    expect(loadPulseSchedule(file).events.map((e) => e.id)).toEqual(["cal:dr"]);
    const msgs = (d.chat as ReturnType<typeof vi.fn>).mock.calls[0]![0].messages as ConvoMsg[];
    expect(msgs[0]!.content).toMatch(/includesMorningSchedule/);
    expect(msgs[0]!.content).toMatch(/All-day items[^]*never in events/);
    expect(msgs[0]!.content).toMatch(/unknown, not empty/);
    expect(msgs.map((m) => m.content).join("\n")).toContain("Today's schedule overview is not posted yet");
  });

  it("ignores events from a run it already processed, and a failed .state.json read leaves the schedule alone", async () => {
    reconcilePulseSchedule(file, [ev("keep", at(27, 16), at(27, 17))], at(27, 9));
    updatePulseState(file, (s) => ({ ...s, lastPulseAt: at(27, 9).toISOString() }));
    applyPulsePlan(file, { upserts: [{ topicKey: "s", text: "seed" }], resolve: [] }, at(27, 9, 30)); // not an idle pass
    await runProactivePulse(deps({ seeds: [], resolve: [], post: null, events: [event()] }));
    expect(loadPulseSchedule(file).events.map((e) => e.id)).toEqual(["cal:keep"]);
    await runProactivePulse(deps({ seeds: [], resolve: [], post: null, events: [event({ key: "keep", status: "cancelled" })] }, {
      loadRoutineStates: async () => { throw new Error("bad json"); },
      now: () => at(27, 12, 30),
    }));
    expect(loadPulseSchedule(file).events.map((e) => e.id)).toEqual(["cal:keep"]);
  });

  it("a failed history read keeps the watermark, so the recovered pass still takes those runs' events", async () => {
    const r = await runProactivePulse(deps({ seeds: [], resolve: [], post: null, events: [event()] }, {
      loadRoutineStates: async () => { throw new Error("bad json"); },
    }));
    expect(r.historyUnavailable).toBe(true);
    expect(loadPulseState(file).lastPulseAt).toBeUndefined();
    await runProactivePulse(deps({ seeds: [], resolve: [], post: null, events: [event()] }, { now: () => at(27, 10, 5) }));
    expect(loadPulseSchedule(file).events.map((e) => e.id)).toEqual(["cal:dr"]);
  });

  it("inside the cooldown, only today's first schedule overview gets through (#1208)", async () => {
    updatePulseState(file, (s) => ({ ...s, lastPostAt: at(27, 9, 50).toISOString(), introduced: true }));
    const d = deps({ seeds: [], resolve: [], post: "Today: design review at 2.", includesMorningSchedule: true, events: [] });
    const res = await runProactivePulse(d);
    expect(res).toMatchObject({ postBlocked: "cooldown", post: "Today: design review at 2.", includesMorningSchedule: true });
    const user = ((d.chat as ReturnType<typeof vi.fn>).mock.calls[0]![0].messages as ConvoMsg[]).at(-1)!.content;
    expect(user).toContain("Only today's schedule overview may be posted");
    // Not a schedule overview, or today's already went out: still blocked.
    expect((await runProactivePulse(deps({ seeds: [], resolve: [], post: "Hi", events: [] }, { now: () => at(27, 10, 5) }))).post).toBeUndefined();
    markMorningBriefPosted(file, at(27, 10, 6));
    expect((await runProactivePulse(deps({ seeds: [], resolve: [], post: "Today again", includesMorningSchedule: true, events: [] }, { now: () => at(27, 10, 10) }))).post).toBeUndefined();
  });
});
