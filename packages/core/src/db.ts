import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { parseFrontmatter } from "./frontmatter.js";
import { isValidMemory } from "./memory/memory.js";
import { cjkBigrams } from "./fts-text.js";

// Shared by SCHEMA and migrateHandoffEvents, which rebuilds the table.
const HANDOFF_EVENTS_BODY = `(
  id              TEXT PRIMARY KEY,
  source          TEXT NOT NULL,
  run_id          TEXT NOT NULL,
  edge_id         TEXT NOT NULL,
  target          TEXT NOT NULL,
  action          TEXT NOT NULL CHECK (action IN ('start', 'queue', 'check')),
  task            TEXT,
  source_todo_id  TEXT,
  correlation_id  TEXT NOT NULL,
  hop_count       INTEGER NOT NULL,
  dedupe_key      TEXT,
  created_by      TEXT,
  definition_hash TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('pending', 'starting', 'held', 'delivered', 'deduped', 'refused', 'failed')),
  reason          TEXT,
  target_todo_id  TEXT,
  hold_expires_at TEXT,
  created_at      TEXT NOT NULL,
  claimed_at      TEXT,
  settled_at      TEXT,
  UNIQUE (run_id, edge_id)
)`;
const HANDOFF_EVENTS_INDEXES = `CREATE INDEX IF NOT EXISTS he_due ON handoff_events(status, created_at);
CREATE INDEX IF NOT EXISTS he_rate ON handoff_events(source, edge_id, claimed_at);
`;

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS memories (
  id           TEXT PRIMARY KEY,
  text         TEXT NOT NULL,
  project_path TEXT,
  created_at   TEXT NOT NULL
);
CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(text, content='memories', content_rowid='rowid');
CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
  INSERT INTO memories_fts(rowid, text) VALUES (new.rowid, new.text);
END;
CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, text) VALUES('delete', old.rowid, old.text);
END;
CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, text) VALUES('delete', old.rowid, old.text);
  INSERT INTO memories_fts(rowid, text) VALUES (new.rowid, new.text);
END;

-- Cached meaning vectors (memory/store.ts meaningScores): one per memory, keyed by a hash of the
-- embedding model + text + context, so an edited row reads as stale and is re-embedded. vec is
-- Float32 little-endian, EMBED_DIMS values. The trigger drops a deleted row's vector.
CREATE TABLE IF NOT EXISTS memory_vectors (
  id   TEXT PRIMARY KEY,
  hash TEXT NOT NULL,
  vec  BLOB NOT NULL
);
CREATE TRIGGER IF NOT EXISTS memory_vectors_ad AFTER DELETE ON memories BEGIN
  DELETE FROM memory_vectors WHERE id = old.id;
END;

-- Dream bookkeeping (memory/dream.ts): lastDreamAt, the lastDream digest, and the dreamLease
-- that keeps two processes/triggers from consolidating at once. Plain KV, JSON values. Also the
-- main conversation's cutover marker (main-conversation.ts).
CREATE TABLE IF NOT EXISTS memory_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
-- Heartbeat leases (scheduler-lease.ts): one row per name ('scheduler'), so one data directory
-- runs one scheduler + reminder loop across processes and containers. expires = epoch ms.
CREATE TABLE IF NOT EXISTS leases (
  name    TEXT PRIMARY KEY,
  holder  TEXT NOT NULL,
  label   TEXT NOT NULL,
  expires INTEGER NOT NULL
);
-- Before/after images of each dream run, per merge/drop group, for Undo last dream and Details.
-- Pruned after 30 days inside the next dream.
CREATE TABLE IF NOT EXISTS memories_history (
  run_id       TEXT NOT NULL,
  grp          INTEGER NOT NULL,
  phase        TEXT NOT NULL CHECK (phase IN ('before', 'after')),
  memory_id    TEXT NOT NULL,
  text         TEXT NOT NULL,
  project_path TEXT,
  created_at   TEXT NOT NULL,
  at           TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS memories_history_run ON memories_history(run_id);

CREATE TABLE IF NOT EXISTS notes (
  slug    TEXT PRIMARY KEY,
  title   TEXT NOT NULL,
  body    TEXT NOT NULL,
  project TEXT,
  updated TEXT NOT NULL,
  version INTEGER NOT NULL,
  source  TEXT NOT NULL,
  starred INTEGER NOT NULL DEFAULT 0,
  archived_at TEXT
);
CREATE TABLE IF NOT EXISTS notes_history (
  slug    TEXT NOT NULL,
  version INTEGER NOT NULL,
  title   TEXT NOT NULL,
  body    TEXT NOT NULL,
  project TEXT,
  updated TEXT NOT NULL,
  source  TEXT NOT NULL,
  PRIMARY KEY (slug, version)
);
-- Note search lives in notes_search (FTS5 over CJK-bigrammed text, maintained by note-store.ts,
-- not triggers). It's deliberately absent here: openDb() creates and backfills it, and drops the
-- old trigger-backed notes_fts whenever it reappears (see .memory/safety-notes-fts-dropped.md).

-- Images embedded in notes (note-images.ts). Raw BLOBs, referenced from a note body as
-- bean-image:<id>; never deleted automatically (history versions may still reference them).
CREATE TABLE IF NOT EXISTS note_images (
  id      TEXT PRIMARY KEY,
  mime    TEXT NOT NULL,
  bytes   BLOB NOT NULL,
  created TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS chatops_turns (
  conversation_id TEXT NOT NULL,
  seq             INTEGER NOT NULL,
  role            TEXT NOT NULL,
  content         TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  surface         TEXT,
  turn_key        TEXT,
  PRIMARY KEY (conversation_id, seq)
);
CREATE INDEX IF NOT EXISTS chatops_turns_conv ON chatops_turns(conversation_id);

-- turn_keys of rows compaction folded into a summary (ConversationStore.replaceOldest): a keyed
-- delta re-sent after a lost ack must not append again. Dropped with the conversation by clear().
CREATE TABLE IF NOT EXISTS chatops_compacted_keys (
  conversation_id TEXT NOT NULL,
  turn_key        TEXT NOT NULL,
  PRIMARY KEY (conversation_id, turn_key)
);

-- Chatops conversations the owner can continue from the desktop (chatops/catalog.ts): the owner's
-- DMs and channels where the owner started a live session. owner_id is the platform id the bot saw
-- (Teams: the 29: id, owner_alt_id its AAD alias). live_* = the last live session bound here.
-- archived_from set = an archive /new made (ConversationStore.clear): read-only, pruned by age.
CREATE TABLE IF NOT EXISTS chatops_conversations (
  conversation_id TEXT NOT NULL,
  surface         TEXT NOT NULL,
  kind            TEXT NOT NULL,
  title           TEXT NOT NULL,
  owner_id        TEXT NOT NULL,
  owner_alt_id    TEXT,
  live_cli        TEXT,
  live_session_id TEXT,
  updated_at      TEXT NOT NULL,
  archived_from   TEXT,
  PRIMARY KEY (conversation_id, surface)
);

-- Watermark of the newest ambient (non-mention) message already injected into a
-- conversation. Lives beside chatops_turns rather than in bot memory: Discord re-reads
-- live channel history on every mention, so a restart with an in-memory cutoff would
-- re-inject chatter that is still persisted in chatops_turns.
CREATE TABLE IF NOT EXISTS chatops_ambient_cutoff (
  conversation_id TEXT PRIMARY KEY,
  cutoff_ms       INTEGER NOT NULL
);

-- Ambient messages themselves, for surfaces that can't re-read channel history (Teams).
-- Discord doesn't use this table — it fetches the same window live from the channel.
CREATE TABLE IF NOT EXISTS chatops_ambient (
  conversation_id TEXT NOT NULL,
  at              INTEGER NOT NULL,
  from_name       TEXT NOT NULL,
  text            TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS chatops_ambient_conv ON chatops_ambient(conversation_id, at);

-- Chatops admins (chatops/roles.ts), granted by the owner per channel / group chat. scope_id is
-- the channel (Discord parent channel for threads, Teams bare channel id), never a thread.
CREATE TABLE IF NOT EXISTS chatops_admins (
  surface    TEXT NOT NULL,
  scope_id   TEXT NOT NULL,
  user_id    TEXT NOT NULL,
  name       TEXT NOT NULL,
  granted_at TEXT NOT NULL,
  PRIMARY KEY (surface, scope_id, user_id)
);

-- Registered projects a channel / group chat may reach (chatops/channel-projects.ts, #1252). scope_id
-- is the admin scope (never a thread); project_path is canonical (realpath, no trailing slash). No
-- rows = no projects (fail closed); a path no longer in projects.json drops out on read.
CREATE TABLE IF NOT EXISTS chatops_channel_projects (
  surface      TEXT NOT NULL,
  scope_id     TEXT NOT NULL,
  project_path TEXT NOT NULL,
  granted_at   TEXT NOT NULL,
  PRIMARY KEY (surface, scope_id, project_path)
);

-- Per-channel chime-in setting (chatops/chatter.ts). scope_id is the admin scope (channel /
-- group chat, never a thread); a missing row means off. muted_until / last_spoke_at are epoch ms;
-- day/spoken/attempts are the local-day chime-in budget counters.
CREATE TABLE IF NOT EXISTS chatops_chatty (
  surface       TEXT NOT NULL,
  scope_id      TEXT NOT NULL,
  enabled       INTEGER NOT NULL DEFAULT 0,
  muted_until   INTEGER,
  last_spoke_at INTEGER,
  day           TEXT,
  spoken        INTEGER NOT NULL DEFAULT 0,
  attempts      INTEGER NOT NULL DEFAULT 0,
  -- epoch ms a chime-in attempt's claim expires (a crashed attempt can't wedge the scope).
  inflight_until INTEGER,
  -- Channel memory capture (#463): 1 = "memory off"; memory_noticed = the one-time notice posted.
  memory_off     INTEGER NOT NULL DEFAULT 0,
  memory_noticed INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (surface, scope_id)
);

-- The owner's away mode per chat surface (chatops/away.ts, #903); a missing row means off.
-- since is epoch ms (set only while on); reason is the owner's literal text, at most 200 chars.
CREATE TABLE IF NOT EXISTS chatops_away (
  surface TEXT PRIMARY KEY,
  is_on   INTEGER NOT NULL DEFAULT 0,
  since   INTEGER,
  reason  TEXT
);

-- Owner tags captured while away (chatops/away.ts, #904): owner-only, never a note, never searched
-- by any tool. One row per tagged message (redelivery inserts nothing); at/away_since are epoch ms,
-- away_since is the away period's start; text is bounded (AWAY_CAPTURE_TEXT_MAX).
CREATE TABLE IF NOT EXISTS chatops_away_captures (
  surface         TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  message_id      TEXT NOT NULL,
  sender_id       TEXT NOT NULL,
  sender_name     TEXT NOT NULL,
  text            TEXT NOT NULL,
  link            TEXT,
  at              INTEGER NOT NULL,
  away_since      INTEGER,
  UNIQUE (surface, conversation_id, message_id)
);

-- Away suggestions made per surface per day (chatops/away.ts, #907), for the daily cap; day is the
-- calendar date in the process's TZ, older days are pruned on claim.
CREATE TABLE IF NOT EXISTS chatops_away_suggestions (
  surface TEXT NOT NULL,
  day     TEXT NOT NULL,
  count   INTEGER NOT NULL,
  PRIMARY KEY (surface, day)
);

-- Read-only prepare runs started from away-mode owner tags (chatops/away-prepare.ts, #909), one per
-- capture (same surface+conversation+message key as chatops_away_captures). status: queued |
-- running | prepared | failed | not_prepared (over a cap; reason in result) | cancelled (away off).
-- result is the plan or the failure reason, bounded; day is the claim's date in the process's TZ
-- (the caps count by it); created_at is epoch ms.
CREATE TABLE IF NOT EXISTS chatops_away_prepares (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  surface         TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  message_id      TEXT NOT NULL,
  sender_id       TEXT NOT NULL,
  day             TEXT NOT NULL,
  project         TEXT NOT NULL,
  brief           TEXT NOT NULL,
  status          TEXT NOT NULL,
  result          TEXT,
  cli             TEXT,
  session_id      TEXT,
  project_path    TEXT,
  created_at      INTEGER NOT NULL,
  UNIQUE (surface, conversation_id, message_id)
);

-- One row per admitted chatops turn (chatops/turn-cap.ts), for the per-member daily cap. The
-- platform message/interaction id is the key, so a redelivered message never counts twice.
-- day is the calendar date in the process's TZ; older days are pruned on insert.
CREATE TABLE IF NOT EXISTS chatops_turn_counts (
  surface   TEXT NOT NULL,
  turn_id   TEXT NOT NULL,
  user_id   TEXT NOT NULL,
  user_name TEXT NOT NULL,
  day       TEXT NOT NULL,
  PRIMARY KEY (surface, turn_id)
);
CREATE INDEX IF NOT EXISTS chatops_turn_counts_day ON chatops_turn_counts(surface, day, user_id);

-- Messages sent as chunks of one over-long text (chatops/chunk-groups.ts): every chunk's platform
-- message id maps to the group's first id and its position, so a reply to any chunk can rebuild
-- the whole text. Metadata only, no message text; at is epoch ms, rows past 30 days pruned on insert.
-- sprout = the sprout that produced the post (#1134), NULL otherwise; a sprout post is recorded even
-- as a single chunk, so a reply to it can name its sprout.
CREATE TABLE IF NOT EXISTS chatops_chunks (
  message_id TEXT PRIMARY KEY,
  first_id   TEXT NOT NULL,
  seq        INTEGER NOT NULL,
  at         INTEGER NOT NULL,
  sprout     TEXT
);
CREATE INDEX IF NOT EXISTS chatops_chunks_group ON chatops_chunks(first_id, seq);

-- Bean-authored messages a reaction can act on (chatops/bean-messages.ts, #1282): what each sent
-- platform message id was (kind) and what it points at (ref: a reminder id, a single Seed id; version:
-- that Seed's version when posted). Metadata only, never message text; created_at is epoch ms, rows
-- past 30 days pruned on insert.
CREATE TABLE IF NOT EXISTS bean_messages (
  surface    TEXT NOT NULL,
  message_id TEXT NOT NULL,
  kind       TEXT NOT NULL,
  ref        TEXT,
  version    INTEGER,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (surface, message_id)
);
-- One row per reaction action taken (chatops/reactions.ts): a replayed or re-added reaction finds
-- its row and does nothing. created_at is epoch ms, rows past 30 days pruned on insert.
CREATE TABLE IF NOT EXISTS reaction_receipts (
  surface    TEXT NOT NULL,
  message_id TEXT NOT NULL,
  actor_id   TEXT NOT NULL,
  verb       TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (surface, message_id, actor_id, verb)
);

-- A thread's resumable delegate session, one per CLI (each CLI keeps its own session store),
-- so a follow-up delegate in the thread continues the agent that produced the earlier result.
CREATE TABLE IF NOT EXISTS thread_sessions (
  conversation_id TEXT NOT NULL,
  cli             TEXT NOT NULL,
  session_id      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  PRIMARY KEY (conversation_id, cli)
);

-- Append-only log of every delegate run's CLI session id (delegate-runs.ts), so the user can
-- reopen a session by hand. Repeated session_ids are expected: a thread follow-up resumes one.
CREATE TABLE IF NOT EXISTS delegate_runs (
  id           INTEGER PRIMARY KEY,
  started_at   TEXT NOT NULL,
  surface      TEXT NOT NULL,
  cli          TEXT NOT NULL,
  session_id   TEXT NOT NULL,
  project_path TEXT NOT NULL,
  instruction  TEXT NOT NULL,
  model        TEXT
);

-- Chatops run audit (run-audit.ts): one row per Discord/Teams delegate run attempt or live session —
-- who asked, confirmed or cancelled, what ran, where and how it ended. Never a composed prompt,
-- skill body, memories, output or error text. Separate from delegate_runs (resume index).
CREATE TABLE IF NOT EXISTS run_audit (
  run_id               TEXT PRIMARY KEY,
  started_at           TEXT NOT NULL,
  ended_at             TEXT,
  duration_ms          INTEGER,
  surface              TEXT NOT NULL,
  conversation_id      TEXT NOT NULL,
  channel_name         TEXT,
  trigger              TEXT NOT NULL,
  asked_by_id          TEXT,
  asked_by_name        TEXT,
  confirmed_by_id      TEXT,
  confirmed_by_name    TEXT,
  authority_id         TEXT,
  cancelled_by_id      TEXT,
  cancelled_by_name    TEXT,
  project_path         TEXT NOT NULL,
  skill                TEXT,
  cli                  TEXT NOT NULL,
  model                TEXT,
  instruction          TEXT NOT NULL,
  instruction_proposed TEXT,
  session_id           TEXT,
  outcome              TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS run_audit_started ON run_audit(started_at);

-- Routine step attempts (step-attempts.ts): the full(er) output, harness and session behind each
-- RunRecord step. Pruned with the routine's run history; pinned rows outlive eviction.
CREATE TABLE IF NOT EXISTS routine_step_attempts (
  id          INTEGER PRIMARY KEY,
  run_id      TEXT NOT NULL,
  routine     TEXT NOT NULL,
  todo_id     TEXT,
  step_id     TEXT,
  step_index  INTEGER NOT NULL,
  round       INTEGER NOT NULL,
  kind        TEXT NOT NULL,
  cli         TEXT,
  model       TEXT,
  session_id  TEXT,
  ok          INTEGER NOT NULL,
  verdict     TEXT,
  output      TEXT NOT NULL,
  skill_hash  TEXT,
  started_at  TEXT NOT NULL,
  finished_at TEXT NOT NULL,
  pinned      INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS routine_step_attempts_run ON routine_step_attempts(run_id);
CREATE INDEX IF NOT EXISTS routine_step_attempts_routine ON routine_step_attempts(routine);

-- Skill-edit proposals drafted by a routine's retro step (retro.ts). Never applied here: the
-- Skills panel reviews them. Evidence runs' attempts are pinned while a proposal points at them.
CREATE TABLE IF NOT EXISTS skill_proposals (
  id         TEXT PRIMARY KEY,
  routine    TEXT NOT NULL,
  skill      TEXT NOT NULL,
  base_hash  TEXT NOT NULL,
  body       TEXT NOT NULL,
  rationale  TEXT NOT NULL,
  evidence   TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL,
  -- Set on approve: the user-layer file it replaced (NULL = there was none) and the hash of what
  -- it wrote, so undo restores exactly that file and refuses once the skill changed again.
  prev_body    TEXT,
  applied_hash TEXT,
  decided_at   TEXT
);

CREATE TABLE IF NOT EXISTS todos (
  id             TEXT PRIMARY KEY,
  routine        TEXT NOT NULL,
  text           TEXT NOT NULL,
  status         TEXT NOT NULL,
  created_at     TEXT NOT NULL,
  finished_at    TEXT,
  result_summary TEXT,
  ord            INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS todos_routine ON todos(routine);

CREATE TABLE IF NOT EXISTS watch_seen (
  routine TEXT NOT NULL,
  item_id TEXT NOT NULL,
  seen_at TEXT NOT NULL,
  PRIMARY KEY (routine, item_id)
);

-- Desktop chat threads (desktop-chats.ts): the renderer's whole transcript (cards and receipts
-- included) as JSON, pruned 90 days after the last save. Never joined to delegate_runs.
CREATE TABLE IF NOT EXISTS desktop_chats (
  id         TEXT PRIMARY KEY,
  title      TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  items_json TEXT NOT NULL,
  note_slug  TEXT,
  starred    INTEGER NOT NULL DEFAULT 0,
  group_name TEXT,
  remembered_through TEXT
);
CREATE INDEX IF NOT EXISTS desktop_chats_updated ON desktop_chats(updated_at);

-- A desktop chat linked to one owner Discord thread (conversation-bindings.ts). generation = a fresh
-- UUID per bind; ended set = a tombstone kept until the desk materializes it. Deleted with its chat.
CREATE TABLE IF NOT EXISTS conversation_bindings (
  desktop_id      TEXT PRIMARY KEY NOT NULL,
  surface         TEXT NOT NULL CHECK (surface = 'discord'),
  conversation_id TEXT NOT NULL,
  owner_id        TEXT NOT NULL,
  generation      TEXT NOT NULL UNIQUE,
  created_at      TEXT NOT NULL,
  cursor          INTEGER NOT NULL DEFAULT 0 CHECK (cursor >= 0),
  ended           TEXT CHECK (ended IN ('reset', 'unlinked')),
  archive_id      TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS conversation_bindings_active ON conversation_bindings(surface, conversation_id) WHERE ended IS NULL;

-- Conversations the bots have seen, as send destinations (destinations.ts). Bots write the
-- platform names and last_seen; only the desktop writes alias (NULL = unnamed). Teams channels
-- are keyed by their bare channel id. Not chatops_conversations: that one is a continuation catalog.
CREATE TABLE IF NOT EXISTS chat_destinations (
  surface         TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  kind            TEXT NOT NULL CHECK (kind IN ('channel', 'thread', 'group', 'meeting', 'dm')),
  platform_name   TEXT,
  parent_name     TEXT,
  alias           TEXT UNIQUE,
  last_seen       TEXT NOT NULL,
  PRIMARY KEY (surface, conversation_id)
);

CREATE TABLE IF NOT EXISTS watch_source (
  routine TEXT PRIMARY KEY,
  source  TEXT NOT NULL
);

-- Sprout runs dispatched from a conversation (dispatch-store.ts): where to deliver the result,
-- across a restart. status NULL = open; delivered_at NULL on a closed row = still owed;
-- claimed_at = a sweep is handing it off (reset at the lease holder's start).
-- conversation NULL = a chatops owner DM; desktop = the chat thread id.
CREATE TABLE IF NOT EXISTS sprout_dispatches (
  id           TEXT PRIMARY KEY,
  surface      TEXT NOT NULL,
  conversation TEXT,
  actor        TEXT,
  routine      TEXT NOT NULL,
  todo_id      TEXT,
  run_ids      TEXT,
  status       TEXT,
  brief        TEXT,
  keep_brief   INTEGER NOT NULL DEFAULT 1,
  created_at   TEXT NOT NULL,
  finished_at  TEXT,
  claimed_at   TEXT,
  delivered_at TEXT
);
CREATE INDEX IF NOT EXISTS sprout_dispatches_todo ON sprout_dispatches(todo_id);

-- Sprout posts for the desktop's Home chat (home-posts.ts), written by sinks.home. drained_at NULL
-- = still pending; expires_at NULL = never expires. Once drained a post is ordinary transcript.
CREATE TABLE IF NOT EXISTS home_posts (
  id         TEXT PRIMARY KEY,
  sprout     TEXT NOT NULL,
  body       TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT,
  drained_at TEXT
);
CREATE INDEX IF NOT EXISTS home_posts_pending ON home_posts(drained_at, created_at);

-- Seeds (mind-store.ts): Bean's own short-lived follow-ups, kept by the proactive pulse (#1156).
-- version bumps on every write, so a pulse commit built from an older snapshot loses to the owner's
-- Done / Let it go. Terminal rows (done/dismissed/expired) are pruned 90 days after updated_at.
CREATE TABLE IF NOT EXISTS mind_items (
  id                TEXT PRIMARY KEY,
  topic_key         TEXT NOT NULL,
  text              TEXT NOT NULL,
  excerpt           TEXT,
  source_sprout     TEXT,
  source_started_at TEXT,
  status            TEXT NOT NULL DEFAULT 'active',
  dismiss_reason    TEXT,
  version           INTEGER NOT NULL DEFAULT 1,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  next_review_at    TEXT,
  last_nudged_at    TEXT,
  suppressed_until  TEXT,
  reconciled_at     TEXT
);
CREATE INDEX IF NOT EXISTS mind_items_status ON mind_items(status, updated_at);

-- Signals sprouts share (coordination-store.ts). version is the AUTOINCREMENT key, so a revision is
-- never reused, even for a key pruned and set again: a stale owner edit can't match a newer row.
-- While pinned, the owner's value holds and automated reports land in shadow_*.
CREATE TABLE IF NOT EXISTS coordination_signals (
  key               TEXT NOT NULL UNIQUE,
  value             TEXT NOT NULL,
  note              TEXT,
  set_by            TEXT NOT NULL,
  run_id            TEXT,
  updated_at        TEXT NOT NULL,
  expires_at        TEXT,
  cleared_at        TEXT,
  pinned            INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  pin_expires_at    TEXT,
  shadow_value      TEXT,
  shadow_note       TEXT,
  shadow_by         TEXT,
  shadow_run_id     TEXT,
  shadow_at         TEXT,
  shadow_expires_at TEXT,
  shadow_cleared    INTEGER NOT NULL DEFAULT 0 CHECK (shadow_cleared IN (0, 1)),
  version           INTEGER PRIMARY KEY AUTOINCREMENT
);

-- Signal writes refused because the sprout doesn't declare them, one row per distinct write. An empty
-- key = a report that couldn't be read, with the reason in value.
CREATE TABLE IF NOT EXISTS signal_rejections (
  id          TEXT PRIMARY KEY,
  routine     TEXT NOT NULL,
  step_id     TEXT NOT NULL DEFAULT '',
  op          TEXT NOT NULL CHECK (op IN ('set', 'clear')),
  key         TEXT NOT NULL,
  value       TEXT NOT NULL DEFAULT '',
  source_kind TEXT NOT NULL,
  count       INTEGER NOT NULL DEFAULT 1,
  last_at     TEXT NOT NULL,
  dismissed   INTEGER NOT NULL DEFAULT 0,
  UNIQUE (routine, step_id, op, key, value)
);

-- The cron slot a sprout's guards hold back, at most one per sprout. blocked_since NULL = that slot was
-- run, dropped or skipped: the row stays as the schedule's cursor, so a crash can't bring it back.
CREATE TABLE IF NOT EXISTS held_cron_slots (
  routine       TEXT PRIMARY KEY,
  cron          TEXT NOT NULL,
  tz            TEXT NOT NULL,
  slot_at       TEXT NOT NULL,
  blocked_since TEXT
);

-- The owner's pause over a sprout group (coordination-store.ts). A resumed group keeps its row: its members'
-- schedules restart from resumed_at. group_key = how names match (standing.ts groupKey); version as in
-- coordination_signals.
CREATE TABLE IF NOT EXISTS group_holds (
  group_name   TEXT NOT NULL,
  group_key    TEXT NOT NULL UNIQUE,
  paused_at    TEXT,
  paused_until TEXT,
  resumed_at   TEXT,
  paused_by    TEXT NOT NULL CHECK (paused_by = 'owner'),
  reason       TEXT,
  version      INTEGER PRIMARY KEY AUTOINCREMENT
);

-- What a run's \`then\` edges start, written with the run's signals and delivered later, outside its
-- lane. task, dedupe_key, created_by and target_todo_id are for \`then: queue\` (#1672).
CREATE TABLE IF NOT EXISTS handoff_events ${HANDOFF_EVENTS_BODY};
${HANDOFF_EVENTS_INDEXES}
-- Pieces of work (work-store.ts, #1776). state, ask and close_reason are derived from work_entries;
-- entries keep their rowid order. A ref belongs to one open work at a time.
CREATE TABLE IF NOT EXISTS works (
  id            TEXT PRIMARY KEY,
  title         TEXT NOT NULL,
  project       TEXT,
  state         TEXT NOT NULL,
  ask           TEXT,
  close_reason  TEXT,
  parent_id     TEXT,
  follows_id    TEXT,
  origin        TEXT NOT NULL,
  routine       TEXT,
  thread_id     TEXT,
  combined_into TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  closed_at     TEXT
);
-- A chat has one work (#1792).
CREATE UNIQUE INDEX IF NOT EXISTS works_thread ON works(thread_id) WHERE thread_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS work_refs (
  ref     TEXT NOT NULL,
  work_id TEXT NOT NULL,
  url     TEXT,
  open    INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (ref, work_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS work_refs_open ON work_refs(ref) WHERE open = 1;
CREATE INDEX IF NOT EXISTS work_refs_work ON work_refs(work_id);
CREATE TABLE IF NOT EXISTS work_entries (
  id          TEXT PRIMARY KEY,
  work_id     TEXT NOT NULL,
  kind        TEXT NOT NULL,
  run_id      TEXT,
  todo_id     TEXT,
  routine     TEXT,
  status      TEXT,
  started_at  TEXT NOT NULL,
  finished_at TEXT,
  payload     TEXT NOT NULL,
  side        TEXT
);
CREATE INDEX IF NOT EXISTS work_entries_work ON work_entries(work_id);
CREATE INDEX IF NOT EXISTS work_entries_run ON work_entries(run_id);
CREATE INDEX IF NOT EXISTS work_entries_todo ON work_entries(todo_id);
CREATE TABLE IF NOT EXISTS work_files (
  id       TEXT PRIMARY KEY,
  work_id  TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  name     TEXT NOT NULL,
  kind     TEXT NOT NULL,
  bytes    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS work_files_work ON work_files(work_id);
-- The legs whose work a handoff still has to carry along (#1780): gone once it arrived or was given up.
CREATE TABLE IF NOT EXISTS handoff_legs (
  event_id TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  PRIMARY KEY (event_id, entry_id)
);
CREATE INDEX IF NOT EXISTS handoff_legs_entry ON handoff_legs(entry_id);
`;

const cache = new Map<string, DatabaseSync>();

/** Runs `fn` in one write transaction: all of it is saved, or nothing when it throws. */
export function transaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (err) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw err;
  }
}

/** Opens (or returns the cached handle for) the bean.db at `file`, creating its schema on
 * first open. A brand-new file also triggers a one-time import of the legacy stores that used
 * to live alongside it (memory.json, notes/*.md, notes/.history/*.md) — afterward those files
 * are left on disk untouched but never read again. One `DatabaseSync` per path, cached here, so
 * callers (loadMemories/saveNote/etc.) never reopen the file per call. */
export function openDb(file: string): DatabaseSync {
  const cached = cache.get(file);
  if (cached) return cached;
  mkdirSync(dirname(file), { recursive: true });
  const isNew = !existsSync(file);
  const db = new DatabaseSync(file);
  db.exec(SCHEMA);
  // Columns added after their table shipped, so CREATE TABLE IF NOT EXISTS won't add them to an
  // existing bean.db. Checked against the schema rather than try/catch around ADD COLUMN: that
  // would also swallow a lock timeout or I/O error and cache a handle whose notes are unusable.
  // Re-checked under BEGIN IMMEDIATE: the app and the bot servers can open the same bean.db at
  // once, and two openers that both saw the column missing would have the loser's ALTER throw.
  const missing = (table: string, column: string): boolean =>
    !(db.prepare(`PRAGMA table_info(${table})`).all() as unknown as { name: string }[]).some((c) => c.name === column);
  const columns: [table: string, column: string, type: string][] = [
    ["notes", "starred", "INTEGER NOT NULL DEFAULT 0"],
    // Combined works (#1794): NULL = added to the work it is on.
    ["work_entries", "side", "TEXT"],
    // Note archive (#304): NULL = live.
    ["notes", "archived_at", "TEXT"],
    // skill_proposals' approve/undo bookkeeping (#263), added after the table first shipped.
    ["skill_proposals", "prev_body", "TEXT"],
    ["skill_proposals", "applied_hash", "TEXT"],
    ["skill_proposals", "decided_at", "TEXT"],
    // Per-speaker memory (#281): the chatops speaker a fact is private to; NULL = household-shared,
    // so every pre-existing row reads as shared.
    ["memories", "subject_id", "TEXT"],
    // Owner memory by category (#646): NULL = uncategorized / no recorded source. History carries
    // them too so a dream merge and its undo keep them.
    ["memories", "category", "TEXT"],
    ["memories", "source_id", "TEXT"],
    ["memories", "source_title", "TEXT"],
    ["memories_history", "category", "TEXT"],
    ["memories_history", "source_id", "TEXT"],
    ["memories_history", "source_title", "TEXT"],
    // Topic label from the capture's conversation window (#856): NULL = none. History carries it
    // so a dream merge and its undo keep it.
    ["memories", "context", "TEXT"],
    ["memories_history", "context", "TEXT"],
    // Episode memory: when a dated memory stops mattering (NULL = lasting), and a snapshot of the
    // lines it was written from. Dream never merges a dated row, so history doesn't carry them.
    // Memory kind (preference / decision / moment / plan; NULL = a plain fact). History carries it
    // so a dream merge and its undo keep it.
    ["memories", "kind", "TEXT"],
    ["memories_history", "kind", "TEXT"],
    // Owner-private dream pools (#1215): the subject a before/after image belongs to, so undo
    // restores it private (NULL = shared, every earlier run).
    ["memories_history", "subject_id", "TEXT"],
    ["memories", "expires_at", "TEXT"],
    ["memories", "evidence", "TEXT"],
    // Member todos (#283): the non-owner chatops speaker who queued it; NULL = the owner's (desktop,
    // watch-created, legacy rows, or the owner on chat) — only NULL rows may reach delegate/command steps.
    ["todos", "created_by", "TEXT"],
    // Todos another sprout queued (#1672): what repeats merge on while it's pending, the sprout it came
    // from, and the handoff chain it carries on. NULL / 0 = queued by a person or a watch.
    ["todos", "dedupe_key", "TEXT"],
    ["todos", "source", "TEXT"],
    ["todos", "correlation_id", "TEXT"],
    ["todos", "hops", "INTEGER NOT NULL DEFAULT 0"],
    // Chime-in claim (#445), after #444's chatops_chatty.
    ["chatops_chatty", "inflight_until", "INTEGER"],
    // Channel memory capture (#463).
    ["chatops_chatty", "memory_off", "INTEGER NOT NULL DEFAULT 0"],
    ["chatops_chatty", "memory_noticed", "INTEGER NOT NULL DEFAULT 0"],
    // /new archive (#600): the conversation a re-keyed history came from; NULL = a live row.
    ["chatops_conversations", "archived_from", "TEXT"],
    // Recall/permission scope (#1574): a Discord thread's parent channel; NULL = unknown or none.
    ["chatops_conversations", "scope_id", "TEXT"],
    // The run's --model (#613), so Continue live reapplies it; NULL = the CLI's default.
    ["delegate_runs", "model", "TEXT"],
    // Starred desktop chats (#752): exempt from the 90-day prune.
    ["desktop_chats", "starred", "INTEGER NOT NULL DEFAULT 0"],
    // Named groups of starred desktop chats (#763): NULL = ungrouped.
    ["desktop_chats", "group_name", "TEXT"],
    // The last transcript item memory has reviewed (#1888): '' = none yet, NULL = a chat from before
    // core-owned rooms, whose history is never reviewed.
    ["desktop_chats", "remembered_through", "TEXT"],
    // One conversation, several writers (#996): which surface wrote a turn (NULL = unknown/legacy)
    // and its idempotency key (NULL = none; unique per conversation via chatops_turns_key below).
    ["chatops_turns", "surface", "TEXT"],
    ["chatops_turns", "turn_key", "TEXT"],
    // Which sprout produced a delivered chunk (#1134): NULL = not a sprout post.
    ["chatops_chunks", "sprout", "TEXT"],
    // Who wrote a Home post (#1156): 'sprout' (sinks.home) or 'pulse' (Bean's own check-in).
    ["home_posts", "kind", "TEXT NOT NULL DEFAULT 'sprout'"],
    // A step attempt's generated-image paths (#1499), a JSON array; NULL = none.
    ["routine_step_attempts", "images", "TEXT"],
  ];
  if (columns.some(([t, c]) => missing(t, c))) {
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const [t, c, type] of columns) if (missing(t, c)) db.exec(`ALTER TABLE ${t} ADD COLUMN ${c} ${type}`);
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }
  // After the ALTERs: on an older bean.db turn_key only exists from here. NULLs never collide.
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS chatops_turns_key ON chatops_turns(conversation_id, turn_key)");
  // Pending only: a running todo may have read stale state, so its repeat must queue. Per author: merging
  // a member's todo into the owner's would run it with the owner's rights.
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS todos_open_dedupe ON todos(routine, dedupe_key, COALESCE(created_by, '')) WHERE status = 'pending' AND dedupe_key IS NOT NULL");
  migrateHandoffEvents(db);
  cache.set(file, db);
  if (isNew) migrateFromFiles(db, dirname(file));
  migrateNoteSearch(db);
  return db;
}

const HANDOFF_EVENTS_COLUMNS = `id, source, run_id, edge_id, target, action, task, source_todo_id, correlation_id, hop_count,
  dedupe_key, created_by, definition_hash, status, reason, target_todo_id, hold_expires_at, created_at, claimed_at, settled_at`;

/** `then: check` (#1738) widened handoff_events' CHECK on `action`, which SQLite can't alter in place, so
 * an older table is rebuilt, rowids included (they order handoffs made at the same time). Re-checked
 * under BEGIN IMMEDIATE because the app and the bot servers can open the same file at once. A failure
 * closes `db`: every check handoff would fail on it. */
function migrateHandoffEvents(db: DatabaseSync): void {
  const legacy = (): boolean => {
    const { sql } = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'handoff_events'").get() as { sql: string };
    return !/action\b[^)]*'check'/i.test(sql);
  };
  try {
    if (!legacy()) return;
    db.exec("BEGIN IMMEDIATE");
    if (legacy()) {
      db.exec(
        `CREATE TABLE handoff_events_new ${HANDOFF_EVENTS_BODY};
         INSERT INTO handoff_events_new (rowid, ${HANDOFF_EVENTS_COLUMNS}) SELECT rowid, ${HANDOFF_EVENTS_COLUMNS} FROM handoff_events;
         DROP TABLE handoff_events;
         ALTER TABLE handoff_events_new RENAME TO handoff_events;
         ${HANDOFF_EVENTS_INDEXES}`,
      );
    }
    db.exec("COMMIT");
  } catch (err) {
    try {
      if (db.isTransaction) db.exec("ROLLBACK");
    } finally {
      db.close(); // also rolls back
    }
    throw err;
  }
}

/** Note search moved from the trigger-backed notes_fts to notes_search (#572). Runs after
 * migrateFromFiles so imported legacy notes get indexed. notes_search's presence is the "migrated"
 * marker; any leftover notes_fts table or trigger means an older build opened this db since (its
 * SCHEMA recreates them, its trigger then breaks every note UPDATE and the notes it wrote are
 * missing from notes_search), so drop those and rebuild the index. Re-checked under BEGIN
 * IMMEDIATE because the app and the bot servers can open the same file at once. */
function migrateNoteSearch(db: DatabaseSync): void {
  const stale = (): boolean =>
    (db.prepare(
      "SELECT count(*) AS n FROM sqlite_master WHERE name IN ('notes_fts', 'notes_ai', 'notes_ad', 'notes_au')",
    ).get() as { n: number }).n > 0 ||
    !db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'notes_search'").get();
  if (!stale()) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    if (stale()) {
      db.exec(
        "DROP TRIGGER IF EXISTS notes_ai; DROP TRIGGER IF EXISTS notes_ad; DROP TRIGGER IF EXISTS notes_au; " +
          "DROP TABLE IF EXISTS notes_fts; DROP TABLE IF EXISTS notes_search; " +
          "CREATE VIRTUAL TABLE notes_search USING fts5(title, body);",
      );
      const insert = db.prepare("INSERT INTO notes_search (rowid, title, body) VALUES (?, ?, ?)");
      const rows = db.prepare("SELECT rowid, title, body FROM notes").all() as unknown as { rowid: number; title: string; body: string }[];
      for (const r of rows) insert.run(r.rowid, cjkBigrams(r.title), cjkBigrams(r.body));
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

/** Releases the cached handle for `file` — call in test teardown before removing the temp
 * dir so the file descriptor doesn't linger for the rest of a long vitest run. */
export function closeDb(file: string): void {
  cache.get(file)?.close();
  cache.delete(file);
}

function migrateFromFiles(db: DatabaseSync, dir: string): void {
  migrateMemories(db, join(dir, "memory.json"));
  migrateNotes(db, join(dir, "notes"));
}

function migrateMemories(db: DatabaseSync, file: string): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return;
  }
  if (!Array.isArray(parsed)) return;
  const insert = db.prepare(
    "INSERT OR IGNORE INTO memories (id, text, project_path, created_at) VALUES (?, ?, ?, ?)",
  );
  db.exec("BEGIN");
  try {
    for (const m of parsed) {
      if (!isValidMemory(m)) continue;
      insert.run(m.id, m.text, m.projectPath ?? null, m.createdAt);
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

function migrateNotes(db: DatabaseSync, dir: string): void {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  const insertNote = db.prepare(
    "INSERT OR IGNORE INTO notes (slug, title, body, project, updated, version, source) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  const insertHistory = db.prepare(
    "INSERT OR IGNORE INTO notes_history (slug, version, title, body, project, updated, source) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  db.exec("BEGIN");
  try {
    for (const file of entries.filter((f) => f.endsWith(".md")).sort()) {
      const raw = readFileSync(join(dir, file), "utf8");
      const fm = parseFrontmatter(raw);
      const body = raw.replace(/^---\n[\s\S]*?\n---\n?/, "");
      const slug = basename(file, ".md");
      insertNote.run(
        slug, fm.title || slug, body, fm.project || null, fm.updated ?? "",
        Number(fm.version) >= 1 ? Number(fm.version) : 1, fm.source === "manual" ? "manual" : "chat",
      );
    }
    let historyEntries: string[] = [];
    try {
      historyEntries = readdirSync(join(dir, ".history"));
    } catch {
      // no history dir — nothing to import
    }
    for (const file of historyEntries.filter((f) => f.endsWith(".md"))) {
      const m = /^(.+)\.v(\d+)\.md$/.exec(file);
      if (!m) continue;
      const [, slug, versionStr] = m;
      const raw = readFileSync(join(dir, ".history", file), "utf8");
      const fm = parseFrontmatter(raw);
      const body = raw.replace(/^---\n[\s\S]*?\n---\n?/, "");
      insertHistory.run(
        slug!, Number(versionStr), fm.title || slug!, body, fm.project || null, fm.updated ?? "",
        fm.source === "manual" ? "manual" : "chat",
      );
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}
