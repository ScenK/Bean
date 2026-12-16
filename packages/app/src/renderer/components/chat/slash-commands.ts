import type { AvailableModel, CliName, Project, Skill } from "@bean/core";
import { resolveCliModelSelection } from "@bean/core/models";
import { bestProjectForSkill } from "@bean/core/project-select";
import { skillSection } from "@bean/core/usage-sections";
import { AGENT_NAMES } from "../../shared/AgentAvatar.js";
import type { AgentId } from "../../shared/chat-types.js";
import type { SkillDrop } from "../../../channels.js";

// The composer's `/` commands — pure, so they test without a DOM. Skills only (#1450: agents are
// addressed with `@agent`, mentions.ts); `/name` and `/skill:name` both pick a skill. Names are
// matched by slug (real skill names are file basenames with spaces), and a slug two skills share is
// never resolved silently. Sprouts aren't here — ask Bean to run one (#635).

export type SlashKind = "skill";

export interface SlashEntry {
  kind: SlashKind;
  /** The skill's name. */
  name: string;
  slug: string;
  caption: string;
  description: string;
  /** What Tab puts in the composer (no trailing space). */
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

export interface SlashCatalogs { skills: readonly Skill[]; delegate?: SlashDelegate }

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

export const SECTION_TITLES: Record<SlashKind, string> = { skill: "Skills" };

// Letters and digits of any script, so a CJK name keeps a slug; ASCII slugs are unchanged.
export const slugify = (name: string): string =>
  name.trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "");

/** A file on the shell's machine a remote core can't open: Unix `/…`, `~/…`, a Windows drive or UNC
 * path, a `file:` URL. */
export const isLocalPath = (s: string): boolean => /^(?:\/|~\/|[a-z]:[\\/]|\\\\|file:)/i.test(s.trim());

/** The composer text a skill drop (avatar petal, Skills panel) opens with: always the qualified
 * `/skill:<slug>` so a legacy agent alias (`legacyAgentSlash`) never takes it, then the param as-is, then a space. On a remote
 * core a local-path param is left out (`refused`). undefined = the name has no slug to command. */
export function skillPrefill(drop: SkillDrop, localPaths: boolean): { text: string; refused: boolean } | undefined {
  const slug = slugify(drop.skill);
  if (!slug) return undefined;
  const param = drop.param?.trim();
  const refused = !!param && !localPaths && isLocalPath(param);
  return { text: param && !refused ? `/skill:${slug} ${param} ` : `/skill:${slug} `, refused };
}

/** Every runnable skill for the mode. A skill's caption names where it runs, in one shape: agent mode
 * `→ <Agent>` (any target runs in the live session); Bean mode `→ <CLI> · <project>` for a terminal
 * skill's delegate, `→ chat` for a chat skill. Hidden/disabled skills are left out. */
export function slashEntries(mode: AgentId, c: SlashCatalogs): SlashEntry[] {
  return c.skills.flatMap((s): SlashEntry[] => {
    if (s.hidden || s.enabled === false) return [];
    const slug = slugify(s.name);
    const entry = { kind: "skill" as const, name: s.name, slug, description: s.description, command: `/${slug}` };
    if (mode !== "bean") return [{ ...entry, caption: `→ ${AGENT_NAMES[mode]}` }];
    const dest = s.target === "chat" || !c.delegate ? undefined : terminalDestination(s.name, c.delegate);
    const where = s.target === "chat" ? "chat" : dest ? `${dest.cli ? AGENT_NAMES[dest.cli] : "no coding agent"} · ${dest.projectName}` : "terminal";
    return [{ ...entry, caption: `→ ${where}` }];
  });
}

/** The skill a composer submission names, if any. Unknown bare `/foo` (and `/sprout:x`) is undefined
 * (Bean, or in agent mode the CLI, gets the text — so a Bean skill shadows a same-slug CLI-native
 * command). */
export function resolveSlash(text: string, mode: AgentId, c: SlashCatalogs): SlashResolution | undefined {
  const m = /^\/(skill:)?(\S+)(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (!m) return undefined;
  const slug = slugify(m[2]!);
  const hits = slashEntries(mode, c).filter((e) => e.slug === slug);
  if (hits.length > 1) return { kind: "ambiguous", of: "skill", slug, names: hits.map((e) => e.name) };
  if (hits[0]) return { kind: "skill", name: hits[0].name, rest: (m[3] ?? "").trim() };
  return m[1] ? { kind: "unknown", of: "skill", slug } : undefined;
}

/** A leading `/claude` (`/codex`, `/opencode`, `/agy`, `/bean`) typed by habit that no skill
 * claims: the agent to hint `Use @<agent>` for. It never runs — the caller keeps the draft. */
export function legacyAgentSlash(text: string, mode: AgentId, c: SlashCatalogs): AgentId | undefined {
  const m = /^\/(claude|codex|opencode|agy|bean)(?:\s|$)/i.exec(text.trim());
  return m && !resolveSlash(text, mode, c) ? m[1]!.toLowerCase() as AgentId : undefined;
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

/** The `/` menu for the text typed so far (`/`, `/rev`, `/skill:re`): every matching skill —
 * minus sprout-step skills (the Skills panel's Sprout steps section: they run as sprout steps, not by
 * hand; typing one in full still resolves) — the exact slug first, then prefix matches, then
 * description matches. The menu box is CSS-bounded and scrolls. */
export function slashMenu(text: string, mode: AgentId, c: SlashCatalogs): SlashEntry[] {
  const m = /^\/(?:skill:)?(\S*)$/i.exec(text);
  if (!m) return [];
  const q = m[1]!.toLowerCase();
  const qSlug = slugify(q);
  const projects = c.delegate?.projects ?? [];
  const stepOnly = new Set(c.skills.filter((s) => skillSection(s, projects) === "sprout-steps").map((s) => s.name));
  const scored = slashEntries(mode, c).flatMap((e) => {
    if (stepOnly.has(e.name)) return [];
    // 0 = what resolveSlash picks for this text, 1 = prefix, 2 = description.
    const score = qSlug && e.slug === qSlug ? 0
      : e.slug.startsWith(qSlug) || e.name.toLowerCase().startsWith(q) ? 1
      : q && e.description.toLowerCase().includes(q) ? 2 : -1;
    return score < 0 ? [] : [{ e, score }];
  });
  return scored.sort((a, b) => a.score - b.score).map((s) => s.e);
}
