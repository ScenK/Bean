// Images an agent CLI generated (codex/agy, #1405): the core sends absolute paths only; the renderer
// loads each through chatPreviewFile (local or remote core) and saved history keeps them as links.

export interface LoadedImage { path: string; dataUrl: string }

/** `file:///…` for an absolute POSIX path, every segment percent-encoded — spaces, `#`, `%`,
 * parentheses and brackets included, so the URL survives Markdown and chat-file-preview's `#` strip. */
export function imageFileUrl(path: string): string {
  const enc = (seg: string): string => encodeURIComponent(seg).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `file://${path.split("/").map(enc).join("/")}`;
}

/** One `[name](file:///…)` Markdown line per path — what a reply shows when a preview didn't load,
 * and what saved history keeps instead of the image bytes. */
export function imageFileLinks(paths: readonly string[]): string {
  return paths.map((p) => `[${(p.split("/").pop() || p).replace(/[\\[\]*_`]/g, "\\$&")}](${imageFileUrl(p)})`).join("\n");
}

// The block withImageLinks appends to a saved reply: only image links, so an
// agent's own trailing link to another kind of file stays.
const LINK = String.raw`\[(?:[^\]\\\n]|\\.)*\]\(file:\/\/\/[^\s()]*\.(?:png|jpe?g|webp)\)`;
const TRAILING_LINKS = new RegExp(String.raw`(?:^|\n\n)${LINK}(?:\n${LINK})*$`, "i");

/** `text` with a saved reply's appended image-link block removed (model-facing history). */
export const withoutImageLinks = (text: string): string => text.replace(TRAILING_LINKS, "");

/** A saved reply's `text`/`display` with the image links appended (after the caps, so they're never cut). */
export const withImageLinks = (text: string, paths: readonly string[] | undefined): string =>
  paths?.length ? `${text ? `${text}\n\n` : ""}${imageFileLinks(paths)}` : text;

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
