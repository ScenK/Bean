// Images an agent CLI generated (codex/agy, #1405): the core sends absolute paths only; the renderer
// loads each through chatPreviewFile (local or remote core). Saved history keeps the paths as their
// own field (never data URLs, never spliced into the reply text) and shows them as file links.

export interface LoadedImage { path: string; dataUrl: string }

/** `file:///…` for an absolute POSIX path, every segment percent-encoded — spaces, `#`, `%`,
 * parentheses and brackets included, so the URL survives Markdown and chat-file-preview's `#` strip. */
export function imageFileUrl(path: string): string {
  const enc = (seg: string): string => encodeURIComponent(seg).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `file://${path.split("/").map(enc).join("/")}`;
}

/** One `[name](file:///…)` Markdown line per path — what a reply shows for an image that isn't
 * loaded (failed, missing, too large, or a restored chat). */
export function imageFileLinks(paths: readonly string[]): string {
  return paths.map((p) => `[${(p.split("/").pop() || p).replace(/[\\[\]*_`]/g, "\\$&")}](${imageFileUrl(p)})`).join("\n");
}

/** Saved `agentImages`, validated on restore: absolute paths only, at most 4 (the core's own cap). */
export function validAgentImages(v: unknown): { agentImages?: string[] } {
  if (!Array.isArray(v)) return {};
  const paths = v.filter((p): p is string => typeof p === "string" && p.startsWith("/") && p.length <= 4096 && !/\p{Cc}/u.test(p)).slice(0, 4);
  return paths.length ? { agentImages: paths } : {};
}

/** Loads `paths` one at a time through chatPreviewFile; `onImage` gets each that came back as an
 * image. A failed, missing or too-large one is skipped — the reply keeps showing its file link. */
export async function loadAgentImages(paths: readonly string[], mountId: string, onImage: (img: LoadedImage) => void): Promise<void> {
  for (const path of paths) {
    try {
      const res = await window.bean.chatPreviewFile(imageFileUrl(path), mountId);
      if (res.kind === "image") onImage({ path, dataUrl: res.dataUrl });
    } catch { /* stays a link */ }
  }
}
