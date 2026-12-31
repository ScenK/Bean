import { activePlan, COORDINATION_CHANGED, describePlanError, HOME_THREAD_ID, planAgain, composePrompt, OFF_RECORD_TODO, runOnceResultText, sproutCheckText, type CardEdit, type CardOutcome, type ChatItem, type CoordinationAnswer, type CoordinationCard, type ImageAttachment, type InteractivePlan, type Note, type NoteDraft, type PlanProgress, type ProposedDelegate, type ProposedNote, type ProposedTodo, type Skill, type SproutRunOnceResult, type SproutRunPlan, type StatusRow, type TranscriptAction, type WatchCheckResult } from "@bean/core";
import { OTHER_CHAT, ROOM_GONE, type ChatRoom, type ChatRoomStore } from "./chat-rooms.js";
import { argsOk, roomCardGuard, type RoomCard, type RoomCardReply } from "./contract.js";
import type { DelegateStartRequest } from "./delegate-tasks.js";
import type { SproutRunAnswer, TodoDispatchAnswer } from "./chat-sessions.js";
import { HOME_PLAN_REFUSED, PLAN_UNSAVED } from "./plan-tasks.js";
import type { SendResult } from "./destinations.js";
import type { RoutineDraftResult } from "./routine-drafts.js";
import { hashOf, saidBy, SENDS_KEPT } from "./room-turns.js";
import type { ClientId } from "./shell-ops.js";

// A confirm card's tap as the core runs it (#1924): the claim is saved before anything happens, so two computers never both
// run one card. The answer says the card is claimed; what came of it is a room change. See .memory/project-chat-rooms.md.

export interface CardRunner {
  /** `stored` = the ids this card's images already got, by position; it fills in the rest. */
  note: (draft: NoteDraft, images: ImageAttachment[], stored: string[]) => Promise<string>;
  /** Every note, the archived ones too. */
  notes: () => Promise<Note[]>;
  skill: (name: string, body: string) => Promise<void>;
  send: (proposalId: string, pick: string, chatId: string, live: () => boolean) => Promise<SendResult>;
  routine: (draftId: string, chatId: string, live: () => boolean) => Promise<RoutineDraftResult>;
  coordination: (id: string, kind: CoordinationCard["kind"], chatId: string) => Promise<CoordinationAnswer>;
  /** A skill `/` runs as a background agent, as it is now; undefined = there is none by that name. */
  terminalSkill: (name: string) => Promise<Skill | undefined>;
  /** Why a delegate can't start like this now, or undefined. */
  delegateRefusal: (req: Pick<DelegateStartRequest, "projectPath" | "cli" | "model" | "effort">) => Promise<string | undefined>;
  /** Starts it in window `k`'s chat; answers its task id. */
  delegate: (k: string, req: DelegateStartRequest) => Promise<string>;
  /** Why an offer can't start like this now. */
  offerRefusal: (chatId: string, choice: OfferChoice) => Promise<string | undefined>;
  /** Hands the chat to the agent. Never throws once it may run. */
  offer: (client: ClientId, k: string, chatId: string, choice: OfferChoice, instruction: string) => Promise<{ sessionId: string } | { error: string }>;
  /** Runs a sprout for the chat; its end comes back there. `keepBrief: false` = off the record. */
  sproutRun: (k: string, chatId: string, routine: string, keepBrief: boolean, force: boolean) => Promise<SproutRunAnswer>;
  sproutCheck: (routine: string, force: boolean) => Promise<WatchCheckResult>;
  sproutOnce: (routine: string, once: { at: string; replaces?: string }) => Promise<SproutRunOnceResult>;
  /** Runs card `cardId`'s plan. From the call on until it answers, a Stop for that card cancels it. */
  plan: (chatId: string, plan: InteractivePlan, cardId: string) => Promise<{ planId: string } | { error: string }>;
  /** How far the chat's last plan got. */
  planProgress: (chatId: string) => PlanProgress | undefined;
  /** `force` = past a hold: true for a new task, else the job id of the one this card queued. */
  todo: (k: string, chatId: string, todo: { routine: string; text: string }, mode: "run" | "queue", force?: true | string) => Promise<TodoDispatchAnswer | { reason: string }>;
}

type Card = Extract<ChatItem, { kind: "note" | "skill" | "send" | "routine" | "coordination" | "delegate" | "sprout" | "todo" | "offer" | "plan" }>;
const KINDS: ReadonlySet<ChatItem["kind"]> = new Set<Card["kind"]>(["note", "skill", "send", "routine", "coordination", "delegate", "sprout", "todo", "offer", "plan"]);
type DelegateCard = Extract<ChatItem, { kind: "delegate" }>;
type PlanCard = Extract<ChatItem, { kind: "plan" }>;
/** What a delegate's start was checked for, before its card is claimed: `problem` = it can't. `card` = the one a `/skill` tap makes. */
export interface Checked { problem?: string; card?: DelegateCard }
export type OfferChoice = Omit<Extract<CardEdit, { kind: "offer" }>, "kind">;
type Said = (text: string, tone: StatusRow["tone"]) => TranscriptAction;
const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const USED = "That card was already used.";
const STALE = "This note changed since Bean read it — ask again to redraft.";

/** How a card ends. It is offered again only when surely nothing happened; "unknown" = it may have. */
export const cardEnds = (said: Said) => {
  const settled = (id: string, outcome: CardOutcome): TranscriptAction => ({ type: "card", step: "settle", id, outcome });
  const offered = (id: string): TranscriptAction => ({ type: "card", step: "retry", id });
  const failed = (id: string, notice: string): TranscriptAction[] => [settled(id, { kind: "coordination", state: "failed", notice })];
  const sprout = (id: string, result: string, failed = false): TranscriptAction[] => [{ type: "sprout", step: "settle", id, state: "done", result, ...(failed ? { failed: true } : {}) }];
  return {
    noteSaved: (id: string, title: string): TranscriptAction[] => [settled(id, { kind: "note", state: "saved" }), said(`✓ Saved to Notes — "${title}"`, "done")],
    // The save is one transaction.
    noteFailed: (id: string, why: string): TranscriptAction[] => [offered(id), said(why.includes("changed since Bean read it") ? STALE : `Couldn't save the note: ${why}`, "error")],
    noteGone: (id: string, text: string): TranscriptAction[] => [offered(id), said(text, "error")],
    skillSaved: (id: string, name: string): TranscriptAction[] => [settled(id, { kind: "skill", state: "saved" }), said(`✓ Saved skill — "${name}"`, "done")],
    // The file is written in place, so a failed write may have left some of it.
    skillFailed: (id: string, why: string): TranscriptAction[] =>
      [why.startsWith("invalid skill name") ? offered(id) : settled(id, { kind: "skill", state: "unknown" }), said(`Couldn't save the skill: ${why}`, "error")],
    sent: (id: string, r: SendResult): TranscriptAction[] => (r.ok ? [settled(id, { kind: "send", state: "sent" }), said(`Queued → ${r.label}`, "done")]
      : [offered(id), said(`Couldn't send: ${r.error}`, "error")]),
    // The queue's file is written in place too.
    sendFailed: (id: string, why: string): TranscriptAction[] => [settled(id, { kind: "send", state: "unknown" }), said(`Couldn't send: ${why}`, "error")],
    routineSaved: (id: string, r: RoutineDraftResult): TranscriptAction[] => (r.ok ? [settled(id, { kind: "routine", state: "saved" }), said(`Saved sprout "${r.name}" — it's on.`, "done")]
      : r.partial ? [settled(id, { kind: "routine", state: "unknown" }), said(r.error, "error")] : [offered(id), said(`Couldn't save the sprout: ${r.error}`, "error")]),
    routineFailed: (id: string, why: string): TranscriptAction[] => [offered(id), said(`Couldn't save the sprout: ${why}`, "error")],
    // Its store used the card up, whatever the answer.
    coordinated: (id: string, r: CoordinationAnswer): TranscriptAction[] => ("done" in r ? [settled(id, { kind: "coordination", state: "done" })]
      : "changed" in r ? [{ type: "card", step: "retry", id, changed: { id: r.changed.id, card: r.changed, notice: COORDINATION_CHANGED } }] : failed(id, r.problem)),
    coordinationFailed: failed,
    sproutRan: (id: string, r: SproutRunAnswer): TranscriptAction[] => (r.blocked ? [{ type: "sprout", step: "hold", id, held: r.blocked }]
      : r.jobId ? [{ type: "sprout", step: "admit", id, jobId: r.jobId }] : sprout(id, r.reason ?? "Couldn't start")),
    sproutChecked: (id: string, plan: SproutRunPlan, r: WatchCheckResult): TranscriptAction[] => (r.blocked && r.newItems === 0 && !r.error
      ? [{ type: "sprout", step: "hold", id, held: r.blocked }] : sprout(id, sproutCheckText(r, plan.queuesNew), Boolean(r.error))),
    sproutScheduled: (id: string, plan: SproutRunPlan, r: SproutRunOnceResult): TranscriptAction[] =>
      (r.status === "scheduled" ? [{ type: "sprout", step: "settle", id, state: "scheduled", result: runOnceResultText(plan, r) }] : sprout(id, runOnceResultText(plan, r), true)),
    sproutFailed: (id: string, why: string): TranscriptAction[] => sprout(id, why, true),
    scheduleFailed: (id: string, why: string): TranscriptAction[] => sprout(id, `Not scheduled: ${why}`, true),
    todoHanded: (id: string, { routine, held }: ProposedTodo, mode: unknown, r: TodoDispatchAnswer | { reason: string }): TranscriptAction[] => {
      if (!("jobId" in r)) return [offered(id), said(r.reason, "error")];
      const result = r.outcome === "running" ? "Running only this task — its result comes back here."
        : r.outcome === "next" ? `${routine} is working on another task. Yours runs next, right after it.`
        : r.blocked ? `Queued — waiting on \`${r.blocked.on}\``
        : mode === "queue" && held ? `Queued — waiting on \`${held.on}\``
        : r.reason ? `${r.reason} — it's first in the queue; its result comes back here.`
        : `Queued${r.ahead ? ` · ${r.ahead} ahead` : ""} — I'll report here when it runs.`;
      return [settled(id, { kind: "todo", state: r.outcome === "running" ? "running" : "queued", jobId: r.jobId, result, ...(r.blocked ? { held: r.blocked } : {}) })];
    },
    offerStarted: (id: string, r: object): TranscriptAction[] =>
      [r && "error" in r ? { type: "card", step: "retry", id, error: String(r.error) } : settled(id, { kind: "offer", state: "started" })],
    offerFailed: (id: string, why: string): TranscriptAction[] => [{ type: "card", step: "retry", id, error: why }],
    planStarted: (id: string, r: { planId: string } | { error: string }): TranscriptAction[] =>
      ["error" in r ? { type: "plan", step: "error", id, error: r.error } : { type: "plan", step: "started", id, planId: r.planId }],
    planFailed: (id: string, error: string): TranscriptAction[] => [{ type: "plan", step: "error", id, error }],
    todoFailed: (id: string, why: string): TranscriptAction[] => [offered(id), said(`Couldn't hand over the task: ${why}`, "error")],
  };
};

const isRest = (local: RoomCard["local"]): local is { fromCardId: string } => local !== undefined && "fromCardId" in local;

/** What the card confirms can't be read from the request: only a card's own fields can be edited, only a note takes options. */
const problemWith = (it: Card, { do: act, edits, asNew, includeImages, local, create }: RoomCard, ephemeral: boolean): string | undefined => {
  if ((act === "queue" && it.kind !== "todo") || (act === "force" && it.kind !== "todo" && it.kind !== "sprout") || (edits && edits.kind !== it.kind) || create && it.kind !== "delegate" || (local && it.kind !== (isRest(local) ? "plan" : "delegate")) || (it.kind !== "note" && (asNew !== undefined || includeImages !== undefined))) return "That isn't something this card takes.";
  if (it.kind === "send") {
    const pick = edits?.kind === "send" ? edits.pick : it.card.pick;
    return pick === undefined ? "Pick a destination first." : it.card.options.some((o) => o.id === pick) ? undefined : "That destination wasn't on this card.";
  }
  if (it.kind === "routine") return it.card.problem;
  if (it.kind === "todo" && ephemeral) return OFF_RECORD_TODO;
  if (act === "force" && !(it.kind === "todo" ? it.todo.held?.canForce && (it.state === "pending" || it.jobId) : it.kind === "sprout" && !it.plan.once && it.plan.held?.canForce)) return "That can't run past a hold.";
  if (it.kind === "note" && includeImages && !it.images?.length) return "This note's images aren't here any more. Save it without them.";
  return undefined;
};

/** What a delegate card runs with: the user's edits, else what it offers. */
const choiceOf = (it: DelegateCard, { edits }: RoomCard): { prompt: string; projectPath: string; cli?: ProposedDelegate["cli"]; model?: string; effort?: string } => {
  if (edits?.kind === "delegate") {
    const { kind: _k, ...choice } = edits;
    return choice;
  }
  const { composedPrompt: prompt, projectPath, cli, model } = it.proposal;
  return { prompt, projectPath, ...(cli ? { cli } : {}), ...(model ? { model } : {}), ...(it.effort ? { effort: it.effort } : {}) };
};

const attachment = (url: string): ImageAttachment[] => {
  const at = url.indexOf(";base64,");
  return url.startsWith("data:") && at > 0 ? [{ mimeType: url.slice(5, at), data: url.slice(at + 8) }] : [];
};

export function createRoomCards(deps: {
  rooms: ChatRoomStore;
  runner?: CardRunner;
  /** Why nothing new can start now (a core update), or undefined. */
  refuse: () => string | undefined;
  /** The chat `k` works in, or views. */
  chatOf: (k: string) => string | undefined;
  said: Said;
  /** The room `k`'s request goes to, made when the chat is new; throws why not. `accepted` = something was taken there. */
  enter: (k: string, chatId: string, first: { title: string } & NonNullable<RoomCard["create"]>) => ChatRoom | undefined;
  accepted: (room: ChatRoom) => void;
  /** Runs a claimed delegate card's start: what it does to the card, and to the run's events that come first. */
  startCard: (room: ChatRoom, id: string, prompt: string, run: () => Promise<string>) => Promise<string>;
  /** The line above a card no answer of Bean brought. */
  lead: () => Extract<ChatItem, { kind: "reply" }>;
  /** Runs a claimed card's work: it holds the room before the first await, and `end` or `failed` say what became of it. */
  work: <T>(room: ChatRoom, run: () => Promise<T>, end: (r: T) => TranscriptAction[], failed: (why: string) => TranscriptAction[]) => Promise<T>;
}) {
  const { rooms } = deps;
  const ends = cardEnds(deps.said);
  const answered = new WeakMap<ChatRoom, Map<string, { hash: string; reply: RoomCardReply }>>();
  /** Image ids stored for a note card whose save failed, so its next try stores none twice. */
  const stored = new WeakMap<ChatRoom, Map<string, string[]>>();

  const saveNote = async (runner: CardRunner, room: ChatRoom, id: string, note: ProposedNote, images: ImageAttachment[], asNew: boolean): Promise<TranscriptAction[]> => {
    const kept = stored.get(room) ?? new Map<string, string[]>();
    stored.set(room, kept);
    const ids = kept.get(id) ?? [];
    kept.set(id, ids);
    const slug = asNew ? undefined : note.slug;
    try {
      await runner.note({
        title: note.title, body: note.body, project: note.project, source: "chat", slug,
        // A note Bean read this turn: refuse the save if it changed since (#1428).
        ...(slug !== undefined && note.baseVersion !== undefined ? { expectedVersion: note.baseVersion } : {}),
      }, images, ids);
      kept.delete(id);
      return ends.noteSaved(id, note.title);
    } catch (err) {
      const now = slug === undefined ? undefined : await runner.notes().catch(() => undefined);
      const was = now?.find((n) => n.slug === slug);
      if (!now || (was && !was.archivedAt)) return ends.noteFailed(id, errorText(err));
      // The note is gone: this chat isn't about it any more.
      if (room.noteSlug === slug) room.setNote(null);
      return ends.noteGone(id, was ? `"${was.title}" is archived — restore it in Notes, or use Save as new note.` : `"${note.title}" was deleted — use Save as new note.`);
    }
  };

  /** Does what the claimed card says. */
  const run = (runner: CardRunner, client: ClientId, k: string, room: ChatRoom, it: Card, req: RoomCard): Promise<unknown> => {
    const { id } = it;
    const live = (): boolean => rooms.peek(room.chatId) === room;
    switch (it.kind) {
      case "note":
        return deps.work(room, () => saveNote(runner, room, id, it.note, req.includeImages ? (it.images ?? []).flatMap(attachment) : [], req.asNew === true), (done) => done, (why) => ends.noteFailed(id, why));
      case "skill":
        return deps.work(room, () => runner.skill(it.skill.name, it.skill.body), () => ends.skillSaved(id, it.skill.name), (why) => ends.skillFailed(id, why));
      case "send":
        return deps.work(room, () => runner.send(it.card.id, it.card.pick!, room.chatId, live), (r) => ends.sent(id, r), (why) => ends.sendFailed(id, why));
      case "routine":
        return deps.work(room, () => runner.routine(it.card.id, room.chatId, live), (r) => ends.routineSaved(id, r), (why) => ends.routineFailed(id, why));
      case "delegate": {
        const { composedPrompt: prompt, projectPath, instruction, skillName, cli, model } = it.proposal;
        return deps.startCard(room, id, prompt, () => runner.delegate(k, {
          chatId: room.chatId, cardId: id, projectPath, prompt, instruction, ...(skillName ? { skillName } : {}), ...(cli ? { cli } : {}), ...(model ? { model } : {}), ...(it.effort ? { effort: it.effort } : {}),
        }));
      }
      case "sprout": {
        const { plan } = it;
        const force = req.do === "force";
        if (plan.once) return deps.work(room, () => runner.sproutOnce(plan.routine, { at: plan.once!.at, ...(plan.once!.replaces !== undefined ? { replaces: plan.once!.replaces } : {}) }), (r) => ends.sproutScheduled(id, plan, r), (why) => ends.scheduleFailed(id, why));
        if (plan.action === "check") return deps.work(room, () => runner.sproutCheck(plan.routine, force), (r) => ends.sproutChecked(id, plan, r), (why) => ends.sproutFailed(id, why));
        return deps.work(room, () => runner.sproutRun(k, room.chatId, plan.routine, !room.incognito, force), (r) => ends.sproutRan(id, r), (why) => ends.sproutFailed(id, why));
      }
      case "todo": {
        const { routine, text } = it.todo;
        const mode = req.do === "queue" ? "queue" : "run";
        return deps.work(room, () => runner.todo(k, room.chatId, { routine, text }, mode, req.do === "force" ? it.jobId ?? true : undefined), (r) => ends.todoHanded(id, it.todo, mode, r), (why) => ends.todoFailed(id, why));
      }
      case "offer":
        return deps.work(room, () => runner.offer(client, k, room.chatId, req.edits as OfferChoice, it.offer.instruction), (r) => ends.offerStarted(id, r), (why) => ends.offerFailed(id, why));
      case "plan":
        return deps.work(room, () => runner.plan(room.chatId, it.plan, id), (r) => ends.planStarted(id, r), (why) => ends.planFailed(id, why));
      case "coordination":
        return deps.work(room, () => runner.coordination(it.card.id, it.card.kind, room.chatId), (r) => ends.coordinated(id, r), (why) => ends.coordinationFailed(id, why));
    }
  };

  /** The card a `/skill` tap makes, from the core's own copy of the skill. */
  const skillCard = async (runner: CardRunner, req: RoomCard, { skillName, rest }: { skillName: string; rest: string }): Promise<Checked> => {
    const skill = await runner.terminalSkill(skillName);
    if (!skill) return { problem: `There's no skill "${skillName}" that runs as a background agent.` };
    const instruction = `${skill.name}${rest ? ` — ${rest}` : ""}`;
    return { card: { kind: "delegate", id: req.cardId, state: "pending", tail: [], proposal: { projectPath: "", instruction, skillName: skill.name, composedPrompt: composePrompt(skill, rest) } } };
  };
  const check = async (runner: CardRunner, req: RoomCard, it: DelegateCard | undefined): Promise<Checked> => {
    const made: Checked = it || !req.local || isRest(req.local) ? {} : await skillCard(runner, req, req.local);
    const card = it ?? made.card;
    if (!card) return made;
    const problem = await runner.delegateRefusal(choiceOf(card, req));
    return problem === undefined ? made : { problem };
  };

  /** The card for what is left of the interrupted plan on card `from`, from what the core has of it; undefined = it can't go on. */
  const restCard = (runner: CardRunner, room: ChatRoom, id: string, from: string): PlanCard | undefined => {
    const { items } = room.state;
    const it = items.find((x): x is PlanCard => x.kind === "plan" && x.id === from);
    if (!it || activePlan(items) || describePlanError(it.plan) !== null) return undefined;
    const again = planAgain(it, items, runner.planProgress(room.chatId));
    return again && describePlanError(again.plan) === null ? { kind: "plan", id, plan: again.plan, state: "pending", ...(again.newNote ? { note: again.newNote } : {}) } : undefined;
  };

  /** Synchronous up to the claim, so a second tap finds the card used. A delegate's start is checked first, which waits: then all
   * of this runs again, on what is true by then. `key` = the window's chat; it throws once that one is gone. */
  const confirm = (client: ClientId, key: () => string, req: RoomCard, checked?: Checked): RoomCardReply | Promise<RoomCardReply> => {
    const { runner } = deps;
    const k = key();
    let room = rooms.open(req.chatId);
    if (room ? !rooms.allows(room, k) || (req.incarnation !== undefined && req.incarnation !== room.incarnation) : !req.local || !req.create) return { accepted: false, reason: ROOM_GONE };
    const no = (reason: string, actedBy?: Card["actedBy"]): RoomCardReply => ({ ...room?.cursor, accepted: false, reason, ...(actedBy ? { actedBy } : {}) });
    if ((deps.chatOf(k) ?? req.chatId) !== req.chatId) return no(OTHER_CHAT);
    const id = `${client}:${req.clientMsgId}`;
    const hash = hashOf(saidBy(req));
    const before = room && answered.get(room)?.get(id);
    if (before) return before.hash === hash ? before.reply : no("That request id was already used for something else.");
    const latched = deps.refuse();
    if (latched !== undefined) return no(latched);
    const find = (): ChatItem | undefined => room?.state.items.find((x) => x.id === req.cardId);
    const from = isRest(req.local) ? req.local.fromCardId : undefined;
    const there = find();
    // The chat's own card says what runs; naming a source for it would only look checked.
    if (from !== undefined && there && "state" in there && there.state === "pending") return no("That card is in this chat already — start it as it is.");
    const it = there ?? (from === undefined ? checked?.card : runner && room && restCard(runner, room, req.cardId, from));
    if (!it && from !== undefined) return no("That plan can't go on from here any more — ask Bean for a new one.");
    if (!it && !req.local) return no("That card isn't in this chat any more.");
    // The others have calls of their own: a skill run is a message (`roomSend`).
    const takes = (x: ChatItem | undefined): x is Card | undefined => x === undefined || KINDS.has(x.kind);
    if (!runner || !takes(it)) return no("That card can't be confirmed this way.");
    // A todo that waits in the queue still takes its one run past the hold.
    if (it && it.state !== "pending" && !(it.kind === "todo" && it.state === "queued" && req.do === "force")) return no(USED, it.actedBy);
    const problem = it && problemWith(it, req, room?.ephemeral === true);
    if (problem !== undefined) return no(problem);
    if (it?.kind === "plan") {
      if (req.incarnation === undefined) return no(ROOM_GONE);
      if (req.chatId === HOME_THREAD_ID) return no(HOME_PLAN_REFUSED);
      if (room?.ephemeral) return no(PLAN_UNSAVED);
    }
    if (it?.kind === "offer") {
      if (req.incarnation === undefined) return no(ROOM_GONE);
      if (req.edits?.kind !== "offer") return no("Pick an agent first."); // the card shows which, so the tap says it
      if (!checked) return runner.offerRefusal(req.chatId, req.edits).then((problem) => confirm(client, key, req, problem === undefined ? {} : { problem }));
      if (checked.problem !== undefined) return no(checked.problem);
    }
    if (!it || it.kind === "delegate") {
      if (!checked) return check(runner, req, it).then((c) => confirm(client, key, req, c));
      if (checked.problem !== undefined) return no(checked.problem);
      if (!it) return no("That card isn't in this chat any more.");
      if (room?.refusal) return no("This chat can't be changed here now.");
      try { // also for a chat that is there: the run is this window's
        room = deps.enter(k, req.chatId, { title: it.proposal.instruction, ...req.create });
      } catch (err) {
        return no(errorText(err));
      }
    }
    if (!room) return no(ROOM_GONE);
    const made = find() === undefined;
    const actedBy = rooms.deviceOf(k);
    const by = actedBy ? { actedBy } : {};
    const claims: TranscriptAction[] = [];
    if (it.kind === "delegate") {
      if (made) claims.push({ type: "delegate", step: "propose", id: it.id, lead: deps.lead(), proposal: it.proposal });
      const { prompt, ...choice } = choiceOf(it, req);
      claims.push({ type: "delegate", step: "starting", id: it.id, prompt, choice, ...by });
    } else if (it.kind === "plan") {
      if (made) claims.push({ type: "card", step: "propose", cards: [it] });
      claims.push({ type: "plan", step: "starting", id: it.id, ...by });
    } else if (it.kind === "sprout") claims.push({ type: "sprout", step: "claim", id: it.id, ...by });
    else claims.push({ type: "card", step: "claim", id: it.id, ...by, ...(req.edits ? { edits: req.edits } : {}) });
    const r = room.ephemeral ? claims.map((a) => room!.apply(a)).at(-1)! : room.commit(claims, () => {});
    if (!r.ok) {
      if (r.refused === "closed") return { accepted: false, reason: ROOM_GONE };
      const reason = "This chat couldn't be saved, so nothing ran.";
      if (rooms.saved(room)) return no(reason);
      rooms.discard(room); // a new chat that can't be saved isn't one
      return { accepted: false, reason };
    }
    if (!r.changed) return no(USED);
    if (made) deps.accepted(room);
    void run(runner, client, k, room, find() as Card, req).catch((err: unknown) => console.error("bean: a card's confirm failed", req.chatId, err));
    const reply: RoomCardReply = { ...room.cursor, accepted: true };
    const kept = answered.get(room) ?? new Map<string, { hash: string; reply: RoomCardReply }>();
    answered.set(room, kept.set(id, { hash, reply }));
    if (kept.size > SENDS_KEPT) kept.delete(kept.keys().next().value!);
    return reply;
  };
  return { confirm };
}
export type RoomCards = ReturnType<typeof createRoomCards>;

/** `roomCard`, as clients call it. `key` = the chat window `client` may act for; it throws for any other. */
export const buildRoomCardHandler = (cards: RoomCards, key: (client: ClientId, mountId: unknown) => string) =>
  (client: ClientId, req: RoomCard): RoomCardReply | Promise<RoomCardReply> => {
    if (!argsOk([roomCardGuard], [req])) throw new Error("malformed room request");
    return cards.confirm(client, () => key(client, req.mountId), req);
  };
