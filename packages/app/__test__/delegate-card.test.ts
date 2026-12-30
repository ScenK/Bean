import { beforeEach, expect, test, vi } from "vitest";
import type { CliName } from "@bean/core";

// useState calls with an undefined initial are, in order, the card's model, effort, and CLI picks.
const hookState = vi.hoisted(() => ({
  model: undefined as string | undefined,
  effort: undefined as string | undefined,
  cli: undefined as string | undefined,
  n: 0,
  // When set, every boolean useState (the started card's Show/Hide toggle) starts at it.
  open: undefined as boolean | undefined,
}));

vi.mock("preact/hooks", () => ({
  useEffect: () => {},
  useRef: <T,>(current: T) => ({ current }),
  useState: <T,>(initial: T) => [
    initial === undefined
      ? ([hookState.model, hookState.effort, hookState.cli][hookState.n++ % 3])
      : typeof initial === "boolean" && hookState.open !== undefined ? hookState.open : initial,
    () => {},
  ] as const,
}));

const core = vi.hoisted(() => ({ status: { kind: "local" } as Record<string, string> }));
vi.mock("../src/renderer/shared/core-status.js", async (orig) => ({ ...(await orig<object>()), useCoreStatus: () => core.status }));

import { DelegateCard } from "../src/renderer/components/chat/DelegateCard.js";
import type { ChatItem } from "../src/renderer/shared/chat-types.js";

type DelegateState = Extract<ChatItem, { kind: "delegate" }>["state"];

interface TestVNode {
  type?: unknown;
  props?: { children?: unknown; class?: string; disabled?: boolean; onClick?: () => void };
}

function nodes(value: unknown): TestVNode[] {
  if (Array.isArray(value)) return value.flatMap(nodes);
  if (typeof value !== "object" || value === null) return [];
  const node = value as TestVNode;
  return [node, ...nodes(node.props?.children)];
}

type Choice = { projectPath: string; model?: string; effort?: string; cli?: CliName };
const MODELS: Array<{ id: string; label: string; availableOn: CliName[]; effortsByCli?: Partial<Record<CliName, { efforts: string[]; defaultEffort?: string }>> }> = [
  { id: "sonnet", label: "sonnet", availableOn: ["claude" as const] },
  { id: "gpt-5.6-sol", label: "gpt-5.6-sol", availableOn: ["codex" as const] },
  { id: "shared", label: "shared", availableOn: ["claude" as const, "opencode" as const] },
];

function confirmed(opts: {
  lastUsedModel?: string; lastUsedEffort?: string; delegateCli?: string; clis?: CliName[]; models?: typeof MODELS;
  saved?: { cli?: CliName; model?: string; effort?: string };
} = {}): Choice | undefined {
  hookState.n = 0;
  const onConfirm = vi.fn();
  const { cli, model, effort } = opts.saved ?? {};
  const card = DelegateCard({
    item: {
      kind: "delegate",
      id: "delegate-1",
      proposal: { projectPath: "/p", instruction: "do it", composedPrompt: "prompt", ...(cli ? { cli } : {}), ...(model ? { model } : {}) },
      state: "pending",
      tail: [],
      ...(effort ? { effort } : {}),
    },
    onConfirm,
    lastUsedModel: opts.lastUsedModel,
    lastUsedEffort: opts.lastUsedEffort,
    delegateCli: opts.delegateCli ?? "",
    onDismiss: () => {},
    onCancelTask: () => {},
    cliOptions: opts.clis ?? ["claude", "codex", "opencode"],
    modelOptions: opts.models ?? MODELS,
  });
  const confirm = nodes(card).find((node) => node.type === "button" && node.props?.class === "bean-btn");
  if (confirm?.props?.disabled) return undefined;
  confirm?.props?.onClick?.();
  return onConfirm.mock.calls[0]?.[1] as Choice | undefined;
}

beforeEach(() => { hookState.model = undefined; hookState.effort = undefined; hookState.cli = undefined; });

test("an untouched card sends the pair it shows: the Settings CLI and its first model", () => {
  expect(confirmed({ delegateCli: "codex" })).toEqual({ projectPath: "/p", cli: "codex", model: "gpt-5.6-sol" });
  expect(confirmed()).toEqual({ projectPath: "/p", cli: "claude", model: "sonnet" }); // auto = first enabled
});

test("the remembered model picks the default CLI, as main's resolveDelegateSelection does", () => {
  expect(confirmed({ delegateCli: "codex", lastUsedModel: "sonnet" })).toEqual({ projectPath: "/p", cli: "claude", model: "sonnet" });
});

test("picking codex over a claude-only remembered model runs codex with codex's model", () => {
  hookState.cli = "codex";
  expect(confirmed({ lastUsedModel: "sonnet" })).toEqual({ projectPath: "/p", cli: "codex", model: "gpt-5.6-sol" });
  hookState.model = "sonnet"; // a stale explicit pick is dropped too
  expect(confirmed({ lastUsedModel: "sonnet" })).toEqual({ projectPath: "/p", cli: "codex", model: "gpt-5.6-sol" });
});

test("with a shared model id, picking opencode sends opencode", () => {
  hookState.cli = "opencode";
  hookState.model = "shared";
  expect(confirmed()).toEqual({ projectPath: "/p", cli: "opencode", model: "shared" });
});

test("a CLI with no listed models stays selectable and sends no model", () => {
  hookState.cli = "opencode";
  const models = MODELS.slice(0, 2); // opencode lists none
  expect(confirmed({ models, lastUsedModel: "sonnet" })).toEqual({ projectPath: "/p", cli: "opencode" });
  hookState.cli = undefined;
  expect(confirmed({ models, clis: ["opencode"] })).toEqual({ projectPath: "/p", cli: "opencode" });
});

test("a remembered model no enabled CLI supports is dropped, not sent", () => {
  expect(confirmed({ lastUsedModel: "retired-model" })).toEqual({ projectPath: "/p", cli: "claude", model: "sonnet" });
});

test("no enabled CLI: Start is disabled", () => {
  expect(confirmed({ clis: [] })).toBeUndefined();
});

test("model with efforts sends its default, remembered, or explicitly picked effort", () => {
  const models = [
    { id: "opus", label: "opus", availableOn: ["claude" as const], effortsByCli: { claude: { efforts: ["low", "medium", "high", "max"], defaultEffort: "high" } } },
  ];
  expect(confirmed({ models, clis: ["claude"] })).toEqual({ projectPath: "/p", cli: "claude", model: "opus", effort: "high" });
  expect(confirmed({ models, clis: ["claude"], lastUsedEffort: "low" })).toEqual({ projectPath: "/p", cli: "claude", model: "opus", effort: "low" });
  hookState.effort = "max";
  expect(confirmed({ models, clis: ["claude"], lastUsedEffort: "low" })).toEqual({ projectPath: "/p", cli: "claude", model: "opus", effort: "max" });
});

const text = (value: unknown): string => nodes(value).map((n) => (typeof n.props?.children === "string" ? n.props.children : Array.isArray(n.props?.children) ? n.props.children.filter((c) => typeof c === "string").join("") : "")).join("|");

test("a continued run is a compact card: what it continues, its instruction and Stop — nothing to confirm (#1113)", () => {
  hookState.n = 0;
  const onCancelTask = vi.fn();
  const card = DelegateCard({
    item: {
      kind: "delegate", id: "d2", continued: true, taskId: "t2", state: "running", tail: [],
      proposal: { projectPath: "/p", instruction: "add a test", composedPrompt: "add a test", cli: "claude" },
    },
    onConfirm: vi.fn(), onDismiss: vi.fn(), onCancelTask,
    projectOptions: [{ name: "Bean", path: "/p" }],
  });
  const all = text(card);
  expect(all).toContain("↻ continuing|claude · Bean");
  expect(all).toContain("add a test");
  expect(nodes(card).some((n) => n.type === "textarea")).toBe(false);
  const stop = nodes(card).find((n) => n.type === "button" && n.props?.children === "Stop");
  stop?.props?.onClick?.();
  expect(onCancelTask).toHaveBeenCalledOnce();
});

test("Bean's own follow-up shows which of its budget it is (#1132)", () => {
  hookState.n = 0;
  const card = DelegateCard({
    item: {
      kind: "delegate", id: "d3", continued: true, taskId: "t3", state: "running", tail: [],
      proposal: { projectPath: "/p", instruction: "finish the ledger step", composedPrompt: "x", cli: "claude", followUp: 1 },
    },
    onConfirm: vi.fn(), onDismiss: vi.fn(), onCancelTask: vi.fn(),
    projectOptions: [{ name: "Bean", path: "/p" }],
  });
  expect(text(card)).toContain("↻ following up (1/2)|claude · Bean");
  expect(text(card)).toContain("finish the ledger step");
  expect(nodes(card).some((n) => n.type === "button" && n.props?.children === "Stop")).toBe(true);
});

test("the grant line shows only while the card's grant is live (#1113)", () => {
  const item = {
    kind: "delegate" as const, id: "d1", taskId: "t1", state: "done" as const, tail: [], result: "ok",
    proposal: { projectPath: "/p", instruction: "fix", composedPrompt: "fix" },
  };
  const line = "Follow-ups continue this session without asking, until 30 minutes pass without one.";
  hookState.n = 0;
  expect(text(DelegateCard({ item, onConfirm: vi.fn(), onDismiss: vi.fn(), onCancelTask: vi.fn(), granted: true }))).toContain(line);
  hookState.n = 0;
  expect(text(DelegateCard({ item, onConfirm: vi.fn(), onDismiss: vi.fn(), onCancelTask: vi.fn() }))).not.toContain(line);
});

test("a start Bean's restart cut short reads as unconfirmed, a run it cut short as interrupted (#1925)", () => {
  const card = (more: object) => {
    hookState.n = 0;
    return text(DelegateCard({
      item: { kind: "delegate", id: "g", state: "interrupted", tail: [], proposal: { projectPath: "/p", instruction: "fix", composedPrompt: "fix" }, ...more },
      onConfirm: vi.fn(), onDismiss: vi.fn(), onCancelTask: vi.fn(),
    }));
  };
  const cut = "Unconfirmed: Bean restarted as this was starting. It may have run, so check the project first.";
  expect(card({ completionUnconfirmed: true })).toContain(cut);
  expect(card({ completionUnconfirmed: true })).not.toContain("Interrupted");
  expect(card({})).toContain("Interrupted");
  expect(card({})).not.toContain(cut);
});

test("a started card shows its state as a status line, colored by state class", () => {
  const labels: Array<[DelegateState, string]> = [["done", "Finished"], ["failed", "Failed"], ["cancelled", "Cancelled"], ["running", "Working 0:00"]];
  for (const [state, label] of labels) {
    hookState.n = 0;
    const card = DelegateCard({
      item: { kind: "delegate", id: "g", taskId: "t", state, tail: [], proposal: { projectPath: "/p", instruction: "fix", composedPrompt: "fix" } },
      onConfirm: vi.fn(), onDismiss: vi.fn(), onCancelTask: vi.fn(),
    });
    expect(text(card)).toContain(label);
    expect(nodes(card).some((n) => n.props?.class === `bean-delegate-state bean-delegate-state--${state}`)).toBe(true);
  }
});

test("the pickers start from the card's saved CLI, model and effort, falling back when no longer offered (#1376)", () => {
  expect(confirmed({ saved: { cli: "codex", model: "gpt-5.6-sol" } })).toEqual({ projectPath: "/p", cli: "codex", model: "gpt-5.6-sol" });
  expect(confirmed({ saved: { cli: "opencode", model: "shared" }, lastUsedModel: "sonnet" })).toEqual({ projectPath: "/p", cli: "opencode", model: "shared" });
  // A CLI that's been disabled since, or a model it no longer lists: the usual defaults.
  expect(confirmed({ saved: { cli: "codex", model: "gpt-5.6-sol" }, clis: ["claude"] })).toEqual({ projectPath: "/p", cli: "claude", model: "sonnet" });
  expect(confirmed({ saved: { cli: "claude", model: "retired" } })).toEqual({ projectPath: "/p", cli: "claude", model: "sonnet" });
  // A saved model with no saved CLI picks the CLI that offers it, like a remembered one.
  expect(confirmed({ saved: { model: "gpt-5.6-sol" } })).toEqual({ projectPath: "/p", cli: "codex", model: "gpt-5.6-sol" });
  const models = [
    { id: "opus", label: "opus", availableOn: ["claude" as const], effortsByCli: { claude: { efforts: ["low", "high"], defaultEffort: "high" } } },
  ];
  expect(confirmed({ models, clis: ["claude"], saved: { effort: "low" } })).toEqual({ projectPath: "/p", cli: "claude", model: "opus", effort: "low" });
  expect(confirmed({ models, clis: ["claude"], saved: { effort: "max" } })).toEqual({ projectPath: "/p", cli: "claude", model: "opus", effort: "high" });
});

test("Run again shows only when offered: Start again on an expired card, never on an active one (#1376)", () => {
  const ghost = (state: DelegateState, offered: boolean): { label?: unknown; click?: () => void } => {
    hookState.n = 0;
    const card = DelegateCard({
      item: { kind: "delegate", id: "r", state, tail: [], proposal: { projectPath: "/p", instruction: "fix", composedPrompt: "fix" } },
      onConfirm: vi.fn(), onDismiss: vi.fn(), onCancelTask: vi.fn(), ...(offered ? { onRunAgain: vi.fn() } : {}),
    });
    const btn = nodes(card).find((n) => n.type === "button" && (n.props?.children === "Run again" || n.props?.children === "Start again"));
    return { label: btn?.props?.children, click: btn?.props?.onClick };
  };
  for (const state of ["failed", "cancelled", "interrupted"] as const) expect(ghost(state, true).label).toBe("Run again");
  expect(ghost("expired", true).label).toBe("Start again");
  for (const state of ["failed", "expired"] as const) expect(ghost(state, false).label).toBeUndefined();
});

test("a follow-up's compact card offers Run again too when it's the one offered (#1376)", () => {
  hookState.n = 0;
  const onRunAgain = vi.fn();
  const card = DelegateCard({
    item: {
      kind: "delegate", id: "f", continued: true, state: "failed", tail: [], error: "boom",
      proposal: { projectPath: "/p", instruction: "finish it", composedPrompt: "finish it", cli: "claude", followUp: 1 },
    },
    onConfirm: vi.fn(), onDismiss: vi.fn(), onCancelTask: vi.fn(), onRunAgain,
  });
  nodes(card).find((n) => n.type === "button" && n.props?.children === "Run again")?.props?.onClick?.();
  expect(onRunAgain).toHaveBeenCalledOnce();
});

test("a pending card folds the prompt and shows the task without repeating the skill", () => {
  const card = (instruction: string) => {
    hookState.n = 0;
    return DelegateCard({
      item: { kind: "delegate", id: "p", state: "pending", tail: [], proposal: { projectPath: "/p", instruction, composedPrompt: "x", skillName: "deploy" } },
      onConfirm: vi.fn(), onDismiss: vi.fn(), onCancelTask: vi.fn(), cliOptions: ["claude"], modelOptions: MODELS,
    });
  };
  const task = (c: unknown) => nodes(c).find((n) => n.props?.class === "bean-delegate-task")?.props?.children;
  expect(task(card("deploy — fix X"))).toBe("fix X");
  expect(task(card("deploy"))).toBeUndefined();
  expect(task(card("check the repo"))).toBe("check the repo");
  expect(nodes(card("deploy — fix X")).some((n) => n.type === "textarea")).toBe(false);
  expect(text(card("deploy — fix X"))).toContain("Edit prompt");
});

test("a Run again card, whose instruction is its prompt, opens the prompt instead of a task line", () => {
  hookState.n = 0;
  const body = "# Review PR\n\n## Task\nfix X";
  const card = DelegateCard({
    item: { kind: "delegate", id: "r", state: "pending", tail: [], proposal: { projectPath: "/p", instruction: body, composedPrompt: body, skillName: "deploy" } },
    onConfirm: vi.fn(), onDismiss: vi.fn(), onCancelTask: vi.fn(), cliOptions: ["claude"], modelOptions: MODELS,
  });
  expect(nodes(card).some((n) => n.props?.class === "bean-delegate-task")).toBe(false);
  expect(nodes(card).some((n) => n.type === "textarea")).toBe(true);
});

test("a failed or cancelled card with a recovered final reply offers Show reply / Hide reply (#1506)", () => {
  const card = (state: DelegateState, final?: string, open = false) => {
    hookState.n = 0;
    hookState.open = open;
    try {
      return DelegateCard({
        item: { kind: "delegate", id: "x", state, tail: [], error: "boom", ...(final ? { final } : {}), proposal: { projectPath: "/p", instruction: "fix", composedPrompt: "fix" } },
        onConfirm: vi.fn(), onDismiss: vi.fn(), onCancelTask: vi.fn(),
      });
    } finally { hookState.open = undefined; }
  };
  const button = (c: unknown, label: string) => nodes(c).some((n) => n.type === "button" && n.props?.children === label);
  const output = (c: unknown) => nodes(c).find((n) => n.props?.class === "bean-card-prompt bean-delegate-output")?.props?.children;
  for (const state of ["failed", "cancelled"] as const) {
    expect(button(card(state, "Pushed PR #12."), "Show reply")).toBe(true);
    expect(output(card(state, "Pushed PR #12."))).toBeUndefined();
    const open = card(state, "Pushed PR #12.", true);
    expect(button(open, "Hide reply")).toBe(true);
    expect(output(open)).toBe("Pushed PR #12.");
    expect(button(card(state), "Show reply")).toBe(false); // nothing recovered: no toggle
  }
});

test("done and running cards keep Show result / Show output (#1506)", () => {
  const card = (item: Partial<Extract<ChatItem, { kind: "delegate" }>>, open = false) => {
    hookState.n = 0;
    hookState.open = open;
    try {
      return DelegateCard({
        item: { kind: "delegate", id: "x", state: "done", tail: [], proposal: { projectPath: "/p", instruction: "fix", composedPrompt: "fix" }, ...item },
        onConfirm: vi.fn(), onDismiss: vi.fn(), onCancelTask: vi.fn(),
      });
    } finally { hookState.open = undefined; }
  };
  const output = (c: unknown) => nodes(c).find((n) => n.props?.class === "bean-card-prompt bean-delegate-output")?.props?.children;
  expect(text(card({ state: "done", result: "ok" }))).toContain("Show result");
  expect(output(card({ state: "done", result: "ok" }, true))).toBe("ok");
  expect(text(card({ state: "running", tail: ["a", "b"] }))).toContain("Show output (2)");
  expect(output(card({ state: "running", tail: ["a", "b"] }, true))).toBe("a\nb");
});

test("an unconfirmed completion shows Unconfirmed in a warning tone with its copy and its reply (#1506)", () => {
  hookState.n = 0;
  const copy = "Claude Code wrote a final reply but never exited — check its reply before running again.";
  const card = DelegateCard({
    item: {
      kind: "delegate", id: "u", state: "failed", tail: [], error: copy, final: "Done, PR #12.", completionUnconfirmed: true,
      proposal: { projectPath: "/p", instruction: "fix", composedPrompt: "fix", cli: "claude" },
    },
    onConfirm: vi.fn(), onDismiss: vi.fn(), onCancelTask: vi.fn(),
  });
  expect(nodes(card).some((n) => n.props?.class === "bean-delegate-state bean-delegate-state--unconfirmed" && n.props.children === "Unconfirmed")).toBe(true);
  expect(text(card)).not.toContain("Failed");
  expect(nodes(card).some((n) => n.props?.class === "bean-delegate-warning" && n.props.children === copy)).toBe(true);
  expect(nodes(card).some((n) => n.props?.class === "bean-delegate-error")).toBe(false);
  expect(nodes(card).some((n) => n.type === "button" && n.props?.children === "Show reply")).toBe(true);
});

test("on a remote core a run says whether it outlives this computer: a saved chat's does, a private one's only for the grace (#1926)", () => {
  core.status = { kind: "remote", host: "me@box", state: "attached" };
  try {
    for (const state of ["pending", "running"] as const) {
      const titles = (notSaved: boolean) => {
        hookState.n = 0;
        return nodes(DelegateCard({
          item: { kind: "delegate", id: "r", state, tail: [], proposal: { projectPath: "/p", instruction: "fix", composedPrompt: "fix" } },
          onConfirm: vi.fn(), onDismiss: vi.fn(), onCancelTask: vi.fn(), notSaved,
        })).map((n) => (n.props as { title?: string } | undefined)?.title);
      };
      expect(titles(false)).toContain("Keeps running on me@box if this computer disconnects");
      expect(titles(true)).toContain("Stops 30 minutes after this shell disconnects from me@box");
    }
  } finally { core.status = { kind: "local" }; }
});
