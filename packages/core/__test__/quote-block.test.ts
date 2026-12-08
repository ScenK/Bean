import { describe, expect, test } from "vitest";
import { EXCERPT_ASK_MAX, EXCERPT_BUDGET, QUOTE_MAX, QUOTE_TRIMMED, deskExcerpt, mirrorReplyText, quoteBlock, quoteWithReply } from "../src/chatops/quote-block.js";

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

describe("deskExcerpt (#1189)", () => {
  const quoted = (block: string): number => block.split("\n").slice(1).map((l) => l.slice(2)).join("\n").replace(QUOTE_TRIMMED, "").length;

  test("a long ask and a long final each keep their part within the budget", () => {
    const out = deskExcerpt({ lastAsk: "q".repeat(5000), lastFinal: "f".repeat(5000) }, "Scen", "claude") ?? "";
    const [ask, final] = out.split("\n\n");
    expect(ask).toMatch(/^> 🖥 \*\*Scen\*\*\n> q+/);
    expect(final).toMatch(/^> 🤖 \*\*claude\*\*\n> f+/);
    expect(quoted(ask ?? "")).toBe(EXCERPT_ASK_MAX);
    expect(quoted(ask ?? "") + quoted(final ?? "")).toBe(EXCERPT_BUDGET);
  });

  test("a short ask leaves the rest of the budget to the final; either part alone; neither → undefined", () => {
    const out = deskExcerpt({ lastAsk: "hi", lastFinal: "f".repeat(5000) }, "Scen", "Bean") ?? "";
    expect(quoted(out.split("\n\n")[1] ?? "")).toBe(EXCERPT_BUDGET - 2);
    expect(deskExcerpt({ lastFinal: "done" }, "Scen", "Bean")).toBe("> 🤖 **Bean**\n> done");
    expect(deskExcerpt({ lastAsk: "hi", lastFinal: " " }, "Scen", "Bean")).toBe("> 🖥 **Scen**\n> hi");
    expect(deskExcerpt({}, "Scen", "Bean")).toBeUndefined();
  });
});

describe("mirrorReplyText (#1308)", () => {
  const desk = { emoji: "🖥", label: "You, at the desk" };
  const said = "buy milk_eggs\n- tomorrow";
  const replying = quoteBlock({ emoji: "↩️", label: "Replying to Bean" }, "earlier");

  test("strips the generated header blocks, stacked or alone, and keeps Bean's reply", () => {
    expect(mirrorReplyText(quoteWithReply(desk, said, "Noted."))).toBe("Noted.");
    expect(mirrorReplyText(`${replying}\n\n${quoteWithReply({ emoji: "📱", label: "You, on Teams" }, said, "Sure.")}`)).toBe("Sure.");
  });

  test("a reply's own blockquote is kept; any other blockquote is left alone", () => {
    expect(mirrorReplyText(quoteWithReply(desk, said, "> a quote\nmine"))).toBe("> a quote\nmine");
    expect(mirrorReplyText("> 💡 **Tip**\n> x\n\nbody")).toBe("> 💡 **Tip**\n> x\n\nbody");
    expect(mirrorReplyText("plain reply")).toBe("plain reply");
  });

  test("no reply left = the owner's words, unquoted and unescaped", () => {
    expect(mirrorReplyText(quoteBlock(desk, said))).toBe(said);
    expect(mirrorReplyText(`${replying}\n\n${quoteBlock(desk, "ping @everyone \\o/")}`)).toBe("ping @everyone \\o/");
  });
});
