import {
  isWorkRunAction, loadRoutineStates, locateWorkFile, routineStateFile, readWorkFile, workAct, workGet, workList, workRunAct,
  type WorkAction, type WorkActResult, type WorkDetail, type WorkFacts, type WorkFileData, type WorkListFilter, type WorkPage, type WorkRunDeps,
} from "@bean/core";

/** The owner's works (#1784), for the shells only: bots and members get no path to these. */
export function buildWorkHandlers({ dir, facts, ...run }: { dir: string; facts: () => Promise<WorkFacts> } & Omit<WorkRunDeps, "now">) {
  /** A run named by its start gets its record's id; one the history no longer has finds nothing. */
  const named = async (filter: WorkListFilter): Promise<WorkListFilter> => {
    const { run } = filter;
    if (!run || "runId" in run) return filter;
    const runId = (await loadRoutineStates(routineStateFile(dir)))[run.routine]?.history.find((r) => r.startedAt === run.startedAt)?.id;
    return runId === undefined ? filter : { ...filter, run: { runId } };
  };
  return {
    list: async (filter: WorkListFilter, cursor?: string): Promise<WorkPage> => workList(dir, await named(filter), cursor, await facts()),
    get: async (id: string): Promise<WorkDetail> => workGet(dir, id, await facts()),
    act: async (id: string, action: WorkAction): Promise<WorkActResult> =>
      isWorkRunAction(action) ? workRunAct(dir, id, action, { facts, ...run }) : workAct(dir, id, action, await facts()),
    file: (id: string, fileId: string): Promise<WorkFileData> => readWorkFile(dir, id, fileId),
    /** Its path: never a remote op, and never sent to a renderer. */
    locate: (id: string, fileId: string): string | undefined => locateWorkFile(dir, id, fileId),
  };
}
