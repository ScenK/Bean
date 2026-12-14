import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LiveEvent } from "@bean/host";
import { imageFileLinks, imageFileUrl, loadAgentImages, withoutImageLinks } from "../src/renderer/components/chat/agent-images.js";
import { applyLiveEvent, chatTurns } from "../src/renderer/components/chat/agent-mode.js";
import { IMAGE_PLACEHOLDER, normalizeForSave, restoreItems } from "../src/renderer/components/chat/chat-thread.js";
import type { ChatItem } from "../src/renderer/shared/chat-types.js";

const ODD = "/Users/me/My Pics (v2)/#1 [draft] 100%.png";
const PLAIN = "/h/.codex/generated_images/t/a.png";
const DATA = "data:image/png;base64,AAAA";

const turn = (images?: string[]): LiveEvent =>
  ({ type: "turn", sessionId: "s1", agent: "codex", mountId: "m1", seq: 3, result: "Here you go.", ...(images ? { images } : {}) });
const streaming: ChatItem = { kind: "reply", id: "r1", text: "", display: "Drawing…", agent: "codex", session: "s1", tail: [], streaming: true };

describe("agent image links", () => {
  it("percent-encodes spaces, #, %, parentheses and brackets so the path round-trips", () => {
    const url = imageFileUrl(ODD);
    expect(url).not.toMatch(/[ #()[\]]/);
    expect(fileURLToPath(url)).toBe(ODD);
    const [, href] = /\]\((file:\/\/\/[^)]*)\)$/.exec(imageFileLinks([ODD]))!;
    expect(fileURLToPath(href!)).toBe(ODD);
  });

  it("strips only a trailing block of image links", () => {
    expect(withoutImageLinks(`Done.\n\n${imageFileLinks([ODD, PLAIN])}`)).toBe("Done.");
    expect(withoutImageLinks(imageFileLinks([PLAIN]))).toBe("");
    const report = "Done.\n\n[report.md](file:///tmp/report.md)";
    expect(withoutImageLinks(report)).toBe(report);
  });
});

describe("live turn with images", () => {
  it("stores the paths on the reply the moment the turn lands", () => {
    const [reply] = applyLiveEvent([streaming], turn([PLAIN]), () => "x");
    expect(reply).toMatchObject({ id: "r1", agentImages: [PLAIN], streaming: false });
    expect(applyLiveEvent([streaming], turn(), () => "x")[0]).not.toHaveProperty("agentImages");
  });

  it("saves the paths as file links (never data URLs), before or after the thumbnails load, stably", () => {
    const [landed] = applyLiveEvent([streaming], turn([ODD, PLAIN]), () => "x");
    const loaded = { ...landed!, images: [{ path: PLAIN, dataUrl: DATA }] } as ChatItem;
    for (const item of [landed!, loaded]) {
      const saved = normalizeForSave([item]);
      const json = JSON.stringify(saved);
      expect(json).not.toContain("data:");
      expect(json).not.toContain(IMAGE_PLACEHOLDER);
      expect(saved[0]).not.toHaveProperty("agentImages");
      const links = imageFileLinks([ODD, PLAIN]);
      expect(saved[0]).toMatchObject({ text: `Here you go.\n\n${links}`, display: `Drawing…\n\nHere you go.\n\n${links}` });
      // restore → save again changes nothing
      const back = restoreItems(JSON.parse(json));
      expect(normalizeForSave(back)).toEqual(back);
      expect({ ...back[0], id: "" }).toEqual({ ...saved[0], id: "" });
      // the model never sees the links
      expect(chatTurns(back)).toEqual([{ role: "assistant", content: "[Codex] Here you go." }]);
    }
  });

  it("keeps Bean's own image placeholder", () => {
    const bean: ChatItem = { kind: "reply", id: "b", text: "Made it.", images: [{ path: "/x.png", dataUrl: DATA }] };
    expect(normalizeForSave([bean])[0]).toMatchObject({ text: `Made it.\n${IMAGE_PLACEHOLDER}` });
  });
});

describe("loadAgentImages", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("loads one at a time and skips a failed, missing or too-large preview", async () => {
    let inFlight = 0;
    const chatPreviewFile = vi.fn(async (raw: string) => {
      expect(++inFlight).toBe(1);
      await Promise.resolve();
      inFlight--;
      const path = fileURLToPath(raw);
      if (path === PLAIN) return { kind: "image", path, name: "a.png", ext: ".png", size: 4, dataUrl: DATA };
      if (path === "/gone.png") throw new Error("ipc");
      return { kind: "binary", path, name: "big.png", ext: ".png", size: 9e9, reason: "too-large" };
    });
    vi.stubGlobal("window", { bean: { chatPreviewFile } });
    const got: unknown[] = [];
    await loadAgentImages(["/big.png", "/gone.png", PLAIN], "m1", (img) => got.push(img));
    expect(chatPreviewFile.mock.calls.map((c) => c[1])).toEqual(["m1", "m1", "m1"]);
    expect(got).toEqual([{ path: PLAIN, dataUrl: DATA }]);
  });
});
