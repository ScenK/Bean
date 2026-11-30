import { describe, expect, test } from "vitest";
import { QUOTE_MAX, QUOTE_TRIMMED, quoteBlock, quoteWithReply } from "../src/chatops/quote-block.js";

const h = { emoji: "🖥", label: "Scen" };

describe("quoteBlock", () => {
  test("quotes every line under a bold header, never `>>>`", () => {
    const out = quoteBlock(h, "first\n\nthird");
    expect(out).toBe("> 🖥 **Scen**\n> first\n> \n> third");
    expect(out).not.toContain(">>>");
  });

  test("escapes markdown and mention controls, leaves URLs as typed", () => {
    const out = quoteBlock({ emoji: "📱", label: "*Sc_en*" }, "**bold** <@123> @everyone @here\n# head\n- item\n1. one\n>>> all\nsee https://a.com/x_y-z");
    expect(out.split("\n")).toEqual([
      "> 📱 **\\*Sc\\_en\\***",
      "> \\*\\*bold\\*\\* \\<@123\\> @​everyone @​here",
      "> \\# head",
      "> \\- item",
      "> 1\\. one",
      "> \\>\\>\\> all",
      "> see https://a.com/x_y-z",
    ]);
  });

  test("keeps the start of long text and marks the cut", () => {
    const out = quoteBlock(h, "a".repeat(QUOTE_MAX + 10));
    expect(out).toBe(`> 🖥 **Scen**\n> ${"a".repeat(QUOTE_MAX)}${QUOTE_TRIMMED}`);
    expect(quoteBlock(h, "a".repeat(QUOTE_MAX))).not.toContain(QUOTE_TRIMMED);
  });

  test("the reply follows a blank line, outside the quote", () => {
    expect(quoteWithReply(h, "hi", "**hello** back")).toBe("> 🖥 **Scen**\n> hi\n\n**hello** back");
  });
});
