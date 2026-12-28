import { copyFile, chmod, mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import {
  addQuestion, addVerdict, bindWork, dbFile, insertTodo, listTodos, openLeg, settleLeg, storeFile, workFilesDir,
  type LegPayload, type SettledLegStatus,
} from "@bean/core";

/** A two-second video: what a work hands in. */
export const CLIP = join(dirname(fileURLToPath(import.meta.url)), "clip.mp4");

/** The earlier of nightly's two runs on Jan 2: what the work "Checked" is about. */
export const EARLIER_RUN = "22222222-2222-4333-8444-555555555555";

export interface BeanHome {
  homeDir: string;
  projectPath: string;
  cleanup: () => Promise<void>;
}

interface BeanHomeOptions {
  disabledClis?: string[];
  /** Off for tests not about memory: per-turn capture would consume a queued stub reply. */
  autoMemory?: boolean;
}

/**
 * Creates a throwaway `~/.bean` fixture: a fake config, one fixture project, and two user skills
 * — a `target: chat` skill (draft-reply) for the proposal-flow test and a terminal skill (review-pr)
 * for the delegate / slash-command tests. They live here, not in the repo's built-in `.bean/skills`, so pruning built-ins never
 * breaks e2e.
 */
export async function makeBeanHome(options: BeanHomeOptions = {}): Promise<BeanHome> {
  const homeDir = await mkdtemp(join(tmpdir(), "bean-e2e-home-"));
  const projectPath = await mkdtemp(join(tmpdir(), "bean-e2e-project-"));
  const beanDir = join(homeDir, ".bean");
  await mkdir(beanDir, { recursive: true });
  await writeFile(
    join(beanDir, "config.json"),
    JSON.stringify({
      openaiApiKey: "sk-test-fixture",
      model: "gpt-4o-mini",
      disabledClis: options.disabledClis ?? [],
      autoMemory: options.autoMemory ?? true,
      // The proactive pulse (#1158) runs at boot outside quiet hours and would take the first queued
      // stub reply — a pass on the CI clock, never on a late-night local run. No spec is about it yet.
      proactivity: "off",
    }, null, 2),
    "utf8",
  );
  const skillsPath = join(beanDir, "skills");
  await mkdir(skillsPath, { recursive: true });
  await writeFile(join(skillsPath, "draft-reply.md"), "---\ntarget: chat\ndescription: Draft a reply\n---\n\n# Draft Reply\n", "utf8");
  await writeFile(join(skillsPath, "review-pr.md"), "---\ndescription: Review a PR\n---\n\n# Review PR\n", "utf8");
  await writeFile(
    join(beanDir, "projects.json"),
    JSON.stringify([{ name: "demo", path: projectPath }], null, 2),
    "utf8",
  );
  // A few finished runs — two of the same routine on one local day, one on an earlier day, plus
  // a second routine — so the Dashboard rail renders its real routine/day grouping and its
  // cards, not the empty state.
  const routinesPath = join(beanDir, "routines");
  await mkdir(routinesPath, { recursive: true });
  const routine = (name: string, cron: string) => ({
    name, enabled: true, cron, steps: [{ kind: "chat", instruction: "check the build" }], sinks: {},
  });
  await writeFile(join(routinesPath, "nightly.json"), JSON.stringify(routine("nightly", "0 22 * * *"), null, 2), "utf8");
  // Gated, matching its seeded run below, so the Dashboard draws the run's flow diagram with the
  // loop it took highlighted (under the contrast guard).
  await writeFile(join(routinesPath, "weekly.json"), JSON.stringify({
    ...routine("weekly", "0 8 * * 1"),
    steps: [
      { kind: "chat", id: "implement", instruction: "implement the change" },
      { kind: "command", id: "test", command: "npm test", gate: { onFail: { goto: "implement", maxRounds: 2 } } },
      { kind: "chat", id: "ship", instruction: "open the PR" },
    ],
  }, null, 2), "utf8");
  // Watch routines, so the list renders the watch captions: an enabled notify-only feed whose
  // source refuses connections (port 9 — fails fast, never leaves the machine, shows "check
  // failing"), and a disabled, never-seeded command watch ("needs review").
  await writeFile(join(routinesPath, "yt-creator.json"), JSON.stringify({
    name: "yt-creator", enabled: true, watch: { kind: "feed", url: "http://127.0.0.1:9/feed.xml", everyMinutes: 15 },
    steps: [], sinks: { notify: true },
  }, null, 2), "utf8");
  await writeFile(join(routinesPath, "review-queue.json"), JSON.stringify({
    name: "review-queue", enabled: false, todoDriven: true,
    watch: { kind: "command", command: "printf '{\"id\":\"1\",\"text\":\"PR 1 Fix the flaky test\"}\\n'", everyMinutes: 5 },
    steps: [{ kind: "delegate", skill: "review-pr", instruction: "Review the PR in the queued task" }],
    sinks: { chatops: [{ transport: "discord", channel: "111" }], note: true },
  }, null, 2), "utf8");
  const run = (startedAt: string, finishedAt: string, ok: boolean) => ({
    startedAt,
    finishedAt,
    status: ok ? "ok" : "failed",
    // The unbroken tracking URL is deliberate: model output is full of them, and one used to
    // run straight out of the digest box (see .bean-md's overflow-wrap).
    digest:
      "## Digest\n\nWhat happened overnight.\n\n" +
      "https://links.example.com/z/by2jik940uny04?uid=27706e6c-c599-471f-9bba-ae8eb1801762"
      + "&txnid=102ce841-d403-4764-ae58-ff963614788f&mid=580aa974-68e2-4994-928d-5d3b87efd5f8"
      + "&utm_campaign=103531624&utm_content=101080&bsencid=5689\n",
    steps: ok
      ? [{ kind: "chat", ok: true, summary: "build red then green on retry" }]
      : [
          { kind: "chat", ok: true, summary: "build red then green on retry" },
          { kind: "chat", ok: false, summary: "dependency scan could not reach the registry" },
        ],
  });
  // lastRun is now, not the seeded runs' January dates: a cron slot since lastRun counts as missed
  // while Bean was closed, and boot would post a "missed" Home message into every test (#1469).
  const lastRun = new Date().toISOString();
  await writeFile(
    join(routinesPath, ".state.json"),
    JSON.stringify({
      // Midday UTC so the two Jan 2 runs stay on one *local* day in any plausible TZ — the
      // Dashboard buckets by local date, and a fixture that split them would never render the
      // multi-run spine this is here to cover.
      nightly: {
        lastRun,
        history: [
          run("2026-01-02T20:00:00.000Z", "2026-01-02T20:45:00.000Z", false),
          { ...run("2026-01-02T14:00:00.000Z", "2026-01-02T14:30:00.000Z", true), id: EARLIER_RUN },
          run("2026-01-01T14:00:00.000Z", "2026-01-01T14:30:00.000Z", true),
          // A fourth run so the Routines panel's 3-entry history cap is visible, not implied.
          run("2025-12-31T14:00:00.000Z", "2025-12-31T14:30:00.000Z", true),
        ],
      },
      weekly: {
        lastRun,
        history: [
          // Newest of all, so the Dashboard opens on it: a gated run a loop exhausted — the
          // needs-attention card, executed path and amber tone render under the contrast guard.
          {
            id: "11111111-2222-4333-8444-555555555555",
            startedAt: "2026-01-03T14:00:00.000Z", finishedAt: "2026-01-03T14:20:00.000Z", status: "needs-attention",
            digest: "Needs attention: stopped at test — 1 failing",
            steps: [
              { kind: "chat", id: "implement", round: 1, ok: true, summary: "implemented" },
              { kind: "command", id: "test", round: 1, verdict: "FAIL", ok: true, summary: "1 failing" },
              { kind: "chat", id: "implement", round: 2, ok: true, summary: "fixed" },
              { kind: "command", id: "test", round: 2, verdict: "FAIL", ok: true, summary: "1 failing" },
            ],
          },
          run("2026-01-01T15:00:00.000Z", "2026-01-01T15:30:00.000Z", true),
        ],
      },
    }, null, 2),
    "utf8",
  );
  return {
    homeDir,
    projectPath,
    cleanup: async () => {
      await rm(homeDir, { recursive: true, force: true });
      await rm(projectPath, { recursive: true, force: true });
    },
  };
}

/** Work in every state the Desk shows (#1786), but a running one: a start interrupts those, so a spec runs `slow`
 * itself. Call it before the launch. Titles name the state. */
export async function seedWorks({ homeDir }: BeanHome): Promise<void> {
  const routines = join(homeDir, ".bean", "routines");
  const step = (kind: "delegate" | "command", id: string) => (kind === "command"
    ? { kind, id, command: "sleep 60" } : { kind, id, cli: id === "review" ? "codex" : "claude", instruction: id });
  const save = (name: string, more: object = {}): Promise<void> => writeFile(join(routines, `${name}.json`), JSON.stringify({
    name, enabled: true, cron: "0 9 1 1 *", todoDriven: true, steps: [step("delegate", "implement"), step("delegate", "review")], sinks: {}, ...more,
  }), "utf8");
  await save("held", { requires: [{ mode: "needs", key: "quota", is: "ok" }] }); // never set: on hold, run anyway allowed
  await save("off", { enabled: false });
  await save("slow", { todoDriven: false, enabled: false, steps: [step("command", "wait"), step("command", "check")] });

  // What weekly hands in goes back to "held", where it waits.
  const weekly = JSON.parse(await readFile(join(routines, "weekly.json"), "utf8")) as object;
  await writeFile(join(routines, "weekly.json"), JSON.stringify({ ...weekly, asks: { for: "accept", sendTo: "held" } }), "utf8");

  const file = dbFile(join(homeDir, ".bean"));
  await listTodos(file, "held"); // makes the tables
  const db = new DatabaseSync(file);
  const hoursAgo = (h: number) => { const at = new Date(Date.now() - h * 3_600_000); return () => at; };
  let age = 40; // each work older than the next
  const make = (title: string, more: { project?: string; ref?: string; url?: string; parent?: { ref: string; title: string } } = {}): string => bindWork(db, { title, project: "demo", ...more }, hoursAgo(age--)).id;
  const outline = [{ who: "claude", label: "implement", ok: true, step: 1 }, { who: "codex", label: "review", ok: false, step: 2 }];
  const leg = (work: string, status: SettledLegStatus | "running", payload: LegPayload = {}, h = age, from: { routine: string; runId?: string } = { routine: "weekly" }): string => {
    const id = openLeg(db, work, { ...from, status: "running", ...(payload.asks ? { asks: payload.asks } : {}) }, hoursAgo(h));
    if (status !== "running") settleLeg(db, id, status, { summary: "What this run found.", outline, ...payload }, hoursAgo(h));
    return id;
  };
  const questions = [1, 2, 3].map((n) => ({ text: `Question ${n}?`, options: ["Yes", "No"], recommended: 0 }));
  addQuestion(db, make("Asked with a ticket", { ref: "o/r#1", url: "https://example.com/1" }), { title: "Q", questions }, { routine: "held" }, hoursAgo(age));
  addQuestion(db, make("Asked without one"), { title: "Q", questions: questions.slice(0, 1) }, { routine: "weekly" }, hoursAgo(age));
  leg(make("Checked"), "needs-attention", {}, age, { routine: "nightly", runId: EARLIER_RUN });
  leg(make("Cancelled"), "cancelled", { problem: "Removed from the queue" });
  leg(make("Not handed on"), "ok", { problem: "held is off", problemAt: hoursAgo(age)().toISOString() });
  leg(make("Failed"), "failed", { summary: "The registry can't be reached\nmore" });
  leg(make("Interrupted"), "running");
  leg(make("Stopped"), "stopped");
  leg(bindWork(db, { title: "Stalled", project: "demo" }, hoursAgo(80)).id, "ok", { asks: "pass" }, 80);
  const epic = make("Accept me", { ref: "o/r#10" });
  const checked = leg(epic, "ok", { asks: "accept" });
  const kept = workFilesDir(join(homeDir, ".bean"));
  await mkdir(kept, { recursive: true, mode: 0o700 });
  await copyFile(CLIP, join(kept, "v"));
  await writeFile(join(kept, "r"), "# Validation report\n\n<script>document.title = 'hacked'</script><img src=x onerror=\"document.title='hacked'\">\n\nOne gap. ![shot](https://example.com/p.png)\n");
  await writeFile(join(kept, "h"), "<script>document.title = 'hacked'</script>");
  for (const [at, name, kind] of [["v", "walkthrough.mp4", "mp4"], ["r", "report.md", "md"], ["h", "page.html", "html"]] as const) {
    storeFile(db, checked, { path: join(kept, at), name, kind, bytes: 3000 });
  }
  leg(make("Its child", { ref: "o/r#11", parent: { ref: "o/r#10", title: "Accept me" } }), "ok", { asks: "pass" }); // between steps
  for (let n = 1; n <= 4; n++) leg(make(`Report ${n}`, n === 4 ? { project: "elsewhere" } : {}), "ok", { asks: "read" });
  for (const routine of ["held", "off"]) for (const n of [1, 2]) insertTodo(db, { routine, text: `Task ${n} for ${routine}`, project: "demo" }, undefined, hoursAgo(age--));
  for (const action of ["accepted", "read", "dismissed"] as const) {
    const work = make(`Was ${action}`);
    addVerdict(db, work, { action, answers: leg(work, "ok", { asks: action === "read" ? "read" : "accept" }) }, hoursAgo(1));
  }
  leg(make("Closed itself"), "ok", { asks: "close" }, 2);
  for (const n of [1, 2]) leg(make(`Undeclared ${n}`), "ok", {}, 3);
  db.close();
}

/** Install a harmless executable in this fixture's HOME and return its bin directory. Tests
 * prepend the result to PATH so CLI detection never depends on tools installed on the host. */
export async function installFakeCli(homeDir: string, cli: "opencode" | "claude" | "codex"): Promise<string> {
  const binDir = join(homeDir, "fake-bin");
  await mkdir(binDir, { recursive: true });
  const executable = join(binDir, cli);
  await writeFile(executable, "#!/bin/sh\nexit 0\n", "utf8");
  await chmod(executable, 0o755);
  return binDir;
}
