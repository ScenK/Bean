import { chmod, mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
          run("2026-01-02T14:00:00.000Z", "2026-01-02T14:30:00.000Z", true),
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
