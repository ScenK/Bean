// Node-free, part of `@bean/core/chat-transcript`: how the transcript's cards, plans and delegate runs move, as
// pure steps over its items. Nothing here mints an id itself: the caller passes `nextId`.
import { cardRecord, COORDINATION_WORDS, runEndState, type CardRecordState } from "./card-record.js";
import { SPROUT_UNKNOWN } from "./chat-transcript.js";
import type { ChatItem, NextId, PlanRunState, QueuedMessage } from "./chat-transcript.js";
import type { ProposedDelegate, TurnSource } from "./converse.js";
import { followUpRefusedText } from "./delegate-grant.js";
import { LIVE_AGENT_NAMES } from "./handoff.js";
import type { CliName } from "./launcher.js";
import type { LiveCli } from "./live-session.js";
import type { InteractivePlan } from "./plan-grant.js";
import { isPlanStateOver, restOfPlan, type PlanProgress } from "./plan-progress.js";
import { delegateOutcomeTurn, DESKTOP_DELEGATE_FINAL_MAX, type DelegateOutcome } from "./prompt.js";
import { RUN_ONCE_UNKNOWN } from "./sprout-trigger.js";

/** The started CLI session, for the delegate card's Copy chip: `label` is `claude · 3f2a…`,
 * `command` is `cd '<projectPath>' && claude --resume <id>`. Never put into chat text.
 * `sessionId` + `agent` are set only when the card may offer Continue live (a live CLI with its id
 * shape); the id is opaque to the renderer, which hands it back and main re-checks everything. */
export interface DelegateReceipt { label: string; command: string; sessionId?: string; agent?: LiveCli }

/** What happened to a delegate run, as its card and the chat learn it (the host's `DelegateEvent` adds the chat). */
export type DelegateUpdate =
  // projectPath/instruction label the avatar's status bubble (task-status.ts); chat ignores them.
  // `cli` = the agent it runs, for the chat's work (#1792); an older core omits it.
  // `continued` = a cardless continuation's card (#1113): this push is replayed after a remote
  // reconnect, so the chat gets the card (Stop, outcome) even when the chat reply carrying it was lost.
  | { taskId: string; type: "started"; cli?: CliName; projectPath: string; instruction: string; continued?: ProposedDelegate }
  | { taskId: string; type: "output"; line: string }
  // `granted` = the chat's live task grant (chat-sessions) anchors this run's session: its card may
  // say follow-ups continue it. `resumeRefused` = a cardless continuation couldn't resume — nothing ran.
  // `images` = absolute paths of images the agent generated (codex/agy, #1408) — paths only; the
  // renderer loads them through chatPreviewFile. An older shell ignores it.
  | { taskId: string; type: "done"; result: string; receipt?: DelegateReceipt; granted?: true; images?: string[] }
  // `final` = the agent's final message (trimmed; past HOST_DELEGATE_FINAL_MAX, its raw head+tail), for the outcome
  // turn to judge (#1131); `originalLength` = its length before that clip (set only when clipped).
  // `completionUnconfirmed` = claude answered but never exited and was stopped (DelegateUnconfirmedError):
  // no automatic follow-up may run on it.
  | { taskId: string; type: "failed"; message: string; final?: string; originalLength?: number; receipt?: DelegateReceipt; granted?: true; resumeRefused?: true; completionUnconfirmed?: true; images?: string[] }
  | { taskId: string; type: "cancelled"; final?: string; originalLength?: number; receipt?: DelegateReceipt; granted?: true;
    /** Its chat or window went, nobody pressed Stop: it gets no outcome turn (#1922). */
    teardown?: true };

/** A move of a chat's plan (the host's `PlanStateEvent` adds the chat). */
export interface PlanUpdate extends PlanRunState {
  planId: string;
  /** A command step that just settled (#1456): pushed once, on the next state push after it — the
   * chat shows its output's tail (collapsed on a pass, open on a fail). */
  command?: { stepId: string; exitCode: number; tail: string };
}

/** `settledTask` = a delegate outcome turn's task (#1132): the host admits a follow-up only for it. */
export type QueuedSend = { text: string; display?: string; source?: TurnSource; settledTask?: string };

/** A queued message's bubble: "Not read yet" while it waits (`beanQueued`), as agent mode shows a message the session hasn't read. */
export const queuedRow = (m: QueuedMessage, waiting: boolean): ChatItem => ({
  kind: "user", id: m.id, text: m.text, source: "typed", ...(waiting ? { beanQueued: true as const } : {}), ...(m.quote ? { quote: m.quote } : {}),
  ...(m.images?.length ? { images: m.images.map((i) => `data:${i.mimeType};base64,${i.data}`) } : {}),
  ...(m.pdf ? { pdf: { name: m.pdf.name, size: m.pdf.size } } : {}),
});

/** A chat continued in Discord starts no work here any more: every card still awaiting a tap expires. */
export const expirePending = (items: readonly ChatItem[]): ChatItem[] =>
  items.map((it) => ("state" in it && it.state === "pending" ? { ...it, state: "expired" } as ChatItem : it));

/** The rows a successful Continue in Discord appends: a `partial` note, then the pointer. */
export const continuedRows = (threadId: string, title: string, partial: boolean, nextId: NextId): ChatItem[] => [
  ...(partial ? [{ kind: "status" as const, id: nextId(), text: "The thread opened, but not everything carried over — see the thread.", tone: "error" as const }] : []),
  { kind: "continued", id: nextId(), surface: "discord", conversationId: threadId, title },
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

export type PlanItem = Extract<ChatItem, { kind: "plan" }>;

export const planEnded = (it: PlanItem): boolean =>
  it.state !== "pending" && it.state !== "starting" && (it.state !== "started" || !it.run || isPlanStateOver(it.run.state));

/** An expired plan its card can still pick up (#1643). */
export const planOffered = (it: PlanItem): boolean => it.planId !== undefined && it.run?.continuable === true;

/** The chat's plan that's starting or hasn't ended (#1456): work — the chat stays mounted (a release
 * would end it), Cmd+W tucks, and a window close asks first. */
export const activePlan = (items: readonly ChatItem[]): PlanItem | undefined =>
  items.findLast((it): it is PlanItem => it.kind === "plan" && (it.state === "starting" || (it.planId !== undefined && !planEnded(it))));

/** The active plan while it does something: starting, running a step, or finishing a paused step's command. */
export const executingPlan = (items: readonly ChatItem[]): PlanItem | undefined => {
  const it = activePlan(items);
  return it && (it.state === "starting" || it.run?.state === "running" || it.run?.active !== undefined) ? it : undefined;
};

/** How the active plan waits for the user, if it does. */
export const waitingPlan = (items: readonly ChatItem[]): "checkpoint" | "paused" | undefined => {
  const it = activePlan(items);
  const state = it?.state === "started" ? it.run?.state : undefined;
  return state === "checkpoint" || state === "paused" ? state : undefined;
};

/** A plan that waits for the user or expired doing so, as a shell with no window on its chat tells it. `step` is 1-based. */
export interface PlanNotice {
  planId: string; generation: number; stepId: string; step: number; state: "checkpoint" | "paused" | "expired"; expiresAt?: number; cause: "user" | "system";
}

/** What there is to tell about the chat's latest plan: `steps` and `run` are the plan's. */
export const planNoticeOf = (planId: string, steps: readonly { id: string }[], run: PlanRunState): PlanNotice | undefined => {
  const state = run.expired ? "expired" : run.state === "checkpoint" || run.state === "paused" ? run.state : undefined;
  const index = run.expired?.stepIndex ?? run.stepIndex;
  const step = index === null ? undefined : steps[index];
  if (!state || index === null || !step) return undefined;
  return { planId, generation: run.generation, stepId: step.id, step: index + 1, state, ...(run.expiresAt !== undefined ? { expiresAt: run.expiresAt } : {}), cause: run.cause };
};

/** `planNoticeOf` the chat's latest plan that ran. */
export const latestPlanNotice = (items: readonly ChatItem[]): PlanNotice | undefined => {
  const it = items.findLast((i): i is PlanItem => i.kind === "plan" && i.planId !== undefined);
  return it?.planId !== undefined && it.state === "started" && it.run ? planNoticeOf(it.planId, it.plan.steps, it.run) : undefined;
};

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
export const withReassigned = (it: PlanItem, e: Pick<PlanUpdate, "reassigned">): PlanItem => {
  const cliOf = (id: string): LiveCli | undefined =>
    e.reassigned?.find((r) => r.stepId === id)?.cli ?? it.run?.reassigned?.find((r) => r.stepId === id)?.from;
  return { ...it, plan: { ...it.plan, steps: it.plan.steps.map((s) => (s.kind === "delegate" ? { ...s, cli: cliOf(s.id) ?? s.cli } : s)) } };
};

/** The card a plan push is for: its own, or the one whose expired plan it continues. */
export const planCardFor = (items: readonly ChatItem[], e: PlanUpdate): PlanItem | undefined => {
  const of = (planId: string): PlanItem | undefined => items.find((it): it is PlanItem => it.kind === "plan" && it.planId === planId);
  return of(e.planId) ?? (e.replaces === undefined ? undefined : of(e.replaces));
};

/** A new plan that goes on from an interrupted one (#1793). `label` = its button, `note` = what to know first, `newNote` = the same on
 * the new card, whose steps count from 1. */
export interface PlanAgain { plan: InteractivePlan; label: string; note: string; newNote: string }

/** What `it` offers: only the chat's last plan, once it was cut off, and not when its card can still be picked up as it is.
 * The saved progress must be of exactly this card's steps. */
export function planAgain(it: PlanItem, items: readonly ChatItem[], p: PlanProgress | undefined): PlanAgain | undefined {
  if (!p || (it.planId ?? it.ranAs) !== p.planId || (p.state !== "interrupted" && p.state !== "failed") || planOffered(it) || !it.plan.steps[p.current]) return undefined;
  const { steps } = it.plan;
  if ([p.steps, p.statuses, p.rounds].some((x) => x.length !== steps.length)
    || steps.some((s, i) => p.steps[i]!.id !== s.id || p.steps[i]!.who !== (s.kind === "command" ? "command" : s.cli))) return undefined;
  const at = items.findIndex((x) => x.id === it.id);
  if (items.some((x, i) => i > at && x.kind === "plan" && x.state !== "cancelled" && x.state !== "expired")) return undefined;
  const { plan, why } = restOfPlan(it.plan, p.current);
  // A step that only waited for approval never ran.
  const noteFor = (step: number): string =>
    [why, p.statuses[p.current] === "pending" ? undefined : `Step ${step} may already have done some of this.`].filter(Boolean).join(" ");
  const step = p.current + 1;
  return { plan, label: why ? "Run the whole plan again" : `Continue from step ${step}`, note: noteFor(step), newNote: noteFor(why ? step : 1) };
}

/** The plan the status rail follows: the active one, then still that one (`last`) once it ends — so a
 * plan restored already ended never gets a rail. */
export const railPlan = (items: readonly ChatItem[], last: string | undefined): PlanItem | undefined =>
  activePlan(items) ?? items.find((it): it is PlanItem => it.kind === "plan" && it.id === last && planEnded(it));

/** The chat rows a plan push adds: a settled check's output (collapsed on a pass, open at its tail on a
 * fail), and one collapsed "Bean → Agent" row per agent dispatch (`lastKey` = the previous dispatch's). */
export function planRows(card: PlanItem, e: PlanUpdate, lastKey: string | undefined, beanName: string, nextId: NextId): { rows: ChatItem[]; key: string | undefined } {
  const rows: ChatItem[] = [];
  if (e.command) {
    const step = card.plan.steps.find((s) => s.id === e.command!.stepId);
    const lines = step?.kind === "command" ? step.command.split("\n") : [e.command.stepId];
    const cmd = `${lines[0]}${lines.length > 1 ? " …" : ""}`;
    const ok = e.command.exitCode === 0;
    rows.push({
      kind: "status", id: nextId(), tone: ok ? "done" : "error", details: [e.command.tail.trim() || "(no output)"],
      text: ok ? `Check passed — ${cmd}` : `Check failed (exit ${e.command.exitCode}) — ${cmd}`, ...(ok ? {} : { open: true as const }),
    });
  }
  const step = e.stepIndex === null ? undefined : card.plan.steps[e.stepIndex];
  if (e.state !== "running" || step?.kind !== "delegate" || e.active?.kind !== "delegate") return { rows, key: lastKey };
  // A new dispatch = another step, round or generation (a Resume re-sends); Bean's review keeps the key.
  const key = `${step.id}:${e.generation}:${e.steps[e.stepIndex!]?.rounds ?? 0}`;
  if (key !== lastKey) rows.push({ kind: "status", id: nextId(), tone: "info", text: `${beanName} → ${LIVE_AGENT_NAMES[step.cli]}`, details: [step.instruction] });
  return { rows, key };
}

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
  e: DelegateUpdate,
  nextId: NextId,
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
      ? [{ kind: "status", id: nextId(), text: followUpRefusedText("revoked"), tone: "info" }]
      : [{ kind: "delegate", id: nextId(), proposal: retryProposal(match.proposal), state: "pending", tail: [] }]),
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

/** How a Bean turn failed: the core answered with an error, or the call never came back. */
export type FailedTurn = { reply: string; actionsRan?: true } | { unreachable: string };

/** A failed Bean turn's error row (#1422), never a reply bubble: Try again only when the turn surely
 * did nothing — the core answered and no action tool ran. A call that never came back (`unreachable`)
 * or one that already ran an action offers Edit & resend, so a retry never repeats a side effect. */
export function failedTurnRow(id: string, turn: string, f: FailedTurn, doc?: string): ChatItem {
  const edit = "unreachable" in f || f.actionsRan === true;
  const text = "unreachable" in f ? f.unreachable : f.actionsRan ? `${f.reply} An action already ran, so check before you resend.` : f.reply;
  return { kind: "status", id, tone: "error", text, retry: { turn, ...(edit ? { edit: true as const } : {}), ...(doc ? { doc } : {}) } };
}

/** A stopped Bean turn's row (#1866). `edit` = words the user typed to Bean alone: it offers Edit & resend,
 * with a warning unless the core said no action started (an older remote core can't say). */
export function stoppedTurnRow(id: string, turn: string, edit: boolean, actionsRan?: boolean, unpinned?: string): Extract<ChatItem, { kind: "status" }> {
  const text = `Stopped by you.${unpinned ? ` 📄 ${unpinned} unpinned — drop it again to retry.` : ""}`;
  if (!edit) return { kind: "status", id, tone: "info", text };
  const warning = actionsRan === false ? "" : " An action may already have run, so check before you resend.";
  return { kind: "status", id, tone: "info", text: `${text}${warning}`, retry: { turn, edit: true } };
}

/** The status row offering Try again / Edit & resend (#1422, #1866), with its user turn: only the latest
 * failed or stopped Bean turn's, while that turn is still the chat's last — an older failure is never replayed.
 * Edit & resend only for words the user typed: a refilled loopback or skill prompt would go out as typed. */
export function retryRow(items: readonly ChatItem[]):
  { row: Extract<ChatItem, { kind: "status" }> & { retry: { turn: string; edit?: true; doc?: string } }; turn: Extract<ChatItem, { kind: "user" }> } | undefined {
  const turn = items.findLast((it): it is Extract<ChatItem, { kind: "user" }> => it.kind === "user");
  // By its turn, not just the newest row: an earlier turn's Stop may land after this one was given up.
  const row = turn && items.findLast((it) => it.kind === "status" && it.retry?.turn === turn.id);
  if (!turn || row?.kind !== "status" || !row.retry) return undefined;
  return row.retry.edit && turn.source !== "typed" ? undefined : { row: { ...row, retry: row.retry }, turn };
}

/** Run again: a new pending card after the settled one, prefilled with what it last ran (Start saved
 * the prompt, project, CLI and model on its proposal, effort on the item; a follow-up's card has its
 * own instruction and prompt) — always a fresh session. The old card is untouched. */
export function runAgainItems(items: ChatItem[], id: string, newCardId: string, lead: ChatItem): ChatItem[] {
  const old = items.find((it): it is Extract<ChatItem, { kind: "delegate" }> => it.kind === "delegate" && it.id === id);
  if (!old) return items;
  const next = addDelegateProposal([...items, lead], retryProposal(old.proposal), newCardId);
  return old.effort ? next.map((it) => (it.id === newCardId ? { ...it, effort: old.effort } : it)) : next;
}

/** What the user changed on a card before its tap. */
export type CardEdit =
  | { kind: "note"; title: string; body: string } | { kind: "skill"; name: string; body: string } | { kind: "send"; pick: string }
  | { kind: "delegate"; prompt: string; projectPath: string; cli?: CliName; model?: string; effort?: string }
  | { kind: "offer"; cli: LiveCli; projectPath: string; model?: string; effort?: string };

/** The card with the user's edits; the same card when it takes none (used already, another kind, a pick it doesn't offer). */
export function editCard(it: ChatItem, edits: CardEdit): ChatItem {
  if (!("state" in it) || it.state !== "pending") return it;
  if (it.kind === "note" && edits.kind === "note") return { ...it, note: { ...it.note, title: edits.title, body: edits.body } };
  if (it.kind === "skill" && edits.kind === "skill") return { ...it, skill: { ...it.skill, name: edits.name, body: edits.body } };
  if (it.kind === "send" && edits.kind === "send") return it.card.options.some((o) => o.id === edits.pick) ? { ...it, card: { ...it.card, pick: edits.pick } } : it;
  if (it.kind === "delegate" && edits.kind === "delegate") return commitDelegateStart([it], it.id, edits.prompt, edits)[0]!;
  if (it.kind === "offer" && edits.kind === "offer") return { ...it, offer: { ...it.offer, cli: edits.cli, projectPath: edits.projectPath, model: edits.model } };
  return it;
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
function delegateLoopback(instruction: string, e: DelegateUpdate): QueuedSend | undefined {
  const turn = (o: DelegateOutcome, display: string): QueuedSend => ({ text: delegateOutcomeTurn(instruction, o, DESKTOP_DELEGATE_FINAL_MAX), display, source: "loopback", settledTask: e.taskId });
  if (e.type === "done") return turn({ type: "done", result: e.result }, "📦 Delegate finished");
  if (e.type === "failed") return turn({ type: "failed", message: e.message, final: e.final, originalLength: e.originalLength }, "📦 Delegate failed");
  if (e.type === "cancelled" && !e.teardown) return turn({ type: "cancelled", final: e.final, originalLength: e.originalLength }, "📦 Delegate stopped");
  return undefined;
}

/** A continuation the host already started (`ConverseResult.continuedDelegate`): its running card,
 * with any of its events that arrived before the chat reply replayed onto it. */
export function continuedDelegateItems(
  c: { taskId: string; proposal: ProposedDelegate }, id: string, buffered: DelegateUpdate[], nextId: NextId,
): { items: ChatItem[]; loopbacks: QueuedSend[] } {
  const card: ChatItem = { kind: "delegate", id, proposal: c.proposal, state: "pending", tail: [], continued: true };
  return attachDelegateTaskId([card], id, c.taskId, c.proposal.instruction, buffered, nextId);
}

/** A continuation's `started` push (#1113) for a task this chat has no card for yet: its card. The push
 * is replayed after a remote reconnect, so the card (Stop, outcome) exists even if the chat reply that
 * named it was lost. Undefined = not a continuation, or the card already exists (replays are no-ops). */
export function adoptContinued(items: readonly ChatItem[], e: DelegateUpdate, id: string, nextId: NextId): ChatItem[] | undefined {
  if (e.type !== "started" || !e.continued) return undefined;
  if (items.some((it) => it.kind === "delegate" && it.taskId === e.taskId)) return undefined;
  return [...items, ...continuedDelegateItems({ taskId: e.taskId, proposal: e.continued }, id, [], nextId).items];
}

/** The chat reply's continuation lands after Bean's sentence: a card its push already made moves
 * there; otherwise the reply's own card (with its buffered events) is appended. */
export function placeContinued(next: ChatItem[], taskId: string, fresh: readonly ChatItem[]): ChatItem[] {
  const i = next.findIndex((it) => it.kind === "delegate" && it.taskId === taskId);
  return i < 0 ? [...next, ...fresh] : [...next.slice(0, i), ...next.slice(i + 1), next[i]!];
}

export function attachDelegateTaskId(
  items: ChatItem[],
  id: string,
  taskId: string,
  instruction: string,
  buffered: DelegateUpdate[],
  nextId: NextId,
): { items: ChatItem[]; loopbacks: QueuedSend[] } {
  let next = items.map((it) => (
    it.kind === "delegate" && it.id === id ? { ...it, state: "running" as const, taskId, proposal: { ...it.proposal, instruction } } : it
  ));
  const loopbacks: QueuedSend[] = [];
  for (const event of buffered) {
    const result = applyDelegateEventToItems(next, event, nextId);
    next = result.items;
    if (result.loopback) loopbacks.push(result.loopback);
  }
  return { items: next, loopbacks };
}

/** A sprout/todo card's `done`, split by how it ended (its settled outcome line). */
function doneState(result: string | undefined, started: boolean): CardRecordState {
  if (result === SPROUT_UNKNOWN) return "unknown";
  return started ? runEndState(result ?? "") : "didn't start";
}

/** How a settled sprout/todo card ended — its history record and its header status share it. */
export function sproutOutcome(it: Extract<ChatItem, { kind: "sprout" | "todo" }>): CardRecordState {
  if (it.kind === "todo") return doneState(it.result, true);
  return it.result === SPROUT_UNKNOWN || it.result === RUN_ONCE_UNKNOWN ? "unknown"
    : it.plan.action === "check" ? (it.failed ? "failed" : "checked")
    : doneState(it.result, it.jobId !== undefined);
}

const planRecordState = (s: NonNullable<PlanItem["run"]>["state"] | undefined): CardRecordState =>
  s === "done" ? "finished" : s === "failed" ? "failed" : s === "stopped" || s === "interrupted" ? "interrupted" : "running";

/** A confirm card as its one-line history record (#941), from the item's current state; any other
 * item → undefined. Only catalog names ride (sprout, skill) — never note/todo/send text, a delegate
 * instruction, a path or a result. */
export function cardItemRecord(it: ChatItem): string | undefined {
  switch (it.kind) {
    case "proposal":
      return cardRecord("run", it.state === "confirmed" ? "started" : it.state, it.run.skillName);
    case "delegate":
      return cardRecord("delegate", it.state === "done" ? "finished" : it.state, it.proposal.skillName);
    case "note":
      return cardRecord("note", it.state === "saving" ? "sending" : it.state); // core's record has no "saving"
    case "skill":
      return cardRecord("skill", it.state === "saving" ? "sending" : it.state, it.skill.name);
    case "offer":
      return cardRecord("live session", it.state);
    case "plan":
      // Never a step's instruction, command or the project path — only how far the plan got.
      return cardRecord("plan", it.state !== "started" ? it.state : planRecordState(it.run?.state));
    case "send":
      return cardRecord("send", it.state);
    case "coordination": // never the signal or group: a chat linked later shows this line to its thread
      return cardRecord(it.card.kind === "signal" ? "signal" : "group pause",
        it.state === "done" ? COORDINATION_WORDS[it.card.action].done.toLowerCase() as CardRecordState : it.state);
    case "routine":
      // A draft that can't be saved never waits on a tap: the brain must read it as failed.
      return cardRecord("sprout draft", it.card.problem ? "failed" : it.state, it.card.name);
    case "todo":
      return cardRecord("todo", it.state === "done" ? sproutOutcome(it) : it.state, it.todo.routine);
    case "sprout":
      return cardRecord("sprout", it.state !== "done" ? it.state : sproutOutcome(it), it.plan.routine);
    default:
      return undefined;
  }
}

/** The most of a row's `fallbackText`. */
export const FALLBACK_TEXT_MAX = 500;

/** What a client that doesn't know this kind of row shows instead (#1885): one plain text, code-built for a card. Undefined
 * for the kinds every client draws, and for a `summary`, which is never shown. */
export function fallbackTextOf(it: ChatItem): string | undefined {
  const text = ((): string | undefined => {
    switch (it.kind) {
      case "user": case "reply": case "working": case "status": case "summary": return undefined;
      case "post": case "dm": return it.text;
      case "memory": return `Remembered: ${it.saved.map((m) => m.text).join("; ")}`;
      case "forgot": return `Forgot — ${it.text}`;
      case "continued": return `Continued in Discord — ${it.title}`;
      case "task-link": return `Opened as its own chat — ${it.title}`;
      default: return cardItemRecord(it);
    }
  })();
  return text !== undefined && text.length > FALLBACK_TEXT_MAX ? `${text.slice(0, FALLBACK_TEXT_MAX - 1)}…` : text;
}
