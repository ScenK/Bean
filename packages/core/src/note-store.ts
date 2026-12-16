import { randomUUID } from "node:crypto";
import { openDb } from "./db.js";
import { cjkBigrams, ftsMatchQuery } from "./fts-text.js";
import type { ActionTool, NoteRef } from "./converse.js";

/** A saved note: conversation output parked for later. Unlike memories, notes are never
 * injected into prompts — they do nothing until the user explicitly continues one in chat. */
export interface Note {
  slug: string;
  title: string;
  /** Markdown body. */
  body: string;
  /** Project path this note belongs to; absent = general. */
  project?: string;
  /** ISO timestamp of the last save. */
  updated: string;
  version: number;
  source: "chat" | "manual";
  /** Unchecked `- [ ]` items in the body — the "open questions" count. */
  openCount: number;
  /** Pinned by the user — sorts to the top of the list. */
  starred: boolean;
  /** ISO timestamp the note was archived; absent = live. */
  archivedAt?: string;
}

export interface NoteDraft {
  title: string;
  body: string;
  project?: string;
  source?: "chat" | "manual";
  /** Present = update that note in place (version bump, prior version kept in notes_history).
   * Slugs are opaque IDs: an update to a missing or archived slug throws (see saveNote's `upsert`). */
  slug?: string;
  /** With `slug`: the version the draft was based on — the save throws NoteChangedError if the stored
   * note moved on. Only a draft of a note Bean read this turn sends it; other updates stay last-writer-wins. */
  expectedVersion?: number;
}

/** saveNote refused an update because the note changed after Bean read it (stale `expectedVersion`). */
export class NoteChangedError extends Error {
  constructor(slug: string) {
    super(`note ${slug} changed since Bean read it`);
    this.name = "NoteChangedError";
  }
}

export function openQuestionCount(body: string): number {
  return (body.match(/^\s*[-*] \[ \]/gm) ?? []).length;
}

const traversal = /[/\\]|\.\./;

interface NoteRow {
  slug: string; title: string; body: string; project: string | null; updated: string; version: number; source: string;
  starred?: number; archived_at?: string | null;
}

function toNote(row: NoteRow): Note {
  return {
    slug: row.slug, title: row.title, body: row.body, project: row.project ?? undefined,
    updated: row.updated, version: row.version, source: row.source === "manual" ? "manual" : "chat",
    openCount: openQuestionCount(row.body),
    starred: row.starred === 1,
    ...(row.archived_at ? { archivedAt: row.archived_at } : {}),
  };
}

const SELECT_NOTE = "SELECT slug, title, body, project, updated, version, source, starred, archived_at FROM notes";

/** Live notes; `includeArchived` adds archived ones (each carrying `archivedAt`). */
export async function loadNotes(file: string, opts: { includeArchived?: boolean } = {}): Promise<Note[]> {
  const db = openDb(file);
  const where = opts.includeArchived ? "" : " WHERE archived_at IS NULL";
  // Starred first, then newest. slug ASC as a tiebreaker: `updated` alone isn't unique (same-second saves), and without a
  // secondary key SQLite's tie order is unspecified — this keeps ties deterministic.
  const rows = db.prepare(`${SELECT_NOTE}${where} ORDER BY starred DESC, updated DESC, slug ASC`).all() as unknown as NoteRow[];
  return rows.map(toNote);
}

/** Prior versions of a note, oldest first — the notes_history counterpart to loadNotes. */
export async function loadNoteHistory(file: string, slug: string): Promise<Note[]> {
  const db = openDb(file);
  const rows = db.prepare(
    "SELECT slug, version, title, body, project, updated, source FROM notes_history WHERE slug = ? ORDER BY version",
  ).all(slug) as unknown as NoteRow[];
  return rows.map(toNote);
}

/** Create (no slug → a fresh UUID slug) or update-in-place (slug given). On update the prior row
 * is copied into notes_history first — updates are never destructive. An update to a missing or
 * archived slug throws, so a stale link can never write into another note. `upsert` (the routine
 * note sink only) instead creates a missing row, and updates an archived one without restoring it.
 * Returns the saved note's slug. */
export async function saveNote(
  file: string,
  draft: NoteDraft,
  now: () => Date = () => new Date(),
  opts: { upsert?: boolean } = {},
): Promise<string> {
  if (draft.slug !== undefined && traversal.test(draft.slug)) throw new Error(`invalid note slug: ${draft.slug}`);
  if (!draft.title.trim()) throw new Error("note title is required");
  const db = openDb(file);

  const slug = draft.slug || randomUUID();
  let version = 1;
  db.exec("BEGIN IMMEDIATE");
  try {
    if (draft.slug) {
      const prev = db.prepare(`${SELECT_NOTE} WHERE slug = ?`).get(slug) as NoteRow | undefined;
      if (!opts.upsert && (!prev || prev.archived_at)) {
        throw new Error(`note ${slug} ${prev ? "is archived" : "does not exist"}`);
      }
      if (draft.expectedVersion !== undefined && prev && prev.version !== draft.expectedVersion) {
        throw new NoteChangedError(slug);
      }
      if (prev) {
        version = prev.version + 1;
        // A live note's own history is always below its version; rows at/above it are orphans of a
        // pre-UUID deleteNote whose title slug got reused — drop them so the snapshot can't collide.
        db.prepare("DELETE FROM notes_history WHERE slug = ? AND version >= ?").run(slug, prev.version);
        db.prepare(
          "INSERT INTO notes_history (slug, version, title, body, project, updated, source) " +
            "VALUES (?, ?, ?, ?, ?, ?, ?)",
        ).run(prev.slug, prev.version, prev.title, prev.body, prev.project, prev.updated, prev.source);
      } else {
        // upsert creating v1: drop history orphaned by a pre-archive deleteNote so it can't collide.
        db.prepare("DELETE FROM notes_history WHERE slug = ?").run(slug);
      }
    }
    // The conflict update never touches archived_at or starred — those are lifecycle/view state, not edits.
    // RETURNING, not lastInsertRowid: the latter isn't set by the ON CONFLICT update path.
    const title = draft.title.trim();
    const { rowid } = db.prepare(
      "INSERT INTO notes (slug, title, body, project, updated, version, source) VALUES (?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT(slug) DO UPDATE SET title=excluded.title, body=excluded.body, project=excluded.project, " +
        "updated=excluded.updated, version=excluded.version, source=excluded.source RETURNING rowid",
    ).get(slug, title, draft.body, draft.project ?? null, now().toISOString(), version, draft.source ?? "chat") as { rowid: number };
    // notes_search is maintained here, not by triggers (see db.ts migrateNoteSearch). Archived notes
    // stay indexed — searchNotes filters them — so archive/restore never reindex.
    db.prepare("DELETE FROM notes_search WHERE rowid = ?").run(rowid);
    db.prepare("INSERT INTO notes_search (rowid, title, body) VALUES (?, ?, ?)").run(rowid, cjkBigrams(title), cjkBigrams(draft.body));
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  return slug;
}

/** Stars/unstars a note. Deliberately not part of saveNote: a star is a view preference, not
 * an edit, and shouldn't bump the version or push a row into notes_history. */
export async function starNote(file: string, slug: string, starred: boolean): Promise<void> {
  if (traversal.test(slug)) throw new Error(`invalid note slug: ${slug}`);
  openDb(file).prepare("UPDATE notes SET starred = ? WHERE slug = ?").run(starred ? 1 : 0, slug);
}

/** Archives a live note — hidden from loadNotes/searchNotes, version/history/star untouched.
 * Returns whether a row changed (false = missing or already archived). */
export async function archiveNote(file: string, slug: string, now: () => Date = () => new Date(), expectedVersion?: number): Promise<boolean> {
  if (traversal.test(slug)) throw new Error(`invalid note slug: ${slug}`);
  // `expectedVersion`: only while the note is still that version (a plan's Undo, #1455) — an edit since wins.
  if (expectedVersion !== undefined) {
    return Number(openDb(file).prepare("UPDATE notes SET archived_at = ? WHERE slug = ? AND archived_at IS NULL AND version = ?")
      .run(now().toISOString(), slug, expectedVersion).changes) > 0;
  }
  return Number(openDb(file).prepare("UPDATE notes SET archived_at = ? WHERE slug = ? AND archived_at IS NULL")
    .run(now().toISOString(), slug).changes) > 0;
}

/** Restores an archived note. Returns whether a row changed (false = missing or already live). */
export async function restoreNote(file: string, slug: string): Promise<boolean> {
  if (traversal.test(slug)) throw new Error(`invalid note slug: ${slug}`);
  return Number(openDb(file).prepare("UPDATE notes SET archived_at = NULL WHERE slug = ? AND archived_at IS NOT NULL")
    .run(slug).changes) > 0;
}

/** restoreNote for the chat-bot receipt, which must tell its three answers apart: "live" = already
 * restored, "missing" = purged (or never existed). Never creates a row. */
export async function restoreNoteOutcome(file: string, slug: string): Promise<"restored" | "live" | "missing"> {
  if (await restoreNote(file, slug)) return "restored";
  return openDb(file).prepare("SELECT 1 FROM notes WHERE slug = ?").get(slug) ? "live" : "missing";
}

/** Permanently deletes an archived note and all its history. Refuses a live (or missing) note —
 * archive first. Returns whether the note was purged. */
export async function purgeNote(file: string, slug: string): Promise<boolean> {
  if (traversal.test(slug)) throw new Error(`invalid note slug: ${slug}`);
  const db = openDb(file);
  db.exec("BEGIN IMMEDIATE");
  try {
    const row = db.prepare("SELECT rowid, archived_at FROM notes WHERE slug = ?").get(slug) as
      { rowid: number; archived_at: string | null } | undefined;
    const purge = !!row?.archived_at;
    if (purge) {
      db.prepare("DELETE FROM notes_search WHERE rowid = ?").run(row.rowid);
      db.prepare("DELETE FROM notes_history WHERE slug = ?").run(slug);
      db.prepare("DELETE FROM notes WHERE slug = ?").run(slug);
    }
    db.exec("COMMIT");
    return purge;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

/** FTS5 search backing retrieve_note: an OR-of-prefix-terms match over title+body (CJK runs as
 * bigrams, see fts-text.ts), ranked by bm25 — preserves the old word-match's "any shared word
 * surfaces the note" contract (not a whole-phrase match). */
export async function searchNotes(file: string, query: string, limit = 5): Promise<Note[]> {
  const matchQuery = ftsMatchQuery(query);
  if (!matchQuery) return [];
  const db = openDb(file);
  const rows = db.prepare(
    "SELECT n.slug, n.title, n.body, n.project, n.updated, n.version, n.source, n.starred FROM notes_search f " +
      "JOIN notes n ON n.rowid = f.rowid WHERE notes_search MATCH ? AND n.archived_at IS NULL ORDER BY bm25(notes_search) LIMIT ?",
  ).all(matchQuery, limit) as unknown as NoteRow[];
  return rows.map(toNote);
}

/** ActionTool letting converse() look up a saved note by title/topic — notes are otherwise
 * write-only from chat (propose_note). */
export function retrieveNoteTool(searchNotesFn: (query: string) => Promise<Note[]>): ActionTool {
  return {
    spec: {
      name: "retrieve_note",
      description:
        "Search the user's saved notes by title or topic and return the best match's full content. " +
        "Use when the user asks you to look up, recall, retrieve, or read back a saved note.",
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "words from the note's title or topic to search for. Use key terms in the note's own " +
              "language; if unsure which, include key terms in both languages.",
          },
        },
        required: ["query"],
      },
    },
    run: async (args, ctx) => {
      const { query } = (args ?? {}) as { query?: unknown };
      if (typeof query !== "string" || !query.trim()) return "error: retrieve_note needs { query }";
      const matches = await searchNotesFn(query);
      if (matches.length === 0) return `no saved notes matched "${query}"`;
      const note = matches[0]!;
      const others = matches.slice(1, 5).map((n) => n.title);
      // Only converse()'s note-update opt-in passes noteRef; without it the output is unchanged.
      return `# ${note.title}\n\n${note.body}` +
        (others.length > 0 ? `\n\n(other matches: ${others.join(", ")})` : "") +
        (ctx?.noteRef ? `\n\n(updateRef for this note: ${ctx.noteRef(note)})` : "");
    },
  };
}
