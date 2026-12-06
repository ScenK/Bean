import { MAX_IMAGES_PER_MESSAGE, SUPPORTED_IMAGE_MIMES, safeFetch, type ImageAttachment, type Role } from "@bean/core";
import { FILE_DOWNLOAD_INFO_CONTENT_TYPE } from "@microsoft/teams.api";

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const IMAGE_TIMEOUT_MS = 30_000;

/** The slice of the SDK's `ctx.files` this reads. `list({ attachmentStyle: "inlineImage" })` lists
 * only images whose Bot API location is https under the activity's (JWT-checked) service URL, and
 * `stream()` re-checks that before sending the bot token, refuses https→http redirects and drops
 * `Authorization` on a cross-host hop. */
export interface InlineImageFiles {
  list(options: { attachmentStyle: "inlineImage" }): Promise<{ stream(options: { signal: AbortSignal }): Promise<ReadableStream<Uint8Array>> }[]>;
}

/** Posted when a paperclip upload was sent but no image from the message got through. */
export const UPLOAD_FALLBACK_NOTICE =
  "I couldn't read that uploaded file. Paste the image inline, or resend it in our 1:1 chat (PNG, JPEG or WebP, up to 10 MB).";

// Matches SUPPORTED_IMAGE_MIMES (no GIF), so an upload that can never pass isn't fetched.
const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "webp"]);

/** A paperclip upload (`application/vnd.microsoft.teams.file.download.info`): Teams sends a short-lived, pre-authorized
 * `downloadUrl`, delivered only in personal scope once the manifest's `supportsFiles` is on. */
export interface UploadedFile { downloadUrl?: string; fileType?: string }

/** The activity's uploaded-file attachments (any type; `downloadUploadedImages` sorts them). */
export function uploadedFiles(attachments: readonly { contentType?: string; content?: unknown }[] | undefined): UploadedFile[] {
  return (attachments ?? []).filter((x) => x.contentType === FILE_DOWNLOAD_INFO_CONTENT_TYPE).map((x) => {
    const c = (typeof x.content === "object" && x.content !== null ? x.content : {}) as Record<string, unknown>;
    return {
      ...(typeof c.downloadUrl === "string" ? { downloadUrl: c.downloadUrl } : {}),
      ...(typeof c.fileType === "string" ? { fileType: c.fileType } : {}),
    };
  });
}

/** Whether this message may pay for token-authenticated image downloads: never for a blocked DM;
 * in a conversation a live session captures, only someone who may steer it (members never). Decided
 * before any download, after the addressing gate (ambient chatter never downloads). */
export function mayDownloadImages(o: { dmBlocked: boolean; capturing: boolean; role: Role; canSteer: () => boolean }): boolean {
  return !o.dmBlocked && (!o.capturing || (o.role !== "member" && o.canSteer()));
}

/** The real type from the leading bytes — Teams' hint can lie (a pasted GIF downloads as a PNG). */
export function sniffImageMime(b: Uint8Array): string | undefined {
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return "image/gif";
  if (String.fromCharCode(...b.subarray(0, 4)) === "RIFF" && String.fromCharCode(...b.subarray(8, 12)) === "WEBP") return "image/webp";
  return undefined;
}

/** Reads at most `maxBytes`, aborting the request past it; null when over. */
async function readCapped(stream: ReadableStream<Uint8Array>, maxBytes: number, abort: AbortController): Promise<Uint8Array | null> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      abort.abort();
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/** The message's pasted inline images, at most MAX_IMAGES_PER_MESSAGE, each streamed under a byte
 * cap and a timeout (never the SDK's unbounded `download()`), typed from their bytes. A failed or
 * unsupported image is skipped with a log line. */
export async function downloadImages(
  files: InlineImageFiles, limits: { maxBytes: number; timeoutMs: number } = { maxBytes: MAX_IMAGE_BYTES, timeoutMs: IMAGE_TIMEOUT_MS },
): Promise<ImageAttachment[]> {
  const out: ImageAttachment[] = [];
  for (const file of await files.list({ attachmentStyle: "inlineImage" })) {
    if (out.length >= MAX_IMAGES_PER_MESSAGE) break;
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(new Error(`timed out after ${limits.timeoutMs}ms`)), limits.timeoutMs);
    try {
      const bytes = await readCapped(await file.stream({ signal: abort.signal }), limits.maxBytes, abort);
      if (!bytes) { console.error(`teams attachment skipped: over ${limits.maxBytes} bytes`); continue; }
      const mime = sniffImageMime(bytes);
      if (!mime || !(SUPPORTED_IMAGE_MIMES as readonly string[]).includes(mime)) { console.error("teams attachment skipped: unsupported image type"); continue; }
      out.push({ data: Buffer.from(bytes).toString("base64"), mimeType: mime });
    } catch (err) {
      console.error("teams attachment download failed:", err instanceof Error ? err.message : err);
    } finally {
      clearTimeout(timer);
    }
  }
  return out;
}

/** Paperclip-uploaded images, at most `max`, after `mayDownloadImages`. Only a real 1:1 DM
 * (`direct`; never a targeted `/` pick, a shared chat or a channel) fetches anything. Each pre-authorized URL goes
 * through core's `safeFetch` (https-only on every hop, private addresses refused, byte cap,
 * deadline, no credentials sent); a non-image extension is skipped without a fetch, and the type
 * comes from the bytes. The URL is a bearer secret: never logged — failures log the message only. */
export async function downloadUploadedImages(
  uploads: readonly UploadedFile[], o: { direct: boolean; max: number },
  deps: { fetch?: typeof safeFetch; maxBytes?: number; timeoutMs?: number } = {},
): Promise<ImageAttachment[]> {
  const fetch = deps.fetch ?? safeFetch;
  const out: ImageAttachment[] = [];
  if (!o.direct) return out;
  for (const file of uploads) {
    if (out.length >= o.max) break;
    if (!file.downloadUrl || !IMAGE_EXTENSIONS.has((file.fileType ?? "").toLowerCase())) {
      console.error("teams upload skipped: not an image file");
      continue;
    }
    try {
      const res = await fetch(file.downloadUrl, {
        timeoutMs: deps.timeoutMs ?? IMAGE_TIMEOUT_MS, maxBytes: deps.maxBytes ?? MAX_IMAGE_BYTES, httpsOnly: true, binary: true,
      });
      if (!res.ok) { console.error(`teams upload skipped: HTTP ${res.status} (expired link?)`); continue; }
      const mime = sniffImageMime(res.body);
      if (!mime || !(SUPPORTED_IMAGE_MIMES as readonly string[]).includes(mime)) { console.error("teams upload skipped: unsupported image type"); continue; }
      out.push({ data: res.body.toString("base64"), mimeType: mime });
    } catch (err) {
      console.error("teams upload download failed:", err instanceof Error ? err.message : err);
    }
  }
  return out;
}
