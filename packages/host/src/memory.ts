import { randomUUID } from "node:crypto";
import {
  OWNER_SUBJECT, type ChatTurn, type ConverseDeps, type DreamDigest, type ExtractResult,
  type Memory, type Project, type RecallScope,
} from "@bean/core";

export interface MemoryHandlerDeps {
  /** No subject = every row (Persona's admin view); extraction reads the owner's scope. */
  loadMemories: (file: string, subject?: string[] | null, scope?: RecallScope) => Promise<Memory[]>;
  // Every write is insert-only or per-row: auto-remember, a chatops bot, and the Persona panel
  // can all write at once, and a whole-list replace would silently drop one of them
  // (.memory/safety-memory-append-vs-replace.md).
  appendMemories: (file: string, additions: Memory[]) => Promise<void>;
  updateMemory: (file: string, id: string, text: string) => Promise<void>;
  updateMemoryCategory: (file: string, id: string, category: string | null) => Promise<void>;
  renameMemoryCategory: (file: string, from: string, to: string) => Promise<number>;
  ownerSubjectIds?: () => Promise<string[]>;
  /** Channel captures' current names by `sourceId` (`<surface>:<conversationId>`): the Settings
   * alias, else the platform name. Display only; a missing id keeps the row's capture-time title. */
  sourceLabels?: () => Map<string, string>;
  deleteMemories: (file: string, ids: string[]) => Promise<string[]>;
  extractMemories: (
    transcript: ChatTurn[], existing: Memory[], projects: Project[], deps: ConverseDeps, opts?: { categorize?: boolean },
  ) => Promise<ExtractResult>;
  loadProjects: (file: string) => Promise<Project[]>;
  converse: ConverseDeps["chat"];
  getModel: () => string;
  /** Config `autoMemory`, read per episode so a Settings toggle applies without restart. */
  autoMemory: () => boolean;
  /** A non-empty automatic batch landed — the host checks dream. Silent (#1214):
   * no bubble, no chat row; Persona's "Just remembered · Undo" is the receipt. `pendingIds` reads
   * the ids whose Undo is live *now* (a later batch may have replaced it). */
  onMemoryBatch?: (pendingIds: () => string[]) => void;
  /** An episode broke (model call or store) — main shows a sticky failure bubble, so
   * "broken" no longer looks like "nothing worth saving". */
  onMemoryFailure?: () => void;
  getLastDream: (file: string) => Promise<DreamDigest | undefined>;
  restoreDreamRun: (file: string, runId: string) => Promise<{ restored: number; skipped: number }>;
  dreamDetails: (file: string, runId: string) => Promise<{ before: string[]; after?: string }[]>;
  dbFile: string;
  projectsFile: string;
}

/** The latest auto-remember batch — Persona's "Just remembered" + Undo. Held in main's memory
 * only: the Undo window lasts until the next batch (or an app restart). */
export interface MemoryBatch { ids: string[]; at: string }

/** A chat goes quiet for this long → its episode is written to memory. */
export const EPISODE_IDLE_MS = 10 * 60_000;
// ponytail: an env override rather than a Settings knob — the e2e suite shortens the wait, and
// it is the one dial to turn if 10 minutes proves wrong in use.
export const episodeIdleMs = (): number => (Number(process.env.BEAN_EPISODE_IDLE_MS) > 0 ? Number(process.env.BEAN_EPISODE_IDLE_MS) : EPISODE_IDLE_MS);

export function buildMemoryHandlers(deps: MemoryHandlerDeps) {
  let lastBatch: MemoryBatch | undefined;
  // The open chats (mount ids) and each one's own 🕶, gone at its release: a late reply finds none and reads as off the record.
  const chats = new Map<string, boolean>();
  const asKnown = (texts: string[]): Memory[] => [...new Set(texts)].map((text): Memory => ({ id: "", text, createdAt: "" }));
  const pendingIds = (): string[] => lastBatch?.ids ?? [];
  const extract = async (transcript: ChatTurn[], extra: Memory[]): Promise<Memory[]> => {
    const [existing, projects] = await Promise.all([
      // Shared + the owner's subjects only (#1215): a member's private DM rows never reach the prompt.
      (deps.ownerSubjectIds?.() ?? Promise.resolve([OWNER_SUBJECT])).then((ids) => deps.loadMemories(deps.dbFile, ids, { allSources: true })),
      deps.loadProjects(deps.projectsFile),
    ]);
    const { candidates, rejected, failed } = await deps.extractMemories(
      transcript, extra.length ? [...existing, ...extra] : existing, projects,
      { chat: deps.converse, model: deps.getModel() }, { categorize: true },
    );
    // Counts only — a rejected candidate's text may be exactly what validation refused to keep.
    if (rejected > 0) console.warn(`auto-remember: rejected ${rejected} candidate(s)`);
    if (failed) throw new Error("auto-remember: extraction model call failed");
    const at = new Date().toISOString();
    return candidates.map((c) => ({
      id: randomUUID(), text: c.text, projectPath: c.projectPath, createdAt: at, subjectId: OWNER_SUBJECT, ...(c.category ? { category: c.category } : {}),
      ...(c.kind ? { kind: c.kind } : {}), ...(c.expiresAt ? { expiresAt: c.expiresAt } : {}), ...(c.evidence ? { evidence: c.evidence } : {}),
    }));
  };
  /** Writes a batch as the live "Just remembered · Undo" one. False = `write` turned it down. */
  const land = (batch: Memory[], write: () => boolean): boolean => {
    if (batch.length === 0) return write();
    // Pending before the insert lands, so a dream snapshot can never see these rows without
    // also seeing them as the live Undo batch it must leave alone.
    const prevBatch = lastBatch;
    lastBatch = { ids: batch.map((m) => m.id), at: batch[0]!.createdAt };
    let landed = false;
    try {
      landed = write();
    } finally {
      if (!landed) lastBatch = prevBatch;
    }
    if (landed) deps.onMemoryBatch?.(pendingIds);
    return landed;
  };
  return {
    /** A chat (mount) opened. */
    open: (key: string): void => {
      if (!chats.has(key)) chats.set(key, false);
    },
    /** A core-owned room's episode (#1888). `commit` saves what it left (nothing, with autoMemory off: that episode is
     * over, not kept for later) with the chat's cursor in one transaction; false = it wrote nothing. */
    rememberEpisode: async (turns: ChatTurn[], known: string[], commit: (batch: Memory[]) => boolean): Promise<Memory[]> => {
      try {
        const found = deps.autoMemory() ? await extract(turns, asKnown(known)) : [];
        const batch = deps.autoMemory() ? found : []; // switched off meanwhile
        return land(batch, () => commit(batch)) ? batch : [];
      } catch (err) {
        deps.onMemoryFailure?.();
        throw err;
      }
    },
    list: async (): Promise<Memory[]> => {
      const labels = deps.sourceLabels?.();
      return (await deps.loadMemories(deps.dbFile)).map((m) => {
        const label = m.sourceId && labels?.get(m.sourceId);
        return label ? { ...m, sourceTitle: label } : m;
      });
    },
    append: (additions: Memory[]): Promise<void> => deps.appendMemories(deps.dbFile, additions),
    update: (id: string, text: string): Promise<void> => deps.updateMemory(deps.dbFile, id, text),
    updateCategory: (id: string, category: string | null): Promise<void> => deps.updateMemoryCategory(deps.dbFile, id, category),
    renameCategory: (from: string, to: string): Promise<number> => deps.renameMemoryCategory(deps.dbFile, from, to),
    ownerIds: (): Promise<string[]> => deps.ownerSubjectIds?.() ?? Promise.resolve([]),
    delete: async (ids: string[]): Promise<number> => (await deps.deleteMemories(deps.dbFile, ids)).length,
    /** A chat's 🕶 chip changed. */
    setIncognito: (key: string, on: boolean): void => { if (chats.has(key)) chats.set(key, on); },
    /** A chat's live 🕶 chip — also keeps its delegate instructions out of `delegate_runs`. A released chat reads on. */
    isIncognito: (key: string): boolean => chats.get(key) ?? true,
    /** The chat mount is gone. */
    release: (key: string): void => { chats.delete(key); },
    batch: (): MemoryBatch | undefined => lastBatch,
    /** Ids whose Undo is live now — a scheduled dream leaves them alone too. */
    pendingIds,
    lastDream: (): Promise<DreamDigest | undefined> => deps.getLastDream(deps.dbFile),
    /** Undo last dream: restores only groups untouched since; `skipped` = kept user edits. */
    undoLastDream: async (): Promise<{ restored: number; skipped: number }> => {
      const d = await deps.getLastDream(deps.dbFile);
      return d && !d.undone ? deps.restoreDreamRun(deps.dbFile, d.runId) : { restored: 0, skipped: 0 };
    },
    dreamDetails: async (): Promise<{ before: string[]; after?: string }[]> => {
      const d = await deps.getLastDream(deps.dbFile);
      return d ? deps.dreamDetails(deps.dbFile, d.runId) : [];
    },
    /** Deletes exactly the last batch's ids (rows edited since are still that batch's rows). */
    undoBatch: async (): Promise<number> => {
      if (!lastBatch) return 0;
      const n = (await deps.deleteMemories(deps.dbFile, lastBatch.ids)).length;
      lastBatch = undefined;
      return n;
    },
  };
}
