import type { AvailableModel, CliName, LiveCli, Project, Skill } from "@bean/core";
import { resolveCliModelSelection } from "@bean/core/models";
import { bestProjectForSkill } from "@bean/core/project-select";
import { skillSection } from "@bean/core/usage-sections";
import { AGENT_NAMES } from "../../shared/AgentAvatar.js";
import type { AgentId } from "../../shared/chat-types.js";
import { parseSlash } from "./agent-mode.js";
import type { SkillDrop } from "../../../channels.js";

// The composer's `/` commands — pure, so they test without a DOM. A bare `/name` resolves agents >
// skills; `/skill:` picks a skill. Names are matched by slug (real skill names are file basenames
// with spaces), and a slug two entries share is never resolved silently. Sprouts aren't here —
// ask Bean to run one (#635).

export type SlashKind = "agent" | "skill";

export interface SlashEntry {
  kind: SlashKind;
  /** Canonical name: the agent id or skill name. */
  name: string;
  slug: string;
  caption: string;
  description: string;
  /** What Tab puts in the composer (no trailing space) — qualified when a higher kind shadows the slug. */
  command: string;
}

/** What a terminal skill's caption needs to name its destination before Enter. */
export interface SlashDelegate {
  projects: Project[]; clis: CliName[]; models: AvailableModel[];
  /** Settings' delegate CLI preference ("" = auto). */
  delegateCli: string;
  /** getModelMemory per skill name. */
  lastUsedModels: Record<string, string>;
}

export interface SlashCatalogs { agents: readonly LiveCli[]; skills: readonly Skill[]; delegate?: SlashDelegate }

export interface SlashDestination { projectPath: string; projectName: string; model?: string; cli?: CliName }

/** Where a `/` terminal skill runs as a delegate: the skill's linked project (bestProjectForSkill), else
 * the scratch workspace ("" — main maps it to the real path), on the skill's remembered model.
 * `cli` mirrors main's resolveDelegateSelection so the caption names the CLI that will run;
 * undefined = no enabled CLI (main reports that failure on the card). */
export function terminalDestination(skillName: string, d: SlashDelegate): SlashDestination {
  const project = bestProjectForSkill(skillName, d.projects);
  const model = d.lastUsedModels[skillName];
  const preferred = d.clis.includes(d.delegateCli as CliName) ? d.delegateCli as CliName : d.clis[0];
  const cli = resolveCliModelSelection(d.models, d.clis, { ...(preferred ? { cli: preferred } : {}), ...(model ? { model } : {}) })?.cli;
  return { projectPath: project?.path ?? "", projectName: project?.name ?? "scratch", ...(model ? { model } : {}), ...(cli ? { cli } : {}) };
}

export type SlashResolution =
  | { kind: SlashKind; name: string; rest: string }
  | { kind: "ambiguous"; of: "skill"; slug: string; names: string[] }
  | { kind: "unknown"; of: "skill"; slug: string };

/** The `/` menu's section order (Bean mode) — display only; `rank()` is resolution precedence. */
const MENU_ORDER: SlashKind[] = ["skill", "agent"];
export const SECTION_TITLES: Record<SlashKind, string> = { agent: "Switch to", skill: "Skills" };

// Letters and digits of any script, so a CJK name keeps a slug; ASCII slugs are unchanged.
export const slugify = (name: string): string =>
  name.trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "");

/** A file on the shell's machine a remote core can't open: Unix `/…`, `~/…`, a Windows drive or UNC
 * path, a `file:` URL. */
export const isLocalPath = (s: string): boolean => /^(?:\/|~\/|[a-z]:[\\/]|\\\\|file:)/i.test(s.trim());

/** The composer text a skill drop (avatar petal, Skills panel) opens with: always the qualified
 * `/skill:<slug>` so an agent alias never takes it, then the param as-is, then a space. On a remote
 * core a local-path param is left out (`refused`). undefined = the name has no slug to command. */
export function skillPrefill(drop: SkillDrop, localPaths: boolean): { text: string; refused: boolean } | undefined {
  const slug = slugify(drop.skill);
  if (!slug) return undefined;
  const param = drop.param?.trim();
  const refused = !!param && !localPaths && isLocalPath(param);
  return { text: param && !refused ? `/skill:${slug} ${param} ` : `/skill:${slug} `, refused };
}

/** Every runnable entry for the mode: agents and skills. A skill's caption names where it runs, in one
 * shape: agent mode `→ <Agent>` (any target runs in the live session); Bean mode `→ <CLI> · <project>`
 * for a terminal skill's delegate, `→ chat` for a chat skill. Hidden/disabled skills are left out. */
export function slashEntries(mode: AgentId, c: SlashCatalogs): SlashEntry[] {
  const agents: AgentId[] = ["bean", ...c.agents];
  const raw: Omit<SlashEntry, "command">[] = agents.map((a) => ({ kind: "agent", name: a, slug: a, caption: AGENT_NAMES[a], description: "" }));
  for (const s of c.skills) {
    if (s.hidden || s.enabled === false) continue;
    if (mode !== "bean") {
      raw.push({ kind: "skill", name: s.name, slug: slugify(s.name), caption: `→ ${AGENT_NAMES[mode]}`, description: s.description });
      continue;
    }
    const dest = s.target === "chat" || !c.delegate ? undefined : terminalDestination(s.name, c.delegate);
    const where = s.target === "chat" ? "chat" : dest ? `${dest.cli ? AGENT_NAMES[dest.cli] : "no coding agent"} · ${dest.projectName}` : "terminal";
    raw.push({ kind: "skill", name: s.name, slug: slugify(s.name), caption: `→ ${where}`, description: s.description });
  }
  return raw.map((e) => {
    // Bare only if no higher-precedence kind owns the slug; agents are always bare.
    const shadowed = e.kind !== "agent" && raw.some((o) => o.slug === e.slug && rank(o.kind) < rank(e.kind));
    return { ...e, command: shadowed ? `/${e.kind}:${e.slug}` : `/${e.slug}` };
  });
}

const rank = (k: SlashKind): number => (k === "agent" ? 0 : 1);

/** The command a composer submission names, if any. Unknown bare `/foo` (and `/sprout:x`) is undefined
 * (Bean, or in agent mode the CLI, gets the text — so a Bean skill shadows a same-slug CLI-native
 * command). Agent aliases resolve whether or not the CLI is installed — that check is the caller's. */
export function resolveSlash(text: string, mode: AgentId, c: SlashCatalogs): SlashResolution | undefined {
  const agent = parseSlash(text);
  if (agent) return { kind: "agent", name: agent.agent, rest: agent.rest };
  const m = /^\/(skill:)?(\S+)(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (!m) return undefined;
  const slug = slugify(m[2]!);
  const hits = slashEntries(mode, c).filter((e) => e.kind === "skill" && e.slug === slug);
  if (hits.length > 1) return { kind: "ambiguous", of: "skill", slug, names: hits.map((e) => e.name) };
  if (hits[0]) return { kind: "skill", name: hits[0].name, rest: (m[3] ?? "").trim() };
  return m[1] ? { kind: "unknown", of: "skill", slug } : undefined;
}

/** The `/word` the caret sits right after ("" = none) — what the menu filters on. At the composer's
 * start it is a command; after whitespace mid-text it only completes a skill name (`slashInsert`).
 * Text after the caret is ignored, so a `/` typed in front of a draft still opens it. */
export function slashToken(value: string, caret: number): string {
  return /(?:^|\s)(\/\S*)$/.exec(value.slice(0, caret))?.[1] ?? "";
}

/** A mid-text menu pick: `command` and a space replace the `/word` ending at the caret, nothing is
 * sent, and the caret lands after the space. */
export function slashInsert(value: string, caret: number, token: string, command: string): { value: string; caret: number } {
  const head = `${value.slice(0, caret - token.length)}${command} `;
  return { value: head + value.slice(caret).replace(/^ +/, ""), caret: head.length };
}

/** The composer text after a menu pick: `command` in place of the typed token, the draft behind
 * it kept as the command's instruction. */
export function slashPick(value: string, token: string, command: string): string {
  const tail = value.startsWith(token) ? value.slice(token.length).trim() : "";
  return tail ? `${command} ${tail}` : command;
}

/** The `/` menu for the text typed so far (`/`, `/rev`, `/skill:re`): every match, by section —
 * minus sprout-step skills (the Skills panel's Sprout steps section: they run as sprout steps, not by
 * hand; typing one in full still resolves) —
 * Skills, Switch to — prefix matches before description matches. The row a typed command
 * resolves to (its exact bare/qualified command) leads, with its section, so Enter on the first
 * row still runs what `resolveSlash` would. This display order is separate from `rank()`, which
 * stays the resolution precedence. The menu box is CSS-bounded and scrolls. */
export function slashMenu(text: string, mode: AgentId, c: SlashCatalogs): SlashEntry[] {
  const m = /^\/(?:(skill):)?(\S*)$/i.exec(text);
  if (!m) return [];
  const of = m[1]?.toLowerCase();
  const q = m[2]!.toLowerCase();
  const qSlug = slugify(q);
  const projects = c.delegate?.projects ?? [];
  const stepOnly = new Set(c.skills.filter((s) => skillSection(s, projects) === "sprout-steps").map((s) => s.name));
  const scored = slashEntries(mode, c).flatMap((e) => {
    if (of && e.kind !== of) return [];
    if (e.kind === "skill" && stepOnly.has(e.name)) return [];
    // 0 = what resolveSlash picks for this text (a qualified slug, or the bare command), 1 = prefix, 2 = description.
    const score = qSlug && (of ? e.slug === qSlug : e.command === `/${qSlug}`) ? 0
      : e.slug.startsWith(qSlug) || e.name.toLowerCase().startsWith(q) ? 1
      : q && e.description.toLowerCase().includes(q) ? 2 : -1;
    return score < 0 ? [] : [{ e, score }];
  });
  const exactKind = scored.find((s) => s.score === 0)?.e.kind;
  const section = (k: SlashKind): number => (k === exactKind ? -1 : MENU_ORDER.indexOf(k));
  return scored.sort((a, b) => section(a.e.kind) - section(b.e.kind) || a.score - b.score).map((s) => s.e);
}
