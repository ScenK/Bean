import type { ProposedDelegate } from "@bean/core";
import * as core from "@bean/core/chat-transcript";
import { newId, type ChatItem, type PinnedPdf, type QueuedMessage } from "../../shared/chat-types.js";

// The transcript's card, plan and delegate steps live in core (`@bean/core/chat-transcript`); here they only get
// this window's ids (`newId`) by default, and a queued message its pinned file.

export {
  activePlan, addDelegateProposal, adoptPlan, commitDelegateStart, continueRefusal, expirePending, failedTurnRow, grantCardAfter, hasActiveDelegates,
  hasPendingCard, hasRunningSprouts, markDelegateStarting, offeredPlan, placeContinued, planCardFor, planEnded, planOffered, railPlan, retryRow, runAgainCardId,
  runAgainItems, stoppedTurnRow, withReassigned,
} from "@bean/core/chat-transcript";
export type { PlanItem, QueuedSend } from "@bean/core/chat-transcript";

/** Core's queued message with the pinned file itself: its turn attaches that file, whatever is pinned by then.
 * With `coRecipients` it draws no bubble of its own and never goes back to the composer. */
export type QueuedTyped = Omit<QueuedMessage, "pdf"> & { pdf?: PinnedPdf };
export const queuedRow = ({ pdf, ...m }: QueuedTyped, waiting: boolean): ChatItem =>
  core.queuedRow({ ...m, ...(pdf ? { pdf: { name: pdf.filename, size: pdf.size } } : {}) }, waiting);

export const continuedRows = (threadId: string, title: string, partial: boolean, nextId = newId): ChatItem[] => core.continuedRows(threadId, title, partial, nextId);
export const planRows = (card: core.PlanItem, e: core.PlanUpdate, lastKey: string | undefined, beanName: string, nextId = newId): ReturnType<typeof core.planRows> =>
  core.planRows(card, e, lastKey, beanName, nextId);
export const applyDelegateEventToItems = (items: ChatItem[], e: core.DelegateUpdate, nextId = newId): ReturnType<typeof core.applyDelegateEventToItems> =>
  core.applyDelegateEventToItems(items, e, nextId);
export const continuedDelegateItems = (
  c: { taskId: string; proposal: ProposedDelegate }, id: string, buffered: core.DelegateUpdate[], nextId = newId,
): ReturnType<typeof core.continuedDelegateItems> => core.continuedDelegateItems(c, id, buffered, nextId);
export const adoptContinued = (items: readonly ChatItem[], e: core.DelegateUpdate, id: string, nextId = newId): ChatItem[] | undefined =>
  core.adoptContinued(items, e, id, nextId);
export const attachDelegateTaskId = (
  items: ChatItem[], id: string, taskId: string, instruction: string, buffered: core.DelegateUpdate[], nextId = newId,
): ReturnType<typeof core.attachDelegateTaskId> => core.attachDelegateTaskId(items, id, taskId, instruction, buffered, nextId);
