import {
  readWorkFile, workAct, workGet, workList,
  type WorkAction, type WorkActResult, type WorkDetail, type WorkFacts, type WorkFileData, type WorkListFilter, type WorkPage,
} from "@bean/core";

/** The owner's works (#1784), for the shells only: bots and members get no path to these. */
export function buildWorkHandlers({ dir, facts }: { dir: string; facts: () => Promise<WorkFacts> }) {
  return {
    list: async (filter: WorkListFilter, cursor?: string): Promise<WorkPage> => workList(dir, filter, cursor, await facts()),
    get: async (id: string): Promise<WorkDetail> => workGet(dir, id, await facts()),
    act: async (id: string, action: WorkAction): Promise<WorkActResult> => workAct(dir, id, action, await facts()),
    file: (id: string, fileId: string): Promise<WorkFileData> => readWorkFile(dir, id, fileId),
  };
}
