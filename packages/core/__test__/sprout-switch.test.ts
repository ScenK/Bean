import { describe, expect, it, vi } from "vitest";
import { extendText, extendUntilProblem, parsePauseRequest, pauseText, resumeOnProblem, setSproutEnabled, setSproutEnabledTool, type SproutPauseRequest } from "../src/sprout-switch.js";
import type { Routine } from "../src/routine-store.js";

const now = new Date(2026, 11, 1, 12);
const sprout = (name: string, extra: Partial<Routine> = {}): Routine =>
  ({ name, enabled: true, cron: "0 8 * * *", steps: [{ kind: "chat", instruction: "x" }], sinks: {}, ...extra }) as Routine;

function store(list: Routine[]) {
  const saved: Routine[] = [];
  return { list, saved, save: async (r: Routine) => { saved.push(r); list.splice(list.findIndex((x) => x.name === r.name), 1, r); } };
}

describe("setSproutEnabled (#1234)", () => {
  it("pauses keeping until and the rest of the definition, then resumes", async () => {
    const s = store([sprout("parcel", { until: "2026-12-20" })]);
    const off = await setSproutEnabled(s.list, "Parcel", false, s.save, now);
    expect(off).toMatchObject({ outcome: "changed", name: "parcel" });
    expect(off.text).toMatch(/^Paused "parcel" — .*a run already going finishes\.$/);
    expect(s.saved[0]).toEqual({ ...sprout("parcel", { until: "2026-12-20" }), enabled: false });
    const on = await setSproutEnabled(s.list, "parcel", true, s.save, now);
    expect(on.outcome).toBe("changed");
    expect(on.text).toMatch(/^Resumed "parcel"\. It runs next at /);
    expect(s.list[0]?.enabled).toBe(true);
  });

  it("resuming clears the owner-approval marker (#1254); pausing keeps it", async () => {
    const s = store([sprout("draft", { enabled: false, needsOwnerApproval: true })]);
    await setSproutEnabled(s.list, "draft", false, s.save, now);
    expect(s.saved).toEqual([]);
    await setSproutEnabled(s.list, "draft", true, s.save, now);
    expect(s.saved[0]).toEqual(sprout("draft"));
  });

  it("is idempotent: already on / already paused changes nothing", async () => {
    const s = store([sprout("a"), sprout("b", { enabled: false })]);
    expect(await setSproutEnabled(s.list, "a", true, s.save, now)).toMatchObject({ outcome: "unchanged", text: '"a" is already on.' });
    expect(await setSproutEnabled(s.list, "b", false, s.save, now)).toMatchObject({ outcome: "unchanged", text: '"b" is already paused.' });
    expect(s.saved).toEqual([]);
  });

  it("refuses to resume an ended sprout (past until, done-ended too), naming it and its end", async () => {
    const s = store([
      sprout("expired", { enabled: false, until: "2026-11-28" }),
      sprout("found", { enabled: false, until: new Date(2026, 10, 30, 9).toISOString() }),
      sprout("lapsed", { until: "2026-11-29" }), // still on: the scheduler hasn't committed its expiry yet
    ]);
    for (const name of ["expired", "found", "lapsed"]) {
      const res = await setSproutEnabled(s.list, name, true, s.save, now);
      expect(res.outcome).toBe("ended");
      expect(res.text).toMatch(new RegExp(`^"${name}" ended (Nov 28|Nov 29|Nov 30), 2026 — it needs a later end date`));
    }
    expect(s.saved).toEqual([]);
  });

  it("treats archived sprouts as gone and needs a unique case-insensitive match", async () => {
    const s = store([sprout("old", { enabled: false, until: "2026-01-01" }), sprout("Mail"), sprout("mail")]);
    expect(await setSproutEnabled(s.list, "old", true, s.save, now)).toMatchObject({ outcome: "missing", text: 'No sprout named "old".' });
    expect((await setSproutEnabled(s.list, "MAIL", false, s.save, now)).outcome).toBe("missing");
    expect(s.saved).toEqual([]);
  });
});

describe("setSproutEnabledTool (#1234)", () => {
  it("enum-constrains to sorted live names, is absent with none, and re-reads at call time", async () => {
    const list = [sprout("b"), sprout("a"), sprout("gone", { enabled: false, until: "2026-01-01" })];
    const s = store(list);
    const tool = setSproutEnabledTool(list, { load: async () => s.list, save: s.save }, () => now)!;
    expect((tool.spec.parameters as { properties: { name: { enum: string[] } } }).properties.name.enum).toEqual(["a", "b"]);
    expect(setSproutEnabledTool([list[2]!], { load: async () => [], save: s.save }, () => now)).toBeUndefined();
    s.list[0] = { ...s.list[0]!, enabled: false }; // paused elsewhere after the turn began
    expect(await tool.run({ name: "b", enabled: false })).toBe('"b" is already paused.');
    expect(await tool.run({ name: "b" })).toBe("error: set_sprout_enabled needs { name, enabled }");
    expect(s.saved).toEqual([]);
  });
});

describe("extending a sprout's end date (#1236)", () => {
  it("accepts a real day after today, at most a year out, in the local calendar", () => {
    expect(extendUntilProblem("2026-12-02", now)).toBeUndefined();
    expect(extendUntilProblem("2027-12-01", now)).toBeUndefined();
    for (const bad of [null, "", undefined, 20261212, "Dec 12", "2026-02-30", "2026-12-12T00:00:00Z"]) {
      expect(extendUntilProblem(bad, now)).toMatch(/YYYY-MM-DD/);
    }
    expect(extendUntilProblem("2026-12-01", now)).toMatch(/after today/);
    expect(extendUntilProblem("2026-11-30", now)).toMatch(/after today/);
    expect(extendUntilProblem("2027-12-02", now)).toMatch(/at most a year/);
  });

  it("the receipt echoes the weekday, the day and the end it had", () => {
    expect(extendText("Parcel", { status: "extended", name: "parcel", until: "2026-12-12", prior: "2026-12-05" }))
      .toBe('Extended "parcel" to Saturday, Dec 12, 2026 (it was Dec 5, 2026) — it\'s on until then.');
    expect(extendText("x", { status: "refused", reason: "unavailable" })).toMatch(/set a later end date in Home/);
    expect(extendText("x", { status: "refused", reason: "failed", detail: "feed down" })).toBe('Couldn\'t extend "x": feed down.');
  });

  it("the tool passes a valid until to the host and refuses everything else before it", async () => {
    const s = store([sprout("parcel", { until: "2026-12-05" })]);
    const extend = vi.fn(async (name: string, until: string) => ({ status: "extended" as const, name, until, prior: "2026-12-05" }));
    const tool = setSproutEnabledTool(s.list, { load: async () => s.list, save: s.save, extend }, () => now)!;
    expect((tool.spec.parameters as { properties: Record<string, unknown> }).properties).toHaveProperty("until");
    expect(await tool.run({ name: "parcel", enabled: true, until: "2026-12-12" })).toMatch(/^Extended "parcel" to Saturday, Dec 12, 2026/);
    expect(await tool.run({ name: "parcel", enabled: false, until: "2026-12-12" })).toMatch(/^error: until goes with enabled: true/);
    for (const until of [null, "", "2026-12-01", "2028-01-01"]) expect(await tool.run({ name: "parcel", enabled: true, until })).toMatch(/^error: /);
    expect(extend).toHaveBeenCalledTimes(1);
    const noHost = setSproutEnabledTool(s.list, { load: async () => s.list, save: s.save }, () => now)!;
    expect(await noHost.run({ name: "parcel", enabled: true, until: "2026-12-12" })).toMatch(/set a later end date in Home/);
    expect(s.saved).toEqual([]); // never a raw save for an extension
  });
});

describe("schedule-pending sprouts (#1454)", () => {
  it("refuse to turn on until a schedule is set, and still pause", async () => {
    const s = store([sprout("graduated", { enabled: false, schedulePending: true })]);
    const on = await setSproutEnabled(s.list, "graduated", true, s.save, now);
    expect(on).toMatchObject({ outcome: "unscheduled" });
    expect(on.text).toMatch(/no schedule yet/);
    expect(s.saved).toEqual([]);
  });
});

describe("pausing a sprout until a day or skipping its next run (#1565)", () => {
  it("resumeOn is refused today, in the past, more than a year out or malformed", () => {
    expect(resumeOnProblem("2026-12-02", now)).toBeUndefined();
    expect(resumeOnProblem("2027-12-01", now)).toBeUndefined();
    for (const bad of [null, "", 20261212, "Monday", "2026-02-30", "2026-12-12T00:00:00Z"]) expect(resumeOnProblem(bad, now)).toMatch(/resume day must be a day as YYYY-MM-DD/);
    expect(resumeOnProblem("2026-12-01", now)).toMatch(/after today/);
    expect(resumeOnProblem("2026-11-30", now)).toMatch(/after today/);
    expect(resumeOnProblem("2027-12-02", now)).toMatch(/at most a year/);
  });

  it("a request is exactly one of resumeOn, skipNext: true or resume: true", () => {
    expect(parsePauseRequest({ resumeOn: "2026-12-22" })).toEqual({ resumeOn: "2026-12-22" });
    expect(parsePauseRequest({ skipNext: true, resume: undefined })).toEqual({ skipNext: true });
    expect(parsePauseRequest({ resume: true })).toEqual({ resume: true });
    for (const bad of [null, "x", {}, { skipNext: false }, { resume: "yes" }, { resumeOn: 1 }, { resumeOn: "2026-12-22", skipNext: true }]) {
      expect(parsePauseRequest(bad)).toBeUndefined();
    }
  });

  it("the reply names the day or the skipped slot and that it picks up by itself", () => {
    expect(pauseText("x", { status: "paused", name: "Morning brief", until: new Date(2026, 11, 22).toISOString() }))
      .toBe('Paused "Morning brief" until Tuesday, Dec 22 — it picks up on schedule after that.');
    expect(pauseText("x", { status: "paused", name: "m", until: new Date(2026, 11, 2, 8, 0, 0, 1).toISOString(), skipped: new Date(2026, 11, 2, 8).toISOString() }))
      .toBe('Skipped "m"\'s next run (Wednesday, Dec 2, 8:00 AM) — it picks up on schedule after that.');
    expect(pauseText("x", { status: "resumed", name: "m" })).toBe('Resumed "m" — its schedule restarts from now.');
    expect(pauseText("w", { status: "refused", reason: "watch" })).toMatch(/can only be turned off/);
    expect(pauseText("x", { status: "refused", reason: "invalid", detail: "the resume day must be after today" })).toBe('Couldn\'t pause "x": the resume day must be after today.');
  });

  it("the tool sends a named day or a skip to the host with enabled: false, and refuses everything else before it", async () => {
    const s = store([sprout("brief")]);
    const pause = vi.fn(async (name: string, req: SproutPauseRequest) => "resumeOn" in req
      ? { status: "paused" as const, name, until: new Date(2026, 11, 22).toISOString() }
      : { status: "refused" as const, reason: "unpaused" as const });
    const tool = setSproutEnabledTool(s.list, { load: async () => s.list, save: s.save, pause }, () => now)!;
    const props = (tool.spec.parameters as { properties: Record<string, unknown> }).properties;
    expect(props).toHaveProperty("resumeOn");
    expect(props).toHaveProperty("skipNext");
    expect(await tool.run({ name: "brief", enabled: false, resumeOn: "2026-12-22" })).toMatch(/^Paused "brief" until Tuesday, Dec 22/);
    expect(pause).toHaveBeenLastCalledWith("brief", { resumeOn: "2026-12-22" });
    await tool.run({ name: "brief", enabled: false, skipNext: true });
    expect(pause).toHaveBeenLastCalledWith("brief", { skipNext: true });
    expect(await tool.run({ name: "brief", enabled: true, resumeOn: "2026-12-22" })).toMatch(/^error: resumeOn and skipNext go with enabled: false/);
    expect(await tool.run({ name: "brief", enabled: false, resumeOn: "2026-12-22", skipNext: true })).toMatch(/not both/);
    for (const resumeOn of ["", "2026-12-01", "2028-01-01"]) expect(await tool.run({ name: "brief", enabled: false, resumeOn })).toMatch(/^error: /);
    expect(pause).toHaveBeenCalledTimes(2);
    // Resume: an on sprout asks the host to clear a pause; with none it's "already on".
    expect(await tool.run({ name: "brief", enabled: true })).toBe('"brief" is already on.');
    expect(pause).toHaveBeenLastCalledWith("brief", { resume: true });
    const noHost = setSproutEnabledTool(s.list, { load: async () => s.list, save: s.save }, () => now)!;
    expect(await noHost.run({ name: "brief", enabled: false, skipNext: true })).toMatch(/isn't reachable from here/);
    // A resume the host couldn't answer says so instead of "already on".
    for (const reason of ["standby", "unavailable", "failed"] as const) {
      const down = setSproutEnabledTool(s.list, { load: async () => s.list, save: s.save, pause: async () => ({ status: "refused" as const, reason }) }, () => now)!;
      expect(await down.run({ name: "brief", enabled: true })).not.toMatch(/already on/);
    }
    expect(s.saved).toEqual([]); // a dated pause never writes the definition
  });
});
