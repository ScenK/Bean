import type { LiveCli } from "@bean/core";
import { AGENT_NAMES } from "../../shared/AgentAvatar.js";
import type { AgentId } from "../../shared/chat-types.js";
import type { AgentState } from "./agent-mode.js";
import { slashInsert, slashPick } from "./slash-commands.js";

// The composer's `@agent` addressing (#1450) — pure, so it tests without a DOM. Only a leading
// mention routes a submission; `@claude` mid-sentence is plain text to whoever is addressed now
// (telling Bean "have @claude research it" goes to Bean). Agent output is never parsed for these.

const AGENTS: readonly AgentId[] = ["bean", "claude", "codex", "opencode", "agy"];
const asAgent = (word: string | undefined): AgentId | undefined =>
  AGENTS.find((a) => a === word?.toLowerCase());

export type MentionResolution = { kind: "agent"; agent: AgentId; rest: string } | { kind: "error"; error: string };

export const ONE_AGENT_AT_A_TIME = "Message one agent at a time — send it to each separately.";

/** A submission's leading `@agent`: bare = switch the addressee, `@agent <ask>` = switch and send
 * (`rest` may itself be a `/skill …`, parsed after the mention). `@a @b …` is refused. undefined =
 * no leading agent mention (an unknown `@name` too) — plain text. Installed-ness is the caller's check. */
export function resolveMention(text: string): MentionResolution | undefined {
  const m = /^@(\S+)(?:\s+([\s\S]*))?$/.exec(text.trim());
  const agent = asAgent(m?.[1]);
  if (!m || !agent) return undefined;
  const rest = (m[2] ?? "").trim();
  if (asAgent(/^@(\S+)/.exec(rest)?.[1])) return { kind: "error", error: ONE_AGENT_AT_A_TIME };
  return { kind: "agent", agent, rest };
}

/** The `@word` the caret sits right after ("" = none) — what the `@` menu filters on. At the
 * composer's start a pick addresses; mid-text it only completes the name (`mentionInsert`). */
/** Who a draft reaches if sent now — the composer's destination strip and the send path both use
 * this, so the strip never names a recipient the send won't reach. `switches` = a leading `@agent`
 * other than the current addressee (it stays the addressee afterwards); `bare` = nothing after it
 * (a switch, no message). A malformed mention reaches no one. */
export function routeOf(draft: string, mode: AgentId): { to: AgentId; switches: boolean; bare: boolean } | undefined {
  const m = resolveMention(draft);
  if (m?.kind === "error") return undefined;
  if (!m) return { to: mode, switches: false, bare: !draft.trim() };
  return { to: m.agent, switches: m.agent !== mode, bare: !m.rest };
}

export function mentionToken(value: string, caret: number): string {
  return /(?:^|\s)(@\S*)$/.exec(value.slice(0, caret))?.[1] ?? "";
}

export interface MentionEntry { agent: AgentId; command: string; caption: string; state?: AgentState }

/** The `@` menu for the typed token (`@`, `@co`): Bean plus the enabled live agents whose id or
 * name starts with what's typed, Bean first; each agent with its live `state` badge when known (#1453). */
export function mentionMenu(token: string, agents: readonly LiveCli[], states: Partial<Record<LiveCli, AgentState>> = {}): MentionEntry[] {
  if (!token.startsWith("@")) return [];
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

// --- Anywhere `@mention` scanner (#1509). Pure and dormant: submission and the `@` menu still use
// `resolveMention` / `mentionToken` until anywhere-routing activates (#1512).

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

/** The anywhere `@word` the caret sits right after ("" = none): opens after start, whitespace,
 * punctuation, CJK or `＠`, and stays closed mid-identifier, escaped, or inside code/quotes —
 * the same rules as `parseMentions`. Wired into the `@` menu by #1512. */
export function mentionTokenAnywhere(value: string, caret: number): string {
  const before = value.slice(0, caret);
  const m = /[@＠][A-Za-z]*$/.exec(before);
  if (!m || !boundaryBefore(before, m.index)) return "";
  return scan(before).guarded.some(([s, e]) => m.index >= s && m.index < e) ? "" : m[0];
}
