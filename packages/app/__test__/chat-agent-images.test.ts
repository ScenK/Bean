import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LiveEvent } from "@bean/host";
import { imageFileLinks, imageFileUrl, loadAgentImages, validAgentImages } from "../src/renderer/components/chat/agent-images.js";
import { applyLiveEvent, chatTurns, handoffItems } from "../src/renderer/components/chat/agent-mode.js";
import { IMAGE_PLACEHOLDER, THREAD_TEXT_MAX, normalizeForSave, restoreItems } from "../src/renderer/components/chat/chat-thread.js";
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

  it("restores only absolute, control-free paths, at most 4", () => {
    expect(validAgentImages([PLAIN, "rel.png", 7, "/a\nb.png", "/1", "/2", "/3", "/4"])).toEqual({ agentImages: [PLAIN, "/1", "/2", "/3"] });
    expect(validAgentImages("nope")).toEqual({});
    expect(validAgentImages(["x"])).toEqual({});
  });
});

describe("live turn with images", () => {
  it("stores the paths on the reply the moment the turn lands", () => {
    const [reply] = applyLiveEvent([streaming], turn([PLAIN]), () => "x");
    expect(reply).toMatchObject({ id: "r1", agentImages: [PLAIN], streaming: false });
    expect(applyLiveEvent([streaming], turn(), () => "x")[0]).not.toHaveProperty("agentImages");
  });

  it("saves the paths and their links (never data URLs), before or after the thumbnails load, stably", () => {
    const [landed] = applyLiveEvent([streaming], turn([ODD, PLAIN]), () => "x");
    const loaded = { ...landed!, images: [{ path: PLAIN, dataUrl: DATA }] } as ChatItem;
    const links = imageFileLinks([ODD, PLAIN]);
    for (const item of [landed!, loaded]) {
      const saved = normalizeForSave([item]);
      const json = JSON.stringify(saved);
      expect(json).not.toContain("data:");
      expect(json).not.toContain(IMAGE_PLACEHOLDER);
      // an older shell (no agentImages) and thread search see the links in the text itself
      expect(saved[0]).toMatchObject({ text: `Here you go.\n\n${links}`, display: `Drawing…\n\nHere you go.\n\n${links}`, agentImages: [ODD, PLAIN] });
      expect(saved[0]).not.toHaveProperty("images");
      // in memory the text is the agent's own again; saving it again gives the same thread
      const back = restoreItems(JSON.parse(json));
      expect(back[0]).toMatchObject({ text: "Here you go.", display: "Drawing…\n\nHere you go.", agentImages: [ODD, PLAIN] });
      expect(normalizeForSave(back).map((it) => ({ ...it, id: "" }))).toEqual(saved.map((it) => ({ ...it, id: "" })));
      // the model and the next agent never see the paths
      expect(chatTurns(back)).toEqual([{ role: "assistant", content: "[Codex] Here you go." }]);
      expect(JSON.stringify(handoffItems(back))).not.toContain("generated_images");
    }
  });

  it("keeps every link through repeated save/restore at the text limit", () => {
    const long = "x".repeat(THREAD_TEXT_MAX - 10);
    const reply: ChatItem = { kind: "reply", id: "r", text: long, display: `progress\n\n${long}`, agent: "codex", agentImages: [ODD] };
    const first = normalizeForSave([reply]).map((it) => ({ ...it, id: "" }));
    expect(first[0]).toMatchObject({ text: `${long}\n\n${imageFileLinks([ODD])}` });
    let items: ChatItem[] = first;
    for (let i = 0; i < 3; i++) items = normalizeForSave(restoreItems(JSON.parse(JSON.stringify(items)))).map((it) => ({ ...it, id: "" }));
    expect(items).toEqual(first);
  });

  it("keeps an agent answer that is exactly its generated image's link through save/restore", () => {
    const agy = imageFileLinks([PLAIN]);
    const reply: ChatItem = { kind: "reply", id: "r", text: agy, agent: "agy", agentImages: [PLAIN] };
    const back = restoreItems(JSON.parse(JSON.stringify(normalizeForSave([reply]))));
    expect(back[0]).toMatchObject({ text: agy, agentImages: [PLAIN] });
    expect(chatTurns(back)).toEqual([{ role: "assistant", content: `[Antigravity] ${agy}` }]);
  });

  it("keeps Bean's own image placeholder", () => {
    const bean: ChatItem = { kind: "reply", id: "b", text: "Made it.", images: [{ path: "/x.png", dataUrl: DATA }] };
    expect(normalizeForSave([bean])[0]).toMatchObject({ text: `Made it.\n${IMAGE_PLACEHOLDER}` });
  });
});

describe("delegate card with images (#1408)", () => {
  it("saves the paths only — no data URLs — and restores them for the card's links", () => {
    const card: ChatItem = {
      kind: "delegate", id: "d", proposal: { projectPath: "/p", instruction: "draw", composedPrompt: "draw" }, state: "failed", tail: [],
      error: "exited", agentImages: [ODD, PLAIN, "rel.png"], images: [{ path: PLAIN, dataUrl: DATA }],
    };
    const saved = normalizeForSave([card]);
    expect(JSON.stringify(saved)).not.toContain("data:");
    expect(saved[0]).toMatchObject({ agentImages: [ODD, PLAIN] });
    expect(saved[0]).not.toHaveProperty("images");
    expect(restoreItems(JSON.parse(JSON.stringify(saved)))[0]).toMatchObject({ kind: "delegate", state: "failed", agentImages: [ODD, PLAIN] });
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
