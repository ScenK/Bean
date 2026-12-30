import type { RoomAdapters } from "../src/room-adapters.js";

/** For a test of a chat session's own rules: no chat has a room, so every call just runs. */
export const noRooms = (over: Partial<RoomAdapters> = {}): RoomAdapters => {
  const nothing = (): void => {};
  const last = (...args: unknown[]): unknown => (args.at(-1) as () => unknown)();
  return {
    release: nothing, leaveView: () => false, has: () => false, chatOf: () => undefined, allows: () => true, inUse: () => false, endsWith: () => false, viewing: () => undefined, setIncognito: () => undefined,
    linked: nothing, unlinked: nothing, adopted: nothing, regranted: nothing, sproutEnded: nothing, owes: () => false,
    chat: (_k: string, req: unknown, run: (r: unknown) => unknown) => run(req),
    send: last, routineDraft: last, coordination: last, sproutRun: last, todo: last, delegate: last, planControl: last, planGraduate: last,
    planStart: (_k: string, run: () => unknown) => run(),
    liveStart: (_k: string, req: unknown, run: (r: unknown) => unknown) => run(req),
    liveSend: (_k: string, _s: unknown, _t: unknown, delta: unknown, _r: unknown, run: (d: unknown) => unknown) => run(delta),
    liveResume: (_k: string, _s: unknown, delta: unknown, run: (d: unknown) => unknown) => run(delta),
    ...over,
  } as unknown as RoomAdapters;
};
