import express from "express";
import { afterEach, expect, test, vi } from "vitest";
import { downloadImages, downloadUploadedImages, IMAGE_TIMEOUT_MS, MAX_IMAGE_BYTES, mayDownloadImages, sniffImageMime, uploadedFiles, type InlineImageFiles } from "../src/images.js";
import { createTeamsApp } from "../src/teams-app.js";

afterEach(() => { vi.restoreAllMocks(); });

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const GIF = Uint8Array.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0, 0]);

function streamOf(...chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({ start(c) { for (const ch of chunks) c.enqueue(ch); c.close(); } });
}
const filesOf = (...streams: (() => Promise<ReadableStream<Uint8Array>>)[]): InlineImageFiles => ({
  list: async () => streams.map((stream) => ({ stream })),
});

test("images are typed from their bytes, not Teams' hint: a GIF pasted as a PNG is a PNG, a real GIF is refused", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  expect(sniffImageMime(PNG)).toBe("image/png");
  expect(sniffImageMime(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
  expect(sniffImageMime(new TextEncoder().encode("RIFF\0\0\0\0WEBPVP8 "))).toBe("image/webp");
  expect(sniffImageMime(new TextEncoder().encode("<html>"))).toBeUndefined();
  const out = await downloadImages(filesOf(async () => streamOf(PNG), async () => streamOf(GIF)));
  expect(out).toEqual([{ data: Buffer.from(PNG).toString("base64"), mimeType: "image/png" }]);
});

test("a stream past the byte cap is aborted and skipped, mid-stream", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  let signal: AbortSignal | undefined;
  let pulled = 0;
  const huge = async (o: { signal: AbortSignal }) => {
    signal = o.signal;
    return new ReadableStream<Uint8Array>({ pull(c) { pulled++; c.enqueue(new Uint8Array(8)); } }); // endless
  };
  const out = await downloadImages({ list: async () => [{ stream: huge }, { stream: async () => streamOf(PNG) }] }, { maxBytes: 20, timeoutMs: 5_000 });
  expect(out).toHaveLength(1); // the next image still downloads
  expect(signal?.aborted).toBe(true);
  expect(pulled).toBeLessThan(10);
});

test("a stalled download times out and is skipped", async () => {
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const stalled = (o: { signal: AbortSignal }) => new Promise<ReadableStream<Uint8Array>>((_, reject) => {
    o.signal.addEventListener("abort", () => reject(o.signal.reason));
  });
  expect(await downloadImages({ list: async () => [{ stream: stalled }] }, { maxBytes: 100, timeoutMs: 20 })).toEqual([]);
  expect(errors.mock.calls.flat().join(" ")).toContain("timed out");
});

test("at most MAX_IMAGES_PER_MESSAGE images; a failing one doesn't drop the rest", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const ok = async () => streamOf(PNG);
  const out = await downloadImages(filesOf(async () => { throw new Error("401"); }, ok, ok, ok, ok, ok));
  expect(out).toHaveLength(4);
});

test("role/DM/live-steer gate: decided before any download", () => {
  const canSteer = vi.fn(() => true);
  expect(mayDownloadImages({ dmBlocked: true, capturing: false, role: "owner", canSteer })).toBe(false);
  expect(mayDownloadImages({ dmBlocked: false, capturing: false, role: "guest", canSteer })).toBe(true);
  expect(mayDownloadImages({ dmBlocked: false, capturing: true, role: "member", canSteer })).toBe(false);
  expect(canSteer).not.toHaveBeenCalled();
  expect(mayDownloadImages({ dmBlocked: false, capturing: true, role: "admin", canSteer: () => false })).toBe(false);
  expect(mayDownloadImages({ dmBlocked: false, capturing: true, role: "admin", canSteer })).toBe(true);
});

test("the SDK's ctx.files lists only https inline images under the activity's service URL", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const listed: string[][] = [];
  const app = createTeamsApp({ botAppId: "00000000-0000-0000-0000-000000000001", botAppPassword: "x", tenantId: "t" }, express(), async (ctx) => {
    listed.push((await ctx.files.list({ attachmentStyle: "inlineImage" })).map((f) => f.contentUrl ?? ""));
  });
  await app.initialize();
  const serviceUrl = "https://smba.trafficmanager.net/amer/";
  const img = (contentUrl: string) => ({ contentType: "image/png", contentUrl });
  const ok = `${serviceUrl}v3/attachments/abc/views/original`;
  const token = { appId: "", from: "azure" as const, fromId: "", serviceUrl, isExpired: () => false };
  await app.process({
    body: {
      type: "message", id: "1", text: "", channelId: "msteams", serviceUrl,
      from: { id: "29:u" }, recipient: { id: "28:bean" }, conversation: { id: "a:1", conversationType: "personal" },
      attachments: [
        img(ok),
        img("https://evil.example/v3/attachments/abc/views/original"), // off-service host
        img("http://smba.trafficmanager.net/amer/v3/attachments/abc/views/original"), // downgrade
        img("https://smba.trafficmanager.net/emea/v3/attachments/abc/views/original"), // another region's path
      ],
    } as never,
    token,
  });
  expect(listed).toEqual([[ok]]);
});

const upload = (fileType = "png", downloadUrl = "https://tenant-my.sharepoint.com/dl?tempauth=secret") => ({ downloadUrl, fileType });
const fetched = (status: number, body: Uint8Array) => async () => ({ status, ok: status >= 200 && status < 300, url: "", body: Buffer.from(body) });

test("uploadedFiles reads only file.download.info attachments, dropping wrong-typed fields", () => {
  expect(uploadedFiles([
    { contentType: "application/vnd.microsoft.teams.file.download.info", content: { downloadUrl: "https://x/dl", fileType: "png", uniqueId: "u" } },
    { contentType: "application/vnd.microsoft.teams.file.download.info", content: { downloadUrl: 7, fileType: "jpg" } },
    { contentType: "file.download.info", content: { downloadUrl: "https://x/short-name" } },
    { contentType: "image/png", content: { downloadUrl: "https://x/inline" } },
    { contentType: "text/html", content: "<p>hi</p>" },
  ])).toEqual([{ downloadUrl: "https://x/dl", fileType: "png" }, { fileType: "jpg" }]);
  expect(uploadedFiles(undefined)).toEqual([]);
});

test("an uploaded image in a 1:1 DM is fetched https-only, capped, with no credentials, and typed from its bytes", async () => {
  const fetch = vi.fn(fetched(200, PNG));
  const out = await downloadUploadedImages([upload("PNG")], { direct: true, max: 4 }, { fetch: fetch as never });
  expect(out).toEqual([{ data: Buffer.from(PNG).toString("base64"), mimeType: "image/png" }]);
  expect(fetch).toHaveBeenCalledWith(upload().downloadUrl, { timeoutMs: IMAGE_TIMEOUT_MS, maxBytes: MAX_IMAGE_BYTES, httpsOnly: true, binary: true });
  // safeFetch has no header option: nothing but a user-agent goes to the pre-authorized URL.
  expect(Object.keys(fetch.mock.calls[0]?.[1] ?? {})).not.toContain("headers");
});

test("a group chat, channel or targeted pick (not direct) never fetches an upload", async () => {
  const fetch = vi.fn(fetched(200, PNG));
  expect(await downloadUploadedImages([upload()], { direct: false, max: 4 }, { fetch: fetch as never })).toEqual([]);
  expect(fetch).not.toHaveBeenCalled();
});

test("non-image, expired, wrong-bytes and failing uploads are skipped without logging the URL", async () => {
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const pdf = vi.fn(fetched(200, PNG));
  expect(await downloadUploadedImages([upload("pdf"), upload("gif"), { fileType: "png" }], { direct: true, max: 4 }, { fetch: pdf as never })).toEqual([]);
  expect(pdf).not.toHaveBeenCalled();
  expect(await downloadUploadedImages([upload()], { direct: true, max: 4 }, { fetch: fetched(403, new Uint8Array()) as never })).toEqual([]);
  expect(await downloadUploadedImages([upload("png")], { direct: true, max: 4 }, { fetch: fetched(200, new TextEncoder().encode("<html>")) as never })).toEqual([]);
  const over = async () => { throw new Error("response is larger than 10 MB"); };
  expect(await downloadUploadedImages([upload()], { direct: true, max: 4 }, { fetch: over as never })).toEqual([]);
  expect(errors.mock.calls.flat().join(" ")).not.toContain("tempauth");
});

test("uploads share MAX_IMAGES_PER_MESSAGE with inline images", async () => {
  const fetch = vi.fn(fetched(200, PNG));
  const out = await downloadUploadedImages([upload(), upload(), upload()], { direct: true, max: 1 }, { fetch: fetch as never });
  expect(out).toHaveLength(1);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(await downloadUploadedImages([upload()], { direct: true, max: 0 }, { fetch: fetch as never })).toEqual([]);
});
