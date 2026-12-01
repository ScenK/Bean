import { expect, test, vi } from "vitest";
import type { Routine } from "@bean/core";
import { buildRoutineHandlers, type RoutineHandlerDeps } from "../src/index.js";

// Day keys relative to the real clock: extend validates against `new Date()`.
const day = (offset: number): string => {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const cron = (extra: Partial<Routine> = {}): Routine =>
  ({ name: "parcel", enabled: true, cron: "0 8 * * *", steps: [{ kind: "chat", instruction: "x" }], sinks: {}, ...extra }) as Routine;
const watch = (extra: Partial<Routine> = {}): Routine =>
  cron({ cron: undefined, watch: { command: "echo" }, ...extra } as Partial<Routine>);

function setup(list: Routine[], extra: Partial<RoutineHandlerDeps> = {}) {
  let inLane = false;
  const saved: Routine[] = [];
  const saveRoutine = vi.fn(async (r: Routine) => { expect(inLane).toBe(true); saved.push(r); list.splice(list.findIndex((x) => x.name === r.name), 1, r); });
  const rebase = vi.fn(async () => {});
  const enableWatch = vi.fn(async () => { expect(inLane).toBe(false); return { count: 0 }; });
  const h = buildRoutineHandlers({
    loadRoutines: async () => list, saveRoutine, deleteRoutine: vi.fn(async () => {}),
    loadStates: async () => ({}), isRunning: () => false, runningCount: () => 0, runNow: async () => ({ started: true }),
    withSprout: async (_n, fn) => { inLane = true; try { return await fn(); } finally { inLane = false; } },
    rebase, watch: { enableWatch } as never, held: () => true, ...extra,
  });
  return { h, saved, rebase, enableWatch };
}

test("an active, unexpired sprout only gets its new until, in the lane — no reseed, no rebase (#1236)", async () => {
  for (const r of [cron({ until: day(3) }), watch({ until: day(3) }), cron()]) {
    const s = setup([r]);
    const res = await s.h.extend("Parcel", day(10));
    expect(res).toEqual({ status: "extended", name: "parcel", until: day(10), ...(r.until ? { prior: r.until } : {}) });
    expect(s.saved).toEqual([{ ...r, until: day(10) }]);
    expect(s.rebase).not.toHaveBeenCalled();
    expect(s.enableWatch).not.toHaveBeenCalled();
  }
});

test("a paused or expired watch — still on past its end too — re-seeds via enableWatch with the decided definition (#1236)", async () => {
  for (const r of [watch({ enabled: false }), watch({ enabled: false, until: day(-2) }), watch({ until: day(-1) })]) {
    const s = setup([r]);
    expect(await s.h.extend("parcel", day(5))).toMatchObject({ status: "extended", until: day(5) });
    expect(s.saved).toEqual([]); // enableWatch commits `until` + `enabled` itself, after its check
    expect(s.enableWatch).toHaveBeenCalledWith("parcel", false, day(5), r);
  }
});

test("a paused or expired cron turns back on with the new until and a rebased schedule (#1236)", async () => {
  for (const r of [cron({ enabled: false }), cron({ enabled: false, until: day(-3) }), cron({ until: day(-1) })]) {
    const s = setup([r]);
    expect(await s.h.extend("parcel", day(7))).toMatchObject({ status: "extended", until: day(7) });
    expect(s.saved).toEqual([{ ...r, enabled: true, until: day(7) }]);
    expect(s.rebase).toHaveBeenCalledWith("parcel");
  }
});

test("bad dates, archived sprouts and a standby host change nothing (#1236)", async () => {
  const s = setup([cron({ name: "old", enabled: false, until: day(-30) }), cron()]);
  for (const until of ["", "2026-02-30", "next friday", day(0), day(-1), day(400)]) {
    expect(await s.h.extend("parcel", until)).toMatchObject({ status: "refused", reason: "invalid" });
  }
  expect(await s.h.extend("old", day(3))).toEqual({ status: "refused", reason: "missing" });
  expect(await setup([cron()], { held: () => false }).h.extend("parcel", day(3))).toEqual({ status: "refused", reason: "standby" });
  expect(s.saved).toEqual([]);
});

test("a watch whose check fails or races a pause stays as it was, with the reason (#1236)", async () => {
  const s = setup([watch({ enabled: false })]);
  s.enableWatch.mockRejectedValueOnce(new Error('"parcel" changed while I was checking — try again'));
  expect(await s.h.extend("parcel", day(4))).toEqual({ status: "refused", reason: "failed", detail: '"parcel" changed while I was checking — try again' });
  expect(s.saved).toEqual([]);
});
