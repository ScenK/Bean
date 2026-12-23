import type { HandoffEvent, HandoffRow, OwnerSignalMutation, OwnerSignalResult, SignalEntry, SignalRejection, SproutStanding } from "@bean/core";

/** One bounded page (#1668): signals and events are too big for the panels' 5 s `routinesState` poll. */
export interface BoardQuery { section: "signals" | "events" | "rejections"; after?: string; limit?: number }
/** `next` = pass it as `after` for the rest; absent = that was all. */
export type BoardPage =
  | { section: "signals"; items: SignalEntry[]; next?: string }
  | { section: "events"; items: HandoffEvent[]; next?: string }
  | { section: "rejections"; items: SignalRejection[]; next?: string };
/** `conflict` = the signal changed since the owner looked; `current` is how it reads now (absent = it's gone). */
export type BoardSetResult = { ok: true; signal?: SignalEntry } | { conflict: true; current?: SignalEntry };

export const BOARD_PAGE_MAX = 100;
const BOARD_PAGE_DEFAULT = 50;
export const BOARD_PAGE_BYTES = 256 * 1024;
export const BOARD_CURSOR_BYTES = 512;
export const BOARD_CHANGE_BYTES = 4 * 1024;
export const STANDING_BYTES = 1024;
// The page's own `{section, items, next}` around the rows.
const ENVELOPE_BYTES = 1024;

const bytes = (v: unknown): number => Buffer.byteLength(JSON.stringify(v), "utf8");

export interface BoardDeps {
  signals: () => Promise<SignalEntry[]>;
  /** Newest first, after the row with that id. */
  events: (page: { after?: string; limit: number }) => HandoffRow[];
  rejections: () => SignalRejection[];
  change: (m: OwnerSignalMutation) => OwnerSignalResult;
}

export function buildBoardHandlers(deps: BoardDeps) {
  /** `rows` (up to one more than `limit`) as a page within the byte cap. */
  const fit = <T>(rows: T[], limit: number, cursor: (row: T) => string): { items: T[]; next?: string } => {
    const items: T[] = [];
    let size = ENVELOPE_BYTES;
    let last: string | undefined;
    for (const row of rows) {
      const n = bytes(row) + 1;
      // A row too big for any page (a hand-edited name) is passed over, or it would block the rest.
      const oversized = n + ENVELOPE_BYTES > BOARD_PAGE_BYTES;
      if (items.length >= limit || (!oversized && size + n > BOARD_PAGE_BYTES)) return { items, ...(last !== undefined ? { next: last } : {}) };
      last = cursor(row);
      if (oversized) continue;
      items.push(row);
      size += n;
    }
    return { items };
  };
  return {
    list: async ({ section, after, limit = BOARD_PAGE_DEFAULT }: BoardQuery): Promise<BoardPage> => {
      if (!Number.isInteger(limit) || limit < 1 || limit > BOARD_PAGE_MAX) throw new Error(`limit must be a whole number from 1 to ${BOARD_PAGE_MAX}`);
      if (after !== undefined && (!after || Buffer.byteLength(after, "utf8") > BOARD_CURSOR_BYTES)) throw new Error("malformed page cursor");
      if (section === "signals") {
        return { section, ...fit((await deps.signals()).filter((s) => after === undefined || s.key > after), limit, (s) => s.key) };
      }
      if (section === "events") {
        const rows = deps.events({ ...(after !== undefined ? { after } : {}), limit: limit + 1 })
          .map(({ correlationId: _c, definitionHash: _d, ...e }): HandoffEvent => e);
        return { section, ...fit(rows, limit, (e) => e.id) };
      }
      if (section !== "rejections") throw new Error("no such section");
      // Keyed by time then id: a repeated write moves its row to the top, so a row can't be the marker.
      const key = (r: SignalRejection): string => `${r.lastAt}~${r.id}`;
      const rows = deps.rejections().sort((a, b) => (key(a) < key(b) ? 1 : -1)).filter((r) => after === undefined || key(r) < after);
      return { section, ...fit(rows, limit, key) };
    },
    /** The owner's edit, checked against the version they saw. */
    set: (change: OwnerSignalMutation): BoardSetResult => {
      if (bytes(change) > BOARD_CHANGE_BYTES) throw new Error("that signal change is too large");
      const r = deps.change(change);
      return r.ok ? r : { conflict: true, ...(r.current ? { current: r.current } : {}) };
    },
  };
}

/** `s` within STANDING_BYTES: every sprout's rides each panel poll. The first guards stay; the text is cut last. */
export function boundStanding(s: SproutStanding): SproutStanding {
  let out = s;
  while (bytes(out) > STANDING_BYTES && (out.blocked?.length ?? 0) > 1) out = { ...out, blocked: out.blocked!.slice(0, -1) };
  for (let n = 400; bytes(out) > STANDING_BYTES && n > 0; n -= 50) out = { ...out, text: `${s.text.slice(0, n)}…` };
  return out;
}
