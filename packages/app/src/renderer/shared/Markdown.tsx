import { render } from "preact";
import { useLayoutEffect, useMemo, useRef } from "preact/hooks";
import { Marked } from "marked";
import DOMPurify from "dompurify";
import { CopyButton } from "./CopyButton.js";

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

// Dedicated Marked instance with GFM autolinks capped at ASCII so bare URLs stop before
// adjacent CJK prose or fullwidth punctuation (e.g. `https://example.com/1（说明）`).
const md = new Marked({ async: false, gfm: true, breaks: true });
md.use({
  tokenizer: {
    url(src) {
      const cap = this.rules.inline.url.exec(src);
      if (!cap) return undefined;
      if (cap[2] === "@") return false; // email autolinks already match ASCII-only hosts
      const nonAscii = /[^\x21-\x7e]/.exec(cap[0]);
      if (!nonAscii) return false; // pure ASCII: defer to marked's built-in handler
      let raw = cap[0].slice(0, nonAscii.index);
      let prev: string;
      do {
        prev = raw;
        raw = this.rules.inline._backpedal.exec(raw)?.[0] ?? "";
      } while (prev !== raw);
      if (!raw || /^(?:https?:\/\/|ftp:\/\/|www\.)$/i.test(raw)) return undefined;
      const href = cap[1] === "www." ? `http://${raw}` : raw;
      return { type: "link", raw, text: raw, href, tokens: [{ type: "text", raw, text: raw }] };
    },
  },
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
  ALLOWED_URI_REGEXP: /^(?:(?:(?:f|ht)tps?|mailto|tel|callto|sms|cid|xmpp|file):|[^a-z]|[a-z+.-]+(?:[^a-z+.:-]|$))/i,
};
export function renderMarkdown(text: string): string {
  return DOMPurify.sanitize(md.parse(text, { async: false }), PURIFY);
}

/** The words of a Markdown text on one line, for a preview. */
export function plainText(text: string): string {
  const html = renderMarkdown(text).replace(/<br>/g, " ");
  return (new DOMParser().parseFromString(html, "text/html").body.textContent ?? "").replace(/\s+/g, " ").trim();
}

export function PlainText({ text }: { text: string }) {
  return <>{useMemo(() => plainText(text), [text])}</>;
}

/** The local file link a click in rendered Markdown landed on. Markdown already stopped it from navigating the window. */
export function localLinkOf(e: MouseEvent): string | undefined {
  const href = (e.target as Element | null)?.closest?.("a[href]")?.getAttribute("href");
  return href && LOCAL_FILE_URI.test(href) ? href : undefined;
}

/** A block shaped exactly as marked writes a fence: plain text only. Raw HTML in a message can hide text inside a
 * `<pre>` (`<span hidden>`, a class), and Copy must never put unseen commands on the clipboard. */
function isPlainCode(pre: Element): boolean {
  const code = pre.firstElementChild;
  return pre.attributes.length === 0 && pre.childNodes.length === 1 && code?.tagName === "CODE" && code.children.length === 0
    && [...code.attributes].every((a) => a.name === "class" && /^language-\S*$/.test(a.value));
}

/** `copyCode` (chat only, #1847) gives each code block a Copy button. */
export function Markdown({ text, onToggleTask, copyCode = false }: { text: string; onToggleTask?: (index: number) => void; copyCode?: boolean }) {
  const html = useMemo(() => renderMarkdown(text), [text]);
  const ref = useRef<HTMLDivElement>(null);
  // Added to the DOM after sanitizing, never to the HTML. The box around the <pre> keeps the button in
  // place while the code scrolls sideways.
  useLayoutEffect(() => {
    if (!copyCode) return;
    const undo = [...ref.current!.querySelectorAll("pre")].filter(isPlainCode).map((pre) => {
      const box = document.createElement("div");
      box.className = "bean-code";
      const slot = document.createElement("span");
      pre.replaceWith(box);
      box.append(pre, slot);
      // No final newline: a pasted command must not run by itself.
      render(<CopyButton class="bean-code-copy" label="Copy code" text={(pre.textContent ?? "").replace(/\n+$/, "")} />, slot);
      return () => { render(null, slot); box.replaceWith(pre); };
    });
    return () => undo.forEach((u) => u());
  }, [html, copyCode]);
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
      ref={ref}
      class="bean-md"
      dangerouslySetInnerHTML={{ __html: onToggleTask ? html.replace(/ disabled(="")?/g, "") : html }}
      onClick={handleClick}
    />
  );
}
