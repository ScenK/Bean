import { randomUUID } from "node:crypto";
import {
  OWNER_SUBJECT, type ChatRequest, type ChatTurn, type ConverseDeps, type ConverseResult, type DreamDigest, type ExtractResult,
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
  /** Config `autoMemory`, read per close so a Settings toggle applies without restart. */
  autoMemory: () => boolean;
  /** A non-empty automatic batch landed (idle or close) — the host checks dream. Silent (#1214):
   * no bubble, no chat row; Persona's "Just remembered · Undo" is the receipt. `pendingIds` reads
   * the ids whose Undo is live *now* (a later batch may have replaced it). */
  onMemoryBatch?: (pendingIds: () => string[]) => void;
  /** A close-time save broke (model call or store) — main shows a sticky failure bubble, so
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

/** A chat goes quiet for this long → its episode is written to memory (a close does it sooner). */
export const EPISODE_IDLE_MS = 10 * 60_000;
// ponytail: an env override rather than a Settings knob — the e2e suite shortens the wait, and
// it is the one dial to turn if 10 minutes proves wrong in use.
export const episodeIdleMs = (): number => (Number(process.env.BEAN_EPISODE_IDLE_MS) > 0 ? Number(process.env.BEAN_EPISODE_IDLE_MS) : EPISODE_IDLE_MS);

/** A transcript turn; `id` = the renderer's turn id (typed turns), matched against the turns an
 * earlier episode of the same chat already covered. */
export type CloseTurn = ChatTurn & { id?: string };

export function buildMemoryHandlers(deps: MemoryHandlerDeps) {
  let lastBatch: MemoryBatch | undefined;
  // Per chat (mount id — see buildChatMounts), dropped at its close or release: typed turns an
  // earlier episode already covered (a later one sees them as context only), and the ids those
  // episodes saved — pending while the chat is open, so dream leaves them alone.
  // `incognito` = the chat's live 🕶 chip (a request's flag is a send-time snapshot); `queue`
  // runs episodes one at a time so the close catch-up sees what the last idle one covered.
  // `forgotten` = texts this chat's forget tool removed: every episode sees them as already
  // remembered, so a turn that stated the fact earlier can't re-save it.
  type ChatWindowState = { turns: Set<string>; ids: string[]; forgotten: string[]; incognito: boolean; queue: Promise<unknown> };
  const windows = new Map<string, ChatWindowState>();
  // One state per opening (`open`), gone at its close or release: a reply that settles later finds none, so it
  // can't bring the chat back without its chip, and a chat opened again starts afresh.
  const close = (key: string): void => { windows.delete(key); };
  // Captures and close catch-ups still running: a quit waits for them (`settled`), or the facts die
  // with the process (#862).
  const inFlight = new Set<Promise<unknown>>();
  const track = <T>(p: Promise<T>): Promise<T> => {
    inFlight.add(p);
    const done = (): void => { inFlight.delete(p); };
    p.then(done, done);
    return p;
  };
  const asKnown = (texts: string[]): Memory[] => [...new Set(texts)].map((text): Memory => ({ id: "", text, createdAt: "" }));
  const pendingIds = (): string[] => [...new Set([...(lastBatch?.ids ?? []), ...[...windows.values()].flatMap((w) => w.ids)])];
  // Turns an earlier episode covered ride as context: not new, so never what a memory is about.
  const uncovered = (transcript: CloseTurn[], w: ChatWindowState | undefined): ChatTurn[] =>
    transcript.map(({ id, ...t }): ChatTurn => (id && w?.turns.has(id) ? { ...t, source: undefined } : t));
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
  const land = async (batch: Memory[], write: () => boolean | Promise<boolean>): Promise<boolean> => {
    if (batch.length === 0) return write();
    // Pending before the insert lands, so a dream snapshot can never see these rows without
    // also seeing them as the live Undo batch it must leave alone.
    const prevBatch = lastBatch;
    lastBatch = { ids: batch.map((m) => m.id), at: batch[0]!.createdAt };
    let landed = false;
    try {
      landed = await write();
    } finally {
      if (!landed) lastBatch = prevBatch;
    }
    if (landed) deps.onMemoryBatch?.(pendingIds);
    return landed;
  };
  const append = async (batch: Memory[]): Promise<boolean> => {
    if (batch.length > 0) await deps.appendMemories(deps.dbFile, batch);
    return true;
  };
  const remember = async (transcript: ChatTurn[], extra: Memory[]): Promise<Memory[]> => {
    const batch = await extract(transcript, extra);
    await land(batch, () => append(batch));
    return batch;
  };
  return {
    /** A chat (mount) opened: its state starts here. */
    open: (key: string): void => {
      if (!windows.has(key)) windows.set(key, { turns: new Set(), ids: [], forgotten: [], incognito: false, queue: Promise.resolve() });
    },
    /** A core-owned room's episode (#1888). `commit` saves what it left (nothing, with autoMemory off: that episode is
     * over, not kept for later) with the chat's cursor in one transaction; false = it wrote nothing. */
    rememberEpisode: async (turns: ChatTurn[], known: string[], commit: (batch: Memory[]) => boolean): Promise<Memory[]> => {
      const found = deps.autoMemory() ? await extract(turns, asKnown(known)) : [];
      const batch = deps.autoMemory() ? found : []; // switched off meanwhile
      return await land(batch, () => commit(batch)) ? batch : [];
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
    /** After a chat reply. A turn that used the explicit remember/forget tools is marked covered
     * (an episode must not re-save a fact from the words that just forgot it). Returns whether
     * the chat should be watched for going quiet. */
    noteTurn: (key: string, req: ChatRequest, result: ConverseResult): boolean => {
      if (req.source !== "typed" || req.incognito || !deps.autoMemory() || result.error) return false;
      const w = windows.get(key);
      if (!w || w.incognito) return false;
      if (req.turnId && (result.remembered?.length || result.forgotten?.length)) w.turns.add(req.turnId);
      if (result.forgotten?.length) w.forgotten.push(...result.forgotten.map((m) => m.text));
      return true;
    },
    /** The chat went quiet: write its episode — every turn since the last one — and keep the chat
     * open. The covered turns become context for the next episode and for the close catch-up. */
    rememberIdle: async (key: string, transcript: CloseTurn[]): Promise<Memory[]> => {
      const w = windows.get(key);
      if (!w) return [];
      // Re-checked before the model call and again before the insert: the chip can be switched
      // on while this episode waits or extracts.
      const offRecord = (): boolean => w.incognito || !deps.autoMemory();
      const ids = transcript.flatMap((t) => t.id ?? []); // this snapshot's turns, not later ones
      const run = w.queue.then(async (): Promise<Memory[]> => {
        if (offRecord()) return [];
        const batch = await extract(uncovered(transcript, w), asKnown(w.forgotten));
        // Closed or released meanwhile: nothing is written here and nothing is marked covered — a close catch-up reviews these turns itself.
        if (offRecord() || windows.get(key) !== w) return [];
        w.ids.push(...batch.map((m) => m.id));
        await land(batch, () => append(batch));
        for (const id of ids) w.turns.add(id);
        return batch;
      });
      // A failure covers nothing: the next quiet spell or the close retries these turns.
      w.queue = run.catch(() => {});
      return track(run);
    },
    /** A chat's 🕶 chip changed — gates its episodes from now on. */
    setIncognito: (key: string, on: boolean): void => {
      const w = windows.get(key);
      if (w) w.incognito = on;
    },
    /** A chat's live 🕶 chip — also keeps its delegate instructions out of `delegate_runs`. A closed or
     * released chat reads on (its chip is gone with its state). */
    isIncognito: (key: string): boolean => windows.get(key)?.incognito ?? true,
    /** The chat mount is gone without a close catch-up: drop its state; nothing more is written. */
    release: close,
    /** Chat close: the last episode — synthesize → append in the background, no review card.
     * Turns an idle episode covered stay as context only; `rejected` = facts the user undid in
     * this chat, shown to extraction as already remembered so they aren't re-saved. */
    rememberOnClose: async (
      transcript: CloseTurn[], opts: { incognito?: boolean; rejected?: string[]; key?: string },
    ): Promise<Memory[]> => {
      const w = opts.key === undefined ? undefined : windows.get(opts.key);
      // An in-flight capture keeps its own reference to `w` — the close-time chip must reach it.
      if (w && opts.incognito) w.incognito = true;
      if (opts.key !== undefined) close(opts.key);
      if (opts.incognito || !deps.autoMemory()) return [];
      // The renderer's undone texts plus this chat's forgets (the quit path sends `rejected: []`).
      const rejected = asKnown([...(opts.rejected ?? []), ...(w?.forgotten ?? [])]);
      // After an idle episode still in flight, so the turns it covers aren't written twice.
      return track((w?.queue ?? Promise.resolve()).then(async () => {
        if (!deps.autoMemory()) return []; // switched off while the idle episode ran
        return remember(uncovered(transcript, w), rejected);
      }).catch((err: unknown) => {
        deps.onMemoryFailure?.();
        throw err;
      }));
    },
    /** Resolves once every episode and close catch-up started so far has finished (either way). */
    settled: async (): Promise<void> => { await Promise.allSettled([...inFlight]); },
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

// Renderer payloads are erased types by the time they cross IPC — keep only well-formed turns.
export function toTranscript(v: unknown): CloseTurn[] {
  if (!Array.isArray(v)) return [];
  const sources = new Set(["typed", "loopback", "ambient", "skill", "summary"]);
  return v.flatMap((t): CloseTurn[] => {
    const o = t as Partial<CloseTurn> | null;
    if (!o || (o.role !== "user" && o.role !== "assistant") || typeof o.content !== "string") return [];
    const turn: CloseTurn = { role: o.role, content: o.content, source: sources.has(o.source as string) ? o.source : undefined };
    if (typeof o.id === "string") turn.id = o.id;
    return [turn];
  });
}
