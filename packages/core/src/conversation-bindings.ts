import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { openDb } from "./db.js";
import { DESKTOP_CHAT_TITLE_MAX } from "./desktop-chats.js";
import { formatSummaryBlock, SUMMARY_MAX_CHARS, SUMMARY_TURN_CHARS } from "./chatops/compact.js";
import { CARRIED_LEAD } from "./chatops/ambient.js";

/** A desktop chat's link to one owner Discord thread (see .memory/project-conversation-bindings.md).
 * `ended` set = a tombstone: the link is over but the row stays until the desk materializes it. */
export interface Binding {
  desktopId: string;
  surface: "discord";
  conversationId: string;
  /** Host- or bot-resolved from config/catalog, never from a request. */
  ownerId: string;
  /** A fresh UUID per bind: writers name it so a stale one is a no-op. */
  generation: string;
  createdAt: string;
  cursor: number;
  ended?: "reset" | "unlinked";
  archiveId?: string;
}

interface Row {
  desktop_id: string; surface: "discord"; conversation_id: string; owner_id: string; generation: string;
  created_at: string; cursor: number; ended: "reset" | "unlinked" | null; archive_id: string | null;
}

const COLS = "desktop_id, surface, conversation_id, owner_id, generation, created_at, cursor, ended, archive_id";

const toBinding = (r: Row): Binding => ({
  desktopId: r.desktop_id, surface: r.surface, conversationId: r.conversation_id, ownerId: r.owner_id,
  generation: r.generation, createdAt: r.created_at, cursor: r.cursor,
  ...(r.ended ? { ended: r.ended } : {}),
  ...(r.archive_id ? { archiveId: r.archive_id } : {}),
});

const byDesktop = (db: DatabaseSync, desktopId: string): Binding | undefined => {
  const r = db.prepare(`SELECT ${COLS} FROM conversation_bindings WHERE desktop_id = ?`).get(desktopId) as Row | undefined;
  return r && toBinding(r);
};

const activeFor = (db: DatabaseSync, surface: string, conversationId: string): Binding | undefined => {
  const r = db.prepare(`SELECT ${COLS} FROM conversation_bindings WHERE surface = ? AND conversation_id = ? AND ended IS NULL`)
    .get(surface, conversationId) as Row | undefined;
  return r && toBinding(r);
};

/** This desktop chat's binding, tombstone included. */
export function getBinding(file: string, desktopId: string): Binding | undefined {
  return byDesktop(openDb(file), desktopId);
}

/** The active binding of a conversation (never a tombstone). */
export function bindingFor(file: string, surface: "discord", conversationId: string): Binding | undefined {
  return activeFor(openDb(file), surface, conversationId);
}

/** Binds a desktop chat to a conversation inside the caller's transaction. Idempotent: the same
 * pair's active row is returned as is. This desktop's tombstone is replaced; any other conflict
 * (this desktop bound elsewhere, or the conversation bound to another desktop) throws. */
export function insertBinding(
  db: DatabaseSync, b: { desktopId: string; surface: "discord"; conversationId: string; ownerId: string }, now: Date = new Date(),
): Binding {
  const mine = byDesktop(db, b.desktopId);
  if (mine && !mine.ended) {
    if (mine.surface === b.surface && mine.conversationId === b.conversationId) return mine;
    throw new Error("desktop chat is already bound to another conversation");
  }
  if (activeFor(db, b.surface, b.conversationId)) throw new Error("conversation is already bound to another desktop chat");
  if (mine) db.prepare("DELETE FROM conversation_bindings WHERE desktop_id = ?").run(b.desktopId);
  const r = db.prepare(
    `INSERT INTO conversation_bindings (desktop_id, surface, conversation_id, owner_id, generation, created_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING ${COLS}`,
  ).get(b.desktopId, b.surface, b.conversationId, b.ownerId, randomUUID(), now.toISOString()) as unknown as Row;
  return toBinding(r);
}

/** Adopts an owner live thread into a new, empty desktop chat — one transaction. The catalog row is
 * re-checked first (owned by `ownerId`, a thread, with a live session, not archived); a failed check
 * returns undefined. An already active binding for the conversation is returned after the same
 * check (and only to the owner it was bound for), without a new chat. */
export function adoptBinding(
  file: string, surface: "discord", conversationId: string, ownerId: string, newDesktopId: string, now: Date = new Date(),
): Binding | undefined {
  const db = openDb(file);
  db.exec("BEGIN IMMEDIATE");
  try {
    const row = db.prepare(
      "SELECT title FROM chatops_conversations WHERE conversation_id = ? AND surface = ? AND owner_id = ? AND kind = 'thread' " +
        "AND live_cli IS NOT NULL AND archived_from IS NULL",
    ).get(conversationId, surface, ownerId) as { title: string } | undefined;
    let out: Binding | undefined;
    if (row) {
      out = activeFor(db, surface, conversationId);
      // Bound under an earlier owner: never hand that desktop chat to the current one.
      if (out && out.ownerId !== ownerId) out = undefined;
      else if (!out) {
        const at = now.toISOString();
        db.prepare("INSERT INTO desktop_chats (id, title, created_at, updated_at, items_json) VALUES (?, ?, ?, ?, '[]')")
          .run(newDesktopId, row.title.slice(0, DESKTOP_CHAT_TITLE_MAX), at, at);
        out = insertBinding(db, { desktopId: newDesktopId, surface, conversationId, ownerId }, now);
      }
    }
    db.exec("COMMIT");
    return out;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

/** Moves the cursor forward (never back) for this bind only. False for a stale generation, a lower
 * cursor or a bad value. */
export function setCursor(file: string, desktopId: string, generation: string, cursor: number): boolean {
  if (!Number.isSafeInteger(cursor) || cursor < 0) return false;
  return openDb(file).prepare(
    "UPDATE conversation_bindings SET cursor = ? WHERE desktop_id = ? AND generation = ? AND cursor <= ?",
  ).run(cursor, desktopId, generation, cursor).changes > 0;
}

/** Turns the conversation's active binding into a tombstone, inside the caller's transaction.
 * Returns which bind ended, or undefined when none was active. */
export function endBinding(
  db: DatabaseSync, surface: "discord", conversationId: string, ended: "reset" | "unlinked", archiveId?: string,
): { desktopId: string; generation: string } | undefined {
  const r = db.prepare(
    "UPDATE conversation_bindings SET ended = ?, archive_id = ? WHERE surface = ? AND conversation_id = ? AND ended IS NULL " +
      "RETURNING desktop_id, generation",
  ).get(ended, archiveId ?? null, surface, conversationId) as { desktop_id: string; generation: string } | undefined;
  return r && { desktopId: r.desktop_id, generation: r.generation };
}

/** Deletes this bind's row, active or tombstone. A stale generation is a no-op (false). */
export function removeBinding(file: string, desktopId: string, generation: string): boolean {
  return openDb(file).prepare("DELETE FROM conversation_bindings WHERE desktop_id = ? AND generation = ?")
    .run(desktopId, generation).changes > 0;
}

/** Ends this desktop chat's active binding as `unlinked` (#1580) — only under `generation`. False for a
 * stale generation, an unbound chat or one already ended. The tombstone then waits for materializeBinding. */
export function unlinkBinding(file: string, desktopId: string, generation: string): boolean {
  const db = openDb(file);
  db.exec("BEGIN IMMEDIATE");
  try {
    const b = byDesktop(db, desktopId);
    const ok = b !== undefined && !b.ended && b.generation === generation && endBinding(db, b.surface, b.conversationId, "unlinked") !== undefined;
    db.exec("COMMIT");
    return ok;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

// What a materialized summary may hold: the desk's summary cap (compactHistory clips past it), and the
// tail's share of it, so a long log summary never crowds the latest exchanges out.
const MATERIAL_TAIL_CHARS = SUMMARY_MAX_CHARS / 2;

/** The context an ended binding leaves the desk (#1580): the thread log's latest summary plus a bounded
 * tail of its turns — read from the reset's archive when there is one — as one summary text the desk
 * stores as its `summary` item (raw text: compactHistory wraps it in formatSummaryBlock). "" = nothing. */
export function materializeBinding(file: string, b: Pick<Binding, "conversationId" | "archiveId" | "ended">): string {
  const prefix = formatSummaryBlock("");
  const id = b.ended === "reset" ? b.archiveId : b.conversationId;
  if (!id) return "";
  const rows = openDb(file).prepare("SELECT role, content FROM chatops_turns WHERE conversation_id = ? ORDER BY seq")
    .all(id) as Array<{ role: string; content: string }>;
  const at = rows.findLastIndex((r) => r.role === "user" && r.content.startsWith(prefix));
  const summary = at >= 0 ? rows[at]!.content.slice(prefix.length).trim() : "";
  const tail: string[] = [];
  let size = 0;
  for (let i = rows.length - 1; i > at; i--) {
    const r = rows[i]!;
    if ((r.role !== "user" && r.role !== "assistant") || !r.content.trim()) continue;
    const line = `${r.role}: ${r.content.length > SUMMARY_TURN_CHARS ? `${r.content.slice(0, SUMMARY_TURN_CHARS)}…` : r.content}`;
    if (size + line.length > MATERIAL_TAIL_CHARS) break;
    size += line.length + 2;
    tail.unshift(line);
  }
  const recent = tail.length ? `Latest messages in the linked Discord thread:\n\n${tail.join("\n\n")}` : "";
  const room = SUMMARY_MAX_CHARS - recent.length - 2;
  return [summary.length > room ? `${summary.slice(0, Math.max(0, room - 1))}…` : summary, recent].filter(Boolean).join("\n\n");
}

/** Reconnects a desk chat an older plain Continue left read-only (#1581) — one transaction. The catalog row
 * must be `ownerId`'s thread, with no live session (a plain Continue) and not archived; else undefined. The
 * cursor starts at the thread's framed carried block (the desk's own messages), so the first pull shows only
 * the rows after it; 0 when compaction folded the block away. A conflicting binding throws (insertBinding). */
export function reconnectBinding(
  file: string, surface: "discord", conversationId: string, ownerId: string, desktopId: string, now: Date = new Date(),
): Binding | undefined {
  const db = openDb(file);
  db.exec("BEGIN IMMEDIATE");
  try {
    const row = db.prepare(
      "SELECT 1 FROM chatops_conversations WHERE conversation_id = ? AND surface = ? AND owner_id = ? AND kind = 'thread' " +
        "AND live_cli IS NULL AND archived_from IS NULL",
    ).get(conversationId, surface, ownerId);
    let out: Binding | undefined;
    if (row) {
      const carried = db.prepare(
        "SELECT seq FROM chatops_turns WHERE conversation_id = ? AND role = 'user' AND substr(content, 1, ?) = ? ORDER BY seq LIMIT 1",
      ).get(conversationId, CARRIED_LEAD.length, CARRIED_LEAD) as { seq: number } | undefined;
      out = insertBinding(db, { desktopId, surface, conversationId, ownerId }, now);
      if (carried && out.cursor < carried.seq) {
        db.prepare("UPDATE conversation_bindings SET cursor = ? WHERE desktop_id = ? AND generation = ?").run(carried.seq, desktopId, out.generation);
        out = { ...out, cursor: carried.seq };
      }
    }
    db.exec("COMMIT");
    return out;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}
