import { endChatLeg, HOME_THREAD_ID, LEG_SUMMARY_MAX, openChatLeg, setChatWorkProject, type CliName } from "@bean/core";

/** One turn of an agent in a chat: a live session's, or a whole delegate run. */
export interface ChatTurnStart {
  runId: string;
  agent: CliName;
  projectPath: string;
  /** The chat (mount) it runs in, or the saved chat a linked session runs on for while no window holds it. */
  at: { mountId: string } | { threadId: string };
}
export interface ChatTurnEnd { status: "ok" | "failed" | "stopped"; summary?: string }

export interface ChatWorkDeps {
  dbFile: string;
  /** The saved chat a mount writes, once it does. */
  threadOf: (mountId: string) => string | undefined;
  projectName: (path: string) => Promise<string | undefined>;
  now?: () => Date;
}

/** Records agents' turns on their chat's work (#1792). A turn can begin before its chat's first save:
 * it waits here, with its times, until `saved` — and goes with the chat when that is never saved (off the record). */
export function createChatWork(deps: ChatWorkDeps) {
  const now = deps.now ?? (() => new Date());
  const turns = new Map<string, ChatTurnStart & { startedAt: Date; legId?: string; end?: ChatTurnEnd & { at: Date } }>();
  // The record must never break the agent's own event flow.
  const guarded = (fn: () => void): void => {
    try { fn(); } catch (err) { console.error("bean: recording a chat agent's turn failed:", err instanceof Error ? err.message : String(err)); }
  };

  const write = (runId: string): void => guarded(() => {
    const t = turns.get(runId);
    if (!t) return;
    if (!t.legId) {
      const threadId = "threadId" in t.at ? t.at.threadId : deps.threadOf(t.at.mountId);
      if (threadId === HOME_THREAD_ID) { turns.delete(runId); return; }
      const leg = threadId === undefined ? undefined : openChatLeg(deps.dbFile, { threadId, agent: t.agent, runId }, () => t.startedAt);
      if (!leg) return;
      t.legId = leg.legId;
      void deps.projectName(t.projectPath)
        .then((name) => { if (name !== undefined) setChatWorkProject(deps.dbFile, leg.workId, name); })
        .catch((err: unknown) => console.error("bean: finding a chat work's project failed:", err));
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
    /** A turn that never began here (nothing ran) is none. */
    end(runId: string, { status, summary }: ChatTurnEnd): void {
      const t = turns.get(runId);
      if (!t || t.end) return;
      const text = summary?.trim().slice(0, LEG_SUMMARY_MAX);
      t.end = { status, ...(text ? { summary: text } : {}), at: now() };
      write(runId);
    },
    /** The chat was saved: its turns so far go on record. */
    saved(mountId: string): void {
      for (const [runId, t] of [...turns]) if (!t.legId && "mountId" in t.at && t.at.mountId === mountId) write(runId);
    },
    /** The chat is gone: turns that never got on record go with it. */
    release(mountId: string): void {
      for (const [runId, t] of [...turns]) if (!t.legId && "mountId" in t.at && t.at.mountId === mountId) turns.delete(runId);
    },
    /** Runs of this process that are still going: a recovery must not call them interrupted. */
    running: (): string[] => [...turns].flatMap(([runId, t]) => (t.legId ? [runId] : [])),
  };
}
