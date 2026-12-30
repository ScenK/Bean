// packages/core/src/home-posts.ts
// Sprout posts for the desktop's Home chat (#959): `sinks.home` leaves one row per delivered run
// in `bean.db`'s `home_posts`; a shell drains the pending ones into its Home transcript. Written
// only by the scheduler-lease holder (routine-host.ts).
import { randomUUID } from "node:crypto";
import { THREAD_TEXT_MAX } from "./chat-transcript.js";
import { openDb } from "./db.js";
import { saveDesktopChat, type DesktopChatInput } from "./desktop-chats.js";
import { insertTurn } from "./chatops/conversation.js";
import { MAIN_CONVERSATION_ID, postTurnKey } from "./main-conversation.js";
import { postTurn } from "./prompt.js";
import { recordBeanMessage } from "./chatops/bean-messages.js";

export interface HomePost {
  id: string;
  sprout: string;
  body: string;
  createdAt: string;
  /** Absent = never expires. */
  expiresAt?: string;
  /** Bean's own check-in (#1157) or a fired owner reminder (#1344); absent = a sprout's post. */
  kind?: "pulse" | "reminder";
  /** A check-in's one Seed (#1287, from its `bean_messages` binding): the desktop offers ✅ on it. */
  seed?: { seedId: string; seedVersion: number };
}

/** The transcript's per-text cap, so a drained post is never cut again. */
export const HOME_POST_MAX_CHARS = THREAD_TEXT_MAX;
const CUT_TAIL = "\n\n… (cut — full digest in Sprouts)";
/** Undrained rows kept (newest win), so a core no shell ever drains stays bounded. */
export const HOME_PENDING_CAP = 50;
/** Drained rows are only bookkeeping: pruned this long after their drain. */
const DRAINED_RETENTION_MS = 30 * 24 * 60 * 60_000;

interface HomePostRow { id: string; sprout: string; body: string; created_at: string; expires_at: string | null; kind: string; ref?: string | null; version?: number | null }

const toPost = (r: HomePostRow): HomePost => ({
  id: r.id, sprout: r.sprout, body: r.body, createdAt: r.created_at,
  ...(r.expires_at !== null ? { expiresAt: r.expires_at } : {}),
  ...(r.kind === "pulse" || r.kind === "reminder" ? { kind: r.kind } : {}),
  ...(r.kind === "pulse" && typeof r.ref === "string" && typeof r.version === "number" ? { seed: { seedId: r.ref, seedVersion: r.version } } : {}),
});

const PENDING = "drained_at IS NULL AND (expires_at IS NULL OR expires_at > ?)";

/** A post's stored body: capped at HOME_POST_MAX_CHARS with a tail that points to Sprouts. The owner-DM copy
 * (#1067) uses it too, so its main-log turn matches the drain's byte for byte. */
export const homePostBody = (body: string): string =>
  body.length > HOME_POST_MAX_CHARS ? body.slice(0, HOME_POST_MAX_CHARS - CUT_TAIL.length) + CUT_TAIL : body;

/** Who wrote a Home post: a sprout's `sinks.home` digest, Bean's own proactive check-in, or a fired
 * owner reminder (#1344). */
export type HomePostKind = "sprout" | "pulse" | "reminder";

/** A stored `home_posts.kind` as a HomePostKind (unknown = a sprout's). */
const postKind = (k: string): HomePostKind => (k === "pulse" || k === "reminder" ? k : "sprout");

/** A Home post's main-log turn, the same from the drain and the owner-DM copy (appendDelivery), so
 * arrival order never flips it: a sprout's post is quoted data (user role); Bean's own check-in or
 * reminder is its own words (assistant role, the body as is). */
export const homePostTurn = (kind: HomePostKind, sprout: string, body: string): { role: "user" | "assistant"; content: string } =>
  kind === "sprout" ? { role: "user", content: postTurn({ sprout, text: body }) } : { role: "assistant", content: body };

/** Adds one pending post (`ttlMinutes` = expires that long after now) and drops the oldest
 * undrained rows past HOME_PENDING_CAP. Returns the post id. The post is bound in `bean_messages`
 * as desktop `post:<id>` (#1286) — the same key as its main-log turn and its DM copies — with a
 * Pulse post's one Seed (`seed`) or a reminder post's `reminderId`, so a desktop reaction knows what it is. */
export function insertHomePost(
  file: string, p: { sprout: string; body: string; ttlMinutes?: number; kind?: HomePostKind; seed?: { seedId: string; seedVersion: number }; reminderId?: string },
  newId: () => string = randomUUID, now: () => Date = () => new Date(),
): string {
  const id = newId();
  const at = now();
  const body = homePostBody(p.body);
  const expires = p.ttlMinutes !== undefined ? new Date(at.getTime() + p.ttlMinutes * 60_000).toISOString() : null;
  const db = openDb(file);
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare("INSERT INTO home_posts (id, sprout, body, created_at, expires_at, kind) VALUES (?, ?, ?, ?, ?, ?)")
      .run(id, p.sprout, body, at.toISOString(), expires, p.kind ?? "sprout");
    db.prepare(
      "DELETE FROM home_posts WHERE drained_at IS NULL AND id NOT IN " +
      "(SELECT id FROM home_posts WHERE drained_at IS NULL ORDER BY created_at DESC, rowid DESC LIMIT ?)",
    ).run(HOME_PENDING_CAP);
    db.prepare("DELETE FROM home_posts WHERE drained_at < ?").run(new Date(at.getTime() - DRAINED_RETENTION_MS).toISOString());
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  try {
    recordBeanMessage(file, "desktop", [postTurnKey(id)], p.kind === "pulse"
      ? { kind: "pulse", ...(p.seed ? { ref: p.seed.seedId, version: p.seed.seedVersion } : {}) }
      : p.kind === "reminder" ? { kind: "reminder", ...(p.reminderId ? { ref: p.reminderId } : {}) }
      : { kind: "sprout" }, at);
  } catch (err) {
    // The post is in; without its binding a reaction on it is just ignored.
    console.error("bean: home post binding failed:", err instanceof Error ? err.message : String(err));
  }
  return id;
}

/** Undrained, unexpired posts, oldest first. */
export function listPendingHomePosts(file: string, now: () => Date = () => new Date()): HomePost[] {
  // The post's desktop binding (insertHomePost) carries a Pulse post's one Seed.
  return (openDb(file).prepare(`SELECT p.id, p.sprout, p.body, p.created_at, p.expires_at, p.kind, b.ref, b.version FROM home_posts p
    LEFT JOIN bean_messages b ON b.surface = 'desktop' AND b.message_id = 'post:' || p.id
    WHERE ${PENDING} ORDER BY p.created_at, p.rowid`)
    .all(now().toISOString()) as unknown as HomePostRow[]).map(toPost);
}

export function countPendingHomePosts(file: string, now: () => Date = () => new Date()): number {
  return (openDb(file).prepare(`SELECT COUNT(*) AS n FROM home_posts WHERE ${PENDING}`).get(now().toISOString()) as { n: number }).n;
}

/** When the soonest pending post expires (ISO), or undefined when none will: the host's bubble
 * recounts then, so the last post expiring clears it with no other event (#961). */
export function nextHomePostExpiry(file: string, now: () => Date = () => new Date()): string | undefined {
  const r = openDb(file).prepare(`SELECT MIN(expires_at) AS at FROM home_posts WHERE ${PENDING} AND expires_at IS NOT NULL`)
    .get(now().toISOString()) as { at: string | null };
  return r.at ?? undefined;
}

/** Marks `ids` drained. Idempotent: an already-drained or unknown id changes nothing. Returns how
 * many rows this call drained. */
export function markHomePostsDrained(file: string, ids: readonly string[], now: () => Date = () => new Date()): number {
  if (ids.length === 0) return 0;
  const stmt = openDb(file).prepare("UPDATE home_posts SET drained_at = ? WHERE id = ? AND drained_at IS NULL");
  const at = now().toISOString();
  let n = 0;
  for (const id of ids) n += Number(stmt.run(at, id).changes);
  return n;
}

/** Drains `ids` inside the caller's transaction, with the save that puts them in Home's transcript: marked drained and,
 * with `mainLog`, appended to the main conversation's log. Returns the ones this call drained: a replayed drain must
 * not re-add a turn compaction already folded away. */
export function drainHomePosts(file: string, ids: readonly string[], now: Date, opts: { mainLog?: boolean } = {}): string[] {
  const db = openDb(file);
  const get = db.prepare("SELECT sprout, body, kind FROM home_posts WHERE id = ? AND drained_at IS NULL");
  const fresh = [...new Set(ids)].flatMap((id) => {
    const p = get.get(id) as { sprout: string; body: string; kind: string } | undefined;
    return p ? [{ id, ...p }] : [];
  });
  markHomePostsDrained(file, ids, () => now);
  if (opts.mainLog) for (const p of fresh) {
    insertTurn(db, MAIN_CONVERSATION_ID, homePostTurn(postKind(p.kind), p.sprout, p.body), { surface: "desktop", turnKey: postTurnKey(p.id) });
  }
  return fresh.map((p) => p.id);
}

// The posts core put in Home's transcript that no device has shown yet (#1887), oldest first (memory_meta, plain KV):
// drained means "in the transcript", so the Home badge needs its own list.
const HOME_UNSEEN_KEY = "homeUnseenPosts";

export function unseenHomePosts(file: string): string[] {
  const row = openDb(file).prepare("SELECT value FROM memory_meta WHERE key = ?").get(HOME_UNSEEN_KEY) as { value: string } | undefined;
  let ids: unknown;
  try { ids = JSON.parse(row?.value ?? "[]"); } catch { ids = []; }
  return Array.isArray(ids) ? ids.filter((id) => typeof id === "string") : [];
}

const setUnseen = (file: string, ids: readonly string[]): void => void openDb(file).prepare(
  "INSERT INTO memory_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
).run(HOME_UNSEEN_KEY, JSON.stringify(ids));

/** Adds freshly drained posts, in the drain's transaction, and drops those the saved transcript (`kept`) no longer
 * holds: nobody could ever see them. As many are listed as may wait undrained. */
export function addUnseenHomePosts(file: string, ids: readonly string[], kept: ReadonlySet<string>): void {
  const was = unseenHomePosts(file);
  const next = [...was, ...ids].filter((id) => kept.has(id)).slice(-HOME_PENDING_CAP);
  if (ids.length > 0 || next.length !== was.length) setUnseen(file, next);
}

/** Home was shown up to post `upTo`: it and the older ones are seen. An id not on the list (seen already, on another
 * device, or never one) changes nothing. */
export function markHomeSeen(file: string, upTo: string): void {
  const ids = unseenHomePosts(file);
  const at = ids.indexOf(upTo);
  if (at >= 0) setUnseen(file, ids.slice(at + 1));
}

/** Saves a Home transcript and marks the posts it now holds drained, in one transaction: a failed
 * save leaves them pending, and a crash can't drain a post the transcript doesn't hold. Returns the
 * stored title and `updated_at`. `mainLog` (after the cutover, #997): each drained post is also appended to the main
 * conversation's log, keyed by its id — a re-run drain appends it once. */
export function saveDesktopChatDraining(
  file: string, chat: DesktopChatInput, drained: readonly string[], now: Date = new Date(), opts: { mainLog?: boolean } = {},
): { title: string; updatedAt: string } {
  const db = openDb(file);
  db.exec("BEGIN IMMEDIATE");
  try {
    const saved = saveDesktopChat(file, chat, now);
    drainHomePosts(file, drained, now, opts);
    db.exec("COMMIT");
    return saved;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}
