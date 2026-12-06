import { MAX_IMAGES_PER_MESSAGE, SUPPORTED_IMAGE_MIMES, type ImageAttachment, type Role } from "@bean/core";

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const IMAGE_TIMEOUT_MS = 30_000;

/** The slice of the SDK's `ctx.files` this reads. `list({ attachmentStyle: "inlineImage" })` lists
 * only images whose Bot API location is https under the activity's (JWT-checked) service URL, and
 * `stream()` re-checks that before sending the bot token, refuses https→http redirects and drops
 * `Authorization` on a cross-host hop. */
export interface InlineImageFiles {
  list(options: { attachmentStyle: "inlineImage" }): Promise<{ stream(options: { signal: AbortSignal }): Promise<ReadableStream<Uint8Array>> }[]>;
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
