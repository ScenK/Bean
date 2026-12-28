import { describe, expect, it } from "vitest";
import { briefMessages, briefToRoutine, buildStageFromLine, parseBrief, parseBuildResult, type BriefContext, type RoutineBrief } from "../src/index.js";

const ctx: BriefContext = {
  tools: ["gh"],
  projects: [{ name: "bean", path: "/code/bean" }],
  skills: [{ name: "code-review", description: "review a PR" }],
  clis: ["claude"],
};

describe("parseBrief", () => {
  it("a delegate step with no known skill omits the key instead of an empty placeholder", () => {
    const brief = parseBrief(JSON.stringify({
      name: "x", trigger: "schedule", steps: [{ kind: "delegate", skill: "made-up", instruction: "go" }, { kind: "delegate", instruction: "go" }],
    }), ctx);
    expect(brief.steps).toEqual([{ kind: "delegate", instruction: "go" }, { kind: "delegate", instruction: "go" }]);
  });

  it("keeps known skills/projects and drops invented ones", () => {
    const brief = parseBrief(JSON.stringify({
      name: "review-queue", trigger: "watch", source: "PRs where my review is requested", sourceKind: "command", via: "gh",
      steps: [
        { kind: "delegate", skill: "code-review", project: "/nope", instruction: "Review it" },
        { kind: "chat", skill: "made-up", instruction: "Summarise" },
      ],
      sinks: { chatops: [{ transport: "discord", channel: " 123 " }, { transport: "teams", channel: "" }, { transport: "slack" }], note: true },
      missing: [{ field: "steps.0.project", question: "Which repo?" }, { field: "x" }],
    }), ctx);
    expect(brief.steps).toEqual([
      { kind: "delegate", skill: "code-review", instruction: "Review it" },
      { kind: "chat", instruction: "Summarise" },
    ]);
    // A targetless entry (the retired DM-to-you sink, #1221) is dropped, not saved bare.
    expect(brief.sinks).toEqual({ chatops: [{ transport: "discord", channel: "123" }], note: true });
    const flags = parseBrief(JSON.stringify({
      name: "x", trigger: "schedule", steps: [{ kind: "chat", instruction: "go" }],
      sinks: { chatops: [{ transport: "discord", channel: "1" }], chatopsVerbatim: true, chatopsOnlyOnProblems: true },
    }), ctx);
    expect(flags.sinks).toEqual({ chatops: [{ transport: "discord", channel: "1" }], chatopsOnlyOnProblems: true, chatopsVerbatim: true });
    // …and the dropped Teams ask comes back as a question instead.
    expect(brief.missing).toEqual([
      { field: "steps.0.project", question: "Which repo?" },
      { field: "sinks", question: "Which Teams conversation should it post to?" },
    ]);
    expect(brief.everyMinutes).toBe(5);
    expect(brief.notifyOnly).toBe(false);
  });

  it("treats a URL source as a feed, a watch without steps as notify-only, and slugs a bad name", () => {
    const brief = parseBrief('```json\n{"name":"Ping Me!","trigger":"watch","source":"https://www.youtube.com/@veritasium","steps":[]}\n```', ctx);
    expect(brief).toMatchObject({ name: "ping-me", sourceKind: "feed", notifyOnly: true, everyMinutes: 15, steps: [] });
  });

  it("carries feedBrain through parse and build, and doesn't re-ask an answered sinks question", () => {
    const b = parseBrief(JSON.stringify({ name: "news", trigger: "watch", source: "https://e.com/feed", steps: [], feedBrain: true,
      sinks: { chatops: [{ transport: "discord" }] }, missing: [{ field: "sinks", question: "Where?" }] }), ctx);
    expect(b.feedBrain).toBe(true);
    expect(b.sinks).toEqual({});
    expect(b.missing).toEqual([{ field: "sinks", question: "Where?" }]);
    expect(briefToRoutine(b, { kind: "feed", url: "https://e.com/feed" }).feedBrain).toBe(true);
    expect(parseBrief(JSON.stringify({ name: "x", trigger: "watch", steps: [], feedBrain: "yes" }), ctx)).not.toHaveProperty("feedBrain");
    // The confirmed brief wins over the build agent's routine, feedBrain included.
    const built = parseBuildResult('```json\n{"routine":{"feedBrain":false,"watch":{"kind":"command","command":"c"}}}\n```', { ...b, sourceKind: "command" });
    expect(built.routine?.feedBrain).toBe(true);
  });

  it("teaches ongoing monitoring and one-off watch routes, and feedBrain for personal asks", () => {
    const system = briefMessages("keep an eye on X", ctx)[0]!.content;
    expect(system).toContain('"feedBrain": true');
    expect(system).toContain('{"when": "update", "goto": "end"}');
    expect(system).toContain('{"when": "found", "goto": "done"}');
    expect(system).not.toContain("blank to DM");
  });

  it("throws when the reply has no JSON", () => {
    expect(() => parseBrief("sorry, no", ctx)).toThrow(/didn't return a brief/);
  });

  it("tells the model what's installed and which skills exist", () => {
    const system = briefMessages("ping me", ctx)[0]!.content;
    expect(system).toContain("gh");
    expect(system).toContain("code-review");
  });
});

const brief: RoutineBrief = {
  name: "review-queue", trigger: "watch", source: "PRs", sourceKind: "command", everyMinutes: 5, notifyOnly: false,
  steps: [{ kind: "delegate", skill: "code-review", instruction: "Review" }],
  sinks: { chatops: [{ transport: "discord" }] }, missing: [],
};

describe("parseBuildResult", () => {
  it("reads the LAST json fence and keeps the brief's name, interval and sinks", () => {
    const text = [
      "draft:", "```json", '{"routine":{"watch":{"kind":"command","command":"old"}}}', "```",
      "final:", "```json",
      JSON.stringify({
        routine: { name: "evil", sinks: { chatops: [{ transport: "teams", channel: "x" }] },
          watch: { kind: "command", command: "gh search prs --review-requested=@me" },
          steps: [{ kind: "delegate", skill: "code-review", instruction: "Review the PR" }] },
        skills: [{ name: "pr-notes", markdown: "# Notes" }, { name: "../bad", markdown: "x" }],
      }),
      "```",
    ].join("\n");
    const r = parseBuildResult(text, brief);
    expect(r.routine).toMatchObject({
      name: "review-queue", enabled: false, todoDriven: true,
      watch: { kind: "command", command: "gh search prs --review-requested=@me", everyMinutes: 5 },
      sinks: { chatops: [{ transport: "discord" }] },
    });
    expect(r.skills.map((s) => s.name)).toEqual(["pr-notes"]);
  });

  it("refuses agent steps that run in a folder the brief didn't name (#1535); the brief's own folders pass", () => {
    const named = { ...brief, steps: [{ kind: "delegate" as const, skill: "code-review", project: "/w/app", instruction: "Review" }] };
    const built = (steps: object[]) => "```json\n" + JSON.stringify({ routine: { watch: { kind: "command", command: "c" }, steps } }) + "\n```";
    for (const project of ["missing/relative", "/etc"]) {
      expect(() => parseBuildResult(built([{ kind: "command", command: "ls", project }]), named)).toThrow(/folder the brief didn't name/);
    }
    expect(parseBuildResult(built([{ kind: "delegate", skill: "code-review", project: "/w/app", instruction: "Review it" }]), named).routine?.steps)
      .toMatchObject([{ project: "/w/app" }]);
    expect(parseBuildResult(built([{ kind: "chat", instruction: "Sum up" }]), named).routine?.steps).toHaveLength(1); // Scratch/chat need no folder
  });

  it("survives a drafted skill whose markdown contains its own ```json fence, and trailing prose", () => {
    const skills = [{ name: "notes", markdown: "Output:\n```json\n{}\n```" }];
    const text = "done\n```json\n" + JSON.stringify({ routine: { watch: { kind: "command", command: "c" } }, skills }) + "\n```\nAll set {ok}.";
    const r = parseBuildResult(text, brief);
    expect(r.routine?.watch).toMatchObject({ command: "c" });
    expect(r.skills[0]?.markdown).toContain("```json");
  });

  it("parses a huge adversarial input in linear time", () => {
    const t = Date.now();
    expect(() => parseBuildResult("```json\n".repeat(20_000), brief)).toThrow();
    expect(Date.now() - t).toBeLessThan(2000);
  });

  it("returns the test error instead of a routine", () => {
    const r = parseBuildResult('```json\n{"routine":{},"testError":{"message":"gh auth login","exitCode":4}}\n```', brief);
    expect(r).toEqual({ skills: [], testError: { message: "gh auth login", exitCode: 4 } });
  });

  it("rejects output without a watch command", () => {
    expect(() => parseBuildResult("no json here", brief)).toThrow(/didn't return/);
    expect(() => parseBuildResult('```json\n{"routine":{"steps":[]}}\n```', brief)).toThrow(/no watch command/);
  });
});

it("reads BEAN-STEP progress markers", () => {
  expect(buildStageFromLine("ok BEAN-STEP: tested exit=0 items=3")).toEqual({ stage: "tested", detail: "exit=0 items=3" });
  expect(buildStageFromLine("BEAN-STEP: command")).toEqual({ stage: "command" });
  expect(buildStageFromLine("nothing")).toBeUndefined();
});

describe("parseBrief keeps step ids and pinned harness when refining", () => {
  it("keeps a valid id and a known cli+model (even a disabled one), drops an unknown cli and duplicate ids", () => {
    const brief = parseBrief(JSON.stringify({
      name: "x", trigger: "schedule", cron: "0 8 * * *",
      steps: [
        { kind: "delegate", id: "plan-1", skill: "code-review", cli: "claude", model: "opus", instruction: "a" },
        { kind: "delegate", id: "plan-1", skill: "code-review", cli: "codex", model: "gpt-5.5", instruction: "b" },
        { kind: "delegate", skill: "code-review", cli: "gemini", model: "g", instruction: "d" },
        { kind: "chat", id: "BAD ID", instruction: "c" },
      ],
    }), ctx);
    expect(brief.steps).toEqual([
      { kind: "delegate", id: "plan-1", skill: "code-review", cli: "claude", model: "opus", instruction: "a" },
      { kind: "delegate", skill: "code-review", cli: "codex", model: "gpt-5.5", instruction: "b" },
      { kind: "delegate", skill: "code-review", instruction: "d" },
      { kind: "chat", instruction: "c" },
    ]);
  });
});

describe("parseBrief keeps command steps when refining", () => {
  it("keeps the command (trimmed), id and a known project; drops skill/model/instruction", () => {
    const brief = parseBrief(JSON.stringify({
      name: "ci", trigger: "schedule", cron: "0 6 * * *",
      steps: [{ kind: "command", id: "test", command: " pnpm test ", project: "/code/bean", skill: "code-review", model: "opus", instruction: "x" }],
    }), ctx);
    expect(brief.steps).toEqual([{ kind: "command", id: "test", command: "pnpm test", project: "/code/bean" }]);
  });
});

describe("parseBrief keeps gates and next edges", () => {
  it("keeps a stop gate, a backward loop (rounds clamped) and next: end; drops edges that point nowhere or backward", () => {
    const brief = parseBrief(JSON.stringify({
      name: "dev", trigger: "schedule", cron: "0 6 * * *",
      steps: [
        { kind: "chat", id: "lint", instruction: "lint the ticket", gate: { onFail: "stop" } },
        { kind: "delegate", id: "implement", skill: "code-review", instruction: "do it", next: "lint" },
        { kind: "command", id: "test", command: "pnpm test", gate: { onFail: { goto: "implement", maxRounds: 9 } } },
        { kind: "chat", instruction: "pr", gate: { onFail: { goto: "nowhere" } }, next: "end" },
        { kind: "chat", instruction: "stop-but-bad-next", gate: { onFail: "stop" }, next: "lint" },
      ],
    }), ctx);
    expect(brief.steps).toEqual([
      { kind: "chat", id: "lint", instruction: "lint the ticket", gate: { onFail: "stop" } },
      { kind: "delegate", id: "implement", skill: "code-review", instruction: "do it" },
      { kind: "command", id: "test", command: "pnpm test", gate: { onFail: { goto: "implement", maxRounds: 5 } } },
      { kind: "chat", instruction: "pr", next: "end" },
      { kind: "chat", instruction: "stop-but-bad-next", gate: { onFail: "stop" } },
    ]);
  });
});

describe("parseBrief drops alongside", () => {
  it("drafts a parallel group as plain steps, so it runs in sequence", () => {
    const brief = parseBrief(JSON.stringify({
      name: "checks", trigger: "schedule", cron: "0 6 * * *",
      steps: [{ kind: "chat", id: "lint", instruction: "lint" }, { kind: "chat", id: "test", instruction: "test", alongside: true }],
    }), ctx);
    expect(brief.steps).toEqual([{ kind: "chat", id: "lint", instruction: "lint" }, { kind: "chat", id: "test", instruction: "test" }]);
  });
});

describe("parseBrief keeps routes", () => {
  const route = { paths: [{ when: "bug", goto: "fix" }, { when: "question", goto: "end" }], otherwise: "end" };
  const steps = [
    { kind: "chat", id: "triage", instruction: "bug if broken, question if asking", route },
    { kind: "chat", id: "fix", instruction: "fix it", next: "end" },
  ];

  it("keeps a valid route (goto end included), dropping a gate or next beside it", () => {
    const brief = parseBrief(JSON.stringify({
      name: "triage", trigger: "schedule", cron: "0 6 * * *",
      steps: [{ ...steps[0], gate: { onFail: "stop" }, next: "fix" }, steps[1]],
    }), ctx);
    expect(brief.steps).toEqual(steps);
  });

  it("drops an invalid route whole but keeps the step and its valid edges", () => {
    const bad = [
      { paths: [{ when: "bug", goto: "fix" }] }, // one path
      { paths: [{ when: "bug", goto: "fix" }, { when: "pass", goto: "end" }] }, // gate word
      { paths: [{ when: "bug", goto: "fix" }, { when: "q", goto: "nowhere" }] }, // missing target
      { paths: [{ when: "bug", goto: "fix" }, { when: "Bug!", goto: "end" }] }, // bad label
      { paths: [{ when: "bug", goto: "fix" }, { when: "q" }] }, // shape: path without goto
      { paths: [{ when: "bug", goto: "fix" }, { when: "q", goto: "end" }, { when: "x" }] }, // one malformed of three
      { paths: [{ when: "bug", goto: "fix" }, { when: "q", goto: "end" }], otherwise: 3 },
      { paths: "bug" },
    ];
    for (const r of bad) {
      const brief = parseBrief(JSON.stringify({
        name: "triage", trigger: "schedule", cron: "0 6 * * *",
        steps: [{ ...steps[0], route: r, next: "fix" }, steps[1]],
      }), ctx);
      expect(brief.steps, JSON.stringify(r)).toEqual([{ kind: "chat", id: "triage", instruction: "bug if broken, question if asking", next: "fix" }, steps[1]]);
    }
  });

  it("keeps the route when refining a sprout that has one", () => {
    const previous = parseBrief(JSON.stringify({ name: "triage", trigger: "schedule", cron: "0 6 * * *", steps }), ctx);
    const msgs = briefMessages("send it to Discord too", ctx, previous);
    expect(msgs[0]!.content).toContain('"route"');
    expect(msgs[1]!.content).toContain(JSON.stringify(route));
    // The model echoes the current brief back with the change applied.
    const refined = parseBrief(JSON.stringify({ ...previous, sinks: { chatops: [{ transport: "discord" }] } }), ctx);
    expect(refined.steps).toEqual(steps);
  });
});

describe("asks (#1781)", () => {
  const ctx = { tools: [], projects: [], skills: [], clis: [] };
  const reply = (over: object = {}): string => JSON.stringify({ name: "x", trigger: "schedule", cron: "0 6 * * *", steps: [{ kind: "chat", instruction: "x" }], ...over });
  it("a refine keeps it, the model can't write it, and a notify-only watch drops it", () => {
    const asks = { for: "accept" as const, sendTo: "dev" };
    const first = { ...parseBrief(reply(), ctx), asks };
    const refined = parseBrief(reply({ asks: { for: "close" } }), ctx, first);
    expect(briefToRoutine(refined).asks).toEqual(asks);
    expect(parseBrief(reply({ asks }), ctx)).not.toHaveProperty("asks");
    expect(briefToRoutine({ ...first, trigger: "watch", notifyOnly: true }, { kind: "feed", url: "https://example.com/f" })).not.toHaveProperty("asks");
  });
});
