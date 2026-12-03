import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { openDb } from "../db.js";
import { destinationLabel, listDestinations } from "../destinations.js";
import type { Routine } from "../routine-store.js";
import type { Project } from "../types.js";
import { projectForFolder, sproutProjects, trimSlashes } from "../usage-sections.js";

// Channel-scoped project access (#1252): which registered projects a channel / group chat may
// reach, and which skills and sprouts that leaves it. Everything fails closed — no grant, a grant
// to a project no longer in projects.json, or a sprout step Bean can't pin to a granted project
// all read as "not allowed".

/** Realpath when the folder exists (so symlinks and `..` can't alias a grant), else the resolved
 * path; trailing slashes dropped either way. */
export function canonicalProjectPath(p: string): string {
  let out: string;
  try { out = realpathSync(p); } catch { out = resolve(p); }
  return trimSlashes(out);
}

export interface ChannelProjects {
  /** Canonical granted paths for one scope (channel / group chat, never a thread). */
  list(scopeId: string): string[];
  listAll(): { scopeId: string; projectPath: string }[];
  /** true = newly granted. */
  grant(scopeId: string, projectPath: string): boolean;
  /** true = a grant was removed. */
  revoke(scopeId: string, projectPath: string): boolean;
  /** Replaces the scope's grants with exactly `projectPaths` (`[]` clears them). */
  set(scopeId: string, projectPaths: string[]): void;
}

export function makeChannelProjects(dbPath: string, surface: "discord" | "teams"): ChannelProjects {
  const db = openDb(dbPath);
  const insert = (scopeId: string, path: string, at: string): boolean => Number(db.prepare(
    "INSERT OR IGNORE INTO chatops_channel_projects (surface, scope_id, project_path, granted_at) VALUES (?, ?, ?, ?)",
  ).run(surface, scopeId, canonicalProjectPath(path), at).changes) > 0;
  return {
    list(scopeId) {
      return (db.prepare(
        "SELECT project_path AS p FROM chatops_channel_projects WHERE surface = ? AND scope_id = ? ORDER BY project_path",
      ).all(surface, scopeId) as unknown as { p: string }[]).map((r) => r.p);
    },
    listAll() {
      return db.prepare(
        "SELECT scope_id AS scopeId, project_path AS projectPath FROM chatops_channel_projects WHERE surface = ? ORDER BY scope_id, project_path",
      ).all(surface) as unknown as { scopeId: string; projectPath: string }[];
    },
    grant: (scopeId, projectPath) => insert(scopeId, projectPath, new Date().toISOString()),
    revoke(scopeId, projectPath) {
      return Number(db.prepare(
        "DELETE FROM chatops_channel_projects WHERE surface = ? AND scope_id = ? AND project_path = ?",
      ).run(surface, scopeId, canonicalProjectPath(projectPath)).changes) > 0;
    },
    set(scopeId, projectPaths) {
      const at = new Date().toISOString();
      db.exec("BEGIN IMMEDIATE");
      try {
        db.prepare("DELETE FROM chatops_channel_projects WHERE surface = ? AND scope_id = ?").run(surface, scopeId);
        for (const p of projectPaths) insert(scopeId, p, at);
        db.exec("COMMIT");
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    },
  };
}

/** The live registry entries a scope's stored grants name (registry order). A grant whose project
 * was removed or moved drops out; no grants = `[]`. `grantedPaths` are the stored canonical
 * identities: never re-resolved, or a symlink left at a moved project's old path would hand its
 * grant to whatever the link now points at. */
export function resolveChannelProjects(grantedPaths: readonly string[], registry: readonly Project[]): Project[] {
  const granted = new Set(grantedPaths.map(trimSlashes));
  return registry.filter((p) => granted.has(canonicalProjectPath(p.path)));
}

const allowedSet = (allowed: readonly Project[]): Set<string> => new Set(allowed.map((p) => canonicalProjectPath(p.path)));

/** Global = linked to no project in the **full** registry; project = linked to at least one, and
 * visible only when one of its owning projects is allowed. Classified before filtering, so a
 * skill linked only to an ungranted project never reads as global. */
export function partitionSkillsForChannel<S extends { name: string }>(
  skills: readonly S[], fullRegistry: readonly Project[], allowedProjects: readonly Project[],
): { global: S[]; project: S[] } {
  const allowed = allowedSet(allowedProjects);
  const global: S[] = [];
  const project: S[] = [];
  for (const s of skills) {
    const owners = fullRegistry.filter((p) => p.skills?.includes(s.name));
    if (owners.length === 0) global.push(s);
    else if (owners.some((p) => allowed.has(canonicalProjectPath(p.path)))) project.push(s);
  }
  return { global, project };
}

/** A terminal run of `skillName` in `projectPath`: the project must be allowed, and a
 * project-specific skill must be linked to that very project (a global skill runs in any allowed one). */
export function isSkillAllowedForProject(
  skillName: string, projectPath: string, fullRegistry: readonly Project[], allowedProjects: readonly Project[],
): boolean {
  const target = canonicalProjectPath(projectPath);
  if (!allowedSet(allowedProjects).has(target)) return false;
  // The registry entry, not the allowed copy, says what the project owns.
  const here = fullRegistry.filter((p) => canonicalProjectPath(p.path) === target);
  if (here.length === 0) return false;
  return !fullRegistry.some((p) => p.skills?.includes(skillName)) || here.some((p) => p.skills?.includes(skillName));
}

/** Every project a sprout's execution touches: its listed `sproutProjects` plus the innermost
 * registered project holding each delegate/command step's folder (registry order). `undefined` =
 * it can't be pinned — a delegate/command step with no folder (Scratch), an unregistered or
 * ancestor folder, or a command watch (runs outside any project). */
export function effectiveSproutProjects(routine: Routine, fullRegistry: readonly Project[]): Project[] | undefined {
  if (routine.watch?.kind === "command") return undefined;
  const canon = fullRegistry.map((p) => ({ ...p, path: canonicalProjectPath(p.path) }));
  const touched = new Set<number>();
  const listed = routine.projects?.map(canonicalProjectPath);
  for (const p of sproutProjects({ ...routine, ...(listed ? { projects: listed } : {}) }, canon)) touched.add(canon.indexOf(p));
  for (const s of routine.steps) {
    if (s.kind === "chat") continue;
    if (!s.project) return undefined;
    const holder = projectForFolder(canonicalProjectPath(s.project), canon);
    if (!holder) return undefined;
    touched.add(canon.indexOf(holder));
  }
  return fullRegistry.filter((_, i) => touched.has(i));
}

/** A sprout is in scope when it touches at least one project and every project it touches is
 * allowed. A sprout with no project at all (chat-only Scratch) is not channel-scoped: refused. */
export function isSproutAllowed(routine: Routine, fullRegistry: readonly Project[], allowedProjects: readonly Project[]): boolean {
  const touched = effectiveSproutProjects(routine, fullRegistry);
  if (!touched || touched.length === 0) return false;
  const allowed = allowedSet(allowedProjects);
  return touched.every((p) => allowed.has(canonicalProjectPath(p.path)));
}

/** `expose <project>` / `unexpose <project>` (#1253): the owner's typed keyword, never a model call
 * and not in CHATOPS_COMMANDS. `name` is the rest of the message (`""` = asked without one). */
export function parseExposeCommand(text: string): { kind: "expose" | "unexpose"; name: string } | undefined {
  const m = /^\/*(un)?expose\b\s*([\s\S]*)$/i.exec(text.trim());
  return m ? { kind: m[1] ? "unexpose" : "expose", name: (m[2] ?? "").trim() } : undefined;
}

/** A non-owner's refusal when this chat exposes no project: names none, points at the owner. */
export const noProjectsHere = (ownerName: string): string =>
  `No projects are open to this chat yet, so I can't run tasks here — ${ownerName} can open one with \`expose <project>\`.`;
/** A non-owner's pick (card, continuation) outside what this chat exposes. Names nothing. */
export const PROJECT_NOT_OPEN = "That project or skill isn't open to this chat — pick another, or ask the owner.";

/** One-time owner notice per surface (#1253): channels that have admins but expose no project,
 * whose admins can no longer run tasks. Claimed in `memory_meta` on first call, so it fires once
 * per surface (an empty list claims too: later admins are added knowingly). undefined = nothing to send. */
export function claimScopeNotice(dbPath: string, surface: "discord" | "teams"): string | undefined {
  const db = openDb(dbPath);
  const scopes = (db.prepare(
    `SELECT DISTINCT scope_id AS s FROM chatops_admins a WHERE surface = ? AND NOT EXISTS (
       SELECT 1 FROM chatops_channel_projects c WHERE c.surface = a.surface AND c.scope_id = a.scope_id
     ) ORDER BY scope_id`,
  ).all(surface) as unknown as { s: string }[]).map((r) => r.s);
  const claimed = Number(db.prepare("INSERT OR IGNORE INTO memory_meta (key, value) VALUES (?, ?)")
    .run(`channelScopeNotice:${surface}`, new Date().toISOString()).changes) > 0;
  if (!claimed || scopes.length === 0) return undefined;
  // Teams ids are unreadable: name a chat by its Settings label (alias, else platform name) when known.
  const rows = listDestinations(dbPath);
  const label = (id: string): string | undefined => {
    const row = rows.find((r) => r.surface === surface && r.conversationId === id);
    return row && destinationLabel(row, rows);
  };
  const list = scopes.map((s) => (surface === "discord" ? `<#${s}>` : label(s) ? `**${label(s)}**` : `\`${s}\``)).join(", ");
  return `Heads-up: admins now reach only the projects you open to their chat. These chats have admins but no ` +
    `open project, so their admins can't run tasks until you open one — say \`expose <project>\` there, or tick ` +
    `its projects in Bean's Settings → Channel projects: ${list}.`;
}

/** What a non-owner may see in a chat with these grants (#1253): its exposed projects (registry
 * order) and the global skills plus those the exposed projects own (input order). Never Scratch. */
export function scopedOptions<S extends { name: string }>(
  grantedPaths: readonly string[], registry: readonly Project[], skills: readonly S[],
): { projects: Project[]; skills: S[] } {
  const projects = resolveChannelProjects(grantedPaths, registry);
  const { global, project } = partitionSkillsForChannel(skills, registry, projects);
  const keep = new Set<S>([...global, ...project]);
  return { projects, skills: skills.filter((s) => keep.has(s)) };
}

/** Every channel scope (#1255) that has admins or project grants, per surface — the scopes a
 * Settings list must show besides the seen destinations (an admin-only channel may never have
 * been recorded as one). */
export function channelScopeIds(dbPath: string): { surface: "discord" | "teams"; scopeId: string }[] {
  return openDb(dbPath).prepare(
    "SELECT surface, scope_id AS scopeId FROM chatops_admins UNION SELECT surface, scope_id FROM chatops_channel_projects ORDER BY 1, 2",
  ).all() as unknown as { surface: "discord" | "teams"; scopeId: string }[];
}
