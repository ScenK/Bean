import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { ChatFileLineRange, ChatFilePreview } from "../../../channels.js";
import { copyPath, useCapabilities } from "../../shared/capabilities.js";
import { formatSize } from "../../shared/chat-types.js";
import { Markdown } from "../../shared/Markdown.js";
import { modKey } from "../../shared/mod-key.js";
import { highlightLines } from "./highlight.js";

const MARKDOWN_EXTS = new Set([".md", ".markdown", ".mdx"]);
const LOCAL_FILE_HREF = /^file:\/\/(?:localhost)?\//i;

const rangeLabel = (r: ChatFileLineRange): string =>
  r.start === r.end ? `L${r.start}` : `L${r.start}\u2013${r.end}`;

const binaryMessage = (reason: "binary" | "too-large" | "dir" | "other", size: number): string => {
  if (reason === "dir") return "This link points to a folder — it can't be previewed here.";
  if (reason === "too-large") return `This image is too large to preview inline (${formatSize(size)}).`;
  if (reason === "binary") return `Binary file (${formatSize(size)}) — can't be previewed as text.`;
  return "This path can't be previewed inline.";
};

/**
 * Read-only preview dialog for a clicked `file://` or path link in chat.
 * Native `<dialog>` matching `ImagePreview`'s look (surface, border, blurred backdrop, Esc-to-close),
 * sized generously for code with syntax highlighting, line numbers, and `#L` range focus.
 */
export function FilePreview({
  raw,
  mountId,
  onClose,
  onSelectFile,
}: {
  raw: string;
  mountId: string;
  onClose: () => void;
  onSelectFile?: (nextRaw: string) => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const targetLineRef = useRef<HTMLTableRowElement>(null);
  const localPaths = useCapabilities().has("pathOpen");
  const [data, setData] = useState<ChatFilePreview | null>(null);
  const [mdMode, setMdMode] = useState<"preview" | "source">("preview");
  const [zoomed, setZoomed] = useState(false);
  const [copied, setCopied] = useState(false);

  useEffect(() => { dialogRef.current?.showModal(); }, []);

  useEffect(() => {
    let cancelled = false;
    setData(null);
    setZoomed(false);
    setCopied(false);
    window.bean.chatPreviewFile(raw, mountId).then((res) => {
      if (cancelled) return;
      setData(res);
      if (res.kind === "text") {
        // Default to Source when a specific line range was requested so the lines stay highlighted.
        setMdMode(MARKDOWN_EXTS.has(res.ext) && !res.lineRange ? "preview" : "source");
      }
    }).catch(() => {
      if (!cancelled) setData({ kind: "error", message: "Couldn't load preview." });
    });
    return () => { cancelled = true; };
  }, [raw, mountId]);

  const isMarkdown = data?.kind === "text" && MARKDOWN_EXTS.has(data.ext);
  const showSource = data?.kind === "text" && (!isMarkdown || mdMode === "source");
  const lines = useMemo(
    () => (data?.kind === "text" && showSource ? highlightLines(data.content, data.name, data.ext) : null),
    [data, showSource],
  );

  // Scroll the first highlighted line into the middle of the viewport once rendered.
  useEffect(() => {
    if (!showSource || data?.kind !== "text" || !data.lineRange) return;
    targetLineRef.current?.scrollIntoView({ block: "center" });
  }, [showSource, data]);

  const title = data && "name" in data && data.name ? data.name : "File preview";
  const path = data && "path" in data ? data.path : undefined;
  const lineRange = data?.kind === "text" ? data.lineRange : undefined;

  const handleCopy = (): void => {
    if (!path) return;
    copyPath(path);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  };

  return (
    <dialog
      ref={dialogRef}
      class="bean-file-preview"
      aria-label={title}
      onClose={onClose}
      onClick={(e) => { if (e.target === dialogRef.current) dialogRef.current?.close(); }}
    >
      <div class="bean-file-preview-inner">
        <div class="bean-file-preview-header">
          <div class="bean-file-preview-title-row">
            <span class="bean-file-preview-name">{title}</span>
            {lineRange ? <span class="bean-file-preview-badge">{rangeLabel(lineRange)}</span> : null}
            {data && (data.kind === "text" || data.kind === "image") ? (
              <span class="bean-file-preview-meta">
                {formatSize(data.size)}
                {data.kind === "text" && data.truncated ? " · showing first 512 KB" : ""}
              </span>
            ) : null}
            {isMarkdown ? (
              <div class="bean-file-preview-tabs" role="tablist" aria-label="View mode">
                <button
                  type="button"
                  role="tab"
                  aria-selected={mdMode === "preview"}
                  class={`bean-file-preview-tab${mdMode === "preview" ? " bean-file-preview-tab--active" : ""}`}
                  onClick={() => setMdMode("preview")}
                >Preview</button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={mdMode === "source"}
                  class={`bean-file-preview-tab${mdMode === "source" ? " bean-file-preview-tab--active" : ""}`}
                  onClick={() => setMdMode("source")}
                >Source</button>
              </div>
            ) : null}
          </div>
          {path ? <div class="bean-file-preview-path" title={path}>{path}</div> : null}
        </div>

        <div class="bean-file-preview-body">
          {!data ? (
            <div class="bean-file-preview-empty">Loading preview…</div>
          ) : data.kind === "error" ? (
            <div class="bean-file-preview-empty">{data.message}</div>
          ) : data.kind === "binary" ? (
            <div class="bean-file-preview-empty">{binaryMessage(data.reason, data.size)}</div>
          ) : data.kind === "image" ? (
            <div class="bean-file-preview-image-wrap">
              <button
                type="button"
                class={`bean-image-preview-img${zoomed ? " bean-image-preview-img--zoom" : ""}`}
                title={zoomed ? "Fit to window" : "Zoom to full size"}
                aria-label="Toggle full-size zoom"
                aria-pressed={zoomed}
                onClick={() => setZoomed((z) => !z)}
              >
                <img src={data.dataUrl} alt={data.name} />
              </button>
            </div>
          ) : showSource && lines ? (
            <div class="bean-file-preview-code-wrap">
              <table class="bean-file-preview-code">
                <tbody>
                  {lines.map((html, idx) => {
                    const lineNo = idx + 1;
                    const hit = lineRange ? lineNo >= lineRange.start && lineNo <= lineRange.end : false;
                    return (
                      <tr
                        key={lineNo}
                        ref={lineRange && lineNo === lineRange.start ? targetLineRef : undefined}
                        class={hit ? "bean-file-preview-line bean-file-preview-line--hit" : "bean-file-preview-line"}
                      >
                        <td class="bean-file-preview-ln" aria-hidden="true">{lineNo}</td>
                        <td class="bean-file-preview-src" dangerouslySetInnerHTML={{ __html: html || " " }} />
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <div
              class="bean-file-preview-md"
              onClick={(e) => {
                const a = (e.target as Element | null)?.closest?.("a[href]");
                if (!a) return;
                const href = a.getAttribute("href") ?? "";
                if (/^https?:\/\//i.test(href)) return;
                e.preventDefault();
                if (!LOCAL_FILE_HREF.test(href)) return;
                if (modKey(e)) {
                  if (localPaths) window.bean.chatOpenPath(href, mountId);
                } else {
                  onSelectFile?.(href);
                }
              }}
            >
              <Markdown text={data.content} />
            </div>
          )}
        </div>

        <div class="bean-image-preview-actions">
          {path ? (
            <button type="button" class="bean-btn bean-btn--ghost" onClick={handleCopy}>
              {copied ? "Copied" : "Copy path"}
            </button>
          ) : null}
          {path && localPaths ? (
            <>
              <button type="button" class="bean-btn bean-btn--ghost" onClick={() => void window.bean.revealInFinder(path)}>
                Show in Finder
              </button>
              <button type="button" class="bean-btn" onClick={() => window.bean.chatOpenPath(path, mountId, true)}>
                Open in Editor
              </button>
            </>
          ) : null}
          <button type="button" class="bean-btn bean-btn--ghost" onClick={() => dialogRef.current?.close()}>Close</button>
        </div>
      </div>
    </dialog>
  );
}
