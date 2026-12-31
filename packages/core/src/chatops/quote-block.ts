// The shared layout for text Bean mirrors into a chat on someone's behalf (the desk echo, later the
// Home ↔ owner-DM mirror): the words as a markdown quote under a bold header, then — outside the
// quote — Bean's reply. Discord groups consecutive same-author messages, so without the quote the
// mirrored words and the reply read as one wall of text.

import { DEVICES, type DeviceKind } from "../chat-transcript.js";

/** Past this many characters the quoted text keeps its start and ends with `QUOTE_TRIMMED`. */
export const QUOTE_MAX = 1_500;
export const QUOTE_TRIMMED = "…(full text in Bean)";

export interface QuoteHeader {
  emoji: string;
  label: string;
}

/** The header over words typed in Bean on `device` (undefined = not known): the owner's own DM says "You", a shared
 * thread names them. */
export function deskHeader(device: DeviceKind | undefined, ownerName?: string): QuoteHeader {
  const on = device && DEVICES[device];
  return {
    emoji: device === "ios" || device === "ipad" ? "📱" : "🖥",
    label: ownerName === undefined ? `You, ${on ? `on ${on}` : "in Bean"}` : `${ownerName} · ${on ? `from ${on}` : "in Bean"}`,
  };
}

// Inline markdown (Discord, Teams) and the `<@id>` / `<at>` mention markup; a backslash makes each literal.
const INLINE = /[\\`*_~|<>[\]]/g;
// Block markers only count at a line's start (heading / Discord `-#` subtext, lists).
const LINE_START = /^(\s*)([#+-])/;
const LINE_START_NUM = /^(\s*\d+)([.)])/;
// URLs pass through as typed: a backslash inside one breaks the link.
const URL_RE = /(https?:\/\/[^\s<>]+)/;

/** `text` with markdown and mention controls made literal: punctuation backslash-escaped, and
 * `@everyone` / `@here` broken with a zero-width space (the platform's own mention parse is a
 * separate layer — a `mirror` send also turns it off). */
export function escapeQuoted(text: string): string {
  return text.split("\n").map((line) => line
    .split(URL_RE)
    .map((part, i) => i % 2 ? part : part.replace(INLINE, "\\$&").replace(/@(everyone|here)\b/gi, "@\u200b$1"))
    .join("")
    .replace(LINE_START, "$1\\$2")
    .replace(LINE_START_NUM, "$1\\$2")).join("\n");
}

/** `> <emoji> **<label>**` then every line of `text` (escaped, trimmed past `max` characters)
 * prefixed with `> `. Never `>>>`: that quotes the rest of the message, reply included. */
export function quoteBlock(header: QuoteHeader, text: string, max = QUOTE_MAX): string {
  const chars = Array.from(text.replace(/\r\n?/g, "\n"));
  const trimmed = chars.length > max;
  const body = escapeQuoted(chars.slice(0, max).join("").trimEnd()) + (trimmed ? QUOTE_TRIMMED : "");
  return [`> ${header.emoji} **${escapeQuoted(header.label)}**`, ...body.split("\n").map((line) => `> ${line}`)].join("\n");
}

/** The quote, a blank line (it ends the quote), then `reply` as is. */
export function quoteWithReply(header: QuoteHeader, text: string, reply: string): string {
  return `${quoteBlock(header, text)}\n\n${reply}`;
}

/** Continue in Discord's excerpt (#1189): characters of quoted text it spends, ask and final together. */
export const EXCERPT_BUDGET = 1_800;
/** The ask's own cap, so a long final can't crowd it out. */
export const EXCERPT_ASK_MAX = 400;

/** The last ask (quoted under `askBy`) and the last final (quoted under `finalBy`), each trimmed on
 * its own within `EXCERPT_BUDGET`. Undefined when both are empty. */
export function deskExcerpt(
  e: { lastAsk?: string; lastFinal?: string }, askBy: string, finalBy: string,
): string | undefined {
  const askText = e.lastAsk?.trim() ?? "";
  const finalText = e.lastFinal?.trim() ?? "";
  const ask = askText ? quoteBlock({ emoji: "🖥", label: askBy }, askText, EXCERPT_ASK_MAX) : undefined;
  const finalMax = EXCERPT_BUDGET - Math.min(Array.from(askText).length, EXCERPT_ASK_MAX);
  const final = finalText ? quoteBlock({ emoji: "🤖", label: finalBy }, finalText, finalMax) : undefined;
  return [ask, final].filter(Boolean).join("\n\n") || undefined;
}

// A generated mirror header line: 🖥 / 📱 Bean on a computer / phone or the other DM, ↩️ the quoted message (#1308).
const MIRROR_HEADER = /^> (?:🖥|📱|↩)️? \*\*.*\*\*$/u;

/** A reacted mirror's own words (#1308): the leading generated header blocks (`MIRROR_HEADER` plus
 * their `> ` lines, stacked with blank lines between) stripped, leaving Bean's reply — any other
 * blockquote is kept. Nothing left = the last block's quoted text, unquoted and unescaped. */
export function mirrorReplyText(text: string): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  let i = 0;
  let quoted: string[] = [];
  while (MIRROR_HEADER.test(lines[i] ?? "")) {
    quoted = [];
    for (i++; lines[i]?.startsWith(">"); i++) quoted.push(lines[i]!.replace(/^> ?/, ""));
    while (lines[i]?.trim() === "") i++;
  }
  if (i === 0) return text;
  const rest = lines.slice(i).join("\n").trim();
  // escapeQuoted's inverse: drop the backslashes and the zero-width break in @everyone / @here.
  return rest || quoted.join("\n").replace(/\\([\\`*_~|<>[\]#+\-.)])/g, "$1").replace(/@​/g, "@").trim();
}
