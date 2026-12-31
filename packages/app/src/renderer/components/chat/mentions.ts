import type { LiveCli } from "@bean/core";
import { AGENT_NAMES } from "../../shared/AgentAvatar.js";
import type { AgentId } from "../../shared/chat-types.js";
import type { AgentState } from "./agent-mode.js";
import { slashInsert, slashPick } from "./slash-commands.js";

// The composer's `@agent` addressing (#1450, anywhere since #1512) — pure, so it tests without a DOM.
// A mention anywhere outside code and quotes routes a submission (`parseMentions`); one recipient
// switches the addressee, two or more fan the message out to each once (and only take over from Bean). Agent output is never parsed for these.

const AGENTS: readonly AgentId[] = ["bean", "claude", "codex", "opencode", "agy"];

/** Who a draft reaches if sent now — the composer's destination strip and the send path both use
 * this, so the strip never names a recipient the send won't reach. `to` = the mentioned agents
 * (first-seen order), else the current addressee; `mentioned` = it named someone; `switches` = `to[0]` is
 * the addressee afterwards: one mention other than the addressee, or several agents without Bean while you talk to Bean;
 * `bare` = no message beside the mentions; `ask` = the text that goes out. */
export function routeOf(draft: string, mode: AgentId): { to: AgentId[]; ask: string; mentioned: boolean; switches: boolean; bare: boolean } {
  const p = parseMentions(draft);
  if (!p.recipients.length) return { to: [mode], ask: draft.trim(), mentioned: false, switches: false, bare: !draft.trim() };
  const switches = p.sticky ? p.recipients[0] !== mode : mode === "bean" && !!p.ask && !p.recipients.includes("bean");
  return { to: p.recipients, ask: p.ask, mentioned: true, switches, bare: !p.ask };
}

export interface MentionEntry { agent: AgentId; command: string; caption: string; state?: AgentState }

/** The `@` menu for the typed token (`@`, `@co`): Bean plus the enabled live agents whose id or
 * name starts with what's typed, Bean first; each agent with its live `state` badge when known (#1453). */
export function mentionMenu(token: string, agents: readonly LiveCli[], states: Partial<Record<LiveCli, AgentState>> = {}): MentionEntry[] {
  if (!/^[@＠]/.test(token)) return [];
  const q = token.slice(1).toLowerCase();
  return AGENTS.filter((a) => a === "bean" || agents.includes(a))
    .filter((a) => a.startsWith(q) || AGENT_NAMES[a].toLowerCase().startsWith(q))
    .map((a) => {
      const state = a === "bean" ? undefined : states[a];
      return { agent: a, command: `@${a}`, caption: AGENT_NAMES[a], ...(state ? { state } : {}) };
    });
}

/** A leading pick: `@agent` in place of the typed token, the draft behind it kept as the ask. */
export const mentionPick = slashPick;
/** A mid-text pick: the name completed in place plus a space; nothing is sent. */
export const mentionInsert = slashInsert;

// --- Anywhere `@mention` scanner (#1509), routing submissions and the `@` menu since #1512.

/** One recognized mention: a half-open UTF-16 range into the original draft. */
export interface MentionSpan { start: number; end: number; agent: AgentId }
export interface ParsedMentions { recipients: AgentId[]; ask: string; sticky: boolean; spans: MentionSpan[] }

const AT = /[@＠]/;
const NAME = /^(bean|claude|codex|opencode|agy)/i;
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const WORDISH = /[\p{L}\p{N}_]/u;
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;

/** The code point ending just before `i` (a whole surrogate pair when there is one). */
const charBefore = (text: string, i: number): string => {
  const two = text.slice(Math.max(0, i - 2), i);
  return /^[\uD800-\uDBFF][\uDC00-\uDFFF]$/.test(two) ? two : text.slice(i - 1, i);
};

/** An `@`/`＠` may open a mention after start, whitespace, punctuation or CJK — not after a word
 * char (`user@claude.ai`) or an escaping backslash. */
function boundaryBefore(text: string, i: number): boolean {
  if (i === 0) return true;
  const c = charBefore(text, i);
  return c !== "\\" && (CJK.test(c) || !WORDISH.test(c));
}

/** The agent named at `at` (the `@`/`＠` index) and the mention's end, when the name is followed by
 * end, whitespace, punctuation or CJK — never `/`, `-`, `_`, a word char, or `.` + alphanumeric. */
function nameAt(text: string, at: number): { agent: AgentId; end: number } | undefined {
  const m = NAME.exec(text.slice(at + 1, at + 9));
  if (!m) return undefined;
  const end = at + 1 + m[0].length;
  const next = String.fromCodePoint(text.codePointAt(end) ?? 32);
  if (/[/\-_]/.test(next) || (WORDISH.test(next) && !CJK.test(next))) return undefined;
  if (next === "." && /[A-Za-z0-9]/.test(text.charAt(end + 1))) return undefined;
  return { agent: m[1]!.toLowerCase() as AgentId, end };
}

/** Index just past the backtick run of exactly `k` closing an inline code span opened before `from`,
 * searched up to `stop` (the line's end). */
function closingRun(text: string, from: number, k: number, stop: number): number {
  for (let j = text.indexOf("`", from); j !== -1 && j < stop; j = text.indexOf("`", j)) {
    let e = j;
    while (text[e] === "`") e++;
    if (e - j === k) return e;
    j = e;
  }
  return -1;
}

/** One pass over the draft: mention spans, escape backslashes (`\@claude`) and the protected
 * (code / quote) ranges. Fenced blocks, quote lines and inline backtick spans of any run length
 * are skipped; an unterminated fence or span (inline spans close on their own line) protects through EOF, so a half-typed code block
 * never routes. */
function scan(text: string): { spans: MentionSpan[]; escapes: number[]; guarded: Array<[number, number]> } {
  const spans: MentionSpan[] = [];
  const escapes: number[] = [];
  const guarded: Array<[number, number]> = [];
  const lineEnd = (i: number): number => { const e = text.indexOf("\n", i); return e === -1 ? text.length : e; };
  let i = 0;
  let lineStart = true;
  while (i < text.length) {
    if (lineStart) {
      const line = text.slice(i, lineEnd(i));
      const fence = FENCE_OPEN.exec(line);
      if (fence && !(fence[1]![0] === "`" && line.slice(fence[0].length).includes("`"))) {
        const mark = fence[1]!;
        const close = new RegExp(`^ {0,3}${mark[0] === "`" ? "`" : "~"}{${mark.length},}\\s*$`);
        let j = lineEnd(i);
        while (j < text.length && !close.test(text.slice(j + 1, lineEnd(j + 1)))) j = lineEnd(j + 1);
        const end = j < text.length ? lineEnd(j + 1) : text.length;
        guarded.push([i, end]);
        i = end;
        continue;
      }
      if (/^\s*>/.test(line)) {
        guarded.push([i, i + line.length]);
        i += line.length;
        continue;
      }
    }
    const c = text[i]!;
    lineStart = c === "\n";
    if (c === "`") {
      let k = i;
      while (text[k] === "`") k++;
      // Closed on this line only, so a span never ends inside a later fence or quote; else through EOF.
      const close = closingRun(text, k, k - i, lineEnd(i));
      const end = close === -1 ? text.length : close;
      guarded.push([i, end]);
      lineStart = text[end - 1] === "\n";
      i = end;
      continue;
    }
    if (c === "\\" && AT.test(text[i + 1] ?? "") && boundaryBefore(text, i) && nameAt(text, i + 1)) {
      escapes.push(i);
      i += 2;
      continue;
    }
    if (AT.test(c) && boundaryBefore(text, i)) {
      const hit = nameAt(text, i);
      if (hit) {
        spans.push({ start: i, end: hit.end, agent: hit.agent });
        i = hit.end;
        continue;
      }
    }
    i++;
  }
  return { spans, escapes, guarded };
}

const LIST_SEP = /[\s,，、;；:：]/;

/** Every `@agent` in a draft, anywhere outside code and quotes. `recipients` dedupes in first-seen
 * order; `ask` drops only the leading and trailing mention-only clusters (with their separators),
 * keeps interior mentions verbatim, and unescapes `\@agent`. `sticky` = exactly one recipient. */
export function parseMentions(text: string): ParsedMentions {
  const { spans, escapes } = scan(text);
  const recipients = [...new Set(spans.map((s) => s.agent))];
  const byStart = new Map(spans.map((s) => [s.start, s]));
  const byEnd = new Map(spans.map((s) => [s.end, s]));
  const skipFwd = (i: number): number => { while (i < text.length && LIST_SEP.test(text[i]!)) i++; return i; };
  const skipBack = (i: number): number => { while (i > 0 && LIST_SEP.test(text[i - 1]!)) i--; return i; };
  let from = 0;
  for (let s = byStart.get(skipFwd(0)); s; s = byStart.get(from)) from = skipFwd(s.end);
  let to = text.length;
  for (let s = byEnd.get(skipBack(text.length)); s; s = byEnd.get(to)) to = skipBack(s.start);
  let ask = "";
  for (let i = from; i < Math.max(from, to); i++) if (!escapes.includes(i)) ask += text[i];
  return { recipients, ask: ask.trim(), sticky: recipients.length === 1, spans };
}

/** A draft that resends `text` to Bean only (#1513's Edit & resend): `@bean`, then `text` with every
 * mention escaped in that final context (`\@agent`) — a line that only starts with `>` or a fence keeps
 * its own line, so its protection survives the prefix. */
export function beanOnlyDraft(text: string): string {
  const head = /^\s*(>|```|~~~)/.test(text) ? "@bean\n" : "@bean ";
  let out = `${head}${text}`;
  for (const s of scan(out).spans.reverse()) if (s.start >= head.length) out = `${out.slice(0, s.start)}\\${out.slice(s.start)}`;
  return out;
}

/** The anywhere `@word` the caret sits right after ("" = none): opens after start, whitespace,
 * punctuation, CJK or `＠`, and stays closed mid-identifier, escaped, or inside code/quotes —
 * the same rules as `parseMentions`. What the `@` menu filters on. */
export function mentionTokenAnywhere(value: string, caret: number): string {
  const before = value.slice(0, caret);
  const m = /[@＠][A-Za-z]*$/.exec(before);
  if (!m || !boundaryBefore(before, m.index)) return "";
  return scan(before).guarded.some(([s, e]) => m.index >= s && m.index < e) ? "" : m[0];
}
