// Images an agent CLI generated during one live turn or delegate run (#1406). Neither CLI reports
// them in its event stream: codex writes them to `<CODEX_HOME>/generated_images/<thread_id>/`, agy
// links them (`file:` URLs) in its final reply from `~/.gemini/antigravity-cli/brain/<id>/`.
// Synchronous on purpose: the turn engine stays busy until collection ends, so no queued send()
// can start a turn that writes more files in between. Never throws — [] on any error.

import * as nodeFs from "node:fs";
import { homedir as osHomedir } from "node:os";
import { extname, join, sep } from "node:path";
import type { CliName } from "./launcher.js";
import { isCodexSessionId } from "./delegate-runs.js";
import { spawnEnv } from "./spawn-env.js";

export const AGENT_IMAGE_MAX_BYTES = 8 * 1024 * 1024;
export const AGENT_IMAGE_MAX_COUNT = 4;
const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp"]);
// A link starts the text or follows whitespace or a markdown/HTML delimiter (never mid-URL, as in
// `https://x/file:///…`) and ends at one; capped so the scan stays linear.
const FILE_URL = /(?<![^\s<>()[\]"'`])file:[^\s<>()[\]"'`]{1,4096}/gi;
const TRAILING_PUNCT = ".,;:!?";
const MAX_LINKS = 32;
// A decoded path with a control char (NUL, newline, DEL) is never a real link.
const CONTROL = /[\u0000-\u001f\u007f]/;

export interface AgentImagesRequest {
  cli: CliName;
  /** The CLI's own session id (codex thread / agy conversation); a non-UUID yields []. */
  sessionId?: string;
  /** The agent's raw final reply (agy links its images there). */
  reply?: string;
  /** codex: keep files modified at or after this (epoch ms) — the spawn attempt's start. */
  sinceMs: number;
  /** The spawn env (CODEX_HOME); defaults to spawnEnv(). */
  env?: NodeJS.ProcessEnv;
}

export interface AgentImagesDeps {
  fs?: Pick<typeof nodeFs, "readdirSync" | "realpathSync" | "statSync">;
  homedir?: () => string;
}

const inside = (root: string, p: string): boolean => p.startsWith(root.endsWith(sep) ? root : root + sep);

/** Local absolute paths from `file:` URLs in `reply`: `file:///p`, `file://localhost/p`, `file:/p`.
 * A remote authority, malformed %-encoding or a control character drops that link. */
export function fileLinkPaths(reply: string): string[] {
  const out: string[] = [];
  let examined = 0;
  for (const m of reply.matchAll(FILE_URL)) {
    if (++examined > MAX_LINKS) break; // rejected links count too, so the work stays bounded
    let end = m[0].length;
    while (end > 0 && TRAILING_PUNCT.includes(m[0][end - 1]!)) end--;
    let rest = m[0].slice("file:".length, end);
    if (rest.startsWith("//")) {
      const slash = rest.indexOf("/", 2);
      if (slash === -1) continue;
      const authority = rest.slice(2, slash).toLowerCase();
      if (authority !== "" && authority !== "localhost") continue;
      rest = rest.slice(slash);
    }
    if (!rest.startsWith("/")) continue;
    rest = rest.replace(/[?#].*$/, "");
    let path: string;
    try {
      path = decodeURIComponent(rest);
    } catch {
      continue;
    }
    if (CONTROL.test(path)) continue;
    out.push(path);
  }
  return out;
}

export function agentImages(req: AgentImagesRequest, deps: AgentImagesDeps = {}): string[] {
  if (req.cli !== "codex" && req.cli !== "agy") return [];
  const fs = deps.fs ?? nodeFs;
  try {
    if (!req.sessionId || !isCodexSessionId(req.sessionId)) return [];
    const home = (deps.homedir ?? osHomedir)();
    const codexHome = (req.env ?? spawnEnv()).CODEX_HOME;
    const root = fs.realpathSync(
      req.cli === "codex" ? (codexHome?.startsWith("/") ? codexHome : join(home, ".codex")) : join(home, ".gemini", "antigravity-cli"),
    );
    const expected = join(root, req.cli === "codex" ? "generated_images" : "brain", req.sessionId);
    const sessionDir = fs.realpathSync(expected);
    // Exactly the expected dir: a symlink to anywhere else (another session too) is refused.
    if (sessionDir !== expected) return [];
    const candidates = req.cli === "codex"
      ? fs.readdirSync(sessionDir).map((name) => join(sessionDir, name))
      : fileLinkPaths(req.reply ?? "");

    const seen = new Set<string>();
    const found: { path: string; mtimeMs: number }[] = [];
    for (const candidate of candidates) {
      try {
        const real = fs.realpathSync(candidate);
        if (seen.has(real) || !inside(sessionDir, real) || !IMAGE_EXTS.has(extname(real).toLowerCase())) continue;
        const st = fs.statSync(real);
        if (!st.isFile() || st.size > AGENT_IMAGE_MAX_BYTES) continue;
        if (req.cli === "codex" && st.mtimeMs < req.sinceMs) continue;
        seen.add(real);
        found.push({ path: real, mtimeMs: st.mtimeMs });
      } catch {
        // gone, unreadable or a dangling link: skip just this one
      }
    }
    // codex's directory order is arbitrary: oldest first, like the order the agent made them.
    if (req.cli === "codex") found.sort((a, b) => a.mtimeMs - b.mtimeMs || a.path.localeCompare(b.path));
    return found.slice(0, AGENT_IMAGE_MAX_COUNT).map((f) => f.path);
  } catch {
    return [];
  }
}
