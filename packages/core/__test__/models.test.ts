import { describe, expect, it, test } from "vitest";
import { availableModels, pickEffort, pickModel, pinnedStepSelection, resolveCliModelSelection, stepAvailabilityProblem, unattendedStepSelection } from "../src/models.js";
import type { CliModels } from "../src/cli-models.js";
import type { CliName } from "../src/launcher.js";

const CLI_MODELS: CliModels[] = [
  { provider: "claude", models: ["sonnet", "opus", "haiku"] },
  { provider: "opencode", models: ["github-copilot/gpt-5.5", "github-copilot/claude-sonnet-5"] },
];

test("availableModels omits models only a disabled/undetected provider offers", () => {
  const result = availableModels(CLI_MODELS, ["claude"]);
  expect(result).toHaveLength(3);
  expect(result.find((m) => m.id === "sonnet")?.availableOn).toEqual(["claude"]);
  expect(result.find((m) => m.id === "github-copilot/gpt-5.5")).toBeUndefined();
});

test("availableModels derives the label from the last path segment", () => {
  const result = availableModels(CLI_MODELS, ["claude", "opencode"]);
  expect(result.find((m) => m.id === "github-copilot/gpt-5.5")?.label).toBe("gpt-5.5");
  expect(result.find((m) => m.id === "sonnet")?.label).toBe("sonnet");
});

test("availableModels labels models whose short names collide with their full id", () => {
  const result = availableModels([
    { provider: "claude", models: ["opus"] },
    { provider: "opencode", models: ["openai/gpt-6.1-sol", "github-copilot/gpt-6.1-sol", "github-copilot/gpt-6.1-terra"] },
  ], ["claude", "opencode"]);
  expect(result.map((m) => m.label)).toEqual(["opus", "openai/gpt-6.1-sol", "github-copilot/gpt-6.1-sol", "gpt-6.1-terra"]);
});

test("a bare id colliding with a prefixed one keeps its bare label; the prefixed one shows its full id", () => {
  const result = availableModels([
    { provider: "codex", models: ["gpt-6.1-sol"] },
    { provider: "opencode", models: ["github-copilot/gpt-6.1-sol"] },
  ], ["codex", "opencode"]);
  expect(result.map((m) => m.label)).toEqual(["gpt-6.1-sol", "github-copilot/gpt-6.1-sol"]);
});

test("a collision only via a disabled CLI keeps the short label", () => {
  const result = availableModels([
    { provider: "codex", models: ["gpt-6.1-sol"] },
    { provider: "opencode", models: ["github-copilot/gpt-6.1-sol"] },
  ], ["opencode"]);
  expect(result.map((m) => m.label)).toEqual(["gpt-6.1-sol"]);
});

test("availableModels with no detected CLIs returns nothing", () => {
  expect(availableModels(CLI_MODELS, [])).toEqual([]);
});

test("a model listed under both providers gets both in availableOn", () => {
  const shared: CliModels[] = [
    { provider: "claude", models: ["sonnet"] },
    { provider: "opencode", models: ["sonnet"] },
  ];
  const result = availableModels(shared, ["claude", "opencode"]);
  expect(result).toHaveLength(1);
  expect(result[0]?.availableOn).toEqual(["claude", "opencode"]);
});

test("pickModel keeps an explicit pick the current CLI supports", () => {
  const models = availableModels(CLI_MODELS, ["opencode", "claude"]);
  expect(pickModel(models, "opencode", "github-copilot/claude-sonnet-5")).toBe("github-copilot/claude-sonnet-5");
});

test("pickModel drops a pick unsupported by the current CLI and falls back to a supported one", () => {
  const models = availableModels(CLI_MODELS, ["opencode", "claude"]);
  expect(pickModel(models, "claude", "github-copilot/claude-sonnet-5")).toBe("sonnet");
});

test("pickModel ignores a last-used model the current CLI can't run", () => {
  const models = availableModels(CLI_MODELS, ["claude"]);
  expect(pickModel(models, "claude", undefined, "github-copilot/claude-sonnet-5")).toBe("sonnet");
});

test("pickModel prefers a supported last-used model when there's no explicit pick", () => {
  const models = availableModels(CLI_MODELS, ["opencode", "claude"]);
  expect(pickModel(models, "opencode", undefined, "github-copilot/claude-sonnet-5")).toBe("github-copilot/claude-sonnet-5");
});

test("pickModel with an empty models list returns undefined", () => {
  expect(pickModel([], "claude")).toBeUndefined();
});

test("pickModel omits --model when the selected CLI has no configured supported model", () => {
  const models = availableModels(CLI_MODELS, ["claude"]);
  expect(pickModel(models, "codex", "sonnet")).toBeUndefined();
});

test("default CLI/model selection skips models whose provider is disabled", () => {
  const models = availableModels(CLI_MODELS, ["opencode"]);
  expect(resolveCliModelSelection(models, ["opencode"])).toEqual({
    cli: "opencode",
    model: "github-copilot/gpt-5.5",
  });
});

test("CLI/model selection returns undefined when every CLI is disabled", () => {
  const models = availableModels(CLI_MODELS, []);
  expect(resolveCliModelSelection(models, [])).toBeUndefined();
});

test("an explicit model selects a compatible enabled CLI instead of an unrelated preferred CLI", () => {
  const models = availableModels(CLI_MODELS, ["claude", "opencode"]);
  expect(resolveCliModelSelection(models, ["claude", "opencode"], {
    cli: "claude",
    model: "github-copilot/gpt-5.5",
  })).toEqual({ cli: "opencode", model: "github-copilot/gpt-5.5" });
});

test("a CLI with no configured models remains selectable without passing another provider's model", () => {
  const models = availableModels(CLI_MODELS, ["codex"]);
  expect(resolveCliModelSelection(models, ["codex"], { cli: "codex" })).toEqual({ cli: "codex" });
});

test("switching CLI with a stale model: the pick moves to the new CLI's model, the remembered one never drags it back", () => {
  const models = [
    { id: "sonnet", label: "sonnet", availableOn: ["claude" as const] },
    { id: "gpt-5.6-sol", label: "gpt-5.6-sol", availableOn: ["codex" as const] },
  ];
  // The card's pair after picking codex while sonnet (claude-only) is picked/remembered.
  expect(pickModel(models, "codex", "sonnet", "sonnet")).toBe("gpt-5.6-sol");
  // main resolves that pair with the picked CLI as the preference: still codex, not claude.
  expect(resolveCliModelSelection(models, ["claude", "codex"], { cli: "codex", model: "gpt-5.6-sol" })).toEqual({ cli: "codex", model: "gpt-5.6-sol" });
  // Whereas the stale model sent explicitly would have silently moved the run to claude.
  expect(resolveCliModelSelection(models, ["claude", "codex"], { cli: "codex", model: "sonnet" })?.cli).toBe("claude");
});

test("stepAvailabilityProblem / pinnedStepSelection refuse instead of falling back", () => {
  const models = availableModels([...CLI_MODELS, { provider: "codex", models: ["gpt-5.5"] }], ["claude", "opencode"]);
  const enabled = ["claude", "opencode"] as const;
  expect(stepAvailabilityProblem({ cli: "codex" }, [...enabled], models)).toBe("codex is not enabled");
  expect(stepAvailabilityProblem({ cli: "claude", model: "github-copilot/gpt-5.5" }, [...enabled], models)).toMatch(/claude doesn't offer/);
  expect(stepAvailabilityProblem({ model: "gpt-5.5" }, [...enabled], models)).toMatch(/isn't offered by any enabled/);
  expect(stepAvailabilityProblem({ cli: "claude", model: "opus" }, [...enabled], models)).toBeUndefined();
  expect(() => pinnedStepSelection({ cli: "codex" }, [...enabled], models)).toThrow("codex is not enabled");
  expect(pinnedStepSelection({ cli: "claude" }, [...enabled], models)).toEqual({ cli: "claude", model: "sonnet" });
  expect(pinnedStepSelection({ cli: "opencode", model: "github-copilot/claude-sonnet-5" }, [...enabled], models))
    .toEqual({ cli: "opencode", model: "github-copilot/claude-sonnet-5" });
});

test("effortsByCli, pickEffort, and legacy agy effortIds sprout compatibility", () => {
  const cliModels: CliModels[] = [
    {
      provider: "claude",
      models: ["haiku"],
      modelDetails: { haiku: { efforts: ["low", "medium", "high"], defaultEffort: "medium" } },
    },
    {
      provider: "agy",
      models: ["gemini-4-neon"],
      modelDetails: {
        "gemini-4-neon": {
          efforts: ["low", "high", "xhigh"],
          defaultEffort: "high",
          effortIds: { low: "gemini-4-neon-low", high: "gemini-4-neon-high", xhigh: "gemini-4-neon-xhigh" },
        },
      },
    },
  ];
  const models = availableModels(cliModels, ["claude", "agy"]);
  expect(pickEffort(models, "claude", "haiku")).toBe("medium");
  expect(pickEffort(models, "claude", "haiku", "high")).toBe("high");
  expect(pickEffort(models, "claude", "haiku", "bogus", "low")).toBe("low");
  // Existing sprout pinning legacy "gemini-4-neon-high" stays valid and resolves cleanly.
  expect(stepAvailabilityProblem({ cli: "agy", model: "gemini-4-neon-high" }, ["claude", "agy"], models)).toBeUndefined();
  expect(pinnedStepSelection({ cli: "agy", model: "gemini-4-neon-high" }, ["claude", "agy"], models))
    .toEqual({ cli: "agy", model: "gemini-4-neon", effort: "high" });
  expect(stepAvailabilityProblem({ cli: "claude", model: "haiku", effort: "bogus" }, ["claude", "agy"], models))
    .toMatch(/doesn't offer effort/);
});

describe("unattendedStepSelection", () => {
  const cliModels = [
    { provider: "claude" as const, models: ["fable", "opus", "sonnet", "haiku"] },
    { provider: "codex" as const, models: ["gpt-big", "gpt-small"] },
  ];
  const clis = ["claude", "codex"] as CliName[];

  it("runs a step that names no model on its CLI's cheapest (the list's last)", () => {
    expect(unattendedStepSelection({}, cliModels, clis, "claude")).toMatchObject({ cli: "claude", model: "haiku" });
    expect(unattendedStepSelection({ cli: "codex" }, cliModels, clis, "claude")).toMatchObject({ cli: "codex", model: "gpt-small" });
  });

  it("skips cheaper models that lack the step's effort", () => {
    const withEfforts = [{ provider: "codex" as const, models: ["gpt-big", "gpt-mid", "gpt-small"], modelDetails: {
      "gpt-big": { efforts: ["high", "xhigh"] }, "gpt-mid": { efforts: ["low", "xhigh"] }, "gpt-small": { efforts: ["low"] },
    } }];
    expect(unattendedStepSelection({ cli: "codex", effort: "xhigh" }, withEfforts, ["codex"], "codex")).toMatchObject({ cli: "codex", model: "gpt-mid", effort: "xhigh" });
  });

  it("keeps a model the step names", () => {
    expect(unattendedStepSelection({ model: "opus" }, cliModels, clis, "claude")).toMatchObject({ cli: "claude", model: "opus" });
  });

  it("still refuses a pinned CLI that isn't enabled", () => {
    expect(() => unattendedStepSelection({ cli: "codex" }, cliModels, ["claude"], "claude")).toThrow();
  });
});
