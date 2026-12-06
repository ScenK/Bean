import express from "express";
import { afterEach, expect, test, vi } from "vitest";
import { downloadImages, mayDownloadImages, sniffImageMime, type InlineImageFiles } from "../src/images.js";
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
