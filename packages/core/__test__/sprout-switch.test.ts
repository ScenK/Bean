import { describe, expect, it } from "vitest";
import { setSproutEnabled, setSproutEnabledTool } from "../src/sprout-switch.js";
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
