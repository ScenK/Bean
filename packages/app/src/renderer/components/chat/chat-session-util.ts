import type { ImageAttachment, LiveCli } from "@bean/core";
import type { BoundDelivery, BoundView, LiveReceipt } from "@bean/host";
import type { QueuedMessage, StatusRow } from "@bean/core/chat-transcript";
import { AGENT_NAMES } from "../../shared/AgentAvatar.js";
import { MAX_IMAGES_PER_MESSAGE, newId, type ChatQuote, type PinnedPdf } from "../../shared/chat-types.js";
import type { ChatDraft, ChatTasks, LinkedThread } from "./chat-session-types.js";

// What one chat (ChatSession.tsx) works with that needs none of its state.

// Leaving an off-the-record chat discards it, so a running delegate, live session or terminal command
// asks Keep/Stop first (`switchTo` = the pick). Any other chat with work stays mounted, hidden. `null` = no card.
// Window close asks in the shell (ChatWindow), across every chat.
export type LeaveFlow = { switchTo: string; title: string; stop: string } | null;

/** Desktop chat history: a change is written at most this long after it lands. */
export const THREAD_SAVE_MS = 1000;

/** One of the chat's agent sessions — at most one per CLI (#1452). `key` tells a start apart from a later one; `sessionId` arrives with
 * the `started` event (or liveStart's result); texts typed before it are `queued`. `continuing` =
 * resumed from a receipt (Continue live). `receipt` = the CLI's own session, from the `session` event.
 * (Texts sent to a continued session before its resume is confirmed stay unaccepted until it is; it opens lazily, on
 * the first send) — handed back to the composer if the host rejects the id. `model` = the `--model` it
 * launched with, or the recorded one a resume kept (unset = the agent's default). `stopping` = a Stop is in flight,
 * until the next `turn`/`ended` or main refuses it. Its user rows carry `pending[agent] = key` until the agent
 * picks them up (`consumed`), the send is refused, or the session ends (#746). */
export interface LiveState {
  key: string; agent: LiveCli; projectPath: string; model?: string; effort?: string; sessionId?: string; turns: number; busy: boolean;
  queued: { text: string; rowId: string }[];
  continuing?: boolean; receipt?: LiveReceipt; stopping?: boolean;
  /** The ended session (its receipt id) this one resumes — refused, it isn't offered again. */
  resumedFrom?: string;
  /** Its user rows: stamped with the session (`live`) once it reports its id. */
  rows: string[];
}
export type LivePool = Partial<Record<LiveCli, LiveState>>;

/** Bean's leg of a mixed `@bean` fan-out (#1513): the live agents the shared row also went to. */
export type SharedRow = { coRecipients: LiveCli[] };
/** What a turn answers, for a core-owned room: the card it runs, or the sprout run it is about. */
export type TurnRef = { cardId?: string; jobId?: string };

export const ipcError = (err: unknown): string => (err instanceof Error ? err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, "") : String(err));

export const linkedOf = (v: BoundView): LinkedThread => ({ title: v.title, conversationId: v.conversationId, delivery: v.delivery });
export const sameDelivery = (a: BoundDelivery, b: BoundDelivery): boolean => a.state === b.state && (a.waiting ?? 0) === (b.waiting ?? 0);

/** Running commands for a card: "npm", "npm and vim", "npm, vim + 1 more". */
export function commandList(cmds: string[]): string {
  if (cmds.length <= 2) return cmds.join(" and ");
  return `${cmds.slice(0, 2).join(", ")} + ${cmds.length - 2} more`;
}

/** The leave card for a chat that's discarded on leaving (off the record, or empty), if it has work. */
export function leaveTitle(t: ChatTasks): string | undefined {
  const task = t.delegates > 0 || (t.live?.length ?? 0) > 0;
  const cmds = t.terminal ?? [];
  if (cmds.length > 0) {
    return `Leaving discards this chat and stops ${task ? "its task and " : ""}${commandList(cmds)} in its terminal${cmds.length > 1 ? "s" : ""}.`;
  }
  if (task) return "Leaving discards this chat and stops its task.";
  return t.queued ? "Leaving discards this chat and the messages you queued." : undefined;
}

export const GONE_FROM_HISTORY = "That chat is no longer in history — it was deleted, or not opened for 90 days.";
/** A gather that hasn't answered by then is given up on: the quote goes along without it. */
export const GATHER_TIMEOUT_MS = 60_000;
export const TASK_TITLE_MAX = 80; // core DESKTOP_CHAT_TITLE_MAX

/** A linked thread's catalogued session as a Continue live row (#1588 adopt, #1589 reconnect). */
export const threadSessionRow = (s: { agent: LiveCli; sessionId: string }, title: string): StatusRow => ({
  id: newId(), tone: "info", text: `${AGENT_NAMES[s.agent]} session from #${title}`,
  receipt: { sessionId: s.sessionId, agent: s.agent, label: `${s.agent} · ${s.sessionId.slice(0, 4)}…` },
});

/** What a note's images that didn't reach an agent get said about them. */
export function noteImageWarnings(agent: LiveCli, failed: number, over: number): Array<{ text: string; tone: "info" | "error" }> {
  const s = (n: number): string => (n === 1 ? "" : "s");
  return [
    ...(failed ? [{ text: `${failed} image${s(failed)} in this note couldn't be attached for ${AGENT_NAMES[agent]}.`, tone: "error" as const }] : []),
    ...(over ? [{ text: `${over} more image${s(over)} in this note ${over === 1 ? "wasn't" : "weren't"} handed to ${AGENT_NAMES[agent]}.`, tone: "info" as const }] : []),
  ];
}

/** Everything typed or attached in a chat that is gone, as one draft: the messages still queued, then the composer. */
export function leftDraft(
  typed: string, staged: ImageAttachment[], quoted: ChatQuote | undefined, unsent: PinnedPdf | undefined,
  queued: readonly QueuedMessage[], pdfs: ReadonlyMap<string, PinnedPdf>,
): ChatDraft | undefined {
  const text = [...queued.map((m) => m.text), typed].filter(Boolean).join("\n\n");
  const images = [...queued.flatMap((m) => m.images ?? []), ...staged].slice(0, MAX_IMAGES_PER_MESSAGE);
  const quote = quoted ?? queued.find((m) => m.quote)?.quote;
  const pdf = unsent ?? queued.map((m) => pdfs.get(m.id)).find(Boolean);
  return text || images.length || quote || pdf ? { text, ...(images.length ? { images } : {}), ...(quote ? { quote } : {}), ...(pdf ? { pdf } : {}) } : undefined;
}

/** One line for what waits behind + New task chat; `waits` with nothing typed or attached = a card. */
export const previewOf = (text: string, images: number, pdf: PinnedPdf | undefined, quote: ChatQuote | undefined, waits: boolean): string => (
  text.split("\n")[0]
  || (images > 0 ? "📎 image" : pdf ? `📄 ${pdf.filename}` : "")
  || (quote ? `${quote.from === "seed" ? "🌱" : "↩"} ${quote.text.split("\n")[0]}` : "")
  || (waits ? "A card waiting for your answer" : "")
).slice(0, 80);
