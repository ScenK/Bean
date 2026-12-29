import { translateError } from "../renderer/components/chat/translate.js";
import { answer, post } from "./native.js";
import type { Built } from "./rows.js";
import type { Asks, ChatView, Row } from "./wire.js";

/** Same JSON value. Kept strings are the same strings, so this stays cheap on a long chat with images. */
export function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || !a || !b || Array.isArray(a) !== Array.isArray(b)) return false;
  const [x, y] = [a as Record<string, unknown>, b as Record<string, unknown>];
  return [...new Set([...Object.keys(x), ...Object.keys(y)])].every((k) => same(x[k], y[k]));
}

/** What to post for `rows`: every id, and only the rows that differ from `sent`'s. */
export function delta(sent: ReadonlyMap<string, Row>, rows: readonly Row[]): { order: string[]; rows: Row[] } {
  return { order: rows.map((r) => r.id), rows: rows.filter((r) => !same(sent.get(r.id), r)) };
}

const COALESCE_MS = 50;
const clean = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T; // an undefined field must not cross as null
type Build = () => { view: ChatView; rows: Built[] };
let build: Build | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;
let sentView: ChatView | undefined;
let sentRows: ReadonlyMap<string, Row> = new Map();

/** Posts the shown chat, unless nothing changed. */
export function flushChat(): void {
  clearTimeout(timer);
  timer = undefined;
  if (!build) return;
  const { view, rows: made } = build();
  const rows = made.map((b) => b.row);
  const next = delta(view.mountId === sentView?.mountId ? sentRows : new Map(), rows);
  if (next.rows.length === 0 && same(view, sentView) && same(next.order, [...sentRows.keys()])) return;
  sentView = view;
  sentRows = new Map(rows.map((r) => [r.id, r]));
  post(clean({ type: "chat", view, ...next }));
}

/** The shown chat changed. Not requestAnimationFrame: it never fires in a page nobody sees. */
export function showChat(b: Build): void {
  build = b;
  timer ??= setTimeout(flushChat, COALESCE_MS);
}

const CHAT_ASKS = ["send", "attachDocument", "removeDocument", "stop", "stopAgent", "endAgent", "pickAgent", "pick", "toggleIncognito",
  "react", "translate", "rowAction", "viewAction", "homePosts", "cardFields", "cardAction"] as const;
export type ChatAsks = { [K in typeof CHAT_ASKS[number]]?: (a: Parameters<Asks[K]>[0]) => ReturnType<Asks[K]> | Promise<Awaited<ReturnType<Asks[K]>>> };
/** The shown chat answers these; the one before it no longer does. */
export function answerChat(asks: ChatAsks): void {
  for (const name of CHAT_ASKS) answer(name, (asks[name] ?? (() => { throw new Error("This chat can't do that here."); })) as never);
}

export const translate = async ({ text }: { text: string }): Promise<string> => {
  try { return await window.bean.translate(text); } catch (err) { throw new Error(translateError(err).error); }
};
