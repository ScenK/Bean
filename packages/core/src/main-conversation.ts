import { openDb } from "./db.js";
import type { ChatTurn } from "./converse.js";
import { mapSyncedTurn, type SyncedChatRow } from "./chatops/transcript.js";
import { formatSummaryBlock } from "./chatops/compact.js";
import { parseRepliedBlock } from "./chatops/ambient.js";
import { parseFeedbackLine } from "./chatops/reactions.js";
import type { LiveCli } from "./live-session.js";
import { LIVE_AGENT_NAMES } from "./handoff.js";
import { headTail } from "./prompt.js";

// One conversation across the desktop and the owner's DMs (#995): its model history is one
// chatops_turns log under a fixed id, shared by every surface. Dark until the cutover marker is
// written (#999, in the same transaction as the fold of the old histories): before it, Home keeps
// its renderer-built history and nothing reads or writes this log.

/** The main conversation's id in chatops_turns. Never a chatops transport id (those are prefixed). */
export const MAIN_CONVERSATION_ID = "main";

/** The cutover marker's key in memory_meta (plain KV): present = every surface uses the log. */
export const MAIN_CUTOVER_KEY = "mainConversationCutoverAt";

export function mainCutover(file: string): boolean {
  return openDb(file).prepare("SELECT 1 FROM memory_meta WHERE key = ?").get(MAIN_CUTOVER_KEY) !== undefined;
}

/** How long a quiet spell must be for a desktop message to carry the gap marker (#977) — the
 * renderer's GAP_MS, judged host-side from the log for the main conversation. */
export const CHAT_GAP_MS = 3 * 60 * 60 * 1000;

/** A desktop turn for the main log: `key` is the renderer's stable item id (plus a card's state), so
 * a re-sent delta appends once. Posts and pulled DM rows never ride as one. `display` (#1187) is what
 * the owner's DMs show when the turn is newly stored (a live final in full, a card's outcome line) —
 * never written to model history. */
export interface KeyedTurn { key: string; role: "user" | "assistant"; content: string; display?: string }

// A card key carries its record line (catalog names only), so this is roomy.
const MAX_KEY = 1000;
/** A `display` past this is dropped (the turn still lands); the DM senders chunk anything shorter. */
export const MAX_DISPLAY_CHARS = 20_000;

/** A shell's delta, checked: an array (else throws) of keyed user/assistant turns. A malformed entry
 * or an over-long key is dropped, not fatal — one bad card line must not stop Home from saving. A
 * non-string, empty or oversized `display` is dropped alone. */
export function checkKeyedTurns(v: unknown): KeyedTurn[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) throw new Error("malformed chat turns");
  return v.flatMap((t): KeyedTurn[] => {
    const o = t as Partial<KeyedTurn> | null;
    if (!(o && typeof o.key === "string" && o.key && o.key.length <= MAX_KEY && typeof o.content === "string"
      && (o.role === "user" || o.role === "assistant"))) return [];
    const display = typeof o.display === "string" && o.display.trim() && o.display.length <= MAX_DISPLAY_CHARS ? o.display : undefined;
    return [{ key: o.key, role: o.role, content: o.content, ...(display ? { display } : {}) }];
  });
}

/** A desktop turn's idempotency key in the log. */
export const desktopTurnKey = (key: string): string => `desktop:${key}`;
/** Counts `turnKeys` as on a conversation's log already, as compaction does with the ones it folded: a delta that names them adds nothing. */
export function markTurnsLogged(file: string, conversationId: string, turnKeys: readonly string[]): void {
  openDb(file).prepare("INSERT OR IGNORE INTO chatops_compacted_keys (conversation_id, turn_key) SELECT ?, value FROM json_each(?)").run(conversationId, JSON.stringify(turnKeys));
}
/** A delivered outbox message's idempotency key in the log (#998). */
export const deliveryTurnKey = (deliveryId: string): string => `delivery:${deliveryId}`;
/** A drained Home post's idempotency key in the log. */
export const postTurnKey = (postId: string): string => `post:${postId}`;

/** A bound chat's agent session rows (#1583), appended by the host: each final under `live:<session>:<n>`
 * (`n` = its `turn` event's count), the session's end under `live:<session>:end`. Bean's own id, not the CLI's. */
export const liveTurnKey = (sessionId: string, n: number | "end"): string => `live:${sessionId}:${n}`;
// The renderer's AGENT_FINAL_CHARS: the log holds an agent's final as the desk's own history would.
const LIVE_FINAL_CHARS = 16_000;
/** An agent's final as a bound log row — the renderer's `[Claude Code] …` history form. Undefined when blank. */
export function liveFinalTurn(cli: LiveCli, text: string): string | undefined {
  const t = text.trim();
  return t ? `[${LIVE_AGENT_NAMES[cli]}] ${headTail(t, LIVE_FINAL_CHARS, (n) => `…[${n} chars omitted]`)}` : undefined;
}
/** A bound session's end (idle/exit, or a crash with its error) as a bound log row. */
export const liveEndTurn = (cli: LiveCli, error?: string): string =>
  `[${LIVE_AGENT_NAMES[cli]} ${error === undefined ? "session ended" : `stopped unexpectedly: ${error}`}]`;
const LIVE_NAMED = new Map(Object.entries(LIVE_AGENT_NAMES).map(([cli, name]) => [name, cli as LiveCli]));

/** One owner-DM log entry as a desktop display row (#1000): `seq` is its log identity (the shell
 * dedupes by it), `via` the surface that wrote it. `quote` (#1307): the message an owner line replied
 * to on its platform, read from the replied-to block saved just before it. */
export interface MainDmRow {
  seq: number; via: "discord" | "teams"; row: SyncedChatRow; quote?: DmQuote;
  /** When the log stored it (ISO) — the desk's bubble time. Absent from an older core. */
  at?: string;
  /** A bound log's `live:` row (#1575): its key, so the desk dedupes it against its own items. */
  turnKey?: string;
}

/** A DM-native reply's quoted message, as the desktop captions it. */
export interface DmQuote { from: "bean" | "user"; text: string }

// The renderer's QUOTE_MAX: the IPC carries no more than the caption ever keeps.
const DM_QUOTE_MAX = 2000;

/** What a shell pulls for the main conversation past its cursor. `cursor` = the log's newest seq
 * (store it, pass it back). `trimmed` = compaction took entries past the old cursor, or more than
 * the pull's cap arrived — the shell shows its trim notice. `cutoverAt` = when the merge went live,
 * set on the first pull with a DM or a summary past the cursor (no DM at or before it). */
export interface MainSince { rows: MainDmRow[]; cursor: number; trimmed: boolean; cutoverAt?: string }

// One pull's display cap; compaction already bounds the log itself.
const MAX_PULL = 200;
const SUMMARY_PREFIX = formatSummaryBlock("");

/** A Discord thread bound to a desktop chat (conversation-bindings.ts), as its pull reads it. */
export interface BoundRef { conversationId: string; ownerName: string; liveCli?: LiveCli }

/** A bound pull's extras: `hasMore` = rows past the returned cursor (pull again); `reset` = the cursor
 * is past the log's newest seq (a `/new` restarted it): the caller resets its dedupe. */
export type BoundSince = MainSince & { hasMore?: boolean; reset?: true };

// Rows the desk wrote itself (or a drained post): never pulled back from a bound log.
const DESK_KEY = "(turn_key GLOB 'desktop:*' OR turn_key GLOB 'post:*')";
const LIVE_KEY = "turn_key GLOB 'live:*'";

/** The owner's DM exchanges in the main log after `cursor`: only `discord`/`teams` entries — never a
 * desktop turn (the shell has those), a post, or a summary (no surface). Seqs only grow (MAX + 1;
 * compaction reuses the lowest freed one for its summary), so a seq missing past the cursor means
 * compaction took it. Counts in SQL, only the capped rows' bodies read; one read transaction, so the
 * counts and the rows agree. With `ref`, a bound thread's log instead (boundSince). */
export function mainSince(file: string, cursor: number, ref?: BoundRef): BoundSince {
  if (ref) return boundSince(file, cursor, ref);
  const db = openDb(file);
  const from = Number.isSafeInteger(cursor) && cursor > 0 ? cursor : 0;
  const DM = "surface IN ('discord', 'teams')";
  db.exec("BEGIN");
  try {
    const stats = db.prepare(
      `SELECT MAX(seq) AS newest, COUNT(*) AS n, COALESCE(SUM(${DM}), 0) AS dms, ` +
        "COALESCE(SUM(surface IS NULL AND substr(content, 1, ?) = ?), 0) AS summaries " +
        "FROM chatops_turns WHERE conversation_id = ? AND seq > ?",
    ).get(SUMMARY_PREFIX.length, SUMMARY_PREFIX, MAIN_CONVERSATION_ID, from) as { newest: number | null; n: number; dms: number; summaries: number };
    const recent = db.prepare(
      `SELECT seq, role, content, surface, created_at FROM chatops_turns WHERE conversation_id = ? AND seq > ? AND ${DM} ORDER BY seq DESC LIMIT ?`,
    ).all(MAIN_CONVERSATION_ID, from, MAX_PULL) as unknown as Array<{ seq: number; role: string; content: string; surface: "discord" | "teams"; created_at: string }>;
    const earlierDm = db.prepare(`SELECT 1 FROM chatops_turns WHERE conversation_id = ? AND seq <= ? AND ${DM} LIMIT 1`).get(MAIN_CONVERSATION_ID, from);
    const meta = db.prepare("SELECT value FROM memory_meta WHERE key = ?").get(MAIN_CUTOVER_KEY) as { value: string } | undefined;
    const newest = stats.newest ?? from;
    // The bot saves a replied-to block right before the owner's line, on the same surface (#1307) —
    // possibly in an earlier pull, so read it regardless of the cursor. Rows from the desktop or the
    // other DM in between are skipped by the surface match. A deduped repeat block isn't re-saved, so
    // a second reply to the same message has no caption (known gap).
    const before = db.prepare(
      "SELECT content FROM chatops_turns WHERE conversation_id = ? AND seq < ? AND surface = ? ORDER BY seq DESC LIMIT 1",
    );
    const quoteFor = (seq: number, surface: string): DmQuote | undefined => quoteOf(before.get(MAIN_CONVERSATION_ID, seq, surface));
    const rows = recent.reverse().flatMap((r) => dmDisplay(r, { kind: "dm" }, "")
      .map((row): MainDmRow => {
        const quote = row.role === "user" ? quoteFor(r.seq, r.surface) : undefined;
        return { seq: r.seq, via: r.surface, row, at: r.created_at, ...(quote ? { quote } : {}) };
      }));
    // The cutover line goes with the first pull that has something for it to be about — the first DM
    // after the merge, or the folded summary — whatever desktop turns moved the cursor first. A fresh
    // install with no history gets none until its first DM.
    const line = !earlierDm && (stats.dms > 0 || stats.summaries > 0);
    return {
      rows, cursor: newest, trimmed: newest - from > stats.n || stats.dms > MAX_PULL,
      ...(meta && line ? { cutoverAt: meta.value } : {}),
    };
  } finally {
    db.exec("COMMIT");
  }
}

/** A replied-to block (#1307) as the caption of the owner line saved right after it. */
function quoteOf(prev: unknown): DmQuote | undefined {
  const block = prev ? parseRepliedBlock((prev as { content: string }).content) : undefined;
  if (!block) return undefined;
  const text = block.truncated ? `${block.text}…` : block.text;
  return { from: block.byBean ? "bean" : "user", text: text.length > DM_QUOTE_MAX ? `${text.slice(0, DM_QUOTE_MAX - 1)}…` : text };
}

// A 👍❤️👎 on a DM message (#1310) is display only here: a status row; the renderer adds the surface.
function dmDisplay(r: { role: string; content: string }, place: Parameters<typeof mapSyncedTurn>[1], ownerName: string): SyncedChatRow[] {
  const fb = r.role === "user" ? parseFeedbackLine(r.content) : undefined;
  return fb ? [{ role: "status", text: `${fb.glyph} on “${fb.excerpt}”` }]
    : mapSyncedTurn({ role: r.role as ChatTurn["role"], content: r.content }, place, ownerName);
}

/** A bound thread's log after `cursor`, ascending, ≤ MAX_PULL rows scanned per page (`cursor` = the
 * last one scanned; `hasMore` = more past it). Desk rows (`desktop:`/`post:` keys) and summaries are
 * left out; `live:` rows are the agent's, with their key; anything else — NULL-surface legacy rows
 * too — is Discord's, attributed through mapSyncedTurn with `ref`. No Home cutover line. */
function boundSince(file: string, cursor: number, ref: BoundRef): BoundSince {
  const db = openDb(file);
  const from = Number.isSafeInteger(cursor) && cursor > 0 ? cursor : 0;
  const id = ref.conversationId;
  db.exec("BEGIN");
  try {
    const newest = (db.prepare("SELECT MAX(seq) AS newest FROM chatops_turns WHERE conversation_id = ?").get(id) as { newest: number | null }).newest ?? 0;
    if (from > newest) return { rows: [], cursor: newest, trimmed: false, reset: true };
    const page = db.prepare(
      `SELECT seq, role, content, surface, turn_key, created_at, ${DESK_KEY} AS desk, ${LIVE_KEY} AS live FROM chatops_turns ` +
        "WHERE conversation_id = ? AND seq > ? ORDER BY seq LIMIT ?",
    ).all(id, from, MAX_PULL) as unknown as Array<{ seq: number; role: string; content: string; surface: string | null; turn_key: string | null; desk: number | null; live: number | null; created_at: string }>;
    const last = page[page.length - 1]?.seq ?? from;
    // The replied-to block just before an owner line, among Discord's rows only — at any seq, so a
    // quote saved on an earlier page still captions its line.
    const before = db.prepare(
      `SELECT content FROM chatops_turns WHERE conversation_id = ? AND seq < ? AND (turn_key IS NULL OR NOT (${DESK_KEY} OR ${LIVE_KEY})) ` +
        "ORDER BY seq DESC LIMIT 1",
    );
    const place = { kind: "thread" as const, ...(ref.liveCli ? { liveCli: ref.liveCli } : {}) };
    const summary = (r: { surface: string | null; content: string }): boolean => r.surface === null && r.content.startsWith(SUMMARY_PREFIX);
    const rows = page.flatMap((r): MainDmRow[] => {
      if (r.desk || summary(r)) return [];
      if (r.live) {
        // A desk session's end (#1583) is a status row; a final names its CLI (`[Claude Code] …`, liveFinalTurn);
        // Discord's own finals carry `[live session] ` and the thread's CLI.
        const named = /^\[([^\]]+?)\] /.exec(r.content);
        const cli = named ? LIVE_NAMED.get(named[1]!) : undefined;
        const text = mapSyncedTurn({ role: "assistant", content: r.content }, place, ref.ownerName)[0];
        const row: SyncedChatRow = r.turn_key!.endsWith(":end") ? { role: "status", text: r.content.replace(/^\[|\]$/g, "") }
          : cli ? { role: "agent", text: r.content.slice(named![0].length), agent: cli }
          : text?.role === "agent" ? text
          : { role: "agent", text: r.content, ...(ref.liveCli ? { agent: ref.liveCli } : {}) };
        return [{ seq: r.seq, via: "discord", row, at: r.created_at, turnKey: r.turn_key! }];
      }
      return dmDisplay(r, place, ref.ownerName).map((row): MainDmRow => {
        const quote = row.role === "user" ? quoteOf(before.get(id, r.seq)) : undefined;
        return { seq: r.seq, via: "discord", row, at: r.created_at, ...(quote ? { quote } : {}) };
      });
    });
    return {
      rows, cursor: last, trimmed: last - from > page.length,
      ...(last < newest ? { hasMore: true } : {}),
    };
  } finally {
    db.exec("COMMIT");
  }
}

/** What Bean said in the owner's DM at main-log `seq` (#1309), as Home shows it — undefined unless that
 * row is a discord/teams turn `mapSyncedTurn` reads as Bean's (not a live-agent final, a card record,
 * an owner line or a summary). Read fresh: compaction may have folded the seq away. */
export function mainDmBeanText(file: string, seq: number): string | undefined {
  if (!Number.isSafeInteger(seq) || seq <= 0) return undefined;
  const r = openDb(file).prepare(
    "SELECT role, content FROM chatops_turns WHERE conversation_id = ? AND seq = ? AND surface IN ('discord', 'teams')",
  ).get(MAIN_CONVERSATION_ID, seq) as { role: ChatTurn["role"]; content: string } | undefined;
  const rows = r ? mapSyncedTurn({ role: r.role, content: r.content }, { kind: "dm" }, "") : [];
  return rows.length === 1 && rows[0]!.role === "bean" ? rows[0]!.text : undefined;
}

// Home's pull cursor (#1000), kept beside the thread by the host (memory_meta, plain KV): the shell
// stores it with each save, so a reopened Home pulls only what it hasn't shown.
const HOME_CURSOR_KEY = "mainConversationHomeCursor";

export function homeMainCursor(file: string): number {
  const row = openDb(file).prepare("SELECT value FROM memory_meta WHERE key = ?").get(HOME_CURSOR_KEY) as { value: string } | undefined;
  const n = Number(row?.value);
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

export function setHomeMainCursor(file: string, cursor: number): void {
  if (!Number.isSafeInteger(cursor) || cursor < 0) return;
  openDb(file).prepare(
    "INSERT INTO memory_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(HOME_CURSOR_KEY, String(cursor));
}
