import { open, realpath, stat } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const CHAT_PATH_LIMIT = 4096;
export const MAX_TEXT_PREVIEW_BYTES = 512 * 1024;
export const MAX_IMAGE_PREVIEW_BYTES = 8 * 1024 * 1024;

const SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const LOCAL_FILE_URL = /^file:\/\/(?:localhost)?\//i;
const HASH_LINES = /#L(\d+)(?:-L?(\d+))?$/i;
const COLON_LINE = /:(\d+)(?:-(\d+)|:\d+)?$/; // :line, :start-end, :line:col

const IMAGE_MIMES: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
};

export interface ChatFileLineRange {
  start: number;
  end: number;
}

export interface ChatFileRef {
  path: string;
  lineRange?: ChatFileLineRange;
}

export type ChatFilePreview =
  | {
      kind: "text";
      path: string;
      name: string;
      ext: string;
      size: number;
      content: string;
      truncated: boolean;
      lineRange?: ChatFileLineRange;
    }
  | {
      kind: "image";
      path: string;
      name: string;
      ext: string;
      size: number;
      dataUrl: string;
    }
  | {
      kind: "binary";
      path: string;
      name: string;
      ext: string;
      size: number;
      reason: "binary" | "too-large" | "dir" | "other";
    }
  | {
      kind: "error";
      path?: string;
      name?: string;
      message: string;
    };

function parseLineRange(startRaw: string, endRaw?: string): ChatFileLineRange | undefined {
  const start = Number.parseInt(startRaw, 10);
  if (!Number.isFinite(start) || start < 1) return undefined;
  if (!endRaw) return { start, end: start };
  const end = Number.parseInt(endRaw, 10);
  if (!Number.isFinite(end) || end < 1) return { start, end: start };
  return end >= start ? { start, end } : { start: end, end: start };
}

/** Resolves a path or local `file:///` link from chat output, plus any `#L10-L20` or `:10[:col]` range.
 * Refuses non-local `file://host/...` URLs, all other URI schemes, `~user`, control chars, oversize
 * input, and relative paths when the chat has no live-session project. */
export function parseChatFileRef(raw: unknown, project: string | undefined, home: string): ChatFileRef | undefined {
  if (typeof raw !== "string" || raw.length > CHAT_PATH_LIMIT || /\p{Cc}/u.test(raw)) return undefined;
  let p = raw.trim();
  if (!p) return undefined;

  let lineRange: ChatFileLineRange | undefined;
  const hashMatch = HASH_LINES.exec(p);
  if (hashMatch) {
    lineRange = parseLineRange(hashMatch[1]!, hashMatch[2]);
    p = p.slice(0, hashMatch.index);
  } else {
    // Strip any non-line `#fragment` only on `file://` URLs (real filenames can contain `#`).
    if (/^file:/i.test(p)) {
      const hashIdx = p.indexOf("#");
      if (hashIdx >= 0) p = p.slice(0, hashIdx);
    }
    const colonMatch = COLON_LINE.exec(p);
    if (colonMatch) {
      lineRange = parseLineRange(colonMatch[1]!, colonMatch[2]);
      p = p.slice(0, colonMatch.index);
    }
  }
  if (!p) return undefined;

  let resolved: string;
  if (/^file:/i.test(p)) {
    if (!LOCAL_FILE_URL.test(p)) return undefined;
    try {
      const u = new URL(p);
      if (u.hostname && u.hostname.toLowerCase() !== "localhost") return undefined;
      resolved = resolve(fileURLToPath(u));
    } catch {
      return undefined;
    }
    if (/\p{Cc}/u.test(resolved)) return undefined;
  } else if (SCHEME.test(p)) {
    return undefined;
  } else if (p === "~" || p.startsWith("~/")) {
    resolved = resolve(join(home, p.slice(1)));
  } else if (p.startsWith("~")) {
    return undefined;
  } else if (isAbsolute(p)) {
    resolved = resolve(p);
  } else if (project) {
    resolved = resolve(project, p);
  } else {
    return undefined;
  }

  return lineRange ? { path: resolved, lineRange } : { path: resolved };
}

export interface PreviewFileOptions {
  /** Paths that must never be previewed (e.g. Bean's config.json / bot configs holding API keys/tokens), nor their `<path>.….tmp`. */
  secretPaths?: readonly string[];
}

async function isSecretPath(absPath: string, secretPaths: readonly string[]): Promise<boolean> {
  // A missing one (or its folder) resolves to nothing, which is fine.
  const real = (p: string): Promise<string | undefined> => realpath(p).catch(() => undefined);
  for (const s of secretPaths) {
    const resolved = resolve(s);
    const folder = await real(dirname(resolved));
    for (const p of [resolved, await real(resolved), folder && join(folder, basename(resolved))]) {
      // The file, or one being written beside it to take its place.
      if (p && (absPath === p || (absPath.startsWith(`${p}.`) && absPath.endsWith(".tmp")))) return true;
    }
  }
  return false;
}

/** Reads a validated local file for the chat preview dialog. Never throws. */
export async function readChatFilePreview(
  raw: unknown,
  project: string | undefined,
  home: string,
  opts?: PreviewFileOptions,
): Promise<ChatFilePreview> {
  const ref = parseChatFileRef(raw, project, home);
  if (!ref) return { kind: "error", message: "Invalid file path." };

  const fallbackName = basename(ref.path) || ref.path;
  let absPath: string;
  let st: Awaited<ReturnType<typeof stat>>;
  try {
    absPath = await realpath(ref.path);
    st = await stat(absPath);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    const message = code === "ENOENT" ? "File not found." : code === "EACCES" ? "Permission denied." : "Couldn't read file.";
    return { kind: "error", path: ref.path, name: fallbackName, message };
  }

  const name = basename(absPath) || absPath;
  const ext = extname(name).toLowerCase();

  if (opts?.secretPaths?.length && await isSecretPath(absPath, opts.secretPaths)) {
    return { kind: "error", path: absPath, name, message: "Config files can't be previewed." };
  }

  if (st.isDirectory()) return { kind: "binary", path: absPath, name, ext, size: 0, reason: "dir" };
  if (!st.isFile()) return { kind: "binary", path: absPath, name, ext, size: 0, reason: "other" };

  const imageMime = IMAGE_MIMES[ext];
  if (imageMime) {
    if (st.size > MAX_IMAGE_PREVIEW_BYTES) {
      return { kind: "binary", path: absPath, name, ext, size: st.size, reason: "too-large" };
    }
    try {
      const fh = await open(absPath, "r");
      try {
        const buf = Buffer.alloc(st.size);
        let offset = 0;
        while (offset < st.size) {
          const { bytesRead } = await fh.read(buf, offset, st.size - offset, offset);
          if (bytesRead === 0) break;
          offset += bytesRead;
        }
        return {
          kind: "image",
          path: absPath,
          name,
          ext,
          size: st.size,
          dataUrl: `data:${imageMime};base64,${buf.subarray(0, offset).toString("base64")}`,
        };
      } finally {
        await fh.close();
      }
    } catch {
      return { kind: "error", path: absPath, name, message: "Couldn't read image." };
    }
  }

  const toRead = Math.min(st.size, MAX_TEXT_PREVIEW_BYTES);
  try {
    const fh = await open(absPath, "r");
    let buf: Buffer;
    let totalRead = 0;
    try {
      buf = Buffer.alloc(toRead);
      while (totalRead < toRead) {
        const { bytesRead } = await fh.read(buf, totalRead, toRead - totalRead, totalRead);
        if (bytesRead === 0) break;
        totalRead += bytesRead;
      }
    } finally {
      await fh.close();
    }
    const slice = buf.subarray(0, totalRead);
    const probeLen = Math.min(slice.length, 8192);
    if (slice.subarray(0, probeLen).includes(0)) {
      return { kind: "binary", path: absPath, name, ext, size: st.size, reason: "binary" };
    }
    const truncated = st.size > MAX_TEXT_PREVIEW_BYTES;
    let content = slice.toString("utf8");
    if (truncated && content.endsWith("\uFFFD")) content = content.slice(0, -1);
    return {
      kind: "text",
      path: absPath,
      name,
      ext,
      size: st.size,
      content,
      truncated,
      ...(ref.lineRange ? { lineRange: ref.lineRange } : {}),
    };
  } catch {
    return { kind: "error", path: absPath, name, message: "Couldn't read file." };
  }
}
