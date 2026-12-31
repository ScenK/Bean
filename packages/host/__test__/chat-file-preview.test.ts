import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CHAT_PATH_LIMIT, MAX_TEXT_PREVIEW_BYTES, parseChatFileRef, readChatFilePreview,
} from "../src/chat-file-preview.js";

const HOME = "/Users/me";

describe("parseChatFileRef", () => {
  it("resolves local file:/// and file://localhost/ URLs with #L ranges and encoded names", () => {
    expect(parseChatFileRef("file:///Users/me/a.ts", undefined, HOME)).toEqual({ path: "/Users/me/a.ts" });
    expect(parseChatFileRef("file://localhost/Users/me/a.ts#L12", undefined, HOME)).toEqual({
      path: "/Users/me/a.ts", lineRange: { start: 12, end: 12 },
    });
    expect(parseChatFileRef("file:///Users/me/My%20File.ts#L10-L20", undefined, HOME)).toEqual({
      path: "/Users/me/My File.ts", lineRange: { start: 10, end: 20 },
    });
    expect(parseChatFileRef("file:///Users/me/a.ts#L20-10", undefined, HOME)).toEqual({
      path: "/Users/me/a.ts", lineRange: { start: 10, end: 20 },
    });
    expect(parseChatFileRef("file:///Users/me/a.ts:7:2", undefined, HOME)).toEqual({
      path: "/Users/me/a.ts", lineRange: { start: 7, end: 7 },
    });
  });

  it("resolves absolute, ~/ and relative paths with :line[:col] or #L ranges", () => {
    expect(parseChatFileRef("/tmp/a.md:12:3", undefined, HOME)).toEqual({
      path: "/tmp/a.md", lineRange: { start: 12, end: 12 },
    });
    expect(parseChatFileRef("~/notes/a.md#L3-L8", undefined, HOME)).toEqual({
      path: "/Users/me/notes/a.md", lineRange: { start: 3, end: 8 },
    });
    expect(parseChatFileRef("src/a.ts#L5", "/proj", HOME)).toEqual({
      path: "/proj/src/a.ts", lineRange: { start: 5, end: 5 },
    });
    expect(parseChatFileRef("packages/core/src/pulse.ts:179-181", "/proj", HOME)).toEqual({
      path: "/proj/packages/core/src/pulse.ts", lineRange: { start: 179, end: 181 },
    });
    expect(parseChatFileRef("/tmp/a.md:20-10", undefined, HOME)).toEqual({
      path: "/tmp/a.md", lineRange: { start: 10, end: 20 },
    });
  });

  it("refuses remote file:// hosts, other schemes, ~user, control chars, oversize, and relative without project", () => {
    for (const bad of [
      "file://evil.example/share/a.ts",
      "file:relative.ts",
      "javascript:alert(1)",
      "vscode://file/x",
      "mailto:a@b.c",
      "https://example.com/a.ts",
      "~root/.ssh",
      "/tmp/a\nb",
      "/tmp/\x00",
      "file:///tmp/%00bad",
      `/${"a".repeat(CHAT_PATH_LIMIT)}`,
      "",
      "   ",
      42,
      undefined,
      null,
    ]) {
      expect(parseChatFileRef(bad, "/proj", HOME)).toBeUndefined();
    }
    expect(parseChatFileRef("src/a.ts", undefined, HOME)).toBeUndefined();
  });
});

describe("readChatFilePreview", () => {
  it("reads text files with line ranges, detects binary, images, directories, and truncation", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "bean-preview-")));
    const tsFile = join(dir, "sample.ts");
    writeFileSync(tsFile, "const a = 1;\nconst b = 2;\n", "utf8");
    const binFile = join(dir, "raw.bin");
    writeFileSync(binFile, Buffer.from([0x89, 0x00, 0x01, 0x02]));
    const pngFile = join(dir, "pic.png");
    writeFileSync(pngFile, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const subDir = join(dir, "folder");
    mkdirSync(subDir);
    const bigFile = join(dir, "big.txt");
    writeFileSync(bigFile, "x".repeat(MAX_TEXT_PREVIEW_BYTES + 100), "utf8");

    const textRes = await readChatFilePreview(`file://${tsFile}#L1-L2`, undefined, HOME);
    expect(textRes).toMatchObject({
      kind: "text",
      path: tsFile,
      name: "sample.ts",
      ext: ".ts",
      content: "const a = 1;\nconst b = 2;\n",
      truncated: false,
      lineRange: { start: 1, end: 2 },
    });

    const binRes = await readChatFilePreview(binFile, undefined, HOME);
    expect(binRes).toMatchObject({ kind: "binary", reason: "binary" });

    const imgRes = await readChatFilePreview(pngFile, undefined, HOME);
    expect(imgRes).toMatchObject({ kind: "image", name: "pic.png" });
    if (imgRes.kind === "image") expect(imgRes.dataUrl.startsWith("data:image/png;base64,")).toBe(true);

    const dirRes = await readChatFilePreview(subDir, undefined, HOME);
    expect(dirRes).toMatchObject({ kind: "binary", reason: "dir" });

    const bigRes = await readChatFilePreview(bigFile, undefined, HOME);
    expect(bigRes).toMatchObject({ kind: "text", truncated: true });
    if (bigRes.kind === "text") expect(bigRes.content.length).toBe(MAX_TEXT_PREVIEW_BYTES);

    const missingRes = await readChatFilePreview(join(dir, "nope.ts"), undefined, HOME);
    expect(missingRes).toMatchObject({ kind: "error", message: "File not found." });
  });

  it("refuses secret config files even through symlinks", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "bean-preview-secret-")));
    const secret = join(dir, "config.json");
    writeFileSync(secret, '{"openaiApiKey":"sk-secret"}', "utf8");
    const link = join(dir, "innocent.json");
    symlinkSync(secret, link);

    const direct = await readChatFilePreview(secret, undefined, HOME, { secretPaths: [secret] });
    expect(direct).toMatchObject({ kind: "error", message: "Config files can't be previewed." });

    const viaLink = await readChatFilePreview(link, undefined, HOME, { secretPaths: [secret] });
    expect(viaLink).toMatchObject({ kind: "error", message: "Config files can't be previewed." });
  });

  it("refuses the push key and the phones, one being written, and either by another name (#1978)", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "bean-preview-push-")));
    const alias = `${dir}-alias`;
    symlinkSync(dir, alias);
    const kept = join(dir, "kept.json"); // where apns.json is a link to
    writeFileSync(kept, "{}");
    symlinkSync(kept, join(dir, "apns.json"));
    writeFileSync(join(dir, "phones.json.5c0a.tmp"), "{}"); // and no phones.json yet
    writeFileSync(join(dir, "phones.json.md"), "notes");
    const secretPaths = [join(alias, "apns.json"), join(alias, "phones.json")];
    for (const p of [join(dir, "apns.json"), join(alias, "apns.json"), kept, join(dir, "phones.json.5c0a.tmp"), join(alias, "phones.json.5c0a.tmp")]) {
      expect(await readChatFilePreview(p, undefined, HOME, { secretPaths }), p).toMatchObject({ kind: "error", message: "Config files can't be previewed." });
    }
    expect(await readChatFilePreview(join(dir, "phones.json.md"), undefined, HOME, { secretPaths })).toMatchObject({ kind: "text" });
  });
});
