import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { imageFileLinks, imageFileUrl, savedReplyText, withImageLinks, withoutImageLinks } from "../src/agent-image-links.js";

const ODD = "/Users/me/My Pics (v2)/#1 [draft] 100%.png";
const PLAIN = "/h/.codex/generated_images/t/a.png";

describe("agent image links (#1407)", () => {
  it("percent-encodes spaces, #, %, parentheses and brackets so the path round-trips", () => {
    const url = imageFileUrl(ODD);
    expect(url).not.toMatch(/[ #()[\]]/);
    expect(fileURLToPath(url)).toBe(ODD);
    const [, href] = /\]\((file:\/\/\/[^)]*)\)$/.exec(imageFileLinks([ODD]))!;
    expect(fileURLToPath(href!)).toBe(ODD);
  });

  it("removes exactly one suffix its own paths produced", () => {
    const own = "See [mine](file:///tmp/mine.png)";
    expect(withoutImageLinks(withImageLinks(own, [PLAIN]), [PLAIN])).toBe(own);
    expect(withoutImageLinks(withImageLinks("", [PLAIN]), [PLAIN])).toBe("");
    expect(withoutImageLinks(own, ["/tmp/mine.png"])).toBe(own); // no "\n\n" before it: the agent's, not ours
    expect(withoutImageLinks(withImageLinks(own, [PLAIN]), [ODD])).toBe(withImageLinks(own, [PLAIN]));
    // an agent answer that is exactly the generated link keeps it after one strip
    const agy = imageFileLinks([PLAIN]);
    expect(withoutImageLinks(withImageLinks(agy, [PLAIN]), [PLAIN])).toBe(agy);
  });

  it("reads a loosely-typed saved reply", () => {
    expect(savedReplyText(withImageLinks("hi", [PLAIN]), [PLAIN, 7])).toBe("hi");
    expect(savedReplyText(withImageLinks("hi", [PLAIN]), "nope")).toBe(withImageLinks("hi", [PLAIN]));
  });
});
