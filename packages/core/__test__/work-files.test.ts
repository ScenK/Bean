// The files a command step hands in through BEAN_DELIVER_DIR (#1783): real steps, host, store and folder.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { boardOutDir, dbFile, workFilesDir } from "../src/config.js";
import { closeDb, openDb } from "../src/db.js";
import { createRoutineHost } from "../src/routine-host.js";
import { makeRoutineSteps } from "../src/routine-steps.js";
import type { Routine, RoutineStep } from "../src/routine-store.js";
import { claimTempName } from "../src/signal-writes.js";
import { sweepWorkFiles, workFilePath, type HandedIn, type StagedFile } from "../src/work-files.js";
import { capNotKept, runReport, type WorkLine } from "../src/work-out.js";
import { bindWork, getWork, listWorks, openLeg, settleLeg, settleRunLegs, type SettledLegStatus, type WorkLeg } from "../src/work-store.js";

let dir: string;
let file: string;
let db: DatabaseSync;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bean-work-files-"));
  file = dbFile(dir);
  db = openDb(file);
});
afterEach(() => { vi.restoreAllMocks(); closeDb(file); rmSync(dir, { recursive: true, force: true }); });

const cmd = (command: string, over: object = {}): RoutineStep => ({ kind: "command", command, ...over }) as RoutineStep;
const run = (steps: RoutineStep[], signal?: AbortSignal) => createRoutineHost({
  dir, converse: async () => ({ content: "digest", toolCalls: [] }), getModel: () => "m", delegateStep: async () => ({ output: "" }),
  commandStep: makeRoutineSteps({ dir, path: "/usr/bin:/bin", selectCli: () => ({ cli: "claude" }) }).commandStep, tools: [], loadSkills: async () => [], memories: async () => [],
}).runOneRoutine({ name: "s", enabled: true, cron: "0 6 1 1 *", steps, sinks: {} } satisfies Routine, undefined, signal);
const stored = (): string[] => (existsSync(workFilesDir(dir)) ? readdirSync(workFilesDir(dir)) : []);
const legsOf = (id: string) => getWork(db, id)!.entries.filter((e): e is WorkLeg => e.kind === "leg");
const only = () => {
  expect(listWorks(db).items).toHaveLength(1);
  const got = getWork(db, listWorks(db).items[0]!.id)!;
  return { ...got, leg: legsOf(got.work.id)[0]!, names: got.files.map((f) => f.name) };
};

describe("a step's files", () => {
  it("are on the work after the originals are gone, in a private folder", async () => {
    mkdirSync(workFilesDir(dir), { mode: 0o755 });
    await run([cmd(`ls -ld "$BEAN_DELIVER_DIR" | cut -c1-10; ls -A "$BEAN_DELIVER_DIR"; printf video > "$BEAN_DELIVER_DIR/walk.MP4"`)]);
    const { files, leg } = only();
    expect(leg.payload.summary).toContain("drwx------\n");
    expect(files).toEqual([{ id: expect.any(String), entryId: leg.id, name: "walk.MP4", kind: "mp4", bytes: 5 }]);
    expect(leg.payload.notKept).toBeUndefined();
    expect(readFileSync(workFilePath(dir, files[0]!), "utf8")).toBe("video");
    expect(statSync(workFilesDir(dir)).mode & 0o777).toBe(0o700);
    expect(readdirSync(boardOutDir(dir))).toEqual([]);
    expect(stored()).toHaveLength(1);
  });

  it("over 10 MB, of another type, or not one plain file aren't kept, and the leg says which and why", async () => {
    writeFileSync(join(dir, "out.md"), "outside");
    const { record } = await run([cmd(`cd "$BEAN_DELIVER_DIR"; dd if=/dev/zero of=big.mp4 bs=1048576 count=11 2>/dev/null
      dd if=/dev/zero of=fits.mp4 bs=1048576 count=10 2>/dev/null; ln -s '${dir}/out.md' link.md; mkfifo pipe.md; mkdir folder.md; echo x > folder.md/in.md
      echo x > a.md; ln a.md b.md; ln '${dir}/out.md' far.md; echo x > run.sh`)]);
    expect(record.status).toBe("ok");
    const { names, leg } = only();
    expect(names).toEqual(["fits.mp4"]);
    const plain = "it isn't a regular file", hard = "it is a hard link";
    expect(Object.fromEntries(leg.payload.notKept!.map((n) => [n.name, n.reason]))).toEqual({
      "big.mp4": "it is over 10 MB", "link.md": plain, "pipe.md": plain, "folder.md": plain, "a.md": hard, "b.md": hard, "far.md": hard,
      "run.sh": "only .mp4 .webm .png .jpg .webp .md .html files are kept",
    });
    expect(stored()).toHaveLength(1);
  });

  it("never come through a link put in the folder's place", async () => {
    mkdirSync(join(dir, "private"));
    writeFileSync(join(dir, "private", "secret.md"), "x");
    await run([cmd(`rmdir "$BEAN_DELIVER_DIR"; ln -s '${dir}/private' "$BEAN_DELIVER_DIR"`)]);
    expect(only()).toMatchObject({ files: [], leg: { payload: { notKept: [{ reason: "the folder can't be read" }] } } });
    expect(existsSync(join(dir, "private", "secret.md"))).toBe(true);
  });

  const write = `echo x > "$BEAN_DELIVER_DIR/log.md"`;
  it.each([["times out", `${write}; sleep 30`, { timeoutMinutes: 0.01 }], ["fails", `${write}; exit 3`, {}]] as const)("of one that %s are kept", async (_n, command, over) => {
    await run([cmd(command, over)]);
    expect(only()).toMatchObject({ names: ["log.md"], leg: { status: "failed" } });
  });

  it("of a stopped one are kept", async () => {
    const ctl = new AbortController();
    const going = run([cmd(`${write}; touch '${dir}/mark'; sleep 30`)], ctl.signal);
    await vi.waitFor(() => { expect(existsSync(join(dir, "mark"))).toBe(true); });
    ctl.abort();
    await going;
    expect(only()).toMatchObject({ names: ["log.md"], leg: { status: "stopped" } });
  });

  it("of a gate's latest round replace the earlier ones, which leave nothing behind", async () => {
    await run([cmd("true", { id: "fix" }), cmd(`echo x >> '${dir}/n'; i=$(grep -c x '${dir}/n'); echo x > "$BEAN_DELIVER_DIR/r$i.md"; [ $i = 2 ]`,
      { id: "test", gate: { onFail: { goto: "fix", maxRounds: 3 } } })]);
    expect(only().names).toEqual(["r2.md"]);
    expect(stored()).toHaveLength(1);
  });

  it("keep a quiet run's work", async () => {
    await run([cmd(`${write}; echo 'ROUTE: none'`, { id: "look", route: { paths: [{ when: "ok", goto: "end" }, { when: "none", goto: "quiet" }] } })]);
    expect(only()).toMatchObject({ names: ["log.md"], leg: { status: "ok" } });
  });

  it("are at most 20 per leg, across its steps", async () => {
    const some = (p: string) => cmd(`for i in 1 2 3 4 5 6 7 8 9 10 11 12; do echo x > "$BEAN_DELIVER_DIR/${p}$i.md"; done`);
    await run([some("a"), some("b")]);
    const { files, leg } = only();
    expect(files).toHaveLength(20);
    expect(leg.payload.notKept).toEqual(["b6.md", "b7.md", "b8.md", "b9.md"].map((name) => ({ name, reason: "more than 20 files" })));
    expect(stored()).toHaveLength(20);
  });
});

it("a link in place of Bean's own folder is never written or swept through", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const elsewhere = join(dir, "elsewhere");
  const theirs = "00000000-0000-4000-8000-000000000000.mp4";
  mkdirSync(elsewhere);
  writeFileSync(join(elsewhere, theirs), "x");
  symlinkSync(elsewhere, workFilesDir(dir));
  await run([cmd(`echo x > "$BEAN_DELIVER_DIR/a.md"`)]);
  expect(only()).toMatchObject({ files: [], leg: { status: "ok", payload: { notKept: [{ reason: "Bean's folder for files (work) can't be used" }] } } });
  expect(() => sweepWorkFiles(db, dir)).toThrow("isn't a plain folder");
  expect(readdirSync(elsewhere)).toEqual([theirs]);
});

it("the list of what wasn't kept ends in a count after 100", () => {
  const all = Array.from({ length: 103 }, (_, i) => ({ name: `${i}.sh`, reason: "no" }));
  expect(capNotKept(all.slice(3))).toEqual(all.slice(3));
  expect(capNotKept(all)).toEqual([...all.slice(0, 100), { name: "3 more", reason: "not listed" }]);
});

describe("a run shared by several works", () => {
  const staged = (name: string): StagedFile => {
    mkdirSync(workFilesDir(dir), { recursive: true });
    const path = join(workFilesDir(dir), claimTempName(".part"));
    writeFileSync(path, name);
    return { path, name, kind: "md", bytes: name.length };
  };
  const settle = (lines: WorkLine[], status: SettledLegStatus = "ok") => {
    const works = ["a#1", "b#1"].map((ref) => bindWork(db, { ref, title: ref }).id);
    for (const w of works) settleLeg(db, openLeg(db, w, { routine: "before", runId: "r0", status: "running" }), "ok", { asks: "pass" });
    const legs = works.map((w) => openLeg(db, w, { routine: "s", runId: "r", status: "running" }));
    const files: HandedIn = { files: [staged("x.md")], notKept: [] };
    settleRunLegs(db, legs, status, { runId: "r", ...runReport([{ ok: true, name: "s", work: lines, files }]) });
    return works.map((w) => getWork(db, w)!);
  };

  it("gives them to the work its summary names", () => {
    const [a, b] = settle([{ op: "summary", ref: "b#1", text: "b" }, { op: "summary", ref: "b#1", text: "b again" }]);
    expect([a!.files, b!.files.map((f) => f.name)]).toEqual([[], ["x.md"]]);
    expect(a!.entries[1]!.payload).not.toHaveProperty("notKept");
  });

  it("gives them to a follow-up when that is the one named", () => {
    settle([{ op: "work", ref: "a#1", childRef: "c#1", title: "Child" }, { op: "summary", ref: "c#1", text: "c" }]);
    const child = getWork(db, listWorks(db).items.find((w) => w.title === "Child")!.id)!;
    expect(child.files).toMatchObject([{ name: "x.md", entryId: child.entries[0]!.id }]);
  });

  it.each<[string, WorkLine[]]>([["none", []], ["two", [{ op: "summary", ref: "a#1", text: "a" }, { op: "summary", ref: "b#1", text: "b" }]]])(
    "keeps nothing when its summaries name %s, and each leg says so", (_n, lines) => {
      for (const w of settle(lines, "quiet")) {
        expect(w.files).toEqual([]);
        expect(w.entries[1]).toMatchObject({ status: "quiet", payload: { notKept: [{ name: "x.md", reason: expect.stringContaining("exactly one") }] } });
      }
    });
});

it("the start removes copies without a row, and nothing else", async () => {
  await run([cmd(`echo x > "$BEAN_DELIVER_DIR/a.md"`)]);
  const kept = `${only().files[0]!.id}.md`;
  const live = claimTempName(".part");
  const id = "00000000-0000-4000-8000-000000000000";
  for (const n of [`${id}.mp4`, `999999999-${id}.part`, live, "notes.txt"]) writeFileSync(join(workFilesDir(dir), n), "");
  sweepWorkFiles(db, dir);
  expect(stored().sort()).toEqual([kept, live, "notes.txt"].sort());
});
