import { endChatLeg, HOME_THREAD_ID, isPlanStateOver, LEG_SUMMARY_MAX, openChatLeg, openChatPlan, saveChatPlan, setChatLegSession, setChatWorkProject, type CliName, type PlanProgress } from "@bean/core";

/** One turn of an agent in a chat: a live session's, or a whole delegate run. */
export interface ChatTurnStart {
  runId: string;
  agent: CliName;
  projectPath: string;
  /** The chat it runs in, or the mount when it is in none. */
  at: { mountId: string } | { threadId: string };
}
export interface ChatTurnEnd { status: "ok" | "failed" | "stopped"; summary?: string }

export interface ChatWorkDeps {
  dbFile: string;
  /** The saved chat a mount writes, once it does. */
  threadOf: (mountId: string) => string | undefined;
  projectName: (path: string) => Promise<string | undefined>;
  /** Whether a chat is off the record: nothing is written about it, even while its saved row couldn't be deleted (#1971). */
  isPrivate?: (threadId: string) => boolean;
  now?: () => Date;
}

/** Records agents' turns on their chat's work (#1792). One in a chat with no saved row (off the record) is never written,
 * and goes with its window. */
export function createChatWork(deps: ChatWorkDeps) {
  const now = deps.now ?? (() => new Date());
  const turns = new Map<string, ChatTurnStart & { startedAt: Date; threadId?: string; legId?: string; sessionId?: string; end?: ChatTurnEnd & { at: Date } }>();
  /** Plans still on, by plan id → their entry. */
  const plans = new Map<string, { id: string; threadId: string }>();
  const isPrivate = (threadId: string | undefined): boolean => threadId !== undefined && deps.isPrivate?.(threadId) === true;
  // The record must never break the agent's own event flow.
  const guarded = (fn: () => void): void => {
    try { fn(); } catch (err) { console.error("bean: recording a chat agent's turn failed:", err instanceof Error ? err.message : String(err)); }
  };

  const setProject = (threadId: string, workId: string, path: string): void => {
    void deps.projectName(path)
      .then((name) => { if (name !== undefined && !isPrivate(threadId)) setChatWorkProject(deps.dbFile, workId, name); })
      .catch((err: unknown) => console.error("bean: finding a chat work's project failed:", err));
  };

  const write = (runId: string): void => guarded(() => {
    const t = turns.get(runId);
    if (!t) return;
    const threadId = t.threadId ?? ("threadId" in t.at ? t.at.threadId : deps.threadOf(t.at.mountId));
    if (isPrivate(threadId)) { turns.delete(runId); return; }
    if (!t.legId) {
      if (threadId === HOME_THREAD_ID) { turns.delete(runId); return; }
      const leg = threadId === undefined ? undefined : openChatLeg(deps.dbFile, { threadId, agent: t.agent, runId }, () => t.startedAt);
      if (!leg) {
        if (t.end) turns.delete(runId);
        return;
      }
      t.threadId = threadId;
      t.legId = leg.legId;
      setProject(threadId!, leg.workId, t.projectPath);
      if (t.sessionId) setChatLegSession(deps.dbFile, t.legId, t.sessionId);
    }
    const { end } = t;
    if (!end) return;
    turns.delete(runId);
    endChatLeg(deps.dbFile, t.legId, end.status, end.summary, () => end.at);
  });

  return {
    begin(turn: ChatTurnStart): void {
      if (turns.has(turn.runId)) return;
      turns.set(turn.runId, { ...turn, startedAt: now() });
      write(turn.runId);
    },
    /** The CLI session a turn runs in. */
    session: (runId: string, sessionId: string): void => guarded(() => {
      const t = turns.get(runId);
      if (!t) return;
      t.sessionId = sessionId;
      if (t.legId && !isPrivate(t.threadId)) setChatLegSession(deps.dbFile, t.legId, sessionId);
    }),
    /** A turn that never began here (nothing ran) is none. */
    end(runId: string, { status, summary }: ChatTurnEnd): void {
      const t = turns.get(runId);
      if (!t || t.end) return;
      const text = summary?.trim().slice(0, LEG_SUMMARY_MAX);
      t.end = { status, ...(text ? { summary: text } : {}), at: now() };
      write(runId);
    },
    /** Where a plan of the saved chat `threadId` is now (#1793). It gets an entry only as it begins: one whose chat
     * went off the record meanwhile must not come back. */
    plan: (threadId: string, progress: PlanProgress, projectPath: string): void => guarded(() => {
      if (isPrivate(threadId)) return;
      const over = isPlanStateOver(progress.state);
      const id = plans.get(progress.planId)?.id;
      if (over) plans.delete(progress.planId);
      if (id !== undefined) { saveChatPlan(deps.dbFile, id, progress, now); return; }
      if (over || threadId === HOME_THREAD_ID) return;
      const entry = openChatPlan(deps.dbFile, threadId, progress, now);
      if (!entry) return;
      plans.set(progress.planId, { id: entry.id, threadId });
      setProject(threadId, entry.workId, projectPath);
    }),
    /** The chat went off the record: its turns and plans still on are none of its work any more (`isPrivate` keeps new ones out). */
    forget(chatId: string): void {
      for (const [runId, t] of [...turns]) if ((t.threadId ?? ("threadId" in t.at ? t.at.threadId : deps.threadOf(t.at.mountId))) === chatId) turns.delete(runId);
      for (const [planId, p] of [...plans]) if (p.threadId === chatId) plans.delete(planId);
    },
    /** A window left, and `chatId` when nothing holds that chat any more: turns that never got on record go too. */
    release(mountId: string, chatId?: string): void {
      for (const [runId, t] of [...turns]) if (!t.legId && ("mountId" in t.at ? t.at.mountId === mountId : t.at.threadId === chatId)) turns.delete(runId);
    },
    /** Runs of this process that are still going: a recovery must not call them interrupted. */
    running: (): string[] => [...[...turns].flatMap(([runId, t]) => (t.legId ? [runId] : [])), ...plans.keys()],
  };
}
