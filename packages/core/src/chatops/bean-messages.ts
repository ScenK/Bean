import { openDb } from "../db.js";
import type { OutboxMessage } from "../outbox.js";

// Which sent message was what (#1282): a reaction arrives with only a platform message id, so the
// surfaces record each Bean-authored message they send here — metadata only, never its text.

const KEEP_MS = 30 * 24 * 60 * 60 * 1000;

export type MessageSurface = "discord" | "teams" | "desktop";

/** reply = Bean's answer in a conversation; sprout = a sprout digest; pulse = a Pulse check-in
 * (ref/version = its one Seed, absent when it covers none or several); reminder = a fired
 * reminder post (ref = reminder id); chime-in = a chatty-channel chime-in. */
export type BeanMessageKind = "reply" | "sprout" | "pulse" | "reminder" | "chime-in";

export interface BeanMessage {
  kind: BeanMessageKind;
  ref?: string;
  version?: number;
}

/** Binds every platform id of one sent message (each chunk of an over-long text) to `msg`. A repeat
 * id is overwritten. Prunes rows past 30 days. */
export function recordBeanMessage(file: string, surface: MessageSurface, messageIds: readonly string[], msg: BeanMessage, now: Date = new Date()): void {
  if (messageIds.length === 0) return;
  const db = openDb(file);
  const at = now.getTime();
  db.exec("BEGIN IMMEDIATE");
  try {
    const ins = db.prepare("INSERT OR REPLACE INTO bean_messages (surface, message_id, kind, ref, version, created_at) VALUES (?, ?, ?, ?, ?, ?)");
    for (const id of messageIds) ins.run(surface, id, msg.kind, msg.ref ?? null, msg.version ?? null, at);
    db.prepare("DELETE FROM bean_messages WHERE created_at < ?").run(at - KEEP_MS);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

/** What a delivered outbox post is, for `recordBeanMessage` (#1284): a fired reminder, a Pulse
 * check-in (with its one Seed when it showed exactly one), a sprout digest, or a mirrored exchange
 * (#1308: a reply — checked last so it never overrides the others); else untracked. */
export function outboxBeanMessage(msg: OutboxMessage): BeanMessage | undefined {
  if (msg.reminderId) return { kind: "reminder", ref: msg.reminderId };
  if (msg.kind === "pulse") return { kind: "pulse", ...(msg.seed ? { ref: msg.seed.seedId, version: msg.seed.seedVersion } : {}) };
  if (msg.sprout) return { kind: "sprout" };
  return msg.mirror ? { kind: "reply" } : undefined;
}

export function lookupBeanMessage(file: string, surface: MessageSurface, messageId: string): BeanMessage | undefined {
  const row = openDb(file).prepare("SELECT kind, ref, version FROM bean_messages WHERE surface = ? AND message_id = ?")
    .get(surface, messageId) as { kind: BeanMessageKind; ref: string | null; version: number | null } | undefined;
  return row ? { kind: row.kind, ...(row.ref !== null ? { ref: row.ref } : {}), ...(row.version !== null ? { version: row.version } : {}) } : undefined;
}

export interface ReceiptKey { surface: MessageSurface; messageId: string; actorId: string; verb: string }

/** Atomically claims one reaction action: false = this actor already did this verb on this message
 * (a replay or a remove + re-add). Prunes rows past 30 days. */
export function claimReactionReceipt(file: string, k: ReceiptKey, now: Date = new Date()): boolean {
  const db = openDb(file);
  const at = now.getTime();
  db.prepare("DELETE FROM reaction_receipts WHERE created_at < ?").run(at - KEEP_MS);
  return Number(db.prepare("INSERT OR IGNORE INTO reaction_receipts (surface, message_id, actor_id, verb, created_at) VALUES (?, ?, ?, ?, ?)")
    .run(k.surface, k.messageId, k.actorId, k.verb, at).changes) === 1;
}

/** Gives a claim back when its action changed nothing, so a later reaction can try again. */
export function releaseReactionReceipt(file: string, k: ReceiptKey): void {
  openDb(file).prepare("DELETE FROM reaction_receipts WHERE surface = ? AND message_id = ? AND actor_id = ? AND verb = ?")
    .run(k.surface, k.messageId, k.actorId, k.verb);
}
