import type { ProposedDelegate } from "@bean/core";
import * as core from "@bean/core/chat-transcript";
import { newId, type ChatItem } from "../../shared/chat-types.js";

// The transcript's card, plan and delegate steps live in core (`@bean/core/chat-transcript`); here they only get
// this window's ids (`newId`) by default.

export {
  activePlan, addDelegateProposal, adoptPlan, commitDelegateStart, continueRefusal, executingPlan, expirePending, failedTurnRow, hasActiveDelegates,
  hasPendingCard, hasRunningSprouts, markDelegateStarting, offeredPlan, placeContinued, planAgain, planCardFor, planEnded, planOffered, queuedRow, railPlan, retryRow, runAgainCardId, waitingPlan,
  runAgainItems, stoppedTurnRow, withReassigned,
} from "@bean/core/chat-transcript";
export type { PlanAgain, PlanItem, QueuedSend } from "@bean/core/chat-transcript";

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
