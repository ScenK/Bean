// Images an agent CLI generated (codex/agy, #1405): the core sends absolute paths only; the renderer
// loads each through chatPreviewFile (local or remote core). Saved history keeps the paths twice:
// `agentImages` (what this shell reads back) and link lines appended to the saved text/display (what
// an older shell and thread search see). Never data URLs. In memory the text is the agent's own.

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

const linkSuffix = (text: string, paths: readonly string[]): string => `${text ? "\n\n" : ""}${imageFileLinks(paths)}`;

/** A reply's text as saved: `paths`' link lines appended (after the caps, so they're never cut). */
export const withImageLinks = (text: string, paths: readonly string[] | undefined): string =>
  paths?.length ? text + linkSuffix(text, paths) : text;

/** withImageLinks undone: removes exactly the suffix those `paths` produce, nothing else — so an
 * agent's own links stay, and a restored reply's text is the agent's own again. */
export function withoutImageLinks(text: string, paths: readonly string[] | undefined): string {
  if (!paths?.length) return text;
  const links = imageFileLinks(paths);
  if (text === links) return "";
  return text.endsWith(`\n\n${links}`) ? text.slice(0, -(links.length + 2)) : text;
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
