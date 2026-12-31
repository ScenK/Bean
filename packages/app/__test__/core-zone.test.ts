import { describe, expect, it } from "vitest";
import type { Routine } from "@bean/core";
import { nextRunShort, nextRunView, scheduleZone, UNKNOWN_TZ, whenLabel } from "../src/renderer/components/routines/core-zone.js";
import { watchNextText, watchStatusLine } from "../src/renderer/components/routines/watch-status.js";
import { destinations, notifyVia } from "../src/renderer/components/routines/chat-sinks.js";
import type { SproutStanding } from "@bean/core";
import type { RoutineStateView } from "@bean/host";
import { nextRunText } from "../src/renderer/components/routines/HistoryTab.js";

const pad2 = (n: number): string => String(n).padStart(2, "0");
const here = (d: Date): string => `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;

describe("scheduleZone", () => {
  it("a local core reads as local time, whatever its handshake says", () => {
    expect(scheduleZone({ host: undefined, tz: "Asia/Tokyo" }, "UTC")).toEqual({ timeZone: undefined, label: "local time", unknown: false, differs: false });
  });
  it("a remote core computes in its own zone, named by host", () => {
    expect(scheduleZone({ host: "me@devbox", tz: "Asia/Tokyo" }, "America/New_York"))
      .toEqual({ timeZone: "Asia/Tokyo", label: "me@devbox time (Asia/Tokyo)", unknown: false, differs: true });
    expect(scheduleZone({ host: "me@devbox", tz: "UTC" }, "UTC").differs).toBe(false);
  });
  it("an older remote core without tz falls back to this computer's clock, saying so", () => {
    expect(scheduleZone({ host: "me@devbox", tz: undefined }, "UTC")).toEqual({ timeZone: undefined, label: "this computer's time", unknown: true, differs: false });
  });
});

describe("schedule text in the core's zone", () => {
  // 2026-07-10 01:00 UTC = 10:00 Tokyo (Fri); "0 9 * * *" next fires Sat 09:00 Tokyo = 00:00 UTC.
  const now = new Date("2026-07-10T01:00:00Z");
  const next = new Date("2026-07-11T00:00:00Z");
  const tokyo = scheduleZone({ host: "devbox", tz: "Asia/Tokyo" }, "Not/This");

  it("the Sprouts editor line names the core's clock and the local equivalent", () => {
    expect(nextRunView("0 9 * * *", now, tokyo)).toEqual({ ok: true, text: `Next run in 23h · tomorrow 09:00 devbox time (Asia/Tokyo) (${here(next)} here)` });
    expect(nextRunView("nope", now, tokyo).ok).toBe(false);
  });
  it("days are counted on the core's calendar", () => {
    // 2026-07-12 23:30 UTC is already Monday 08:30 in Tokyo: a Monday 09:00 run is "today" there.
    expect(whenLabel(new Date("2026-07-13T00:00:00Z"), new Date("2026-07-12T23:30:00Z"), "Asia/Tokyo")).toBe("today 09:00");
    expect(whenLabel(new Date("2026-07-15T00:00:00Z"), new Date("2026-07-12T23:30:00Z"), "Asia/Tokyo")).toBe("Wed 09:00");
  });
  it("the History tab's nextRunText uses it too", () => {
    const r: Routine = { name: "r", enabled: true, cron: "0 9 * * *", steps: [], sinks: {} };
    expect(nextRunText(r, undefined, tokyo, now)).toBe(`next run 09:00 devbox time (Asia/Tokyo) (${here(next)} here)`);
    expect(nextRunShort("0 9 * * *", now, { ...tokyo, differs: false })).toBe("next run 09:00 devbox time (Asia/Tokyo)");
  });
  it("one that starts after another has no next run to name (#1669)", () => {
    const r: Routine = { name: "r", enabled: true, triggered: true, steps: [], sinks: {} };
    expect(nextRunText(r, undefined, tokyo, now)).toBe("runs after another sprout");
    expect(nextRunText({ ...r, enabled: false }, undefined, tokyo, now)).toMatch(/^paused/);
    expect(nextRunText(r, undefined, tokyo, now, true)).toBe("Nothing starts this yet");
  });
  it("a held run, a pause and broken wiring say so instead of a next run (#1670)", () => {
    const r: Routine = { name: "r", enabled: true, cron: "0 9 * * *", steps: [], sinks: {} };
    const at = (standing: Partial<SproutStanding>, more: Partial<RoutineStateView> = {}): string =>
      nextRunText(r, { history: [], running: false, runningCount: 0, standing: { kind: "blocked", text: "", runningCount: 0, ...standing }, ...more }, tokyo, now);
    const blocked = [{ guard: { mode: "blockIf" as const, key: "ci", is: "red" }, why: "set" as const }];
    expect(at({ blocked })).toBe("Blocked · ci = red");
    expect(at({ blocked, heldSlotAt: "2026-07-09T22:00:00Z" })).toBe("07:00 run waiting · ci = red");
    expect(at({ kind: "paused" }, { pausedUntil: "2026-07-15T15:00:00.000Z" })).toMatch(/^Paused until Thu, Jul 16/);
    expect(at({ kind: "fix", text: "Needs fixing · requires 1 needs a signal key" })).toBe("Needs fixing · condition 1 needs a signal key");
  });
  it("an unknown core zone says it's showing this computer's time", () => {
    const unknown = scheduleZone({ host: "devbox", tz: undefined });
    const r: Routine = { name: "r", enabled: true, cron: "0 9 * * *", steps: [], sinks: {} };
    expect(nextRunText(r, undefined, unknown, now)).toBe(`next run 09:00 (${UNKNOWN_TZ})`);
    expect(nextRunView("0 9 * * *", now, unknown).text).toContain(UNKNOWN_TZ);
  });
  it("a local core keeps the plain local wording", () => {
    const local = scheduleZone({ host: undefined, tz: undefined });
    expect(nextRunShort("0 9 * * *", now, local)).toMatch(/^next run 09:00$/);
  });
  it("a watch window is judged on the core's clock", () => {
    // 01:00 UTC = 10:00 Tokyo: inside a 09:00–17:00 window there, whatever this computer's clock says.
    const w: Routine = { name: "w", enabled: true, watch: { kind: "command", command: "x", window: { from: "09:00", to: "17:00" } }, steps: [], sinks: {} };
    expect(watchNextText(w, undefined, now, tokyo)).toBe("watching for new items · not checked yet");
    // 12:00 UTC = 21:00 Tokyo: outside, and the opening time is labelled with the core's clock.
    const late = new Date("2026-07-10T12:00:00Z");
    const sameZone = { ...tokyo, differs: false };
    expect(watchNextText(w, undefined, late, sameZone)).toBe("next check 09:00 devbox time (Asia/Tokyo) · not checked yet");
    expect(watchStatusLine(w, undefined, late, sameZone).text).toContain("next check 09:00 devbox time (Asia/Tokyo) · ");
    // With the zones differing, the opening also reads in this computer's time.
    const opens = new Date("2026-07-11T00:00:00Z");
    const tokyoElsewhere = tokyo; // this computer isn't in Tokyo ("Not/This")
    expect(watchNextText(w, undefined, late, tokyoElsewhere)).toBe(`next check 09:00 devbox time (Asia/Tokyo) (${here(opens)} here) · not checked yet`);
    expect(watchStatusLine(w, undefined, late, tokyoElsewhere).text).toContain(`(${here(opens)} here)`);
  });
  it("a window opening that spring-forward skips reads as when polling really resumes, on both clocks", () => {
    // New York 2026-03-08: 02:30 doesn't exist; the 02:30–04:00 window opens at 03:00 EDT = 07:00Z.
    const ny = scheduleZone({ host: "devbox", tz: "America/New_York" }, "Not/This");
    const w: Routine = { name: "w", enabled: true, watch: { kind: "command", command: "x", window: { from: "02:30", to: "04:00" } }, steps: [], sinks: {} };
    expect(watchNextText(w, undefined, new Date("2026-03-08T05:00:00Z"), ny))
      .toBe(`next check 03:00 devbox time (America/New_York) (${here(new Date("2026-03-08T07:00:00Z"))} here) · not checked yet`);
  });
  it("a window judged on this computer's clock (unknown core zone) says so, inside the window too", () => {
    const unknown = scheduleZone({ host: "devbox", tz: undefined });
    const always: Routine = { name: "w", enabled: true, watch: { kind: "command", command: "x", window: { from: "00:00" } }, steps: [], sinks: {} };
    expect(watchNextText(always, undefined, now, unknown)).toBe(`watching for new items · not checked yet · ${UNKNOWN_TZ}`);
    expect(watchStatusLine(always, undefined, now, unknown).text).toContain(UNKNOWN_TZ);
    // No window, nothing judged on any clock: no notice.
    const plain: Routine = { ...always, watch: { kind: "command", command: "x" } };
    expect(watchNextText(plain, undefined, now, unknown)).not.toContain(UNKNOWN_TZ);
  });
});

describe("notification sinks on a headless core", () => {
  it("a Mac's go to its screen, a headless core's to the phones when it can push, an older one's nowhere", () => {
    const can = (yes: boolean) => ({ support: (op: string) => (yes && op === "pushStatus" ? "yes" as const : "no" as const) });
    expect(notifyVia({ host: undefined, desktopNotify: undefined, ...can(true) })).toBe("desktop");
    expect(notifyVia({ host: undefined, desktopNotify: true, ...can(false) })).toBe("desktop");
    expect(notifyVia({ host: "devbox", desktopNotify: false, ...can(true) })).toBe("phone");
    expect(notifyVia({ host: "devbox", desktopNotify: false, ...can(false) })).toBeUndefined();
    expect(notifyVia({ host: "devbox", desktopNotify: undefined, ...can(false) })).toBeUndefined();
  });
  it("the review list doesn't offer it, and names a saved one as unreachable", () => {
    expect(destinations({}, false, "Bean", "none").off.join()).not.toContain("notification");
    expect(destinations({ notify: true }, false, "Bean", "none").on).toEqual(["Notification — this core can't send one; uncheck it in the editor"]);
    expect(destinations({ notify: true }, false, "Bean", "phone").on).toEqual(["Phone notification"]);
    expect(destinations({}, false, "Bean", "phone").off).toContain("no phone notification");
    expect(destinations({ notify: true }).on).toEqual(["Desktop notification"]);
  });
});
