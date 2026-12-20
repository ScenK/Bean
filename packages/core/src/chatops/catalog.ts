import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { openDb } from "../db.js";
import { DESKTOP_CHAT_RETENTION_DAYS } from "../desktop-chats.js";
import { mainCutover } from "../main-conversation.js";
import type { ChatTurn } from "../converse.js";
import type { LiveCli } from "../live-session.js";
import { OWNER_SUBJECT } from "../memory/memory.js";

export type ChatopsSurface = "discord" | "teams";
export type ConversationKind = "dm" | "thread" | "channel" | "post";

/** Where a card was tapped, as the surface sees it — the catalog's kind and title. */
export interface ConversationPlace {
  kind: ConversationKind;
  /** Discord thread/channel name, Teams conversation name, "DM" for a DM. Display only. */
  title: string;
}

/** One chatops conversation the owner can list and continue from the desktop. */
export interface ChatopsConversation {
  conversationId: string;
  surface: ChatopsSurface;
  kind: ConversationKind;
  title: string;
  /** The platform id the bot saw for the owner here — the id to act as. */
  ownerId: string;
  liveCli?: LiveCli;
  liveSessionId?: string;
  updatedAt: string;
  /** Set = an archive `/new` made of this conversation id's earlier history (read-only). */
  archivedFrom?: string;
  /** Recall/permission scope: a Discord thread's parent channel (bot `scopeOf`). */
  scopeId?: string;
}

/** Write side of `chatops_conversations` for one surface (see
 * .memory/project-chatops-conversation-catalog.md). Only the bot writes it: owner DM turns and
 * owner-started live sessions. */
export class ConversationCatalog {
  constructor(private file: string, readonly surface: ChatopsSurface, private now: () => Date = () => new Date()) {}

  /** Adds or refreshes a row. `live` set = bind that session (sessionId absent = unset until the
   * CLI reports one); absent = keep the existing binding. `scopeId` absent keeps the stored one. */
  upsert(row: {
    conversationId: string; place: ConversationPlace; ownerId: string; ownerAltId?: string;
    live?: { cli: LiveCli; sessionId?: string }; scopeId?: string;
  }): void {
    const db = openDb(this.file);
    const at = this.now().toISOString();
    const live = row.live
      ? ", live_cli = excluded.live_cli, live_session_id = excluded.live_session_id" : "";
    db.prepare(
      "INSERT INTO chatops_conversations (conversation_id, surface, kind, title, owner_id, owner_alt_id, live_cli, live_session_id, updated_at, scope_id) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(conversation_id, surface) DO UPDATE SET " +
        "kind = excluded.kind, title = excluded.title, owner_id = excluded.owner_id, owner_alt_id = excluded.owner_alt_id, updated_at = excluded.updated_at, " +
        `scope_id = coalesce(excluded.scope_id, chatops_conversations.scope_id)${live}`,
    ).run(
      row.conversationId, this.surface, row.place.kind, row.place.title, row.ownerId, row.ownerAltId ?? null,
      row.live?.cli ?? null, row.live?.sessionId ?? null, at, row.scopeId ?? null,
    );
  }

  /** This surface's row for a conversation, if catalogued — who it belongs to, where it is, and
   * the live session last bound there. */
  get(conversationId: string): {
    kind: ConversationKind; title: string; ownerId: string; ownerAltId?: string; liveCli?: LiveCli; liveSessionId?: string;
    archivedFrom?: string; scopeId?: string;
  } | undefined {
    const r = openDb(this.file).prepare(
      "SELECT kind, title, owner_id, owner_alt_id, live_cli, live_session_id, archived_from, scope_id FROM chatops_conversations WHERE conversation_id = ? AND surface = ?",
    ).get(conversationId, this.surface) as {
      kind: ConversationKind; title: string; owner_id: string; owner_alt_id: string | null; live_cli: LiveCli | null; live_session_id: string | null;
      archived_from: string | null; scope_id: string | null;
    } | undefined;
    return r && {
      kind: r.kind, title: r.title, ownerId: r.owner_id,
      ...(r.owner_alt_id ? { ownerAltId: r.owner_alt_id } : {}),
      ...(r.live_cli ? { liveCli: r.live_cli } : {}),
      ...(r.live_session_id ? { liveSessionId: r.live_session_id } : {}),
      ...(r.archived_from ? { archivedFrom: r.archived_from } : {}),
      ...(r.scope_id ? { scopeId: r.scope_id } : {}),
    };
  }

  /** The configured owner id plus every id the bot saw for that owner on this surface (Teams:
   * config may hold the AAD id while mentions carry the `29:` id, stored as `owner_alt_id`). */
  ownerIds(configured: string): string[] {
    const rows = openDb(this.file).prepare(
      "SELECT DISTINCT owner_id FROM chatops_conversations WHERE surface = ? AND owner_alt_id = ?",
    ).all(this.surface, configured) as unknown as { owner_id: string }[];
    return [...new Set([configured, ...rows.map((r) => r.owner_id)])];
  }

  /** Records the live session id the CLI reported for this conversation's current binding. */
  setLiveSession(conversationId: string, cli: LiveCli, sessionId: string): void {
    openDb(this.file).prepare(
      "UPDATE chatops_conversations SET live_cli = ?, live_session_id = ? WHERE conversation_id = ? AND surface = ?",
    ).run(cli, sessionId, conversationId, this.surface);
  }
}

interface CatalogRow {
  conversation_id: string; surface: ChatopsSurface; kind: ConversationKind; title: string; owner_id: string;
  live_cli: LiveCli | null; live_session_id: string | null; updated_at: string; archived_from: string | null; scope_id: string | null;
}

/** Prunes `/new` archives older than DESKTOP_CHAT_RETENTION_DAYS (every owner's, not just the
 * listed ones), then lists the catalog rows owned by the currently configured owner of each
 * surface, newest first. A row matches by the id the bot saw or (Teams) its AAD alias, so either
 * config form works; rows from a previous owner config stay hidden. An owner with an empty id
 * lists nothing. After the main conversation's cutover (#999) the live owner-DM rows are left out:
 * those DMs are the main conversation now; their pre-cutover history lists as an archive. */
export function listChatopsConversations(
  file: string, owners: { surface: ChatopsSurface; ownerId: string }[], now: Date = new Date(),
): ChatopsConversation[] {
  const db = openDb(file);
  const cutoff = new Date(now.getTime() - DESKTOP_CHAT_RETENTION_DAYS * 86_400_000).toISOString();
  // Turns first, so a failure between the two leaves an expired row the next list retries. An id
  // a surviving row still references keeps its turns.
  db.prepare(
    "DELETE FROM chatops_turns WHERE conversation_id IN " +
      "(SELECT conversation_id FROM chatops_conversations WHERE archived_from IS NOT NULL AND updated_at < ?) " +
      "AND conversation_id NOT IN (SELECT conversation_id FROM chatops_conversations WHERE archived_from IS NULL OR updated_at >= ?)",
  ).run(cutoff, cutoff);
  db.prepare("DELETE FROM chatops_conversations WHERE archived_from IS NOT NULL AND updated_at < ?").run(cutoff);
  const stmt = db.prepare(
    "SELECT conversation_id, surface, kind, title, owner_id, live_cli, live_session_id, updated_at, archived_from, scope_id FROM chatops_conversations " +
      "WHERE surface = ? AND (owner_id = ? OR owner_alt_id = ?)",
  );
  const merged = mainCutover(file);
  const rows = owners.filter((o) => o.ownerId)
    .flatMap((o) => stmt.all(o.surface, o.ownerId, o.ownerId) as unknown as CatalogRow[])
    .filter((r) => !(merged && r.kind === "dm" && !r.archived_from));
  return rows.sort((a, b) => b.updated_at.localeCompare(a.updated_at)).map((r) => ({
    conversationId: r.conversation_id, surface: r.surface, kind: r.kind, title: r.title, ownerId: r.owner_id,
    ...(r.live_cli ? { liveCli: r.live_cli } : {}),
    ...(r.live_session_id ? { liveSessionId: r.live_session_id } : {}),
    updatedAt: r.updated_at,
    ...(r.archived_from ? { archivedFrom: r.archived_from } : {}),
    ...(r.scope_id ? { scopeId: r.scope_id } : {}),
  }));
}

/** One conversation's stored history (chatops_turns), oldest first. */
export function chatopsConversationTurns(file: string, conversationId: string): ChatTurn[] {
  return (openDb(file).prepare(
    "SELECT role, content FROM chatops_turns WHERE conversation_id = ? ORDER BY seq",
  ).all(conversationId) as unknown as { role: ChatTurn["role"]; content: string }[])
    .map((r) => ({ role: r.role, content: r.content }));
}

type ChatopsOwner = { surface: ChatopsSurface; ownerId: string; ownerName: string };

// Same owner as the bot resolves: Discord's pre-roles config with one allowed id is the owner.
function ownerOf(surface: ChatopsSurface, text: string): ChatopsOwner | undefined {
  let cfg: { ownerId?: unknown; ownerName?: unknown; allowedUserIds?: unknown } | undefined;
  try { cfg = JSON.parse(text) as typeof cfg; } catch { return undefined; }
  const legacy = surface === "discord" && Array.isArray(cfg?.allowedUserIds) && cfg.allowedUserIds.length === 1
    ? cfg.allowedUserIds[0] : undefined;
  const ownerId = typeof cfg?.ownerId === "string" && cfg.ownerId ? cfg.ownerId : typeof legacy === "string" ? legacy : "";
  const ownerName = typeof cfg?.ownerName === "string" && cfg.ownerName ? cfg.ownerName : "the owner";
  return ownerId ? { surface, ownerId, ownerName } : undefined;
}

/** The configured owner of each surface (`discord.json` / `teams.json` in `dir`), for
 * `listChatopsConversations`. A missing or unreadable config, or one with no ownerId, is left out.
 * `ownerName` is what the bot calls the owner (roles' fallback "the owner"). */
export async function loadChatopsOwners(dir: string): Promise<ChatopsOwner[]> {
  const surfaces: ChatopsSurface[] = ["discord", "teams"];
  const owners = await Promise.all(surfaces.map(async (surface) => {
    try { return ownerOf(surface, await readFile(join(dir, `${surface}.json`), "utf8")) ?? []; } catch { return []; }
  }));
  return owners.flat();
}

/** One surface's configured owner, read synchronously (#1576: every bound desk op re-checks it). */
export function chatopsOwnerSync(dir: string, surface: ChatopsSurface): ChatopsOwner | undefined {
  try { return ownerOf(surface, readFileSync(join(dir, `${surface}.json`), "utf8")); } catch { return undefined; }
}

/** Every id the owner's private memory rows may be stored under: `OWNER_SUBJECT` (always — new
 * desktop and owner-DM saves, #1215), then the legacy platform ids across surfaces: each
 * configured `ownerId` (`loadChatopsOwners`) plus the ids the catalog saw for it (Teams: config may
 * hold the AAD id while the bot stored the `29:` id, which the catalog records as `owner_alt_id`).
 * A missing config contributes nothing — never a fallback to every row. */
export async function ownerSubjectIds(file: string, dir: string): Promise<string[]> {
  const owners = await loadChatopsOwners(dir);
  const stmt = openDb(file).prepare("SELECT DISTINCT owner_id FROM chatops_conversations WHERE surface = ? AND owner_alt_id = ?");
  return [...new Set([OWNER_SUBJECT, ...owners.flatMap((o) => [
    o.ownerId, ...(stmt.all(o.surface, o.ownerId) as unknown as { owner_id: string }[]).map((r) => r.owner_id),
  ])])];
}
