// Images an agent CLI generated (codex/agy, #1405): the core sends absolute paths only; the renderer
// loads each through chatPreviewFile (local or remote core). Saved history keeps the paths twice:
// `agentImages` (what this shell reads back) and link lines appended to the saved text/display (what
// an older shell and thread search see). Never data URLs. In memory the text is the agent's own.

import { imageFileUrl } from "@bean/core/agent-image-links";

export { imageFileLinks, imageFileUrl, withImageLinks, withoutImageLinks } from "@bean/core/agent-image-links";

export interface LoadedImage { path: string; dataUrl: string }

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
