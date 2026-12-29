import { itemAgent, type ChatItem } from "@bean/core/chat-transcript";
import { isTextDocument, MAX_TEXT_DOCUMENT_BYTES } from "@bean/core/text-document";
import type { ImageAttachment } from "@bean/core";

// The transcript itself (item types, routing helpers, limits) lives in core; only browser-side helpers stay here.
export * from "@bean/core/chat-transcript";

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
// Renderer copies of core's SUPPORTED_IMAGE_MIMES / MAX_IMAGES_PER_MESSAGE (converse.ts) —
// the renderer can't import core values (node-free bundle rule), only types. Keep in step.
const SUPPORTED_IMAGE_MIMES = ["image/png", "image/jpeg", "image/webp"];
export const MAX_IMAGES_PER_MESSAGE = 4;
/** Returns a user-facing error message for an unattachable file, or null when it's fine.
 * `attachedCount` = images already pending on this message (aggregate cap). */
export function imageFileGuard(type: string, size: number, attachedCount = 0): string | null {
  if (!SUPPORTED_IMAGE_MIMES.includes(type)) return "Only PNG, JPEG, or WebP images can be attached.";
  if (size > MAX_IMAGE_BYTES) return "Images must be 10 MB or smaller.";
  if (attachedCount >= MAX_IMAGES_PER_MESSAGE) return `At most ${MAX_IMAGES_PER_MESSAGE} images per message.`;
  return null;
}

// Renderer copy of core's MAX_PDF_BYTES / MAX_PDFS_PER_CHAT (converse.ts) — keep in step.
export const PDF_MIME = "application/pdf";
export const MAX_PDF_BYTES = 10 * 1024 * 1024;
/** A document (PDF or text file) pinned to a chat (`path` = its file on disk, "" when it has none): re-sent with every Bean turn until removed, replaced, unpinned or closed. */
export interface PinnedPdf { data: string; filename: string; size: number; path: string }
/** Agent mode: a document the agent can't read because it has no file on disk (a paste, a browser drag). */
export const DOC_NO_PATH = "That document has no file path the agent can open — attach it for Bean instead.";
/** A file that attaches as a document: a PDF by its reported type, a text file by its extension. */
export const isDocument = (type: string, name: string): boolean => type === PDF_MIME || isTextDocument(name);
/** A path's last segment, POSIX or Windows. */
export const baseName = (path: string): string => path.split(/[/\\]/).pop() ?? "";
/** A folder in the drop or paste: it reports a blank type, so one named `notes.md` would pass for a text file. */
export const hasFolder = (dt: DataTransfer | null): boolean =>
  [...(dt?.items ?? [])].some((i) => i.webkitGetAsEntry?.()?.isDirectory === true);
/** Error message for documents that can't be attached, or null. `count` = documents in this one drop/paste. */
export function docFileGuard(name: string, size: number, count = 1): string | null {
  if (count > 1) return "Only one document can be attached per chat.";
  if (isTextDocument(name)) return size === 0 ? "That file is empty." : size > MAX_TEXT_DOCUMENT_BYTES ? "Text files must be 1 MB or smaller." : null;
  if (size > MAX_PDF_BYTES) return "PDFs must be 10 MB or smaller.";
  return null;
}
/** "820 KB" / "3.4 MB" for a file chip. */
export const formatSize = (bytes: number): string =>
  bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

/** Read a picked image (or document — any file reads the same) into an attachment + full data URL for its composer thumbnail. */
export function readImageFile(file: File): Promise<{ attachment: ImageAttachment; dataUrl: string }> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => {
      const dataUrl = String(reader.result);
      const base64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
      resolve({ attachment: { data: base64, mimeType: file.type }, dataUrl });
    };
    reader.readAsDataURL(file);
  });
}

/** Whether this item opens a run of same-agent bubbles — only a run's first bubble shows the
 * avatar. Any other item (user turn, status, card) ends the run. */
export function startsAgentRun(items: ChatItem[], i: number): boolean {
  const agent = itemAgent(items[i]!);
  const prev = items[i - 1];
  return agent !== undefined && (prev === undefined || itemAgent(prev) !== agent);
}

// Unique across renderer loads, not just within one: Home's main log (#997) keys turns by item id for
// good, so a reopened chat's `item-8` must never match an earlier load's.
const LOAD = crypto.randomUUID().slice(0, 8);
let counter = 0;
export function newId(): string {
  counter += 1;
  return `item-${LOAD}-${counter}`;
}

export function insertDroppedPath(value: string, path: string, start: number, end: number): { value: string; cursor: number } {
  const before = value.slice(0, start);
  const after = value.slice(end);
  const left = before && !/\s$/.test(before) ? `${before} ` : before;
  const right = after.replace(/^\s+/, "");
  const inserted = `${path} `;
  return { value: `${left}${inserted}${right}`, cursor: left.length + inserted.length };
}
