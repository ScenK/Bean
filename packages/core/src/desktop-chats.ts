import type { DatabaseSync } from "node:sqlite";
import { DESKTOP_CHAT_MAX_BYTES, HOME_THREAD_ID } from "./chat-transcript.js";
import { openDb } from "./db.js";
import { takeDelegateRuns, type DelegateRunRow } from "./delegate-runs.js";
import type { Memory } from "./memory/memory.js";
import { insertMemories } from "./memory/store.js";
import { chatWorkSessions, detachChatWork, forgetChatWork } from "./work-store.js";

export { DESKTOP_CHAT_MAX_BYTES, HOME_THREAD_ID };

/** A desktop chat thread as listed in the history picker — no transcript. */
export interface DesktopChatSummary {
  id: string;
  title: string;
  updatedAt: string;
}

/** A listed thread plus the live agents that replied in it (`reply` items' `agent`), for the picker. */
export interface DesktopChatListing extends DesktopChatSummary {
  agents: string[];
  /** Starred threads are exempt from the retention prune. */
  starred: boolean;
  /** The starred thread's named group; null = ungrouped. Only starred threads have one. */
  groupName: string | null;
  /** The Home thread (#960) — pinned in the sidebar, never in the dated list. Set by the host. */
  home?: true;
  /** The Discord thread this chat is linked to (#1580), by title ("" = unknown): deleting it unlinks. */
  linkedTo?: string;
  /** An agent worked in it, so it has a work in the Dashboard (#1792). */
  work?: true;
}

export interface DesktopChat extends DesktopChatSummary {
  createdAt: string;
  /** The renderer's transcript items, opaque to core. */
  itemsJson: string;
  noteSlug: string | null;
}

export interface DesktopChatInput {
  id: string;
  title: string;
  itemsJson: string;
  noteSlug?: string | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const DESKTOP_CHAT_TITLE_MAX = 80;
export const DESKTOP_CHAT_RETENTION_DAYS = 90;

function checkSave(chat: Pick<DesktopChatInput, "id" | "itemsJson">): void {
  if (!UUID.test(chat.id)) throw new Error("desktop chat id must be a UUID");
  if (Buffer.byteLength(chat.itemsJson, "utf8") > DESKTOP_CHAT_MAX_BYTES) throw new Error("desktop chat is too large to save");
}

/** A new thread's first save, for a core-owned room: throws when the id already has a row, on a non-UUID id or an
 * oversized transcript. Memory has reviewed none of it yet. Returns the stored title and `updated_at`. */
export function createDesktopChat(file: string, chat: DesktopChatInput, now: Date = new Date()): { title: string; updatedAt: string } {
  checkSave(chat);
  const at = now.toISOString();
  const title = chat.title.trim().slice(0, DESKTOP_CHAT_TITLE_MAX);
  openDb(file)
    .prepare("INSERT INTO desktop_chats (id, title, created_at, updated_at, items_json, note_slug, remembered_through) VALUES (?, ?, ?, ?, ?, ?, '')")
    .run(chat.id, title, at, at, chat.itemsJson, chat.noteSlug ?? null);
  return { title, updatedAt: at };
}

/** Every later save of a room: never inserts, so a late one can't bring back a deleted or off-the-record chat
 * (`updated: false`). `title` is only renamed, never saved over; `touch` as in saveDesktopChat. `cursor` gives the
 * memory cursor these items go with, from the stored one: run it in a transaction. Throws like saveDesktopChat. */
export function updateDesktopChat(
  file: string, chat: { id: string; itemsJson: string; noteSlug: string | null }, now: Date = new Date(), touch = true,
  cursor: (was: string | null) => string | null = (was) => was,
): { updated: boolean; title?: string; updatedAt?: string } {
  checkSave(chat);
  const db = openDb(file);
  const was = db.prepare("SELECT remembered_through AS cursor FROM desktop_chats WHERE id = ?").get(chat.id) as { cursor: string | null } | undefined;
  if (!was) return { updated: false };
  const row = db
    .prepare(
      `UPDATE desktop_chats SET items_json = ?, note_slug = ?, remembered_through = ?, updated_at = CASE WHEN ? THEN ? ELSE updated_at END
       WHERE id = ? RETURNING title, updated_at`,
    )
    .get(chat.itemsJson, chat.noteSlug, cursor(was.cursor), touch ? 1 : 0, now.toISOString(), chat.id);
  return row ? { updated: true, title: row.title as string, updatedAt: row.updated_at as string } : { updated: false };
}

/** The chats memory follows (#1888): every one with a cursor. */
export const rememberableChats = (file: string): string[] =>
  openDb(file).prepare("SELECT id FROM desktop_chats WHERE remembered_through IS NOT NULL ORDER BY updated_at DESC, id").all().map((r) => r.id as string);

/** A chat saved before the core owned chats, with nothing typed in it since (#1891). */
export const isPreRoomChat = (file: string, id: string): boolean =>
  openDb(file).prepare("SELECT 1 FROM desktop_chats WHERE id = ? AND remembered_through IS NULL").get(id) !== undefined;

/** A chat's transcript and memory cursor; undefined when it is gone, or has none. */
export function chatForMemory(file: string, id: string): { itemsJson: string; cursor: string } | undefined {
  const row = openDb(file)
    .prepare("SELECT items_json AS itemsJson, remembered_through AS cursor FROM desktop_chats WHERE id = ? AND remembered_through IS NOT NULL").get(id);
  return row && { itemsJson: row.itemsJson as string, cursor: row.cursor as string };
}

/** Saves what an episode (the chat's items after `from`, up to `through`) left to remember and moves the cursor, both or
 * neither. False = nothing written: the cursor isn't at `from` any more, or the chat is gone. */
export function commitEpisode(file: string, e: { chatId: string; from: string; through: string; memories: readonly Memory[] }): boolean {
  const db = openDb(file);
  let moved = false;
  inTransaction(db, () => {
    moved = db.prepare("UPDATE desktop_chats SET remembered_through = ? WHERE id = ? AND remembered_through = ?").run(e.through, e.chatId, e.from).changes > 0;
    if (moved) insertMemories(db, e.memories);
  });
  return moved;
}

/** How a shell saved its chats until v11 (#1891); tests make a chat from before rooms with it, the host never calls it.
 * Upserts a thread: `created_at` and `title` are kept from the first save (a rename is the only
 * later writer of `title`). `updated_at` (the sidebar order) moves to `now` only with `touch` — the
 * shell passes false when nothing conversational changed (an End or Stop row, a card settling).
 * Returns the stored title and `updated_at`. Throws on a non-UUID id or a transcript over
 * DESKTOP_CHAT_MAX_BYTES. */
export function saveDesktopChat(file: string, chat: DesktopChatInput, now: Date = new Date(), touch = true): { title: string; updatedAt: string } {
  checkSave(chat);
  const at = now.toISOString();
  const row = openDb(file)
    .prepare(
      `INSERT INTO desktop_chats (id, title, created_at, updated_at, items_json, note_slug) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         updated_at = CASE WHEN ? THEN excluded.updated_at ELSE desktop_chats.updated_at END,
         items_json = excluded.items_json, note_slug = excluded.note_slug
       RETURNING title, updated_at`,
    )
    .get(chat.id, chat.title.trim().slice(0, DESKTOP_CHAT_TITLE_MAX), at, at, chat.itemsJson, chat.noteSlug ?? null, touch ? 1 : 0);
  return { title: row!.title as string, updatedAt: row!.updated_at as string };
}

/** The one name rule for thread titles and group names: collapsed to one line, trimmed, capped at
 * DESKTOP_CHAT_TITLE_MAX. Throws when nothing is left. Group identity is the exact (case-sensitive)
 * result. */
export function desktopChatName(name: string, what = "desktop chat title"): string {
  const clean = name.replace(/\s+/g, " ").trim().slice(0, DESKTOP_CHAT_TITLE_MAX).trim();
  if (!clean) throw new Error(`${what} can't be empty`);
  return clean;
}

/** Renames a thread (see desktopChatName). Returns the stored title, or undefined for a missing or
 * non-UUID id (never inserts). Leaves `updated_at` and `starred` alone. */
export function renameDesktopChat(file: string, id: string, title: string): string | undefined {
  if (!UUID.test(id)) return undefined;
  const clean = desktopChatName(title);
  const db = openDb(file);
  const row = db.prepare("UPDATE desktop_chats SET title = ? WHERE id = ? RETURNING title").get(clean, id);
  if (row) db.prepare("UPDATE works SET title = ? WHERE thread_id = ?").run(clean, id); // its work goes by the chat's name
  return row ? (row.title as string) : undefined;
}

const retentionCutoff = (now: Date): string => new Date(now.getTime() - DESKTOP_CHAT_RETENTION_DAYS * 86_400_000).toISOString();

/** The retention prune passes over a chat with open work (#1792). */
const OPEN_WORK = "EXISTS (SELECT 1 FROM works WHERE thread_id = desktop_chats.id AND state <> 'closed')";

/** Prunes unstarred threads not saved in DESKTOP_CHAT_RETENTION_DAYS (never Home, nor one with open work, nor one
 * in `activeIds`: a room open in the core), then lists the rest newest first. */
export function listDesktopChats(file: string, now: Date = new Date(), activeIds?: ReadonlySet<string>): DesktopChatListing[] {
  const db = openDb(file);
  const expired = `SELECT id FROM desktop_chats WHERE updated_at < ? AND starred = 0 AND id <> ? AND NOT ${OPEN_WORK}
    AND id NOT IN (SELECT value FROM json_each(?))`;
  const params = [retentionCutoff(now), HOME_THREAD_ID, JSON.stringify([...(activeIds ?? [])])];
  inTransaction(db, () => {
    db.prepare(`DELETE FROM conversation_bindings WHERE desktop_id IN (${expired})`).run(...params);
    db.prepare(`UPDATE works SET thread_id = NULL WHERE thread_id IN (${expired})`).run(...params);
    db.prepare(`DELETE FROM desktop_chats WHERE id IN (${expired})`).run(...params);
  });
  return db.prepare(`${LISTING} ORDER BY updated_at DESC, id`).all().map(listing);
}

/** One thread as listDesktopChats lists it (no prune); undefined when it's gone. */
export function desktopChatListing(file: string, id: string): DesktopChatListing | undefined {
  const row = openDb(file).prepare(`${LISTING} WHERE id = ?`).get(id);
  return row && listing(row);
}

// Agents are read in SQL so the picker never ships transcripts; a non-JSON row lists none.
const LISTING = `SELECT id, title, updated_at AS updatedAt, starred, group_name AS groupName,
  (SELECT group_concat(agent) FROM (SELECT DISTINCT json_extract(j.value, '$.agent') AS agent
     FROM json_each(CASE WHEN json_valid(items_json) THEN items_json ELSE '[]' END) j
     WHERE json_extract(j.value, '$.kind') = 'reply' AND json_extract(j.value, '$.agent') NOT IN ('bean'))) AS agents,
  (SELECT coalesce(c.title, '') FROM conversation_bindings b LEFT JOIN chatops_conversations c
     ON c.conversation_id = b.conversation_id AND c.surface = b.surface
     WHERE b.desktop_id = desktop_chats.id AND b.ended IS NULL) AS linkedTo,
  EXISTS (SELECT 1 FROM works WHERE thread_id = desktop_chats.id) AS work
FROM desktop_chats`;
const listing = (r: Record<string, unknown>): DesktopChatListing =>
  ({ id: r.id, title: r.title, updatedAt: r.updatedAt, agents: typeof r.agents === "string" ? r.agents.split(",") : [], starred: r.starred === 1,
    groupName: typeof r.groupName === "string" ? r.groupName : null, ...(typeof r.linkedTo === "string" ? { linkedTo: r.linkedTo } : {}), ...(r.work === 1 ? { work: true } : {}) }) as DesktopChatListing;

/** A thread whose shown messages contain a search query (#1352). */
export interface DesktopChatHit {
  id: string;
  /** One line around the newest matching message's match. */
  excerpt: string;
}

const SEARCH_QUERY_MAX = 200;
const EXCERPT_MAX = 80;
const EXCERPT_LEAD = 30;

/** One line of `text` around the first match of `q` (case-insensitive), `…` where it's cut. */
export function searchExcerpt(text: string, q: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const at = Math.max(0, flat.toLowerCase().indexOf(q.replace(/\s+/g, " ").toLowerCase()));
  const start = at > EXCERPT_LEAD ? at - EXCERPT_LEAD : 0;
  const end = Math.min(flat.length, start + EXCERPT_MAX);
  return `${start > 0 ? "…" : ""}${flat.slice(start, end).trim()}${end < flat.length ? "…" : ""}`;
}

// The one filter for what a search may read (sidebar and search_chats): the items a chat draws as message
// text, and that text. Both read `items_json` of the enclosing `desktop_chats` row, item alias `j`.
const SHOWN_TEXT = `CASE WHEN json_extract(j.value, '$.kind') IN ('user', 'reply')
  THEN coalesce(json_extract(j.value, '$.display'), json_extract(j.value, '$.text'))
  ELSE json_extract(j.value, '$.text') END`;
const SHOWN_ITEMS = `json_each(CASE WHEN json_valid(items_json) THEN items_json ELSE '[]' END) j
  WHERE json_extract(j.value, '$.kind') IN ('user', 'reply', 'post', 'dm')
    AND NOT (json_extract(j.value, '$.kind') = 'user' AND (coalesce(json_extract(j.value, '$.display'), '') GLOB '📦 Delegate *'
      OR coalesce(json_extract(j.value, '$.display'), '') GLOB '🌱 Sprout "*'))`;

/** Saved threads (Home included) whose shown text contains `query` as a literal, case-insensitive
 * substring, newest thread first, each with an excerpt of its newest matching message. A scan, no
 * index: only what the chat renders as message text is searched — a user turn's or reply's
 * `display ?? text`, a Home post, a DM line — never cards, task results, a skill run's prompt
 * or a run's outcome turn (the renderer's `isOutcomeTurn`).
 * A non-JSON row matches nothing. Case folding is SQLite's `lower()` (ASCII only). */
export function searchDesktopChats(file: string, query: string): DesktopChatHit[] {
  const q = query.trim().slice(0, SEARCH_QUERY_MAX);
  if (!q) return [];
  // instr, not LIKE: `%` and `_` in a query stay literal.
  const rows = openDb(file)
    .prepare(
      `SELECT id, hit FROM (SELECT id, updated_at,
         (SELECT s FROM (SELECT j.key AS k, ${SHOWN_TEXT} AS s FROM ${SHOWN_ITEMS})
          WHERE typeof(s) = 'text' AND instr(lower(s), lower(?)) > 0 ORDER BY k DESC LIMIT 1) AS hit
       FROM desktop_chats)
       WHERE hit IS NOT NULL ORDER BY updated_at DESC, id`,
    )
    .all(q);
  return rows.map((r) => ({ id: r.id as string, excerpt: searchExcerpt(r.hit as string, q) }));
}

/** One message a chat shows, as search_chats reads it. */
export interface ShownMessage {
  kind: "user" | "reply" | "post" | "dm";
  /** A DM line's side. */
  role: string | null;
  /** Who wrote a DM line, in a chat linked to a shared thread — not always the owner. */
  name: string | null;
  /** The live agent that wrote it; null = Bean or the user. */
  agent: string | null;
  at: string | null;
  text: string;
}

/** The saved threads search_chats may read, newest first: the retention cutoff applies here too, since
 * expired rows are only deleted when the list loads. Starred threads and Home are exempt. */
export function searchableDesktopChats(file: string, exclude?: string, now: Date = new Date()): DesktopChatSummary[] {
  return openDb(file)
    .prepare(
      `SELECT id, title, updated_at AS updatedAt FROM desktop_chats
       WHERE (updated_at >= ? OR starred = 1 OR id = ? OR ${OPEN_WORK}) AND id <> ? ORDER BY updated_at DESC, id`,
    )
    .all(retentionCutoff(now), HOME_THREAD_ID, exclude ?? "") as unknown as DesktopChatSummary[];
}

/** A thread's shown messages in order (searchDesktopChats' filter); a non-JSON row has none. */
export function shownMessages(file: string, id: string): ShownMessage[] {
  return openDb(file)
    .prepare(
      `SELECT kind, role, name, agent, at, text FROM (SELECT j.key AS k, json_extract(j.value, '$.kind') AS kind,
         json_extract(j.value, '$.role') AS role, json_extract(j.value, '$.name') AS name, json_extract(j.value, '$.agent') AS agent, json_extract(j.value, '$.at') AS at,
         ${SHOWN_TEXT} AS text FROM desktop_chats, ${SHOWN_ITEMS} AND desktop_chats.id = ?)
       WHERE typeof(text) = 'text' AND trim(text) <> '' ORDER BY k`,
    )
    .all(id) as unknown as ShownMessage[];
}

/** Sets a thread's star; returns its `updated_at`, or undefined for a missing or non-UUID id (never
 * inserts). Unstarring also clears its group (re-starring doesn't restore it). Unstarring a starred
 * thread already past the prune cutoff resets `updated_at` to `now`, so it isn't deleted on the next
 * listing; otherwise `updated_at` is untouched. */
export function starDesktopChat(file: string, id: string, starred: boolean, now: Date = new Date()): string | undefined {
  if (!UUID.test(id)) return undefined;
  // SET expressions read the pre-update row, so `starred = 1` here is the old value.
  const row = openDb(file)
    .prepare(
      `UPDATE desktop_chats SET starred = ?, group_name = CASE WHEN ? = 0 THEN NULL ELSE group_name END,
         updated_at = CASE WHEN ? = 0 AND starred = 1 AND updated_at < ? THEN ? ELSE updated_at END
       WHERE id = ? RETURNING updated_at AS updatedAt`,
    )
    .get(starred ? 1 : 0, starred ? 1 : 0, starred ? 1 : 0, retentionCutoff(now), now.toISOString(), id);
  return row ? (row.updatedAt as string) : undefined;
}

/** Puts threads in a named group, starring them too; `null` ungroups them and keeps the star. One
 * statement. Returns the ids it updated — missing and non-UUID ids are skipped (never inserts);
 * `updated_at` is untouched. Throws on an invalid name (see desktopChatName). */
export function groupDesktopChats(file: string, ids: string[], name: string | null): string[] {
  const group = name === null ? null : desktopChatName(name, "group name");
  const valid = ids.filter((id) => UUID.test(id));
  if (valid.length === 0) return [];
  return openDb(file)
    .prepare(
      `UPDATE desktop_chats SET group_name = ?, starred = CASE WHEN ? IS NULL THEN starred ELSE 1 END
       WHERE id IN (SELECT value FROM json_each(?)) RETURNING id`,
    )
    .all(group, group, JSON.stringify(valid))
    .map((r) => r.id as string);
}

/** Renames a group: every thread in `from` moves to `to` (onto an existing name, they merge).
 * Returns the moved ids. Throws on an invalid name (see desktopChatName). */
export function renameDesktopChatGroup(file: string, from: string, to: string): string[] {
  const src = desktopChatName(from, "group name");
  const dst = desktopChatName(to, "group name");
  return openDb(file)
    .prepare("UPDATE desktop_chats SET group_name = ? WHERE group_name = ? RETURNING id")
    .all(dst, src)
    .map((r) => r.id as string);
}

export function getDesktopChat(file: string, id: string): DesktopChat | undefined {
  if (!UUID.test(id)) return undefined;
  const row = openDb(file)
    .prepare(
      `SELECT id, title, created_at AS createdAt, updated_at AS updatedAt, items_json AS itemsJson, note_slug AS noteSlug
       FROM desktop_chats WHERE id = ?`,
    )
    .get(id);
  return row ? ({ ...row } as unknown as DesktopChat) : undefined;
}

/** Idempotent: deleting a missing (or non-UUID) id is a no-op. Its conversation binding goes too.
 * Its work stays, closed (#1792), unless the chat went off the record (`forget`): then its agents' runs
 * leave the run log too, and are returned (takeDelegateRuns). */
export function deleteDesktopChat(file: string, id: string, forget = false): DelegateRunRow[] {
  if (!UUID.test(id)) return [];
  const db = openDb(file);
  let taken: DelegateRunRow[] = [];
  inTransaction(db, () => {
    db.prepare("DELETE FROM conversation_bindings WHERE desktop_id = ?").run(id);
    if (forget) {
      const saved = db.prepare("SELECT items_json AS itemsJson FROM desktop_chats WHERE id = ?").get(id) as { itemsJson: string } | undefined;
      taken = takeDelegateRuns(db, id, [...savedSessions(saved?.itemsJson ?? "[]"), ...chatWorkSessions(db, id)]);
      forgetChatWork(db, id);
    } else detachChatWork(db, id);
    db.prepare("DELETE FROM desktop_chats WHERE id = ?").run(id);
  });
  return taken;
}

/** The CLI sessions a saved transcript names: a card's or status row's receipt, a user message's session
 * stamps, an agent reply's cursor. Only where the renderer puts them, never on another kind of row. */
function savedSessions(itemsJson: string): string[] {
  let items: unknown;
  try { items = JSON.parse(itemsJson); } catch { return []; }
  if (!Array.isArray(items)) return [];
  type Stamp = { session?: unknown } | null;
  type Item = { kind?: unknown; receipt?: { sessionId?: unknown } | null; live?: Stamp; lives?: Record<string, Stamp> | null; cursor?: Stamp } | null;
  return (items as Item[]).flatMap((it): unknown[] =>
    it?.kind === "delegate" || it?.kind === "status" ? [it.receipt?.sessionId]
    : it?.kind === "user" ? [it.live?.session, ...Object.values(it.lives ?? {}).map((l) => l?.session)]
    : it?.kind === "reply" ? [it.cursor?.session] : [])
    .filter((s): s is string => typeof s === "string");
}

/** A chat and its binding go together or not at all. */
function inTransaction(db: DatabaseSync, run: () => void): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    run();
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}
