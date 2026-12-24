import { execFile } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { readFile } from "node:fs/promises";
import { delimiter, join, resolve as resolvePath } from "node:path";
import { loadChatopsOwners } from "./chatops/catalog.js";
import { safeFetch } from "./safe-fetch.js";
import { withBoardOut } from "./signal-writes.js";
import { spawnEnv } from "./spawn-env.js";
import type { HomeDms } from "./sprout-trigger.js";
import type { WatchPollDeps } from "./watch.js";

const FETCH_TIMEOUT_MS = 15_000;
const FETCH_MAX_BYTES = 5 * 1024 * 1024;
const COMMAND_TIMEOUT_MS = 60_000;
const COMMAND_MAX_BUFFER = 1024 * 1024;

export async function fetchText(url: string): Promise<string> {
  const res = await safeFetch(url, { timeoutMs: FETCH_TIMEOUT_MS, maxBytes: FETCH_MAX_BYTES });
  // A consent/login wall answers 200 after a redirect — name where we ended up so the status
  // line says "→ consent.youtube.com" instead of a bare parse failure.
  const landed = new URL(res.url).host !== new URL(url).host ? ` → ${new URL(res.url).host}` : "";
  if (!res.ok) throw new Error(`feed returned HTTP ${res.status}${landed}`);
  if (landed && !/<(rss|feed)[\s>]/i.test(res.body.slice(0, 2000))) throw new Error(`feed redirected${landed}`);
  return res.body;
}

/** `/bin/sh -c` with the resolved login-shell PATH (same shape as resolvedPathSpawnFn), so a
 * Finder-launched Bean still finds `gh`/`acli`. Known limit: on timeout only the shell gets
 * SIGTERM — pipeline children may linger. Every run gets a `BEAN_BOARD_OUT` file under `dir` (~/.bean). */
export function execWatchCommand(resolvedPath: string, dir: string): WatchPollDeps["exec"] {
  const run = (command: string, boardFile: string): Promise<string> => new Promise((resolve, reject) => {
    execFile("/bin/sh", ["-c", command], {
      timeout: COMMAND_TIMEOUT_MS, maxBuffer: COMMAND_MAX_BUFFER, env: spawnEnv({ PATH: resolvedPath, BEAN_BOARD_OUT: boardFile }),
    }, (err, stdout, stderr) => {
      if (!err) { resolve(stdout); return; }
      const e = err as NodeJS.ErrnoException & { code?: number | string; killed?: boolean };
      const why = e.killed ? "timed out after 60s" : typeof e.code === "number" ? `exit ${e.code}` : String(e.code ?? e.message);
      const detail = (stderr || stdout || "").trim().split("\n").slice(-3).join(" ").slice(0, 300);
      reject(new Error(detail ? `${detail} (${why})` : why));
    });
  });
  return async (command, onWrites) => {
    const { result, writes } = await withBoardOut(resolvePath(dir), (file) => run(command, file));
    onWrites?.(writes);
    return result;
  };
}

/** Read-only CLIs worth telling the brief model about. */
const KNOWN_TOOLS = ["gh", "glab", "acli", "jira", "az", "jq", "curl", "yt-dlp", "python3", "node"];

export function detectTools(pathEnv: string): string[] {
  const dirs = pathEnv.split(delimiter).filter(Boolean);
  return KNOWN_TOOLS.filter((t) => dirs.some((d) => {
    try { accessSync(join(d, t), constants.X_OK); return true; } catch { return false; }
  }));
}

const readJson = async (file: string): Promise<unknown> => {
  try { return JSON.parse(await readFile(file, "utf8")); } catch { return undefined; }
};

type DmRef = {
  conversation?: { conversationType?: string };
  user?: { id?: string; aadObjectId?: string };
  bot?: { id?: string; isTargeted?: unknown };
};

/** Teams outbox DM targets: the owner's personal conversations only — never a coworker's who once
 * DMed the bot. A ref stored from a targeted activity (a `/` picker pick in a shared chat, stored
 * as `personal`) is not the owner's DM; a real 1:1 is never targeted. No owner = no targets. */
export function ownerDmRefs<R extends DmRef>(refs: Record<string, R>, ownerId: string | undefined): R[] {
  if (!ownerId) return [];
  return Object.values(refs).filter((r) => r?.conversation?.conversationType === "personal" &&
    r.bot?.isTargeted !== true && (r.user?.id === ownerId || r.user?.aadObjectId === ownerId));
}

/** Counts only: DMs go to the configured owner alone (0 = none set / owner's chat unknown). The
 * owner is resolved like the bots do (`loadChatopsOwners`: a pre-roles Discord config's single
 * `allowedUserIds` entry is the owner). */
export async function sinkRecipients(dir: string): Promise<{ discord?: number; teams?: number }> {
  const owners = await loadChatopsOwners(dir);
  const owner = (surface: "discord" | "teams"): string | undefined => owners.find((o) => o.surface === surface)?.ownerId;
  const discord = await readJson(join(dir, "discord.json"));
  const teamsOwner = owner("teams");
  const teams = (await readJson(join(dir, "teams-conversations.json"))) as Record<string, DmRef> | undefined;
  return {
    ...(discord && typeof discord === "object" ? { discord: owner("discord") ? 1 : 0 } : {}),
    ...(teams && typeof teams === "object" ? { teams: ownerDmRefs(teams, teamsOwner).length } : {}),
  };
}

/** The owner DMs Bean's Home posts are copied to (#1184): every one `sinkRecipients` can reach. */
export async function reachableHomeDms(dir: string): Promise<HomeDms> {
  const r = await sinkRecipients(dir);
  return { discord: (r.discord ?? 0) > 0, teams: (r.teams ?? 0) > 0 };
}
