import { chmodSync, mkdirSync } from "node:fs";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CLI_NAMES } from "./launcher.js";
import type { CliName } from "./launcher.js";
import { PROACTIVITY_LEVELS, type BeanConfig, type Proactivity } from "./types.js";

export function beanDir(): string {
  return join(homedir(), ".bean");
}
// ~/.bean holds the OpenAI key and every private memory, and macOS accounts share the `staff`
// group, so the directory itself must be owner-only (see .memory/safety-bean-dir-private.md).
// chmod after mkdir: mkdir's mode is masked by umask and ignored for an existing directory.
export function ensurePrivateBeanDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
}
// The repo-shipped counterpart to beanDir(): built-in skills/persona that ~/.bean extends.
// This file compiles flat to packages/core/{src,dist}/config.{ts,js} (rootDir: src, outDir:
// dist, no subfolders), so three directories up from here reaches the repo root identically
// whether running from source (vitest) or the built dist/ output.
export function projectBeanDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return join(here, "..", "..", "..", ".bean");
}
export function skillsDir(dir: string): string { return join(dir, "skills"); }
export function projectsFile(dir: string): string { return join(dir, "projects.json"); }
export function configFile(dir: string): string { return join(dir, "config.json"); }
export function clisFile(dir: string): string { return join(dir, "clis.json"); }
export function personaFile(dir: string): string { return join(dir, "persona.json"); }
export function memoryFile(dir: string): string { return join(dir, "memory.json"); }
// SQLite store for memories/notes/chatops history (replaces memory.json + notes/*.md as of
// the FTS5 migration — see .memory/project-bean-memory.md). One shared file: SQLite's own
// WAL locking is the cross-process write serialization the old flat-file stores never had.
export function dbFile(dir: string): string { return join(dir, "bean.db"); }
export function remindersFile(dir: string): string { return join(dir, "reminders.json"); }
export function notesDir(dir: string): string { return join(dir, "notes"); }
export function routinesDir(dir: string): string { return join(dir, "routines"); }
export function routineStateFile(dir: string): string { return join(dir, "routines", ".state.json"); }
export function outboxDir(dir: string): string { return join(dir, "outbox"); }
// Per-run files commands report through (BEAN_BOARD_OUT, BEAN_WORK_OUT, BEAN_DELIVER_DIR); swept when the scheduler starts.
export function boardOutDir(dir: string): string { return join(dir, "tmp", "board-out"); }
// The files works keep (work-files.ts), 0700; one without a row in bean.db is removed at start.
export function workFilesDir(dir: string): string { return join(dir, "work"); }
export function runsDir(dir: string): string { return join(dir, "runs"); }
export function modelMemoryFile(dir: string): string { return join(dir, "model-memory.json"); }
// The Discord/Teams bots the user switched on — the host restarts them at boot (#805).
export function chatopsEnabledFile(dir: string): string { return join(dir, "chatops-enabled.json"); }
// A "no project" run's working directory (2a) — the launched CLI's cwd when no real project
// was picked. Bean never seeds it (no git clone/page fetch): if the user typed an optional
// URL, it's folded into the composed prompt instead, and the launched agent (opencode/claude/codex,
// a full coding agent with its own shell/git access) fetches or clones it itself if needed.
export function scratchDir(dir: string): string { return join(dir, "workspace"); }
// The describe-it builder's working dirs, one mkdtemp per build (#1535) — apart from Scratch, so its boot sweep
// never reaches a project-less run's files.
export function buildsDir(dir: string): string { return join(dir, "builds"); }
// generate_image output lands here as timestamped PNGs; no cleanup policy (add one if it matters).
export function imagesDir(dir: string): string { return join(dir, "images"); }
// Avatar recovery evidence (#757): one line per renderer/window event and Bring Bean Back click.
// bean-core's attach socket (#809): a unix socket inside the private data directory, never a TCP port.
export function coreSocketFile(dir: string): string { return join(dir, "core.sock"); }
// Phone push (#1978): the owner's own Apple key, written by hand, and the phones that asked to be told. Both 0600.
export function apnsFile(dir: string): string { return join(dir, "apns.json"); }
export function phonesFile(dir: string): string { return join(dir, "phones.json"); }
export function avatarLogFile(dir: string): string { return join(dir, "logs", "avatar.log"); }

export async function loadConfig(file: string, beanDirPath: string): Promise<BeanConfig> {
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch {
    throw new Error(`Bean config missing: ${file}`);
  }
  let parsed: Partial<BeanConfig>;
  try {
    parsed = JSON.parse(raw) as Partial<BeanConfig>;
  } catch {
    throw new Error(`Bean config invalid: ${file}`);
  }
  return {
    openaiApiKey: parsed.openaiApiKey ?? "",
    model: parsed.model ?? "gpt-4o-mini",
    terminalApp: parsed.terminalApp ?? "",
    editorApp: parsed.editorApp ?? "",
    delegateCli: parsed.delegateCli ?? "",
    systemControls: parsed.systemControls ?? false,
    imageModel: parsed.imageModel ?? "gpt-image-2",
    gitName: parsed.gitName ?? "",
    gitEmail: parsed.gitEmail ?? "",
    disabledClis: Array.isArray(parsed.disabledClis)
      ? parsed.disabledClis.filter((c): c is CliName => (CLI_NAMES as readonly string[]).includes(c as string))
      : [],
    webSearch: parsed.webSearch ?? false,
    autoMemory: parsed.autoMemory ?? true,
    ...(typeof parsed.briefModel === "string" && parsed.briefModel.trim() ? { briefModel: parsed.briefModel.trim() } : {}),
    proactivity: PROACTIVITY_LEVELS.find((l) => l === parsed.proactivity) ?? "medium",
    beanDir: beanDirPath,
  };
}

export async function saveConfig(
  file: string,
  config: { openaiApiKey: string; model: string; terminalApp?: string; editorApp?: string; delegateCli?: string; systemControls?: boolean; imageModel?: string; gitName?: string; gitEmail?: string; disabledClis?: string[]; webSearch?: boolean; autoMemory?: boolean; briefModel?: string; proactivity?: Proactivity },
): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  // Settings has no toggle for some fields (e.g. imageModel), so a desktop
  // Settings save omits them. Preserve any optional field a caller does not know about; only
  // a brand-new file falls back to defaults. (Current Settings does send
  // disabledClis, while older callers and first-launch bootstrap may omit it.)
  let existing: Partial<BeanConfig> = {};
  try {
    existing = JSON.parse(await readFile(file, "utf8")) as Partial<BeanConfig>;
  } catch {
    // No existing file yet, or it's invalid — nothing to preserve.
  }
  const out = {
    openaiApiKey: config.openaiApiKey, model: config.model,
    terminalApp: config.terminalApp ?? "", editorApp: config.editorApp ?? "", delegateCli: config.delegateCli ?? "",
    systemControls: config.systemControls ?? false,
    imageModel: config.imageModel ?? existing.imageModel ?? "gpt-image-2",
    gitName: config.gitName ?? existing.gitName ?? "",
    gitEmail: config.gitEmail ?? existing.gitEmail ?? "",
    disabledClis: config.disabledClis ?? existing.disabledClis ?? [],
    webSearch: config.webSearch ?? existing.webSearch ?? false,
    autoMemory: config.autoMemory ?? existing.autoMemory ?? true,
    briefModel: config.briefModel ?? existing.briefModel, // absent stays absent (JSON drops undefined)
    proactivity: config.proactivity ?? existing.proactivity, // absent = loadConfig's default
  };
  await writeFile(file, JSON.stringify(out, null, 2) + "\n", "utf8");
}
