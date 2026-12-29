import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { botHeldText, ChatPanel, type StopTarget } from "./ChatPanel.js";
import { isSyncedKey } from "./SyncedChat.js";
import { MAX_IMAGES_PER_MESSAGE, DOC_NO_PATH, hasPending, insertDroppedPath, newId, userLiveFor, userTargets, withoutPending, type AgentId, type LiveStamp, type UserItem, type ChatItem, type ChatQuote, type PinnedPdf, type ReactionName } from "../../shared/chat-types.js";
import { agentQuoted, mirrorQuote, quoteBlock } from "./quote.js";
import { actionTook, isFeedback, reactionRequest, withReaction } from "./reactions.js";
import { AGENT_NAMES, agentLabel } from "../../shared/AgentAvatar.js";
import { usePersonaName } from "../../shared/persona-name.js";
import { coreOffline, coreStatusNow, onCoreStatusChange } from "../../shared/core-status.js";
import { useOnAttached } from "../../shared/core-read.js";
import { focusComposer } from "./focus-composer.js";
import { isConnectionLost, isRemoteUnsupported, stripIpcPrefix } from "../../shared/remote-refusal.js";
import {
  CARRY_ITEMS, chatTurns, keyedTurns, modelHistory, placeSummary, sinceSummary, handoffItems, lastExchange, liveHandoff, ensureStreaming, applyLiveEvent, consumeLive, isLiveAgent, offerAgent,
  agentDelta, agentStates, commitTurn, cursorOf, resumableReceipt, stopWho,
  LIVE_AGENTS, liveEffortKey, liveModelKey, liveProjectKey, offerLaunch, resolveAgentSelection, validProject, type AgentPick, type AgentPicks,
  projectGate, projectPathOf, SENT, type ProjectState, type ProjectsStatus, type SendVerdict,
  LABEL_LIMIT, imageLabel, nextImageNumber, withImagePaths, type LabeledImage,
} from "./agent-mode.js";
import { resolveSlash, terminalDestination } from "./slash-commands.js";
import { beanOnlyDraft, routeOf } from "./mentions.js";
import { allRefused, fanBlocker, fanFrame, legText, liveBlocker, projectFan, refusalText, settleLeg, stampLive, withTargets, type DeliveryPhase, type DeliveryState } from "./fan-out.js";
import { newRound, newTalk, RELAY_MAX, relayAgents, relayAsk, relayNext, relayWaits, turnEnded } from "./relay.js";
import { ASK_LIMIT, buildDelta, buildHandoff } from "@bean/core/handoff";
import { loadAgentImages } from "./agent-images.js";
import type { TabShortcut } from "./TerminalPane.js";
import { applyMainPull, awayBatch, applySproutEnd, boundLive, continuedTo, conversationKeys, liveItems, newPostItems, normalizeForSave, pdfAskAgain, reopenCards, restoredPdf, restoreItems, resumesAfterGap, settleRestoredSprouts, threadTitle, withBootstrapSummary, bindingEndedItems, type BindingEndView } from "./chat-thread.js";
import { refreshSeeds } from "./seeds.js";
import { refreshReminders } from "./reminders.js";
import { ContinueDiscord } from "./ContinueDiscord.js";
import { planAgain, PlanBar, PlanCard, planEnded, planOffered, withProgress } from "./PlanCard.js";
import { useCapabilities } from "../../shared/capabilities.js";
import { ADOPT_PREFIX, withSaveAck } from "./ChatSidebar.js";
import { composePrompt, delegateOutcomeTurn, DESKTOP_DELEGATE_FINAL_MAX, linkedNoteData, type DelegateOutcome } from "@bean/core/prompt";
import { isTextDocument } from "@bean/core/text-document";
import { RUN_ONCE_UNKNOWN, runOnceResultText, sproutCheckText } from "@bean/core/sprout-trigger";
import { CARD_LEAD, COORDINATION_CHANGED } from "@bean/core/card-record";
import { followUpRefusedText, GRANT_IDLE_MS, GRANT_MISMATCH_TEXT } from "@bean/core/delegate-grant";
import { beanEfforts } from "@bean/core/models";
import { dataUrlToAttachment, labelNoteImages, uploadNoteImages, withNoteImageRefs } from "../../shared/note-images.js";
import type {
  AvailableModel, CliName, ConverseResult, DesktopChatListing, ImageAttachment, KeyedTurn, LiveCli, LinkedNote, Note, PlanProgress, Project, ProposedDelegate, ProposedNote, ProposedSkill, RouteSuggestion, Skill, TaskContext, TurnSource, WorkRow,
} from "@bean/core";
import type { ChatDrop } from "../../../channels.js";
import type { DelegateEvent, LiveEvent, LiveReceipt, LiveStartResult, PlanAnswer, PlanControl, PlanStateEvent, SproutEvent, SproutPush } from "@bean/host";
import type { InterruptedRunNotice } from "../../../ipc.js";
import { heldText } from "./held-chat.js";
import type { BoundDelivery, BoundPull, BoundView, ChatResume, CloseTurn, DeskLinkReply, HeldChat, KeepReason, MainPull, MissedPush, PendingChatThread, ReplyPush } from "@bean/host";

// Leaving an off-the-record chat discards it, so a running delegate, live session or terminal command
// asks Keep/Stop first (`switchTo` = the pick). Any other chat with work stays mounted, hidden. `null` = no card.
// Window close asks in the shell (ChatWindow), across every chat.
type LeaveFlow = { switchTo: string; title: string; stop: string } | null;

// Transcript handed to rememberOnClose — see chatTurns (typed agent steering is citable; agent finals are context).
// Nothing typed since this window loaded = nothing new to remember (a restored chat's turns were
// covered when it first closed), so no extraction call at all. Only the items after the latest
// rolling summary (#975), so an episode's cost stays bounded.
export const closeTranscript = (items: ChatItem[], typedSinceLoad: boolean): CloseTurn[] =>
  typedSinceLoad ? chatTurns(sinceSummary(items), { memory: true }) : [];

/** Desktop chat history: a change is written at most this long after it lands. */
export const THREAD_SAVE_MS = 1000;
/** How often a chat that's working on another device is asked for. */
export const WAIT_MS = 2000;

/** One of the chat's agent sessions — at most one per CLI (#1452). `key` tells a start apart from a later one; `sessionId` arrives with
 * the `started` event (or liveStart's result); texts typed before it are `queued`. `continuing` =
 * resumed from a receipt (Continue live). `receipt` = the CLI's own session, from the `session` event.
 * (Texts sent to a continued session before its resume is confirmed stay unaccepted until it is; it opens lazily, on
 * the first send) — handed back to the composer if the host rejects the id. `model` = the `--model` it
 * launched with, or the recorded one a resume kept (unset = the agent's default). `stopping` = a Stop is in flight,
 * until the next `turn`/`ended` or main refuses it. Its user rows carry `pending[agent] = key` until the agent
 * picks them up (`consumed`), the send is refused, or the session ends (#746). */
interface LiveState {
  key: string; agent: LiveCli; projectPath: string; model?: string; effort?: string; sessionId?: string; turns: number; busy: boolean;
  queued: { text: string; rowId: string }[];
  continuing?: boolean; receipt?: LiveReceipt; stopping?: boolean;
  /** The ended session (its receipt id) this one resumes — refused, it isn't offered again. */
  resumedFrom?: string;
  /** Its user rows: stamped with the session (`live`) once it reports its id. */
  rows: string[];
}
type LivePool = Partial<Record<LiveCli, LiveState>>;

/** `settledTask` = a delegate outcome turn's task (#1132): the host admits a follow-up only for it. */
type QueuedSend = { text: string; display?: string; source?: TurnSource; settledTask?: string };
/** Bean's leg of a mixed `@bean` fan-out (#1513): the live agents the shared row also went to. */
type SharedRow = { coRecipients: LiveCli[] };
/** A message typed while Bean answers (#1435), waiting for its turn. `unsent` = handed back after a
 * failure but its images/quote didn't fit beside the draft: shown "Not sent", never drained.
 * `coRecipients` = Bean's leg of a mixed `@bean` fan-out (#1513): `id` is the shared row already in the
 * transcript (marked `beanQueued`), so it draws no bubble of its own and never goes back to the composer.
 * `pdf` = the document it was sent with: its turn attaches that file, whatever is pinned by then. */
type QueuedTyped = { id: string; text: string; images?: ImageAttachment[]; quote?: ChatQuote; unsent?: true; coRecipients?: LiveCli[]; pdf?: PinnedPdf };
/** Its bubble: "Not read yet" while it waits (`beanQueued`), as agent mode shows a message the session hasn't read. */
export const queuedRow = (m: QueuedTyped, waiting: boolean): ChatItem => ({
  kind: "user", id: m.id, text: m.text, source: "typed", ...(waiting ? { beanQueued: true as const } : {}), ...(m.quote ? { quote: m.quote } : {}),
  ...(m.images?.length ? { images: m.images.map((i) => `data:${i.mimeType};base64,${i.data}`) } : {}),
  ...(m.pdf ? { pdf: { name: m.pdf.filename, size: m.pdf.size } } : {}),
});

/** A chat continued in Discord starts no work here any more: every card still awaiting a tap expires. */
export const expirePending = (items: readonly ChatItem[]): ChatItem[] =>
  items.map((it) => ("state" in it && it.state === "pending" ? { ...it, state: "expired" } as ChatItem : it));

/** The rows a successful Continue in Discord appends: a `partial` note, then the pointer. */
export const continuedRows = (threadId: string, title: string, partial: boolean): ChatItem[] => [
  ...(partial ? [{ kind: "status" as const, id: newId(), text: "The thread opened, but not everything carried over — see the thread.", tone: "error" as const }] : []),
  { kind: "continued", id: newId(), surface: "discord", conversationId: threadId, title },
];

/** A desk-continue refusal code, in words. */
export function continueRefusal(code: string): string {
  switch (code) {
    case "no-owner": return "The Discord bot has no owner set in discord.json.";
    case "thread-failed": return "Couldn't open a thread there — Bean needs Create Public Threads and Send Messages in Threads in that channel.";
    case "unsupported": return "The Discord bot can't take an agent session (live sessions are off).";
    case "cli-missing": return "That agent's CLI isn't installed where the bot runs.";
    case "no-record": return "The bot has no record of this agent session.";
    default: return `The Discord bot refused (${code}).`;
  }
}

export function markDelegateStarting(items: ChatItem[], id: string): ChatItem[] {
  return items.map((it) => (it.kind === "delegate" && it.id === id ? { ...it, state: "starting" as const } : it));
}

export function hasActiveDelegates(items: ChatItem[], pendingStarts: number): boolean {
  return pendingStarts > 0 || items.some((it) => it.kind === "delegate" && (it.state === "starting" || it.state === "running"));
}

/** A sprout card still running (its start in flight, or the run admitted) is work: its chat stays
 * mounted, so the result turn lands there (#921). */
export const hasRunningSprouts = (items: readonly ChatItem[]): boolean =>
  items.some((it) => (it.kind === "sprout" || it.kind === "todo") && (it.state === "running" || it.state === "sending"));

// Every card that waits on a tap; memory/forgot receipts and status rows aren't decisions.
const CARD_KINDS: ReadonlySet<ChatItem["kind"]> = new Set(["proposal", "delegate", "note", "skill", "offer", "todo", "sprout", "send", "routine", "coordination", "plan"]);

type PlanItem = Extract<ChatItem, { kind: "plan" }>;
/** The chat's plan that's starting or hasn't ended (#1456): work — the chat stays mounted (a release
 * would end it), Cmd+W tucks, and a window close asks first. */
export const activePlan = (items: readonly ChatItem[]): PlanItem | undefined =>
  items.findLast((it): it is PlanItem => it.kind === "plan" && (it.state === "starting" || (it.planId !== undefined && !planEnded(it))));

/** The expired plan that can still be continued (#1643): it keeps the chat mounted on a switch (a release
 * drops its saved results), but it isn't running — no close warning, no spinner. */
export const offeredPlan = (items: readonly ChatItem[]): PlanItem | undefined =>
  items.findLast((it): it is PlanItem => it.kind === "plan" && planOffered(it));

/** Card `id` got the plan `planId`: the host holds one plan per chat, so no older card can be continued. */
export const adoptPlan = (items: ChatItem[], id: string, planId: string): ChatItem[] => items.map((it) => {
  if (it.kind !== "plan") return it;
  if (it.id === id) { const { error: _e, ...rest } = it; return { ...rest, state: "started" as const, planId }; }
  if (!it.run?.continuable) return it;
  const { continuable: _c, ...run } = it.run;
  return { ...it, run };
});

/** The card's plan with the agents its steps have now (#1850): the push's, and back to the first one where a step left its list. */
export const withReassigned = (it: PlanItem, e: Pick<PlanStateEvent, "reassigned">): PlanItem => {
  const cliOf = (id: string): LiveCli | undefined =>
    e.reassigned?.find((r) => r.stepId === id)?.cli ?? it.run?.reassigned?.find((r) => r.stepId === id)?.from;
  return { ...it, plan: { ...it.plan, steps: it.plan.steps.map((s) => (s.kind === "delegate" ? { ...s, cli: cliOf(s.id) ?? s.cli } : s)) } };
};

/** The card a plan push is for: its own, or the one whose expired plan it continues. */
export const planCardFor = (items: readonly ChatItem[], e: PlanStateEvent): PlanItem | undefined => {
  const of = (planId: string): PlanItem | undefined => items.find((it): it is PlanItem => it.kind === "plan" && it.planId === planId);
  return of(e.planId) ?? (e.replaces === undefined ? undefined : of(e.replaces));
};

/** The plan the status rail follows: the active one, then still that one (`last`) once it ends — so a
 * plan restored already ended never gets a rail. */
export const railPlan = (items: readonly ChatItem[], last: string | undefined): PlanItem | undefined =>
  activePlan(items) ?? items.find((it): it is PlanItem => it.kind === "plan" && it.id === last && planEnded(it));

/** A link's excerpt (#1189): the last exchange — none while a plan runs, whose steps stay off the thread (#1587). */
export const linkExcerpt = (items: ChatItem[], agent?: LiveCli): { lastAsk?: string; lastFinal?: string } =>
  activePlan(items) ? {} : lastExchange(items, agent);

/** The chat rows a plan push adds: a settled check's output (collapsed on a pass, open at its tail on a
 * fail), and one collapsed "Bean → Agent" row per agent dispatch (`lastKey` = the previous dispatch's). */
export function planRows(card: PlanItem, e: PlanStateEvent, lastKey: string | undefined, beanName: string): { rows: ChatItem[]; key: string | undefined } {
  const rows: ChatItem[] = [];
  if (e.command) {
    const step = card.plan.steps.find((s) => s.id === e.command!.stepId);
    const lines = step?.kind === "command" ? step.command.split("\n") : [e.command.stepId];
    const cmd = `${lines[0]}${lines.length > 1 ? " …" : ""}`;
    const ok = e.command.exitCode === 0;
    rows.push({
      kind: "status", id: newId(), tone: ok ? "done" : "error", details: [e.command.tail.trim() || "(no output)"],
      text: ok ? `Check passed — ${cmd}` : `Check failed (exit ${e.command.exitCode}) — ${cmd}`, ...(ok ? {} : { open: true as const }),
    });
  }
  const step = e.stepIndex === null ? undefined : card.plan.steps[e.stepIndex];
  if (e.state !== "running" || step?.kind !== "delegate" || e.active?.kind !== "delegate") return { rows, key: lastKey };
  // A new dispatch = another step, round or generation (a Resume re-sends); Bean's review keeps the key.
  const key = `${step.id}:${e.generation}:${e.steps[e.stepIndex!]?.rounds ?? 0}`;
  if (key !== lastKey) rows.push({ kind: "status", id: newId(), tone: "info", text: `${beanName} → ${AGENT_NAMES[step.cli]}`, details: [step.instruction] });
  return { rows, key };
}

const ipcError = (err: unknown): string => (err instanceof Error ? err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, "") : String(err));

/** The chat's latest card still waits for your answer (#1402): it keeps the chat mounted on a switch,
 * like an unsent draft, and marks its sidebar row. Only the latest counts — an older one left behind
 * doesn't hold the chat forever. */
export const hasPendingCard = (items: readonly ChatItem[]): boolean => {
  const card = items.findLast((it) => CARD_KINDS.has(it.kind));
  return card !== undefined && "state" in card && card.state === "pending";
};

export function addDelegateProposal(items: ChatItem[], proposal: ProposedDelegate, id: string): ChatItem[] {
  return [...items, { kind: "delegate", id, proposal, state: "pending", tail: [] }];
}

export function applyDelegateEventToItems(
  items: ChatItem[],
  e: DelegateEvent,
): { items: ChatItem[]; loopback?: QueuedSend } {
  const match = items.find(
    (it): it is Extract<ChatItem, { kind: "delegate" }> => it.kind === "delegate" && it.taskId === e.taskId,
  );
  // A settled task takes no more events: a replayed `done` after a reconnect (#808) must not loop
  // its result back into the chat a second time — loopbacks are deduplicated by task id.
  if (!match || match.state === "done" || match.state === "failed" || match.state === "cancelled") return { items };
  const refused = e.type === "failed" && e.resumeRefused === true;
  return {
    items: items.map((it) => {
      if (it.kind !== "delegate" || it.taskId !== e.taskId) return it;
      if (e.type === "output") return { ...it, tail: [...it.tail.slice(-29), e.line] };
      const receipt = e.type !== "started" && e.receipt ? { receipt: e.receipt } : {};
      const images = (e.type === "done" || e.type === "failed") && e.images?.length ? { agentImages: e.images } : {};
      if (e.type === "done") return { ...it, state: "done" as const, result: e.result, ...receipt, ...images };
      const final = (e.type === "failed" || e.type === "cancelled") && e.final ? { final: e.final } : {};
      if (e.type === "failed") {
        const unconfirmed = e.completionUnconfirmed ? { completionUnconfirmed: true as const } : {};
        return { ...it, state: "failed" as const, error: e.message, ...final, ...unconfirmed, ...receipt, ...images };
      }
      if (e.type === "cancelled") return { ...it, state: "cancelled" as const, ...final, ...receipt };
      return it;
    }).concat(!refused ? [] : match.proposal.followUp
      // Bean's own follow-up couldn't resume: it needs the user, never a new card (#1132).
      ? [{ kind: "status", id: newId(), text: followUpRefusedText("revoked"), tone: "info" }]
      : [{ kind: "delegate", id: newId(), proposal: retryProposal(match.proposal), state: "pending", tail: [] }]),
    loopback: refused ? undefined : delegateLoopback(match.proposal.instruction, e),
  };
}

/** A continuation's card again, after its resume was refused: same instruction, a fresh session. */
const retryProposal = ({ continue: _c, followUp: _f, ...p }: ProposedDelegate): ProposedDelegate => p;

/** The card that offers Run again / Start again (#1376), if any: the chat's latest delegate card —
 * card-started or a follow-up resumed on its grant — when it ended without success, and no Bean turn
 * is in flight or queued (`busy` covers that run's outcome turn), so a retry can't race a follow-up. */
export function runAgainCardId(items: readonly ChatItem[], busy: boolean): string | undefined {
  if (busy) return undefined;
  const card = items.findLast((it): it is Extract<ChatItem, { kind: "delegate" }> => it.kind === "delegate");
  // An unconfirmed completion may have finished its side effects (a push): never invite a re-run.
  return card && !card.completionUnconfirmed && ["failed", "cancelled", "interrupted", "expired"].includes(card.state) ? card.id : undefined;
}

/** A failed Bean turn's error row (#1422), never a reply bubble: Try again only when the turn surely
 * did nothing — the core answered and no action tool ran. A call that never came back (`unreachable`)
 * or one that already ran an action offers Edit & resend, so a retry never repeats a side effect. */
/** The header chip's thread (#1579) and its delivery (#1581). */
export interface LinkedThread { title: string; conversationId: string; delivery: BoundDelivery }
const linkedOf = (v: BoundView): LinkedThread => ({ title: v.title, conversationId: v.conversationId, delivery: v.delivery });
export const sameDelivery = (a: BoundDelivery, b: BoundDelivery): boolean => a.state === b.state && (a.waiting ?? 0) === (b.waiting ?? 0);

/** The core has released this mount for good. */
const released = (err: unknown): boolean => /unknown chat session/.test(String(err));

export function failedTurnRow(id: string, turn: string, f: { reply: string; actionsRan?: true } | { unreachable: string }, doc?: string): ChatItem {
  const edit = "unreachable" in f || f.actionsRan === true;
  const text = "unreachable" in f ? f.unreachable : f.actionsRan ? `${f.reply} An action already ran, so check before you resend.` : f.reply;
  return { kind: "status", id, tone: "error", text, retry: { turn, ...(edit ? { edit: true as const } : {}), ...(doc ? { doc } : {}) } };
}

/** The error row offering Try again / Edit & resend (#1422), with its failed user turn: only the latest
 * failed Bean turn's, while that turn is still the chat's last — an older failure is never replayed.
 * Edit & resend only for words the user typed: a refilled loopback or skill prompt would go out as typed. */
export function retryRow(items: readonly ChatItem[]):
  { row: Extract<ChatItem, { kind: "status" }> & { retry: { turn: string; edit?: true; doc?: string } }; turn: Extract<ChatItem, { kind: "user" }> } | undefined {
  const row = items.findLast((it) => it.kind === "status" && it.retry !== undefined);
  const turn = items.findLast((it): it is Extract<ChatItem, { kind: "user" }> => it.kind === "user");
  if (row?.kind !== "status" || !row.retry || turn?.id !== row.retry.turn) return undefined;
  return row.retry.edit && turn.source !== "typed" ? undefined : { row: { ...row, retry: row.retry }, turn };
}

/** A row Bean shared with live agents (#1513): the agents still on it. */
const coAgents = (turn: UserItem): LiveCli[] | undefined => {
  const others = userTargets(turn).filter(isLiveAgent);
  return userTargets(turn).includes("bean") && others.length ? others : undefined;
};
const resendText = (turn: UserItem): string => (coAgents(turn) ? beanOnlyDraft(turn.text) : turn.text);

/** Run again: a new pending card after the settled one, prefilled with what it last ran (Start saved
 * the prompt, project, CLI and model on its proposal, effort on the item; a follow-up's card has its
 * own instruction and prompt) — always a fresh session. The old card is untouched. */
export function runAgainItems(items: ChatItem[], id: string, newCardId: string, lead: ChatItem): ChatItem[] {
  const old = items.find((it): it is Extract<ChatItem, { kind: "delegate" }> => it.kind === "delegate" && it.id === id);
  if (!old) return items;
  const next = addDelegateProposal([...items, lead], retryProposal(old.proposal), newCardId);
  return old.effort ? next.map((it) => (it.id === newCardId ? { ...it, effort: old.effort } : it)) : next;
}

/** Start commits what the run used onto its card, so the card, a restore and Run again all show it. */
export function commitDelegateStart(
  items: ChatItem[], id: string, prompt: string, choice: { projectPath: string; model?: string; effort?: string; cli?: CliName },
): ChatItem[] {
  const { projectPath, model, effort, cli } = choice;
  return items.map((it) => {
    if (it.kind !== "delegate" || it.id !== id) return it;
    const { model: _m, cli: _c, ...proposal } = it.proposal;
    const { effort: _e, ...rest } = it;
    return {
      ...rest, ...(effort ? { effort } : {}),
      proposal: { ...proposal, projectPath, composedPrompt: prompt, ...(cli ? { cli } : {}), ...(model ? { model } : {}) },
    };
  });
}

/** A settled run's outcome turn, so Bean judges how the task stands from the agent's own report before
 * it continues it — done, failed or cancelled (#1113, #1131). Undefined for any other event. */
function delegateLoopback(instruction: string, e: DelegateEvent): QueuedSend | undefined {
  const turn = (o: DelegateOutcome, display: string): QueuedSend => ({ text: delegateOutcomeTurn(instruction, o, DESKTOP_DELEGATE_FINAL_MAX), display, source: "loopback", settledTask: e.taskId });
  if (e.type === "done") return turn({ type: "done", result: e.result }, "📦 Delegate finished");
  if (e.type === "failed") return turn({ type: "failed", message: e.message, final: e.final, originalLength: e.originalLength }, "📦 Delegate failed");
  if (e.type === "cancelled") return turn({ type: "cancelled", final: e.final, originalLength: e.originalLength }, "📦 Delegate stopped");
  return undefined;
}

/** A continuation the host already started (`ConverseResult.continuedDelegate`): its running card,
 * with any of its events that arrived before the chat reply replayed onto it. */
export function continuedDelegateItems(
  c: { taskId: string; proposal: ProposedDelegate }, id: string, buffered: DelegateEvent[],
): { items: ChatItem[]; loopbacks: QueuedSend[] } {
  const card: ChatItem = { kind: "delegate", id, proposal: c.proposal, state: "pending", tail: [], continued: true };
  return attachDelegateTaskId([card], id, c.taskId, c.proposal.instruction, buffered);
}

/** A continuation's `started` push (#1113) for a task this chat has no card for yet: its card. The push
 * is replayed after a remote reconnect, so the card (Stop, outcome) exists even if the chat reply that
 * named it was lost. Undefined = not a continuation, or the card already exists (replays are no-ops). */
export function adoptContinued(items: readonly ChatItem[], e: DelegateEvent, id: string): ChatItem[] | undefined {
  if (e.type !== "started" || !e.continued) return undefined;
  if (items.some((it) => it.kind === "delegate" && it.taskId === e.taskId)) return undefined;
  return [...items, ...continuedDelegateItems({ taskId: e.taskId, proposal: e.continued }, id, []).items];
}

/** The chat reply's continuation lands after Bean's sentence: a card its push already made moves
 * there; otherwise the reply's own card (with its buffered events) is appended. */
export function placeContinued(next: ChatItem[], taskId: string, fresh: readonly ChatItem[]): ChatItem[] {
  const i = next.findIndex((it) => it.kind === "delegate" && it.taskId === taskId);
  return i < 0 ? [...next, ...fresh] : [...next.slice(0, i), ...next.slice(i + 1), next[i]!];
}

/** The delegate card that announces the chat's task grant (its first, confirmed card), after a
 * settled event: `granted` = the host's grant anchors that run. A continuation keeps the current
 * card; a run without it ends the announcement if it was the grant's. */
export function grantCardAfter(current: string | undefined, items: readonly ChatItem[], e: DelegateEvent): string | undefined {
  if (e.type !== "done" && e.type !== "failed" && e.type !== "cancelled") return current;
  const it = items.find((x): x is Extract<ChatItem, { kind: "delegate" }> => x.kind === "delegate" && x.taskId === e.taskId);
  if (!it) return current;
  if (e.granted) return it.continued ? current : it.id;
  return it.continued || it.id === current ? undefined : current;
}

export function attachDelegateTaskId(
  items: ChatItem[],
  id: string,
  taskId: string,
  instruction: string,
  buffered: DelegateEvent[],
): { items: ChatItem[]; loopbacks: QueuedSend[] } {
  let next = items.map((it) => (
    it.kind === "delegate" && it.id === id ? { ...it, state: "running" as const, taskId, proposal: { ...it.proposal, instruction } } : it
  ));
  const loopbacks: QueuedSend[] = [];
  for (const event of buffered) {
    const result = applyDelegateEventToItems(next, event);
    next = result.items;
    if (result.loopback) loopbacks.push(result.loopback);
  }
  return { items: next, loopbacks };
}

/** Running tasks in one chat, for the window-close card. `terminal` is the command running in each
 * busy tab's foreground (main's fresh check), set only while one runs — idle shells close silently. */
export interface ChatTasks { delegates: number; live?: LiveCli[]; terminal?: string[]; queued?: number; plan?: true }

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

/** A prompt pushed from outside the chat window: Notes' Continue in chat, a Dashboard ask, a Plan run. */
export interface ChatPrompt { prompt: string; label: string; noteSlug?: string; here?: boolean }

/** Home's Open as task (#1329): the quote the new task chat stages, the persona name its status row
 * says, and the context gather Home started (on Home's mount). */
export interface SpinOff { quote: ChatQuote; name: string; gather: Promise<TaskContext> }
/** A gather that hasn't answered by then is given up on: the quote goes along without it. */
export const GATHER_TIMEOUT_MS = 60_000;
const TASK_TITLE_MAX = 80; // core DESKTOP_CHAT_TITLE_MAX

/** What the window shell (ChatWindow) routes to a mounted chat: the preload's `on*` bridges can't
 * unsubscribe, so the shell registers them once and calls the chat an event is tagged with (or the
 * shown one). */
export interface ChatSessionApi {
  mountId: string;
  delegateEvent: (e: DelegateEvent) => void;
  /** A sprout run this chat started has ended. */
  sproutEvent: (e: SproutPush) => void;
  liveEvent: (e: LiveEvent) => void;
  /** A plan in this chat moved (#1456). */
  planState: (e: PlanStateEvent) => void;
  /** The thread this chat writes, once it has one. */
  threadId: () => string | undefined;
  /** It holds Home (#960). */
  home: () => boolean;
  /** Its thread was renamed in the sidebar: the stored title, for Continue in Discord. */
  renamed: (title: string) => void;
  /** An automatic memory receipt for this chat — only an older core (before #1214) still pushes one. */
  memoryUpdated: (saved: Array<{ id: string; text: string; category?: string }>) => void;
  imageProgress: () => void;
  /** A bot wrote the main log (#1000): Home pulls the owner's DM rows. */
  mainChanged: () => void;
  /** Another device opened this chat. */
  handOver: () => void;
  /** Bean's turn ended: `chat`'s own answer, unless the connection lost it. */
  reply: (e: ReplyPush) => void;
  /** A remote core (re)attached: Home re-opens on it (a restarted core lost its pin), then pulls. */
  reattached: () => void;
  runPrompt: (p: ChatPrompt) => void;
  /** Nothing said, staged or saved yet: a pushed prompt can start here instead of in a new chat. */
  blank: () => boolean;
  /** Not continued in Discord (that leaves the chat read-only). */
  writable: () => boolean;
  notices: (notices: InterruptedRunNotice[]) => void;
  /** A sidebar pick ("new" or a thread id) while this chat is shown. */
  open: (target: string) => void;
  /** Its final save or leave check is in flight: `open` is a no-op until it lands. */
  switching: () => boolean;
  /** An error row in this chat (a failed sidebar delete). */
  error: (text: string) => void;
  /** Its running delegates, live session and terminal command (the window-close count). */
  tasks: () => Promise<ChatTasks>;
  /** Stop them (window close's Stop & close). */
  stopTasks: () => Promise<void>;
  /** Window close: the final save. `dropQueued` = closing for real: messages still queued are dropped. */
  closeOut: (dropQueued?: boolean) => Promise<void>;
  /** What's on screen is what the last landed write holds (or there's nothing to write). */
  saved: () => boolean;
  /** Close-time memory, once main has committed to the close (after `closeOut`). */
  remember: () => void;
  /** Cmd+W hides the window instead of closing it: work, an unsent draft (any chat's, unsaved or off the
   * record), a card waiting on you, or a terminal still starting. */
  shouldTuck: () => boolean;
  /** A switch elsewhere: a hidden chat with nothing running evicts itself (onEvicted). */
  sweep: () => void;
  /** Control+` while this chat is shown: fold/unfold its terminal pane. */
  toggleTerminal: () => void;
  /** A terminal tab shortcut while this chat is shown. */
  terminalShortcut: (s: TabShortcut) => void;
  /** Home (#1329): a task chat it spun off saved for the first time — its pointer row goes in. */
  taskLinked: (threadId: string, title: string) => void;
  /** Home: a task chat it spun off was discarded unsent — no pointer. */
  taskDropped: () => void;
}

/** What was in a chat's composer when another device took the chat. */
export interface CarriedDraft { text: string; images: ImageAttachment[]; quote?: ChatQuote; pdf?: PinnedPdf; mode: AgentId }

export interface ChatSessionProps {
  /** This chat's key in main (ipc.ts buildChatMounts) — a fresh UUID per mount. */
  mountId: string;
  /** A saved thread to restore on mount ("home" = Home, #960); undefined = a new chat. */
  restoreId?: string;
  /** A new chat that starts off the record (Home's incognito control opens one). */
  startIncognito?: boolean;
  /** A pushed prompt (runInChat) this new chat starts with. */
  prompt?: ChatPrompt;
  /** The shell's registry: this chat puts its api here on each render, removed at unmount. */
  sessions: Map<string, ChatSessionApi>;
  /** Mounted but not shown — it has work in flight (#517). */
  hidden: boolean;
  /** Home posts are pending (#961): a shown Home offers them on the jump-down pill. */
  homePending?: boolean;
  clis: CliName[];
  runModels: AvailableModel[];
  prefillUrl?: ChatDrop;
  setThreads: (update: (prev: DesktopChatListing[]) => DesktopChatListing[]) => void;
  onActive: (id: string | undefined, home?: boolean) => void;
  /** Its switch-away save is in flight (the sidebar waits). */
  onBusy: (busy: boolean) => void;
  /** Its thread while it has work in flight (the sidebar spinner), undefined once idle. */
  onWorking: (threadId: string | undefined) => void;
  /** Its thread while an agent (live) session is open — the sidebar's green bar; undefined = none. */
  onLive: (threadId: string | undefined) => void;
  /** Its thread while its latest card waits for your answer — the sidebar's "awaiting your OK" mark. */
  onAwaiting: (threadId: string | undefined) => void;
  /** Its terminal has a live shell (the sidebar's `>_`), or no longer does. */
  onTerminal: (alive: boolean) => void;
  /** A reply or live turn landed while hidden (the sidebar dot). */
  onUnread: () => void;
  /** This shown chat is leaving for the pick: `keep` = it stays mounted, hidden (work in flight);
   * otherwise it's evicted (saved, memory handed off) and the shell unmounts it. */
  onSwitch: (target: string, keep: boolean) => void;
  /** `restoreId`'s chat just went to another device: shown read-only, not asked back. */
  lookOnly?: boolean;
  /** The core no longer has this chat here (`target` = its thread, or "home"): the shell shows it as it is now. */
  onLost: (target: string) => void;
  /** Unsent messages waiting for their thread to open here again. */
  carried: Map<string, CarriedDraft>;
  /** A hidden chat evicted itself (sweep): the shell unmounts it. */
  onEvicted: () => void;
  /** The mount holding the window's one unsaved-draft slot (#1197), if any. */
  draftSlot: () => string | undefined;
  /** This chat parks its unsaved draft in that slot (+ New task chat's preview), or, undefined,
   * gives the slot up if it holds it. */
  onDraftSlot: (preview: string | undefined) => void;
  /** Receipts that landed after this thread's chat was switched away — shown again on restore. */
  takeLateReceipts: (threadId: string) => Array<Array<{ id: string; text: string; category?: string }>>;
  /** The app-spawned Discord bot is running (Continue in Discord needs it). */
  discordBot: boolean;
  /** The remote core's host when it's too old to say whether its bots run (#1330). */
  outdatedCore?: string;
  /** Show a Discord thread's synced view (after Continue in Discord, or Open thread). */
  onOpenSynced: (conversationId: string) => void;
  /** This new task chat was spun off Home (#1329). */
  spinOff?: SpinOff;
  /** Home's Open as task: the shell opens the task chat and calls `start` (the gather); false = refused. */
  onSpinOff?: (s: { quote: ChatQuote; name: string; start: () => Promise<TaskContext> }) => boolean;
  /** A spun-off chat's first landed save: its thread id and stored title. */
  onFirstSave?: (threadId: string, title: string) => void;
  /** Show a desktop thread, as a sidebar pick would (Home's task-link rows). */
  onOpenThread?: (threadId: string) => void;
  /** #1588: for this chat's thread, the CLI of a session the Discord bot still runs in its linked thread —
   * the agent pill is read-only meanwhile. */
  botHeldOf?: (threadId: string | undefined) => LiveCli | undefined;
  /** #1589: Reconnect here linked this chat — the synced listing (which drives the bot-held pill) re-reads. */
  onRelinked?: () => void;
  /** An `adoptTarget` restore the core refused: the shell shows the thread's read-only view instead. */
  onAdoptFailed?: () => void;
}

/** One chat inside the chat window. A switch evicts it — final save, close-time memory, release —
 * and the shell mounts the next one with a new mount id; the window itself stays. */
/** A linked thread's catalogued session as a Continue live row (#1588 adopt, #1589 reconnect). */
const threadSessionRow = (s: { agent: LiveCli; sessionId: string }, title: string): ChatItem => ({
  kind: "status", id: newId(), tone: "info", text: `${AGENT_NAMES[s.agent]} session from #${title}`,
  receipt: { sessionId: s.sessionId, agent: s.agent, label: `${s.agent} · ${s.sessionId.slice(0, 4)}…` },
});

export function ChatSession({
  mountId, restoreId, startIncognito, prompt, sessions, hidden, homePending = false, clis, runModels, prefillUrl, setThreads, onActive, onBusy, onWorking, onLive, onAwaiting, onTerminal, onUnread, onSwitch, onEvicted, onLost, lookOnly, carried, draftSlot, onDraftSlot, takeLateReceipts, discordBot, outdatedCore, onOpenSynced,
  spinOff, onSpinOff, onFirstSave, onOpenThread, botHeldOf, onAdoptFailed, onRelinked,
}: ChatSessionProps) {
  const threadRef = useRef<{ id: string; title: string } | undefined>(undefined);
  const botHeld = botHeldOf?.(threadRef.current?.id);
  const botHeldRef = useRef(botHeld);
  botHeldRef.current = botHeld;
  const [items, setItems] = useState<ChatItem[]>([]);
  // A rolling summary (#975) is model history only: the panel (and so Find and its rows) never sees it.
  const shownItems = useMemo(() => items.filter((it) => it.kind !== "summary"), [items]);
  const [busy, setBusy] = useState(false);
  const [model, setModel] = useState("model");
  const [status, setStatus] = useState<"idle" | "working" | "done" | "error">("idle");
  const [leaveFlow, setLeaveFlow] = useState<LeaveFlow>(null);
  const hiddenRef = useRef(hidden);
  hiddenRef.current = hidden;
  // Attached in a layout effect, so before any passive effect's request; released at unmount.
  useLayoutEffect(() => {
    window.bean.chatAttach(mountId);
    return () => window.bean.chatRelease(mountId);
  }, []);
  // Off the record: per window (a new chat starts off). Read at close, and mirrored to main so it
  // also stops episodes still in flight. Facts captured before it was switched on stay saved —
  // Persona's "Just remembered" keeps their Undo.
  const [incognito, setIncognito] = useState(false);
  const incognitoRef = useRef(false);
  incognitoRef.current = incognito;
  const removedNoticeRef = useRef<string | undefined>(undefined);
  const readWorkRef = useRef<() => void>(() => {});
  /** How far the chat's last plan got, from its work (#1793). */
  const [planProgress, setPlanProgress] = useState<PlanProgress | undefined>(undefined);
  const workRef = useRef<WorkRow | undefined>(undefined);
  // Sent from the toggle itself, not an effect: a close right after the click must not beat it.
  const toggleIncognito = (): void => {
    // Home never goes off the record: its control opens a separate, off-the-record chat.
    if (homeRef.current) { open("incognito"); return; }
    if (readOnly()) return;
    // Linked to Discord (#1579): unlink first. A Continue / Retry link in flight may still commit a binding.
    if (bindingRef.current || continuingRef.current) return;
    const on = !incognitoRef.current;
    incognitoRef.current = on;
    // A queued message was typed under the old setting: it goes back to you rather than out under the new one.
    returnQueued();
    window.bean.setChatIncognito(on, mountId);
    setIncognito(on);
    // Main deletes the saved thread and latches the window unsavable; mirrored here so no save is
    // even attempted. Sticky — toggling back off doesn't resume history, but its notice goes with
    // the switch (the chat staying out of the sidebar is the lasting cue).
    if (!on && removedNoticeRef.current) {
      const id = removedNoticeRef.current;
      removedNoticeRef.current = undefined;
      setItems((prev) => prev.filter((it) => it.id !== id));
    }
    if (on && !unsavableRef.current) {
      unsavableRef.current = true;
      onDraftSlot(undefined); // off the record: never held behind + New task chat
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = undefined;
      removedNoticeRef.current = newId();
      addStatus("Removed from history. Nothing in this chat will be saved.", "info", undefined, removedNoticeRef.current);
      const gone = threadRef.current?.id;
      setThreads((prev) => prev.filter((t) => t.id !== gone));
    }
  };
  // Desktop chat history (chat-thread.ts). `threadRef` (declared at the top) is assigned on the first composer input (or
  // by a restore); `savedRef` is the last written snapshot — a restore's is the baseline, so only a
  // real change writes and viewing a chat never bumps it. `flushRef` = write on the next render.
  // A history pick still loading: not blank (a pushed prompt would merge into the restored thread),
  // so New chat and pushed prompts switch away instead. Cleared when the restore settles.
  const restoringRef = useRef(restoreId !== undefined);
  // Messages sent while the chat was still opening wait for it, then go as if sent now: with the skills and
  // agents loaded meanwhile, so after its render.
  const openedRef = useRef<Array<() => void>>([]);
  const composerSendRef = useRef<typeof onComposerSend>(undefined!);
  const opened = (): void => {
    restoringRef.current = false;
    for (const go of openedRef.current.splice(0)) setTimeout(go);
  };
  // Unmounted (evicted, discarded): a restore settling after that changes nothing.
  const goneRef = useRef(false);
  const unsavableRef = useRef(false);
  // An off-the-record chat has no thread: its sprout runs name this one, known only to main's memory.
  const offRecordThreadRef = useRef(crypto.randomUUID());
  const savedRef = useRef<string | undefined>(undefined);
  // The last snapshot whose write landed (savedRef runs ahead of it while a write is in flight).
  const landedRef = useRef<string | undefined>(undefined);
  // The conversation the last landed save held (conversationKeys): a save adding to it touches the thread.
  const savedKeysRef = useRef(new Set<string>());
  // The thread has a sidebar row to come back through: restored, or a save of it landed (#1402).
  const rowRef = useRef(false);
  // What the core's copy may look like now if only this chat wrote it: as restored or last saved, and the saves tried since.
  const writtenRef = useRef<string[]>([]);
  const asWritten = (items: unknown): string => `[${JSON.stringify(items)},`; // how a snapshot starts
  // The connection was lost: until the core says the chat is still here, a save could put an old copy over a newer one.
  // A message sent meanwhile waits too.
  const uncheckedRef = useRef(false);
  const checked = (): void => {
    uncheckedRef.current = false;
    if (!restoringRef.current) for (const go of openedRef.current.splice(0)) setTimeout(go);
  };
  useEffect(() => onCoreStatusChange((s) => {
    if (coreOffline(s)) uncheckedRef.current = true;
    else if (s.kind === "local") checked();
  }), []);
  // A spun-off task chat (#1329): its first landed save links it from Home; the gathered title, if
  // it arrived before the first send, names the thread.
  const firstSavedRef = useRef(false);
  const spinTitleRef = useRef<string | undefined>(undefined);
  // Home: task chats spun off it that haven't saved or been discarded yet — Home stays mounted for them.
  const spinsRef = useRef(0);
  // Home (#960): its posts arrive with the restore and are appended only while this chat is
  // shown; `undrained` = appended post ids not yet confirmed drained by a landed save.
  const homeRef = useRef(false);
  const [home, setHome] = useState(false);
  const waitingPostsRef = useRef<Array<{ id: string; sprout: string; body: string; createdAt: string }>>([]);
  const undrainedRef = useRef(new Set<string>());
  // Home on the main log (#997): the host holds the model history; this chat sends only the keyed
  // turns it hasn't had acked (a chat turn or a save acks them — a lost ack just re-sends, and the
  // host appends a key once). Restored items count as acked: the save that kept them flushed them.
  const logRef = useRef(false);
  const ackedRef = useRef(new Set<string>());
  const pendingTurns = (): KeyedTurn[] => keyedTurns(shared(), bindingRef.current !== undefined)
    // Bean's turn in flight joins the log with its reply (host-side), marker included — and so does a
    // shared fan-out row reserved for Bean's queued or running leg (#1513).
    .filter((t) => !ackedRef.current.has(t.key) && t.key !== beanTurnRef.current?.id && !reservedRef.current.has(t.key));
  const ackKeys = (keys: Iterable<string>): void => { for (const k of keys) ackedRef.current.add(k); };
  // The owner's DM exchanges (#1000): pulled from the log past this cursor (the host keeps it beside
  // the thread; each save stores it). One pull at a time; one asked for meanwhile runs after it.
  const mainCursorRef = useRef(0);
  // A chat bound to a Discord thread (#1577) runs on the thread's log like Home on main: deltas, and its
  // thread rows pulled past `mainCursorRef`. `generation` rides every bound op (a stale one answers
  // `unbound`); `dedupe` = the `gen` its rows carry (the generation, plus a token after a `reset`).
  const bindingRef = useRef<{ generation: string; dedupe: string } | undefined>(undefined);
  // The thread it's linked to (#1579), for the header chip, with where its delivery stands (#1581).
  const [linked, setLinkedState] = useState<LinkedThread | undefined>(undefined);
  const linkedRef = useRef<LinkedThread | undefined>(undefined);
  const setLinked = (v: LinkedThread | undefined): void => { linkedRef.current = v; setLinkedState(v); };
  // Owner changed (#1581): the thread is another Discord owner's now. The chat keeps the chip, read-only,
  // until Unlink (under this generation); no bound op runs meanwhile.
  const frozenRef = useRef<string | undefined>(undefined);
  const freeze = (generation: string, at: LinkedThread): void => {
    bindingRef.current = undefined;
    logRef.current = false;
    frozenRef.current = generation;
    setLinked({ ...at, delivery: { state: "owner-changed" } });
  };
  // Another device has this chat: its last saved transcript, read-only, until it's taken back.
  const heldRef = useRef<HeldChat["held"] | undefined>(undefined);
  /** Nothing new may be sent: continued to Discord, linked to a thread its owner no longer owns, or not open here
   * (yet) — a message sent then would start a chat of its own. */
  const readOnly = (): boolean => continuedTo(itemsRef.current) !== undefined || frozenRef.current !== undefined
    || heldRef.current !== undefined || restoringRef.current || failedRestoreRef.current !== undefined;
  // Reconnect here (#1581): the restored chat's older plain Continue pointer can link back to its thread.
  const [reconnectable, setReconnectable] = useState(false);
  // The core released this mount for good (a remote shell's grace ran out, #1582): Reopen mounts the thread afresh.
  const [expired, setExpired] = useState(false);
  // Any op answered `unbound` (the binding ended or moved on): this chat goes on as an ordinary one.
  // What the thread left it (#1580) comes with the answer, or — an answer that only said `unbound` —
  // from one more pull under the old generation, which claims a tombstone if there is one.
  const unbind = (ended?: true | BindingEndView): void => {
    const b = bindingRef.current;
    if (!b) return;
    const at = linkedRef.current;
    bindingRef.current = undefined;
    logRef.current = false;
    setLinked(undefined);
    if (typeof ended === "object") { keepEnded(ended); return; }
    window.bean.chatBoundSince(mainCursorRef.current, b.generation, mountId).then((p) => {
      if (typeof p.unbound === "object") keepEnded(p.unbound);
      // Its owner changed: read-only with the chip, not an ordinary chat.
      else if (p.delivery?.state === "owner-changed" && at && !goneRef.current && !bindingRef.current && !frozenRef.current) freeze(b.generation, at);
    }, () => {});
  };
  // The thread's context as this chat's latest summary, and the row saying the link ended; saved now.
  const keepEnded = (e: BindingEndView): void => {
    if (goneRef.current) return;
    const add = bindingEndedItems(e, threadRef.current?.title ?? "");
    itemsRef.current = [...itemsRef.current, ...add];
    setItems((prev) => [...prev, ...add]);
    flushRef.current = true;
  };
  // The session Discord steers in this linked chat (#1583), as the host last said (liveBoundAttach / liveBoundSelect).
  const [threadAgent, setThreadAgent] = useState<string | undefined>(undefined);
  // A reopened linked chat (#1583): the id of its "While you were away · N" row while its first pulls run.
  const awayRef = useRef<string | undefined>(undefined);
  const pullingMainRef = useRef(false);
  const pullMainAgainRef = useRef(false);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const flushRef = useRef(false);
  const newestSentRef = useRef<string | undefined>(undefined);
  // The last push (`n`) the items show: a save says so, and the core keeps the later ones for whoever opens the chat next.
  const [applied, setApplied] = useState(0);
  const appliedRef = useRef(0);
  appliedRef.current = applied;
  const took = (e: object): void => { const { n } = e as { n?: number }; if (n !== undefined) setApplied((a) => Math.max(a, n)); };
  // Another device waits for this chat: it goes there at the first moment nothing runs, before any new relay.
  const [moving, setMoving] = useState(false);
  const movingRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // Pushes that come while the chat still opens: they go in after what the device before missed.
  const earlyRef = useRef<MissedPush[] | undefined>(restoreId === undefined ? undefined : []);
  const early = (kind: MissedPush["kind"], payload: unknown): boolean => {
    earlyRef.current?.push({ kind, payload });
    return earlyRef.current !== undefined;
  };
  const setWanted = (): void => {
    clearTimeout(movingRef.current);
    movingRef.current = setTimeout(() => { movingRef.current = undefined; setMoving(false); }, 5 * WAIT_MS);
    setMoving(true);
  };
  // Each write resolves to whether it landed (it never rejects) — a switch waits on that.
  const savingRef = useRef<Promise<boolean>>(Promise.resolve(true));
  const typedSinceLoadRef = useRef(false);
  // Set while a switch saves this chat on its way out; the sidebar stays disabled meanwhile.
  const evictingRef = useRef(false);
  const [evicting, setEvicting] = useState(false);
  useEffect(() => onBusy(evicting), [evicting]);
  // Facts undone from a (legacy) memory row or forgotten by forget_memory — handed to close
  // catch-up so it won't re-save them.
  const rejectedMemoriesRef = useRef<string[]>([]);
  const [linkedNote, setLinkedNote] = useState<LinkedNote | undefined>(undefined);
  const [projects, setProjects] = useState<Project[]>([]);
  const [lastUsedModels, setLastUsedModels] = useState<Record<string, string>>({});
  const [lastUsedEfforts, setLastUsedEfforts] = useState<Record<string, string>>({});
  // The card announcing this chat's task grant, and when its idle clock last restarted (the host's
  // grant is the authority; this only times the line out with it).
  const [grant, setGrant] = useState<{ card: string; at: number } | undefined>(undefined);
  useEffect(() => {
    if (!grant) return;
    const t = setTimeout(() => setGrant(undefined), Math.max(0, grant.at + GRANT_IDLE_MS - Date.now()));
    return () => clearTimeout(t);
  }, [grant]);
  const noteGrant = (items: readonly ChatItem[], e: DelegateEvent): void => setGrant((g) => {
    const card = grantCardAfter(g?.card, items, e);
    return card === undefined ? undefined : card === g?.card && !("granted" in e && e.granted) ? g : { card, at: Date.now() };
  });
  const endGrant = (): void => {
    setGrant(undefined);
    window.bean.delegateRevoke(mountId);
  };
  const [autoFocusDelegateId, setAutoFocusDelegateId] = useState<string | undefined>(undefined);
  // Full current skill list — passed to SkillCard so its "replaces existing" chip tracks
  // the user's live-edited name against real skills, not a stale server-computed flag.
  const [skills, setSkills] = useState<Skill[]>([]);
  const [delegateCli, setDelegateCli] = useState("");
  // The `/` menu's catalogs — refreshed each time the menu opens. A terminal skill's caption names
  // its delegate destination, so its remembered model and the Settings CLI preference come too.
  const refreshCatalogs = (): void => {
    window.bean.listSkills().then((s) => {
      setSkills(s ?? []);
      // ponytail: one IPC per terminal skill; add a bulk model-memory getter if skill lists grow large.
      for (const k of s ?? []) {
        if (k.target === "chat") continue;
        void window.bean.getModelMemory(k.name).then((m) => { if (m) setLastUsedModels((prev) => ({ ...prev, [k.name]: m })); }, () => {});
        void window.bean.getModelMemory(`effort:${k.name}`).then((e) => { if (e) setLastUsedEfforts((prev) => ({ ...prev, [k.name]: e })); }, () => {});
      }
    }, () => {});
    window.bean.getConfig().then((c) => setDelegateCli(c?.delegateCli ?? ""), () => {});
  };
  const itemsRef = useRef<ChatItem[]>([]);
  itemsRef.current = items;
  const composerRef = useRef<HTMLTextAreaElement>(null);
  // Agent mode: who answers typed composer text. A pick only switches; the agent spawns on the
  // first typed send. Refs mirror state for async callbacks (live events, awaited starts).
  const [mode, setModeState] = useState<AgentId>("bean");
  const modeRef = useRef<AgentId>("bean");
  const setMode = (m: AgentId): void => { modeRef.current = m; setModeState(m); };
  // The chat's live destination (#1511, .memory/convention-project-gate.md): `established` once a
  // session was admitted there or you picked it ("" = Bean's scratch workspace); `unset` (maybe with a
  // last-used suggestion) holds a first launch on the inline picker. Open sessions pin it separately.
  const [projectState, setProjectStateS] = useState<ProjectState>({ status: "unset" });
  const projectStateRef = useRef<ProjectState>({ status: "unset" });
  const setProjectState = (st: ProjectState): void => { projectStateRef.current = st; setProjectStateS(st); };
  const establishProject = (path: string): void => setProjectState({ status: "established", path });
  // A suggestion only fills an unset chat: it never overwrites an established destination.
  const suggestProject = (path: string | undefined): void => {
    if (projectStateRef.current.status === "unset") setProjectState({ status: "unset", ...(path !== undefined ? { suggestion: path } : {}) });
  };
  // What the pill and terminal show: the established project, else the suggestion.
  const agentProject = projectState.status === "established" ? projectState.path : projectState.suggestion ?? "";
  // The project catalog's load (#1511): a failed or broken registry is not "no projects".
  const [projectsStatus, setProjectsStatusS] = useState<ProjectsStatus>("loading");
  const projectsStatusRef = useRef<ProjectsStatus>("loading");
  const catalogRevRef = useRef(0);
  // Use Scratch on the error picker: launches go to scratch though the catalog didn't load.
  const scratchOverrideRef = useRef(false);
  const loadProjectsCatalog = (): void => {
    const rev = ++catalogRevRef.current;
    projectsStatusRef.current = "loading";
    setProjectsStatusS("loading");
    // Only the newest request lands: a slow, stale answer never overwrites a later one.
    const land = (st: ProjectsStatus, list?: Project[]): void => {
      if (rev !== catalogRevRef.current) return;
      if (list) setProjects(list);
      projectsStatusRef.current = st;
      setProjectsStatusS(st);
    };
    window.bean.listProjects().then((list) => land("loaded", list), () => land("error"));
  };
  // This chat's terminal pane (TerminalPane): folded by default, never persisted.
  const [terminalOpen, setTerminalOpen] = useState(false);
  const toggleTerminal = (): void => setTerminalOpen((o) => !o);
  // How many of its tabs hold a running shell (idle or busy) — any keeps a hidden chat mounted.
  const shellRef = useRef(0);
  const onShells = (count: number): void => { shellRef.current = count; onTerminal(count > 0); };
  // Terminal tabs whose shell is still starting (not yet counted in shellRef).
  const startingShellsRef = useRef(0);
  const onShellStarting = (delta: number): void => { startingShellsRef.current += delta; };
  // The pane's tab-shortcut handler (Cmd+T / Cmd+1…4 / Cmd+Shift+[ ]), set by TerminalPane.
  const terminalShortcutRef = useRef<((s: TabShortcut) => void) | null>(null);
  // A discarding leave is awaiting main's terminal check: a second pick meanwhile is ignored.
  const leavingRef = useRef(false);
  // The agent's model + effort for the next fresh start (resolved against clis.json).
  const [agentModel, setAgentModelState] = useState("");
  const agentModelRef = useRef("");
  const setAgentModel = (m: string): void => { agentModelRef.current = m; setAgentModelState(m); };
  const [agentEffort, setAgentEffortState] = useState<string | undefined>(undefined);
  const agentEffortRef = useRef<string | undefined>(undefined);
  const setAgentEffort = (e: string | undefined): void => { agentEffortRef.current = e; setAgentEffortState(e); };
  // Bean's own reasoning effort for this chat's turns (the pill's Bean segment); undefined = the
  // model's default. Per chat, never remembered: there is no global effort (Settings has none).
  const [beanEffort, setBeanEffortState] = useState<string | undefined>(undefined);
  const beanEffortRef = useRef<string | undefined>(undefined);
  const setBeanEffort = (e: string | undefined): void => { beanEffortRef.current = e; setBeanEffortState(e); };
  // Each agent's last project + model + per-model effort (#612): seeded at mount from model memory,
  // updated by chip picks, restored on a switch to that agent. Read synchronously — `@claude <ask>`
  // restores and starts in one tick.
  const [picks, setPicksState] = useState<AgentPicks>({});
  const picksRef = useRef<AgentPicks>({});
  const updatePick = (agent: LiveCli, patch: AgentPick): void => {
    const cur = picksRef.current[agent];
    const efforts = patch.efforts ? { ...cur?.efforts, ...patch.efforts } : cur?.efforts;
    picksRef.current = {
      ...picksRef.current,
      [agent]: { ...cur, ...patch, ...(efforts ? { efforts } : {}) },
    };
    setPicksState(picksRef.current);
  };
  // The chat's agent sessions, one per CLI (#1452): switching who you talk to never ends one.
  const [lives, setLivesState] = useState<LivePool>({});
  // #1589: the bot held this thread's session and let it go (exited, or it ended there) — until it's reopened here.
  const [botEnded, setBotEnded] = useState<LiveCli | undefined>(undefined);
  const heldBeforeRef = useRef(botHeld);
  useEffect(() => {
    if (botHeld) setBotEnded(undefined);
    else if (heldBeforeRef.current) setBotEnded(heldBeforeRef.current);
    heldBeforeRef.current = botHeld;
  }, [botHeld]);
  useEffect(() => { if (Object.keys(lives).length > 0) setBotEnded(undefined); }, [lives]);
  // Agent-mode images (#628): `[Image #N]` → the file it stands for. Chat-scoped and never cleared on
  // send, so a handed-back `typed` text still resolves; only the agent's text ever gets the paths.
  const imageLabelsRef = useRef(new Map<number, LabeledImage>());
  const labelImage = (path: string, composer: string, agent: LiveCli, preview?: string): string => {
    const n = nextImageNumber(itemsRef.current, composer, imageLabelsRef.current);
    imageLabelsRef.current.set(n, { path, agent, ...(preview ? { preview } : {}) });
    return imageLabel(n);
  };
  const previewImage = (n: number, preview: string): void => {
    const entry = imageLabelsRef.current.get(n);
    if (entry) imageLabelsRef.current.set(n, { ...entry, preview });
  };
  const stageImage = (img: ImageAttachment): Promise<string> => window.bean.chatStageImage(img.data, img.mimeType, mountId);
  // Text handed back to the composer (a rejected Continue live); a fresh object per hand-back.
  const [refill, setRefill] = useState<{ text: string; images?: ImageAttachment[]; quote?: ChatQuote } | undefined>(undefined);
  // Merges multiple hand-backs in the same render tick before ChatPanel consumes `refill`.
  const pendingRefillRef = useRef<{ text: string; images?: ImageAttachment[]; quote?: ChatQuote } | undefined>(undefined);
  useEffect(() => { pendingRefillRef.current = undefined; }, [refill]);
  const livesRef = useRef<LivePool>({});
  const setLive = (agent: LiveCli, l: LiveState | undefined): void => {
    const { [agent]: _, ...rest } = livesRef.current;
    livesRef.current = l ? { ...livesRef.current, [agent]: l } : rest; // an update keeps its place in the roster
    setLivesState(livesRef.current);
  };
  const openLives = (): LiveState[] => Object.values(livesRef.current);
  // The sessions a close or eviction would end: none in a linked chat — they run on, on the host (#1582).
  const heldLives = (): LiveState[] => (bindingRef.current ? [] : openLives());
  // Catch-up (#1452): per agent, one batch per send (the start's handoff too) of the chat items it
  // carried, oldest first. `consumed` events mark the ones the agent picked up; a successful `turn`
  // commits only those to its cursor, a failed or interrupted one drops them (they go again), and
  // batches still waiting stay for the turn that takes them.
  // `rowless` = a passed-on reply ("Let them talk"): its pickup clears no user row.
  type Batch = { ids: string[]; consumed: boolean; rowless?: true };
  const inflightRef = useRef(new Map<LiveCli, Batch[]>());
  const batches = (agent: LiveCli): Batch[] => {
    let list = inflightRef.current.get(agent);
    if (!list) inflightRef.current.set(agent, list = []);
    return list;
  };
  const inFlight = (agent: LiveCli): Set<string> => new Set(batches(agent).flatMap((b) => b.ids));
  // "Let them talk" (relay.ts). Off for every new or reopened chat.
  const [relay, setRelay] = useState(false);
  const talkRef = useRef(newTalk());
  // A session's own CLI session (receipt): what its cursor belongs to.
  const cliSession = (l: LiveState): string | undefined => l.receipt?.sessionId ?? l.resumedFrom;
  // Ended sessions the host refused to reopen: the next `@agent` starts that CLI fresh.
  const rejectedReceiptsRef = useRef(new Set<string>());
  // Messages typed for a reopen the host hasn't confirmed yet: no one else's history or handoff reads
  // them until it does (a refusal takes them out of the transcript).
  // Every message to an agent the host hasn't accepted yet (a start awaiting admission, a send awaiting
  // its answer, anything sent to a reopen not yet confirmed), with the draft it came from: nothing
  // shared reads it — Bean's history, the Home log, handoffs, deltas, the Discord carry, the saved
  // thread — and a refusal takes the row out and puts the draft back (handBack).
  const unacceptedRef = useRef(new Map<string, { text?: string; quote?: ChatQuote; delivered?: true }>());
  // Multi-`@` rows (#1512), by row id: one delivery per agent (fan-out.ts). Session-scoped — a reload
  // restores the row as saved, with only the agents that accepted it. `typed` = the draft it came from.
  // `project` = where it was sent (chat terms): a Retry goes there or not at all.
  // `bean` = Bean is a recipient too (#1513): the row stays Bean's turn whatever the agents do. `own` = the
  // user's own words (whose image labels expand); `display` = a /skill's label.
  // `staged` = the image labels made for this send (every recipient may read them; any other label only
  // its own agent). `images`/`pdf` = the draft's attachments, back with it if every agent refuses.
  type Fan = {
    agents: LiveCli[]; bean: boolean; ask: string; own: string; display?: string; typed: string; quote?: ChatQuote; project: string;
    staged: number[]; images?: ImageAttachment[]; pdf?: PinnedPdf; legs: Map<LiveCli, DeliveryState>;
  };
  const fansRef = useRef(new Map<string, Fan>());
  // Shared rows Bean's leg will send as its own turn (#1513), from enqueue/dispatch until that turn
  // settles or its queue entry is given up: no Home delta or save logs them as a plain turn first.
  const reservedRef = useRef(new Set<string>());
  // Fan-out rows already handed back to the composer: a draft comes back once, however many legs fail.
  const refilledRef = useRef(new Set<string>());
  const unconfirmed = (): Set<string> => new Set([
    ...unacceptedRef.current.keys(),
    ...[...fansRef.current].flatMap(([id, f]) => (f.bean || [...f.legs.values()].some((l) => l.phase === "accepted") ? [] : [id])),
  ]);
  const shared = (): ChatItem[] => {
    const out = unacceptedRef.current;
    const fans = fansRef.current;
    const kept = out.size ? itemsRef.current.filter((it) => !out.has(it.id)) : itemsRef.current;
    // A fan-out row shows only the agents that accepted it — none yet, not at all.
    return fans.size ? kept.flatMap((it) => projectFan(it, fans.get(it.id)?.legs)) : kept;
  };
  // A project path as the chat's project state holds it: a configured one, else "" (scratch). A linked Discord
  // thread's session project (#1588, `binding.project`) counts too, though projects.json may not list it.
  const threadProjectRef = useRef<string | undefined>(undefined);
  const known = (p: string): boolean => projects.some((x) => x.path === p) || (p !== "" && p === threadProjectRef.current);
  const chatProject = (p: string): string => (known(p) ? p : "");
  // The gate's catalog: projects.json plus that thread's path.
  const gateProjects = (): readonly Project[] => {
    const a = threadProjectRef.current;
    return a && !projects.some((x) => x.path === a) ? [...projects, { name: a, path: a }] : projects;
  };
  // A restored destination that's no longer configured drops back to unset, said so — never a silent
  // fall to scratch. Open sessions keep their pin.
  useEffect(() => {
    const st = projectStateRef.current;
    if (projectsStatus !== "loaded" || st.status !== "established" || st.path === "" || chatProject(st.path) || openLives().length > 0) return;
    setProjectState({ status: "unset" });
    addStatus(`${st.path} isn't configured anymore — pick another`, "info");
  }, [projectsStatus, projects, projectState]);
  // Sessions this window adopted — events from any other (a start abandoned mid-startup) are ignored.
  const knownSessionsRef = useRef(new Set<string>());
  // Hand-off offers already started (startOffer's claim-once guard).
  const offersClaimedRef = useRef(new Set<string>());
  const beanName = usePersonaName();
  const beanNameRef = useRef(beanName);
  beanNameRef.current = beanName;
  const busyRef = useRef(false);
  // Bean's own running turn (its turnId) and whether a Stop is in flight for it.
  // `user` = the user's own turn (typed or skill), which ends a chain of automatic follow-ups (#1132).
  const beanTurnRef = useRef<{ id: string; stopping?: boolean; user?: true } | undefined>(undefined);
  const [beanTurn, setBeanTurnState] = useState<{ id: string; stopping?: boolean } | undefined>(undefined);
  const setBeanTurn = (t: { id: string; stopping?: boolean; user?: true } | undefined): void => { beanTurnRef.current = t; setBeanTurnState(t); };
  const queuedSendsRef = useRef<QueuedSend[]>([]);
  const [turnsSettled, setTurnsSettled] = useState(0);
  // Messages typed while Bean answers (#1435), sent in order after a turn that succeeded. Renderer-only:
  // shown after the transcript as "Not read yet" bubbles but never in `items`, so no save, model
  // history or handoff holds one before it is sent.
  const typedQueueRef = useRef<QueuedTyped[]>([]);
  const [typedQueue, setTypedQueueState] = useState<QueuedTyped[]>([]);
  const setTypedQueue = (q: QueuedTyped[]): void => { typedQueueRef.current = q; setTypedQueueState(q); };
  // A close drops what's queued: a shared row's Bean leg lets go of its reservation, so the last save logs the row.
  const dropQueue = (): void => {
    for (const m of typedQueueRef.current) if (m.coRecipients) reservedRef.current.delete(m.id);
    setTypedQueue([]);
  };
  // Whether the last settled Bean turn succeeded: a failure, Stop or unreachable core sends nothing queued.
  const lastTurnOkRef = useRef(true);
  // Turns whose answer is in the transcript, and pushed answers that came before `chat`'s own.
  const answeredRef = useRef(new Set<string>());
  const repliesRef = useRef(new Map<string, ReplyPush>());
  const pendingDelegateStartsRef = useRef(new Map<string, Promise<string>>());
  const delegateTaskIdsRef = useRef(new Map<string, string>());
  const pendingDelegateEventsRef = useRef(new Map<string, DelegateEvent[]>());
  // A sprout run's end that beat its start's answer (the card has no job id yet): applied with it.
  const pendingSproutEndsRef = useRef(new Map<string, SproutEvent>());
  // sendMessage is reached via sendRef from async callbacks, so it reads the linked note through a
  // ref too — state alone would be a stale closure there.
  const linkedNoteRef = useRef<LinkedNote | undefined>(undefined);
  linkedNoteRef.current = linkedNote;
  /** A restored chat's saved note link whose lookup failed (#1541): sent on every save until a link replaces it or ✕ drops it. */
  const unresolvedNoteSlugRef = useRef<string | undefined>(undefined);
  useEffect(() => { if (linkedNote) unresolvedNoteSlugRef.current = undefined; }, [linkedNote]);
  // The chat's pinned document (a PDF, #731, or a text file, #1628): its bytes ride on every Bean turn (core re-sends documents each
  // turn) and never on a ChatItem, so no save carries them. `sent` = a turn already attached it.
  const [pdf, setPdfState] = useState<(PinnedPdf & { sent: boolean }) | undefined>(undefined);
  const pdfRef = useRef<(PinnedPdf & { sent: boolean }) | undefined>(undefined);
  const setPdf = (p: (PinnedPdf & { sent: boolean }) | undefined): void => { pdfRef.current = p; setPdfState(p); };
  const attachPdf = (next: PinnedPdf): void => {
    const old = pdfRef.current;
    if (old) addStatus(`📄 ${next.filename} replaces ${old.filename} — ${beanNameRef.current} reads only one document per chat.`, "info");
    setPdf({ ...next, sent: false });
  };
  /** The staged document no send has taken yet. */
  const unsentPdf = (): PinnedPdf | undefined => (pdfRef.current?.sent ? undefined : pdfRef.current);
  const removePdf = (): void => {
    const old = pdfRef.current;
    setPdf(undefined);
    // A message still waiting its turn goes without it.
    const carried = new Set(typedQueueRef.current.filter((m) => m.pdf && m.pdf.data === old?.data).map((m) => m.id));
    if (carried.size) {
      setTypedQueue(typedQueueRef.current.map((m) => (carried.has(m.id) ? { ...m, pdf: undefined } : m)));
      setItems((prev) => prev.map((it) => (it.kind === "user" && carried.has(it.id) ? { ...it, pdf: undefined } : it)));
    }
    if (old?.sent) addStatus(`📄 ${old.filename} removed — ${beanNameRef.current} no longer sees it.`, "info");
  };
  // A pending (never sent) PDF carried into an agent leaves Bean: the agent gets its path as text —
  // or, with no path, the Finder notice. A sent one stays pinned for Bean; the handoff marks it.
  const takePendingPdf = (): string | undefined => {
    const doc = pdfRef.current;
    if (!doc || doc.sent) return undefined;
    setPdf(undefined);
    if (!doc.path) addStatus(DOC_NO_PATH, "info");
    return doc.path || undefined;
  };
  // Async callbacks (a chat prompt after its note lookup, delegate loopbacks) reach sendMessage
  // through a ref — a direct reference would close over a stale render's `busy`/`items`.
  const sendRef = useRef<(text: string, display?: string, queueIfBusy?: boolean, images?: ImageAttachment[], source?: TurnSource, settledTask?: string, quote?: ChatQuote, id?: string, shared?: SharedRow, attach?: PinnedPdf) => Promise<void>>(async () => {});

  const along = (images = false): ChatItem[] => liveItems(itemsRef.current, images, unconfirmed());
  const snapshot = (): string => JSON.stringify([normalizeForSave(shared()), linkedNoteRef.current?.slug ?? unresolvedNoteSlugRef.current ?? null, logRef.current ? mainCursorRef.current : null,
    along(), heldLives().map((l) => [l.key, l.sessionId])]);
  // On its way to another device: its open cards, as they were before they went inert here.
  const goingRef = useRef<ChatItem[]>([]);
  /** Pushes that came before what they belong to (a start's answer, `chat`'s own): not in the transcript yet. */
  const unplaced = (): number[] => [...repliesRef.current.values(), ...[...pendingDelegateEventsRef.current.values()].flat(), ...pendingSproutEndsRef.current.values()]
    .flatMap((e) => (e as { n?: number }).n ?? []);
  const resume = (): ChatResume => ({
    upTo: appliedRef.current, except: unplaced(),
    items: [...along(), ...goingRef.current], mode: modeRef.current, lives: heldLives().map((l) => ({ ...l, queued: [], rows: [] })),
  });
  // Writes run one at a time, in order; a failed one is retried by the next change. Resolves to
  // whether the current snapshot is saved (true when there's nothing to save).
  const saveThread = (): Promise<boolean> => {
    clearTimeout(saveTimerRef.current);
    saveTimerRef.current = undefined;
    const t = threadRef.current;
    if (!t || unsavableRef.current || heldRef.current) return Promise.resolve(true);
    const snap = snapshot();
    if (snap === savedRef.current) return savingRef.current;
    savedRef.current = snap;
    const [items, noteSlug, mainCursor] = JSON.parse(snap) as [ChatItem[], string | null, number | null];
    // Home posts this save holds are drained by it (main reads them from `items`, one transaction), so
    // a failed save leaves them pending.
    const drained = [...undrainedRef.current].filter((id) => items.some((it) => it.kind === "post" && it.postId === id));
    const turns = logRef.current ? pendingTurns() : undefined;
    const binding = bindingRef.current;
    const cursor = mainCursor === null ? {} : binding ? { bindingGeneration: binding.generation, bindingCursor: mainCursor } : { mainCursor };
    const extra = olderCoreRef.current || caps.support("chatThreadTake") === "no" ? undefined : resume();
    const keys = conversationKeys([...items, ...((extra?.items ?? []) as ChatItem[]).filter((it) => it.kind === "user")]);
    savingRef.current = savingRef.current
      // Inside the chain: compared with what the save before this one landed, not a stale baseline.
      .then(() => {
        if (uncheckedRef.current) throw new Error("The connection was lost.");
        writtenRef.current.push(snap);
        return window.bean.chatThreadSave({ id: t.id, title: t.title, items, ...(noteSlug ? { noteSlug } : {}), ...(turns ? { turns } : {}), ...cursor, ...(extra ? { resume: extra } : {}),
          touch: [...keys].some((k) => !savedKeysRef.current.has(k)) }, mountId);
      })
      .then((ack) => {
        landedRef.current = snap;
        writtenRef.current = [snap];
        if (ack) { savedKeysRef.current = keys; rowRef.current = true; }
        for (const id of drained) undrainedRef.current.delete(id);
        if (ack?.unbound) unbind();
        else if (ack && turns) ackKeys(turns.map((x) => x.key));
        if (ack) setThreads((prev) => withSaveAck(prev, ack, items));
        if (ack?.work && !workRef.current) readWorkRef.current(); // its first turn began before the chat was saved
        if (ack && spinOff && !firstSavedRef.current) { firstSavedRef.current = true; onFirstSave?.(ack.id, ack.title); }
        return true;
      }, (err: unknown) => {
        if (savedRef.current === snap) savedRef.current = undefined;
        console.error("chat history save failed:", err);
        if (!binding && (released(err) || /another open chat saves this thread/.test(String(err)))) lost();
        return false;
      });
    return savingRef.current;
  };
  useEffect(() => {
    // A chat that never ends (Home) stays bounded on screen too (#976): one trim, then this effect
    // again. Functional: an update queued since this render (a reply landing) must not be lost.
    // Home's turns not yet on the main log stay until acked (#1452).
    const unacked = (): Set<string> => new Set(logRef.current ? pendingTurns().map((t) => t.key.split(":")[0]!) : []);
    if (boundLive(itemsRef.current, undrainedRef.current, unacked) !== itemsRef.current) {
      setItems((prev) => boundLive(prev, undrainedRef.current, unacked));
      return;
    }
    if (!threadRef.current || unsavableRef.current) return;
    // What was just sent is saved at once: another device may go on with it if this one is lost.
    const sent = [shared(), itemsRef.current].map((xs) => xs.findLast((it) => it.kind === "user")?.id).join();
    if (sent !== newestSentRef.current) { newestSentRef.current = sent; flushRef.current = true; }
    if (flushRef.current) { flushRef.current = false; void saveThread(); return; }
    saveTimerRef.current ??= setTimeout(() => void saveThread(), THREAD_SAVE_MS);
  }, [items, linkedNote, lives]);
  // Every unmount path writes first (evict, closeOut) or must not write (discard), so a debounced
  // save still pending then is stale: left alone it fires a second later against whatever is mounted.
  useEffect(() => () => clearTimeout(saveTimerRef.current), []);

  // Home's waiting posts, once per post id, at the end (the prompt prefix stays byte-stable). No model
  // turn: a post is context for the owner's next message. Saved (and drained) on the next render.
  const appendPosts = (): boolean => {
    const fresh = newPostItems(itemsRef.current, waitingPostsRef.current);
    waitingPostsRef.current = [];
    if (fresh.length === 0) return false;
    itemsRef.current = [...itemsRef.current, ...fresh];
    flushRef.current = true;
    return true;
  };
  // A hidden Home doesn't drain. Opened (shown again, picked again, its jump-down pill), it asks main
  // for the pending posts first: that list replaces the held one, so a post that expired or landed
  // meanwhile is right. A failed read appends nothing; a failed save drains nothing (#961: the count,
  // so the bubble, dot and pill, stays) — the next open asks again, and re-saves posts already here.
  const pullPosts = (): void => {
    if (hiddenRef.current || !homeRef.current || heldRef.current) return;
    window.bean.chatThreadGet("home", mountId).then(landPosts, () => {});
  };
  const landPosts = (t: PendingChatThread): void => {
    if (goneRef.current || hiddenRef.current || !homeRef.current || "missing" in t || !t.home || t.id !== threadRef.current?.id) return;
    for (const p of t.home.posts) undrainedRef.current.add(p.id);
    waitingPostsRef.current = t.home.posts;
    // A drained post (a check-in above all) may come with new Seeds (#1159).
    if (t.home.posts.length > 0) { refreshSeeds(); refreshReminders(); }
    if (appendPosts()) setItems(itemsRef.current);
    else void saveThread();
  };
  // Home on the main log (#1000): the owner's DM rows past the cursor — on show, focus, a bot's ping
  // and the end of a desktop turn (deferred while one is in flight: its end pulls). No unread mark: the
  // owner wrote them. A failed read changes nothing; the next trigger asks again.
  // A bound chat (#1577) pulls its thread's rows the same way, page by page (`hasMore`), for its
  // generation only: an answer for an older one is dropped; `unbound` unbinds; `reset` (the log restarted
  // under the cursor) shows the trim notice and starts a fresh seq dedupe.
  const pullMain = (): void => {
    if (!logRef.current || goneRef.current) return;
    if (busyRef.current || pullingMainRef.current) { pullMainAgainRef.current = true; return; }
    pullingMainRef.current = true;
    const binding = bindingRef.current;
    const read: Promise<MainPull & Partial<BoundPull>> = binding
      ? window.bean.chatBoundSince(mainCursorRef.current, binding.generation, mountId) : window.bean.chatMainSince(mainCursorRef.current, mountId);
    read.then((pull) => {
      // An ended link's context is handed out once (#1580): kept even if another answer unbound this chat meanwhile.
      if (binding && typeof pull.unbound === "object" && pull.generation === binding.generation) {
        if (bindingRef.current === binding) unbind(pull.unbound); else keepEnded(pull.unbound);
        return;
      }
      if (goneRef.current || !logRef.current || bindingRef.current !== binding) return;
      if (binding) {
        if (pull.generation !== binding.generation) return;
        if (pull.unbound) { unbind(); return; }
        const at = linkedRef.current;
        if (pull.delivery && at) {
          if (pull.delivery.state === "owner-changed") { freeze(binding.generation, at); return; }
          if (!sameDelivery(at.delivery, pull.delivery)) setLinked({ ...at, delivery: pull.delivery });
        }
        if (pull.reset) binding.dedupe = `${binding.generation}~${newId()}`;
        if (pull.hasMore) pullMainAgainRef.current = true;
      }
      const before = mainCursorRef.current;
      mainCursorRef.current = pull.cursor;
      const reset = binding !== undefined && pull.reset === true;
      const pulled = applyMainPull(itemsRef.current, reset ? { ...pull, trimmed: true } : pull, binding?.dedupe);
      const next = awayRef.current ? awayBatch(itemsRef.current, pulled, awayRef.current) : pulled;
      if (!pull.hasMore) awayRef.current = undefined;
      if (next !== itemsRef.current) {
        itemsRef.current = next;
        flushRef.current = true;
        setItems(next);
      } else if (pull.cursor !== before) void saveThread();
    }, () => {}).finally(() => {
      pullingMainRef.current = false;
      if (!pullMainAgainRef.current) return;
      pullMainAgainRef.current = false;
      pullMain();
    });
  };
  useEffect(() => { if (!hidden) { pullPosts(); pullMain(); } }, [hidden]);
  useEffect(() => {
    const onFocus = (): void => { if (!hiddenRef.current) pullMain(); };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);
  useEffect(() => {
    // A remote core may be reconnecting when a chat mounts: keep the defaults (a turn's reply still
    // carries the model) rather than throw an unhandled rejection.
    window.bean.getModel().then(setModel, () => {});
    loadProjectsCatalog();
    refreshCatalogs();
    // An absent key stays absent (project: keep the window's; model: resolved to first configured).
    // A pick made before the read lands wins over it.
    for (const cli of LIVE_AGENTS) {
      void Promise.all([window.bean.getModelMemory(liveModelKey(cli)), window.bean.getModelMemory(liveProjectKey(cli))]).then(([model, project]) => {
        const seeded: AgentPick = { ...(typeof model === "string" ? { model } : {}), ...(typeof project === "string" ? { project } : {}) };
        updatePick(cli, { ...seeded, ...picksRef.current[cli] });
      }, () => {});
    }
    restore();
  }, []);
  // Seed remembered per-model effort once models load (only for models that declare efforts).
  useEffect(() => {
    for (const m of runModels) {
      if (!m.effortsByCli) continue;
      for (const cli of LIVE_AGENTS) {
        if (!m.effortsByCli[cli]?.efforts.length) continue;
        if (picksRef.current[cli]?.efforts?.[m.id] !== undefined) continue;
        void window.bean.getModelMemory(liveEffortKey(cli, m.id)).then((eff) => {
          if (typeof eff === "string" && eff && picksRef.current[cli]?.efforts?.[m.id] === undefined) {
            updatePick(cli, { efforts: { [m.id]: eff } });
          }
        }, () => {});
      }
    }
  }, [runModels]);

  // A thread picked from history: restored inert (chat-thread.ts), its snapshot the baseline. The
  // linked-note chip comes back only if that note still exists. A failed restore (a remote core still
  // connecting, #1095) keeps its error row's id: the next attach retries it and drops the row.
  const failedRestoreRef = useRef<string | undefined>(undefined);
  const deadRef = useRef(false); // the core gave this mount up while the chat was opening: only a new one opens it
  // The other device may take a few seconds to answer.
  const [opening, setOpening] = useState(false);
  const heldSeenRef = useRef<string | undefined>(undefined); // the transcript shown while another device has the chat
  const olderCoreRef = useRef(false); // the core knows no handover: `chatThreadGet`, as before
  const restore = (): void => {
    if (!restoreId) return;
    const adopting = restoreId.startsWith(ADOPT_PREFIX) ? restoreId.slice(ADOPT_PREFIX.length) : undefined;
    const slow = setTimeout(() => setOpening(true), 1000);
    const read: Promise<PendingChatThread | HeldChat> = adopting !== undefined ? window.bean.chatAdopt(adopting, mountId)
      : olderCoreRef.current ? window.bean.chatThreadGet(restoreId, mountId) : window.bean.chatThreadTake(restoreId, mountId, lookOnly);
    const settled = (): void => { clearTimeout(slow); setOpening(false); };
    const land = async (t: PendingChatThread | HeldChat): Promise<void> => {
      if (goneRef.current) return;
      checked();
      if ("held" in t) {
        if (t.held.why === "working" && !lookOnly) waitForIt();
        const first = heldRef.current === undefined;
        heldRef.current = t.held;
        const seen = JSON.stringify(t.thread);
        if (heldSeenRef.current !== seen) itemsRef.current = restoreItems(t.thread?.items);
        heldSeenRef.current = seen;
        setItems([...itemsRef.current]);
        if (!first) return;
        homeRef.current = restoreId === "home";
        setHome(homeRef.current);
        if (t.thread) threadRef.current = { id: t.thread.id, title: t.thread.title };
        opened();
        onActive(threadRef.current?.id, homeRef.current);
        unpackDraft();
        return;
      }
      if (heldRef.current) { // it's idle there now, and came here
        heldRef.current = undefined;
        itemsRef.current = [];
      }
      if ("missing" in t) {
        opened();
        earlyRef.current = undefined;
        addStatus("That chat is no longer in history — it was deleted, or not opened for 90 days.", "info");
        return;
      }
      const notes = t.noteSlug ? await window.bean.listNotes().catch(() => undefined) : undefined;
      const note = notes?.find((n) => n.slug === t.noteSlug);
      if (goneRef.current) return;
      // A lookup that failed (#1541: a core still connecting) is not "that note is gone": saves keep the link.
      unresolvedNoteSlugRef.current = t.noteSlug && !notes ? t.noteSlug : undefined;
      opened();
      if (note) {
        const linked = { slug: note.slug, title: note.title, version: note.version, body: note.body };
        linkedNoteRef.current = linked;
        setLinkedNote(linked);
      }
      threadRef.current = { id: t.id, title: t.title };
      onActive(t.id, t.home !== undefined);
      if (t.home) {
        homeRef.current = true;
        setHome(true);
        waitingPostsRef.current = t.home.posts;
        for (const p of t.home.posts) undrainedRef.current.add(p.id);
      }
      // Straight from another device: its open agent sessions go on here, and what it never saved is applied below.
      const { resume: moved, missed = [] } = t;
      for (const l of (moved?.lives ?? []) as LiveState[]) {
        if (!isLiveAgent(l.agent)) continue;
        if (l.sessionId) knownSessionsRef.current.add(l.sessionId);
        setLive(l.agent, l);
        establishProject(l.projectPath);
      }
      if (moved && (moved.mode === "bean" || isLiveAgent(moved.mode as AgentId))) setMode(moved.mode as AgentId);
      let saved = restoreItems(t.items, moved?.items);
      // The chat's project is the one its newest confirmed session ran in (#1452): it holds over agent defaults.
      const stampOf = (it: ChatItem): LiveStamp | undefined => (it.kind === "user" ? LIVE_AGENTS.map((c) => userLiveFor(it, c)).find(Boolean) : undefined);
      const stamp = saved.map(stampOf).findLast(Boolean);
      // Home starts every load unset, offering it as the suggestion (5A); a task chat keeps it.
      if (stamp) { if (t.home) suggestProject(stamp.project); else establishProject(stamp.project); }
      // A linked thread's session project (#1588): the chat's project unless a session here stamped one, and the
      // terminal's cwd. Adopted just now: its last session too, to Continue live.
      if (t.binding?.project) { threadProjectRef.current = t.binding.project; if (!stamp) establishProject(t.binding.project); }
      if (t.adopted?.session) {
        saved = [...saved, threadSessionRow(t.adopted.session, t.title)];
        flushRef.current = true; // new, not part of the restored baseline: the next save keeps it
      }
      // A changed owner (#1581): the chip stays, read-only, until Unlink.
      if (t.binding?.delivery.state === "owner-changed") freeze(t.binding.generation, linkedOf(t.binding));
      const binding = t.binding && t.binding.delivery.state !== "owner-changed" ? t.binding : undefined;
      if (binding) {
        bindingRef.current = { generation: binding.generation, dedupe: binding.generation };
        setLinked(linkedOf(binding));
        awayRef.current = newId();
        attachBound();
      }
      setReconnectable(t.reconnectable === true);
      if (t.home?.log || binding) {
        logRef.current = true;
        mainCursorRef.current = (binding ? binding.cursor : t.home?.cursor) ?? 0;
        ackKeys(keyedTurns(saved).map((x) => x.key));
        // A pre-cutover Continue in Discord pointer would keep the main conversation read-only for
        // good: dropped here, and from the row by the next save.
        if (t.home?.log) saved = saved.filter((it) => it.kind !== "continued");
      }
      // Running sprout cards settle from main's record of their runs (their results loop back below).
      const sprouts = settleRestoredSprouts(saved, t.sprouts);
      const restored = sprouts.items;
      // PDF bytes are never saved: ask for the file again. Part of the baseline, so viewing still
      // never writes; restoredPdf skips the ask once a later save has kept it.
      const pdfName = restoredPdf(restored);
      itemsRef.current = [...restored, ...(pdfName ? [{ kind: "status", id: newId(), tone: "info", text: pdfAskAgain(pdfName) } satisfies ChatItem] : []), ...itemsRef.current];
      savedRef.current = landedRef.current = snapshot();
      writtenRef.current = [asWritten(t.items)];
      savedKeysRef.current = conversationKeys(normalizeForSave(itemsRef.current));
      rowRef.current = true;
      // A receipt that missed this chat (it was switched away mid-capture) comes back live, Undo
      // included — and is then saved like any new row.
      const late = takeLateReceipts(t.id).map((saved): ChatItem => ({ kind: "memory", id: newId(), saved, state: "saved" }));
      if (late.length > 0) {
        itemsRef.current = [...itemsRef.current, ...late];
        flushRef.current = true;
      }
      if (sprouts.changed) flushRef.current = true;
      // Its link ended while it was closed (#1580): the thread's context and the row, kept now.
      if (t.unbound) {
        itemsRef.current = [...itemsRef.current, ...bindingEndedItems(t.unbound, t.title)];
        flushRef.current = true;
      }
      if (!hiddenRef.current) appendPosts();
      setItems(itemsRef.current);
      setTimeout(unpackDraft); // after a message that waited: its send clears the composer
      for (const lb of sprouts.loopbacks) void sendRef.current(lb.text, lb.display, true, undefined, lb.source);
      pullMain();
      // The core answered twice when its first answer got lost: a push is in both, but counts once.
      const nOf = (m: MissedPush): number | undefined => (m.payload as { n?: number }).n;
      const had = new Set(missed.map(nOf));
      const waiting = [...missed, ...(earlyRef.current ?? []).filter((m) => nOf(m) === undefined || !had.has(nOf(m)))];
      earlyRef.current = moved || waiting.length > 0 ? waiting : undefined;
      if (!earlyRef.current) return;
      // Each in its own tick: the next one reads the items this one rendered.
      const next = (): void => {
        if (goneRef.current) return;
        const m = earlyRef.current?.shift();
        if (m) { replay(m); setTimeout(next); return; }
        earlyRef.current = undefined;
        if (!moved) return;
        // A start the core never got, or a turn it knows nothing more of, reads as after any reload.
        const over = (it: ChatItem): boolean => (it.kind === "reply" && it.streaming === true && !openLives().some((l) => l.busy && l.sessionId === it.session))
          || ("state" in it && it.state === "starting");
        setItems((prev) => prev.flatMap((it) => (over(it) ? normalizeForSave([it]) : [it])));
        attachBound();
        const unsure = new Set(openLives().flatMap((l) => (l.sessionId ? [] : [l.key])));
        if (unsure.size) setTimeout(() => attachBound(unsure), 5 * WAIT_MS); // one may still be starting there
      };
      setTimeout(next);
    };
    // Asked for again while it's on screen; leaving the chat ends the wait.
    const waitForIt = (): void => {
      setTimeout(() => {
        if (goneRef.current) return;
        if (hiddenRef.current || document.hidden) { waitForIt(); return; }
        window.bean.chatThreadTake(restoreId, mountId).then(land, waitForIt);
      }, WAIT_MS);
    };
    read.then((t) => { settled(); return land(t); }, (err: unknown) => {
      settled();
      if (goneRef.current) return;
      if (!olderCoreRef.current && isRemoteUnsupported(err)) { olderCoreRef.current = true; restore(); return; }
      if (!isConnectionLost(err)) uncheckedRef.current = false;
      opened();
      if (adopting !== undefined) { onAdoptFailed?.(); return; } // the shell shows the thread read-only instead
      // Not on Home after all: the Home row takes a click again, which retries (#961).
      if (restoreId === "home" && !hiddenRef.current) onActive(undefined, false);
      deadRef.current = released(err);
      failedRestoreRef.current = newId();
      addStatus(`Couldn't open that chat: ${stripIpcPrefix(err)}`, "error", undefined, failedRestoreRef.current);
    });
  };
  // An unsent message follows its chat (the core let the chat go while this device was away). Agent-mode image
  // files are gone with the old mount: their `[Image #N]` stays as text.
  const packDraft = (restarted = false): void => {
    const id = threadRef.current?.id;
    if (id === undefined || unsavableRef.current) return;
    // Said here but in no save: it's nowhere else. A restarted core has only what is on disk, not what went along with a save.
    const saved = restarted ? conversationKeys((JSON.parse(landedRef.current ?? "[[]]") as [ChatItem[]])[0]) : savedKeysRef.current;
    const unsaved = heldRef.current ? [] : itemsRef.current.flatMap((it) => (it.kind === "user" && (it.source === "typed" || it.source === "live") && !unacceptedRef.current.has(it.id) && !saved.has(`u:${it.id}`)
      ? [{ text: resendText(it), quote: it.quote, images: it.images?.flatMap((u) => dataUrlToAttachment(u) ?? []) }] : []));
    const queued = [...unsaved, ...typedQueueRef.current.filter((m) => !m.coRecipients)];
    // One its agent has (`delivered`) went along with the last save.
    const untaken = [...unacceptedRef.current.values()].flatMap((u) => (u.text && (restarted || !u.delivered) ? [u.text] : []));
    const refilled = pendingRefillRef.current; // on its way into the composer
    const text = [...untaken, ...queued.map((m) => m.text), refilled?.text, composerRef.current?.value.trim()].filter(Boolean).join("\n\n");
    const images = [...queued.flatMap((m) => m.images ?? []), ...(refilled?.images ?? []), ...stagedImagesRef.current];
    const quote = quoteRef.current ?? refilled?.quote ?? queued.find((m) => m.quote)?.quote;
    const pdf = unsentPdf() ?? typedQueueRef.current.find((m) => m.pdf)?.pdf;
    if (text || images.length || quote || pdf) carried.set(id, { text, images, ...(quote ? { quote: { ...quote, id: "" } } : {}), ...(pdf ? { pdf } : {}), mode: modeRef.current });
  };
  const unpackDraft = (): void => {
    if (goneRef.current || lostRef.current) return;
    const id = threadRef.current?.id;
    const d = id === undefined ? undefined : carried.get(id);
    if (!d) return;
    carried.delete(id!);
    setMode(d.mode);
    if (d.pdf) setPdf({ ...d.pdf, sent: false });
    refillComposer(d.text, d.quote, d.images);
  };
  // The core has this chat elsewhere, or gave it up: opened afresh, which shows who has it.
  const lostRef = useRef(false);
  const lost = (restarted?: boolean): void => {
    const target = homeRef.current ? "home" : threadRef.current?.id;
    if (goneRef.current || lostRef.current || target === undefined) return;
    lostRef.current = true;
    packDraft(restarted);
    onLost(target);
  };
  // Take back / Try again: opened afresh, which asks the other device for it.
  const takeBack = (): void => { packDraft(); onSwitch(homeRef.current ? "home" : threadRef.current?.id ?? restoreId!, false); };
  const retryRestore = (): boolean => {
    const row = failedRestoreRef.current;
    // Nothing failed, or the chat moved on (a turn started a thread of its own): nothing to retry.
    if (row === undefined || threadRef.current !== undefined) return false;
    failedRestoreRef.current = undefined;
    itemsRef.current = itemsRef.current.filter((it) => it.id !== row);
    setItems(itemsRef.current);
    restoringRef.current = true;
    if (restoreId === "home" && !hiddenRef.current) onActive(undefined, true);
    restore();
    return true;
  };

  // A prompt pushed from outside (a Plan chat skill, a Dashboard ask, a note): auto-sent, collapsed to
  // `▶ label`. Notes' Add to current chat (`here`) goes to whoever this chat is talking to — the live
  // agent in agent mode, else Bean; anything else was confirmed for Bean, so it always goes to Bean.
  const runPrompt = (p: ChatPrompt): void => {
    void (async () => {
      // Default listNotes() hides archived notes, so an archived note is never linked. Looked up
      // first: the recipient and busy state below are read after it, so a session ended or a turn
      // started meanwhile is seen.
      // A failed lookup (#1533) stops here with the reason: never an unlinked note prompt sent anyway.
      let note: Note | undefined;
      if (p.noteSlug) {
        try { note = (await window.bean.listNotes()).find((n) => n.slug === p.noteSlug); }
        catch (err) {
          addStatus(`Couldn't open the note for "${p.label}": ${stripIpcPrefix(err)}`, "error");
          return;
        }
        // Archived or deleted since the click: say so rather than send the ask without its note.
        if (!note) { addStatus(`That note is archived or gone — "${p.label}" wasn't sent.`, "error"); return; }
      }
      if (isLiveAgent(modeRef.current) && !p.here) switchMode("bean");
      // Refused, not queued: a queued turn would read whichever note is linked when it drains.
      const beanBusy = (): boolean => {
        if (isLiveAgent(modeRef.current) || !busyRef.current) return false;
        addStatus(`${beanNameRef.current} is still answering — send "${p.label}" again when it's done.`, "info");
        return true;
      };
      if (beanBusy()) return;
      // "Continue in chat" from a note: link this chat to it before the first send so the
      // note body rides along (as framed user-role data) and saves default to update-in-place.
      let linked: LinkedNote | undefined;
      if (note) {
        linked = { slug: note.slug, title: note.title, version: note.version, body: note.body };
        linkedNoteRef.current = linked;
        setLinkedNote(linked);
      }
      // An untitled chat gets a thread now, so it's in history (not marked typed: no close memory).
      if (!threadRef.current && !unsavableRef.current) {
        threadRef.current = { id: crypto.randomUUID(), title: threadTitle(p.label) };
        onActive(threadRef.current.id);
      }
      // An agent never sees linkedNote (that rides Bean turns), so the note goes in the ask, its
      // image refs staged into `[Image #N]` labels it can open (#950). Staging awaits, so an End or a
      // switch meanwhile is seen: the note follows the chat to whoever has it now.
      for (let agent = modeRef.current; isLiveAgent(agent); agent = modeRef.current) {
        const staged = linked && await noteForAgent(agent, linked, p.prompt);
        if (modeRef.current !== agent) continue;
        staged?.warn();
        sendToAgent(agent, staged ? `${p.prompt}\n\n${staged.data}` : p.prompt, `▶ ${p.label}`);
        return;
      }
      if (beanBusy()) return;
      // Another note added during staging may have relinked the chat: this prompt goes with its own.
      if (linked) { linkedNoteRef.current = linked; setLinkedNote(linked); }
      await sendRef.current(p.prompt, `▶ ${p.label}`, false, undefined, "skill");
    })();
  };
  useEffect(() => { if (prompt) runPrompt(prompt); }, []);
  useEffect(() => { if (startIncognito) toggleIncognito(); }, []);

  // A task chat spun off Home (#1329): the gather runs on Home's mount while this chat is already usable.
  // Its brief becomes this chat's opening summary (index 0, never hiding a turn sent meanwhile); a
  // failure or timeout leaves the quote to carry the topic alone.
  useEffect(() => {
    if (!spinOff) return;
    const row = newId();
    addStatus(`Gathering context from your chat with ${spinOff.name}…`, "info", undefined, row);
    const settle = (patch: { text: string; tone: "info" | "done"; details?: string[] }, brief?: string): void => setItems((prev) => {
      const next = prev.map((it) => (it.id === row && it.kind === "status" ? { ...it, ...patch } : it));
      return brief ? withBootstrapSummary(next, brief) : next;
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("timed out")), GATHER_TIMEOUT_MS); });
    Promise.race([spinOff.gather, timeout]).then((ctx) => {
      if (goneRef.current) return;
      const brief = typeof ctx?.brief === "string" ? ctx.brief.trim() : "";
      if (!brief) throw new Error("no brief");
      const title = typeof ctx.title === "string" ? ctx.title.replace(/\s+/g, " ").trim().slice(0, TASK_TITLE_MAX) : "";
      if (title) spinTitleRef.current = title;
      settle({ text: `Brought context from your chat with ${spinOff.name}`, tone: "done", details: [brief] }, brief);
    }).catch(() => {
      if (!goneRef.current) settle({ text: "Couldn't gather context — your quote goes along.", tone: "info" });
    }).finally(() => clearTimeout(timer));
  }, []);

  // Home's Open as task (#1329): counted before the shell switches, so this Home stays mounted until
  // the task chat links back or is discarded. The anchor is the quote as Home staged it.
  const openAsTask = (q: ChatQuote): boolean => {
    if (!onSpinOff || !homeRef.current) return false;
    const from = q.from === "seed" ? "a Seed Bean is keeping an eye on" : q.from === "user" ? "the user" : agentLabel(q.from, beanNameRef.current);
    const anchor = { from, text: q.text, ...(q.excerpt ? { excerpt: q.excerpt } : {}) };
    spinsRef.current += 1;
    const ok = onSpinOff({ quote: { ...q, id: "" }, name: beanNameRef.current, start: () => window.bean.chatGatherContext(anchor, mountId) });
    if (!ok) spinsRef.current -= 1;
    return ok;
  };

  /** A Bean turn's answer and its cards, in place of its working row. */
  const landReply = (res: ConverseResult, t: { turnId: string; replyId: string; workingId?: string; owners: string[]; failed: boolean; doc?: string; attached?: string }): void => {
    // A pushed answer brings its images as paths only.
    const paths = t.workingId === undefined ? (res.generatedImages ?? []).map((g) => g.path) : [];
    // A follow-up the host already resumed: its running card, with any early events replayed.
    let continued: { items: ChatItem[]; loopbacks: QueuedSend[] } | undefined;
    const contTask = res.continuedDelegate?.taskId;
    if (res.continuedDelegate && !itemsRef.current.some((it) => it.kind === "delegate" && it.taskId === contTask)) {
      const { taskId } = res.continuedDelegate;
      const buffered = pendingDelegateEventsRef.current.get(taskId) ?? [];
      pendingDelegateEventsRef.current.delete(taskId);
      continued = continuedDelegateItems(res.continuedDelegate, newId(), buffered);
      for (const e of buffered) noteGrant(continued.items, e);
    }
    // A notice that the grant itself is gone takes its line off the first card.
    const gone = [GRANT_MISMATCH_TEXT.none, GRANT_MISMATCH_TEXT.revoked, GRANT_MISMATCH_TEXT.expired, GRANT_MISMATCH_TEXT.stale];
    if (res.delegateNotice && gone.includes(res.delegateNotice)) setGrant(undefined);

    setItems((prev) => {
      const next = placeSummary(prev.flatMap((it) => (it.id === t.workingId ? []
        : it.id === t.turnId && it.kind === "user" && res.gapMarker ? [{ ...it, marker: res.gapMarker }] : [it])), t.owners, res.summary);
      const generated = res.generatedImages?.filter(
        (g): g is { path: string; dataUrl: string } => typeof g.dataUrl === "string",
      );
      if (t.failed) next.push(failedTurnRow(newId(), t.turnId, { reply: res.reply, ...(res.actionsRan ? { actionsRan: true } : {}) }, t.doc));
      else if (res.reply.trim() || generated?.length || paths.length) {
        // `target`: the host's main-log key for this reply (chat.ts), what a reaction names it by (#1287).
        next.push({ kind: "reply", id: t.replyId, text: res.reply, images: generated?.length ? generated : undefined, ...(paths.length ? { agentImages: paths } : {}), at: new Date().toISOString(), target: `desktop:${t.turnId}:reply` });
      }
      if (res.proposedRun) {
        next.push({ kind: "proposal", id: newId(), run: res.proposedRun, state: "pending" });
      }
      if (res.proposedNote) {
        // Offer the images from the chat's latest turn that had any (chatops does the same).
        const withImages = [...next].reverse().find(
          (it): it is Extract<ChatItem, { kind: "user" }> => it.kind === "user" && (it.images?.length ?? 0) > 0,
        );
        next.push({ kind: "note", id: newId(), note: res.proposedNote, state: "pending", images: withImages?.images });
      }
      if (res.proposedSkill) next.push({ kind: "skill", id: newId(), skill: res.proposedSkill, state: "pending" });
      if (res.proposedTodo) next.push({ kind: "todo", id: newId(), todo: res.proposedTodo, state: "pending" });
      if (res.sproutRun) next.push({ kind: "sprout", id: newId(), plan: res.sproutRun, state: "pending" });
      if (res.sendCard) next.push({ kind: "send", id: newId(), card: res.sendCard, state: "pending" });
      if (res.coordinationCard) next.push({ kind: "coordination", id: newId(), card: res.coordinationCard, state: "pending" });
      if (res.routineDraft) next.push({ kind: "routine", id: newId(), card: res.routineDraft, state: "pending" });
      if (contTask !== undefined) next.splice(0, next.length, ...placeContinued(next, contTask, continued?.items ?? []));
      if (res.proposedDelegate) {
        if (res.delegateNotice) next.push({ kind: "status", id: newId(), text: res.delegateNotice, tone: "info" });
        next.push(...addDelegateProposal([], res.proposedDelegate, newId()));
        const skillName = res.proposedDelegate.skillName;
        if (skillName) {
          void window.bean.getModelMemory(skillName).then((modelId) => {
            if (modelId) setLastUsedModels((prev) => ({ ...prev, [skillName]: modelId }));
          }, () => {});
          void window.bean.getModelMemory(`effort:${skillName}`).then((eff) => {
            if (eff) setLastUsedEfforts((prev) => ({ ...prev, [skillName]: eff }));
          }, () => {});
        }
      }
      // An automatic follow-up the host refused (#1132): a needs-you line, no card.
      else if (res.delegateNotice) next.push({ kind: "status", id: newId(), text: res.delegateNotice, tone: "info" });
      if (res.proposedLiveSession) next.push({ kind: "offer", id: newId(), offer: res.proposedLiveSession, state: "pending" });
      if (res.proposedPlan) {
        // A revised plan replaces the last one: only the newest card can start.
        next.splice(0, next.length, ...next.map((it) => (it.kind === "plan" && it.state === "pending" ? { ...it, state: "expired" as const } : it)));
        next.push({ kind: "plan", id: newId(), plan: res.proposedPlan.plan, state: "pending" });
      }
      for (const m of res.remembered ?? []) next.push({ kind: "status", id: newId(), text: `🧠 Remembered — ${m.text}${m.category ? ` (${m.category})` : ""}`, tone: "done" });
      for (const m of res.forgotten ?? []) next.push({ kind: "forgot", id: newId(), text: m.text, row: m, state: "saved" });
      if (res.stopped) {
        next.push({
          kind: "status", id: newId(), tone: "info",
          text: t.attached ? `Stopped by you. 📄 ${t.attached} unpinned — drop it again to retry.` : "Stopped by you.",
        });
      }
      return next;
    });
    for (const l of continued?.loopbacks ?? []) void sendRef.current(l.text, l.display, true, undefined, l.source, l.settledTask);
    flushRef.current = true;
    setStatus("idle");
    if (hiddenRef.current) onUnread();
    if (paths.length) {
      void loadAgentImages(paths, mountId, (img) => setItems((prev) => prev.map((it) =>
        it.kind === "reply" && it.agentImages === paths ? { ...it, images: [...(it.images ?? []), img] } : it)));
    }
  };
  // The turn's end, pushed as well: it counts only when `chat`'s own answer was lost with the connection, or the
  // turn began on another device.
  const onReply = (e: ReplyPush): void => {
    const { turnId, result } = e;
    if (beanTurnRef.current?.id === turnId) { repliesRef.current.set(turnId, e); return; }
    if (!answeredRef.current.has(turnId)) {
      answeredRef.current.add(turnId);
      setItems((prev) => prev.filter((it) => !(it.kind === "status" && it.retry?.turn === turnId)));
      const replyId = newId();
      if (result) {
        ackKeys([turnId, replyId]);
        landReply(result, { turnId, replyId, owners: [], failed: result.error !== undefined && !result.stopped });
      } else addStatus(e.failed ?? "", "error");
    }
    took(e);
  };

  const sendMessage = async (
    text: string, display?: string, queueIfBusy = false, images?: ImageAttachment[], source: TurnSource = "typed",
    settledTask?: string, quote?: ChatQuote, id?: string,
    /** Bean's leg of a mixed fan-out (#1513): `id` is that shared row — no second user bubble. */
    sharedRow?: SharedRow,
    /** The staged document this send takes along. Only a composer send (or its retry) names one. */
    attach?: PinnedPdf,
  ): Promise<void> => {
    const message = text.trim();
    const release = (): void => { if (sharedRow && id) reservedRef.current.delete(id); };
    if (!message || readOnly()) { release(); return; } // read-only: no turn, so no new cards
    if (busyRef.current) {
      if (sharedRow && id) { strandBeanLeg(id); return; } // never dropped silently: its row says so
      // A delegate outcome queued behind the user's own turn still reports (Bean sees every outcome,
      // #1131) but can't follow up: the user's turn ended the chain (#1132; the host refuses it too).
      const follow = settledTask !== undefined && !beanTurnRef.current?.user ? { settledTask } : {};
      if (queueIfBusy) queuedSendsRef.current.push({ text: message, display, source, ...follow });
      return;
    }
    busyRef.current = true;
    setBusy(true);
    setStatus("working");
    const workingId = newId();
    const turnId = id ?? newId();
    setBeanTurn({ id: turnId, ...(source === "typed" || source === "skill" ? { user: true } : {}) });
    // The pinned PDF goes with every Bean turn; only the turn that attaches it shows its chip.
    // One still staged goes only with the send that names it (#1628): a message queued before it was dropped,
    // an outcome turn or a card's prompt never sends it. That file is attached even if another was pinned since (#1513).
    const doc = attach ? { ...attach, sent: false } : pdfRef.current?.sent ? pdfRef.current : undefined;
    if (attach && pdfRef.current?.data === attach.data) setPdf({ ...attach, sent: true });
    // The divider rule (#977) over what's already here: a gap means Bean gets the core's marker line.
    const at = new Date().toISOString();
    // A shared row is already in the transcript: the gap is measured from what came before it.
    const gap = resumesAfterGap(sharedRow ? itemsRef.current.filter((it) => it.id !== turnId) : itemsRef.current, at);
    const working: ChatItem = { kind: "working", id: workingId, text: attach ? `Reading ${attach.filename}…` : "Spinning up" };
    const pdfChip = attach ? { pdf: { name: attach.filename, size: attach.size } } : {};
    if (sharedRow) {
      setItems((prev) => [...prev.map((it) => (it.id === turnId && it.kind === "user" ? { ...it, beanQueued: undefined, ...pdfChip } : it)), working]);
    } else {
      setItems((prev) => [...prev, {
        kind: "user", id: turnId, text: message, display, source, at, ...(quote ? { quote } : {}),
        images: images?.map((i) => `data:${i.mimeType};base64,${i.data}`),
        ...pdfChip,
      }, working]);
    }
    // A turn that sent the PDF and failed unpins it, so the next turn isn't sunk by the same file.
    const unpinFailed = (): void => { if (doc && pdfRef.current?.data === doc.data) setPdf(undefined); };

    // Image bytes ride only on the current turn; older turns keep a text placeholder
    // (mirrors chatops — see core's latestUserImages doc comment). The latest rolling summary
    // stands for everything before it; the core folds more in once past its budget (#975).
    // On the main log (#997) the host builds the history: this chat sends its unacked turns instead.
    // A quote rides as its own framed context turn right before this one (chatops' replied-to block),
    // never inside `message`: the host reads that as the user's typed words. Once this turn is
    // history, chatTurns folds the block into it.
    const quoted: CloseTurn | undefined = quote ? { role: "user", content: quoteBlock(quote) } : undefined;
    const pending = logRef.current ? pendingTurns() : undefined;
    const turnBinding = bindingRef.current;
    // Its `display` heads this exchange's owner-DM mirror; the host holds it until the reply (#1306).
    const delta = pending && quote && quoted
      ? [...pending, { key: `${turnId}:quote`, role: "user" as const, content: quoted.content, display: mirrorQuote(quote) }]
      : pending;
    // A shared row is its own turn's message, never another turn's history — this one's or one still queued (#1513).
    const reserved = reservedRef.current;
    const built = delta ? { summary: undefined, turns: [], owners: [] } : modelHistory(reserved.size ? shared().filter((it) => !reserved.has(it.id)) : shared());
    const { summary, owners } = built;
    const history = quoted && !delta ? [...built.turns, quoted] : built.turns;
    if (quoted && !delta) owners.push(turnId);
    const replyId = newId();
    const answered = (): void => {
      answeredRef.current.add(turnId);
      const pushed = repliesRef.current.get(turnId);
      repliesRef.current.delete(turnId);
      if (pushed) took(pushed);
    };

    try {
      const documents = doc ? [{ data: doc.data, filename: doc.filename }] : undefined;
      let res: ConverseResult;
      try {
        res = await window.bean.chat({ history, ...(summary ? { summary } : {}), ...(delta ? { delta } : {}), message, ...(gap ? { gap } : {}), source, incognito: incognitoRef.current, linkedNote: linkedNoteRef.current, images, documents, turnId, ...(settledTask ? { settledTask } : {}), ...(beanEffortRef.current ? { effort: beanEffortRef.current } : {}), ...(sharedRow?.coRecipients.length ? { coRecipients: sharedRow.coRecipients } : {}), ...(turnBinding ? { bindingGeneration: turnBinding.generation } : {}) }, mountId);
      } catch (err) {
        const pushed = repliesRef.current.get(turnId)?.result;
        if (!pushed) {
          if (!isConnectionLost(err)) answered();
          repliesRef.current.delete(turnId);
          throw err;
        }
        res = pushed;
      }
      answered();
      // The host appended the delta, this turn and its reply — unless the binding was stale (#1577):
      // then the turn ran unbound and this chat goes on as an ordinary one.
      if (res.unbound && bindingRef.current === turnBinding) unbind();
      else if (delta) ackKeys([...delta.map((x) => x.key), turnId, replyId]);
      if (res.model) setModel(res.model);
      // A Home turn may have planted a seed (#1172): the chip reads it now, not on next focus.
      if (homeRef.current && !res.error) { refreshSeeds(); refreshReminders(); }
      // Stopped while attaching: the file may be what hung, so it's unpinned like a failure. A PDF an
      // earlier turn already read stays pinned.
      if (res.stopped && attach) unpinFailed();
      const failed = res.error !== undefined && !res.stopped;
      // A Stop that lost the race to a finished reply still means "don't go on" (#1435).
      lastTurnOkRef.current = !failed && !res.stopped && !(beanTurnRef.current?.id === turnId && beanTurnRef.current.stopping);
      if (doc && failed) {
        unpinFailed();
        const why = isTextDocument(doc.filename) ? "it may be too long for this model"
          : "it may have too many pages or be password-protected, or this model doesn't take files";
        res.reply = `${res.reply}\n\nI couldn't read ${doc.filename} — ${why}. I've unpinned it; drop it again to retry.`;
      }
      // Forgotten facts go to close catch-up as already handled, so closing doesn't re-save them.
      rejectedMemoriesRef.current.push(...(res.forgotten ?? []).map((m) => m.text));
      landReply(res, { turnId, replyId, workingId, owners, failed, ...(doc ? { doc: doc.filename } : {}), ...(attach ? { attached: attach.filename } : {}) });
    } catch (err) {
      // Main refuses a document that isn't a real PDF or readable text (or is oversize): say so and unpin it.
      const refused = /still answering the last message/.test(String(err)); // host STILL_ANSWERING
      const why = doc ? ` ${doc.filename} was unpinned: ${err instanceof Error ? err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, "") : String(err)}` : "";
      if (!refused) unpinFailed();
      lastTurnOkRef.current = false;
      const text = refused ? stripIpcPrefix(err) : `Failed to reach ${beanNameRef.current}.${why}`;
      setItems((prev) => [...prev.filter((it) => it.id !== workingId), failedTurnRow(newId(), turnId, { unreachable: text }, doc?.filename)]);
      setStatus("error");
    } finally {
      release();
      // A queued turn keeps the chat busy until the effect below hands it off, so nothing sent
      // meanwhile overtakes it.
      if (queuedSendsRef.current.length === 0 && !(lastTurnOkRef.current && typedQueueRef.current.some((m) => !m.unsent))) {
        busyRef.current = false;
        setBusy(false);
      }
      if (beanTurnRef.current?.id === turnId) setBeanTurn(undefined);
      setTurnsSettled((n) => n + 1);
      pullMain();
    }
  };
  sendRef.current = sendMessage;
  // A queued turn starts only once the one before it has rendered: itemsRef follows the render, so its
  // history then holds that turn's reply, summary and gap marker (#977).
  // Internal turns (delegate results) go first; typed ones only after a success — after a failure
  // they go back to the composer, even while an internal turn still runs.
  useEffect(() => {
    // An unreachable core counts as a failure: the next send would only fail too.
    if (!lastTurnOkRef.current || coreOffline(coreStatusNow())) { lastTurnOkRef.current = false; returnQueued(); }
    const next = queuedSendsRef.current.shift();
    const typed = next || !lastTurnOkRef.current ? undefined : typedQueueRef.current.find((m) => !m.unsent);
    if (!next && !typed) {
      // The hold `finally` kept for a typed turn whose queue emptied since (handed back): let go of it.
      if (!beanTurnRef.current && busyRef.current) { busyRef.current = false; setBusy(false); }
      return;
    }
    busyRef.current = false;
    setBusy(false); // the send below takes the turn straight back (or leaves it free if it sends nothing)
    if (next) { void sendRef.current(next.text, next.display, true, undefined, next.source, next.settledTask); return; }
    setTypedQueue(typedQueueRef.current.filter((m) => m !== typed));
    // Its bubble's id carries on as the turn's, so a Reply made to the queued bubble still finds it.
    void sendRef.current(typed!.text, undefined, false, typed!.images, "typed", undefined, typed!.quote, typed!.id,
      typed!.coRecipients && { coRecipients: typed!.coRecipients }, typed!.pdf);
  }, [turnsSettled]);

  // Queued messages back to the composer, above any newer draft (the refill). One whose images or
  // quote don't fit beside the draft's stays (renderer-only, like the queue) as a "Not sent" bubble
  // and comes back once you've sent that draft. `empty` = the composer was just cleared by a send.
  // `unsentOnly` = leave messages still waiting their turn in the queue.
  const returnQueued = (empty = false, unsentOnly = false): void => {
    const queued = typedQueueRef.current;
    if (queued.length === 0) return;
    let room = MAX_IMAGES_PER_MESSAGE - (empty ? 0 : stagedRef.current);
    let quoteFree = empty || quoteRef.current === undefined;
    const back: QueuedTyped[] = [];
    const kept: QueuedTyped[] = [];
    const stranded: QueuedTyped[] = [];
    for (const m of queued) {
      if (unsentOnly && !m.unsent) { kept.push(m); continue; }
      // Bean's leg of a shared row (#1513): its siblings have it, so it stays put with Bean's recovery.
      if (m.coRecipients) { stranded.push(m); continue; }
      const n = m.images?.length ?? 0;
      if (n > room || (m.quote && !quoteFree)) { kept.push({ ...m, unsent: true }); continue; }
      room -= n;
      if (m.quote) quoteFree = false;
      back.push(m);
    }
    setTypedQueue(kept);
    for (const m of stranded) strandBeanLeg(m.id);
    if (back.length === 0) return;
    const images = back.flatMap((m) => m.images ?? []);
    const quote = back.find((m) => m.quote)?.quote;
    setRefill({ text: back.map((m) => m.text).join("\n\n"), ...(images.length ? { images } : {}), ...(quote ? { quote } : {}) });
    // Its document is staged again while it is still the chat's; one replaced or unpinned since is asked for.
    for (const { pdf: doc } of back) {
      if (doc && pdfRef.current?.data === doc.data) setPdf({ ...doc, sent: false });
      else if (doc) addStatus(pdfAskAgain(doc.filename), "info");
    }
  };

  // Bean's leg of a shared row that won't run now (the turn before it failed or stopped, #1513): the
  // bubble stops waiting and an inline Try again retries only Bean on that row — never the composer.
  const strandBeanLeg = (rowId: string): void => {
    reservedRef.current.delete(rowId);
    setItems((prev) => [...prev.map((it) => (it.id === rowId && it.kind === "user" ? { ...it, beanQueued: undefined } : it)),
      { kind: "status", id: newId(), tone: "error", text: `${beanNameRef.current} didn't answer this — the turn before it didn't finish.`, retry: { turn: rowId } }]);
  };
  const addStatus = (text: string, tone: "info" | "done" | "error", details?: string[], id = newId()): void => {
    setItems((prev) => [...prev, { kind: "status", id, text, tone, ...(details?.length ? { details } : {}) }]);
  };
  // End one agent's session (End, a project change, a close) and say where the chat goes next. A
  // session still starting is stopped once its id arrives (startSession). The row offers Continue live
  // (and `@agent` resumes it), disabled until the child's `ended` event clears `exiting`.
  const endSession = (agent: LiveCli, next?: string, handBackSelf = true): void => {
    const l = livesRef.current[agent];
    if (!l) return;
    setLive(agent, undefined);
    // Home's destination lasts while sessions are open (5A): once the last ends, the next launch asks
    // again, offering this one.
    if (homeRef.current && openLives().length === 0) {
      scratchOverrideRef.current = false;
      setProjectState({ status: "unset", suggestion: l.projectPath });
    }
    inflightRef.current.delete(agent);
    endGrant(); // End closes the task: follow-ups get a card again
    if (handBackSelf) handBack(l); // what it never accepted goes back to the composer
    if (l.sessionId) window.bean.liveStop(l.sessionId, mountId);
    const row: ChatItem = {
      kind: "status", id: newId(), tone: "info",
      text: `${AGENT_NAMES[l.agent]} ended (${l.turns} turn${l.turns === 1 ? "" : "s"})${next ? ` → ${next}` : ""}`,
      ...(l.receipt ? { receipt: l.receipt, ...(l.sessionId ? { exiting: l.sessionId } : {}) } : {}),
    };
    itemsRef.current = [...itemsRef.current, row]; // a close reads the transcript before the next render
    setItems((prev) => [...prev, row]);
  };
  const endAll = (next?: string): void => {
    const list = openLives();
    const keys = new Set(list.map((l) => l.key));
    // A fan-out row rides on several sessions: each id once.
    handBackRows([...new Set(list.flatMap((l) => l.rows))]);
    for (const l of list) refuseLegs(l, "you ended its session");
    if (keys.size) clearPending((_it, _agent, key) => keys.has(key));
    for (const l of list) endSession(l.agent, next, false);
  };

  // Who you talk to (#1452): a switch never ends a sibling session. The chat's project stays pinned
  // while any session is open; otherwise it is the agent's remembered one. Model/effort are per agent.
  const switchMode = (next: AgentId): void => {
    if (next === modeRef.current) return;
    setMode(next);
    if (!isLiveAgent(next)) return;
    const pdfPath = next === botHeldRef.current ? undefined : takePendingPdf(); // #1589: no local path into Discord
    if (pdfPath) setRefill({ text: pdfPath });
    // The agent's remembered picks, checked against what's configured now.
    const pick = picksRef.current[next];
    // The chat's project, once a session ran or you picked one, stays put (#1452): a switch restores an
    // agent's remembered project only in a chat that has none yet.
    const project = openLives().length === 0 ? validProject(projects, pick?.project) : undefined;
    if (project !== undefined) suggestProject(project);
    const resolved = resolveAgentSelection(runModels, next, pick?.model, undefined, pick?.efforts);
    setAgentModel(resolved.model ?? "");
    setAgentEffort(resolved.effort);
  };

  // Every open session runs in the chat's one project (#1453): it is locked until End all.
  // false = refused (a session opened meanwhile pins the project): the inline picker then sends nothing.
  const pickProject = (path: string): boolean => {
    if (openLives().length > 0) return false;
    const agent = modeRef.current;
    if (isLiveAgent(agent)) updatePick(agent, { project: path });
    // Even re-picking the shown project is a choice: an agent switch mustn't replace it. Sessions that
    // ran in the old one don't auto-resume here (sendToAgent compares the recorded project).
    establishProject(path);
    return true;
  };
  // An explicit model/effort pick asks for that model: the agent's last session (its own model) isn't reopened.
  const freshNext = (agent: LiveCli): void => {
    const found = resumableReceipt(itemsRef.current, agent, rejectedReceiptsRef.current);
    if (found) rejectedReceiptsRef.current.add(found.sessionId);
  };

  // A session runs on the model/effort it started with: the chip's model/effort controls are disabled meanwhile.
  const pickModel = (model: string): void => {
    const agent = modeRef.current;
    if (!isLiveAgent(agent) || livesRef.current[agent]) return;
    const same = model === agentModelRef.current;
    const resolved = resolveAgentSelection(
      runModels,
      agent,
      model,
      same ? agentEffortRef.current : undefined,
      picksRef.current[agent]?.efforts,
    );
    setAgentModel(resolved.model ?? "");
    setAgentEffort(resolved.effort);
    updatePick(agent, { model: resolved.model ?? "" });
    freshNext(agent);
  };

  const pickEffort = (effort: string | undefined): void => {
    const agent = modeRef.current;
    if (agent === "bean") { setBeanEffort(effort); return; }
    if (!effort || !isLiveAgent(agent) || livesRef.current[agent]) return;
    const resolved = resolveAgentSelection(runModels, agent, agentModelRef.current, effort, picksRef.current[agent]?.efforts);
    setAgentEffort(resolved.effort);
    freshNext(agent);
    if (resolved.model && resolved.effort) {
      updatePick(agent, { efforts: { [resolved.model]: resolved.effort } });
    }
  };

  // After a fresh start the user chose: the next chat (and chatops' next live card, for the model)
  // opens on these. Model, project, then per-model effort, in order; a failed write never fails the session.
  const persistPicks = async (agent: LiveCli, projectPath: string, model: string | undefined, effort: string | undefined): Promise<void> => {
    try {
      await window.bean.setModelMemory(liveModelKey(agent), model ?? "");
      await window.bean.setModelMemory(liveProjectKey(agent), projectPath);
      if (model && effort) await window.bean.setModelMemory(liveEffortKey(agent, model), effort);
    } catch (err) {
      console.error("couldn't remember the agent's picks:", err);
    }
  };

  // "Not read yet" ends for the matching rows: picked up, refused, or their session is gone.
  const clearPending = (match: (it: UserItem, agent: LiveCli, key: string) => boolean): void => {
    setItems((prev) => prev.map((it) => {
      if (it.kind !== "user" || !hasPending(it)) return it;
      let next: UserItem = it;
      for (const agent of LIVE_AGENTS) {
        const key = it.pending?.[agent];
        if (key !== undefined && match(it, agent, key)) next = withoutPending(next, agent);
      }
      return next;
    }));
  };

  // The Working bubble opens here only while the row still waits: a `consumed` that beat this IPC
  // reply already opened it (and its turn may have ended since), so a late reply mustn't reopen one.
  // The send carries what the agent missed (#1452): the host frames it ahead of the text when the turn
  // dispatches. Its ids are in flight until a turn completes; a refused send takes them back.
  // `relayed` = whose reply "Let them talk" passes on: no user row, so the catch-up row says who speaks to whom.
  const deliver = async (sessionId: string, agent: LiveCli, text: string, rowId: string, relayed?: LiveCli): Promise<void> => {
    const l0 = livesRef.current[agent];
    const session = l0 && cliSession(l0);
    const cursor = cursorOf(itemsRef.current, agent, session);
    // The row being sent never rides in its own catch-up (a Retried fan-out row no longer names this agent).
    const d = agentDelta(itemsRef.current, agent, cursor, new Set([...inFlight(agent), ...unconfirmed(), rowId]));
    // The reply passed on goes last: the size caps keep the newest item, and later bubbles may sit below it.
    const at = relayed ? d.items.findLastIndex((h) => h.role === "reply" && h.agent === relayed) : -1;
    if (at >= 0) d.items.push(...d.items.splice(at, 1));
    // A fan-out leg (#1512): this try's answer only counts while it is still the leg's attempt.
    const attempt = fansRef.current.get(rowId)?.legs.get(agent)?.attempt;
    // No cursor of its own though it has one somewhere (a reopened session, or turns completed here and
    // their reply was trimmed): it doesn't know where it left off — a recap.
    const recap = d.lost || (cursor === undefined && (l0?.resumedFrom !== undefined || (l0?.turns ?? 0) > 0));
    const batch: Batch = { ids: d.ids, consumed: false, ...(relayed ? { rowless: true as const } : {}) };
    batches(agent).push(batch);
    let lost = false;
    const res = await window.bean.liveSend(sessionId, text, mountId, ...(d.items.length ? [d.items] : []))
      .catch(() => { lost = true; return { error: "Couldn't reach the agent session." }; });
    if ("error" in res && attempt !== undefined) {
      // A lost answer may still have landed: said so, never retried or handed back (its batch stays for a pickup).
      if (lost) { settleFan(rowId, agent, attempt, "unknown", res.error); return; }
      const list = batches(agent);
      if (list.includes(batch)) list.splice(list.indexOf(batch), 1);
      settleFan(rowId, agent, attempt, "refused", res.error);
      return;
    }
    if ("error" in res) {
      const list = batches(agent);
      if (list.includes(batch)) list.splice(list.indexOf(batch), 1);
      // Refused: the message never reached it — out of the transcript, back to the composer.
      handBackRows([rowId]);
      clearPending((it, a) => it.id === rowId && a === agent);
      addStatus(res.error, "error");
      return;
    }
    // Accepted once liveSend succeeds — or, for an unconfirmed reopen, mark delivered so `session` accepts only these.
    const now = livesRef.current[agent];
    if (attempt !== undefined) {
      settleFan(rowId, agent, attempt, !now?.continuing || now.receipt ? "accepted" : "delivered");
      // Another attempt's answer (a Retry replaced it): nothing of it reaches the transcript.
      if (fansRef.current.get(rowId)?.legs.get(agent)?.attempt !== attempt || now?.sessionId !== sessionId) return;
    } else if (!now?.continuing || now.receipt) unacceptedRef.current.delete(rowId);
    else {
      const entry = unacceptedRef.current.get(rowId);
      if (entry) entry.delivered = true;
    }
    const name = AGENT_NAMES[agent];
    const framed = res.caughtUp > 0 ? buildDelta(d.items, text) : undefined;
    const caught: ChatItem | undefined = framed && {
      kind: "status", id: newId(), tone: "info",
      text: relayed ? `${AGENT_NAMES[relayed]} → ${name}` : (recap ? `${name} doesn't know where it left off here — it got a recap of the ${res.caughtUp} most recent message${res.caughtUp === 1 ? "" : "s"}`
        : `Caught up on ${res.caughtUp} message${res.caughtUp === 1 ? "" : "s"} → ${name}${res.truncated ? " (trimmed to fit)" : ""}`),
      details: "lines" in framed ? framed.lines : [],
    };
    // A passed-on reply has no row to tell a late answer by: its batch is gone once its turn ended.
    const over = relayed !== undefined && !batches(agent).includes(batch);
    setItems((prev) => {
      const next = caught ? [...prev, caught] : prev;
      return (relayed && !over) || prev.some((it) => it.id === rowId && it.kind === "user" && it.pending?.[agent] !== undefined) ? ensureStreaming(next, sessionId, agent, newId()) : next;
    });
    const l = livesRef.current[agent];
    if (l?.sessionId === sessionId && !over) setLive(agent, { ...l, busy: true });
  };

  // The opening turn: the transcript so far is handed over (main quotes the tail), then the text.
  // `display` = the transcript's short label for a composed skill prompt (also main's run-log label).
  // `persist` = the user chose this start (chip/slash), so its picks are remembered once it starts.
  // `typed` = the text is the user's own composer text; a hand-off offer's instruction is Bean's
  // wording, so its row is `skill` (never citable for memory). `refill` = what goes back to the
  // composer if the host refuses the start (LIVE_CAP_REACHED, a pinned project): the draft is kept.
  // `fanRow` = a fan-out row already in the transcript (#1512): this start is its leg for `agent`.
  const startSession = async (agent: LiveCli, text: string, display?: string, persist = false, typed = false, quote?: ChatQuote, refill?: string, fanRow?: string): Promise<void> => {
    // The chip's model is the addressee's: an agent a fan-out reaches starts on its own remembered picks.
    const own = agent === modeRef.current;
    const { model, effort } = resolveAgentSelection(runModels, agent, own ? agentModelRef.current : picksRef.current[agent]?.model,
      own ? agentEffortRef.current : undefined, picksRef.current[agent]?.efforts);
    // The ask carries the image paths (and a quote); the transcript and the run-log label stay label-only.
    const ask = agentText(agent, text, quote, fanRow);
    const label = display ?? (ask !== text ? text.slice(0, LABEL_LIMIT) : undefined);
    const l: LiveState = {
      // A sibling's open session pins the project (#1452): its own, never the chip's later picks.
      key: newId(), agent, projectPath: openLives()[0]?.projectPath ?? projectPathOf(projectStateRef.current),
      ...(model ? { model } : {}), ...(effort ? { effort } : {}),
      turns: 0, busy: true, queued: [], rows: [],
    };
    setLive(agent, l);
    // A fan-out leg's own row is its ask, not history (a Retry's row is already shared by its siblings).
    const history = liveHandoff(fanRow ? shared().filter((it) => it.id !== fanRow) : shared());
    // The opening handoff hands over the whole chat: its first completed turn moves the cursor past it.
    inflightRef.current.set(agent, [{ ids: agentDelta(shared(), agent, undefined, new Set()).ids, consumed: false }]);
    const userId = fanRow ?? newId();
    l.rows.push(userId);
    const attempt = fanRow ? attachLeg(fanRow, agent, l, l.key) : undefined;
    if (!fanRow) {
      talkRef.current = newRound(talkRef.current);
      unacceptedRef.current.set(userId, refill !== undefined ? { text: refill, ...(quote ? { quote } : {}) } : {});
      setItems((prev) => [...prev, { kind: "user", id: userId, text, ...(display ? { display } : {}), ...(quote ? { quote } : {}), source: typed ? "live" : "skill", pending: { [agent]: l.key }, to: agent, at: new Date().toISOString() }]);
    }
    const res: LiveStartResult = await window.bean.liveStart(
      // requestId = this start's key: a remote shell that loses the reply in a reconnect pairs the start by it.
      { agent, projectPath: l.projectPath, ask, history, requestId: l.key, ...(label ? { label } : {}), ...(model ? { model } : {}), ...(effort ? { effort } : {}) },
      mountId,
    )
      .catch(() => ({ error: `${AGENT_NAMES[agent]} couldn't start.` }));
    if ("error" in res) {
      // Nothing was sent: its messages go back to the composer rather than sit in the transcript. A
      // crash during startup already reported itself through the ended event.
      handBack(l, res.error);
      if (livesRef.current[agent]?.key === l.key) {
        setLive(agent, undefined);
        inflightRef.current.delete(agent);
        if (!fanRow) addStatus(res.error, "error"); // a fan-out leg's refusal row says it
      }
      return;
    }
    unacceptedRef.current.delete(userId);
    if (fanRow && attempt) settleFan(fanRow, agent, attempt, "accepted");
    knownSessionsRef.current.add(res.sessionId);
    // Admitted: only now is this the chat's destination (a refused start leaves it as it was).
    if (projectStateRef.current.status === "unset") establishProject(l.projectPath);
    if (persist) void persistPicks(agent, l.projectPath, model, effort);
    const cur = livesRef.current[agent];
    if (cur?.key !== l.key) { window.bean.liveStop(res.sessionId, mountId); return; } // ended while starting
    setLive(agent, { ...cur, sessionId: res.sessionId, queued: [] });
    if (res.handedOver > 0) {
      // The same pure formatter the host framed the opening turn with: the exact lines it sent.
      const sent = buildHandoff(history, ask);
      const row: ChatItem = {
        kind: "status", id: newId(), tone: "info",
        text: `Handed over ${res.handedOver} message${res.handedOver === 1 ? "" : "s"} → ${AGENT_NAMES[agent]}`,
        details: "lines" in sent ? sent.lines : [],
      };
      setItems((prev) => {
        const at = prev.findIndex((it) => it.id === userId);
        return at < 0 ? [...prev, row] : [...prev.slice(0, at + 1), row, ...prev.slice(at + 1)];
      });
    }
    for (const q of cur.queued) await deliver(res.sessionId, agent, q.text, q.rowId);
  };

  // Reopen an ended session of `agent` from its receipt (Continue live, or `@agent` auto-resume #1452).
  // Registered before the await, so sends queue on it; nothing runs until the first one. A refusal
  // says so, hands back what was typed for it, and the next `@agent` starts fresh — never silently.
  // The host's answer is a configured project or its scratch workspace (`scratch`); any other directory
  // (a removed project) is refused, said so. `expect` (auto-resume): the chat's project (chat terms, "" = scratch) the reopened session must have run
  // in — checked on the host's answer, before anything is sent; a mismatch is refused, said so.
  const resumeSession = async (receipt: string, agent: LiveCli, projectPath: string, expect?: string): Promise<boolean> => {
    const l: LiveState = { key: newId(), agent, projectPath, turns: 0, busy: false, queued: [], continuing: true, resumedFrom: receipt, rows: [] };
    setLive(agent, l);
    const res = await window.bean.liveResume(receipt, mountId).catch(() => ({ error: `${AGENT_NAMES[agent]} couldn't start.` }));
    const typed = (): boolean => l.rows.some((id) => unacceptedRef.current.get(id)?.text !== undefined);
    if ("error" in res) {
      if (livesRef.current[agent]?.key === l.key) {
        setLive(agent, undefined);
        rejectedReceiptsRef.current.add(receipt);
        addStatus(`${res.error} ${typed() ? freshStart(agent) : `@${agent} starts a fresh one.`}`, "error");
      }
      handBack(l);
      return false;
    }
    knownSessionsRef.current.add(res.sessionId);
    const cur = livesRef.current[agent];
    if (cur?.key !== l.key) { window.bean.liveStop(res.sessionId, mountId); return true; } // ended while starting
    // Lazy: nothing has spawned yet, so a session from another project is stopped before it runs anything.
    const ran = res.scratch ? "" : known(res.projectPath) ? res.projectPath : undefined;
    const fits = res.agent === agent && ran !== undefined && (expect === undefined || ran === expect);
    if (!fits) {
      window.bean.liveStop(res.sessionId, mountId);
      setLive(agent, undefined);
      rejectedReceiptsRef.current.add(receipt);
      const where = ran === undefined
        ? `${res.projectPath}, which isn't a configured project`
        : `${projectLabel(ran)}, not in this chat's ${projectLabel(expect!)}`;
      // The host reopened another CLI's run than asked (#1512 checks both): never sent to.
      const what = res.agent !== agent ? `That session isn't ${AGENT_NAMES[agent]}'s.` : `${AGENT_NAMES[agent]}'s last session ran in ${where}.`;
      addStatus(`${what} ${typed() ? freshStart(agent) : `@${agent} starts a fresh one.`}`, "error");
      handBack(l);
      return false;
    }
    setLive(agent, { ...cur, sessionId: res.sessionId, projectPath: ran, ...(res.model ? { model: res.model } : {}), queued: [] });
    // Its `started` came before this reply and was dropped, so a linked chat asks again which session Discord steers (#1583).
    if (bindingRef.current) attachBound();
    // The chip follows the project it reopened in; one Bean doesn't know is its scratch.
    establishProject(ran);
    for (const q of cur.queued) await deliver(res.sessionId, agent, q.text, q.rowId);
    return true;
  };
  const freshStart = (agent: LiveCli): string => `Send it again to start a fresh ${AGENT_NAMES[agent]} session.`;
  const projectLabel = (p: string): string => projects.find((x) => x.path === p)?.name ?? (p ? p : "scratch");
  // Messages no agent accepted leave the transcript (no handoff may quote them) and go back to the
  // composer, quote included — by id, not by `pending` (a per-turn CLI reports pickup before it finds a
  // resumed id refused).
  const handBackRows = (ids: readonly string[]): void => {
    const pos = new Map(itemsRef.current.map((it, i) => [it.id, i]));
    const ordered = [...ids].sort((a, b) => (pos.get(a) ?? Infinity) - (pos.get(b) ?? Infinity));
    const back = ordered.flatMap((id) => {
      const draft = unacceptedRef.current.get(id);
      if (!draft) return [];
      unacceptedRef.current.delete(id);
      return [{ id, ...draft }];
    });
    if (!back.length) return;
    talkRef.current.paused = true; // the message that started the round never got there
    const gone = new Set(back.map((b) => b.id));
    itemsRef.current = itemsRef.current.filter((it) => !gone.has(it.id));
    setItems((prev) => prev.filter((it) => !gone.has(it.id)));
    const texts = back.flatMap((b) => (b.text !== undefined ? [b.text] : []));
    const quote = back.find((b) => b.quote)?.quote;
    if (texts.length) refillComposer(texts.join("\n\n"), quote);
  };
  // Drafts handed back in the same tick merge before ChatPanel consumes `refill`.
  const refillComposer = (text: string, quote?: ChatQuote, images?: ImageAttachment[]): void => {
    const prior = pendingRefillRef.current;
    const mergedQuote = prior?.quote ?? quote;
    const mergedImages = [...(prior?.images ?? []), ...(images ?? [])];
    const merged = { text: prior ? `${prior.text}\n\n${text}` : text, ...(mergedImages.length ? { images: mergedImages } : {}), ...(mergedQuote ? { quote: mergedQuote } : {}) };
    pendingRefillRef.current = merged;
    setRefill(merged);
  };
  // A session going away: its unaccepted messages come back, the rest stop waiting.
  const handBack = (l: LiveState, reason = "its session ended"): void => {
    handBackRows(l.rows);
    refuseLegs(l, reason);
    clearPending((_it, agent, key) => agent === l.agent && key === l.key);
  };

  // --- Multi-`@` fan-out (#1512). A leg attaches to a session (its key and, for a fresh start, the
  // start's requestId), then settles: accepted on admission (fresh start), on the send's ack (open
  // session) or on ack + receipt in either order (a reopen); refused when the host says no or its
  // session goes first; unknown when the answer was lost.
  const attachLeg = (rowId: string, agent: LiveCli, l: LiveState, requestId?: string): string | undefined => {
    const leg = fansRef.current.get(rowId)?.legs.get(agent);
    if (!leg) return undefined;
    leg.sessionKey = l.key;
    if (requestId) leg.requestId = requestId;
    const stamp = l.receipt ? { session: l.receipt.sessionId, project: l.projectPath } : undefined;
    setItems((prev) => prev.map((it) => {
      if (it.id !== rowId || it.kind !== "user") return it;
      const waiting: UserItem = { ...it, pending: { ...it.pending, [agent]: l.key } };
      return stamp ? stampLive(waiting, agent, stamp) : waiting;
    }));
    return leg.attempt;
  };
  // Legs riding on `l` that it never accepted: refused, `reason` said on their row.
  const refuseLegs = (l: LiveState, reason: string): void => {
    for (const id of new Set(l.rows)) {
      const leg = fansRef.current.get(id)?.legs.get(l.agent);
      if (leg?.sessionKey === l.key && (leg.phase === "awaiting" || leg.phase === "delivered")) settleFan(id, l.agent, leg.attempt, "refused", reason);
    }
  };
  const settleFan = (rowId: string, agent: LiveCli, attempt: string, phase: DeliveryPhase, reason?: string): void => {
    const fan = fansRef.current.get(rowId);
    const legs = fan && settleLeg(fan.legs, agent, attempt, phase, reason);
    if (!fan || !legs) return; // another attempt's answer, or already settled
    fan.legs = legs;
    if (phase === "delivered") return;
    flushRef.current = true; // the save holds the row's final addressing
    if (phase === "accepted") {
      // A Retry's agent rejoins the row's recipients once it has it.
      const l = livesRef.current[agent];
      const stamp = l?.receipt ? { session: l.receipt.sessionId, project: l.projectPath } : undefined;
      setItems((prev) => prev.map((it) => (it.id !== rowId || it.kind !== "user" || userTargets(it).includes(agent) ? it
        : withTargets(it, [...userTargets(it).filter((a) => fan.bean || isLiveAgent(a)), agent], { agent, ...(stamp ? { stamp } : {}) }))));
      return;
    }
    const name = AGENT_NAMES[agent];
    const unPend = (it: ChatItem): ChatItem => (it.kind === "user" && it.id === rowId ? withoutPending(it, agent) : it);
    if (phase === "unknown") {
      setItems((prev) => [...prev.map(unPend), { kind: "status", id: newId(), tone: "error",
        text: `Delivery unknown — ${name} may not have this message (${(reason ?? "no answer").replace(/\.$/, "")}). Check its reply before sending it again.` }]);
      return;
    }
    const why = reason ?? "no details";
    if (allRefused(legs) && !fan.bean) {
      // Nobody got it: the row leaves the transcript and the draft comes back — once. (Bean's own turn
      // keeps a mixed row, #1513: only the agents' Retry rows.)
      const status: ChatItem = { kind: "status", id: newId(), tone: "error", text: refusalText(agent, why) };
      itemsRef.current = itemsRef.current.filter((it) => it.id !== rowId);
      setItems((prev) => [...prev.flatMap((it): ChatItem[] => it.id === rowId ? []
        : it.kind === "status" && it.deliveryRetry?.rowId === rowId ? [{ ...it, deliveryRetry: undefined }] : [it]), status]);
      if (!refilledRef.current.has(rowId)) {
        refilledRef.current.add(rowId);
        refillComposer(fan.typed, fan.quote, fan.images);
        // Its PDF comes back pinned unless another took its place meanwhile.
        if (fan.pdf && !pdfRef.current) setPdf({ ...fan.pdf, sent: false });
      }
      return;
    }
    // Siblings keep it: this agent leaves its recipients, with a Retry for the rest of this session
    // (its warning about sibling replies is derived live, ChatPanel's retryWarning).
    setItems((prev) => [...prev.map((it) => {
      if (it.id !== rowId || it.kind !== "user") return it;
      const left = withoutPending(it, agent);
      const to = userTargets(left).filter((a) => a !== agent && (fan.bean || isLiveAgent(a)));
      return to.length && to.length < userTargets(left).length ? withTargets(left, to) : left;
    }), { kind: "status", id: newId(), tone: "error", text: refusalText(agent, why), deliveryRetry: { rowId, agent } }]);
  };
  // One leg out: the original ask (with who else has it) to `agent`, over its open session, a reopen
  // or a fresh start — sendToAgent's own routing.
  const launchLeg = (rowId: string, agent: LiveCli): void => {
    const fan = fansRef.current.get(rowId);
    if (fan) sendToAgent(agent, fanFrame(fan.ask, agent, fan.bean ? ["bean", ...fan.agents] : fan.agents), fan.display, fan.typed, fan.quote, rowId);
  };
  // The project a launch from this chat goes to now (an open session's pin, else the chosen one).
  const launchProject = (): string => openLives()[0]?.projectPath ?? projectPathOf(projectStateRef.current);
  // What an agent gets for `text`: the quote ahead of it, then image paths — a fan-out leg only its own
  // words' labels attached for the row's recipients (#1513), anything else every mapped label.
  const agentText = (agent: LiveCli, text: string, quote?: ChatQuote, fanRow?: string): string => {
    const quoted = quote ? agentQuoted(quote, text) : text;
    const fan = fanRow ? fansRef.current.get(fanRow) : undefined;
    return fan ? legText(quoted, fan.own, imageLabelsRef.current, agent, fan.staged) : withImagePaths(quoted, imageLabelsRef.current);
  };
  // A multi-`@` send, pre-flighted (#1512, #1513): one shared row; each live agent sent it at once and,
  // with `@bean`, Bean's own turn on that same row (queued behind a running one). A `/skill` is composed
  // once; Bean's image chips are staged once (Bean keeps the bytes, the agents get labels); a pending
  // PDF goes to Bean as the file and to the agents as its path (a skill's, as part of its parameter).
  // Everything is prepared and measured before anything goes: a failed staging or a too-long final text
  // holds the send, so the composer keeps the draft.
  const fanOut = async (to: AgentId[], ask: string, typed: string, quote?: ChatQuote, images?: ImageAttachment[]): Promise<SendVerdict> => {
    const agents = to.filter(isLiveAgent);
    const bean = to.includes("bean");
    const slash = resolveSlash(ask, agents[0]!, { skills });
    const skill = slash?.kind === "skill" ? skills.find((x) => x.name === slash.name) : undefined;
    const rest = slash?.kind === "skill" ? slash.rest : ask;
    const text = skill ? composePrompt(skill, rest) : ask;
    const display = skill ? `▶ ${skill.name}${rest ? ` — ${rest}` : ""}` : undefined;
    const held = (hint: string): SendVerdict => ({ kind: "held", reason: "blocked", hint });
    const pending = unsentPdf(); // as it was on Enter, before anything is awaited
    let own = rest;
    const staged: number[] = [];
    if (images?.length && !skill) {
      let paths: string[];
      try {
        paths = await Promise.all(images.map(stageImage));
      } catch {
        return held(`Couldn't attach the image${images.length === 1 ? "" : "s"} for ${agents.map((a) => AGENT_NAMES[a]).join(", ")} — nothing was sent.`);
      }
      paths.forEach((path, i) => {
        const img = images[i]!;
        const label = labelImage(path, own, agents[0]!, `data:${img.mimeType};base64,${img.data}`);
        staged.push(Number(/\d+/.exec(label)![0]));
        own = insertDroppedPath(own, label, own.length, own.length).value;
      });
      own = own.trimEnd();
    }
    // Still this chat's to send: it may have been continued or saved away while the images staged.
    if (readOnly() || evictingRef.current) return held("This chat changed while the images were attached — nothing was sent.");
    if (unsentPdf() !== pending) return held("The attached document changed while the images were attached — nothing was sent. Send again to include what's attached now.");
    const withPath = pending?.path ? `${pending.path} ${own}` : own;
    const legAsk = skill ? composePrompt(skill, withPath) : withPath;
    // Measured as each agent will get it, after staging, the quote and the framing.
    const long = agents.map((a) => {
      const framed = fanFrame(legAsk, a, to);
      return legText(quote ? agentQuoted(quote, framed) : framed, own, imageLabelsRef.current, a, staged).length;
    }).find((n) => n > ASK_LIMIT);
    if (long) return held(`That message is too long to send (${long} of ${ASK_LIMIT} characters).`);
    startThread(typed);
    // Agents only: the PDF leaves Bean (its path, said once). With Bean it is Bean's now: pinned as sent, so
    // a later send can't take it while Bean's leg waits — and that leg carries this file as its own.
    if (!bean) takePendingPdf();
    else if (pending) setPdf({ ...pending, sent: true });
    const rowId = newId();
    if (bean) reservedRef.current.add(rowId); // before any leg's acceptance or a save can publish it
    const queued = bean && busyRef.current;
    fansRef.current.set(rowId, {
      agents, bean, ask: legAsk, own, ...(display ? { display } : {}), typed, ...(quote ? { quote } : {}), project: launchProject(),
      staged, ...(images?.length ? { images } : {}), ...(pending && !bean ? { pdf: pending } : {}),
      legs: new Map(agents.map((a) => [a, { attempt: newId(), phase: "awaiting" as const }])),
    });
    const row: ChatItem = {
      kind: "user", id: rowId, text: bean ? text : legAsk, ...(display ? { display } : {}), ...(quote ? { quote } : {}),
      source: skill ? "skill" : "typed", targets: to, at: new Date().toISOString(),
      ...(bean && images?.length && !skill ? { images: images.map((i) => `data:${i.mimeType};base64,${i.data}`) } : {}),
      ...(bean && pending ? { pdf: { name: pending.filename, size: pending.size } } : {}),
      ...(queued ? { beanQueued: true as const } : {}),
    };
    itemsRef.current = [...itemsRef.current, row];
    setItems((prev) => [...prev, row]);
    talkRef.current = newRound(talkRef.current);
    for (const a of agents) launchLeg(rowId, a);
    if (!bean) return SENT;
    const beanImages = images?.length && !skill ? images : undefined;
    if (queued) {
      setTypedQueue([...typedQueueRef.current, { id: rowId, text, ...(beanImages ? { images: beanImages } : {}), ...(quote ? { quote } : {}), coRecipients: agents, ...(pending ? { pdf: pending } : {}) }]);
    } else {
      void sendMessage(text, display, false, beanImages, skill ? "skill" : "typed", undefined, quote, rowId, { coRecipients: agents }, pending);
    }
    return SENT;
  };
  // A refused leg's Retry: rechecked like a send (enabled, not stopping, a destination), then the
  // original ask goes to that agent only, as a new attempt.
  const retryDelivery = (statusId: string): void => {
    const row = itemsRef.current.find((it) => it.id === statusId);
    const target = row?.kind === "status" ? row.deliveryRetry : undefined;
    const fan = target && fansRef.current.get(target.rowId);
    if (!target || !fan || fan.legs.get(target.agent)?.phase !== "refused" || !itemsRef.current.some((it) => it.id === target.rowId)) return;
    const { agent, rowId } = target;
    const name = AGENT_NAMES[agent];
    if (readOnly()) return; // read-only: it lives in Discord now
    const gate = projectGate({
      liveTargets: [agent], openCount: openLives().length, reusingExistingOnly: livesRef.current[agent] !== undefined,
      state: projectStateRef.current, projectsStatus: projectsStatusRef.current, projects: gateProjects(), explicitScratchOverride: scratchOverrideRef.current,
    });
    const blocked = !clis.includes(agent) ? `${name} isn't installed or is turned off in Settings.`
      : !livesRef.current[agent] && resumableReceipt(itemsRef.current, agent, rejectedReceiptsRef.current)?.exiting ? `${name} is still stopping — Retry in a moment.`
      : gate !== "ready" ? `Pick a project for ${name} first (send it a message), then Retry.`
      : launchProject() !== fan.project ? `This chat is in ${projectLabel(launchProject())} now, not ${projectLabel(fan.project)} where that was sent — send it to ${name} again instead.`
      : undefined;
    if (blocked) { addStatus(blocked, "error"); return; }
    fan.legs = new Map(fan.legs).set(agent, { attempt: newId(), phase: "awaiting" });
    setItems((prev) => prev.map((it) => (it.id === statusId && it.kind === "status" ? { ...it, deliveryRetry: undefined } : it)));
    launchLeg(rowId, agent);
  };

  // Typed composer text in agent mode (or a `/skill` composed from it: `display` is its label,
  // `typed` the command as typed, which a refused start or resume hands back). Only this path reaches
  // an agent — loopbacks, Bean-mode skill prompts and Save to notes call sendMessage directly, so
  // they always stay Bean turns. No open session of that CLI: its latest ended one resumes (#1452),
  // else a fresh one starts with the chat handed over.
  // `fanRow` = a fan-out row's leg (#1512): it rides that row, and a refusal is the leg's, not a refill.
  const sendToAgent = (agent: LiveCli, text: string, display?: string, typed = text, quote?: ChatQuote, fanRow?: string): void => {
    const refuse = (msg: string, tone: "info" | "error"): void => {
      const attempt = fanRow ? fansRef.current.get(fanRow)?.legs.get(agent)?.attempt : undefined;
      if (fanRow) { if (attempt) settleFan(fanRow, agent, attempt, "refused", msg); return; }
      addStatus(msg, tone);
      setRefill({ text: typed, ...(quote ? { quote } : {}) });
    };
    // The Discord bot still runs this thread's session (#1588): a message to it steers it there (#1589); other
    // agents wait until it's moved here; Bean turns are unaffected.
    const held = botHeldRef.current;
    if (held) {
      if (agent !== held || fanRow) { refuse(`${botHeldText(held)} — Continue live here first to bring other agents into this chat.`, "info"); return; }
      // Discord echoes it in the thread: only the owner's own typed words go — never a skill body, a note or a quote.
      if (display !== undefined || quote || text !== typed) {
        const why = `${botHeldText(held)} — only plain messages reach it there. Continue live here to send that.`;
        // A generated body (a /skill's prompt, an added note) never refills the composer: only what was typed.
        if (display !== undefined) addStatus(why, "info"); else refuse(why, "info");
        return;
      }
      void window.bean.liveBotSteer(typed, mountId).then(
        (r) => ("error" in r ? refuse(r.error, "error") : pullMain()),
        () => refuse("Couldn't reach the Discord bot — nothing was sent.", "error"),
      );
      return;
    }
    if (!livesRef.current[agent]) {
      const found = resumableReceipt(itemsRef.current, agent, rejectedReceiptsRef.current);
      // Its last session ran in another project than the chat is on now: a fresh one here, said so.
      const here = chatProject(openLives()[0]?.projectPath ?? projectPathOf(projectStateRef.current));
      // A session recorded in a project that's no longer configured never matches scratch ("").
      if (found?.project && !chatProject(found.project) && here === "") {
        rejectedReceiptsRef.current.add(found.sessionId);
        refuse(`${AGENT_NAMES[agent]}'s last session ran in ${found.project}, which isn't configured anymore. ${freshStart(agent)}`, "error");
        return;
      }
      if (found?.project !== undefined && found.project !== here) {
        addStatus(`${AGENT_NAMES[agent]}'s last session here ran in ${projectLabel(found.project)} — starting a fresh one in ${projectLabel(here)}.`, "info");
        void startSession(agent, text, display, true, true, quote, typed, fanRow);
        return;
      }
      if (found?.exiting) {
        refuse(`${AGENT_NAMES[agent]} is still stopping — send that again in a moment.`, "info");
        return;
      }
      // A session with no recorded project (an older chat's) can't be matched to this one: fresh, said so.
      if (found && found.project === undefined && here === "") {
        addStatus(`${AGENT_NAMES[agent]}'s earlier session here isn't tied to a project — starting a fresh one. Continue live on its row reopens it.`, "info");
        void startSession(agent, text, display, true, true, quote, typed, fanRow);
        return;
      }
      if (!found) { void startSession(agent, text, display, true, true, quote, typed, fanRow); return; }
      void resumeSession(found.sessionId, agent, here, here);
    }
    const l = livesRef.current[agent]!;
    const rowId = fanRow ?? newId();
    l.rows.push(rowId);
    if (fanRow) attachLeg(fanRow, agent, l);
    else {
      talkRef.current = newRound(talkRef.current);
      unacceptedRef.current.set(rowId, { text: typed, ...(quote ? { quote } : {}) });
      const live = l.receipt ? { live: { session: l.receipt.sessionId, project: l.projectPath } } : {};
      setItems((prev) => [...prev, { kind: "user", id: rowId, text, ...(display ? { display } : {}), ...(quote ? { quote } : {}), source: "live", pending: { [agent]: l.key }, to: agent, ...live, at: new Date().toISOString() }]);
    }
    const toAgent = agentText(agent, text, quote, fanRow);
    if (l.sessionId) void deliver(l.sessionId, agent, toAgent, rowId);
    else l.queued.push({ text: toAgent, rowId });
  };

  // Commands parse here only — replies, streamed agent text, loopbacks and skill prompts never
  // pass through this path.
  // `quote` rides with a plain send or a chat skill; commands that start no turn drop it.
  // The first send of a chat names its thread (and counts as typed since the load).
  const startThread = (raw: string): void => {
    typedSinceLoadRef.current = true;
    if (!threadRef.current && !unsavableRef.current) {
      threadRef.current = { id: crypto.randomUUID(), title: spinTitleRef.current ?? threadTitle(raw) };
      onActive(threadRef.current.id);
    }
  };
  const onComposerSend = (raw: string, images?: ImageAttachment[], quote?: ChatQuote): SendVerdict | Promise<SendVerdict> => {
    if (restoringRef.current || uncheckedRef.current) return new Promise<void>((go) => { openedRef.current.push(go); }).then(() => composerSendRef.current(raw, images, quote));
    if (readOnly()) return { kind: "held", reason: "blocked" }; // read-only: it lives in Discord now
    if (evictingRef.current) return { kind: "held", reason: "blocked" }; // its final save is running (a live-only send gets past ChatPanel's busy)
    // The project gate (#1511): a send that would launch an agent waits for a seen destination. Same
    // routing the composer's destination strip shows; a bare `@agent` only switches.
    const route = routeOf(raw, modeRef.current);
    // Several recipients (#1512): every one must be able to take it before any is sent — all or nothing.
    if (route.to.length > 1) {
      const live = route.to.filter(isLiveAgent);
      const withBean = route.to.includes("bean");
      // The /skill, resolved once for every target (#1513).
      const slash = live.length ? resolveSlash(route.ask, live[0]!, { skills }) : undefined;
      const skill = slash?.kind === "skill" ? skills.find((x) => x.name === slash.name) : undefined;
      const doc = pdfRef.current;
      const hint = fanBlocker({
        to: route.to, bare: route.bare, enabled: clis, images: !!images?.length,
        skill: slash?.kind === "skill" ? { kind: "skill", name: slash.name, ...(skill?.target ? { target: skill.target } : {}), ...(skill?.browser ? { browser: true } : {}) }
          : slash?.kind === "ambiguous" ? { kind: "ambiguous", slug: slash.slug, names: slash.names }
            : slash?.kind === "unknown" ? { kind: "unknown", slug: slash.slug } : undefined,
        pdfNoPath: withBean && !!doc && !doc.sent && !doc.path,
        exiting: (a) => !livesRef.current[a] && resumableReceipt(itemsRef.current, a, rejectedReceiptsRef.current)?.exiting === true,
        askFor: (a) => {
          const own = slash?.kind === "skill" ? slash.rest : route.ask;
          const framed = fanFrame(skill ? composePrompt(skill, own) : own, a, route.to);
          return legText(quote ? agentQuoted(quote, framed) : framed, own, imageLabelsRef.current, a);
        },
      }) ?? (withBean && skill && busyRef.current ? `${beanNameRef.current} is answering — send that /skill once it's done.` : undefined);
      if (hint) return { kind: "held", reason: "blocked", hint };
    }
    const one = route.mentioned && route.to.length === 1 ? route.to[0]! : undefined;
    if (one !== undefined && one !== "bean" && !clis.includes(one)) {
      addStatus(`${AGENT_NAMES[one]} isn't installed or is turned off in Settings.`, "error");
      return { kind: "held", reason: "blocked" };
    }
    // One agent: the same stopping / length checks, before the addressee switches or a thread exists.
    const single = route.to.length === 1 && !route.bare && isLiveAgent(route.to[0]) ? route.to[0] : undefined;
    if (single) {
      const hint = liveBlocker({
        to: [single],
        exiting: (a) => !livesRef.current[a] && resumableReceipt(itemsRef.current, a, rejectedReceiptsRef.current)?.exiting === true,
        askFor: (a) => composedAsk(a, route.ask, one !== undefined, quote),
      });
      if (hint) return { kind: "held", reason: "blocked", hint };
    }
    const starting = route.bare ? [] : route.to.filter((a): a is LiveCli => isLiveAgent(a) && clis.includes(a));
    const gate = projectGate({
      liveTargets: starting, openCount: openLives().length, reusingExistingOnly: starting.every((a) => livesRef.current[a] !== undefined),
      state: projectStateRef.current, projectsStatus: projectsStatusRef.current, projects: gateProjects(), explicitScratchOverride: scratchOverrideRef.current,
    });
    if (gate !== "ready") {
      // The picker offers the agent's remembered project first, unless the chat already suggests one.
      const st = projectStateRef.current;
      if (st.status === "unset" && st.suggestion === undefined) suggestProject(validProject(projects, picksRef.current[starting[0]!]?.project));
      return { kind: "held", reason: "gate" };
    }
    // Several recipients: one shared row, each agent sent it at once; who you're addressing stays. Its
    // thread starts only once the send is prepared (a held one names nothing).
    if (route.to.length > 1) return fanOut(route.to, route.ask, raw, quote, images);
    startThread(raw);
    // One `@agent` anywhere (#1450, #1512) switches the addressee first; what's left may be a `/skill`.
    if (one !== undefined) {
      const agent = one;
      // `@claude <ask>` carries a pending PDF in the ask (a bare `@claude` or `@claude /skill`: switchMode refills it).
      // Never into a session the Discord bot holds (#1589): its thread would echo the file's local path.
      const pdfPath = isLiveAgent(agent) && agent !== botHeldRef.current && route.ask && !route.ask.startsWith("/") ? takePendingPdf() : undefined;
      const rest = pdfPath ? `${pdfPath} ${route.ask}` : route.ask;
      switchMode(agent);
      // `@claude <ask>` with Bean image chips: stage them into labels instead of dropping them.
      if (isLiveAgent(agent) && images?.length) { void sendWithImages(agent, rest, images, quote); return SENT; }
      if (!rest) return SENT;
      sendTyped(rest, images, quote);
      return SENT;
    }
    sendTyped(raw, images, quote);
    return SENT;
  };
  composerSendRef.current = onComposerSend;
  // What one agent would get for `ask`, as the send path composes it — a /skill's prompt, a pending PDF's
  // path (`mentioned`: only `@agent <ask>` carries it), the quote, image paths — measured before anything moves.
  const composedAsk = (agent: LiveCli, ask: string, mentioned: boolean, quote?: ChatQuote): string => {
    const slash = resolveSlash(ask, agent, { skills });
    const skill = slash?.kind === "skill" ? skills.find((s) => s.name === slash.name) : undefined;
    const doc = pdfRef.current;
    const pdfPath = mentioned && ask && !ask.startsWith("/") && doc && !doc.sent ? doc.path : undefined;
    const text = skill && slash?.kind === "skill" ? composePrompt(skill, slash.rest) : pdfPath ? `${pdfPath} ${ask}` : ask;
    return withImagePaths(quote ? agentQuoted(quote, text) : text, imageLabelsRef.current);
  };
  // The inline picker's Use Scratch on a failed catalog: this chat's launches go to scratch.
  const useScratch = (): boolean => {
    if (openLives().length > 0) return false;
    scratchOverrideRef.current = true;
    establishProject("");
    return true;
  };

  // A composer submission for the current addressee: a `/skill`, else plain text.
  const sendTyped = (text: string, images?: ImageAttachment[], quote?: ChatQuote): void => {
    const slash = resolveSlash(text, modeRef.current, { skills });
    if (slash?.kind === "ambiguous" || slash?.kind === "unknown") {
      addStatus(slash.kind === "unknown"
        ? `No skill "${slash.slug}" — check the / menu.`
        : `/${slash.slug} matches more than one skill: ${slash.names.map((n) => `"${n}"`).join(", ")} — rename one in Skills.`, "error");
      return;
    }
    if (slash?.kind === "skill") {
      const skill = skills.find((s) => s.name === slash.name)!;
      const label = `▶ ${skill.name}${slash.rest ? ` — ${slash.rest}` : ""}`;
      const live = modeRef.current;
      if (isLiveAgent(live)) {
        // Agent mode: any skill (chat or terminal target) runs in the live session — no card. Its
        // images are `[Image #N]` labels in the text (the composer stages them).
        if (skill.browser && live === "opencode") { addStatus(`"${skill.name}" needs the browser; opencode can't — switch to Claude Code or Codex.`, "error"); return; }
        sendToAgent(live, composePrompt(skill, slash.rest), label, text, quote);
        return;
      }
      if (skill.target !== "chat") {
        if (images?.length) { addStatus(`"${skill.name}" runs as a background agent — it takes text only.`, "error"); return; }
        runTerminalSkill(skill, slash.rest);
        return;
      }
      void sendMessage(composePrompt(skill, slash.rest), label, false, images, "skill", undefined, quote, undefined, undefined, unsentPdf());
      return;
    }
    const agent = modeRef.current;
    if (isLiveAgent(agent)) sendToAgent(agent, text, undefined, text, quote);
    // Bean is answering (#1435): it waits its turn, like a message to a busy agent.
    else if (busyRef.current) {
      const pdf = unsentPdf();
      setTypedQueue([...typedQueueRef.current, { id: newId(), text: text.trim(), ...(images ? { images } : {}), ...(quote ? { quote } : {}), ...(pdf ? { pdf } : {}) }]);
      if (pdf) setPdf({ ...pdf, sent: true }); // that message's now: a later send doesn't take it
    } else void sendMessage(text, undefined, false, images, "typed", undefined, quote, undefined, undefined, unsentPdf());
    // The draft that blocked a "Not sent" message is out (sent or queued): the composer has room now.
    if (!isLiveAgent(agent) && typedQueueRef.current.some((m) => m.unsent)) returnQueued(true, true);
  };

  // A note body for an agent: up to MAX_IMAGES_PER_MESSAGE of its images fetched, staged and
  // swapped for labels; the rest keep their refs, with one status line each for failed and over-cap.
  // `warn` posts them, called only once the note is really going to that agent.
  const noteForAgent = async (agent: LiveCli, note: LinkedNote, ask: string): Promise<{ data: string; warn: () => void }> => {
    const { text, failed, over } = await labelNoteImages(note.body, MAX_IMAGES_PER_MESSAGE, async (id) => {
      const img = dataUrlToAttachment((await window.bean.noteImage(id).catch(() => undefined)) ?? "");
      const path = img && await stageImage(img).catch(() => undefined);
      return path && labelImage(path, `${ask}\n${note.body}`, agent);
    });
    const s = (n: number): string => (n === 1 ? "" : "s");
    return {
      data: linkedNoteData({ ...note, body: text }),
      warn: () => {
        if (failed) addStatus(`${failed} image${s(failed)} in this note couldn't be attached for ${AGENT_NAMES[agent]}.`, "error");
        if (over) addStatus(`${over} more image${s(over)} in this note ${over === 1 ? "wasn't" : "weren't"} handed to ${AGENT_NAMES[agent]}.`, "info");
      },
    };
  };

  // Bean's pending image chips, carried into an agent: each is staged and appended as a label. No
  // ask yet (a bare `@claude`) = the labels go back to the composer for one.
  const sendWithImages = async (agent: LiveCli, rest: string, images: ImageAttachment[], quote?: ChatQuote): Promise<void> => {
    // #1589: images would go into the Discord thread as local paths — not to a session the bot holds.
    if (agent === botHeldRef.current) {
      addStatus(`${botHeldText(agent)} — only plain messages reach it there. Continue live here to send images.`, "info");
      if (rest) setRefill({ text: rest });
      return;
    }
    let paths: string[];
    try {
      paths = await Promise.all(images.map(stageImage));
    } catch {
      addStatus(`Couldn't attach the image for ${AGENT_NAMES[agent]} — attach it again.`, "error");
      if (rest) setRefill({ text: rest });
      return;
    }
    let text = rest;
    paths.forEach((path, i) => {
      const img = images[i]!;
      text = insertDroppedPath(text, labelImage(path, text, agent, `data:${img.mimeType};base64,${img.data}`), text.length, text.length).value;
    });
    if (!rest) { setRefill({ text }); return; }
    const typed = text.trimEnd();
    sendToAgent(agent, typed, undefined, typed, quote);
  };

  // Start on Bean's hand-off offer: the same handoff as `@claude <ask>` (startSession), with the
  // model's instruction as the ask line. Claimed once — a double click can't start two sessions.
  const startOffer = (id: string): void => {
    const item = itemsRef.current.find((it): it is Extract<ChatItem, { kind: "offer" }> => it.kind === "offer" && it.id === id);
    const agent = offerAgent(clis);
    if (!item || item.state !== "pending" || !agent || offersClaimedRef.current.has(id)) return;
    offersClaimedRef.current.add(id);
    setItems((prev) => prev.map((it) => (it.id === id && it.kind === "offer" ? { ...it, state: "started" as const } : it)));
    // Scratch is "" in the window's project state (main maps it back); core sends its real path.
    // The card showed this same launch, resolved before anything ends: open sessions = their pinned
    // project. An offer start isn't remembered.
    const launch = offerLaunch(item.offer.projectPath, agent, picksRef.current, projects, runModels);
    const projectPath = openLives()[0]?.projectPath ?? launch.projectPath;
    endSession(agent, AGENT_NAMES[agent]); // an older offer's Start replaces that agent's session; siblings stay
    setMode(agent);
    // The card showed this project and you confirmed it: an explicit pick.
    establishProject(projectPath);
    setAgentModel(launch.model ?? "");
    setAgentEffort(launch.effort);
    void startSession(agent, item.offer.instruction);
  };

  // Continue live on a finished delegate card or an ended live session's row: only the receipt's
  // session id goes to main, which reads the CLI and project from the recorded run. No handoff — the
  // agent has its context, and its first send carries what it missed. The button is hidden while that
  // CLI has a session, which resumeSession registers before its await, so a double click starts one.
  // #1589: Continue live here (the bot still holds it) or Continue live (it ended there): its receipt row's resume —
  // the host moves a bot-held session here first.
  const continueBot = (): void => {
    const agent = botHeldRef.current ?? botEnded;
    if (!agent) return;
    const row = itemsRef.current.findLast((it) => (it.kind === "status" && !it.exiting && it.receipt?.agent === agent) || (it.kind === "delegate" && it.receipt?.agent === agent));
    if (row) continueLive(row.id);
    else addStatus(`There's no ${AGENT_NAMES[agent]} session of record in this chat to continue.`, "error");
  };
  // #1589: Stop / Esc Esc on the session the bot holds — `stop` in its thread, as typed there.
  const stopBotHeld = (): void => {
    void window.bean.liveBotSteer("stop", mountId).then(
      (r) => { if ("error" in r) addStatus(r.error, "error"); else pullMain(); },
      () => addStatus("Couldn't reach the Discord bot — the session wasn't stopped.", "error"),
    );
  };
  const continueLive = (id: string): void => {
    const item = itemsRef.current.find((it) => it.id === id);
    const receipt = item?.kind === "delegate" ? item.receipt : item?.kind === "status" && !item.exiting ? item.receipt : undefined;
    const sessionId = receipt?.sessionId;
    const agent = receipt?.agent;
    if (!sessionId || !agent || livesRef.current[agent] || readOnly()) return; // read-only once continued
    // A session the Discord bot holds (#1589) moves here first: the host asks the bot to release it.
    // A placeholder until main answers with the recorded project.
    const projectPath = item?.kind === "delegate" ? item.proposal.projectPath : projectPathOf(projectStateRef.current);
    const prevMode = modeRef.current;
    setMode(agent);
    // A refused button press leaves you with whoever you were talking to.
    void resumeSession(sessionId, agent, projectPath).then((ok) => { if (!ok && modeRef.current === agent) setMode(prevMode); });
  };

  // Stop / Esc Esc: end that agent's running turn, keep the session. Main drops it if that
  // turn already ended (our `turns` is behind), and a false answer clears Stopping at once.
  const interruptTurn = async (agent: LiveCli): Promise<void> => {
    const l = livesRef.current[agent];
    if (!l?.sessionId || !l.busy || l.stopping) return;
    talkRef.current.paused = true;
    setLive(l.agent, { ...l, stopping: true });
    const ok = await window.bean.liveInterrupt(l.sessionId, mountId, l.turns).catch(() => false);
    const cur = livesRef.current[l.agent];
    if (!ok && cur?.key === l.key && cur.stopping) setLive(l.agent, { ...cur, stopping: false });
  };

  // Stop / Esc Esc for Bean's own turn: main aborts it only if this turn is still the one running;
  // its chat() then resolves `stopped` (sendMessage renders the row).
  const stopBeanTurn = (): void => {
    const t = beanTurnRef.current;
    if (!t || t.stopping) return;
    setBeanTurn({ ...t, stopping: true });
    window.bean.chatStop(mountId, t.id);
  };

  const dismissOffer = (id: string): void => {
    setItems((prev) => prev.map((it) => (it.id === id && it.kind === "offer" && it.state === "pending" ? { ...it, state: "dismissed" as const } : it)));
  };

  // A linked chat's agent sessions outlive its window (#1582), and a chat taken over from another device brings
  // its own: this mount takes back the ones still open on the host, so their pill shows again (what a linked
  // chat's said while no window held them isn't replayed). `unsure` = starts from the other device whose answer never
  // got there: the host has their session, or they're over.
  const attachBound = (unsure = new Set<string>()): void => {
    if (goneRef.current || caps.support("liveBoundAttach") === "no") return;
    window.bean.liveBoundAttach(mountId).then((r) => {
      if (goneRef.current) return;
      setThreadAgent(r?.threadAgent?.sessionId);
      for (const x of r?.sessions ?? []) {
        knownSessionsRef.current.add(x.sessionId);
        const cur = livesRef.current[x.cli];
        if (cur?.sessionId === x.sessionId) { setLive(x.cli, { ...cur, busy: x.busy, turns: x.turns }); continue; }
        if (cur && (cur.sessionId || !unsure.has(cur.key))) continue; // this chat opened its own meanwhile
        const path = x.scratch ? "" : x.projectPath;
        setLive(x.cli, { key: cur?.key ?? newId(), agent: x.cli, projectPath: path, sessionId: x.sessionId, turns: x.turns, busy: x.busy, queued: [], rows: [], ...(x.receipt ? { receipt: x.receipt } : {}) });
        establishProject(path);
      }
      for (const l of openLives()) if (!l.sessionId && unsure.has(l.key)) { handBack(l); setLive(l.agent, undefined); }
    }, () => {});
  };

  // Steer from Discord (#1583): this linked chat's `agent` session becomes the one Discord steers.
  const steerFromDiscord = (agent: LiveCli): void => {
    const b = bindingRef.current;
    const sessionId = livesRef.current[agent]?.sessionId;
    if (!b || !sessionId) return;
    window.bean.liveBoundSelect(sessionId, b.generation, mountId).then((r) => {
      if (!goneRef.current && bindingRef.current === b && "threadAgent" in r) setThreadAgent(r.threadAgent.sessionId);
    }, () => {});
  };

  const onLiveEvent = (e: LiveEvent): void => {
    if (e.type !== "output" && e.type !== "text") readWorkRef.current();
    const agent = e.agent;
    const l = livesRef.current[agent];
    // A fresh start claims only its own `started` (requestId = its key), never an older same-agent one
    // (a remote core's replay). A Continue live binds only from its own liveResume reply (sends queue
    // until then): its `started` carries no requestId to tell it from an older resume's.
    if (e.type === "started" && l && !l.sessionId && !l.continuing && e.requestId === l.key) {
      knownSessionsRef.current.add(e.sessionId);
      setLive(agent, { ...l, sessionId: e.sessionId });
    }
    // A plan's agent step (#1456): the host opened this session for the plan (no request of ours) — adopt
    // it, so its turns stream here and an @agent message goes to it (which pauses the plan).
    if (e.type === "started" && !l && e.requestId === undefined && planAgentRef.current === agent) {
      knownSessionsRef.current.add(e.sessionId);
      // Only host-confirmed scratch becomes ""; any real project path stays intact even before the
      // renderer's project list catches up (or if refreshing the list fails).
      const path = e.scratch ? "" : e.projectPath;
      setLive(agent, { key: newId(), agent, projectPath: path, sessionId: e.sessionId, turns: 0, busy: true, queued: [], rows: [] });
      establishProject(path);
      if (path && !projects.some((x) => x.path === path)) {
        loadProjectsCatalog();
      }
    }
    // Started from the linked Discord thread (#1586): no request of ours — attaching adopts it ("on this Mac").
    if (e.type === "started" && e.requestId === undefined && bindingRef.current && !knownSessionsRef.current.has(e.sessionId)) {
      attachBound();
      return;
    }
    if (!knownSessionsRef.current.has(e.sessionId)) return;
    // A session opening or closing in a linked chat can change which one Discord steers (#1583): ask again.
    if (bindingRef.current && (e.type === "started" || e.type === "ended")) attachBound();
    // A Continue live opens lazily — nothing runs until the first send (deliver opens the bubble).
    if (e.type === "started" && livesRef.current[agent]?.continuing) return;
    // This CLI's current session, if the event is its own (a late one from an ended session only closes bubbles).
    const cur = livesRef.current[agent]?.sessionId === e.sessionId ? livesRef.current[agent] : undefined;
    // Pickup: only the current session's rows clear (a late event from an ended one has no rows left).
    if (e.type === "consumed") {
      if (!cur) return;
      // The sends it picked up — their catch-up belongs to the turn now running.
      const took = batches(agent).filter((x) => !x.consumed).slice(0, e.count);
      for (const b of took) b.consumed = true;
      const rows = e.count - took.filter((b) => b.rowless).length;
      setItems((prev) => consumeLive(prev, e.sessionId, cur.key, agent, rows, newId()));
      return;
    }
    if (e.type === "turn" || e.type === "ended") flushRef.current = true;
    if (e.type === "turn" && hiddenRef.current) onUnread();
    // Only a completed turn moves the agent's cursor (#1452), by what that turn picked up: an
    // interrupted or failed one drops those (they go again with the next send), sends still waiting
    // stay for their own turn, and the session's end drops everything.
    let handed: string[] = [];
    if (cur && e.type === "turn") {
      const list = batches(agent);
      handed = list.filter((b) => b.consumed).flatMap((b) => b.ids);
      inflightRef.current.set(agent, list.filter((b) => !b.consumed));
    }
    if (cur && e.type === "ended") inflightRef.current.delete(agent);
    const ok = e.type === "turn" && !e.failed && !e.interrupted && cur !== undefined;
    const cli = cur && cliSession(cur);
    if (cur && e.type === "turn") talkRef.current = turnEnded(talkRef.current, agent, ok ? e.result : "");
    if (cur && e.type === "ended" && e.reason !== "ended") talkRef.current.paused = true; // an idle timeout isn't a stop
    setItems((prev) => {
      const next = applyLiveEvent(prev, e, newId);
      return ok ? commitTurn(next, e.sessionId, agent, handed, cli) : next;
    });
    // The paths are on the reply already (a save keeps them as links); thumbnails fill in as each
    // loads, matched by that same array so a later turn's reply never gets them.
    const paths = e.type === "turn" ? e.images : undefined;
    if (paths?.length) {
      void loadAgentImages(paths, mountId, (img) => setItems((prev) => prev.map((it) =>
        it.kind === "reply" && it.agentImages === paths ? { ...it, images: [...(it.images ?? []), img] } : it)));
    }
    if (!cur) return;
    if (e.type === "turn") setLive(agent, { ...cur, turns: cur.turns + 1, busy: false, stopping: false });
    // A queued follow-up starts right after the last turn's end: turn-start (or its first output) says so.
    if ((e.type === "turn-start" || e.type === "output" || e.type === "text") && !cur.busy) setLive(agent, { ...cur, busy: true });
    if (e.type === "session") {
      setLive(agent, { ...cur, receipt: e.receipt });
      // Confirmed: its messages record the session (and project) now, saved with the thread — a reload
      // reopens it whether or not a turn completed.
      const stamp = { session: e.receipt.sessionId, project: cur.projectPath };
      const rows = new Set(cur.rows);
      // A reopen is confirmed: accept only sends whose own liveSend already succeeded; unresolved follow-ups wait on theirs.
      for (const id of cur.rows) if (unacceptedRef.current.get(id)?.delivered) unacceptedRef.current.delete(id);
      setItems((prev) => prev.map((it) => (it.kind !== "user" || !rows.has(it.id) ? it : stampLive(it, agent, stamp))));
      // A reopen's fan-out legs: acked already = accepted now (an ack after this accepts on its own).
      for (const id of new Set(cur.rows)) {
        const leg = fansRef.current.get(id)?.legs.get(agent);
        if (leg?.sessionKey === cur.key && leg.phase === "delivered") settleFan(id, agent, leg.attempt, "accepted");
      }
      flushRef.current = true;
    }
    if (e.type !== "ended") return;
    // An idle timeout or a crash never changes who you're talking to (#1452).
    setLive(agent, undefined);
    // A resume that never opened (the host refused its id, RESUME_REJECTED): what was typed for it got
    // no answer — say so, take it out of the transcript and hand it back; the next send starts fresh.
    const neverOpened = e.reason === "failed" && cur.continuing === true && !cur.receipt;
    handBack(cur, e.error ?? (e.reason === "failed" ? "it stopped unexpectedly" : "its session ended"));
    const name = AGENT_NAMES[agent];
    // The child has exited: the receipt's Continue live is ready at once.
    const receipt = cur.receipt ? { receipt: cur.receipt } : {};
    // `key` (#1583): a linked chat's host logged this end too — a pulled copy is deduped against it.
    const row = (text: string, tone: "info" | "error"): void => setItems((prev) => [...prev, { kind: "status", id: newId(), text, tone, ...receipt, ...(e.key ? { turnKey: e.key } : {}) }]);
    if (neverOpened && cur.resumedFrom) rejectedReceiptsRef.current.add(cur.resumedFrom);
    if (neverOpened) row(`${e.error ?? `${name} couldn't reopen that session.`} ${freshStart(agent)}`, "error");
    else if (e.reason === "failed") row(`${name} stopped unexpectedly: ${e.error ?? "no details"}.`, "error");
    else if (e.reason === "ended") row(`${name} session ended (idle for 30 min, or it exited). @${agent} ${cur.receipt ? "picks it up again" : "starts a fresh one with this chat"}.`, "info");
    else if (e.by === "discord") row(`${name} session — Stopped from Discord.`, "info"); // #1585: `stop` in the linked thread
  };

  // Only a `target: chat` run confirms; ProposalCard keeps any other (restored) one inert.
  const confirmProposal = (id: string, editedPrompt: string, run: RouteSuggestion): void => {
    if (run.target !== "chat") return;
    setItems((prev) => [
      ...prev.map((it) => (it.id === id && it.kind === "proposal" ? { ...it, state: "confirmed" as const } : it)),
      { kind: "status", id: newId(), text: "Running here…", tone: "done" },
    ]);
    void sendMessage(editedPrompt, `▶ ${run.skillName}`, false, undefined, "skill");
  };

  const cancelProposal = (id: string): void => {
    setItems((prev) => prev.map((it) => (it.id === id && it.kind === "proposal" ? { ...it, state: "cancelled" } : it)));
  };

  // Interactive plans (#1456): the host runs a confirmed plan; its state pushes update the card in place.
  // One plan per chat, and only this chat starts one: a push for a plan no card knows yet is the start in
  // flight (it beats planStart's reply) or one whose reply a remote reconnect lost (`lostStartsRef`).
  const lostStartsRef = useRef(new Set<string>());
  // The agent the plan is dispatching to now: its fresh session's `started` is adopted (onLiveEvent).
  const planAgentRef = useRef<LiveCli | undefined>(undefined);
  const planKeysRef = useRef(new Map<string, string>());
  const planCard = (pred: (it: PlanItem) => boolean): PlanItem | undefined =>
    itemsRef.current.find((it): it is PlanItem => it.kind === "plan" && pred(it));
  const patchItems = (patch: (xs: ChatItem[]) => ChatItem[]): void => {
    itemsRef.current = patch(itemsRef.current);
    setItems(patch);
  };
  const patchPlan = (id: string, fn: (it: PlanItem) => PlanItem): void =>
    patchItems((xs) => xs.map((it) => (it.kind === "plan" && it.id === id ? fn(it) : it)));
  function applyPlanState(e: PlanStateEvent): void {
    let card = planCardFor(itemsRef.current, e);
    if (!card) {
      if (e.replaces !== undefined) return; // continues a plan no card holds any more: not the start in flight
      const starting = itemsRef.current.findLast((it): it is PlanItem => it.kind === "plan" && it.planId === undefined
        && (it.state === "starting" || lostStartsRef.current.has(it.id)));
      if (!starting) return;
      lostStartsRef.current.delete(starting.id);
      card = starting;
    }
    if (card.planId !== e.planId) { const { id } = card; patchItems((xs) => adoptPlan(xs, id, e.planId)); }
    const { mountId: _m, planId: _p, command: _c, ...run } = e;
    const { rows, key } = planRows(withReassigned(card, e), e, planKeysRef.current.get(e.planId), beanNameRef.current);
    if (key !== undefined) planKeysRef.current.set(e.planId, key);
    planAgentRef.current = e.state === "running" && e.active?.kind === "delegate" ? e.active.agent : undefined;
    patchPlan(card.id, (it) => ({ ...withReassigned(it, e), run }));
    if (rows.length) setItems((prev) => [...prev, ...rows]);
    readWorkRef.current();
    flushRef.current = true;
    if (hiddenRef.current && e.state !== "running") onUnread();
  }
  const startPlan = async (id: string): Promise<void> => {
    const card = planCard((it) => it.id === id);
    if (!card || card.state !== "pending" || readOnly()) return;
    patchPlan(id, ({ error: _e, ...it }) => ({ ...it, state: "starting" }));
    let lost = false;
    const r = await window.bean.planStart(card.plan, mountId).catch((err: unknown) => { lost = true; return { error: ipcError(err) }; });
    // Already adopted from its first push: nothing more to do.
    if (planCard((it) => it.id === id)?.planId !== undefined) return;
    if ("error" in r) {
      // No answer (a remote drop) may still have started it: its replayed push claims this card.
      if (lost) lostStartsRef.current.add(id);
      patchPlan(id, (it) => ({ ...it, state: "pending", error: lost ? `${r.error} — if it started, this card picks it up when the core is back.` : r.error }));
      return;
    }
    patchItems((xs) => adoptPlan(xs, id, r.planId));
  };
  /** An interrupted plan goes on as a new card (#1793), confirmed like any plan. */
  const continuePlan = (id: string): void => {
    const card = planCard((it) => it.id === id);
    const again = card && planAgain(card, itemsRef.current, planProgress);
    if (!again || readOnly()) return;
    patchItems((xs) => [
      ...xs.map((it) => (it.kind === "plan" && it.state === "pending" ? { ...it, state: "expired" as const } : it)),
      { kind: "plan", id: newId(), plan: again.plan, state: "pending", ...(again.note ? { note: again.note } : {}) },
    ]);
    flushRef.current = true;
  };
  const cancelPlan = (id: string): void => patchPlan(id, (it) => (it.state === "pending" ? { ...it, state: "cancelled" } : it));
  const controlPlan = async (id: string, action: PlanControl): Promise<void> => {
    const card = planCard((it) => it.id === id);
    if (!card?.planId) return;
    const at = card.run?.stepIndex;
    // An approval names the checkpoint it was pressed on; every control the state the user saw.
    const stepId = action === "approve" && at != null ? card.plan.steps[at]?.id ?? "" : "";
    const r = await window.bean.planControl(card.planId, action, card.run?.generation ?? 0, stepId, mountId).catch((err: unknown) => ({ error: ipcError(err) }));
    planAnswered(card, r, action === "status");
  };
  const reassignPlan = async (id: string, stepId: string, cli: LiveCli): Promise<void> => {
    const card = planCard((it) => it.id === id);
    if (!card?.planId) return;
    planAnswered(card, await window.bean.planReassign(card.planId, stepId, cli, card.run?.generation ?? 0, mountId).catch((err: unknown) => ({ error: ipcError(err) })));
  };
  /** The core's answer to a control pressed on `card`; `quiet` = nobody pressed anything (a reattach's status). */
  const planAnswered = (card: PlanItem, r: PlanAnswer, quiet = false): void => {
    if (!("error" in r)) return;
    // The core holds no grant for it (restarted, or the chat was released there): the card is over.
    if ("gone" in r && r.gone) {
      // An ended plan keeps its outcome (only its controls go); one still on reads interrupted.
      patchPlan(card.id, ({ planId, ...rest }) => {
        const it = { ...rest, ...(planId !== undefined ? { ranAs: planId } : {}) };
        return planEnded(it) ? it : {
          ...it, error: r.error, ...(it.run ? { run: { ...it.run, state: "interrupted" as const, active: undefined } } : { state: "expired" as const }),
        };
      });
      readWorkRef.current();
      if (planEnded(card) && !quiet) addStatus(r.error, "error");
      return;
    }
    if (!quiet) addStatus(r.error, "error");
  };
  const graduatePlan = async (id: string, name: string): Promise<string | undefined> => {
    const card = planCard((it) => it.id === id);
    if (!card?.planId) return "This plan isn't this chat's anymore.";
    const r = await window.bean.planGraduate(card.planId, name, mountId).catch((err: unknown) => ({ error: ipcError(err) }));
    if ("error" in r) return r.error;
    patchPlan(id, (it) => ({ ...it, sprout: name }));
    return undefined;
  };

  const startDelegate = async (id: string, projectPath: string, prompt: string, instruction: string, model?: string, skillName?: string, cli?: CliName, effort?: string): Promise<void> => {
    if (pendingDelegateStartsRef.current.has(id)) return;
    const start = window.bean.delegateStart({ projectPath, prompt, instruction, model, ...(effort ? { effort } : {}), skillName, cli }, mountId);
    // A delegate never moves the chat's live destination: at most it suggests its project to an unset chat
    // (core's absolute scratch path is "" in chat terms).
    if (openLives().length === 0) suggestProject(chatProject(projectPath));
    pendingDelegateStartsRef.current.set(id, start);
    setItems((prev) => markDelegateStarting(prev, id));
    try {
      const taskId = await start;
      delegateTaskIdsRef.current.set(id, taskId);
      const buffered = pendingDelegateEventsRef.current.get(taskId) ?? [];
      pendingDelegateEventsRef.current.delete(taskId);
      const result = attachDelegateTaskId(itemsRef.current, id, taskId, prompt, buffered);
      for (const e of buffered) noteGrant(result.items, e);
      setItems(result.items);
      for (const loopback of result.loopbacks) void sendRef.current(loopback.text, loopback.display, true, undefined, loopback.source, loopback.settledTask);
    } catch (err) {
      // Refused, or (remote core) the connection dropped before the core confirmed it: the card says so
      // instead of sitting on "Starting…".
      const error = err instanceof Error ? err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, "") : String(err);
      setItems((prev) => prev.map((it) => (it.kind === "delegate" && it.id === id && it.state === "starting" ? { ...it, state: "failed" as const, error } : it)));
    } finally {
      pendingDelegateStartsRef.current.delete(id);
    }
  };

  const confirmDelegate = async (id: string, editedPrompt: string, choice: { projectPath: string; model?: string; effort?: string; cli?: CliName }): Promise<void> => {
    const item = itemsRef.current.find(
      (it): it is Extract<ChatItem, { kind: "delegate" }> => it.kind === "delegate" && it.id === id,
    );
    if (!item || (item.state !== "pending" && item.state !== "starting")) return;
    const { projectPath, model, effort, cli } = choice;
    const { skillName } = item.proposal;
    if (skillName && model) {
      window.bean.setModelMemory(skillName, model).catch((err: unknown) => console.error("couldn't remember the model:", err));
      setLastUsedModels((prev) => ({ ...prev, [skillName]: model }));
    }
    if (skillName && effort) {
      window.bean.setModelMemory(`effort:${skillName}`, effort).catch((err: unknown) => console.error("couldn't remember the effort:", err));
      setLastUsedEfforts((prev) => ({ ...prev, [skillName]: effort }));
    }
    // The card shows (and a restore keeps) what the run committed to. itemsRef too: the
    // start's task-id attach reads it after its await, possibly before the next render.
    const commit = (items: ChatItem[]): ChatItem[] => commitDelegateStart(items, id, editedPrompt, choice);
    itemsRef.current = commit(itemsRef.current);
    setItems(commit);
    return startDelegate(id, projectPath, editedPrompt, item.proposal.instruction, model, skillName, cli, effort);
  };

  const runDelegateAgain = (id: string): void => {
    if (readOnly() || runAgainCardId(itemsRef.current, busyRef.current) !== id) return;
    const newCardId = newId();
    // No converse() turn here, so the card gets the neutral lead-in a bare proposal gets (#978).
    const lead: ChatItem = { kind: "reply", id: newId(), text: CARD_LEAD, at: new Date().toISOString() };
    itemsRef.current = runAgainItems(itemsRef.current, id, newCardId, lead);
    setItems(itemsRef.current);
    setAutoFocusDelegateId(newCardId);
  };

  // A failed turn's error row (#1422): Try again drops the failed turn and its row and resends the same
  // words, images and quote as a fresh turn; Edit & resend only puts them back in the composer.
  const retryFailedTurn = (rowId: string): void => {
    const hit = retryRow(itemsRef.current);
    if (busyRef.current || readOnly() || hit?.row.id !== rowId) return;
    const { row, turn } = hit;
    const images = turn.images?.flatMap((u) => dataUrlToAttachment(u) ?? []);
    const shared = coAgents(turn);
    if (row.retry.edit) {
      // The composer's own images and reply stay: a refill that can't fit beside them says so instead.
      if (stagedRef.current + (images?.length ?? 0) > MAX_IMAGES_PER_MESSAGE || (turn.quote && quoteRef.current)) {
        addStatus("Send or clear the draft's images and reply first, then Edit & resend.", "info");
        return;
      }
      // A shared row (#1513): resent to Bean only — `@bean` leads, the agents it named become plain words.
      // Merged into a draft of yours it could reach someone else again: that draft goes first.
      if (shared && composerRef.current?.value.trim()) {
        addStatus("Send or clear your draft first, then Edit & resend.", "info");
        return;
      }
      setRefill({ text: resendText(turn), images, quote: turn.quote });
      return;
    }
    // The document the failed turn read (first attached there or earlier) was unpinned: the same file dropped again goes along.
    const dropped = unsentPdf();
    const again = dropped && dropped.filename === (row.retry.doc ?? turn.pdf?.name) ? dropped : undefined;
    if (shared) {
      // Its agents have it: the row stays, only Bean's turn runs again on it.
      itemsRef.current = itemsRef.current.filter((it) => it.id !== row.id);
      setItems(itemsRef.current);
      reservedRef.current.add(turn.id);
      void sendMessage(turn.text, turn.display, false, images?.length ? images : undefined, turn.source, undefined, turn.quote, turn.id, { coRecipients: shared }, again);
      return;
    }
    itemsRef.current = itemsRef.current.filter((it) => it.id !== row.id && it.id !== turn.id);
    setItems(itemsRef.current);
    void sendMessage(turn.text, turn.display, false, images?.length ? images : undefined, turn.source, undefined, turn.quote, undefined, undefined, again);
  };

  // `/` terminal skill: adds a pending delegate card at the destination its menu caption named; the
  // card's Start (a second Enter — it takes focus) runs it, after the user may change project/model.
  // Browser access is main's call from skillName alone (delegate-tasks.ts), never this text.
  const runTerminalSkill = (skill: Skill, rest: string): void => {
    const dest = terminalDestination(skill.name, { projects, clis, models: runModels, delegateCli, lastUsedModels });
    const id = newId();
    const prompt = composePrompt(skill, rest);
    const instruction = `${skill.name}${rest ? ` — ${rest}` : ""}`;
    const proposal = { projectPath: dest.projectPath, instruction, skillName: skill.name, composedPrompt: prompt };
    // No converse() turn here, so the card gets the neutral lead-in a bare proposal gets (#978).
    const lead: ChatItem = { kind: "reply", id: newId(), text: CARD_LEAD, at: new Date().toISOString() };
    setItems((prev) => addDelegateProposal([...prev, lead], proposal, id));
    setAutoFocusDelegateId(id);
  };

  const dismissDelegate = (id: string): void => {
    endGrant(); // Dismiss closes the task: the next follow-up gets a card again
    setItems((prev) => prev.map((it) => (it.id === id && it.kind === "delegate" ? { ...it, state: "dismissed" as const } : it)));
  };

  const cancelDelegateTask = (id: string): void => {
    const item = itemsRef.current.find(
      (it): it is Extract<ChatItem, { kind: "delegate" }> => it.kind === "delegate" && it.id === id,
    );
    const taskId = item?.taskId ?? delegateTaskIdsRef.current.get(id);
    if (taskId) window.bean.delegateCancel(taskId);
  };

  // A confirm card's tap (#1540): "saving" holds it to one tap; a refusal puts it back to pending; a connection
  // lost after the call went out may have saved, so the card settles "unknown" and is never offered again.
  // itemsRef too, at once: a second tap before the next render must already see the first.
  const setCard = (kind: "note" | "skill" | "send" | "routine" | "sprout" | "coordination", id: string, state: "pending" | "saving" | "sending" | "running" | "dismissed" | "unknown"): void => {
    const patch = (xs: ChatItem[]): ChatItem[] => xs.map((it) => (it.id === id && it.kind === kind ? { ...it, state } as ChatItem : it));
    itemsRef.current = patch(itemsRef.current);
    setItems(patch);
  };
  const cardPending = (kind: "note" | "skill" | "send" | "routine", id: string): boolean =>
    itemsRef.current.some((it) => it.id === id && it.kind === kind && it.state === "pending");

  /** Note card id → the image ids already stored for it (uploadNoteImages), so a retried Save never stores them twice. */
  const noteUploadsRef = useRef(new Map<string, string[]>());
  const saveNote = async (id: string, edited: ProposedNote, asNew: boolean, images?: string[]): Promise<void> => {
    if (!cardPending("note", id)) return;
    setCard("note", id, "saving");
    let sent = false; // a connection lost while only images were stored saved no note: the card stays offered
    try {
      const attachments = (images ?? []).map(dataUrlToAttachment).filter((a): a is ImageAttachment => a !== undefined);
      if (attachments.length > 0 && caps.support("saveNoteImage") !== "yes") throw new Error("this core can't store note images — uncheck them to save the text");
      // Stored one at a time first (#1541): the save carries refs, never the images. A retry reuses this card's
      // acknowledged ids (an upload whose reply was lost is stored again).
      const uploaded = noteUploadsRef.current.get(id) ?? [];
      noteUploadsRef.current.set(id, uploaded);
      const ids = await uploadNoteImages(attachments, uploaded, (bytes) => window.bean.saveNoteImage(bytes));
      sent = true;
      const slug = await window.bean.saveNote({
        title: edited.title,
        body: withNoteImageRefs(edited.body, ids),
        project: edited.project,
        slug: asNew ? undefined : edited.slug,
        // A note Bean read this turn: refuse the save if it changed since (#1428).
        ...(!asNew && edited.baseVersion !== undefined ? { expectedVersion: edited.baseVersion } : {}),
        source: "chat",
      });
      noteUploadsRef.current.delete(id);
      // Keep the linked chip current after an in-place update (v3 → v4) — only when this chat was
      // already linked to that note: saving never links Home or an unlinked task chat (#1428).
      if (!asNew && edited.slug !== undefined && linkedNoteRef.current?.slug === edited.slug) {
        const fresh = (await window.bean.listNotes().catch(() => [])).find((n) => n.slug === slug); // saved either way
        if (fresh) setLinkedNote({ slug: fresh.slug, title: fresh.title, version: fresh.version, body: fresh.body });
      }
      setItems((prev) => [
        ...prev.map((it) => (it.id === id && it.kind === "note" ? { ...it, state: "saved" as const } : it)),
        { kind: "status", id: newId(), text: `✓ Saved to Notes — "${edited.title}"`, tone: "done" },
      ]);
    } catch (err) {
      if (sent && isConnectionLost(err)) return setCard("note", id, "unknown");
      setCard("note", id, "pending");
      const message = err instanceof Error ? err.message : String(err);
      let text = `Couldn't save the note: ${message}`;
      // A stale-version refusal (core NoteChangedError) changes no link.
      if (message.includes("changed since Bean read it")) {
        setItems((prev) => [...prev, { kind: "status", id: newId(), text: "This note changed since Bean read it — ask again to redraft.", tone: "error" }]);
        return;
      }
      // A linked update fails once its note is archived or deleted elsewhere: unlink and point
      // at the way out. Any other failure (transient) keeps the link so a retry still updates.
      if (!asNew && edited.slug !== undefined) {
        const notes = await window.bean.listNotes({ includeArchived: true }).catch(() => undefined);
        const now = notes?.find((n) => n.slug === edited.slug);
        if (notes && (!now || now.archivedAt)) {
          const name = now?.title ?? edited.title;
          text = now ? `"${name}" is archived — restore it in Notes, or use Save as new note.` : `"${name}" was deleted — use Save as new note.`;
          if (linkedNoteRef.current?.slug === edited.slug) {
            linkedNoteRef.current = undefined;
            setLinkedNote(undefined);
          }
        }
      }
      setItems((prev) => [...prev, { kind: "status", id: newId(), text, tone: "error" }]);
    }
  };

  // A reaction on a Bean reply or Home post (#1287). 👍❤️👎 toggle in place at once (inert: a failed
  // call puts the pick back); 🌱✅ keep their pill only once the core says it took. Never a dialog.
  const [reactBusy, setReactBusy] = useState<ReadonlySet<string>>(new Set());
  const [reactFailed, setReactFailed] = useState<ReadonlySet<string>>(new Set());
  const mark = (set: typeof setReactBusy, key: string, on: boolean): void =>
    set((prev) => { const n = new Set(prev); if (on) n.add(key); else n.delete(key); return n; });
  const react = (id: string, r: ReactionName): void => {
    const it = itemsRef.current.find((x) => x.id === id);
    const req = it && reactionRequest(it);
    if (!it || !req || (it.kind !== "reply" && it.kind !== "post" && it.kind !== "dm")) return;
    const key = `${id}:${r}`;
    const had = it.reactions?.includes(r) ?? false;
    const put = (on: boolean): void => setItems((prev) => prev.map((x) => (x.id === id && (x.kind === "reply" || x.kind === "post" || x.kind === "dm") ? withReaction(x, r, on) : x)));
    mark(setReactFailed, key, false);
    if (isFeedback(r)) {
      put(!had);
      window.bean.chatReact({ ...req, emoji: r, ...(had ? { removed: true } : {}) }, mountId).catch(() => { put(had); mark(setReactFailed, key, true); });
      return;
    }
    if (had || reactBusy.has(key)) return;
    mark(setReactBusy, key, true);
    window.bean.chatReact({ ...req, emoji: r }, mountId).then(
      (out) => { if (actionTook(out)) put(true); else mark(setReactFailed, key, true); },
      () => mark(setReactFailed, key, true),
    ).finally(() => mark(setReactBusy, key, false));
  };

  const dismissNote = (id: string): void => {
    setItems((prev) => prev.map((it) => (it.id === id && it.kind === "note" ? { ...it, state: "dismissed" } : it)));
  };

  const saveSkill = async (id: string, edited: ProposedSkill): Promise<void> => {
    if (!cardPending("skill", id)) return;
    setCard("skill", id, "saving");
    try {
      await window.bean.saveSkill(edited.name, edited.body);
      setItems((prev) => [
        ...prev.map((it) => (it.id === id && it.kind === "skill" ? { ...it, state: "saved" as const } : it)),
        { kind: "status", id: newId(), text: `✓ Saved skill — "${edited.name}"`, tone: "done" },
      ]);
    } catch (err) {
      if (isConnectionLost(err)) return setCard("skill", id, "unknown");
      setCard("skill", id, "pending");
      setItems((prev) => [...prev, { kind: "status", id: newId(), text: `Couldn't save the skill: ${err instanceof Error ? err.message : String(err)}`, tone: "error" }]);
    }
  };

  const dismissSkill = (id: string): void => {
    setItems((prev) => prev.map((it) => (it.id === id && it.kind === "skill" ? { ...it, state: "dismissed" } : it)));
  };

  // A todo card's Run now / Queue (#923): queued with its dispatch, so the task's own result comes
  // back here (a `sprout` push, like a sprout card's) and loops back as a turn. One tap per card.
  const todoTapsRef = useRef(new Set<string>());
  const dispatchTodo = async (id: string, mode: "run" | "queue"): Promise<void> => {
    const item = itemsRef.current.find((it): it is Extract<ChatItem, { kind: "todo" }> => it.kind === "todo" && it.id === id);
    // Held: the first Run now only queued it; the next one runs that same task past the hold.
    const force = mode === "run" && item?.todo.held?.canForce === true && caps.support("chatBoardConfirm") === "yes";
    if (!item || (item.state !== "pending" && !(item.state === "queued" && force)) || todoTapsRef.current.has(id)) return;
    todoTapsRef.current.add(id);
    const set = (patch: Partial<Extract<ChatItem, { kind: "todo" }>>): void =>
      setItems((prev) => prev.map((it) => (it.id === id && it.kind === "todo" ? { ...it, ...patch } : it)));
    // One already queued keeps its job id through a restart, so it stays a card that awaits its end.
    set({ state: item.jobId ? "running" : "sending" });
    const { routine, text } = item.todo;
    try {
      // The result's origin is this chat's thread: give an untitled chat one now, so it's in history.
      if (!threadRef.current && !unsavableRef.current) {
        threadRef.current = { id: crypto.randomUUID(), title: threadTitle(text) };
        onActive(threadRef.current.id);
      }
      const res = await window.bean.chatTodoDispatch(routine, text, mode, threadRef.current?.id ?? offRecordThreadRef.current, mountId, force && (item.jobId ?? true));
      if (!("jobId" in res)) {
        set({ state: item.state });
        todoTapsRef.current.delete(id);
        addStatus(res.reason, "error");
        return;
      }
      const { jobId } = res;
      const result = res.outcome === "running" ? "Running only this task — its result comes back here."
        : res.outcome === "next" ? `${routine} is working on another task. Yours runs next, right after it.`
        : res.blocked ? `Queued — waiting on \`${res.blocked.on}\``
        : mode === "queue" && item.todo.held ? `Queued — waiting on \`${item.todo.held.on}\``
        : res.reason ? `${res.reason} — it's first in the queue; its result comes back here.`
        : `Queued${res.ahead ? ` · ${res.ahead} ahead` : ""} — I'll report here when it runs.`;
      const early = pendingSproutEndsRef.current.get(jobId);
      pendingSproutEndsRef.current.delete(jobId);
      flushRef.current = true;
      if (res.outcome === "queued") todoTapsRef.current.delete(id);
      const settled = { ...item, ...(res.blocked ? { todo: { ...item.todo, held: res.blocked } } : {}), state: res.outcome === "running" ? "running" as const : "queued" as const, jobId, result };
      setItems((prev) => {
        const next = prev.map((it) => (it.id === id && it.kind === "todo" ? settled : it));
        return early ? applySproutEnd(next, early).items : next;
      });
      if (early) {
        const lb = applySproutEnd([settled], early).loopback;
        if (lb) void sendRef.current(lb.text, lb.display, true, undefined, lb.source);
      }
    } catch (err) {
      set({ state: item.state });
      todoTapsRef.current.delete(id);
      addStatus(`Couldn't hand over the task: ${err instanceof Error ? err.message : String(err)}`, "error");
    }
  };

  const dismissTodo = (id: string): void => {
    setItems((prev) => prev.map((it) => (it.id === id && it.kind === "todo" ? { ...it, state: "dismissed" } : it)));
  };

  // Triggers exactly the action frozen on the card. A run answers at admission (#921): the card keeps
  // its job id and settles when the run's end is pushed here, its result looped back as a turn.
  const triggerSprout = async (id: string): Promise<void> => {
    const item = itemsRef.current.find((it): it is Extract<ChatItem, { kind: "sprout" }> => it.kind === "sprout" && it.id === id);
    if (!item || item.state !== "pending") return;
    const settle = (result: string, failed = false): void =>
      setItems((prev) => prev.map((it) => (it.id === id && it.kind === "sprout" ? { ...it, state: "done" as const, result, ...(failed ? { failed } : {}) } : it)));
    const { plan } = item;
    if (plan.once) {
      const { at, replaces } = plan.once;
      setCard("sprout", id, "sending");
      try {
        const res = await window.bean.routinesRunOnce(plan.routine, { at, ...(replaces !== undefined ? { replaces } : {}) });
        const result = runOnceResultText(plan, res);
        if (res.status !== "scheduled") return settle(result, true);
        setItems((prev) => prev.map((it) => (it.id === id && it.kind === "sprout" ? { ...it, state: "scheduled" as const, result } : it)));
      } catch (err) {
        settle(isConnectionLost(err) ? RUN_ONCE_UNKNOWN : `Not scheduled: ${err instanceof Error ? err.message : String(err)}`, true);
      }
      return;
    }
    setCard("sprout", id, "running");
    const force = plan.held?.canForce === true && caps.support("chatBoardConfirm") === "yes";
    // Held since the card was made: it goes back to waiting, now saying so and offering the one run past it.
    const hold = (held: NonNullable<typeof plan.held>): void =>
      setItems((prev) => prev.map((it) => (it.id === id && it.kind === "sprout" ? { ...it, state: "pending" as const, plan: { ...plan, held } } : it)));
    try {
      if (plan.action === "check") {
        const checked = await window.bean.routinesCheckNow(plan.routine, force);
        if (checked.blocked && checked.newItems === 0 && !checked.error) { hold(checked.blocked); return; }
        settle(sproutCheckText(checked, plan.queuesNew), Boolean(checked.error));
      }
      else {
        // The run's origin is this chat's thread: give an untitled chat one now, so it's in history.
        if (!threadRef.current && !unsavableRef.current) {
          threadRef.current = { id: crypto.randomUUID(), title: threadTitle(plan.actionLine) };
          onActive(threadRef.current.id);
        }
        const res = await window.bean.chatSproutRun(plan.routine, threadRef.current?.id ?? offRecordThreadRef.current, mountId, force);
        const jobId = res.jobId;
        if (res.blocked) { hold(res.blocked); return; }
        if (!jobId) { settle(res.reason ?? "Couldn't start"); return; }
        const early = pendingSproutEndsRef.current.get(jobId);
        pendingSproutEndsRef.current.delete(jobId);
        flushRef.current = true;
        setItems((prev) => {
          const next = prev.map((it) => (it.id === id && it.kind === "sprout" ? { ...it, jobId } : it));
          return early ? applySproutEnd(next, early).items : next;
        });
        if (early) {
          const lb = applySproutEnd([{ ...item, state: "running", jobId }], early).loopback;
          if (lb) void sendRef.current(lb.text, lb.display, true, undefined, lb.source);
        }
      }
    } catch (err) {
      settle(err instanceof Error ? err.message : String(err), true);
    }
  };

  // Main re-resolves the picked row and posts the body it kept; the receipt names where it went.
  const confirmSend = async (id: string, optionId: string): Promise<void> => {
    const item = itemsRef.current.find((it): it is Extract<ChatItem, { kind: "send" }> => it.kind === "send" && it.id === id);
    if (!item || item.state !== "pending") return;
    const setState = (state: "pending" | "sending" | "sent" | "unknown"): void =>
      setItems((prev) => prev.map((it) => (it.id === id && it.kind === "send" ? { ...it, state } : it)));
    setCard("send", id, "sending");
    try {
      const res = await window.bean.sendToDestination(item.card.id, optionId, mountId);
      if (res.ok) {
        setState("sent");
        setItems((prev) => [...prev, { kind: "status", id: newId(), text: `Queued → ${res.label}`, tone: "done" }]);
        return;
      }
      setState("pending");
      setItems((prev) => [...prev, { kind: "status", id: newId(), text: `Couldn't send: ${res.error}`, tone: "error" }]);
    } catch (err) {
      if (isConnectionLost(err)) return setState("unknown");
      setState("pending");
      setItems((prev) => [...prev, { kind: "status", id: newId(), text: `Couldn't send: ${err instanceof Error ? err.message : String(err)}`, tone: "error" }]);
    }
  };

  // Main keeps the change and re-reads what it would do; when that moved, the card shows the new version.
  const answerCoordination = async (id: string, confirm: boolean): Promise<void> => {
    const item = itemsRef.current.find((it): it is Extract<ChatItem, { kind: "coordination" }> => it.kind === "coordination" && it.id === id);
    if (!item || item.state !== "pending") return;
    const set = (patch: Partial<Extract<ChatItem, { kind: "coordination" }>>): void =>
      setItems((prev) => prev.map((it) => (it.id === id && it.kind === "coordination" ? { ...it, notice: undefined, ...patch } : it)));
    const answer = item.card.kind === "signal" ? window.bean.chatBoardConfirm : window.bean.chatGroupPauseConfirm;
    if (!confirm) {
      setCard("coordination", id, "dismissed");
      answer({ cancel: item.card.id }, mountId).catch(() => {}); // nothing was applied either way
      return;
    }
    setCard("coordination", id, "sending");
    try {
      const res = await answer(item.card.id, mountId);
      if ("done" in res) set({ state: "done" });
      else if ("changed" in res) set({ state: "pending", card: res.changed, notice: COORDINATION_CHANGED });
      else set({ state: "failed", notice: res.problem });
    } catch (err) {
      if (isConnectionLost(err)) return set({ state: "unknown" });
      set({ state: "failed", notice: err instanceof Error ? err.message : String(err) });
    }
  };

  // Main re-checks and saves the draft it kept, switched on.
  const saveRoutineDraft = async (id: string): Promise<void> => {
    const item = itemsRef.current.find((it): it is Extract<ChatItem, { kind: "routine" }> => it.kind === "routine" && it.id === id);
    if (!item || item.state !== "pending") return;
    const setState = (state: "pending" | "sending" | "saved" | "unknown"): void =>
      setItems((prev) => prev.map((it) => (it.id === id && it.kind === "routine" ? { ...it, state } : it)));
    const fail = (error: string): void => {
      setState("pending");
      setItems((prev) => [...prev, { kind: "status", id: newId(), text: `Couldn't save the sprout: ${error}`, tone: "error" }]);
    };
    setCard("routine", id, "sending");
    try {
      const res = await window.bean.routineDraftSave(item.card.id, mountId);
      if (!res.ok) return fail(res.error);
      setState("saved");
      setItems((prev) => [...prev, { kind: "status", id: newId(), tone: "done", text: `Saved sprout "${res.name}" — it's on.` }]);
    } catch (err) {
      if (isConnectionLost(err)) return setState("unknown");
      fail(err instanceof Error ? err.message : String(err));
    }
  };

  const dismissRoutineDraft = (id: string): void => {
    setItems((prev) => prev.map((it) => (it.id === id && it.kind === "routine" && it.state === "pending" ? { ...it, state: "dismissed" } : it)));
  };

  const dismissSend = (id: string): void => {
    setItems((prev) => prev.map((it) => (it.id === id && it.kind === "send" && it.state === "pending" ? { ...it, state: "dismissed" } : it)));
  };

  const dismissSprout = (id: string): void => {
    setItems((prev) => prev.map((it) => (it.id === id && it.kind === "sprout" && it.state === "pending" ? { ...it, state: "dismissed" } : it)));
  };

  // Composer's 📝 button: an explicit ask, so the model drafts the confirm card even when it
  // wouldn't have offered on its own.
  const saveToNotes = (): void => {
    void sendMessage("Save this conversation as a note (use the propose_note tool).", "📝 Save to notes", false, undefined, "skill");
  };

  const undoMemory = async (id: string): Promise<void> => {
    const item = itemsRef.current.find((it): it is Extract<ChatItem, { kind: "memory" }> => it.kind === "memory" && it.id === id);
    if (!item || item.state !== "saved") return;
    const setState = (state: "saved" | "undoing" | "undone"): void =>
      setItems((prev) => prev.map((it) => (it.id === id && it.kind === "memory" ? { ...it, state } : it)));
    setState("undoing");
    try {
      await window.bean.deleteMemories(item.saved.map((m) => m.id));
      rejectedMemoriesRef.current.push(...item.saved.map((m) => m.text));
      setState("undone");
    } catch (err) {
      setState("saved");
      setItems((prev) => [...prev, { kind: "status", id: newId(), text: `Couldn't undo: ${err instanceof Error ? err.message : String(err)}`, tone: "error" }]);
    }
  };

  // A forget receipt's Undo: re-append the exact deleted row; restored only once the append lands.
  const undoForget = async (id: string): Promise<void> => {
    const item = itemsRef.current.find((it): it is Extract<ChatItem, { kind: "forgot" }> => it.kind === "forgot" && it.id === id);
    if (!item?.row || (item.state !== "saved" && item.state !== "error")) return;
    const row = item.row;
    const update = (patch: Partial<Extract<ChatItem, { kind: "forgot" }>>): void =>
      setItems((prev) => prev.map((it) => (it.id === id && it.kind === "forgot" ? { ...it, ...patch } : it)));
    update({ state: "undoing", error: undefined });
    try {
      await window.bean.appendMemories([row]);
      // Back in memory, so close catch-up may cite it again.
      const i = rejectedMemoriesRef.current.indexOf(row.text);
      if (i >= 0) rejectedMemoriesRef.current.splice(i, 1);
      update({ state: "restored" });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      update({ state: "error", error: /UNIQUE/i.test(msg) ? "a memory with this id already exists" : msg });
    }
  };

  // A sprout run's end (main's `sprout` push): the card settles and the result loops back once. An
  // end for a job no card holds yet waits for its start's answer (triggerSprout).
  const applySproutEvent = (e: SproutPush): void => {
    if (!("status" in e)) return; // its admission: the start's answer already carries the job id
    const { loopback } = applySproutEnd(itemsRef.current, e);
    if (!loopback) {
      if (!itemsRef.current.some((it) => it.kind === "sprout" && it.jobId === e.jobId)) pendingSproutEndsRef.current.set(e.jobId, e);
      return;
    }
    flushRef.current = true;
    setItems((prev) => applySproutEnd(prev, e).items);
    void sendRef.current(loopback.text, loopback.display, true, undefined, loopback.source);
  };

  const applyDelegateEvent = (e: DelegateEvent): void => {
    if (e.type !== "output") readWorkRef.current();
    const adopted = adoptContinued(itemsRef.current, e, newId());
    if (adopted) {
      const buffered = pendingDelegateEventsRef.current.get(e.taskId) ?? [];
      pendingDelegateEventsRef.current.delete(e.taskId);
      itemsRef.current = adopted;
      setItems((prev) => adoptContinued(prev, e, adopted.at(-1)!.id) ?? prev);
      for (const b of buffered) applyDelegateEvent(b);
      return;
    }
    const applied = applyDelegateEventToItems(itemsRef.current, e);
    const { loopback } = applied;
    if (!itemsRef.current.some((it) => it.kind === "delegate" && it.taskId === e.taskId)) {
      pendingDelegateEventsRef.current.set(e.taskId, [...(pendingDelegateEventsRef.current.get(e.taskId) ?? []), e]);
      return;
    }
    if (e.type === "done" || e.type === "failed" || e.type === "cancelled") {
      for (const [id, taskId] of delegateTaskIdsRef.current) {
        if (taskId === e.taskId) delegateTaskIdsRef.current.delete(id);
      }
      pendingDelegateEventsRef.current.delete(e.taskId);
      flushRef.current = true;
      noteGrant(itemsRef.current, e);
    }
    setItems((prev) => applyDelegateEventToItems(prev, e).items);
    // Thumbnails fill in as each loads, matched by the card's own paths array — a replayed `done`
    // (the card already settled, so `applied` changed nothing) loads nothing.
    const paths = applied.items !== itemsRef.current && (e.type === "done" || e.type === "failed") ? e.images : undefined;
    if (paths?.length) {
      void loadAgentImages(paths, mountId, (img) => setItems((prev) => prev.map((it) =>
        it.kind === "delegate" && it.agentImages === paths ? { ...it, images: [...(it.images ?? []), img] } : it)));
    }
    if (loopback) void sendRef.current(loopback.text, loopback.display, true, undefined, loopback.source, loopback.settledTask);
  };

  /** A push that reached another device, but no save of it, before the chat came here. */
  const replay = ({ kind, payload }: MissedPush): void => {
    if (kind === "reply") { onReply(payload as ReplyPush); return; }
    if (kind === "delegate") {
      const e = payload as DelegateEvent;
      // Its start's answer never got there: the card still waits for its task.
      const card = e.type === "started" ? itemsRef.current.find((it) => it.kind === "delegate" && it.state === "starting" && it.proposal.instruction === e.instruction) : undefined;
      if (card?.kind === "delegate") setItems((prev) => attachDelegateTaskId(prev, card.id, e.taskId, card.proposal.instruction, []).items);
      else applyDelegateEvent(e);
    } else if (kind === "live") onLiveEvent(payload as LiveEvent);
    else if (kind === "plan") applyPlanState(payload as PlanStateEvent);
    else if (kind === "sprout") applySproutEvent(payload as SproutPush);
    took(payload as object);
  };

  // Close-time memory for this chat, handed to main fire-and-forget — sent before the release (same
  // IPC pipe, so main sees it first). Main extracts in the background; Undo lives in Persona.
  const rememberNow = (): void => {
    // Shared items only: a message no agent accepted yet is no evidence of anything (#1510).
    const transcript = closeTranscript(shared(), typedSinceLoadRef.current);
    if (transcript.length > 0) {
      window.bean.rememberOnClose(transcript, { incognito: incognitoRef.current, rejected: rejectedMemoriesRef.current, mountId });
    }
  };

  // Anything that keeps this chat mounted when it's switched away from: a Bean request in flight or
  // queued (a loopback), a delegate starting or running, a live session, or a shell (a dev server
  // never finishes — release would kill it).
  // A Continue in Discord request awaiting the bot's ack: the chat stays mounted and a close waits
  // for it, so a thread the bot opens always gets its pointer saved here.
  const continuingRef = useRef<Promise<unknown> | undefined>(undefined);
  // An unsent draft counts too (#1197): kept mounted, it comes back with its text, attachments and
  // agent pick — a saved thread's through its sidebar row, an unsaved chat's only while it holds the
  // window's draft slot (+ New task chat). An unsavable chat's has nowhere to come back to. A card
  // still waiting for your answer is held too (#1402: eviction would expire it), but only once its
  // thread has a sidebar row: a new chat's switch saves first, and a failed save keeps it shown.
  const waitsOnCard = (): boolean => (!unsavableRef.current && rowRef.current && hasPendingCard(itemsRef.current)) || offeredPlan(itemsRef.current) !== undefined;
  const runs = (): boolean => busyRef.current || queuedSendsRef.current.length > 0 || typedQueueRef.current.length > 0
    || continuingRef.current !== undefined
    || shellRef.current > 0 || spinsRef.current > 0 || hasActiveDelegates(itemsRef.current, pendingDelegateStartsRef.current.size)
    || hasRunningSprouts(itemsRef.current) || activePlan(itemsRef.current) !== undefined;
  const hasWork = (): boolean => (!unsavableRef.current && (threadRef.current !== undefined || holdsSlot()) && hasDraft())
    || waitsOnCard() || runs() || heldLives().length > 0;
  /** Set by the panel: an unanswered card holds text edited on this screen. */
  const cardEditedRef = useRef<() => boolean>(() => false);
  /** What keeps this chat here when another device opens it: only what runs, and what only this screen has. */
  const keepReason = (): KeepReason | undefined => {
    const xs = itemsRef.current;
    const p = activePlan(xs);
    const queued = typedQueueRef.current;
    if (busyRef.current || queuedSendsRef.current.length > 0 || queued.some((m) => !m.unsent) || continuingRef.current !== undefined || spinsRef.current > 0
      || hasActiveDelegates(xs, pendingDelegateStartsRef.current.size) || (p && (!p.run || p.run.state === "running" || p.run.active !== undefined))
      // A sprout already running goes on without the chat, which its result finds wherever it is.
      || xs.some((it) => "state" in it && (it.state === "saving" || it.state === "sending" || ((it.kind === "sprout" || it.kind === "todo") && it.state === "running" && !it.jobId)))
      || openLives().some((l) => l.busy || l.stopping || !l.sessionId || l.queued.length > 0 || batches(l.agent).length > 0)) return "working";
    if (startingShellsRef.current > 0) return "terminal"; // an open shell: `handOver` asks what runs in it
    return cardEditedRef.current() ? "card" : hasDraft() || queued.length > 0 ? "draft" : undefined;
  };
  const tasks = async (): Promise<ChatTasks> => {
    const terminal = shellRef.current > 0 ? await window.bean.terminalRunning(mountId).catch(() => []) : [];
    return {
      delegates: Math.max(pendingDelegateStartsRef.current.size,
        itemsRef.current.filter((it) => it.kind === "delegate" && (it.state === "starting" || it.state === "running")).length),
      ...(heldLives().length > 0 ? { live: heldLives().map((l) => l.agent) } : {}),
      ...(terminal.length > 0 ? { terminal } : {}),
      ...(typedQueueRef.current.length > 0 ? { queued: typedQueueRef.current.length } : {}),
      ...(activePlan(itemsRef.current) ? { plan: true as const } : {}),
    };
  };
  // The sidebar spinner follows the same work, from state — a live session only while its turn runs
  // (the green bar says it's open; bar without spinner = waiting for you).
  const openNow = Object.values(lives);
  // The addressed agent's session — the banner, chip and Stop are about it.
  const live = isLiveAgent(mode) ? lives[mode] : undefined;
  const plan = activePlan(items);
  const railIdRef = useRef<string | undefined>(undefined);
  const rail = railPlan(items, railIdRef.current);
  railIdRef.current = rail?.id;
  // The plan card's note Open needs Notes on this core, its Save as Sprout `planGraduate` (#1540).
  const caps = useCapabilities();
  const canOpenNote = caps.support("listNotes") === "yes";
  const canGraduate = caps.support("planGraduate") === "yes";
  const canReassign = caps.support("planReassign") === "yes";
  // This chat's work in the Dashboard (#1792), read while the chat is on screen: looking at it is what marks
  // an agent's finished turn as seen, and the header's Done closes it.
  const [work, setWork] = useState<WorkRow | undefined>(undefined);
  workRef.current = work;
  const workSeq = useRef(0);
  const canWork = caps.support("workGet") === "yes";
  const readWork = (): void => {
    const id = threadRef.current?.id;
    const mine = ++workSeq.current;
    if (unsavableRef.current) { setWork(undefined); setPlanProgress(undefined); return; } // off the record: its work is gone
    if (hiddenRef.current || document.visibilityState !== "visible" || id === undefined || homeRef.current || !canWork) return;
    const take = (w: WorkRow | undefined): void => {
      if (goneRef.current || mine !== workSeq.current) return;
      setWork(w);
      if (w?.ask !== "read" || !w.entryId || hiddenRef.current || document.visibilityState !== "visible") return;
      window.bean.workAct(w.id, { kind: "seen", entryId: w.entryId }).then((r) => { if ("ok" in r && r.work && mine === workSeq.current && !goneRef.current) setWork(r.work); }, () => {});
    };
    window.bean.workGet(id).then((got) => {
      const detail = got && !("gone" in got) ? got : undefined;
      take(detail?.work);
      if (goneRef.current || mine !== workSeq.current) return;
      setPlanProgress(detail?.entries.findLast((e) => e.kind === "plan")?.payload);
    }, () => {});
  };
  readWorkRef.current = readWork;
  useEffect(readWork, [hidden, threadRef.current?.id, incognito, canWork]);
  useOnAttached(readWork);
  useEffect(() => {
    const again = (): void => readWorkRef.current();
    document.addEventListener("visibilitychange", again);
    window.addEventListener("focus", again);
    return () => { document.removeEventListener("visibilitychange", again); window.removeEventListener("focus", again); };
  }, []);
  const finishWork = (w: WorkRow): void => {
    window.bean.workAct(w.id, { kind: "done" }).then((r) => {
      if (goneRef.current) return;
      if ("refused" in r) addStatus(r.refused, "error");
      else focusComposer();
      readWorkRef.current();
    }, (err: unknown) => { if (!goneRef.current) addStatus(stripIpcPrefix(err), "error"); });
  };
  const working = busy || openNow.some((l) => l.busy) || hasActiveDelegates(items, 0) || hasRunningSprouts(items) || plan?.run?.state === "running";
  useEffect(() => onWorking(working ? threadRef.current?.id : undefined), [working]);
  const isLive = openNow.length > 0;
  // What Stop / Esc Esc ends (stopWho): the addressee's turn, else the one agent working, else Bean's
  // own. A new key = a new turn, so ChatPanel disarms a leftover Esc.
  const stopping = stopWho(mode, openNow, beanTurn !== undefined);
  const stopLive = stopping && stopping !== "bean" ? lives[stopping] : undefined;
  // The session the Discord bot holds (#1589), while addressed: Esc Esc sends it `stop` in its thread.
  const botStop: StopTarget | undefined = botHeld && mode === botHeld ? { key: `bot:${botHeld}`, kind: "live", agent: botHeld, stopping: false } : undefined;
  const stopTarget: StopTarget | undefined = stopLive
    ? { key: `${stopLive.key}:${stopLive.turns}`, kind: "live", agent: stopLive.agent, stopping: stopLive.stopping === true }
    : stopping === "bean" && beanTurn ? { key: `bean:${beanTurn.id}`, kind: "bean", stopping: beanTurn.stopping === true } : botStop;
  const onStopTurn = (): void => {
    if (stopTarget === botStop) stopBotHeld();
    else if (stopTarget?.agent) void interruptTurn(stopTarget.agent);
    else if (stopTarget?.kind === "bean") stopBeanTurn();
  };
  // "Let them talk": once every agent is quiet, the newest reply goes to the next one (relay.ts).
  const talkersOf = (open: LiveState[]): LiveCli[] => relayAgents(items, open.map((l) => ({ agent: l.agent, messaged: l.rows.length > 0, session: cliSession(l) })));
  const talkers = talkersOf(openNow);
  const toggleRelay = (): void => {
    talkRef.current = { ...newRound(talkRef.current), due: true };
    setRelay(!relay);
  };
  useEffect(() => { if (talkers.length < 2) setRelay(false); }, [talkers.length]);
  useEffect(() => {
    if (!relay || !talkRef.current.due || talkRef.current.paused || moving) return;
    // An agent message pauses a running plan, so the talk waits for the user instead.
    if (readOnly() || evictingRef.current || activePlan(items)) { talkRef.current.due = false; return; }
    if (relayWaits(items) || openLives().some((l) => l.busy || l.stopping || !l.sessionId)) return;
    talkRef.current.due = false;
    const agents = talkersOf(openLives()); // as open now: one may have ended since this render
    const next = relayNext(talkRef.current, agents);
    const names = agents.map((a) => AGENT_NAMES[a]).join(" and ");
    if (!next) return;
    if (next === "done") { addStatus(`${names} are done — over to you.`, "info"); return; }
    if (talkRef.current.passed >= RELAY_MAX) {
      setRelay(false);
      addStatus(`${names} paused after ${RELAY_MAX} replies — turn Let them talk back on to continue.`, "info");
      return;
    }
    talkRef.current.passed++;
    void deliver(livesRef.current[next.to]!.sessionId!, next.to, relayAsk(next.from), newId(), next.from);
  }, [relay, items, lives, moving]);
  // End from the banner or a roster chip: the addressee's End hands the chat back to Bean.
  const endAgent = (agent: LiveCli): void => {
    const focused = modeRef.current === agent;
    endSession(agent, focused ? beanNameRef.current : undefined);
    if (focused) setMode("bean");
  };
  const endEvery = (): void => {
    const focused = isLiveAgent(modeRef.current) && livesRef.current[modeRef.current] !== undefined;
    endAll(focused ? beanNameRef.current : undefined);
    if (focused) setMode("bean");
  };
  useEffect(() => onLive(isLive ? threadRef.current?.id : undefined), [isLive]);
  const awaiting = hasPendingCard(items);
  useEffect(() => onAwaiting(awaiting ? threadRef.current?.id : undefined), [awaiting]);

  // Window close: write the thread one last time (main re-checks the incognito latch); its memory
  // follows once the close is committed (ChatWindow's finish). The second write picks up anything that
  // arrived during the first; whether it all landed is `saved()`, checked right before the close.
  const closeOut = async (dropQueued = false): Promise<void> => {
    // Before any await. A Cmd+W save never drops: one queued meanwhile hides the window instead (shouldTuck).
    if (dropQueued) dropQueue();
    await continuingRef.current;
    if (await saveThread()) await saveThread();
  };

  // The final save must land (otherwise this chat stays, with an error row when shown), then memory,
  // then the shell unmounts this chat — which releases it. The composer is blocked meanwhile
  // (ChatPanel's busy); work started some other way during the save (a Plan-popup prompt, a
  // loopback) keeps it mounted instead. Resolves to whether it's gone.
  const evict = async (moves = false): Promise<boolean> => {
    if (evictingRef.current) return false;
    evictingRef.current = true;
    setEvicting(true);
    // The second write picks up anything that landed while the first was in flight (a no-op otherwise).
    const saved = (await saveThread()) && (await saveThread());
    evictingRef.current = false;
    setEvicting(false);
    if (!saved) {
      if (!hiddenRef.current) addStatus("Couldn't save this chat, so it stays open — try switching again.", "error");
      return false;
    }
    if (moves) return keepReason() === undefined;
    if (hasWork()) return false;
    rememberNow();
    return true;
  };

  const unsureRef = useRef<string[]>([]);
  // Another device opened this chat: saved and let go when nothing runs here, else the core hears why it stays.
  const handOver = async (): Promise<void> => {
    const keep = (why: KeepReason): void => { window.bean.chatYield(mountId, why).catch((err: unknown) => { if (released(err)) lost(); }); };
    if (evictingRef.current || leavingRef.current || restoringRef.current) return keep("open");
    const why = keepReason();
    if (why === "working") setWanted();
    if (why) return keep(why);
    // Its cards take no tap from here on: they go with the chat, and each is answered once.
    const open = itemsRef.current.filter((it) => "state" in it && it.state === "pending").map((it) => it.id);
    const stay = (): void => patchItems((xs) => reopenCards(xs, open));
    goingRef.current = along(true).filter((it) => open.includes(it.id));
    patchItems(expirePending);
    savedRef.current = undefined;
    const ready = await evict(true);
    if (!ready) goingRef.current = [];
    if (goneRef.current) return;
    if (!ready) { stay(); return keep(keepReason() ?? "open"); }
    evictingRef.current = true; // nothing starts here until the core has it
    setEvicting(true);
    // Only a running command keeps the chat: an idle shell closes with it, as on any close. Can't tell = it stays.
    const commands = shellRef.current > 0 ? await window.bean.terminalRunning(mountId).catch(() => ["?"]) : [];
    if (goneRef.current) return;
    if (commands.length > 0) {
      goingRef.current = [];
      evictingRef.current = false;
      setEvicting(false);
      stay();
      return keep("terminal");
    }
    const gone = await window.bean.chatYield(mountId).catch((err: unknown) => (released(err) ? "before" : isConnectionLost(err) ? undefined : false));
    goingRef.current = [];
    evictingRef.current = false;
    setEvicting(false);
    if (gone === false) stay();
    // No answer may have handed them over: they stay expired here until the core says it didn't.
    else if (gone === undefined) unsureRef.current = open;
    else {
      if (gone === true) rememberNow();
      lost();
    }
  };

  // Off the record: leaving discards the chat (rememberNow carries the incognito flag, then the
  // unmount's chatRelease).
  const discard = (target: string): void => {
    setLeaveFlow(null);
    rememberNow();
    onSwitch(target, false);
  };

  // Unsent: composer text, images staged or still reading, a PDF staged but not sent yet (#1197), a
  // staged Reply/Seed quote (#1327).
  const stagedRef = useRef(0);
  const stagedImagesRef = useRef<ImageAttachment[]>([]);
  const quoteRef = useRef<ChatQuote | undefined>(undefined);
  const hasDraft = (): boolean => (composerRef.current?.value.trim() ?? "") !== "" || stagedRef.current > 0
    || (pdfRef.current !== undefined && !pdfRef.current.sent) || quoteRef.current !== undefined;
  // + New task chat's one-line preview of a parked draft.
  const draftPreview = (): string => (composerRef.current?.value.trim().split("\n")[0] ?? "").slice(0, 80)
    || (stagedRef.current > 0 ? "📎 image" : pdfRef.current && !pdfRef.current.sent ? `📄 ${pdfRef.current.filename}` : "")
    || (quoteRef.current ? `${quoteRef.current.from === "seed" ? "🌱" : "↩"} ${quoteRef.current.text.split("\n")[0]}`.slice(0, 80) : "");
  const holdsSlot = (): boolean => draftSlot() === mountId && !unsavableRef.current;

  // No thread, no transcript, no draft, no restore in flight: a pushed prompt or a drop can start here.
  const untouched = (): boolean => !threadRef.current && itemsRef.current.length === 0 && !pdfRef.current && !restoringRef.current && !hasDraft();

  // Discarded on leaving: off the record, or an empty chat holding a shell (no thread, so no sidebar
  // row to come back to — kept hidden, it would be unreachable) unless a draft parks it in the slot.
  const discardsOnLeave = (): boolean =>
    incognitoRef.current || (shellRef.current > 0 && !threadRef.current && itemsRef.current.length === 0 && !hasDraft() && !holdsSlot());

  // A sidebar row, Home, a synced chat, + New task chat ("new"; "draft" = back to the parked draft) or
  // a fresh task chat ("task": a drop or pushed prompt). A chat with work stays mounted, hidden; an
  // idle one is evicted. A synced chat shows over this one, which stays mounted unless it's discarded.
  const open = (target: string): void => {
    if (evictingRef.current || leavingRef.current) return;
    if (heldRef.current && (target === "home" ? homeRef.current : target === threadRef.current?.id)) { takeBack(); return; }
    // Home picked again (its bubble, a banner): already here, so just catch up on its posts (#961). A
    // mount still restoring Home counts as Home: the restore brings the posts.
    if (target === "home" && (homeRef.current || (restoreId === "home" && restoringRef.current))) { pullPosts(); return; }
    // New chat from an unsaved, unused one (draft or not): it already is the new chat.
    if (target === "new" ? !threadRef.current && itemsRef.current.length === 0 && !restoringRef.current : target === threadRef.current?.id) return;
    const overlay = isSyncedKey(target);
    const drafted = hasDraft();
    // An unsaved chat's draft (or a parked one's live shell) goes behind + New task chat — unless the
    // slot already holds another chat's, which this leave would then discard (#1197).
    const parks = !threadRef.current && !unsavableRef.current && !incognitoRef.current && (drafted || (holdsSlot() && shellRef.current > 0));
    const collides = parks && draftSlot() !== undefined && !holdsSlot();
    if (discardsOnLeave() || collides || (unsavableRef.current && drafted)) {
      leavingRef.current = true;
      void tasks().then((t) => {
        leavingRef.current = false;
        const title = leaveTitle(t) ?? (drafted ? "Leaving discards this chat and your unsent draft." : undefined);
        if (title) setLeaveFlow({ switchTo: target, title, stop: leaveTitle(t) ? "Stop & switch" : "Leave & discard" });
        else if (overlay) onSwitch(target, true);
        else discard(target);
      });
      return;
    }
    if (overlay) { onSwitch(target, true); return; }
    if (parks) { onDraftSlot(draftPreview()); onSwitch(target, true); return; }
    if (hasWork()) { onSwitch(target, true); return; }
    void (async () => {
      if (await evict()) onSwitch(target, false);
      else if (hasWork()) onSwitch(target, true);
    })();
  };

  // Hidden and idle again: evicted at the next switch. A failed save just stays for the next try;
  // shown again meanwhile (the user picked it) = it stays.
  const sweep = (): void => {
    if (!hiddenRef.current || hasWork()) return;
    void evict().then((gone) => { if (gone && hiddenRef.current) onEvicted(); });
  };

  const stopTasks = async (): Promise<void> => {
    dropQueue(); // Stop & close / Stop & switch drop what's queued — before any await
    await Promise.allSettled(pendingDelegateStartsRef.current.values());
    const cancelled = new Set<string>();
    for (const taskId of delegateTaskIdsRef.current.values()) {
      cancelled.add(taskId);
      window.bean.delegateCancel(taskId);
    }
    for (const it of itemsRef.current) {
      if (it.kind !== "delegate" || (it.state !== "starting" && it.state !== "running")) continue;
      const taskId = it.taskId ?? delegateTaskIdsRef.current.get(it.id);
      if (taskId && !cancelled.has(taskId)) {
        cancelled.add(taskId);
        window.bean.delegateCancel(taskId);
      }
    }
    // A plan ends with its chat's release too; Stop now waits for its command to be reaped (#1456).
    const p = activePlan(itemsRef.current);
    if (p?.planId) await controlPlan(p.id, "stop");
    // The session dies with its chat anyway (main's stopMount/stopOwner); stopping now is just
    // sooner, and leaves its Continue live row in the transcript. A linked chat's runs on (#1582).
    if (!bindingRef.current) endAll();
    // Likewise every tab's shell (release stops them): resolves once they and their jobs are gone.
    if (shellRef.current > 0) await window.bean.terminalStop(mountId).catch(() => undefined);
  };

  // Rendered into the shell's registry, so its once-registered listeners reach this chat. Removed
  // at unmount.
  sessions.set(mountId, {
    mountId,
    delegateEvent: (e) => { if (early("delegate", e)) return; applyDelegateEvent(e); took(e); },
    sproutEvent: (e) => { if (early("sprout", e)) return; applySproutEvent(e); took(e); },
    liveEvent: (e) => { if (early("live", e)) return; onLiveEvent(e); took(e); },
    planState: (e) => { if (early("plan", e)) return; applyPlanState(e); took(e); },
    reply: (e) => { if (!early("reply", e)) onReply(e); },
    threadId: () => threadRef.current?.id,
    home: () => homeRef.current,
    renamed: (title) => { if (threadRef.current) threadRef.current = { ...threadRef.current, title }; },
    memoryUpdated: (saved) => setItems((prev) => [...prev, { kind: "memory", id: newId(), saved, state: "saved" }]),
    // generate_image started inside the current turn — flip the working bubble so the
    // (up to a minute) wait reads as painting, not a hang.
    imageProgress: () => {
      if (beanTurnRef.current?.stopping) return; // the row is on its way out
      setItems((prev) => prev.map((it) => (it.kind === "working" ? { ...it, text: "🎨 Painting" } : it)));
    },
    mainChanged: pullMain,
    // Mount-time pulls that failed while connecting (#1095) run again: the `/` catalogs, the projects
    // and a failed restore (which pulls Home's DM rows itself); otherwise Home re-opens and pulls.
    reattached: () => {
      // A restarted core lost the plan's grant: `status` re-pushes its state, or says it's gone.
      for (const p of [activePlan(itemsRef.current), offeredPlan(itemsRef.current)]) if (p?.planId) void controlPlan(p.id, "status");
      refreshCatalogs();
      loadProjectsCatalog();
      if (heldRef.current || retryRestore()) return;
      const t = threadRef.current;
      if (!t || unsavableRef.current) { checked(); return; }
      // Opened again on the same mount: a restarted core knows it by nothing else, and another device may have it, or have
      // had it (its copy is then further along than this one).
      const target = homeRef.current ? "home" : t.id;
      const binding = bindingRef.current;
      let older = olderCoreRef.current || caps.support("chatThreadTake") === "no";
      const get = (): Promise<PendingChatThread> => window.bean.chatThreadGet(target, mountId);
      const read: Promise<PendingChatThread | HeldChat> = older ? get() : window.bean.chatThreadTake(target, mountId, true).catch((err: unknown) => {
        if (!isRemoteUnsupported(err)) throw err;
        older = true;
        return get();
      });
      read.then((got) => {
        if (goneRef.current) return;
        // `missed` = the core that had it here all along.
        const restarted = !("held" in got) && !("missing" in got) && !older && got.missed === undefined;
        if ("held" in got || (restarted && !writtenRef.current.some((w) => w.startsWith(asWritten(got.items))))) { lost(true); return; } // only a restarted core still answers for a mount without its chat
        checked();
        if (restarted) {
          // What ran in the core before is over.
          for (const l of openLives()) if (l.sessionId) onLiveEvent({ sessionId: l.sessionId, agent: l.agent, mountId, seq: 0, type: "ended", reason: "ended" });
          patchItems((xs) => xs.flatMap((it) => (it.kind === "delegate" && it.state === "running" ? normalizeForSave([it]) : [it])));
        }
        const open = unsureRef.current.splice(0);
        if (open.length) patchItems((xs) => reopenCards(xs, open));
        if (binding && bindingRef.current === binding) {
          if (!("missing" in got) && got.binding?.generation === binding.generation && got.binding.delivery.state === "owner-changed") freeze(binding.generation, linkedOf(got.binding));
          else if ("missing" in got || got.binding?.generation !== binding.generation) unbind("missing" in got ? true : got.unbound);
          else { pullMain(); attachBound(); }
        } else if (!("missing" in got) && got.unbound) keepEnded(got.unbound);
        void saveThread();
        if (homeRef.current) { landPosts(got); pullMain(); }
      }, (err: unknown) => {
        if (goneRef.current || isConnectionLost(err)) return;
        checked();
        if (!released(err)) { if (/already open/.test(String(err))) lost(); else pullMain(); return; }
        if (!binding) { lost(); return; }
        // A lost shell's grace ran out (#1582): the core released this mount for good, but the chat's
        // sessions run on under its binding. A fresh mount of the thread restores it and takes them back;
        // a hidden chat just goes, and its next open does the same.
        // On screen with nothing unsent, it reopens at once; otherwise it stays, with Reopen, so a draft,
        // a queued message or a synced view over it isn't lost.
        if (bindingRef.current !== binding) return;
        const unsent = hasDraft() || typedQueueRef.current.length > 0 || queuedSendsRef.current.length > 0 || openLives().some((l) => l.queued.length > 0);
        if (!hiddenRef.current && !unsent) onLost(t.id);
        else setExpired(true);
      });
    },
    handOver: () => void handOver(),
    runPrompt,
    blank: untouched,
    writable: () => !readOnly(),
    // Rendered as a `reply` (not `status`) so it enters conversation history: a later "retry" needs
    // the full instruction (notice.text) in context, not just the short bubble text (notice.display).
    notices: (notices) => setItems((prev) => [
      ...prev,
      ...notices.map((n) => ({ kind: "reply" as const, id: newId(), text: n.text, display: n.display, at: new Date().toISOString() })),
    ]),
    open,
    switching: () => evictingRef.current || leavingRef.current,
    error: (text) => addStatus(text, "error"),
    tasks,
    stopTasks,
    closeOut,
    saved: () => !threadRef.current || unsavableRef.current || heldRef.current !== undefined || snapshot() === landedRef.current,
    remember: rememberNow,
    shouldTuck: () => hasWork() || hasDraft() || hasPendingCard(itemsRef.current) || startingShellsRef.current > 0,
    sweep,
    toggleTerminal,
    terminalShortcut: (sc) => terminalShortcutRef.current?.(sc),
    taskLinked: (threadId, title) => {
      spinsRef.current = Math.max(0, spinsRef.current - 1);
      // The ref too: a window close saves Home right after this, before any re-render (closeAll).
      const row: ChatItem = { kind: "task-link", id: newId(), threadId, title };
      itemsRef.current = [...itemsRef.current, row];
      flushRef.current = true;
      setItems((prev) => (prev.some((it) => it.id === row.id) ? prev : [...prev, row]));
    },
    taskDropped: () => { spinsRef.current = Math.max(0, spinsRef.current - 1); },
  });
  useLayoutEffect(() => () => { goneRef.current = true; sessions.delete(mountId); }, []);

  // Continue in Discord: a chat links to the thread and stays here (#1579), an agent chat too — its session
  // keeps running on this Mac and the thread steers it (#1587). An older core moves the chat instead (#697):
  // the pointer is saved at once and the window switches to the thread's synced view.
  const linkable = caps.support("deskContinueLink") !== "no";
  const continued = continuedTo(items);
  // A message an agent hasn't picked up yet, or picked up (`consumed`) while awaiting `turn-start`: its turn is still coming.
  const unread = (xs: readonly ChatItem[]): boolean => xs.some((it) => it.kind === "user" && hasPending(it));
  const awaitingTurn = (agent: LiveCli): boolean => inflightRef.current.get(agent)?.some((b) => b.consumed) === true;
  const closed = continued !== undefined || heldRef.current !== undefined;
  const waiting = heldRef.current?.why === "working" && !lookOnly;
  const away = heldRef.current ? { text: heldText(heldRef.current, waiting), ...(waiting ? {} : { action: lookOnly ? "Take back" : "Try again" }) }
    // Unreachable, the composer waits by itself and the reattach retries.
    : failedRestoreRef.current !== undefined && !coreOffline(coreStatusNow()) ? { text: "This chat isn't open here.", action: "Try again" }
    : opening ? { text: "Opening this chat…" } : undefined;
  const continueDisabled = away ? "This chat isn't open here."
    : outdatedCore !== undefined ? `Update the core on ${outdatedCore} to continue in Discord.`
    : !discordBot ? "Start the Discord bot in Settings first."
    : !linkable && plan && plan.run?.state !== "paused" ? "Pause or end the plan first."
    // Only Bean's own turn blocks a link: an agent session keeps running through it.
    : busy || evicting || (!linkable && (openNow.some((l) => l.busy || awaitingTurn(l.agent)) || unread(items))) ? "Wait for the current turn to finish."
    : incognito ? "Off-the-record chats aren't saved, so they can't continue in Discord."
    : continued ? "Already continued in Discord."
    : items.some((it) => it.kind === "status" && it.link !== undefined && it.link.action !== "open") ? "Retry the link first."
    : bindingRef.current ? "This chat is already linked to a Discord thread."
    : logRef.current ? "This conversation already follows you to your DMs — start a task chat to continue in a channel."
    : !linkable && openNow.some((l) => !l.sessionId) ? "The agent session is still starting."
    : !threadRef.current || !items.some((it) => it.kind === "user" || it.kind === "reply") ? "Nothing to continue yet."
    : undefined;
  const continueChat = async (channelId: string, title: string): Promise<string | undefined> => {
    if (continuingRef.current) return "Already continuing.";
    // Rechecked at submission: a queued turn may have started while the picker was open.
    if (busyRef.current) return "Wait for the current turn to finish.";
    const agent = modeRef.current;
    if (linkable) return linkChat(channelId, title, isLiveAgent(agent) ? agent : undefined);
    // An older core: the addressed agent's session moves (all must be idle); Bean addressed = the chat itself moves.
    if (openLives().some((x) => x.busy || awaitingTurn(x.agent) || !x.sessionId || x.stopping) || unread(itemsRef.current)) return "Wait for the current turn to finish.";
    const l = isLiveAgent(agent) ? livesRef.current[agent] : undefined;
    const request = window.bean.deskContinue(
      l?.sessionId ? { channelId, title, sessionId: l.sessionId, ...lastExchange(shared(), l.agent) }
        : { channelId, title, history: handoffItems(sinceSummary(shared())), summary: modelHistory(shared()).summary, ...lastExchange(shared()) },
      mountId,
    ).catch((err: unknown) => ({ failed: err instanceof Error ? err.message : String(err) }));
    continuingRef.current = request;
    let res: Awaited<typeof request>;
    try {
      res = await request;
      const r = res;
      const moved = !("failed" in r) && !("refused" in r);
      // The session was stopped for a move that didn't happen: Continue live picks it up here.
      const stranded = !moved && l?.receipt && livesRef.current[l.agent] === undefined ? l.receipt : undefined;
      const note: ChatItem | undefined = l && moved ? { kind: "status", id: newId(), text: `${AGENT_NAMES[l.agent]} moved to Discord.`, tone: "info" }
        : l && stranded ? { kind: "status", id: newId(), text: `${AGENT_NAMES[l.agent]} stopped — it didn't move to Discord.`, tone: "info", receipt: stranded }
        : undefined;
      const pointer = moved ? continuedRows(r.threadId, title, "partial" in r) : [];
      const apply = (items: ChatItem[]): ChatItem[] => [...(moved ? expirePending(items) : items), ...(note ? [note] : []), ...pointer];
      // The ref first: a close waiting on this request saves what it reads there.
      itemsRef.current = apply(itemsRef.current);
      setItems(apply);
      // The chat is read-only from here: sibling sessions end cleanly, each with its Continue live row.
      if (moved) for (const s of openLives()) if (s.agent !== l?.agent) endSession(s.agent);
    } finally {
      continuingRef.current = undefined;
    }
    flushRef.current = true;
    if ("failed" in res) return res.failed;
    if ("refused" in res) return continueRefusal(res.refused);
    if (l) setMode("bean");
    if (!hiddenRef.current) onOpenSynced(res.threadId);
    return undefined;
  };

  // Continue in Discord by linking (#1579): no pointer, no card expiry, no window switch, sessions untouched.
  // The seed is the turns since the latest summary; the host keys them `desktop:`. `threadAgent` (#1587) = the
  // addressed agent: the thread is catalogued as its session's, which keeps running here.
  const linkChat = async (channelId: string, title: string, threadAgent?: LiveCli): Promise<string | undefined> => {
    const items = shared();
    const turns = keyedTurns(sinceSummary(items)).map(({ key, role, content }) => ({ key, role, content }));
    const request = window.bean.deskContinueLink({
      channelId, title, turns, summary: modelHistory(items).summary, ...linkExcerpt(items, threadAgent), ...(threadAgent ? { threadAgent } : {}),
    }, mountId)
      .catch((err: unknown) => ({ failed: err instanceof Error ? err.message : String(err) }));
    continuingRef.current = request;
    let res: Awaited<typeof request>;
    try {
      res = await request;
    } finally {
      continuingRef.current = undefined;
    }
    if ("failed" in res) return res.failed;
    if ("refused" in res) return continueRefusal(res.refused);
    applyLink(res, title, items);
    return undefined;
  };
  const linkRow = (text: string, tone: "done" | "error", link: Extract<ChatItem, { kind: "status" }>["link"]): ChatItem =>
    ({ kind: "status", id: newId(), text, tone, link });
  // A link's outcome, in place of `replace` (a Retry link / Check again row) when given.
  const applyLink = (res: Exclude<DeskLinkReply, { failed: string } | { refused: unknown }>, title: string, items: readonly ChatItem[], replace?: string): void => {
    let row: ChatItem;
    if ("linked" in res) {
      const view = res.linked;
      const name = view.title || title;
      // What the chat already holds is on the log (the seed) or older than it: none of it goes again.
      ackKeys(keyedTurns([...items], true).map((t) => t.key));
      bindingRef.current = { generation: view.generation, dedupe: view.generation };
      logRef.current = true;
      mainCursorRef.current = view.cursor;
      setLinked({ ...linkedOf(view), title: name });
      row = linkRow(`Linked to Discord · #${name}`, "done", { action: "open", conversationId: view.conversationId });
    } else if ("unlinked" in res) {
      row = linkRow("Thread opened, not linked", "error", { action: "retry" });
    } else {
      row = linkRow("Couldn't confirm the link", "error", { action: "check" });
    }
    const apply = (xs: ChatItem[]): ChatItem[] => [...xs.filter((it) => it.id !== replace), row];
    itemsRef.current = apply(itemsRef.current);
    setItems(apply);
    flushRef.current = true;
    if ("linked" in res) {
      pullMain();
      // The session in focus when the chat links is the one Discord steers (#1583); with none, the host's pick.
      const focused = modeRef.current;
      if (isLiveAgent(focused) && livesRef.current[focused]?.sessionId && caps.support("liveBoundSelect") !== "no") steerFromDiscord(focused);
      else attachBound();
      composerRef.current?.focus();
    }
  };
  // Unlink (#1580), confirmed in the chip menu: the host ends the binding and hands back the thread's
  // context. A refusal means the link already ended (a `/new`): that end is read instead.
  const unlink = async (): Promise<void> => {
    const b = bindingRef.current;
    const frozen = b ? undefined : frozenRef.current;
    const generation = b?.generation ?? frozen;
    if (!generation) return;
    let res: Awaited<ReturnType<typeof window.bean.chatUnbind>>;
    try {
      res = await window.bean.chatUnbind(generation, mountId);
    } catch (err) {
      addStatus(`Couldn't unlink: ${err instanceof Error ? err.message : String(err)}`, "error");
      return;
    }
    // Owner changed (#1581): the link is over either way; nothing of the thread comes back.
    if (frozen !== undefined) {
      if (frozenRef.current !== frozen) return;
      frozenRef.current = undefined;
      setLinked(undefined);
      if (!("failed" in res)) keepEnded(res);
      return;
    }
    if ("failed" in res) unbind();
    else if (bindingRef.current === b) unbind(res);
    else keepEnded(res); // another answer unbound it meanwhile: this context is still the one handed out
  };
  // Reconnect here (#1581): an older plain Continue's chat links back to its thread. Nothing it holds goes
  // again (every turn acked), the pointer is dropped, and the first pull starts after the carried block.
  const canReconnect = reconnectable && continued !== undefined && caps.support("chatReconnect") !== "no";
  const reconnect = async (): Promise<void> => {
    const pointer = continuedTo(itemsRef.current);
    if (!pointer || continuingRef.current || bindingRef.current) return;
    const request = window.bean.chatReconnect(pointer.conversationId, mountId)
      .catch((err: unknown) => ({ failed: err instanceof Error ? err.message : String(err) }));
    continuingRef.current = request;
    let res: Awaited<typeof request>;
    try {
      res = await request;
    } finally {
      continuingRef.current = undefined;
    }
    if (goneRef.current) return;
    if ("failed" in res) { setReconnectable(false); addStatus(res.failed, "error"); return; }
    setReconnectable(false);
    // An agent-mode Continue's thread (#1589): its catalogued session gets a Continue live row (unless the chat has one).
    const session = res.session;
    const add = session && !itemsRef.current.some((it) => (it.kind === "status" || it.kind === "delegate") && it.receipt?.sessionId === session.sessionId)
      ? [threadSessionRow(session, pointer.title)] : [];
    const drop = (xs: ChatItem[]): ChatItem[] => [...xs.filter((it) => it.kind !== "continued"), ...add];
    itemsRef.current = drop(itemsRef.current);
    setItems(drop);
    applyLink(res, pointer.title, itemsRef.current);
    onRelinked?.(); // the sidebar's listing learns the binding now: a bot-held session shows at once
  };
  const linkAgain = async (rowId: string): Promise<void> => {
    if (continuingRef.current) return;
    const request = window.bean.deskContinueRelink(mountId).catch((err: unknown) => ({ failed: err instanceof Error ? err.message : String(err) }));
    continuingRef.current = request;
    let res: Awaited<typeof request>;
    try {
      res = await request;
    } finally {
      continuingRef.current = undefined;
    }
    // A refusal leaves the host's kept thread in place: Retry link stays. A failure dropped it.
    if ("refused" in res) { addStatus(continueRefusal(res.refused), "error"); return; }
    if ("failed" in res) {
      setItems((prev) => prev.filter((it) => it.id !== rowId));
      itemsRef.current = itemsRef.current.filter((it) => it.id !== rowId);
      addStatus(res.failed, "error");
      return;
    }
    applyLink(res, linked?.title ?? threadRef.current?.title ?? "", itemsRef.current, rowId);
  };

  const stopAndDiscard = async (): Promise<void> => {
    const switchTo = leaveFlow?.switchTo;
    if (switchTo === undefined) return;
    await stopTasks();
    discard(switchTo);
  };

  return (
    <>
      {leaveFlow && !hidden ? (
        <div class="bean-memory-review">
          <div class="bean-memory-review-card">
            <div class="bean-memory-review-title">{leaveFlow.title}</div>
            <div class="bean-card-actions">
              <button type="button" class="bean-btn" onClick={() => setLeaveFlow(null)}>Keep working</button>
              <button type="button" class="bean-btn bean-btn--ghost" onClick={() => void stopAndDiscard()}>{leaveFlow.stop}</button>
            </div>
          </div>
        </div>
      ) : null}
      <ChatPanel
        hidden={hidden}
        homePosts={home && homePending}
        leave={leaveFlow ? { title: leaveFlow.title, stop: leaveFlow.stop, onKeep: () => setLeaveFlow(null), onLeave: () => void stopAndDiscard() } : undefined}
        onHomePosts={pullPosts}
        mountId={mountId}
        threadId={threadRef.current?.id}
        inputRef={composerRef}
        stagedRef={stagedRef}
        stagedImagesRef={stagedImagesRef}
        cardEditedRef={cardEditedRef}
        away={away}
        moving={moving ? "Opened on another device. It moves there when this turn ends." : undefined}
        onAway={() => { if (heldRef.current || deadRef.current) takeBack(); else retryRestore(); }}
        quoteRef={quoteRef}
        terminalOpen={terminalOpen}
        onToggleTerminal={toggleTerminal}
        onTerminalOpen={setTerminalOpen}
        onShells={onShells}
        onShellStarting={onShellStarting}
        terminalShortcut={terminalShortcutRef}
        items={typedQueue.length ? [...shownItems, ...typedQueue.flatMap((m) => m.coRecipients ? [] : m.unsent
          ? [queuedRow(m, false), { kind: "status" as const, id: `${m.id}:unsent`, tone: "error" as const, text: "Not sent — its images or reply didn't fit beside your draft. It comes back to the composer once you send that draft." }]
          : [queuedRow(m, true)])] : shownItems}
        busy={busy || evicting}
        canQueue={!evicting && !isLiveAgent(mode)}
        model={model}
        status={status}
        prefillUrl={prefillUrl}
        refill={refill}
        linkedNote={linkedNote}
        clis={clis}
        projects={projects}
        runModels={runModels}
        lastUsedModels={lastUsedModels}
        lastUsedEfforts={lastUsedEfforts}
        skills={skills}
        delegateCli={delegateCli}
        onSlashOpen={refreshCatalogs}
        onSend={onComposerSend}
        pdf={pdf ? { filename: pdf.filename, size: pdf.size, path: pdf.path, sent: pdf.sent } : undefined}
        onAttachPdf={attachPdf}
        onRemovePdf={removePdf}
        imageLabels={imageLabelsRef.current}
        onImageLabel={labelImage}
        onImagePreview={previewImage}
        onStageImage={stageImage}
        mode={mode}
        agentProject={agentProject}
        agentModel={isLiveAgent(mode) ? resolveAgentSelection(runModels, mode, agentModel, agentEffort, picks[mode]?.efforts).model ?? "" : ""}
        agentEffort={isLiveAgent(mode) ? resolveAgentSelection(runModels, mode, agentModel, agentEffort, picks[mode]?.efforts).effort : beanEffort}
        beanEfforts={beanEfforts(runModels, model)}
        openAgents={openNow.map((l) => l.agent)}
        roster={openNow.map((l) => ({ agent: l.agent, projectPath: l.projectPath, model: l.model, effort: l.effort, busy: l.busy, continuing: l.continuing, stopping: l.stopping,
          // A linked chat's sessions run on the host (#1583); `steers` is unknown until the host says which one Discord steers.
          ...(bindingRef.current ? { onMac: true, ...(threadAgent && l.sessionId ? { steers: l.sessionId === threadAgent } : {}) } : {}) }))}
        onSteerFromDiscord={bindingRef.current && caps.support("liveBoundSelect") !== "no" ? steerFromDiscord : undefined}
        agentStates={agentStates(clis.filter(isLiveAgent), openNow, items, rejectedReceiptsRef.current, chatProject(openNow[0]?.projectPath ?? agentProject))}
        live={live ? { agent: live.agent, projectPath: live.projectPath, model: live.model, effort: live.effort, busy: live.busy, continuing: live.continuing, stopping: live.stopping } : undefined}
        offerLaunch={(offerPath) => {
          const agent = offerAgent(clis);
          // Sessions already open pin the chat's project: the offer starts there (startOffer).
          return agent ? { ...offerLaunch(offerPath, agent, picks, projects, runModels), ...(openNow[0] ? { projectPath: openNow[0].projectPath } : {}) } : { projectPath: offerPath };
        }}
        onPickAgent={switchMode}
        onPickProject={pickProject}
        projectState={projectState}
        projectsStatus={projectsStatus}
        onRetryProjects={loadProjectsCatalog}
        onUseScratch={useScratch}
        onPickModel={pickModel}
        onPickEffort={pickEffort}
        onEndAgent={endAgent}
        onEndAll={endEvery}
        stopTarget={stopTarget}
        onStopTurn={onStopTurn}
        onStopAgent={(agent) => void interruptTurn(agent)}
        relay={relay}
        onToggleRelay={talkers.length > 1 ? toggleRelay : undefined}
        onConfirm={confirmProposal}
        onCancel={cancelProposal}
        onNoteSave={(id, edited, asNew, images) => void saveNote(id, edited, asNew, images)}
        onNoteDismiss={dismissNote}
        onReact={heldRef.current ? undefined : react}
        reactBusy={reactBusy}
        reactFailed={reactFailed}
        onSkillSave={(id, edited) => void saveSkill(id, edited)}
        onSkillDismiss={dismissSkill}
        onTodoDispatch={(id, mode) => void dispatchTodo(id, mode)}
        onTodoDismiss={dismissTodo}
        onSproutTrigger={(id) => void triggerSprout(id)}
        onCoordination={(id, confirm) => void answerCoordination(id, confirm)}
        onSproutDismiss={dismissSprout}
        onSendConfirm={(id, optionId) => void confirmSend(id, optionId)}
        onSendDismiss={dismissSend}
        onRoutineDraftSave={(id) => void saveRoutineDraft(id)}
        onRoutineDraftDismiss={dismissRoutineDraft}
        planBar={plan ? <PlanBar key={plan.id} item={plan} agents={canReassign ? clis.filter(isLiveAgent) : []} onReassign={(stepId, cli) => reassignPlan(plan.id, stepId, cli)} onControl={(action) => void controlPlan(plan.id, action)} /> : null}
        rail={rail}
        renderPlan={(it) => (
          <PlanCard
            item={withProgress(it, planProgress)}
            again={planAgain(it, items, planProgress)}
            onAgain={() => continuePlan(it.id)}
            projectName={projects.find((x) => x.path === it.plan.projectPath)?.name ?? it.plan.projectPath}
            canOpenNote={canOpenNote}
            canGraduate={canGraduate}
            onStart={() => void startPlan(it.id)}
            onCancel={() => cancelPlan(it.id)}
            onContinue={() => controlPlan(it.id, "continueExpired")}
            onUndoNote={() => void controlPlan(it.id, "undoNote")}
            onOpenNote={() => void window.bean.openComponent("notes")}
            onGraduate={(name) => graduatePlan(it.id, name)}
            // shortcut: opens Sprouts, not the saved sprout itself — add a routines open-target if that's a hunt.
            onSetSchedule={() => void window.bean.openComponent("routines")}
          />
        )}
        onOfferStart={startOffer}
        onOfferDismiss={dismissOffer}
        onDelegateConfirm={(id, edited, choice) => void confirmDelegate(id, edited, choice)}
        autoFocusDelegateId={autoFocusDelegateId}
        onDelegateDismiss={dismissDelegate}
        onDelegateCancelTask={cancelDelegateTask}
        grantCardId={grant?.card}
        runAgainCardId={closed ? undefined : runAgainCardId(items, busy)}
        onDelegateRunAgain={runDelegateAgain}
        retryRowId={closed ? undefined : retryRow(items)?.row.id}
        onRetryTurn={retryFailedTurn}
        onRetryDelivery={retryDelivery}
        onContinueLive={(id) => void continueLive(id)}
        onSaveToNotes={saveToNotes}
        // An older core keeps the link on every save (keepNote) — no ✕ that wouldn't stick (#1541).
        onUnlink={canOpenNote ? () => { unresolvedNoteSlugRef.current = undefined; setLinkedNote(undefined); } : undefined}
        incognito={incognito}
        onToggleIncognito={toggleIncognito}
        onWorkDone={work && work.state !== "closed" && !work.chat?.running ? () => finishWork(work) : undefined}
        home={home}
        continueButton={(
          <ContinueDiscord
            disabled={continueDisabled}
            title={threadRef.current?.title ?? ""}
            agent={linkable ? live?.agent : live?.sessionId ? live.agent : undefined}
            links={linkable}
            siblings={openNow.map((l) => l.agent)}
            count={Math.min(handoffItems(sinceSummary(items)).filter((h) => h.text.trim()).length, CARRY_ITEMS)}
            summary={items.some((it) => it.kind === "summary")}
            planPaused={plan?.run?.state === "paused"}
            plan={plan !== undefined}
            onContinue={continueChat}
          />
        )}
        continued={continued ? { title: continued.title } : undefined}
        onOpenContinued={continued ? () => onOpenSynced(continued.conversationId) : undefined}
        linked={linked}
        onOpenLinked={onOpenSynced}
        onUnlinkThread={() => void unlink()}
        onReconnect={canReconnect ? () => void reconnect() : undefined}
        botHeld={botHeld}
        botEnded={botEnded}
        onBotContinue={continueBot}
        onBotStop={stopBotHeld}
        terminalProject={threadProjectRef.current}
        onReopen={expired && threadRef.current ? () => onSwitch(threadRef.current!.id, false) : undefined}
        onLinkAction={(id) => void linkAgain(id)}
        onOpenAsTask={home && onSpinOff ? openAsTask : undefined}
        initialQuote={spinOff?.quote}
        onOpenTask={onOpenThread}
        onMemoryUndo={(id) => void undoMemory(id)}
        onForgetUndo={(id) => void undoForget(id)}
      />
    </>
  );
}
