import { randomUUID } from "node:crypto";
import type { ConverseDeps } from "../converse.js";
import { MEMORY_KINDS, speakerPrefix, type Memory } from "./memory.js";
import { MEMORY_TEXT_MAX, borrowsContext } from "./extract.js";
import { proposeMemoryConsolidation, type ConsolidationResult } from "./consolidate.js";
import {
  applyConsolidation, claimDreamLease, countMemoriesSince, getMemoryMeta, loadMemories, purgeExpiredMemories, releaseDreamLease,
  type DreamDigest, type DreamGroup, type DreamPlan,
} from "./store.js";

// Constants, not config knobs (#177 non-goals).
export const DREAM_MIN_HOURS = 24;
export const DREAM_MIN_NEW = 5;
/** Quiet-store fallback: a dream runs this long after the last one even with few new saves. */
export const DREAM_FALLBACK_DAYS = 7;
/** A fallback-only run drops at most this many rows, so a quiet store isn't slowly eroded. */
export const DREAM_FALLBACK_MAX_DROPS = 3;
/** Bump whenever CONSOLIDATE_INSTRUCTIONS changes: a store last dreamed under older rules is
 * re-reviewed once on the next check (drops still capped per run, so a backlog clears over runs). */
export const DREAM_POLICY_VERSION = 1;
const LEASE_MS = 10 * 60_000;
// One model call per chunk, so a merge never spans two chunks.
// ponytail: chunks are by saved order — sort by category first if cross-chunk duplicates pile up.
const CHUNK = 150;

const KIND_TAG = new RegExp(`^\\{(?:${MEMORY_KINDS.join("|")})\\}\\s*`);
const SAVED_TAG = /^\(saved \d{4}-\d{2}-\d{2}\)\s*/;

/** Strips `factsBlock` metadata a model may echo into `mergedText`: leading `- [id]`, `(saved …)`,
 * `{kind}`, `[re: …]`, and trailing `(project: …)`. Iterates in case an earlier polluted row
 * doubled a wrapper. */
function stripFactFraming(raw: string, members: readonly Memory[], context?: string): string {
  const idTags = members.map((m) => `[${m.id}]`);
  const reTag = context ? `[re: ${context}]` : undefined;
  const projectPath = members[0]?.projectPath;
  const projectTag = projectPath ? `(project: ${projectPath})` : undefined;
  const stripLeadingTag = (s: string): string => {
    const matchedId = idTags.find((tag) => s.startsWith(tag));
    if (matchedId) return s.slice(matchedId.length).trimStart();
    if (SAVED_TAG.test(s)) return s.replace(SAVED_TAG, "");
    if (KIND_TAG.test(s)) return s.replace(KIND_TAG, "");
    if (reTag && s.startsWith(reTag)) return s.slice(reTag.length).trimStart();
    return s;
  };
  let text = raw.trim();
  let prev: string;
  do {
    prev = text;
    // Strip a leading `- ` only when it introduces echoed framing, never plain text.
    const afterDash = text.startsWith("- ") ? text.slice(2).trimStart() : text;
    const stripped = stripLeadingTag(afterDash);
    if (stripped !== afterDash) text = stripped;
    if (projectTag) {
      if (text.endsWith(projectTag)) {
        text = text.slice(0, -projectTag.length).trimEnd();
      } else if (text.endsWith(`${projectTag}.`) || text.endsWith(`${projectTag}。`)) {
        const punct = text.slice(-1);
        const body = text.slice(0, -(projectTag.length + 1)).trimEnd();
        text = body ? (/[。.!?]$/.test(body) ? body : `${body}${punct}`) : "";
      }
    }
  } while (text !== prev);
  return text.trim();
}

/** Code-side validation of the model's proposal — the model is only trusted to suggest:
 * merge groups must be disjoint and single-scope (a global fact never absorbs a project one, and
 * two projects never mix), single-category, single-source, single-context (or unlabeled) and single-speaker (same `Name:` prefix), text non-empty, a rewrite must actually change the text, and drops
 * are capped at max(3, 20%) per run (or `maxDrops`) so a buggy run can't wipe memory. */
export function planDream(memories: Memory[], result: ConsolidationResult, runId: string, at: string, maxDrops?: number): DreamPlan {
  const byId = new Map(memories.map((m) => [m.id, m]));
  const taken = new Set<string>();
  const groups: DreamGroup[] = [];
  for (const merge of result.merges) {
    const members = [...new Set(merge.ids)].map((id) => byId.get(id)).filter((m): m is Memory => m !== undefined);
    if (members.length === 0 || members.some((m) => taken.has(m.id))) continue;
    // A decision never folds into a preference or a moment: recall dates each kind differently.
    if (new Set(members.map((m) => m.kind ?? "")).size > 1) continue;
    if (new Set(members.map((m) => m.projectPath ?? "")).size > 1) continue;
    // One subject per merge (#1215): a shared fact never absorbs a private one, nor two owner ids mix.
    if (new Set(members.map((m) => m.subjectId ?? "")).size > 1) continue;
    // One category and one source per merge: the merged row can carry only one of each.
    if (new Set(members.map((m) => m.category ?? "")).size > 1) continue;
    if (new Set(members.map((m) => m.sourceId ?? "")).size > 1) continue;
    // Context labels (#856): merge only rows whose labels are equal or empty, keep the one label,
    // and never let the label's topic words leak into the merged text (they aren't the user's).
    const contexts = [...new Set(members.flatMap((m) => m.context ?? []))];
    if (contexts.length > 1) continue;
    const text = stripFactFraming(merge.mergedText, members, contexts[0]);
    if (!text) continue;
    // One memory is one notebook entry: a merge that outgrows the capture cap is a design
    // document, hard to recall and quick to go stale.
    if (text.length > MEMORY_TEXT_MAX) continue;
    if (contexts.length > 0 && borrowsContext(text, members.map((m) => m.text), contexts)) continue;
    // A channel-captured fact is "Name: fact" (#463): never fold one speaker's into another's (or
    // the owner's unprefixed one), and the merged text must keep the prefix.
    if (new Set([...members.map((m) => m.text), text].map(speakerPrefix)).size > 1) continue;
    if (members.length === 1 && members[0]!.text === text) continue;
    members.forEach((m) => taken.add(m.id));
    const { projectPath, category, sourceId, sourceTitle, kind, subjectId } = members[0]!;
    groups.push({
      ids: members.map((m) => m.id), text, projectPath, category, sourceId, sourceTitle, context: contexts[0],
      ...(kind ? { kind } : {}), ...(subjectId ? { subjectId } : {}),
    });
  }
  const dropCap = maxDrops ?? Math.max(3, Math.floor(memories.length * 0.2));
  let removed = 0;
  for (const id of result.drops) {
    if (removed >= dropCap) break;
    if (!byId.has(id) || taken.has(id)) continue;
    taken.add(id);
    groups.push({ ids: [id] });
    removed++;
  }
  return {
    runId,
    groups,
    expected: [...taken].map((id) => byId.get(id)!),
    digest: {
      runId, at, removed,
      merged: groups.filter((g) => g.text !== undefined && g.ids.length > 1).length,
      rewritten: groups.filter((g) => g.text !== undefined && g.ids.length === 1).length,
    },
  };
}

export interface DreamDeps extends ConverseDeps {
  dbFile: string;
  now?: () => Date;
  /** Ids to leave alone — the auto-save batch whose Undo is live (merging it would swap its ids
   * out from under "Just remembered"). A getter, read at snapshot time: a later close can
   * replace the pending batch while this run waits. Rows saved after the snapshot are never
   * in the plan, so they're safe either way. */
  exclude?: () => string[];
  /** The owner's private subjects (core `ownerSubjectIds`): each is consolidated as its own pool,
   * beside the shared one. Absent = shared rows only. Never a member's id. */
  ownerIds?: () => Promise<string[]>;
  /** Leave rows saved this recently alone — a chatops-triggered run can't see the desktop's live
   * Undo batch (another process), so it skips anything that could still be in it. */
  keepNewerThanMs?: number;
}

type DreamReason = "new" | "policy" | "fallback";

/** Why a dream is due now, if it is. Only with a non-empty pool (shared + owner rows, the same
 * scoped count — never a member's row), and any of: ≥24h and ≥5 new rows since the last dream; a
 * stored policy version below DREAM_POLICY_VERSION (absent = 0); or ≥7 days since the last dream. */
async function dueReason(dbFile: string, now: Date, ownerIds: string[]): Promise<DreamReason | undefined> {
  if ((await countMemoriesSince(dbFile, "", ownerIds)) === 0) return undefined;
  const last = (await getMemoryMeta(dbFile, "lastDreamAt")) as string | undefined;
  const sinceMs = last ? now.getTime() - Date.parse(last) : Infinity;
  if ((Number(await getMemoryMeta(dbFile, "dreamPolicyVersion")) || 0) < DREAM_POLICY_VERSION) return "policy";
  // Derivable from created_at (no counter to race on); "" sorts before every ISO date.
  if (sinceMs >= DREAM_MIN_HOURS * 3_600_000 && (await countMemoriesSince(dbFile, last ?? "", ownerIds)) >= DREAM_MIN_NEW) return "new";
  // Never dreamed = no fallback clock yet (in practice the policy check covers such a store).
  return last && sinceMs >= DREAM_FALLBACK_DAYS * 24 * 3_600_000 ? "fallback" : undefined;
}

/** Background consolidation, checked on an event (after each desktop auto-save and chatops DM
 * episode) and on the host's scheduled check. Runs when `dueReason` says so. A lease in
 * memory_meta keeps two triggers/processes from both running; no transaction spans the model
 * call — applyConsolidation re-verifies every touched row instead. Returns the digest when
 * something changed. Never throws; a model failure, lost lease or apply conflict leaves
 * lastDreamAt and the policy version unchanged. */
export async function maybeDream(deps: DreamDeps): Promise<DreamDigest | undefined> {
  const now = deps.now ?? (() => new Date());
  try {
    await purgeExpiredMemories(deps.dbFile, now().getTime());
    const ownerIds = [...new Set(await deps.ownerIds?.() ?? [])];
    if (!(await dueReason(deps.dbFile, now(), ownerIds))) return undefined;
    const runId = randomUUID();
    if (!(await claimDreamLease(deps.dbFile, runId, now().getTime(), LEASE_MS))) return undefined;
    try {
      // Re-check under the lease: another run may have committed between the check and the claim.
      const reason = await dueReason(deps.dbFile, now(), ownerIds);
      if (!reason) return undefined;
      const skip = new Set(deps.exclude?.() ?? []);
      const freshFrom = deps.keepNewerThanMs === undefined ? undefined : new Date(now().getTime() - deps.keepNewerThanMs).toISOString();
      // Shared rows plus the owner's own subjects — never a member's private row. Each subject is
      // its own pool with its own model calls (#1215), so no merge can span two subjects.
      // ponytail: a dated row is left out too — the merged row and the undo history don't carry
      // expires_at. It expires and is purged on its own; carry the column if merges are missed.
      const memories = (await loadMemories(deps.dbFile, ownerIds, { allSources: true, now: now().getTime() }))
        .filter((m) => !skip.has(m.id) && !m.expiresAt && (freshFrom === undefined || m.createdAt <= freshFrom));
      const pools = new Map<string, Memory[]>();
      for (const m of memories) pools.set(m.subjectId ?? "", [...(pools.get(m.subjectId ?? "") ?? []), m]);
      const result: ConsolidationResult = { merges: [], drops: [] };
      let calls = 0;
      for (const pool of pools.values()) {
        for (let i = 0; i < pool.length; i += CHUNK) {
          // Each chunk gets a fresh lease window (a re-claim by the holder renews it); lost = stop.
          if (calls++ > 0 && !(await claimDreamLease(deps.dbFile, runId, now().getTime(), LEASE_MS))) return undefined;
          const part = await proposeMemoryConsolidation(pool.slice(i, i + CHUNK), { chat: deps.chat, model: deps.model }, now());
          if (part.failed) return undefined; // an outage leaves the watermark alone — retried next close
          result.merges.push(...part.merges);
          result.drops.push(...part.drops);
        }
      }
      const plan = {
        ...planDream(memories, result, runId, now().toISOString(), reason === "fallback" ? DREAM_FALLBACK_MAX_DROPS : undefined),
        policyVersion: DREAM_POLICY_VERSION,
      };
      // Applied even when empty: it stamps lastDreamAt so the next close doesn't re-ask the model.
      const applied = await applyConsolidation(deps.dbFile, plan, now().getTime());
      return applied && plan.groups.length > 0 ? plan.digest : undefined;
    } finally {
      await releaseDreamLease(deps.dbFile, runId);
    }
  } catch (err) {
    console.error("dream failed:", err);
    return undefined;
  }
}
