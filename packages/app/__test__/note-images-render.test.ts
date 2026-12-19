import { expect, test } from "vitest";
import { resolveNoteImages, dataUrlToAttachment, labelNoteImages, uploadNoteImages, withNoteImageRefs } from "../src/renderer/shared/note-images.js";
import { attachNoteImages } from "@bean/core";

const A = "abcdef12-2222-4333-8444-555555555555";
const B = "bbbbbbbb-2222-4333-8444-555555555555";

test("resolveNoteImages substitutes known ids and marks unknown ones", async () => {
  const body = `intro\n![shot](bean-image:${A})\n![gone](bean-image:${B})\n![x](bean-image:not-a-uuid)`;
  const out = await resolveNoteImages(body, async (id) => (id === A ? "data:image/png;base64,AAAA" : undefined));
  expect(out).toBe(
    `intro\n![shot](data:image/png;base64,AAAA)\n![gone (missing image)](bean-image:${B})\n![x](bean-image:not-a-uuid)`,
  );
});

test("dataUrlToAttachment splits a chat thumbnail back into an attachment", () => {
  expect(dataUrlToAttachment("data:image/webp;base64,QUJD")).toEqual({ mimeType: "image/webp", data: "QUJD" });
  expect(dataUrlToAttachment("/tmp/x.png")).toBeUndefined();
});

test("labelNoteImages labels the first `cap` distinct ids once each, keeping failed and over-cap refs", async () => {
  const id = (n: number): string => `0000000${n}-2222-4333-8444-555555555555`;
  const body = `![a](bean-image:${id(1)}) ![b](bean-image:${id(2)}) ![a again](bean-image:${id(1)})\n`
    + `![c](bean-image:${id(3)}) ![d](bean-image:${id(4)}) ![e](bean-image:${id(5)}) ![x](bean-image:nope)`;
  const asked: string[] = [];
  let n = 0;
  const out = await labelNoteImages(body, 3, async (i) => {
    asked.push(i);
    return i === id(2) ? undefined : `[Image #${++n}]`;
  });
  expect(asked).toEqual([id(1), id(2), id(3)]);
  expect(out).toEqual({
    text: `[Image #1] ![b](bean-image:${id(2)}) [Image #1]\n`
      + `[Image #2] ![d](bean-image:${id(4)}) ![e](bean-image:${id(5)}) ![x](bean-image:nope)`,
    failed: 1,
    over: 2,
  });
});

test("labelNoteImages leaves a body without images untouched", async () => {
  expect(await labelNoteImages("plain", 4, async () => "[Image #1]")).toEqual({ text: "plain", failed: 0, over: 0 });
});

// #1541: a note card's images are stored one at a time before the save, which carries only refs.
test("uploadNoteImages checks the whole batch first, uploads in order and reuses ids on a retry", async () => {
  const img = (b: number[]) => ({ mimeType: "image/png", data: Buffer.from(b).toString("base64") });
  const seen: number[][] = [];
  let fail = true;
  const save = async (bytes: Uint8Array): Promise<string> => {
    seen.push([...bytes]);
    if (bytes[0] === 2 && fail) { fail = false; throw new Error("dropped"); }
    return `id-${bytes[0]}`;
  };
  const uploaded: string[] = [];
  await expect(uploadNoteImages([img([1]), img([2]), img([3])], uploaded, save)).rejects.toThrow(/dropped/);
  expect(uploaded).toEqual(["id-1"]);
  expect(await uploadNoteImages([img([1]), img([2]), img([3])], uploaded, save)).toEqual(["id-1", "id-2", "id-3"]);
  expect(seen).toEqual([[1], [2], [2], [3]]); // image 1 stored once
  const big = { mimeType: "image/png", data: "A".repeat(Math.ceil((10 * 1024 * 1024) / 3) * 4 + 4) };
  const none: string[] = [];
  await expect(uploadNoteImages([img([1]), big], none, save)).rejects.toThrow(/10 MB/);
  // 10 MiB + 1 byte encodes within the padded cap: still refused, before image 1 goes.
  await expect(uploadNoteImages([img([1]), img(Array.from({ length: 10 * 1024 * 1024 + 1 }, () => 0))], none, save)).rejects.toThrow(/10 MB/);
  await expect(uploadNoteImages([img([1]), img([1]), img([1]), img([1]), img([1])], none, save)).rejects.toThrow(/at most 4/);
  expect(none).toEqual([]); // refused before the first upload
});

test("withNoteImageRefs writes the same body as core's attachNoteImages", async () => {
  const ids = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"];
  let i = 0;
  const core = await attachNoteImages(async () => ids[i++]!, "Body  \n", [{ mimeType: "image/png", data: "aQ==" }, { mimeType: "image/png", data: "aQ==" }]);
  expect(withNoteImageRefs("Body  \n", ids)).toBe(core);
  expect(withNoteImageRefs("Body", [])).toBe("Body");
});
