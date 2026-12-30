import type { LiveCli } from "@bean/core";
import type { RoomMeta } from "@bean/host";

/** One of the chat's agent sessions (#1452). `stopping` = its turn, or all of it, was told to stop. */
export interface LiveState {
  agent: LiveCli; sessionId: string; turns: number; busy: boolean; stopping: boolean;
  /** Unset while the core still checks its start. */
  projectPath?: string; model?: string; effort?: string;
  /** The window it ends with (`RoomMeta.live`). */
  mountId?: string;
}
export type LivePool = Partial<Record<LiveCli, LiveState>>;

/** The chat's sessions as its room has them (#1943), one per CLI: of one that ends and its successor, the successor. */
export function livesOf(meta: RoomMeta | undefined): LivePool {
  const pool: LivePool = {};
  for (const { agent, sessionId, turns, state, project, model, effort, mountId } of meta?.live ?? []) {
    pool[agent] = {
      agent, sessionId, turns, busy: state !== "open", stopping: state === "stopping",
      ...(project !== undefined ? { projectPath: project } : {}), ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(mountId ? { mountId } : {}),
    };
  }
  return pool;
}
