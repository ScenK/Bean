import { useState } from "preact/hooks";
import { Markdown } from "../../shared/Markdown.js";
import { imageFileLinks, type LoadedImage } from "./agent-images.js";

/** A reply's or delegate card's image thumbnails, then a clickable file link for each agent image
 * not shown — failed, missing, too large, undecodable, or a restored chat (#1407, #1408). */
export function ImageRow({ images, agentImages, onPreview }: {
  images?: readonly LoadedImage[];
  agentImages?: readonly string[];
  onPreview: (img: LoadedImage) => void;
}) {
  // Agent thumbnails Chromium couldn't decode: shown as their file link instead.
  const [broken, setBroken] = useState<ReadonlySet<string>>(() => new Set());
  const shown = images?.filter((img) => !broken.has(img.path)) ?? [];
  const unloaded = agentImages?.filter((p) => !shown.some((img) => img.path === p));
  return (
    <>
      {shown.map((img) => (
        <button type="button" class="bean-chat-thumb" title="Preview" onClick={() => onPreview(img)}>
          {/* Only an agent image has a link to fall back to; Bean's own keeps its button. */}
          <img src={img.dataUrl} alt="generated image"
            onError={agentImages?.includes(img.path) ? () => setBroken((b) => new Set(b).add(img.path)) : undefined} />
        </button>
      ))}
      {unloaded?.length ? <div class="bean-agent-image-links"><Markdown text={imageFileLinks(unloaded)} /></div> : null}
    </>
  );
}
