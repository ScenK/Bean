import type { DraftImage } from "./staged-images.js";
import type { ImageAttachment } from "@bean/core";
import type { BoundDelivery, BoundView } from "@bean/host";
import { MAX_IMAGES_PER_MESSAGE, type ChatQuote, type PinnedPdf } from "../../shared/chat-types.js";
import type { ChatDraft, ChatTasks, LinkedThread } from "./chat-session-types.js";

// What one chat (ChatSession.tsx) works with that needs none of its state.

// Leaving an off-the-record chat discards it, so a running delegate, live session or terminal command
// asks Keep/Stop first (`switchTo` = the pick). Any other chat with work stays mounted, hidden. `null` = no card.
// Window close asks in the shell (ChatWindow), across every chat.
export type LeaveFlow = { switchTo: string; title: string; stop: string } | null;

/** What goes back to the composer. */
export interface Refill { text: string; images?: ImageAttachment[]; quote?: ChatQuote }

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

export { noteImageWarnings } from "@bean/core/prompt";

/** Everything typed or attached in a chat that is gone, as one draft: the messages still queued, then the composer. */
export function leftDraft(
  typed: string, staged: ImageAttachment[], quoted: ChatQuote | undefined, unsent: PinnedPdf | undefined,
  queued: readonly Pick<ChatDraft, "text" | "images" | "quote">[], labelled: DraftImage[] = [],
): ChatDraft | undefined {
  const text = [...queued.map((m) => m.text), typed].filter(Boolean).join("\n\n");
  const images = [...queued.flatMap((m) => m.images ?? []), ...staged].slice(0, MAX_IMAGES_PER_MESSAGE);
  const quote = quoted ?? queued.find((m) => m.quote)?.quote;
  return text || images.length || quote || unsent ? { text, ...(images.length ? { images } : {}), ...(quote ? { quote } : {}), ...(unsent ? { pdf: unsent } : {}), ...(labelled.length ? { staged: labelled } : {}) } : undefined;
}

/** One line for what waits behind + New task chat; `waits` with nothing typed or attached = a card. */
export const previewOf = (text: string, images: number, pdf: PinnedPdf | undefined, quote: ChatQuote | undefined, waits: boolean): string => (
  text.split("\n")[0]
  || (images > 0 ? "📎 image" : pdf ? `📄 ${pdf.filename}` : "")
  || (quote ? `${quote.from === "seed" ? "🌱" : "↩"} ${quote.text.split("\n")[0]}` : "")
  || (waits ? "A card waiting for your answer" : "")
).slice(0, 80);
