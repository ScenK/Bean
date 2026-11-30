import { useMemo } from "preact/hooks";
import { marked } from "marked";
import DOMPurify from "dompurify";

// Only images Bean itself resolved into an inline raster data: URL may render. Any other
// <img> (remote http(s), local path) would be fetched just by displaying it — a tracking /
// exfiltration beacon a fetched page or search result can plant via model output (#183).
// It becomes its alt text plus, for http(s), a plain link the user can open on purpose.
const INLINE_IMAGE = /^data:image\/(png|jpeg|webp)[;,]/i;
const LOCAL_FILE_URI = /^file:\/\/(?:localhost)?\//i;
// isSupported is false only without a DOM (node-env tests importing ChatWindow); every renderer has one.
if (DOMPurify.isSupported) DOMPurify.addHook("afterSanitizeAttributes", (node) => {
  if (node.nodeName !== "IMG") {
    // <video>/<audio>/<source>/<input type=image> fetch their src on display too.
    if (node instanceof Element) {
      node.removeAttribute("src");
      const href = node.getAttribute("href");
      if (href && /^file:/i.test(href) && (node.nodeName !== "A" || !LOCAL_FILE_URI.test(href))) {
        node.removeAttribute("href");
      }
    }
    return;
  }
  const img = node as HTMLImageElement;
  const src = img.getAttribute("src") ?? "";
  if (INLINE_IMAGE.test(src)) return;
  const label = img.getAttribute("alt") || src || "image";
  let replacement: Node = document.createTextNode(label);
  if (/^https?:\/\//i.test(src)) {
    const a = document.createElement("a");
    a.setAttribute("href", src);
    a.textContent = label;
    replacement = a;
  }
  img.replaceWith(replacement);
});

// Real markdown (marked) sanitized with DOMPurify — model output is untrusted input to an
// Electron renderer, so raw HTML never lands in the DOM unsanitized. The config closes the
// other auto-fetch channels besides <img src>: CSS url()s (style), srcset, video posters, and
// SVG <image>/<use> (html-only profile).
const PURIFY = {
  USE_PROFILES: { html: true },
  FORBID_TAGS: ["style"],
  FORBID_ATTR: ["style", "srcset", "sizes", "poster", "background"],
  // Same as DOMPurify's default safe URI list plus `file:` (narrowed to local `<a href="file:///">` in the hook above).
  ALLOWED_URI_REGEXP: /^(?:(?:(?:f|ht)tps?|mailto|tel|callto|sms|cid|xmpp|file):|[^a-z]|[a-z+.-]+(?:[^a-z+.-:]|$))/i,
};
export function renderMarkdown(text: string): string {
  return DOMPurify.sanitize(marked.parse(text, { async: false, gfm: true, breaks: true }), PURIFY);
}

export function Markdown({ text, onToggleTask }: { text: string; onToggleTask?: (index: number) => void }) {
  const html = useMemo(() => renderMarkdown(text), [text]);
  const handleClick = (e: MouseEvent): void => {
    const target = e.target as HTMLElement | null;
    const anchor = target?.closest?.("a[href]");
    if (anchor) {
      const href = anchor.getAttribute("href") ?? "";
      // Non-http(s) anchors (e.g. `file:///`, relative paths) must never navigate the renderer window;
      // callers like `useCmdLinks` or `FilePreview` still receive the bubbled event to preview/open them.
      if (!/^https?:\/\//i.test(href)) e.preventDefault();
      return;
    }
    if (onToggleTask && target && target.tagName === "INPUT" && (target as HTMLInputElement).type === "checkbox") {
      const boxes = Array.from((e.currentTarget as HTMLElement).querySelectorAll('input[type="checkbox"]'));
      onToggleTask(boxes.indexOf(target));
    }
  };
  return (
    <div
      class="bean-md"
      dangerouslySetInnerHTML={{ __html: onToggleTask ? html.replace(/ disabled(="")?/g, "") : html }}
      onClick={handleClick}
    />
  );
}
