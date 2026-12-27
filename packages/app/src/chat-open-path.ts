import { basename, extname } from "node:path";
import { CHAT_PATH_LIMIT, parseChatFileRef } from "@bean/host";

// Cmd+click on a path printed in the chat (#779), or a click on a local link in a Dashboard report (#1771). The text is untrusted model/CLI output, so every
// check lives here in main; the renderer only sends the raw token. See .memory/safety-chat-open-path.md.

export const PATH_LIMIT = CHAT_PATH_LIMIT;

/** The absolute path a Cmd+clicked token names, or undefined (refused). `project` = main's own
 * record of the chat's live-session project; without it only absolute, `~/` and local `file:///` paths resolve. */
export function chatPathTarget(raw: unknown, project: string | undefined, home: string): string | undefined {
  return parseChatFileRef(raw, project, home)?.path;
}

export type OpenAction = "finder" | "reveal" | "editor" | "default";

const TERMINALS = new Set(["terminal", "iterm", "iterm2"]);
const appName = (app: string): string => basename(app.trim()).replace(/\.app$/i, "").toLowerCase();

// The only types that open in their default app (the owner's call, #1771): never add one that can run code outside a browser.
const DEFAULT_APP_EXTS = new Set([".html", ".mp4", ".mov", ".webm"]);

/** What a click on an existing path does. A directory with an extension (`.app`, `.xcodeproj`, …)
 * is only revealed, so a click never launches a bundle; a terminal "editor" would run a script.
 * `inEditor`: the preview's Open in Editor, which skips the default-app types. */
export function chooseOpen(kind: "dir" | "file" | "other", absPath: string, editorApp: string, terminalApp: string, inEditor = false): OpenAction {
  if (kind === "dir") return extname(basename(absPath)) ? "reveal" : "finder";
  if (kind !== "file") return "reveal";
  if (!inEditor && DEFAULT_APP_EXTS.has(extname(absPath).toLowerCase())) return "default";
  const editor = appName(editorApp);
  if (!editor || TERMINALS.has(editor) || (terminalApp.trim() && editor === appName(terminalApp))) return "reveal";
  return "editor";
}

export interface OpenPathDeps {
  /** Resolves every symlink: dispatch decides on the real target, so an extensionless link to a
   * `.app` is revealed like the bundle itself, never opened. */
  realpath: (p: string) => Promise<string>;
  stat: (p: string) => Promise<{ isDirectory(): boolean; isFile(): boolean }>;
  editorApp: string;
  terminalApp: string;
  /** Finder, into the directory. */
  openDir: (p: string) => Promise<unknown>;
  /** The file's default app — rejects when it fails. */
  openDefault: (p: string) => Promise<unknown>;
  reveal: (p: string) => void;
  /** `open -a <editorApp> <path>` — rejects when the launch fails. */
  openInEditor: (app: string, p: string) => Promise<unknown>;
}

/** Opens a validated absolute path; a missing one is a no-op. Never throws. */
export async function openChatPath(path: string, deps: OpenPathDeps, inEditor = false): Promise<OpenAction | undefined> {
  let kind: "dir" | "file" | "other";
  let absPath: string;
  try {
    absPath = await deps.realpath(path);
    const st = await deps.stat(absPath);
    kind = st.isDirectory() ? "dir" : st.isFile() ? "file" : "other";
  } catch {
    return undefined;
  }
  const action = chooseOpen(kind, absPath, deps.editorApp, deps.terminalApp, inEditor);
  try {
    if (action === "finder") await deps.openDir(absPath);
    else if (action === "default") await deps.openDefault(absPath);
    else if (action === "editor") await deps.openInEditor(deps.editorApp.trim(), absPath);
    else deps.reveal(absPath);
    return action;
  } catch {
    // A failed launch falls back to a reveal, never to another app.
    deps.reveal(absPath);
    return "reveal";
  }
}
