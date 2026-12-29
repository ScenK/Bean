import * as core from "@bean/core/chat-transcript";
import { newId, type ChatItem } from "../../shared/chat-types.js";

// A desktop chat thread's saved form lives in core (`@bean/core/chat-transcript`); here it only gets this
// window's ids (`newId`) by default. See .memory/project-desktop-chat-history.md.

export {
  applySproutEnd, awayBatch, AWAY_PREFIX, boundLive, continuedTo, conversationKeys, GAP_MS, HOME_THREAD_ID, IMAGE_PLACEHOLDER, isOutcomeTurn,
  MAX_TARGETS, normalizeForSave, pdfAskAgain, restoredPdf, resumesAfterGap, settleRestoredSprouts, SPROUT_UNKNOWN, sproutLoopback, sproutResultLine,
  THREAD_ITEMS_MAX, THREAD_LIVE_SLACK, THREAD_MAX_BYTES, THREAD_TEXT_MAX, threadTitle, timeDividers, TRIM_NOTICE, trimNoticeText,
} from "@bean/core/chat-transcript";
export type { BindingEndView, MainPullView, SproutEnd } from "@bean/core/chat-transcript";

export const restoreItems = (saved: unknown, nextId = newId): ChatItem[] => core.restoreItems(saved, nextId);
export const withBootstrapSummary = (items: ChatItem[], brief: string, nextId = newId): ChatItem[] => core.withBootstrapSummary(items, brief, nextId);
export const postItem = (p: core.PostIn, batch?: string, nextId = newId): Extract<ChatItem, { kind: "post" }> => core.postItem(p, batch, nextId);
export const newPostItems = (items: readonly ChatItem[], posts: ReadonlyArray<core.PostIn>, nextId = newId): ChatItem[] => core.newPostItems(items, posts, nextId);
export const applyMainPull = (items: ChatItem[], pull: core.MainPullView, gen?: string, nextId = newId): ChatItem[] => core.applyMainPull(items, pull, gen, nextId);
export const bindingEndedItems = (e: core.BindingEndView, fallbackTitle: string, nextId = newId): ChatItem[] => core.bindingEndedItems(e, fallbackTitle, nextId);

/** A divider's label, in the viewer's local time: absolute, never relative ("Thu, Nov 20 · 9:12 AM"). */
export const dividerLabel = (at: string): string => {
  const d = new Date(at);
  return `${d.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" })} · ${d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}`;
};
