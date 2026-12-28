import type { CliName, RoutineStep } from "@bean/core";

// The house marks: a coloured spine says which project, a coloured dot says who runs a step.

// The spine is what carries project identity in an index-dense list, which is why the group labels
// can stay whisper-quiet. Indexed by the project's position in the registry rather than a hash of its
// path: stable across renames, and adjacent projects never collide.
const SPINES = ["#4c7dd9", "#3fa87a", "#b06ad0", "#d98b2b", "#3fa2b8", "#c0566d"];

/** The spine colour of the project at `index` in the registry; below 0 = in none. */
export const spineAt = (index: number): string => (index < 0 ? "var(--bean-border)" : SPINES[index % SPINES.length]!);

// Who runs a delegate step: its label and `--bean-group-N` colour (chat is 2, command 4).
const AGENT: Record<CliName, { label: string; group: number }> = {
  claude: { label: "Claude", group: 1 }, agy: { label: "Antigravity", group: 3 }, codex: { label: "Codex", group: 5 }, opencode: { label: "OpenCode", group: 6 },
};

export interface AgentMark { label: string; color: string }
/** `who` = a CLI's name or a step's kind, as a work's outline keeps it (Agent = a delegate with no pinned harness). */
export function agentMark(who: string, beanName: string): AgentMark {
  if (who === "chat") return { label: beanName, color: "var(--bean-group-2)" };
  if (who === "command") return { label: "Check", color: "var(--bean-group-4)" };
  const cli = (AGENT as Partial<Record<string, { label: string; group: number }>>)[who];
  return cli ? { label: cli.label, color: `var(--bean-group-${cli.group})` } : { label: "Agent", color: "var(--bean-text-dim)" };
}

/** What `agentMark` takes, for a step of a sprout. */
export const stepWho = (step: RoutineStep): string => (step.kind === "delegate" ? step.cli ?? step.kind : step.kind);
export const stepAgent = (step: RoutineStep, beanName: string): AgentMark => agentMark(stepWho(step), beanName);
