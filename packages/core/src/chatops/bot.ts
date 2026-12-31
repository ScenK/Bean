import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import type { ChatopsActivitySink } from "./activity.js";
import { converse, speakerLine, type ChatTurn, type ConverseDeps, type ConverseResult, type RoutineAuthoring, type ImageAttachment, type ProposedDelegate, type ProposedLiveSession, type ProposedNote, type ProposedSend } from "../converse.js";
import { makeGenerateImageTool, type ImageGenDeps } from "../image-gen.js";
import { composePrompt, delegateOutcomeRecord, delegateOutcomeTurn, DESKTOP_DELEGATE_FINAL_MAX, sproutFailureAsk, trimDelegateFinal, type DelegateOutcome } from "../prompt.js";
import { stageImages } from "../stage-images.js";
import { pickerSkills } from "../usage-sections.js";
import { makeMemoryTools, saveScope } from "../memory/tools.js";
import { extractMemories, memoryCategories } from "../memory/extract.js";
import { makeReminderTools, reminderInConversation, reminderSetLine } from "./reminder-tools.js";
import { makeTodoTools } from "./todo-tools.js";
import { makeBackgroundWorkTool } from "../background-work.js";
import { awarenessView } from "../sprout-awareness.js";
import { makeSproutReadTools } from "../sprout-read-tools.js";
import { searchChatsTool } from "../chat-search.js";
import { searchMemoriesTool } from "../memory/search.js";
import { HOME_THREAD_ID } from "../desktop-chats.js";
import type { Dispatch } from "../dispatch-store.js";
import {
  caseClash, chatRoutineProblem, definitionSnapshot, isCoordinated, OWNER_COORDINATION, draftNames, hasEnded, isArchived, ownerApproved, todoRunHint, unreadableNameProblem, type Routine, type RoutineState, type NotifyVia,
} from "../routine-store.js";
import { destinationLabel, matchDestination, type Destination, type DestinationKey } from "../destinations.js";
import type { OutboxMessage } from "../outbox.js";
import { plantSeedTool, resolveSeedTool, snoozeLine, snoozeSeedTool, type MindItem, type PlantOutcome } from "../mind-store.js";
import { muteEventTool, mutedLine, type ScheduleEvent } from "../pulse-schedule.js";
import { findLiveSprout, planSproutOnce, setSproutEnabled, setSproutEnabledTool, type SproutExtendResult, type SproutPauseRequest, type SproutPauseResult } from "../sprout-switch.js";
import type { TodoItem } from "../todo-store.js";
import { answerCard, answerTodoText } from "../sprout-answers.js";
import type { CoordinationAnswer, CoordinationCard, CoordinationCards } from "../coordination-cards.js";
import type { SproutRunFacts, SproutExtendClient, SproutOnceClient, SproutPauseClient, SproutReplaceClient, SproutTriggerClient } from "./sprout-bridge.js";
import { homeDestination, planSproutRun, runOnceResultText, sproutCheckText, type HomeDms, type SproutRunBlock } from "../sprout-trigger.js";
import { CARD_LEAD, cardRecord, COORDINATION_CHANGED, COORDINATION_WORDS, type CardRecordKind, type CardRecordState } from "../card-record.js";
import type { SproutRunProposalStore } from "./sprout-run-proposals.js";
import type { SendProposalStore } from "./send-proposals.js";
import { cancelReminder, describeRepeat } from "../reminders.js";
import { availableModels } from "../models.js";
import type { Skill, Project, Proactivity } from "../types.js";
import type { Persona } from "../persona.js";
import { speakerLabel, OWNER_SUBJECT, type Memory } from "../memory/memory.js";
import type { RecallScope } from "../memory/store.js";
import type { CliName } from "../launcher.js";
import { cliOffersModel, resolveWireModel, type CliModels } from "../cli-models.js";
import { OPENCODE_BROWSER_REFUSAL, type DelegateRequest } from "../delegate.js";
import {
  createGrant, followUpNote, followUpRefusedNote, followUpRefusedText, GRANT_MISMATCH_TEXT, matchFollowUp, matchGrant,
  refreshGrant, reserveFollowUp, revokeGrant, type DelegateGrant,
} from "../delegate-grant.js";
import type { TurnCap } from "./turn-cap.js";
import { BAD_SESSION_ID, isLiveSessionId, isValidSessionId, resumeCommand, type DelegateRunRow, type ResumableRun } from "../delegate-runs.js";
import { LIVE_CLIS, isLiveCli, type LiveCli } from "../live-session.js";
import { TURN_QUEUE_FULL } from "../turn-live-session.js";
import { LIVE_AGENT_NAMES } from "../handoff.js";
import { CHATOPS_COMMANDS } from "./commands.js";
import { createOpenCards, type CardState, type OpenCard } from "./open-cards.js";
import { BLOCKED_IN_DM, lastSaidLine, skillBrowserChange, TODO_HELD_MEMBER, todoHeldOwner, type CardBuilders, type NoContinueReason, type NoteChange, type NoteResultCardInput } from "./cards-api.js";
import { formatAmbientBlock, formatCarriedBlock, formatRepliedBlock, REPLIED_UNAVAILABLE, type AmbientMessage, type RepliedMessage } from "./ambient.js";
import { memoryUpdatesFor, resolveCliModel } from "./resolve.js";
import { insertTurn, type ConversationStore } from "./conversation.js";
import type { ChatopsSurface, ConversationCatalog, ConversationPlace } from "./catalog.js";
import { MAIN_CONVERSATION_ID } from "../main-conversation.js";
import { bindingFor, getBinding, insertBinding, type Binding } from "../conversation-bindings.js";
import { openDb } from "../db.js";
import { MAX_DESK_TEXT, liveImagesDirFor, type BoundLive, type BoundLiveEvent, type BoundAnswer, type HostBoundClient, type DeskAckResult, type DeskContinueBody, type DeskContinueLinkBody, type DeskContinueResult, type DeskRefusal, type ReleaseAckResult } from "./desk.js";
import type { DeviceKind } from "../chat-transcript.js";
import { deskExcerpt, deskHeader, quoteBlock } from "./quote-block.js";
import { boundMainLog, formatSummaryBlock, maybeCompact } from "./compact.js";
import { MAX_INSTRUCTION_CHARS, type PendingProposal, type ProposalStore } from "./proposals.js";
import type { NoteProposalStore } from "./note-proposals.js";
import type { NoteArchiveProposalStore } from "./note-archive-proposals.js";
import type { TodoProposalStore } from "./todo-proposals.js";
import type { SkillProposalStore } from "./skill-proposals.js";
import {
  ownerDraftNotice, parseRoutineCommand, routineCardInput, routineListText, type RoutineCommand, type RoutineProposalStore,
} from "./routine-proposals.js";
import { listNotesTool, NoteChangedError, retrieveNoteTool, type Note, type NoteDraft } from "../note-store.js";
import { attachNoteImages } from "../note-images.js";
import { systemControlTool } from "../system-control.js";
import type { RunAuditMeta, RunDelegateFn, RunMeta, RunRegistry } from "./runs.js";
import type { AuditPerson } from "../run-audit.js";
import { LiveSessionProposalStore, type PendingLiveSession } from "./live-session-proposals.js";
import { LiveSessionRegistry } from "./live-sessions.js";
import { createLiveRenderer, deliverImage, type LiveRenderer, type LiveSessionSink } from "./live-render.js";
import {
  atLeast, can, cardActionNeeds, cardTapRefusal, dmAllowed, dmRefusal, needs, parseRoleCommand, refusal, roleLine,
  ownerApprovalRefusal, routineDraftRefusal,
  type Capability, type Role, type Roles,
} from "./roles.js";
import { makeAmbientCapture, type AmbientLine } from "./ambient-capture.js";
import { dispatchReaction, type ReactionEvent, type ReactionOutcome } from "./reactions.js";
import { makeDmEpisodes } from "./dm-episodes.js";
import { awayLine, awayRefusal, awayReminder, awaySuggestion, parseAwayCommand, runAwayCommand, type Away } from "./away.js";
import { makeAwayPrepare } from "./away-prepare.js";
import {
  canonicalProjectPath, isSkillAllowedForProject, isSproutAllowed, noProjectsHere, parseExposeCommand, PROJECT_NOT_OPEN, resolveChannelProjects,
  scopedOptions, type ChannelProjects,
} from "./channel-projects.js";
import { NOT_CHATTY, formatMuteEnd, makeChimeIn, parseChatterCommand, type Chatter, type ChatterCommand, type ChimeInFx } from "./chatter.js";

/** Only messages that explicitly address the bot (DM, @mention, or reply-to-bot) reach
 * onMessage — surfaces keep untagged channel chatter as ambient context instead. */
export interface IncomingMessage {
  conversationId: string;
  text: string;
  /** Set when `text` also carries non-typed content (Discord appends audio transcripts, which may
   * be a third party's recording): only this part is the sender's own words for remember.
   * Absent = all of `text` was typed. */
  typedText?: string;
  fromId: string;
  /** Teams' AAD object id — the owner may be configured by either id. */
  fromAltId?: string;
  fromName: string;
  /** Admin scope: the channel or group chat (a thread's parent channel), not the thread.
   * Absent = no admins apply. Ignored for DMs, which never have admins. */
  scopeId?: string;
  /** A 1:1 DM with the bot (the guest-DM gate applies). */
  direct: boolean;
  /** @mentions (excluding the bot) with display names — `add-admin` / `remove-admin` targets. */
  mentions?: { id: string; name: string }[];
  /** User-ids @mentioned in this message (excluding the bot), if the surface supplies them —
   * used by the live-session `+driver`/`-driver` commands. Surfaces that omit it can't use
   * mention-based co-driver management. */
  mentionedIds?: string[];
  /** Human channel label for the desktop status bubble ("#general", "DM"); never message text. */
  channelName?: string;
  /** Image attachments (image/*, ≤10MB) already downloaded by the surface — attached to this
   * turn only; history keeps a text placeholder. */
  images?: ImageAttachment[];
  /** The message this one replies to, if any. Context only: it never feeds `text`/`typedText`,
   * command parsing, remember citations, or the role check. */
  repliedTo?: RepliedMessage;
  /** The live session (`LiveSessionRegistry.generation`) the surface saw capturing this
   * conversation, before its downloads. If that session ended (or was replaced) meanwhile, the
   * message is dropped — it was meant for that session, never for a Bean turn. */
  liveRun?: string;
  /** The surface's id of this message, for a quote-reply to it (#1295). Absent = no quote. */
  replyToId?: string;
}

/** A shared chat's notification target (#1295): the requester to @mention and the message to
 * quote-reply. Never sent in a 1:1 DM. Surfaces that can't mention or quote ignore it. */
export interface NotifyOptions {
  mention?: { id: string; name: string };
  replyToId?: string;
}

/** The delegate-outcome send: `postResult` (with the notify target, if any), else plain `post`. */
const postResultTo = (fx: BotEffects, text: string, notify?: NotifyOptions): Promise<void> =>
  !fx.postResult ? fx.post(text) : notify ? fx.postResult(text, notify) : fx.postResult(text);

/** A non-DM requester's notify target; undefined in a 1:1 DM. */
const notifyOf = (direct: boolean | undefined, id: string, name: string, replyToId?: string): NotifyOptions | undefined =>
  direct ? undefined : { mention: { id, name }, ...(replyToId ? { replyToId } : {}) };

const withNotify = (notify: NotifyOptions | undefined): { notify?: NotifyOptions } => (notify ? { notify } : {});

const NO_RUN_RECORD = "I have no record of that run.";
/** A linked thread's host-held session is gone (#1585): never a Bean answer to the line that hit it. */
export const HOSTED_ENDED = "The session just ended — say `continue` to reopen it on the Mac, or keep chatting with Bean.";
const liveBusyLine = (cli: LiveCli): string => `A ${cli} session is already running here — \`stop\` it first.`;

export interface CardAction {
  conversationId: string;
  /** Surface user-id of whoever tapped the card — the role check's identity (empty = guest), and
   * the live-session start path's session owner. */
  fromId: string;
  fromAltId?: string;
  /** Admin scope of the tapped card's channel (see IncomingMessage.scopeId). */
  scopeId?: string;
  fromName: string;
  /** The tapped card's conversation as the surface sees it — feeds the owner's conversation
   * catalog when a live session starts. Absent = not catalogued. */
  place?: ConversationPlace;
  /** The tapped card is in a real 1:1 DM with the bot — derived by the adapter (Teams `isDirect`,
   * Discord `isDMBased()`), never from an absent `scopeId`. Send actions refuse unless true. */
  direct?: boolean;
  value: {
    beanAction?: string; proposalId?: string; projectPath?: string; runId?: string; cli?: string; model?: string; skillName?: string;
    steering?: string; instruction?: string;
    /** A send card's picked option id (Teams' ChoiceSet, Discord's select) — re-checked against the proposal. */
    destination?: string;
  };
}

export interface BotEffects {
  /** `opts` (#1295): only on a delegate card's lead in a shared chat — mention its requester. */
  reply: (text: string, opts?: NotifyOptions) => Promise<void>;
  postCard: (card: object) => Promise<string>;
  updateCard: (activityId: string, card: object) => Promise<void>;
  post: (text: string) => Promise<void>;
  /** Ambient channel messages (not addressed to Bean) since the given epoch ms, oldest first. */
  fetchRecent?: (sinceMs: number) => Promise<AmbientMessage[]>;
  /** Post a plain-text message and return its id; edit it in place. The live-session stream
   * sink uses these. Optional: surfaces that omit them fall back to postCard/updateCard with
   * `{content}` (correct on Discord, whose postCard takes plain message options — but NOT on
   * Teams, where postCard is adaptive-card-only, so Teams must supply real text effects here). */
  postStream?: (text: string) => Promise<string>;
  editStream?: (id: string, text: string) => Promise<void>;
  /** Fire a one-shot "typing…" indicator. The live-session sink pings this repeatedly while a
   * turn runs so the surface shows Bean working during the agent's think/stream gap. Optional. */
  sendTyping?: () => void;
  /** Deliver a local file (generated image) to the conversation. Optional: surfaces without it
   * get a plain-text path notice instead. */
  sendFile?: (path: string, caption?: string) => Promise<void>;
  /** Deliver a delegate run's result — the late answer to an earlier turn. Optional, falls back
   * to `post`; Discord uses it to speak the result when that turn was a voice message. Not
   * `reply`: Teams' reply rides the original turn context, long gone by the time a run ends. */
  postResult?: (text: string, opts?: NotifyOptions) => Promise<void>;
  /** A public receipt (a real admin change) on surfaces where `reply` may be private. Optional,
   * falls back to `reply`. */
  announce?: (text: string) => Promise<void>;
}

export interface TeamsBotDeps {
  chat: ConverseDeps["chat"];
  model: string;
  /** Recall by meaning for turns and chime-ins (core makeRankByMeaning); absent = keyword recall. */
  rankByMeaning?: ConverseDeps["rankByMeaning"];
  loadSkills: () => Promise<Skill[]>;
  loadProjects: () => Promise<Project[]>;
  loadPersona: () => Promise<Persona>;
  /** Scoped like core's loadMemories: absent = all, `null` = household-shared only, an id (or
   * list) = shared plus those speakers' private facts. */
  loadMemories: (subject?: string | string[] | null, scope?: RecallScope) => Promise<Memory[]>;
  /** Every id the owner's private facts live under, across surfaces (core `ownerSubjectIds`).
   * The owner's DM recalls and dedupes against all of them; absent = just the speaker's id. */
  ownerSubjectIds?: () => Promise<string[]>;
  loadModelMemory: () => Promise<Record<string, string>>;
  saveModelMemory: (m: Record<string, string>) => Promise<void>;
  detectClis: () => CliName[];
  cliModels: CliModels[]; // clis.json (repo default + ~/.bean override), refilled in place on edit
  runs: RunRegistry;
  proposals: ProposalStore;
  noteProposals: NoteProposalStore;
  /** Persists a confirmed note to the shared bean.db (server injects the db path). */
  saveNote: (draft: NoteDraft) => Promise<string>;
  /** Stores one image in bean.db's note_images (server injects the db path). Enables carrying
   * chat images into a saved note and the generate_image embed hint; omit to disable both. */
  saveNoteImage?: (bytes: Uint8Array) => Promise<string>;
  /** FTS5 search over saved notes (server injects the db path); backs retrieve_note. */
  searchNotes: (query: string) => Promise<Note[]>;
  /** Every live note (server injects the db path); backs list_notes and opening a note by title. */
  loadNotes: () => Promise<Note[]>;
  /** Confirm-first propose_note_archive: the pending archive, the archive itself (false = already
   * archived or gone) and the receipt's Restore (never creates — see restoreNoteOutcome). */
  noteArchiveProposals: NoteArchiveProposalStore;
  archiveNote: (slug: string) => Promise<boolean>;
  restoreNote: (slug: string) => Promise<"restored" | "live" | "missing">;
  todoProposals: TodoProposalStore;
  /** Queues a confirmed todo (server injects the db path + routine validation). `createdBy` set =
   * a non-owner's todo: the routine must be `memberTodoEligible` and the row is stamped with it.
   * Returns the routine queued on (for the receipt's "when"). */
  queueTodo: (routine: string, text: string, createdBy?: string) => Promise<Routine | void>;
  /** Queues a confirmed todo with its dispatch row (#923), so its result is posted back to `report`
   * (`channel` absent = the owner's DM) when it runs. `front` = Run now (ahead of every queued todo).
   * Absent = queued todos don't report back. */
  queueTodoDispatch?: (t: { routine: string; text: string; createdBy?: string; front?: boolean; answer?: boolean }, report: { channel?: string; actor?: string })
    => Promise<{ routine?: Routine; jobId: string; ahead: number }>;
  /** A routine's pending todos, for the card's "N ahead in queue". */
  pendingTodos?: (routine: string) => Promise<number>;
  /** Names of routines with todoDriven=true — gates the propose_todo tool. `member` = only
   * `memberTodoEligible` ones (no delegate or command steps). */
  listTodoRoutines: (member: boolean) => Promise<string[]>;
  /** Backs list_todos / cancel_todo: `createdBy` set = only that speaker's rows (SQL-filtered). */
  listOpenTodos: (createdBy?: string) => Promise<TodoItem[]>;
  cancelTodo: (id: string, createdBy?: string) => Promise<boolean>;
  /** Backs background_work (#924): bean.db, the sprouts' state file, and this conversation's
   * dispatches (`conversation` absent = the owner DM). Absent = the tool isn't offered. */
  backgroundWork?: { file: string; stateFile: string; dispatches: (conversation?: string) => Dispatch[] };
  skillProposals: SkillProposalStore;
  /** Persists a confirmed skill draft to the user's ~/.bean/skills (server injects the dir). */
  saveSkill: (name: string, body: string) => Promise<void>;
  /** Insert-only add of new facts — never lose a concurrent writer's addition (see
   * memory/store.ts's appendMemories doc comment). */
  appendMemories: (additions: Memory[]) => Promise<void>;
  /** Idempotent per-id delete (remember card's Forget button, forget_memory tool). `subject`
   * set = only that speaker's private rows may go (non-owners); absent = any row (the owner). */
  deleteMemories: (ids: string[], subject?: string) => Promise<string[]>;
  /** Share button on a private receipt: only the row's author (`actor`; the owner's list of
   * subjects, a member's own id) can make it household-shared. */
  shareMemory: (id: string, actor: string | readonly string[]) => Promise<number>;
  /** Checks the dream pass after a DM episode saved rows (core `maybeDream`; never throws). Absent = never. */
  dream?: (llm: { chat: ConverseDeps["chat"]; model: string }) => Promise<unknown>;
  /** Config `autoMemory`, read per turn (no restart): gates DM auto-capture only, never the
   * explicit remember/forget tools. Absent = off. */
  autoMemoryEnabled?: () => Promise<boolean>;
  /** DM episode lull timers (#1213) and confirm-card deadlines (#1720); tests inject one to fire them. Default setTimeout. */
  setTimer?: (fn: () => void, ms: number) => () => void;
  conversations: ConversationStore;
  /** The owner's continuable conversations (owner DMs, owner-started live sessions) for the
   * desktop. Omit = nothing catalogued. */
  catalog?: ConversationCatalog;
  /** One conversation (#998): once `cutover()` (the main log's marker, #997) holds, the owner's
   * real 1:1 DM keeps its model history in the main conversation's log, tagged `surface`. Absent =
   * never (every DM keeps its own history). */
  mainLog?: { surface: ChatopsSurface; cutover: () => boolean };
  /** Cross-DM mirror (#1188): an owner `direct` turn on the main log and Bean's reply to it (`""` =
   * no reply to show), paired in the invocation that answered it — never re-read from history.
   * `said` `""` = Bean's settled message on a delegate's end, with no new words of the owner's. The
   * dep copies it into the other surface's owner DM and owns its errors (fire and forget).
   * `repliedTo` (#1306): the message the owner replied to, when the surface could read it. */
  onOwnerExchange?: (said: string, reply: string, repliedTo?: RepliedMessage) => void;
  cards: CardBuilders;
  /** Gates the system_control action tool, same as main.ts's desktop wiring. */
  systemControlsEnabled: () => boolean;
  /** Config `webSearch`: offer converse() the built-in public web search. */
  webSearchEnabled?: () => boolean;
  /** The main conversation's active Seeds (#1157), read per turn — none when the dial is off. Shown
   * to the owner's own 1:1 DM only, as read-only data. Absent = never. */
  seeds?: () => Promise<MindItem[]>;
  /** Backs plant_seed in the owner's own 1:1 (#1172); "off" while the dial hides Seeds. */
  plantSeed?: (seed: { topicKey: string; text: string }) => Promise<PlantOutcome | "off">;
  /** Backs resolve_seed in the owner's own 1:1 (#1235): the active seed with that key, closed
   * owner-wins; undefined = none active, "off" while the dial hides Seeds. */
  resolveSeed?: (topicKey: string, status: "done" | "dismissed") => Promise<MindItem | undefined | "off">;
  /** Backs snooze_seed in the owner's own 1:1 (#1654); `until` null = wake it now. Results as `resolveSeed`. */
  snoozeSeed?: (topicKey: string, until: Date | null) => Promise<MindItem | undefined | "off">;
  /** Pulse's tracked calendar events for the owner's 1:1 (#1420); undefined while the dial is off. */
  schedule?: () => Promise<ScheduleEvent[] | undefined>;
  /** mute_event for the owner's 1:1 (#1420); "off" while the dial is off. */
  muteEvent?: (id: string, muted: boolean) => Promise<ScheduleEvent | undefined | "off">;
  /** Active chat-bridged agent sessions; while a channel is bound, its messages bypass converse. */
  liveSessions: LiveSessionRegistry;
  /** Where a steer's images are staged for the agent to read by path, one subdir per
   * conversation. Default `<os.tmpdir()>/bean-live-images`; files are left for the OS purge. */
  liveImagesDir?: string;
  /** A linked thread's host-held session (#1585): steer and stop it on the host that holds it. Absent
   * (Teams, a standalone bot) = no thread is ever routed to a host session. */
  hostBound?: HostBoundClient;
  liveSessionProposals: LiveSessionProposalStore;
  /** Gates the propose_live_session tool (surface support, e.g. a live-capable CLI is present). */
  liveSessionsEnabled: () => boolean;
  /** delegate_runs lookup behind Continue live (server injects the db path). Omit = no record.
   * `surface: "desktop"` looks up only desktop rows (desk-continue's agent mode, #696). */
  findDelegateRun?: (sessionId: string, surface?: "desktop") => ResumableRun;
  /** Appends a delegate_runs row (recordDelegateSession); false = not written. Desk-continue moves
   * a desktop session here by appending this surface's row. Omit = nothing can move. */
  recordDelegateRun?: (row: DelegateRunRow) => boolean;
  /** Working dir for delegates not tied to a project (must exist); omit to require a project. */
  scratchPath?: string;
  /** Enables the generate_image action tool; omit to disable image generation. */
  imageGen?: Pick<ImageGenDeps, "generate" | "model" | "imagesDir">;
  /** Bean's turns (converse path only) for the desktop app's status bubbles (see activity.ts). */
  onActivity?: ChatopsActivitySink;
  /** The surface's daily turn cap (Discord): Bean's turn on a delegate's end (#1133) counts against
   * the person it answers for, like their own turn would (never the owner). Absent = uncapped. */
  turnCap?: Pick<TurnCap, "admit">;
  /** Enables the chatops reminder tools (member+): reminders.json path plus this surface's
   * outbox transport. Teams targets are always the asking conversation (its outbox can't DM
   * a specific user); Discord DMs target the speaker. */
  reminders?: { file: string; transport: "discord" | "teams" };
  /** bean.db, where inbound reactions (#1282) look up Bean's sent messages and claim receipts.
   * Absent = `onReaction` ignores everything. */
  dbFile?: string;
  /** A `/new` ended this thread's desktop binding (#1580): ids only, to the host. */
  onBindingEnded?: (e: { conversationId: string; desktopId: string; generation: string }) => void;
  /** The owner's signal and group-pause cards (#1673), offered in their DM only. Absent = never offered. */
  coordination?: CoordinationCards;
  /** Owner-DM sends (#689): propose_send is offered only in the owner's real DM with the bot,
   * resolving names among this surface's destinations. Absent = never offered. */
  send?: {
    transport: "discord" | "teams";
    destinations: () => Destination[];
    enqueue: (msg: Pick<OutboxMessage, "transport" | "channel" | "body">) => Promise<unknown>;
    proposals: SendProposalStore;
  };
  /** Owner / admin / guest — required, no permissive default (see .memory/safety-chatops-roles.md). */
  roles: Roles;
  /** The projects each channel exposes (#1253, the owner's `expose` / `unexpose`). Non-owners reach
   * only these (plus global skills), never Scratch. Absent = none exposed anywhere (fail closed). */
  channelProjects?: Pick<ChannelProjects, "list" | "grant" | "revoke">;
  /** Owner routine management (#285): propose_routine plus the `routines` / `enable <name>` /
   * `disable <name>` commands; admins draft only (#322). Omit on surfaces that don't support it.
   * `save` writes as given (callers validate); `create` is the create-only save for non-owner
   * drafts (throws `EEXIST` on a clash); `notifyOwner` DMs the owner (no channel);
   * `recipients` = the household members (never the owner, #1221) a routine may DM; `transport` = this
   * surface, the only chatops sink transport a draft may use. */
  /** Per-channel chime-in setting and mute (`chatty on|off|status`, `quiet 30m`, `unmute`).
   * Absent = those words are ordinary turns. */
  chatter?: Chatter;
  /** The owner's away mode on this surface (`away on|off|status`, owner's real DM only, #903).
   * Absent = those words are ordinary turns. */
  away?: Away;
  /** The executor for away-mode prepare runs (#909; `runDelegate`). Absent = no prepares: the
   * suggestion call offers no `prepare` tool. */
  awayPrepareRun?: RunDelegateFn;
  routines?: {
    transport: "discord" | "teams";
    load: () => Promise<Routine[]>;
    /** Files `load` skips (core's `unreadableRoutineFiles`): a draft may not take their names. */
    unreadable: () => Promise<{ file: string; error: string }[]>;
    save: (routine: Routine) => Promise<void>;
    create: (routine: Routine) => Promise<void>;
    notifyOwner: (text: string) => Promise<void>;
    recipients: () => Promise<{ id: string; name: string }[]>;
    /** Named chat destinations, so a draft's alias sink is checked as the conversation it names.
     * Absent = an alias sink is refused as unknown. */
    destinations?: () => Destination[];
    /** Cards name the owner DMs a Home post is copied to (#1069), read live; absent = none. */
    homeDms?: () => Promise<HomeDms | undefined>;
    /** How the core that spawned this bot notifies the owner (absent standalone): their 1:1 may draft `sinks.notify` (#1222). */
    notify?: NotifyVia;
    /** Settings' proactivity, read per card so a feedBrain draft can say check-ins are off (#1222). */
    proactivity?: () => Promise<Proactivity | undefined>;
    proposals: RoutineProposalStore;
    /** A later end date for one of the owner's sprouts from their 1:1 (#1236): the scheduler host
     * commits it over the sprout bridge (`parentSproutExtend`, fails closed when unreachable). Absent =
     * refused, "set a later end date in Home". */
    extend?: SproutExtendClient;
    /** A dated pause / skip / resume from the owner's 1:1 (#1565), committed like `extend` (`parentSproutPause`). Absent = refused, "pause it from Home". */
    pause?: SproutPauseClient;
    /** A sprout run at a set time from the owner's 1:1 (#1762), committed like `pause` (`parentSproutOnce`). Absent = never offered. */
    runOnce?: SproutOnceClient;
    /** Saves a draft with coordination fields (or replacing a sprout that has them) through the
     * scheduler host's lane, only while the saved definition is still the card's (`parentSproutReplace`);
     * resolves with why not. Absent = such a draft isn't saved from here. */
    replace?: SproutReplaceClient;
    /** `.state.json`, for the `sprouts` list's `paused until <day>` (#1565). Absent = never shown. */
    loadStates?: () => Promise<Record<string, RoutineState>>;
    /** Run or check a sprout now (#636) — where this process owns the scheduler (headless
     * Discord) or asks the app that spawned it over IPC (#637, `parentSproutTrigger`). `trigger`
     * answers at admission; the scheduler host records the dispatch and posts the finish reply to
     * `origin` (`channel` absent = the owner's DM), across a restart (#919). Absent = propose_sprout_run is never offered. */
    sprouts?: {
      /** `todo` = Run now for the todo queued as `job` (#923). */
      trigger: SproutTriggerClient;
      /** A sprout's pending todos, whether its watch is seeded and what holds it, for planSproutRun. */
      facts: (routine: Routine) => Promise<SproutRunFacts>;
      proposals: SproutRunProposalStore;
      /** Live run slots per sprout, from the scheduler host (`parentSproutRunning`); undefined = unknown. */
      running?: () => Promise<{ name: string; runs: number }[] | undefined>;
    };
  };
}

/** Only the owner's draft in their 1:1 (`ownerDm`) may set `feedBrain` (Bean's proactive brain
 * reads what that sprout finds and checks in via Home + owner DMs); it's stripped everywhere else.
 * Sinks are never folded (#1221): a direct owner-DM sink is refused by chatRoutineProblem. */
export function draftHome(r: Routine, ownerDm: boolean): Routine {
  if (ownerDm) return r;
  const { feedBrain: _feedBrain, ...routine } = r;
  return routine;
}

const SPROUT_BLOCKED: Record<SproutRunBlock, (name: string) => string> = {
  off: (name) => `${name} is off — say \`enable ${name}\` first.`,
  review: (name) => `${name} needs its first review in Bean's Sprouts panel.`,
  empty: (name) => `${name}'s queue is empty — queue a todo first.`,
};

const SEND_KIND: Record<Destination["kind"], string> = { channel: "channel", thread: "thread", group: "group chat", meeting: "meeting chat", dm: "DM" };
// A tap on a confirm card that can't be answered any more (#1720).
const CARD_EXPIRED = "That card expired — ask me again.";
const CARD_EXPIRED_TYPED = "That card expired, so nothing ran. Here's your text:";
export const CARD_USED = "That card was already used. If it didn't go through, ask me again.";
const CARD_FROM_BEFORE = "That card is from before I restarted, so its buttons don't work any more. Ask me again if you still want it.";
const CARD_NOT_HERE = "That button doesn't belong to a card in this conversation.";
/** The longest body a send card shows in full (Discord's embed description caps at 4096). */
export const MAX_SEND_CHARS = 4000;

/** `continue`'s answer per refusal; the rest fall back to a generic line. */
const MAIN_CONTINUE_NONE = "There's no agent session to continue here.";

const CONTINUE_REFUSED: Partial<Record<DeskRefusal, string>> = {
  "no-record": "There's no ended live session here to continue.",
  "channel-busy": "A live session is already running here.",
  "cli-missing": "That session's CLI isn't installed any more.",
};

const nameTaken = (name: string): string => `a sprout named "${name}" already exists — ask for a different name.`;
/** A feedBrain sprout is replaced only from the owner's 1:1 or the desktop, where the draft can keep
 * it (#1222): a channel draft can't express feedBrain, so a save there would silently cut it off. */
const feedBrainChannelEdit = (name: string): string =>
  `"${name}" feeds your Seeds & check-ins — change it from your 1:1 DM with me or on the desktop`;

const DESKTOP_ONLY =
  "That needs the Bean desktop app — from here I can only chat and run background delegate tasks. Ask me again and I'll run it as one.";
const NO_CLI = "I can't run delegate tasks: no supported CLI (`claude`, `opencode`, `codex`, or `agy`) is available on this machine.";

/** The session id in `/live-session resume <rest>`. Pasted `claude --resume <id>`,
 * `codex resume <id>`, `opencode -s <id>` / `--session <id>` and `agy --conversation <id>` spans win (also inside a routine
 * digest's footer line), all merged before the one-id check; otherwise every valid-looking token
 * counts, and exactly one is required. */
export function parseResumeArg(rest: string): { id: string } | { error: string } {
  const flagged = [...rest.matchAll(/(?:\bresume|(?<![^\s`])(?:-s|--session|--conversation))\s+`?([^\s`]+)/g)].map((m) => m[1] ?? "");
  const candidates = flagged.length > 0 ? flagged : rest.replace(/`/g, " ").split(/\s+/);
  const ids = [...new Set(candidates.filter(isValidSessionId))];
  if (ids.length === 0) return { error: BAD_SESSION_ID };
  if (ids.length > 1) return { error: "Send just one session id." };
  return { id: ids[0]! };
}

/** What a non-owner may reach in their chat (#1253): the full registry and its exposed part. */
interface ChannelScope { registry: Project[]; allowed: Project[] }

/** Whom a delegate run answers to (#1133): the confirming tap's — or the continuing turn's — platform
 * identity (never a display name for authority), re-checked before Bean follows up on its own. */
interface RunActor { id: string; altId?: string; scopeId?: string; name: string }

/** Why Bean's automatic follow-up didn't run (#1133), closing its one final message. */
const FOLLOW_UP_REPLIED = "Follow-up skipped — you replied, so I'll go with that instead.";
const FOLLOW_UP_CAPPED = "Follow-up skipped — daily limit reached.";

/** Marks a DM turn already handled by remember/forget_memory: context in its episode, never a source. */
const EXPLICIT_CONTEXT = "[context only — already handled by remember/forget, not a memory source]";

export function buildTeamsBot(deps: TeamsBotDeps): {
  onMessage: (msg: IncomingMessage, fx: BotEffects) => Promise<void>;
  onCardAction: (action: CardAction, fx: BotEffects) => Promise<void>;
  /** Where a confirm card stands (#1720), for a surface that answers some of its controls itself. */
  cardState: (id: string) => CardState;
  /** The surface is about to redraw a confirm card. False = it isn't open any more, so don't draw it. */
  cardRendered: (id: string, card: object) => boolean;
  /** The deadline a redrawn confirm card must show (#1722). Undefined = it isn't open, so don't draw it. */
  cardDeadline: (id: string) => number | undefined;
  /** One CHATOPS_COMMANDS command, for surfaces that invoke it directly (a slash menu) rather
   * than as typed text. true = handled (answered or refused); false = not a command. */
  onCommand: (msg: IncomingMessage, fx: BotEffects) => Promise<boolean>;
  /** Explicit /live-session entry: validate + post the same confirm card the LLM path posts.
   * Returns a short line for the invoker (surface shows it as an ephemeral ack). */
  proposeLiveSession: (
    args: { conversationId: string; instruction: string; proposedBy: string },
    fx: BotEffects,
  ) => Promise<string>;
  /** An un-addressed message in a channel conversation (scope = its channel): may lead to a
   * chime-in (text, or an emoji reaction via `fx.reactLatest`) after a lull, if `chatty on` there, and feeds household memory capture
   * (#463, unless `memory off` there or config `autoMemory` is off). No-op without `deps.chatter`. */
  onAmbient: (conversationId: string, scopeId: string, fx: ChimeInFx, line: AmbientLine) => void;
  /** A message addressed to Bean in a channel, group chat or thread (not a DM, not a live
   * session) that may also tag the owner: the away-mode record + fixed line only (#904) — the
   * ambient path runs the same check itself. `post` lands in the message's own conversation and
   * never pings. Never rejects. */
  onAwayTag: (conversationId: string, line: AmbientLine, post: (text: string) => Promise<void>) => Promise<void>;
  /** An inbound reaction (#1282), normalized by the surface: core's `dispatchReaction` with this
   * bot's roles, Seeds, reminders and chatter. A DM's `conversationId` is the real one —
   * the owner's own 1:1 maps to the main conversation here, as its history does. Never rejects. */
  onReaction: (ev: ReactionEvent) => Promise<ReactionOutcome>;
  /** Synchronous, for shutdown: stops a running away prepare and marks it interrupted (#909). */
  interruptAwayPrepares: () => void;
  /** A failed / needs-attention sprout delivery (`OutboxMessage.diagnose`, #1136), already posted and
   * saved to `conversationId`'s history: Bean's one diagnosis turn there, as the owner — a reply and at
   * most one fix card (Run now, skill, sprout draft) through `fx`, which the surface aims at the
   * notice's thread. Never reruns anything. Once per delivery id; never rejects. */
  onSproutFailure: (n: { conversationId: string; deliveryId: string; sprout: string; direct: boolean; scopeId?: string }, fx: BotEffects) => Promise<void>;
  /** A turn the owner typed at the desktop (desk ingress, chatops/desk.ts). Checks the catalog,
   * posts the desk echo (a `quoteBlock`), then runs it as the owner's turn — or steers the running live
   * session. `ack` is called exactly once, as soon as the turn is accepted or refused (before the
   * turn's work); the promise settles when the turn is done. `effects` resolves the platform's
   * proactive effects for the conversation, and is only called once the request is eligible. */
  onDeskTurn: (
    req: { conversationId: string; text: string; generation?: string; device?: DeviceKind },
    effects: () => Promise<{ fx: BotEffects; scopeId?: string }>,
    ack: (r: DeskAckResult) => void,
  ) => Promise<void>;
  /** The owner's desk Continue live: reopens the conversation's ended owner-started live session
   * with no card — the desk click is the confirmation. CLI, session id and project come from the
   * catalog row and `findDelegateRun`, never the request. Starts restricted, steered by the
   * catalog's owner id, and posts the mode line so the channel sees it reopen. `ack` is called
   * exactly once: ok once the session is bound, or a fixed refusal. */
  onDeskResume: (
    req: { conversationId: string },
    effects: () => Promise<{ fx: BotEffects; scopeId?: string }>,
    ack: (r: DeskAckResult) => void,
  ) => Promise<void>;
  /** Hand-over (#1589): the host takes the session this bot holds in an adopted thread linked under
   * `generation`. Refused while a turn runs or a resume is in flight; otherwise the session is stopped and
   * awaited to exit, then its newest `delegate_runs` row is copied as a `desktop` one (so the host's strict
   * resume accepts it and the bot's own never does again). Idempotent: already the desk's → ok. */
  onReleaseLive: (req: { conversationId: string; generation: string }) => Promise<ReleaseAckResult>;
  /** The owner's desk Continue in Discord (#695): `openThread` opens a thread for `req` (no
   * fallback — a failure refuses `thread-failed` with nothing written) and returns its effects and
   * the owner's mention. The thread is catalogued as the configured owner's, a plain chat's tail is
   * saved once as a framed user-role turn (no memory capture), and a first post mentions the owner.
   * The request's `lastAsk` / `lastFinal` (#1189) follow as a quoted excerpt through `quiet` (no
   * mention parsed); a failed excerpt only logs. An older shell's plain Continue: agent chats link
   * instead since #1587 (`onDeskContinueLink`), their session staying on the host.
   * `ack` once: ok + threadId, `partial` + threadId when a step after the thread failed, or a refusal. */
  onDeskContinue: (
    req: DeskContinueBody,
    openThread: (ownerId: string) => Promise<{ threadId: string; fx: BotEffects; mention: string; quiet: (text: string) => Promise<void>; scopeId?: string }>,
    ack: (r: DeskContinueResult) => void,
  ) => Promise<void>;
  /** Continue in Discord from a plain chat (#1579): links the desktop chat to a thread. An active binding
   * for `desktopId` acks as linked; else `thread` opens one (or verifies `req.threadId`), and ONE
   * transaction catalogs it, stores the seed under its keys and binds it. The header and excerpt post
   * after the commit (a failed post only logs). `ack`: ok + threadId = linked; `partial` + threadId =
   * the thread exists but isn't linked; a refusal = nothing happened. */
  onDeskContinueLink: (
    req: DeskContinueLinkBody,
    thread: (ownerId: string) => Promise<{ threadId: string; fx: BotEffects; mention: string; quiet: (text: string) => Promise<void>; scopeId?: string }>,
    ack: (r: DeskContinueResult) => void,
  ) => Promise<void>;
  /** The host's `bound-live` (#1585): which host-held session a linked thread's owner lines steer. */
  onBoundLive: (m: BoundLive) => void;
  /** The host's `bound-live-event` (#1586): the thread agent's card and replies, rendered in its thread
   * (`effects` = that thread's). Events of any other session, or of an older binding, are dropped. */
  onBoundLiveEvent: (m: BoundLiveEvent, effects: () => Promise<{ fx: BotEffects }>) => void;
} {
  const chimeIn = deps.chatter && makeChimeIn({
    chatter: deps.chatter, chat: deps.chat, model: deps.model, rankByMeaning: deps.rankByMeaning,
    loadPersona: deps.loadPersona, loadMemories: deps.loadMemories, conversations: deps.conversations,
    liveSession: (conv) => deps.liveSessions.has(conv),
    onError: (err) => console.error(`[chatter] chime-in failed: ${err instanceof Error ? err.message : String(err)}`),
  });
  const channelCapture = deps.chatter && makeAmbientCapture({
    chatter: deps.chatter, chat: deps.chat, model: deps.model, roleOf: (s) => deps.roles.roleOf(s),
    loadMemories: deps.loadMemories, appendMemories: deps.appendMemories, autoMemoryEnabled: deps.autoMemoryEnabled,
    onError: (err) => console.error(`[memory] channel capture failed: ${err instanceof Error ? err.message : String(err)}`),
  });
  const noteTool = retrieveNoteTool(deps.searchNotes, deps.loadNotes);

  // Away mode (#904): a non-bot sender other than the owner explicitly tags the owner while away
  // here → record the message (owner-only table), then one fixed, non-pinging line in the same
  // conversation (and maybe Bean's labelled suggestion after it). A redelivered message is already recorded and gets nothing; a storage failure
  // still gets the away line, minus the claim it was recorded. Never rejects.
  // Silent read-only prepares (#909): built only with an executor; a row a dead process left
  // running is marked interrupted here, then the persisted queue resumes.
  const awayPrepare = deps.away && deps.awayPrepareRun
    ? makeAwayPrepare({
        away: deps.away, run: deps.awayPrepareRun, loadProjects: deps.loadProjects,
        ...(deps.scratchPath ? { scratchPath: deps.scratchPath } : {}),
        detectClis: deps.detectClis, cliModels: deps.cliModels, loadModelMemory: deps.loadModelMemory,
      })
    : undefined;
  awayPrepare?.pump();

  async function awayTag(conversationId: string, line: AmbientLine, post: (text: string) => Promise<void>): Promise<void> {
    const away = deps.away;
    const configured = deps.roles.ownerId;
    if (!away || !configured || line.bot || !line.messageId || !line.taggedIds?.length) return;
    try {
      const state = away.get();
      if (!state.on || deps.roles.roleOf({ fromId: line.fromId, fromAltId: line.fromAltId }) === "owner") return;
      const owner = new Set(deps.catalog?.ownerIds(configured) ?? [configured]);
      if (!line.taggedIds.some((id) => owner.has(id))) return;
      let recorded = false;
      try {
        recorded = away.capture({
          conversationId, messageId: line.messageId, senderId: line.fromId, senderName: line.name,
          text: line.text, at: line.at, ...(line.link ? { link: line.link } : {}),
          ...(state.since !== undefined ? { awaySince: state.since } : {}),
        });
        if (!recorded) return;
      } catch (err) {
        console.error(`[away] capture failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      await post(awayLine(deps.roles.ownerName, state.reason, recorded));
      // Then, under the daily cap, one suggestion call: with config `webSearch` on, Bean's own
      // labelled suggestion as a second message (#907); with a read-only CLI here, it may also
      // queue a silent prepare (#909) — the call runs for that even with webSearch off, its text
      // discarded. The line above never waits for it. A prepare needs this message's own row.
      const webSearch = !!deps.webSearchEnabled?.();
      const canPrepare = !!awayPrepare && recorded && deps.detectClis().some((c) => c === "claude" || c === "codex");
      if ((webSearch || canPrepare) && away.claimSuggestion()) {
        const projects = canPrepare ? (await deps.loadProjects()).map((p) => p.name) : undefined;
        const s = awaySuggestion({
          chat: deps.chat, model: deps.model, ownerName: deps.roles.ownerName, text: line.text, webSearch,
          ...(projects ? { projects } : {}),
        });
        const messageId = line.messageId;
        // Each result acts as soon as its call settles: a slow web search never holds the claim.
        await Promise.all([
          s.prepare.then((p) => {
            if (!p || !awayPrepare) return;
            try {
              const notPrepared = away.claimPrepare({
                conversationId, messageId, senderId: line.fromId, ...p,
                ...(state.since !== undefined ? { awaySince: state.since } : {}),
              });
              if (notPrepared === undefined) awayPrepare.pump();
            } catch (err) {
              console.error(`[away] prepare claim failed: ${err instanceof Error ? err.message : String(err)}`);
            }
          }),
          s.text.then(async (t) => { if (t) await post(t); }),
        ]);
      }
    } catch (err) {
      console.error(`[away] owner-tag reply failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // DM auto-capture (#462, #1213): a silent episode per (DM, speaker) after a 10-min lull, saved
  // private to the speaker. No receipt, and onMessage never waits for it.
  const dmEpisodes = makeDmEpisodes({
    chat: deps.chat, model: deps.model, loadMemories: deps.loadMemories, appendMemories: deps.appendMemories,
    loadProjects: deps.loadProjects, autoMemoryEnabled: deps.autoMemoryEnabled, ...(deps.setTimer ? { setTimer: deps.setTimer } : {}),
    onError: (err) => console.error(`[memory] DM capture failed: ${err instanceof Error ? err.message : String(err)}`),
    onSaved: () => { void deps.dream?.({ chat: deps.chat, model: deps.model }); },
  });
  // Before a delete: the actor's and each row's owner's DM episodes may no longer write these back
  // (an owner forgetting a member's fact must stop the member's buffered episode too).
  function forgetInEpisodes(actorId: string, rows: Memory[]): void {
    const texts = rows.map((m) => m.text);
    for (const id of new Set([actorId, ...rows.flatMap((m) => m.subjectId ?? [])])) dmEpisodes.forgot(id, texts);
  }
  // Each live session's last steer and last turn result (#857), in the order they happened, so a
  // steer that answers the agent's question is captured with that question as non-citable
  // context. Tagged with the session's run id: an earlier session's turns never reach a new one's.
  const liveTurns = new Map<string, { run: string; turns: ChatTurn[] }>();
  function noteLiveTurn(conv: string, run: string | undefined, turn: ChatTurn): void {
    if (!run) return;
    const prev = liveTurns.get(conv);
    const kept = prev?.run === run ? prev.turns.filter((t) => t.role !== turn.role) : [];
    liveTurns.set(conv, { run, turns: [...kept, turn] });
  }
  const liveContext = (conv: string): ChatTurn[] => {
    const e = liveTurns.get(conv);
    return e && e.run === deps.liveSessions.generation(conv) ? e.turns : [];
  };
  const systemTool = systemControlTool(deps.systemControlsEnabled);

  // Refusals sent once per key per process (DM gate per user, card taps per user per card), then
  // silent. ponytail: unbounded until restart, cleared wholesale at 1000 entries.
  const refusedOnce = new Set<string>();
  const firstRefusal = (key: string): boolean => {
    if (refusedOnce.has(key)) return false;
    if (refusedOnce.size >= 1000) refusedOnce.clear();
    refusedOnce.add(key);
    return true;
  };

  // `enabled: false` is the skill's off switch and it applies here too. `quick-launch: false`
  // deliberately does not — that one only trims the desktop avatar's drag bloom.
  const loadActiveSkills = async (): Promise<Skill[]> =>
    (await deps.loadSkills()).filter((s) => s.enabled !== false);

  // Run events fire from the delegate's stream callbacks, outside any awaited chain. A rejected
  // surface call (e.g. Discord 400 on an oversized card edit) left unhandled kills the bot
  // process and loses the run's result — log it and keep going. A failed card edit must not
  // block posting the result either, hence the inner catches.
  function logRunEffectError(err: unknown): void {
    console.error("chatops run effect failed:", err);
  }

  // Agent images (#1409) go out after the run's result post — even when that post failed — each
  // upload caught on its own, never retried into a duplicate.
  async function sendImages(fx: BotEffects, images: string[] | undefined): Promise<void> {
    for (const path of images ?? []) await deliverImage(fx, path).catch(logRunEffectError);
  }
  async function postResultThenImages(fx: BotEffects, text: string, notify: NotifyOptions | undefined, images: string[] | undefined): Promise<void> {
    try { await postResultTo(fx, text, notify); } finally { await sendImages(fx, images); }
  }

  // Live-capable CLIs available right now, claude first (the default engine).
  const liveClis = (): LiveCli[] => {
    if (!deps.liveSessionsEnabled()) return [];
    const detected = deps.detectClis();
    return LIVE_CLIS.filter((c) => detected.includes(c));
  };
  // A finished/ended card's Continue live (#1002), or why there is none: only for the CLI that
  // ran it, while live sessions are on and that CLI is still here, with that CLI's id shape.
  const continueLive = (cli: CliName, sessionId: string | undefined): { resumeLiveId?: string; noContinue?: NoContinueReason } => {
    if (!sessionId) return {};
    if (!deps.liveSessionsEnabled()) return { noContinue: "disabled" };
    if (!isLiveCli(cli) || !isLiveSessionId(cli, sessionId)) return { noContinue: "surface" };
    if (!deps.detectClis().includes(cli)) return { noContinue: "cli-missing" };
    return { resumeLiveId: sessionId };
  };
  // The literal --model for a live session: kept only if that CLI's config offers it, else the
  // CLI's own default — a model from another provider never switches the engine.
  const liveModelFor = (cli: LiveCli, model: string | undefined): string | undefined =>
    model && cliOffersModel(deps.cliModels, cli, model) ? model : undefined;
  // The last started fresh live session's card picks, in model memory beside the delegate's
  // `teams:*` keys: a new card opens on them. "" = no skill / the CLI's default model.
  const LIVE_PROJECT = "live:project", LIVE_CLI = "live:cli", LIVE_SKILL = "live:skill";
  const liveModelKey = (cli: LiveCli): string => `live:model:${cli}`;

  // One conversation (#998): where a conversation's model history lives. Once the main log's
  // cutover marker exists, the owner's real 1:1 DM — its catalog row (written only for an owner's
  // direct message) whose owner is still the configured one (Teams aliases go through roleOf) —
  // maps to the main conversation; everything else, and everything before the marker, keeps its
  // own id. Fail closed: no mainLog, no catalog, no row, a changed owner → the real id. Only
  // history moves: cards, runs, reminders, live bindings and catalog rows keep the real DM id.
  const historyId = (conversationId: string): string => {
    if (!deps.mainLog?.cutover()) return conversationId;
    const row = deps.catalog?.get(conversationId);
    return row?.kind === "dm" && !row.archivedFrom &&
      deps.roles.roleOf({ fromId: row.ownerId, fromAltId: row.ownerAltId }) === "owner" ? MAIN_CONVERSATION_ID : conversationId;
  };
  // A thread bound to a desktop chat (conversation-bindings.ts) shares its log with the desk: one
  // compactor (boundMainLog on its own id, like the main log), never maybeCompact as well — that one
  // clips the log's summary row like a turn.
  const isBound = (id: string): boolean =>
    id !== MAIN_CONVERSATION_ID && !!deps.dbFile && bindingFor(deps.dbFile, "discord", id) !== undefined;
  const modelHistory = async (hid: string): Promise<ChatTurn[]> =>
    hid === MAIN_CONVERSATION_ID || isBound(hid)
      ? boundMainLog(deps.conversations, { chat: deps.chat, model: deps.model }, undefined, hid)
      : deps.conversations.history(hid);
  const appendHistory = (conversationId: string, turn: ChatTurn, id = historyId(conversationId)): void => {
    deps.conversations.append(id, turn, id === MAIN_CONVERSATION_ID && deps.mainLog ? { surface: deps.mainLog.surface } : {});
  };

  // `/new` count per conversation (this process): a run launched before a reset must not
  // store its session afterwards and resurrect the pre-reset agent.
  const resets = new Map<string, number>();

  // Task grants (epic #1111, delegate-grant.ts): a confirmed delegate card's run lets the person who
  // confirmed it continue its agent session from this real conversation (never historyId()'s shared
  // `main`) without a new card. Memory only — a restart drops them (fail closed: cards again); `/new`
  // revokes. One surface per process, so the grant's surface tag only has to be consistent.
  const grantSurface = deps.mainLog?.surface ?? "discord";
  const grants = new Map<string, { grant: DelegateGrant; instruction: string }>();
  // Bean's turn on a delegate's end (#1133): each person's addressed turns per conversation (one
  // after the run ended drops its automatic follow-up — ambient chatter never reaches onMessage), and
  // the runs whose end was already answered (a completion delivered twice gets one turn). Memory only.
  // ponytail: `addressed` grows by conversation × speaker until restart.
  const addressed = new Map<string, number>();
  const spoke = (conv: string, id: string): number => addressed.get(`${conv}\n${id}`) ?? 0;
  const answeredRuns = new Set<string>();

  // The model's record of a confirm card (#941): one code-built assistant line after each card
  // post and at each authorized outcome — kind, state and a catalog name only (card-record.ts).
  // Appended before the card edit is awaited, so a quick follow-up already sees it.
  const recordCard = (conversationId: string, kind: CardRecordKind, state: CardRecordState, name?: string): void => {
    appendHistory(conversationId, { role: "assistant", content: cardRecord(kind, state, name) });
  };
  // Every confirm card from its post to its answer (#1720): an unanswered one changes to expired after
  // 10 minutes. The timer never keeps the process alive.
  const confirmCards = createOpenCards({
    now: () => Date.now(),
    setTimer: deps.setTimer ?? ((fn, ms) => { const t = setTimeout(fn, ms); t.unref(); return () => clearTimeout(t); }),
    expiredCard: (card, prompt) => deps.cards.expiredCard(card, undefined, prompt),
    record: (c, state) => recordCard(c.conversationId, c.kind, state, c.name),
    log: (err) => console.error(`[cards] expiring a card failed: ${err instanceof Error ? err.message : String(err)}`),
  });

  /** Posts one confirm card with its deadline and tracks it. Call it in the same synchronous step as the store's `add`;
   * `setActivityId` tells the store where the card landed. */
  async function postConfirmCard(c: Omit<OpenCard, "update">, fx: BotEffects, setActivityId: (activityId: string) => void): Promise<void> {
    const deadline = confirmCards.open({ ...c, update: (activityId, card) => fx.updateCard(activityId, card) });
    let activityId: string;
    try {
      const card = deps.cards.withDeadline(c.card, deadline);
      confirmCards.rendered(c.id, card);
      activityId = await fx.postCard(card);
    } catch (err) {
      void confirmCards.expire(c.id); // never shown: just drops the proposal
      throw err;
    }
    setActivityId(activityId);
    confirmCards.posted(c.id, activityId);
  }

  /** The one answer to a tap whose card isn't open or whose claim came back empty. `kind` is what the
   * tapped button acts on: a mismatched submit must not expire someone else's card. `text`: the prompt a
   * Run or Start submitted (Teams) — an edited one goes onto the expired card, else into a message (#1729). */
  async function lateTap(id: string, conversationId: string, kind: CardRecordKind, fx: BotEffects, text?: string): Promise<void> {
    const state = confirmCards.state(id);
    if (state === "answered") await fx.post(CARD_USED);
    else if (state === "unknown") await fx.post(CARD_FROM_BEFORE);
    else if (!confirmCards.matches(id, conversationId, kind)) await fx.post(CARD_NOT_HERE);
    else {
      const typed = confirmCards.typedOver(id, conversationId, kind, text);
      if (!(await confirmCards.expire(id, typed))) await fx.post(typed === undefined ? CARD_EXPIRED : `${CARD_EXPIRED_TYPED}\n\n${typed}`);
    }
  }

  /** A run's audit identity: a card records its proposer and confirmer; a cardless continuation its
   * speaker; Bean's follow-up nobody — both carry the grant confirmer as `authorityId` instead. */
  const auditOf = (
    p: Partial<Pick<PendingProposal, "proposedBy" | "proposedById" | "channelName" | "instructionProposed">> & Pick<PendingProposal, "proposal">,
    confirmedBy: AuditPerson | undefined, continued?: { grant: DelegateGrant; followUp?: number },
  ): RunAuditMeta => ({
    trigger: continued ? (continued.followUp ? "follow_up" : "continuation") : "card",
    ...(p.proposedById !== undefined || p.proposedBy !== undefined ? { askedBy: { id: p.proposedById, name: p.proposedBy } } : {}),
    ...(continued ? { authorityId: continued.grant.actorId } : confirmedBy ? { confirmedBy } : {}),
    ...(p.channelName ? { channelName: p.channelName } : {}),
    ...(p.proposal.skillName ? { skill: p.proposal.skillName } : {}),
    ...(p.instructionProposed !== undefined ? { instructionProposed: p.instructionProposed } : {}),
  });

  /** `confirmed`: the tap that confirmed the card — its platform identity (never the display name),
   * whom a run that reports its session grants cardless follow-ups, and the conversation's `/new`
   * count when it arrived (a `/new` after it means no grant and no thread pointer). `continued`: a
   * cardless continuation of that grant — resumes its session strictly and posts the compact card itself. */
  async function startRun(
    p: Pick<PendingProposal, "proposal" | "conversationId" | "cardActivityId" | "fresh">
      & Partial<Pick<PendingProposal, "proposedBy" | "proposedById" | "channelName" | "instructionProposed">>
      & { /** Whom the run's final answer notifies in a shared chat (#1295); absent in a DM. */ notify?: NotifyOptions },
    cli: CliName, model: string | undefined,
    startedBy: string, fx: BotEffects, confirmed?: { actorId: string; resets: number },
    continued?: {
      grant: DelegateGrant; recheck: () => string | undefined;
      /** Bean's own follow-up (#1133): its number; never renews the idle clock; `refused` replaces
       * the default notice when the recheck stops it. */
      followUp?: number; refused?: (why: string) => Promise<void>;
      /** Agent images of the runs before this follow-up: they go out with the chain's one final post. */
      images?: string[];
    },
    actor?: RunActor,
  ): Promise<void> {
    // Before any await: a `/new` from here on must not let this run store a session or grant.
    const resetsAtLaunch = confirmed?.resets ?? resets.get(p.conversationId) ?? 0;
    const actorId = confirmed?.actorId;
    const projects = await deps.loadProjects();
    // Shared channel: an unregistered project shows its folder name, never the absolute path.
    const projectName = delegateProjectLabel(p.proposal.projectPath, projects);
    // Recomposed here, not taken from proposal.composedPrompt: the card's skill picker can
    // swap the skill after converse() composed it, so the body must be re-applied at launch.
    const skill = p.proposal.skillName
      ? (await deps.loadSkills()).find((s) => s.name === p.proposal.skillName)
      : undefined;
    const wire = resolveWireModel(deps.cliModels, cli, model);
    const meta: RunMeta = {
      instruction: p.proposal.instruction, conversationId: p.conversationId,
      audit: auditOf(p, confirmed ? { id: confirmed.actorId, name: startedBy } : undefined, continued),
    };
    const refusedRun = (): void =>
      deps.runs.recordRefused({ cli, projectPath: p.proposal.projectPath, ...(wire.model !== undefined ? { model: wire.model } : {}) }, meta);
    // A named skill that no longer resolves (deleted/renamed while the card sat, or a bogus
    // submitted value) must not silently degrade into a bare-instruction run: the card said
    // one thing, the run would do another. Refuse instead.
    if (p.proposal.skillName && !skill) {
      refusedRun();
      recordCard(p.conversationId, "delegate", "didn't start"); // never the unresolved picked name
      if (p.cardActivityId !== undefined) {
        await fx.updateCard(p.cardActivityId, deps.cards.finishedCard({
          projectName, instruction: p.proposal.instruction, startedBy, outcome: "cancelled", agent: cli,
        }));
      }
      await fx.post(`I can't find the \`${p.proposal.skillName}\` skill any more — ask me again and pick a skill that still exists.`);
      return;
    }
    // Channel scope (#1253), re-read at launch so an `unexpose` since the card or grant refuses it.
    // Every caller names the actor; none = refused (fail closed). The owner is never scoped. With the
    // registry passed in, the grants are read synchronously: nothing awaits between this and dispatch
    // (a continuation re-reads it after its card post below).
    const actorScope = (): Promise<ChannelScope | undefined> => scopeFor(
      actor ? deps.roles.roleOf({ fromId: actor.id, fromAltId: actor.altId, scopeId: actor.scopeId }) : "guest", actor?.scopeId, projects,
    );
    const scope = await actorScope();
    const blocked = outOfScope(scope, p.proposal.projectPath, p.proposal.skillName);
    if (blocked && !continued) {
      refusedRun();
      recordCard(p.conversationId, "delegate", "didn't start");
      if (p.cardActivityId !== undefined) {
        await fx.updateCard(p.cardActivityId, deps.cards.finishedCard({
          projectName: "project not open here", instruction: p.proposal.instruction, startedBy, outcome: "cancelled", agent: cli,
        }));
      }
      await fx.post(blocked);
      return;
    }
    // Thread sessions: continue this thread's earlier agent for the same CLI; another CLI
    // starts fresh, as does a session from another project (RunRegistry.start; see
    // .memory/project-thread-sessions.md).
    // The main conversation (#998) never resumes from a card: every owner-DM card starts fresh. Its
    // resumes are the task grant's cardless continuation (strict: refused, never fresh) and the
    // finished card's Continue live. A fallback card (a continuation that didn't match) starts fresh.
    const onMain = historyId(p.conversationId) === MAIN_CONVERSATION_ID;
    // A non-owner's card never picks up the thread's earlier session: it may be the owner's (#1253).
    const resume = continued ? continued.grant.sessionId
      : onMain || p.fresh || scope ? undefined : deps.conversations.threadSession(p.conversationId, cli);
    const req: DelegateRequest = {
      cli,
      projectPath: p.proposal.projectPath,
      // A continuation sends what converse() composed (the skill body only if the model named it
      // again): the resumed agent already has the task's skill in its context.
      prompt: continued ? p.proposal.composedPrompt
        : skill ? composePrompt(skill, p.proposal.instruction) : p.proposal.instruction,
      ...(wire.model !== undefined ? { model: wire.model } : {}),
      ...(wire.effort !== undefined ? { effort: wire.effort } : {}),
      ...(resume ? { resume } : {}),
      ...(continued ? { strictResume: true } : {}),
      ...(skill?.browser ? { browser: true } : {}),
      ...(scope ? { scopedProjectPath: p.proposal.projectPath } : {}),
    };
    // Every settle: a confirmed run with a session grants its confirmer the task (replacing an older
    // grant) unless `/new` ran since launch; a continuation restarts its grant's idle clock, or ends
    // the grant when it didn't resume that session. A late settle never touches a newer or revoked grant.
    const settleGrant = (sessionId: string | undefined): void => {
      const conv = p.conversationId;
      const held = grants.get(conv);
      if (continued) {
        if (!held || held.grant.revoked || held.grant.generation !== continued.grant.generation) return;
        const grant = sessionId !== continued.grant.sessionId ? revokeGrant(held.grant)
          : continued.followUp ? held.grant : refreshGrant(held.grant, Date.now());
        grants.set(conv, { ...held, grant });
        return;
      }
      if (!sessionId || actorId === undefined || (resets.get(conv) ?? 0) !== resetsAtLaunch) return;
      grants.set(conv, {
        grant: createGrant({
          surface: grantSurface, scopeKey: conv, actorId, projectPath: p.proposal.projectPath, cli,
          ...(model !== undefined ? { model } : {}), ...(p.proposal.skillName ? { skillName: p.proposal.skillName } : {}),
          browser: skill?.browser === true, sessionId,
        }, Date.now(), held?.grant),
        instruction: p.proposal.instruction,
      });
    };
    const receipt = (sessionId: string | undefined, last: string | undefined) => {
      const line = lastSaidLine(last);
      return {
        agent: cli,
        ...(line ? { lastLine: line } : {}),
        ...(sessionId ? { resume: resumeCommand(cli, sessionId) } : {}),
        ...continueLive(cli, sessionId),
      };
    };
    // Read late: a continuation posts its own card just below.
    const updateTo = async (card: object): Promise<void> => {
      if (p.cardActivityId !== undefined) await fx.updateCard(p.cardActivityId, card);
    };
    let runId = "";
    const running = (tail?: string): object => deps.cards.runningCard({
      projectName, instruction: p.proposal.instruction, startedBy, runId, ...(tail !== undefined ? { tail } : {}),
      ...(continued ? { continued: true as const } : {}), ...(continued?.followUp ? { followUp: continued.followUp } : {}),
    });
    let ended = false; // a launch that fails synchronously ends before start() returns
    if (continued) {
      // No proposal card to edit: the compact card (no Cancel until the run has an id) is posted first.
      // Bean's follow-up edits the run's own card in place.
      if (p.cardActivityId === undefined) p.cardActivityId = await fx.postCard(running());
      // Checked again after the turn's last await, right before dispatch: a `/new`, a role change or a
      // skill that gained `browser: true` (the request's own `skill`) meanwhile refuses — never runs.
      const why = continued.recheck() ?? outOfScope(await actorScope(), p.proposal.projectPath, p.proposal.skillName)
        ?? (skill?.browser && !continued.grant.browser ? GRANT_MISMATCH_TEXT.browser : undefined);
      if (why) {
        refusedRun();
        recordCard(p.conversationId, "delegate", "didn't start");
        if (continued.refused) return continued.refused(why);
        await updateTo(deps.cards.finishedCard({ projectName, instruction: p.proposal.instruction, startedBy, outcome: "cancelled", agent: cli }));
        await fx.post(`${why} Nothing ran — ask me again.`);
        return;
      }
    }
    // The run's end, answered once (#1133): Bean's turn for the person it answers to — taken at the
    // end, synchronously: the grant it settled on and how often they had spoken here — else the
    // run's own words (`raw`: a failure keeps the agent's report of what it did finish).
    // Not `runId`: a launch that fails synchronously ends before it has one.
    const endKey = randomUUID();
    // This run's agent images join those carried from the runs before it (#1409).
    const carried = continued?.images ?? [];
    // `unconfirmed`: claude answered but never exited (DelegateUnconfirmedError) — no automatic follow-up.
    const answerFor = (sessionId: string | undefined, outcome: Exclude<DelegateOutcome, { type: "cancelled" }>, own: string[] = [], unconfirmed = false): (() => Promise<void>) => {
      const images = [...carried, ...own];
      const conv = p.conversationId;
      const failure = outcome.type === "failed" ? outcome.message : undefined;
      const final = outcome.type === "failed" ? trimDelegateFinal(outcome.final) : undefined;
      const raw = outcome.type === "done" ? outcome.result : `Delegate run failed: ${outcome.message}${final ? `\n\n${final}` : ""}`;
      const g = grants.get(conv)?.grant;
      const generation = !unconfirmed && actor && sessionId && g && !g.revoked && g.sessionId === sessionId && g.actorId === actor.id ? g.generation : undefined;
      const spokeAtEnd = actor ? spoke(conv, actor.id) : 0;
      // This run's own outcome turn, not just "the latest record": two runs ending together each judge theirs.
      // The turn is judged once and never saved, so it can be larger than the history record.
      const turn = delegateOutcomeTurn(p.proposal.instruction, outcome, DESKTOP_DELEGATE_FINAL_MAX);
      return () => actor
        ? outcomeTurn({
            endKey, conv, actor, fx, raw, turn, spokeAtEnd, card: p.cardActivityId,
            ...(generation !== undefined ? { generation } : {}), ...(failure !== undefined ? { failure } : {}),
            ...(p.notify ? { notify: p.notify } : {}), ...(images.length > 0 ? { images } : {}),
          })
        : postResultThenImages(fx, raw, p.notify, images);
    };
    const started = await deps.runs.start(
      req,
      {
        onTail: (line) => {
          updateTo(running(line)).catch(logRunEffectError);
        },
        onDone: (result, sessionId, images) => {
          ended = true;
          if (sessionId && !onMain && (resets.get(p.conversationId) ?? 0) === resetsAtLaunch) {
            deps.conversations.setThreadSession(p.conversationId, cli, sessionId);
          }
          settleGrant(sessionId);
          const answer = answerFor(sessionId, { type: "done", result }, images);
          void (async () => {
            appendHistory(p.conversationId, { role: "assistant", content: delegateOutcomeRecord(p.proposal.instruction, { type: "done", result }) });
            await updateTo(deps.cards.finishedCard({ projectName, instruction: p.proposal.instruction, startedBy, outcome: "done", ...receipt(sessionId, result) })).catch(logRunEffectError);
            await answer();
          })().catch(logRunEffectError);
        },
        onError: (message, sessionId, last, images, unconfirmed) => {
          ended = true;
          settleGrant(sessionId);
          const answer = answerFor(sessionId, { type: "failed", message, ...(last !== undefined ? { final: last } : {}) }, images, unconfirmed === true);
          void (async () => {
            recordCard(p.conversationId, "delegate", "failed", p.proposal.skillName);
            appendHistory(p.conversationId, { role: "assistant", content: delegateOutcomeRecord(p.proposal.instruction, { type: "failed", message, final: last }) });
            await updateTo(deps.cards.finishedCard({ projectName, instruction: p.proposal.instruction, startedBy, outcome: "error", ...receipt(sessionId, last) })).catch(logRunEffectError);
            await answer();
          })().catch(logRunEffectError);
        },
        onCancelled: (sessionId, last) => {
          ended = true;
          settleGrant(sessionId);
          void (async () => {
            recordCard(p.conversationId, "delegate", "cancelled", p.proposal.skillName);
            appendHistory(p.conversationId, { role: "assistant", content: delegateOutcomeRecord(p.proposal.instruction, { type: "cancelled", final: last }) });
            await updateTo(deps.cards.finishedCard({ projectName, instruction: p.proposal.instruction, startedBy, outcome: "cancelled", ...receipt(sessionId, last) })).catch(logRunEffectError);
            await fx.post("Run cancelled.");
            await sendImages(fx, carried); // a stopped follow-up still ends the chain
          })().catch(logRunEffectError);
        },
      },
      meta,
    );
    runId = started;
    if (!ended) {
      recordCard(p.conversationId, "delegate", "running", p.proposal.skillName);
      await updateTo(running());
    }
    const memory = await deps.loadModelMemory();
    await deps.saveModelMemory({ ...memory, ...memoryUpdatesFor({ cli, model }) });
  }

  /** A `continue` proposal from `msg`'s speaker: started on the grant offered with the turn when it
   * still matches (actor, project, CLI, model, skill, no added browser), the CLI is still here and
   * nothing holds the session. Resolves undefined once started, else the fallback card's reason. */
  async function continueTask(
    msg: IncomingMessage, plain: ProposedDelegate, offered: DelegateGrant, detected: CliName[], skills: Skill[], fx: BotEffects,
  ): Promise<string | undefined> {
    const conv = msg.conversationId;
    const held = grants.get(conv);
    const skillName = plain.skillName ?? held?.grant.skillName;
    const browser = skillName !== undefined && skills.find((s) => s.name === skillName)?.browser === true;
    const m = matchGrant(held?.grant, {
      surface: grantSurface, scopeKey: conv, actorId: msg.fromId, projectPath: plain.projectPath,
      ...(plain.cli ? { cli: plain.cli } : {}), ...(plain.model ? { model: plain.model } : {}),
      ...(plain.skillName ? { skillName: plain.skillName } : {}), ...(browser ? { browser } : {}),
      generation: offered.generation,
    }, Date.now());
    if (!m.ok) return GRANT_MISMATCH_TEXT[m.reason];
    const g = m.grant;
    // An `unexpose` since the grant ends it for non-owners (#1253); startRun re-checks at dispatch.
    const speaker = speakerRole(msg);
    const blocked = outOfScope(await scopeFor(speaker.role, speaker.scopeId), g.projectPath, g.skillName);
    if (blocked) return blocked;
    if (!detected.includes(g.cli)) return GRANT_MISMATCH_TEXT.cli;
    // Two writers never drive one session: a run still on it, or a live session bound here.
    if (deps.runs.busy(conv, g.cli) || deps.liveSessions.has(conv)) return GRANT_MISMATCH_TEXT.busy;
    grants.set(conv, { grant: refreshGrant(g, Date.now()), instruction: plain.instruction });
    const proposal: ProposedDelegate = {
      ...plain, projectPath: g.projectPath, cli: g.cli,
      ...(g.model !== undefined ? { model: g.model } : {}), ...(g.skillName !== undefined ? { skillName: g.skillName } : {}),
    };
    // The speaker's role and the grant as they are at dispatch, not as the turn found them.
    const recheck = (): string | undefined => {
      const { role, scopeId } = speakerRole(msg);
      if (!can(role, "delegate")) return refusal(needs("delegate"), role, "run tasks", deps.roles, scopeId);
      if (deps.liveSessions.has(conv)) return GRANT_MISMATCH_TEXT.busy; // bound while the card posted
      const now = matchGrant(grants.get(conv)?.grant, { surface: grantSurface, scopeKey: conv, actorId: msg.fromId, generation: g.generation }, Date.now());
      return now.ok ? undefined : GRANT_MISMATCH_TEXT[now.reason];
    };
    await startRun({
      proposal, conversationId: conv, proposedBy: msg.fromName, proposedById: msg.fromId,
      ...(msg.channelName ? { channelName: msg.channelName } : {}),
      ...withNotify(notifyOf(msg.direct, msg.fromId, msg.fromName, msg.replyToId)),
    }, g.cli, g.model, msg.fromName, fx, undefined, { grant: g, recheck }, {
      id: msg.fromId, ...(msg.fromAltId ? { altId: msg.fromAltId } : {}),
      ...(msg.direct || !msg.scopeId ? {} : { scopeId: msg.scopeId }), name: msg.fromName,
    });
    return undefined;
  }

  /** Bean's turn on a delegate's end (#1133), for `o.actor` (who confirmed or continued the run).
   * Bean judges the run's own `delegateOutcomeTurn` (`o.turn`) and answers with one message in place of the
   * run's raw words (`o.raw` stays the fallback: the daily cap, a failed model call, no reply). While
   * the grant the run settled on holds (`o.generation`) and its follow-up budget lasts, Bean may
   * continue the same session once more: the run's card turns running again in place and this reply
   * waits in history for that run's end. A follow-up that doesn't run ends this message with why. */
  async function outcomeTurn(o: {
    /** One per run (its end may be delivered twice): the execution dedupe and the cap's turn id. */
    endKey: string; conv: string; actor: RunActor; fx: BotEffects; raw: string; turn: string; spokeAtEnd: number;
    card?: string; generation?: number; failure?: string;
    /** The original requester's notify target (#1295), carried across follow-ups; only this
     * turn's own final message uses it — a follow-up that runs posts nothing here. */
    notify?: NotifyOptions;
    /** Agent images of this run (and the runs it followed up): posted after the final message only,
     * or carried into the follow-up that replaces it. */
    images?: string[];
  }): Promise<void> {
    const { conv, actor, fx } = o;
    if (answeredRuns.has(o.endKey)) return;
    if (answeredRuns.size >= 1000) answeredRuns.clear();
    answeredRuns.add(o.endKey);
    const hid = historyId(conv);
    const role = deps.roles.roleOf({ fromId: actor.id, fromAltId: actor.altId, scopeId: actor.scopeId });
    // The settled message also shows in the other owner DM (#1188); its card stays here.
    const mirror = hid === MAIN_CONVERSATION_ID && deps.mainLog && role === "owner";
    const post = async (text: string): Promise<void> => {
      await postResultThenImages(fx, text, o.notify, o.images);
      if (mirror) deps.onOwnerExchange?.("", text);
    };
    // Stable per completion, so a redelivery is never counted twice (the cap admits a known id again).
    if (role !== "owner" && deps.turnCap && !deps.turnCap.admit({ turnId: `delegate-outcome:${o.endKey}`, userId: actor.id, userName: actor.name })) {
      return post(`${o.raw}\n\n${FOLLOW_UP_CAPPED}`);
    }
    const held = grants.get(conv);
    const m = o.generation !== undefined && can(role, "delegate")
      ? matchFollowUp(held?.grant, { surface: grantSurface, scopeKey: conv, actorId: actor.id, generation: o.generation }, o.failure, Date.now())
      : undefined;
    const offered = m?.ok ? held : undefined;
    const note = m === undefined ? undefined : m.ok ? followUpNote((m.grant.followUps ?? 0) + 1) : followUpRefusedNote(m.reason);
    let result: ConverseResult;
    let skills: Skill[] = [];
    try {
      const [loaded, registry, persona] = await Promise.all([offered ? loadActiveSkills() : [], deps.loadProjects(), deps.loadPersona()]);
      // A non-owner's follow-up sees only their chat's exposed projects and skills, no Scratch (#1253).
      const scope = await scopeFor(role, actor.scopeId, registry);
      const projects = scope?.allowed ?? registry;
      skills = scopedSkills(loaded, scope);
      const detected = deps.detectClis();
      result = await converse({
        skills, projects, persona, memories: [], cacheKey: "converse-chatops",
        deps: { chat: deps.chat, model: deps.model, rankByMeaning: deps.rankByMeaning },
        history: await modelHistory(hid),
        latestUserText: o.turn,
        delegateAvailable: offered !== undefined, ...(offered && !scope ? { scratchPath: deps.scratchPath } : {}), availableClis: detected, models: availableModels(deps.cliModels, detected),
        noteAvailable: false, skillAuthoringAvailable: false, liveSessionAvailable: false,
        roleNote: [roleLine(role, deps.roles, actor.scopeId), note].filter(Boolean).join("\n\n"),
        ...(offered ? { activeSession: {
          cli: offered.grant.cli, projectPath: offered.grant.projectPath, lastInstruction: offered.instruction,
          projectName: delegateProjectLabel(offered.grant.projectPath, projects),
        } } : {}),
      });
    } catch (err) {
      console.error(`[chatops] delegate outcome turn failed: ${err instanceof Error ? err.message : String(err)}`);
      return post(o.raw);
    }
    const cont = offered && result.proposedDelegate?.continue ? result.proposedDelegate : undefined;
    const reply = result.error !== undefined || (!cont && result.reply === CARD_LEAD) ? "" : result.reply.trim();
    if (!reply) return post(o.raw);
    appendHistory(conv, { role: "assistant", content: reply }, hid);
    if (!cont) return post(reply);
    const skipped = (why: string): Promise<void> => post(`${reply}\n\n${why}`);
    // Re-checked here and again right before dispatch (startRun's recheck): the person spoke since
    // the run ended, their role, the grant (generation, revocation, budget, same failure), the task's
    // skill gaining `browser`, a live session bound here, the CLI still installed.
    const recheck = (): string | undefined => {
      if (spoke(conv, actor.id) !== o.spokeAtEnd) return FOLLOW_UP_REPLIED;
      const now = deps.roles.roleOf({ fromId: actor.id, fromAltId: actor.altId, scopeId: actor.scopeId });
      if (!can(now, "delegate")) return refusal(needs("delegate"), now, "run tasks", deps.roles, actor.scopeId);
      if (deps.liveSessions.has(conv)) return followUpRefusedText("busy");
      return undefined;
    };
    const early = recheck();
    if (early) return skipped(early);
    const { continue: _c, ...plain } = cont;
    const skillName = plain.skillName ?? held?.grant.skillName;
    const browser = skillName !== undefined && skills.find((s) => s.name === skillName)?.browser === true;
    const fm = matchFollowUp(grants.get(conv)?.grant, {
      surface: grantSurface, scopeKey: conv, actorId: actor.id, projectPath: plain.projectPath,
      ...(plain.cli ? { cli: plain.cli } : {}), ...(plain.model ? { model: plain.model } : {}),
      ...(plain.skillName ? { skillName: plain.skillName } : {}), ...(browser ? { browser } : {}),
      generation: o.generation!,
    }, o.failure, Date.now());
    if (!fm.ok) return skipped(followUpRefusedText(fm.reason));
    const g = fm.grant;
    if (!deps.detectClis().includes(g.cli)) return skipped(followUpRefusedText("cli"));
    if (deps.runs.busy(conv, g.cli)) return skipped(followUpRefusedText("busy"));
    // Spends the budget before the run starts: a stopped or refused follow-up still counts.
    const next = reserveFollowUp(g, o.failure);
    grants.set(conv, { grant: next, instruction: plain.instruction });
    const proposal: ProposedDelegate = {
      ...plain, projectPath: g.projectPath, cli: g.cli,
      ...(g.model !== undefined ? { model: g.model } : {}), ...(g.skillName !== undefined ? { skillName: g.skillName } : {}),
    };
    const dispatchCheck = (): string | undefined => {
      const why = recheck();
      if (why) return why;
      const live = matchGrant(grants.get(conv)?.grant, { surface: grantSurface, scopeKey: conv, actorId: actor.id, generation: g.generation }, Date.now());
      return live.ok ? undefined : followUpRefusedText(live.reason);
    };
    await startRun(
      { proposal, conversationId: conv, ...(o.card !== undefined ? { cardActivityId: o.card } : {}), ...withNotify(o.notify) }, g.cli, g.model, actor.name, fx, undefined,
      { grant: next, recheck: dispatchCheck, followUp: next.followUps ?? 1, refused: skipped, ...(o.images ? { images: o.images } : {}) }, actor,
    );
  }

  /** Bean's diagnosis of a failed sprout delivered here (#1136): story 3's internal-turn shape (no
   * synthesized onMessage, the answered-runs dedupe), with the owner as the actor — never capped. */
  async function sproutDiagnosis(
    n: { conversationId: string; deliveryId: string; sprout: string; direct: boolean; scopeId?: string }, fx: BotEffects,
  ): Promise<void> {
    const ownerId = deps.roles.ownerId;
    const work = deps.backgroundWork;
    // read_sprout is the diagnosis: no owner or no state file here, no turn.
    if (!ownerId || !work || !deps.routines) return;
    const key = `sprout:${n.deliveryId}`;
    if (answeredRuns.has(key)) return;
    if (answeredRuns.size >= 1000) answeredRuns.clear();
    answeredRuns.add(key);
    const role = deps.roles.roleOf({ fromId: ownerId, scopeId: n.scopeId });
    if (role !== "owner") return;
    const conv = n.conversationId;
    const hid = n.direct ? historyId(conv) : conv;
    try {
      const [skills, projects, persona, all] = await Promise.all([loadActiveSkills(), deps.loadProjects(), deps.loadPersona(), deps.routines.load()]);
      const now = new Date();
      // Only the sprout that failed: its Run now card, nothing else in the catalog.
      const target = all.filter((r) => r.name === n.sprout && !isArchived(r, now));
      if (target.length === 0) return; // deleted or archived since
      const sprouts = deps.routines.sprouts;
      const routineAuthoring = await routineAuthoringFor(role, n);
      const detected = deps.detectClis();
      const result = await converse({
        skills, projects, persona, memories: [], cacheKey: "converse-chatops",
        deps: { chat: deps.chat, model: deps.model, rankByMeaning: deps.rankByMeaning },
        actions: makeSproutReadTools({ routines: deps.routines.load, skills: deps.loadSkills, stateFile: work.stateFile, dbFile: work.file, running: sprouts?.running, view: awarenessView(role, n.direct === true) }),
        history: await modelHistory(hid),
        latestUserText: sproutFailureAsk(n.sprout),
        delegateAvailable: false, noteAvailable: false, liveSessionAvailable: false,
        skillAuthoringAvailable: can(role, "skillWrites"), availableClis: detected, models: availableModels(deps.cliModels, detected),
        sproutCatalog: sprouts ? target.map((r) => ({ name: r.name, description: r.description, takesTask: r.todoDriven })) : [],
        ...(routineAuthoring ? { routineAuthoring } : {}),
        roleNote: roleLine(role, deps.roles, n.scopeId),
      });
      if (result.error !== undefined) return;
      const reply = result.reply.trim();
      if (reply) {
        appendHistory(conv, { role: "assistant", content: reply }, hid);
        await fx.post(reply);
      }
      await postSproutFixCard(result, {
        conversationId: conv, fromId: ownerId, fromName: deps.roles.ownerName, direct: n.direct, isOwner: true,
        permitted: permittedFor(role, n.scopeId, fx), persona, sprouts, sproutRoutines: target, routineAuthoring,
      }, fx);
    } catch (err) {
      console.error(`[chatops] sprout diagnosis failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** What a sprout draft may target, for `role` speaking in `at` (undefined = no drafting). Owner
   * only: who a routine may DM, and the existing names a draft would replace. A channel sink targets
   * the channel, never the session thread (threads archive). */
  async function routineAuthoringFor(role: Role, at: { direct?: boolean; scopeId?: string }): Promise<RoutineAuthoring | undefined> {
    if (!deps.routines || !can(role, "routineDrafts")) return undefined;
    const isOwner = role === "owner";
    const saved = isOwner ? await deps.routines.load() : undefined;
    const draftable = saved ? draftNames(saved, new Date()) : undefined;
    return {
      transport: deps.routines.transport,
      // Admins draft new routines only, so they never see (or target) the catalog.
      existing: draftable?.existing ?? [],
      ...(saved ? { saved } : {}),
      ...(draftable ? { listed: { live: draftable.live, archived: draftable.archived } } : {}),
      // Household members are the owner's to DM, never an admin's (#1222).
      recipients: isOwner ? await deps.routines.recipients() : [],
      ...(at.direct || !at.scopeId ? {} : { channelId: at.scopeId }),
      ...(isOwner && at.direct === true ? { home: true } : {}),
      ...(isOwner && at.direct === true && deps.routines.notify ? { notify: deps.routines.notify } : {}),
      cliModels: deps.cliModels,
      ...(deps.routines.destinations ? { destinations: deps.routines.destinations() } : {}),
      ...(deps.roles.ownerId ? { ownerIds: [deps.roles.ownerId] } : {}),
    };
  }

  /** A skill, sprout-run or sprout-draft card from `result` (false = none of those) — a typed turn's
   * and a sprout diagnosis's (#1136) fix card alike. The role was offered the tool; it's re-checked. */
  async function postSproutFixCard(result: ConverseResult, at: {
    conversationId: string; fromId: string; fromName: string; direct?: boolean; channelName?: string; isOwner: boolean;
    permitted: (cap: Capability, what: string) => Promise<boolean>; persona: Persona;
    sprouts: NonNullable<TeamsBotDeps["routines"]>["sprouts"]; sproutRoutines: Routine[]; routineAuthoring: RoutineAuthoring | undefined;
  }, fx: BotEffects): Promise<boolean> {
    const { permitted, isOwner, sprouts, routineAuthoring } = at;
    if (result.proposedSkill) {
      if (!(await permitted("skillWrites", "save skills"))) return true;
      const skill = result.proposedSkill;
      // Every skill (built-ins and disabled ones too): a replacement overrides whichever exists.
      const existing = (await deps.loadSkills()).find((s) => s.name === skill.name);
      const browser = skillBrowserChange(skill.body, existing?.browser === true);
      const { id } = deps.skillProposals.add({ skill, conversationId: at.conversationId, proposedBy: at.fromName });
      await postConfirmCard({
        id, conversationId: at.conversationId, kind: "skill", name: skill.name, drop: () => deps.skillProposals.claim(id),
        card: deps.cards.skillProposalCard({
          proposalId: id, name: skill.name, body: skill.body, updating: skill.updating,
          ...(browser ? { browser } : {}),
        }),
      }, fx, (activityId) => deps.skillProposals.setCardActivityId(id, activityId));
      return true;
    }
    if (result.proposedSproutRun) {
      if (!(await permitted("runRoutines", "run sprouts")) || !sprouts) return true;
      const name = result.proposedSproutRun.routine;
      const routine = at.sproutRoutines.find((r) => r.name === name);
      if (!routine) return true; // converse already refused names outside the catalog
      const { pending, seeded, held } = await sprouts.facts(routine);
      const home = homeDestination(at.persona.name, await deps.routines?.homeDms?.());
      const when = result.proposedSproutRun.at;
      const out = when !== undefined
        ? planSproutOnce(routine, when, home, new Date(), (await deps.routines?.loadStates?.())?.[name], held)
        : planSproutRun(routine, pending, seeded, home, held);
      if (!("plan" in out)) {
        await fx.post("problem" in out ? out.problem : SPROUT_BLOCKED[out.blocked](name));
        return true;
      }
      if (at.direct !== true) {
        // Others read this chat: what holds it and what it's wired to go to the owner's DM.
        delete out.plan.thenTargets;
        if (out.plan.held) {
          out.plan.held.text = BLOCKED_IN_DM;
          void sendHeldDetails([routine]);
        }
      }
      const p = sprouts.proposals.add({
        plan: out.plan, ...(out.plan.held?.canForce ? { force: true as const } : {}), conversationId: at.conversationId, proposedById: at.fromId,
        ...(at.direct ? {} : { channel: at.conversationId }),
      });
      await postConfirmCard({
        id: p.id, conversationId: at.conversationId, kind: "sprout", name: out.plan.routine, drop: () => sprouts.proposals.claim(p.id),
        card: deps.cards.sproutRunCard({ proposalId: p.id, plan: out.plan }),
      }, fx, (activityId) => sprouts.proposals.setCardActivityId(p.id, activityId));
      return true;
    }
    if (result.proposedRoutine) {
      if (!(await permitted("routineDrafts", "set up sprouts"))) return true;
      if (!deps.routines || !deps.cards.routineProposalCard) return true;
      let proposal = result.proposedRoutine;
      const draftName = String(proposal.routine.name);
      const current = isOwner ? await deps.routines.load() : [];
      const target = current.find((x) => x.name === draftName);
      const unreadable = unreadableNameProblem(draftName, await deps.routines.unreadable());
      if (unreadable && !proposal.problem) proposal = { ...proposal, problem: unreadable };
      // An invalid draft can be any shape; its card offers no Save. converse() already carried over the
      // fields it left out, so the definition it took them from must still be the saved one.
      if (isOwner && !proposal.problem) {
        const other = caseClash(draftName, current);
        if (other) proposal = { ...proposal, problem: nameTaken(other) };
        else if (definitionSnapshot(draftName, current) !== proposal.prior) proposal = { ...proposal, problem: `"${draftName}" changed while I was drafting — ask me again` };
      }
      if (!isOwner && !proposal.problem && isCoordinated(proposal.routine)) proposal = { ...proposal, problem: OWNER_COORDINATION };
      if (!proposal.problem) proposal = { ...proposal, routine: draftHome(proposal.routine, isOwner && at.direct === true) };
      if (!isOwner && !proposal.problem) {
        // An admin's draft starts off, and a name clash is shown up front ("Can't save").
        const name = String(proposal.routine.name);
        const taken = (await deps.routines.load()).some((x) => x.name.toLowerCase() === name.toLowerCase());
        proposal = { ...proposal, routine: { ...proposal.routine, enabled: false }, ...(taken ? { problem: nameTaken(name) } : {}) };
      }
      if (!proposal.problem && at.direct !== true && target?.feedBrain) proposal = { ...proposal, problem: feedBrainChannelEdit(target.name) };
      const context = {
        ...(proposal.routine.feedBrain && (await deps.routines.proactivity?.()) === "off" ? { checkInsOff: true } : {}),
        ...(proposal.routine.sinks?.notify ? (deps.routines.notify ? { notify: deps.routines.notify } : { noNotify: true }) : {}),
      };
      const { proposals } = deps.routines;
      const draft = {
        proposal, conversationId: at.conversationId, proposedBy: at.fromName,
        proposedById: at.fromId, byOwner: isOwner, ...(at.direct === true ? { direct: true as const } : {}), ...(at.channelName ? { where: at.channelName } : {}),
        home: homeDestination(at.persona.name, await deps.routines.homeDms?.()),
        ...(routineAuthoring?.channelId ? { channelId: routineAuthoring.channelId } : {}),
        context,
      };
      const recipients = routineAuthoring?.recipients ?? [];
      const name = String(proposal.routine.name);
      if (proposal.problem) {
        // Nothing to confirm: the card only says why it can't be saved, so it's neither stored nor tracked.
        await fx.postCard(deps.cards.routineProposalCard(routineCardInput({ ...draft, id: "", createdAt: 0 }, recipients, deps.roles.ownerName)));
        recordCard(at.conversationId, "sprout draft", "failed", name);
        return true;
      }
      const pending = proposals.add(draft);
      await postConfirmCard({
        id: pending.id, conversationId: at.conversationId, kind: "sprout draft", name, drop: () => proposals.claim(pending.id),
        card: deps.cards.routineProposalCard(routineCardInput(pending, recipients, deps.roles.ownerName)),
      }, fx, (activityId) => proposals.setCardActivityId(pending.id, activityId));
      return true;
    }
    return false;
  }

  // A picked skill must still exist and be enabled (never a silent bare-instruction start), and a
  // browser skill can't run on opencode.
  async function liveSkill(cli: LiveCli, skillName: string | undefined): Promise<{ skill?: Skill; refusal?: string }> {
    if (!skillName) return {};
    const skill = (await loadActiveSkills()).find((s) => s.name === skillName);
    if (!skill) return { refusal: `I can't find the \`${skillName}\` skill any more — pick one that still exists.` };
    if (skill.browser && cli === "opencode") return { refusal: OPENCODE_BROWSER_REFUSAL };
    return { skill };
  }

  // The live card's effective CLI and skill once a submit's selections (Teams merges them into
  // Start; Discord applied them already, so its value omits them) land on the proposal. A resume
  // keeps the CLI frozen from its row.
  const liveCliOf = (p: ProposedLiveSession, v: CardAction["value"]): LiveCli =>
    p.resume?.cli ?? (isLiveCli(v.cli) ? v.cli : p.cli) ?? liveClis()[0] ?? "claude";
  const liveSkillNameOf = (p: ProposedLiveSession, v: CardAction["value"]): string | undefined =>
    v.skillName === undefined ? p.skillName : v.skillName === "__none__" ? undefined : v.skillName || undefined;

  // The result card replaces the proposal card that showed the prompt: a fresh session's carries it on.
  const shownPrompt = (p: ProposedLiveSession): { prompt?: string } => (p.resume || !p.instruction ? {} : { prompt: p.instruction });

  /** `owner` set = the owner tapped Start (or Continue live at the desk): the conversation goes
   * into the catalog with this session's live binding. `quiet` = a desk resume: a refusal is only
   * returned (the desk shows its own line), never posted to the channel. */
  // A linked conversation's session is steered by its owner only (#1585): never war-room, never co-drivers.
  const steeringFor = (p: PendingLiveSession): "open" | "restricted" => (isBound(p.conversationId) ? "restricted" : p.proposal.steering ?? "restricted");
  const NO_CODRIVERS = "Co-drivers aren't available in a linked conversation — only you steer its session.";

  // A thread linked to a desk chat (#1586) runs its agent sessions on the host: a start, resume or card tap is a
  // `bound-start` the host re-validates; the card and replies come back as bound-live-events.
  const linkedTo = (conv: string): Binding | undefined => (deps.hostBound && deps.dbFile ? bindingFor(deps.dbFile, "discord", conv) : undefined);
  const hostStartText = (r: Exclude<BoundAnswer, { ok: true }>["refused"]): string => {
    switch (r) {
      case "invalid-selection": return "The Mac refused that session — its CLI is off, or the model, project or skill isn't available there. Nothing was started.";
      case "busy": return "The Mac can't open that session in this chat now — that agent is already open, another project is in use, or the session limit is reached.";
      case "no-record": return "There's no session on the Mac to continue in this thread.";
      case "stale-generation": return "This thread isn't linked to that desk chat any more — nothing was started.";
      case "unreachable": return "Bean's desktop app didn't confirm that — check the desk before trying again.";
      default: return "The session couldn't start on the Mac.";
    }
  };
  const hostStartAck = (r: BoundAnswer): DeskAckResult => {
    if ("ok" in r) return { ok: true };
    switch (r.refused) {
      case "busy": case "stopping": case "queue-full": return { refused: "channel-busy" };
      case "stale-generation": return { refused: "not-eligible" };
      case "unreachable": return { refused: "post-failed" };
      default: return { refused: "no-record" };
    }
  };
  /** Only the owner starts a session on the Mac: the configured owner, also the binding's. */
  const linkOwner = (link: Binding, starterId: string): boolean => !!deps.roles.ownerId && starterId === deps.roles.ownerId && link.ownerId === starterId;
  async function hostStart(p: PendingLiveSession, link: Binding, startedBy: string, starterId: string, fx: BotEffects, quiet: boolean): Promise<DeskAckResult> {
    const conv = p.conversationId;
    const resume = p.proposal.resume;
    const fromCard = p.id !== "desk";
    const finish = async (answer: BoundAnswer, text?: string): Promise<DeskAckResult> => {
      const ok = "ok" in answer;
      if (fromCard) recordCard(conv, "live session", ok ? "started" : "didn't start");
      if ("refused" in answer && !quiet) await fx.post(text ?? hostStartText(answer.refused));
      if (p.cardActivityId !== undefined) {
        const projectName = await projectLabel(resume?.projectPath ?? p.proposal.projectPath, !!resume);
        const outcome = ok ? "started" : "refused" in answer && answer.refused === "busy" ? "failed" : "cancelled";
        await fx.updateCard(p.cardActivityId, deps.cards.liveSessionResultCard({ projectName, startedBy, outcome, ...shownPrompt(p.proposal) }));
      }
      return hostStartAck(answer);
    };
    if (!linkOwner(link, starterId)) {
      return finish({ refused: "stale-generation" }, `Only ${deps.roles.ownerName} can start a session on the Mac from this thread.`);
    }
    const host = deps.hostBound!;
    const target = { conversationId: conv, generation: link.generation };
    // A Continue live card resumes exactly the session it names (the host validates that run).
    if (resume) return finish(await host.start({ ...target, action: "resume", sessionId: resume.sessionId }));
    // The opening line goes in the thread's log: the host reads it there by seq (no text goes bot → host).
    const text = p.proposal.instruction.trim();
    const seq = text ? deps.conversations.appendReturningSeq(conv, { role: "user", content: speakerLine(deps.roles.ownerName, text) }) : undefined;
    if (text && seq === undefined) return finish({ refused: "unreachable" });
    const cli = p.proposal.cli ?? liveClis()[0] ?? "claude";
    const model = liveModelFor(cli, p.proposal.model);
    return finish(await host.start({
      ...target, action: "start",
      selection: { cli, ...(model ? { model } : {}), ...(p.proposal.projectPath ? { project: p.proposal.projectPath } : {}), ...(p.proposal.skillName ? { skill: p.proposal.skillName } : {}) },
      ...(seq !== undefined ? { seq } : {}),
    }));
  }

  async function startLiveSessionAction(
    p: PendingLiveSession, startedBy: string, starterId: string, fx: BotEffects,
    owner?: { altId?: string; place: ConversationPlace; scopeId?: string }, quiet = false,
  ): Promise<DeskAckResult> {
    const updateTo = async (card: object): Promise<void> => {
      if (p.cardActivityId !== undefined) await fx.updateCard(p.cardActivityId, card);
    };
    // A linked thread (#1586): the session starts on the host, never here.
    const link = linkedTo(p.conversationId);
    if (link) return hostStart(p, link, startedBy, starterId, fx, quiet);
    const resume = p.proposal.resume;
    // A resume runs on the CLI frozen from its row; another installed CLI never substitutes.
    const cli = resume?.cli ?? p.proposal.cli ?? liveClis()[0] ?? "claude";
    let refusal = resume ? resumeRefusal(resume, starterId) : undefined;
    refusal ??= liveClis().includes(cli) ? undefined : { refused: "cli-missing", text: `${cli} isn't installed any more.` };
    // A linked thread's session already runs on the host (#1585): never a second, bot-held one over it.
    const hosted = hostHeld(p.conversationId);
    refusal ??= hosted ? { refused: "channel-busy", text: liveBusyLine(hosted.cli) } : undefined;
    // A resume has no opening turn for a skill to frame.
    const picked = refusal || resume ? {} : await liveSkill(cli, p.proposal.skillName);
    if (picked.refusal) refusal = { refused: "no-record", text: picked.refusal };
    // The claimed proposal is frozen, so this is the race-free registry check (Start's pre-claim
    // check can go stale while the card sits). A resume keeps its recorded, maybe unregistered, folder.
    if (!refusal && !resume && !(await registeredProject(p.proposal.projectPath))) {
      refusal = { refused: "no-record", text: "That project isn't registered any more — this session wasn't started." };
    }
    // A desk move/resume ("desk") had no offer card, so it leaves no card record.
    const fromCard = p.id !== "desk";
    if (refusal) {
      if (fromCard) recordCard(p.conversationId, "live session", "didn't start");
      if (!quiet) await fx.post(refusal.text);
      const outcome = refusal.refused === "channel-busy" ? "failed" : "cancelled";
      await updateTo(deps.cards.liveSessionResultCard({ projectName: await projectLabel(resume?.projectPath ?? p.proposal.projectPath, !!resume), startedBy, outcome, ...shownPrompt(p.proposal) }));
      return { refused: refusal.refused };
    }
    if (resume) p.proposal.projectPath = resume.projectPath;
    const projectName = await projectLabel(p.proposal.projectPath, !!resume);
    // Plain-text stream messages: prefer the surface's real text path (postStream/editStream);
    // fall back to the card channel where {content} already IS a plain message (Discord).
    const sink: LiveSessionSink = {
      post: fx.postStream ?? ((text) => fx.postCard({ content: text })),
      edit: fx.editStream ?? ((id, text) => fx.updateCard(id, { content: text })),
      typing: fx.sendTyping,
      ...(fx.sendFile ? { sendFile: fx.sendFile } : {}),
    };
    // A picked skill's body frames the opening turn (composePrompt = body + "## Task" + text). A
    // resume has none: the channel's first message opens it, so no turn is spent until then.
    const instruction = resume ? "" : picked.skill ? composePrompt(picked.skill, p.proposal.instruction) : p.proposal.instruction;
    const conv = p.conversationId;
    // Before start(): the CLI's session id lands on this row. A resume binds its known id now (the
    // registry reports no id for it); a fresh session stays unbound until its id is recorded.
    if (owner && !deps.liveSessions.has(conv)) {
      deps.catalog?.upsert({
        conversationId: conv, place: owner.place, ownerId: starterId, ownerAltId: owner.altId,
        live: { cli, ...(resume ? { sessionId: resume.sessionId } : {}) },
        // A DM has no recall/permission scope (the surface may still report its channel id).
        ...(owner.place.kind === "dm" ? {} : { scopeId: owner.scopeId }),
      });
    }
    const resetsAtLaunch = resets.get(conv) ?? 0;
    let run: string | undefined; // set right after start(); turn results only arrive later
    // For the ended card (#1002): the session to continue (a fresh one's arrives via onSessionId,
    // once its delegate_runs row is written), this session's turns and the last thing the agent
    // said — streamed text too, so a turn stopped mid-way still shows where it stopped.
    let sessionId = resume?.sessionId;
    let turns = 0;
    let lastSaid: string | undefined;
    const liveWire = resolveWireModel(deps.cliModels, cli, liveModelFor(cli, p.proposal.model));
    const started = deps.liveSessions.start({
      channelId: p.conversationId,
      projectPath: p.proposal.projectPath,
      instruction,
      ask: p.proposal.instruction,
      cli,
      ...(liveWire.model ? { model: liveWire.model } : {}),
      ...(liveWire.effort ? { effort: liveWire.effort } : {}),
      ...(resume ? { resume: resume.sessionId } : {}),
      starterId,
      audit: {
        starterName: startedBy, ...(p.proposedBy ? { askedBy: { name: p.proposedBy } } : {}),
        ...(picked.skill ? { skill: picked.skill.name } : {}),
      },
      // Default restricted: only the starter (+ any co-drivers they add) steers, unless they
      // flipped the card to war-room.
      steering: steeringFor(p),
      sink,
      onTurnResult: (result) => {
        turns++;
        lastSaid = result;
        appendHistory(p.conversationId, { role: "assistant", content: `[live session] ${result}` });
        // ponytail: the last 2000 chars — where an agent's closing question sits.
        noteLiveTurn(conv, run, { role: "assistant", content: result.slice(-2000) });
      },
      onAgentText: (text) => {
        lastSaid = text;
      },
      onSessionId: (id: string) => {
        sessionId = id;
        // A `/new` since launch unbound the conversation; a late id must not bind it again.
        if (owner && (resets.get(conv) ?? 0) === resetsAtLaunch) deps.catalog?.setLiveSession(conv, cli, id);
      },
      onEnded: (notice) => {
        if (run && liveTurns.get(conv)?.run === run) liveTurns.delete(conv);
        updateToEnded().catch(logRunEffectError);
        fx.post(notice).catch(logRunEffectError);
      },
    });
    async function updateToEnded(): Promise<void> {
      // The session id doesn't change across a resume, so the ended card can offer it again; a
      // resume's card says what it continued.
      const prompt = resume ? resume.instruction : p.proposal.instruction;
      const line = lastSaidLine(lastSaid);
      await updateTo(deps.cards.liveSessionResultCard({
        projectName, startedBy, outcome: "ended", agent: cli, turns,
        ...(prompt ? { prompt } : {}), ...(line ? { lastLine: line } : {}), ...continueLive(cli, sessionId),
      }));
    }
    run = deps.liveSessions.generation(conv);
    if (started === "channel") {
      if (fromCard) recordCard(conv, "live session", "didn't start");
      if (!quiet) await fx.post("A live session is already running in this channel — say `stop` to end it first.");
      await updateTo(deps.cards.liveSessionResultCard({ projectName, startedBy, outcome: "failed", ...shownPrompt(p.proposal) })).catch(logRunEffectError);
      return { refused: "channel-busy" };
    }
    // The opening prompt is a turn like any steering message (steerLive): saved before its answer,
    // or history (and the desktop's synced view) holds the agent's reply to nothing.
    if (fromCard) recordCard(conv, "live session", "started");
    if (!resume && p.proposal.instruction) {
      appendHistory(conv, { role: "user", content: speakerLine(startedBy, p.proposal.instruction) });
    }
    await updateTo(deps.cards.liveSessionResultCard({ projectName, startedBy, outcome: "started", ...shownPrompt(p.proposal) }));
    // A resume's project and CLI were locked to its row, not picked — nothing to remember.
    if (!resume) {
      const memory = await deps.loadModelMemory();
      await deps.saveModelMemory({
        ...memory,
        [LIVE_PROJECT]: p.proposal.projectPath, [LIVE_CLI]: cli,
        [liveModelKey(cli)]: liveModelFor(cli, p.proposal.model) ?? "", [LIVE_SKILL]: picked.skill?.name ?? "",
      });
    }
    const mode = steeringFor(p);
    const ready = resume ? " It picks up where it left off on your next message." : "";
    await fx.post(mode === "open"
      ? `War-room mode: anyone here can steer. Say \`stop\` to end it.${ready}`
      : `Restricted mode: only you steer. Add co-drivers with \`+driver @name\`, remove with \`-driver @name\`. Say \`stop\` to end it.${ready}`);
    return { ok: true };
  }

  // A live card's project is client-influenced (Teams' Start submit, Discord's select): only an
  // exact registry match may become the cwd. No `__none__`/scratch here, unlike the delegate card.
  async function registeredProject(path: string): Promise<string | undefined> {
    return path ? (await deps.loadProjects()).find((pr) => pr.path === path)?.path : undefined;
  }

  // Shared by Start and the desk's Continue live. Re-checked at the launch point (the row or
  // folder may have gone while the card sat); the launch is always in the recorded folder — never
  // a path that arrived with the submit.
  function resumeRefusal(
    resume: NonNullable<ProposedLiveSession["resume"]>, starterId: string,
  ): { refused: DeskRefusal; text: string } | undefined {
    const found = deps.findDelegateRun?.(resume.sessionId) ?? { refusal: NO_RUN_RECORD };
    if ("refusal" in found) return { refused: "no-record", text: found.refusal };
    if (found.run.projectPath !== resume.projectPath || found.run.cli !== resume.cli) return { refused: "no-record", text: NO_RUN_RECORD };
    // Restricted needs an owner to gate on; the registry would otherwise open it to everyone.
    if (!starterId) return { refused: "not-eligible", text: "I couldn't tell who tapped Start, so I won't continue that session." };
    return undefined;
  }

  // Post the confirm-first Start/Cancel card. Shared by the LLM path (propose_live_session)
  // and the explicit /live-session command — both just fill in a ProposedLiveSession.
  async function postLiveSessionProposal(
    live: ProposedLiveSession, conversationId: string, proposedBy: string, fx: BotEffects, rememberProject = false,
  ): Promise<void> {
    const [projects, skills, memory] = await Promise.all([deps.loadProjects(), loadActiveSkills(), deps.loadModelMemory()]);
    const clis = liveClis();
    // A fresh card's unstated picks fall back to the last started session's, while they still
    // exist; a resume is locked to its row. `rememberProject` = the caller had no project in mind.
    const last = (key: string): string | undefined => (live.resume ? undefined : memory[key]);
    const lastCli = last(LIVE_CLI);
    // Frozen on a resume; a fresh card defaults to the last CLI, else claude when it's here.
    const cli = live.resume?.cli ?? [live.cli, lastCli].find((c): c is LiveCli => isLiveCli(c) && clis.includes(c)) ?? clis[0] ?? "claude";
    const lastProject = rememberProject ? projects.find((pr) => pr.path === last(LIVE_PROJECT))?.path : undefined;
    // The card offers only picker skills, so its pick (stated or remembered) must be one — never a hidden step skill it can't show.
    const pickable = pickerSkills(skills, projects);
    const onCard = (name: string | undefined): string | undefined => pickable.find((s) => s.name === name)?.name;
    const proposal: ProposedLiveSession = {
      ...live,
      ...(lastProject ? { projectPath: lastProject } : {}),
      model: liveModelFor(cli, live.model ?? last(liveModelKey(cli))),
      ...(live.resume ? {} : { cli, skillName: onCard(live.skillName) ?? onCard(last(LIVE_SKILL)) }),
    };
    const projectName = await projectLabel(proposal.projectPath, !!live.resume);
    const { id } = deps.liveSessionProposals.add({ proposal, conversationId, proposedBy });
    const card = deps.cards.liveSessionProposalCard({
      proposalId: id, projectName, instruction: proposal.instruction, model: proposal.model, skillName: proposal.skillName,
      projects: projects.map((p) => ({ name: p.name, path: p.path })),
      // Every live CLI's models, tagged; the card shows those of the selected CLI (Discord) or
      // all of them (Teams, resolved within the CLI at Start).
      models: availableModels(deps.cliModels, live.resume ? [cli] : clis),
      skills: pickable.map((s) => ({ name: s.name })),
      cli,
      ...(live.resume ? { clis: [], continues: live.resume.instruction, agent: cli } : { clis }),
    });
    await postConfirmCard({ id, conversationId, kind: "live session", card, ...(live.resume ? {} : { prompt: proposal.instruction ?? "" }), drop: () => deps.liveSessionProposals.claim(id) },
      fx, (activityId) => deps.liveSessionProposals.setCardActivityId(id, activityId));
  }

  // Display name for a delegate's project. Shared channel: the scratch workspace and an
  // unregistered folder never show their absolute path.
  function delegateProjectLabel(path: string, projects: Project[]): string {
    return projects.find((pr) => pr.path === path)?.name
      ?? (path === deps.scratchPath ? "No project (scratch)" : basename(path) || "project");
  }

  // Display name for a project path. A resumed session's folder may be unregistered and the card
  // goes to a shared channel, so it falls back to the folder name, never the path.
  async function projectLabel(path: string, hidePath = false): Promise<string> {
    const name = (await deps.loadProjects()).find((p) => p.path === path)?.name;
    return name ?? (hidePath ? basename(path) || "project" : path);
  }

  // Continue live (finished-card button, or `/live-session resume <id>`): post the live confirm
  // card locked to the recorded run. Returns the refusal, or undefined once the card is posted.
  async function proposeResumeLive(conversationId: string, sessionId: string, proposedBy: string, fx: BotEffects): Promise<string | undefined> {
    if (!deps.liveSessionsEnabled()) return "Live sessions are disabled here.";
    const found = deps.findDelegateRun?.(sessionId) ?? { refusal: NO_RUN_RECORD };
    if ("refusal" in found) return found.refusal;
    const { run } = found;
    if (!liveClis().includes(run.cli)) return `${run.cli} isn't installed any more.`;
    await fx.post(CARD_LEAD); // no converse() in this path, so no sentence of the model's (#978)
    await postLiveSessionProposal({
      // No opening turn: the session opens on the channel's first message.
      projectPath: run.projectPath, instruction: "", steering: "restricted",
      resume: { sessionId: run.sessionId, projectPath: run.projectPath, instruction: run.instruction, cli: run.cli },
    }, conversationId, proposedBy, fx);
    return undefined;
  }

  /** What an update of a note Bean read changes (#1429), for its proposal and failed cards. */
  const noteChangeOf = (note: ProposedNote): { change?: NoteChange } => (note.baseVersion === undefined ? {} : {
    change: { fromTitle: note.originalTitle ?? note.title, fromVersion: note.baseVersion, added: note.added ?? [], removed: note.removed ?? [] },
  });

  async function handleNoteAction(
    kind: "save-note" | "cancel-note",
    proposalId: string | undefined,
    actor: string,
    conversationId: string,
    fx: BotEffects,
  ): Promise<void> {
    if (!proposalId) return;
    const held = deps.noteProposals.peek(proposalId);
    if (held && held.conversationId !== conversationId) {
      await fx.post(CARD_NOT_HERE);
      return;
    }
    const pending = confirmCards.state(proposalId) === "open" ? deps.noteProposals.claim(proposalId) : undefined;
    if (!pending) return lateTap(proposalId, conversationId, "note", fx);
    confirmCards.answer(proposalId);
    const resultCard = (outcome: NoteResultCardInput["outcome"], draft?: NoteResultCardInput["draft"]): object =>
      deps.cards.noteResultCard({ title: pending.note.title, savedBy: actor, outcome, ...(draft ? { draft } : {}) });
    const updateTo = async (card: object): Promise<void> => {
      if (pending.cardActivityId !== undefined) await fx.updateCard(pending.cardActivityId, card);
    };
    if (kind === "cancel-note") {
      recordCard(pending.conversationId, "note", "cancelled");
      await updateTo(resultCard("cancelled"));
      return;
    }
    let saved = false; // a failed card edit or receipt after the save isn't a failed save
    try {
      const body = pending.images?.length && deps.saveNoteImage
        ? await attachNoteImages(deps.saveNoteImage, pending.note.body, pending.images)
        : pending.note.body;
      await deps.saveNote({
        title: pending.note.title, body,
        project: pending.note.project, slug: pending.note.slug, source: "chat",
        // An update of a note Bean read this turn: refused if it changed since (#1429).
        expectedVersion: pending.note.baseVersion,
      });
      saved = true;
      recordCard(pending.conversationId, "note", "saved");
      await updateTo(resultCard("saved"));
      await fx.post(`Saved note "${pending.note.title}".`);
    } catch (err) {
      if (!saved) recordCard(pending.conversationId, "note", "failed");
      if (err instanceof NoteChangedError) {
        await fx.post(`"${pending.note.originalTitle ?? pending.note.title}" changed since Bean read it — ask again.`);
        await updateTo(resultCard("stale"));
        return;
      }
      await fx.post(`Couldn't save the note: ${err instanceof Error ? err.message : String(err)}`);
      if (!saved) await updateTo(resultCard("failed", { body: pending.note.body, ...noteChangeOf(pending.note) })).catch(logRunEffectError);
    }
  }

  async function handleNoteArchiveAction(
    kind: "archive-note" | "cancel-archive-note",
    proposalId: string | undefined,
    actor: string,
    conversationId: string,
    fx: BotEffects,
  ): Promise<void> {
    if (!proposalId) return;
    const held = deps.noteArchiveProposals.peek(proposalId);
    if (held && held.conversationId !== conversationId) {
      await fx.post(CARD_NOT_HERE);
      return;
    }
    const pending = confirmCards.state(proposalId) === "open" ? deps.noteArchiveProposals.claim(proposalId) : undefined;
    if (!pending) return lateTap(proposalId, conversationId, "note archive", fx);
    confirmCards.answer(proposalId);
    const updateTo = async (card: object): Promise<void> => {
      if (pending.cardActivityId !== undefined) await fx.updateCard(pending.cardActivityId, card);
    };
    if (kind === "cancel-archive-note") {
      recordCard(pending.conversationId, "note archive", "cancelled");
      await updateTo(deps.cards.noteArchiveResultCard({ title: pending.title, by: actor, outcome: "cancelled" }));
      return;
    }
    const failedCard = (): Promise<void> =>
      updateTo(deps.cards.noteArchiveResultCard({ title: pending.title, by: actor, outcome: "failed" })).catch(logRunEffectError);
    let archived = false;
    try {
      if (!(await deps.archiveNote(pending.slug))) {
        recordCard(pending.conversationId, "note archive", "failed");
        await fx.post(`"${pending.title}" is already archived or gone.`);
        await failedCard();
        return;
      }
      archived = true;
      recordCard(pending.conversationId, "note archive", "archived");
      await updateTo(deps.cards.noteArchiveResultCard({ title: pending.title, by: actor, outcome: "archived", noteId: pending.slug }));
    } catch (err) {
      if (!archived) recordCard(pending.conversationId, "note archive", "failed");
      await fx.post(`Couldn't archive the note: ${err instanceof Error ? err.message : String(err)}`);
      if (!archived) await failedCard();
    }
  }

  // Restore button on an archive receipt. The note id rides the button (like Forget) and restore
  // is idempotent, so no proposal store.
  async function handleRestoreNote(slug: string | undefined, actor: string, fx: BotEffects): Promise<void> {
    if (!slug) return;
    try {
      const outcome = await deps.restoreNote(slug);
      await fx.post(outcome === "restored" ? `Restored (by ${actor}).`
        : outcome === "live" ? "Already restored." : "That note was permanently deleted — it can't be restored.");
    } catch (err) {
      await fx.post(`Couldn't restore the note: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** The owner's reply to a sprout's post (#1135) → that sprout's todo card, text = the answer plus the
   * quoted post (a plain sprout takes it as an answer, a todo-driven one as a todo). Anyone else gets
   * one line on a plain sprout and today's turn on a todo-driven one. False = a normal turn. */
  async function offerSproutAnswer(msg: IncomingMessage, role: Role, hid: string, fx: BotEffects): Promise<boolean> {
    const replied = msg.repliedTo;
    const answer = (msg.typedText ?? msg.text).trim();
    // Teams' name is a header candidate: only a sprout that exists (and takes answers) counts.
    if (!replied?.sprout || !replied.byBean || replied.unavailable || !answer || !deps.routines || !deps.queueTodoDispatch) return false;
    const now = new Date();
    const target = (await deps.routines.load()).find((r) => r.name === replied.sprout && !isArchived(r, now));
    if (!target || !answerCard(target)) return false;
    const name = target.name;
    // A todo-driven sprout keeps today's turn for anyone but the owner (members may queue on it).
    if (role !== "owner" && target.todoDriven) return false;
    if (role !== "owner") {
      await fx.reply(`Only ${deps.roles.ownerName} can answer ${name}.`);
      return true;
    }
    const text = answerTodoText(answer, replied.text);
    const runNow = can(role, "runRoutines") && deps.routines.sprouts !== undefined;
    const when = todoRunHint(target, now);
    const lead = `Confirm below and I'll pass that to ${name} so it doesn't ask again — it reads your answer on its next run.`;
    appendHistory(msg.conversationId, { role: "user", content: speakerLine(msg.fromName, msg.text) }, hid);
    appendHistory(msg.conversationId, { role: "assistant", content: lead }, hid);
    await fx.reply(lead);
    const { id } = deps.todoProposals.add({
      todo: { routine: name, text }, conversationId: msg.conversationId, proposedBy: msg.fromName, requesterId: msg.fromId,
      member: false, report: msg.direct ? {} : { channel: msg.conversationId }, answer: true,
    });
    await postConfirmCard({
      id, conversationId: msg.conversationId, kind: "todo", name, drop: () => deps.todoProposals.claim(id),
      card: deps.cards.todoProposalCard({
        proposalId: id, routine: name, text, answer: true, ...(when ? { when } : {}), ...(runNow ? { runNow: true } : {}),
      }),
    }, fx, (activityId) => deps.todoProposals.setCardActivityId(id, activityId));
    return true;
  }

  /** What a todo card may say about what holds its sprout; undefined = nothing does. */
  async function todoHeld(name: string, isOwner: boolean, direct: boolean): Promise<{ line: string; force?: true } | undefined> {
    const facts = deps.routines?.sprouts?.facts;
    const routine = facts && (await deps.routines!.load()).find((r) => r.name === name);
    const hold = routine && (await facts(routine)).held;
    if (!hold) return undefined;
    return {
      line: !isOwner ? TODO_HELD_MEMBER : direct ? todoHeldOwner(hold.on) : BLOCKED_IN_DM,
      ...(isOwner && hold.canForce ? { force: true as const } : {}),
    };
  }

  /** The details a shared chat was only promised, to the owner's DM. */
  async function sendHeldDetails(routines: Routine[]): Promise<void> {
    try {
      const facts = deps.routines?.sprouts?.facts;
      if (!facts) return;
      const held = (await Promise.all(routines.map(async (r) => ({ name: r.name, hold: (await facts(r)).held })))).filter((h) => h.hold);
      const shown = held.slice(0, 20).map((h) => `${h.name} is held: ${h.hold!.text}`);
      if (held.length > shown.length) shown.push(`…and ${held.length - shown.length} more — see Sprouts`);
      await deps.routines!.notifyOwner(shown.length > 0 ? shown.join("\n") : "Nothing holds your sprouts right now.");
    } catch (err) {
      console.error("bean: sending hold details failed:", err instanceof Error ? err.message : String(err));
    }
  }

  // Signal and group-pause cards (#1673): the owner's DM only. The store keeps what was confirmed; this
  // keeps the posted card, to settle it in place.
  const boardCards = new Map<string, { card: CoordinationCard; conversationId: string; fromId: string; activityId?: string }>();
  const boardOwner = (conversationId: string, fromId: string): string => `${conversationId}|${fromId}`;
  const boardKind = (c: CoordinationCard): CardRecordKind => (c.kind === "signal" ? "signal" : "group pause");
  async function postBoardCard(card: CoordinationCard, at: { conversationId: string; fromId: string }, fx: BotEffects): Promise<void> {
    const { conversationId, fromId } = at;
    const posted: { card: CoordinationCard; conversationId: string; fromId: string; activityId?: string } = { card, conversationId, fromId };
    boardCards.set(card.id, posted); // before the post: a tap can beat its answer
    await postConfirmCard({
      id: card.id, conversationId, kind: boardKind(card), card: deps.cards.coordinationCard!({ card }),
      drop: () => {
        boardCards.delete(card.id);
        deps.coordination?.cancel(card.id, card.kind, boardOwner(conversationId, fromId));
      },
    }, fx, (activityId) => { posted.activityId = activityId; });
  }

  async function handleBoardAction(proposalId: string | undefined, kind: "signal" | "group pause", confirm: boolean, action: CardAction, fx: BotEffects): Promise<void> {
    const store = deps.coordination;
    if (!proposalId || !store) return;
    const c = boardCards.get(proposalId);
    if (c && (c.conversationId !== action.conversationId || ![action.fromId, action.fromAltId].includes(c.fromId))) {
      await fx.post("Only whoever asked for that change can confirm it, in the chat they asked in.");
      return;
    }
    if (!c || boardKind(c.card) !== kind || confirmCards.state(proposalId) !== "open") return lateTap(proposalId, action.conversationId, kind, fx);
    confirmCards.answer(proposalId);
    boardCards.delete(proposalId);
    const { card } = c;
    const owner = boardOwner(c.conversationId, c.fromId);
    const settle = async (state: CardRecordState, result: string): Promise<void> => {
      recordCard(c.conversationId, boardKind(card), state);
      if (c.activityId) await fx.updateCard(c.activityId, deps.cards.coordinationCard!({ card, result }));
      else await fx.post(result); // tapped before its post answered: there's no card to settle yet
    };
    if (!confirm) {
      store.cancel(card.id, card.kind, owner);
      await settle("cancelled", "Cancelled");
      return;
    }
    let a: CoordinationAnswer;
    try {
      a = await store.confirm(card.id, card.kind, owner);
    } catch (err) {
      a = { problem: `Couldn't change it: ${err instanceof Error ? err.message : String(err)}` };
    }
    if ("done" in a) {
      const word = COORDINATION_WORDS[card.action].done;
      await settle(word.toLowerCase() as CardRecordState, word);
    } else if ("changed" in a) {
      // Together: the replacement is tracked from the moment it exists, however slow the old card's edit is.
      await Promise.all([settle("expired", COORDINATION_CHANGED), postBoardCard(a.changed, c, fx)]);
    } else await settle("failed", a.problem);
  }

  async function handleTodoAction(
    kind: "run-todo" | "queue-todo" | "cancel-todo",
    proposalId: string | undefined,
    action: CardAction,
    isOwner: boolean,
    fx: BotEffects,
  ): Promise<void> {
    if (!proposalId) return;
    const actor = action.fromName;
    // Before the claim, so a refused tap leaves the card usable for its requester. The
    // conversation binding stops an id submitted from another chat.
    const peeked = deps.todoProposals.peek(proposalId);
    // An answer to a sprout (#1135) is the owner's alone — refused before the claim.
    if (peeked?.answer && !isOwner && peeked.conversationId === action.conversationId) {
      await fx.post(`Only ${deps.roles.ownerName} can answer ${peeked.todo.routine}.`);
      return;
    }
    if (peeked && (peeked.conversationId !== action.conversationId || (!isOwner && peeked.requesterId !== action.fromId))) {
      await fx.post("Only whoever asked for that todo (or the owner) can queue or cancel it.");
      return;
    }
    if (!peeked || confirmCards.state(proposalId) !== "open") return lateTap(proposalId, action.conversationId, "todo", fx);
    // Run now is the owner's alone (#923); the role gate already refused anyone else's tap.
    const sprouts = deps.routines?.sprouts;
    const queueDispatch = deps.queueTodoDispatch;
    if (kind === "run-todo" && (!isOwner || !sprouts || !queueDispatch)) {
      await fx.post(isOwner ? "Run now isn't available here — tap Queue." : "Only the owner can run a task now — tap Queue.");
      return;
    }
    const pending = deps.todoProposals.claim(proposalId);
    if (!pending) return lateTap(proposalId, action.conversationId, "todo", fx);
    confirmCards.answer(proposalId);
    const resultCard = (outcome: "queued" | "cancelled", note?: string): object =>
      deps.cards.todoResultCard({ routine: pending.todo.routine, queuedBy: actor, outcome, ...(note ? { note } : {}) });
    const updateTo = async (card: object): Promise<void> => {
      if (pending.cardActivityId !== undefined) await fx.updateCard(pending.cardActivityId, card);
    };
    if (kind === "cancel-todo") {
      recordCard(pending.conversationId, "todo", "cancelled", pending.todo.routine);
      await updateTo(resultCard("cancelled"));
      return;
    }
    const name = pending.todo.routine;
    const createdBy = pending.member ? pending.requesterId : undefined;
    let queued = false; // once queued, a failed card edit or receipt isn't a failed todo
    try {
      if (pending.report && queueDispatch) {
        // Queued with its dispatch: the todo's own result is posted back here when it runs.
        const q = await queueDispatch(
          {
            routine: name, text: pending.todo.text, ...(createdBy ? { createdBy } : {}), ...(kind === "run-todo" ? { front: true } : {}),
            ...(pending.answer ? { answer: true } : {}),
          },
          { ...pending.report, ...(action.fromId ? { actor: action.fromId } : {}) },
        );
        queued = true;
        if (kind === "run-todo" && sprouts) {
          let note: string;
          let state: CardRecordState = "queued"; // a start that didn't happen leaves it first in the queue
          try {
            const t = await sprouts.trigger(name, "todo", {}, q.jobId, ...(pending.force ? [true] : []));
            if (t.status === "started") state = "running";
            note = t.status === "started" ? (pending.answer ? `Running ${name} now with your answer — I'll post here when it's done.` : "Running only this task — I'll post the result here.")
              : t.status === "next" ? (pending.answer ? `${name} is busy right now — your answer is next in line.` : `${name} is working on another task. Yours runs next, right after it.`)
              : `Didn't start: ${t.status === "refused" ? t.reason : "unknown"}. It's first in the queue — I'll report here when it runs.`;
          } catch (err) {
            note = `Couldn't start: ${err instanceof Error ? err.message : String(err)}. It's first in the queue — I'll report here when it runs.`;
          }
          recordCard(pending.conversationId, "todo", state, name);
          await updateTo(resultCard("queued", note));
          await fx.post(note);
          return;
        }
        const note = pending.answer ? `Saved for ${name}'s next run — I'll report here when it's read.` : "Queued — I'll report here when it runs.";
        recordCard(pending.conversationId, "todo", "queued", name);
        await updateTo(resultCard("queued", note));
        const when = q.routine ? todoRunHint(q.routine, new Date()) : "";
        const held = pending.answer ? undefined : await todoHeld(name, isOwner, action.direct === true);
        if (held) {
          await fx.post(`Queued on "${name}". ${held.line === BLOCKED_IN_DM ? "It's on hold for now." : held.line}`);
          return;
        }
        await fx.post(pending.answer ? `${name} gets your answer on its next run.${when ? ` ${when}` : ""}`
          : `Queued on "${name}"${q.ahead ? ` (${q.ahead} ahead)` : ""}.${when ? ` ${when}` : ""} I'll report here when it runs.`);
        return;
      }
      const routine = await deps.queueTodo(name, pending.todo.text, createdBy);
      queued = true;
      recordCard(pending.conversationId, "todo", "queued", name);
      await updateTo(resultCard("queued"));
      const when = routine ? todoRunHint(routine, new Date()) : "";
      await fx.post(`Queued on "${name}".${when ? ` ${when}` : ""}`);
    } catch (err) {
      if (!queued) recordCard(pending.conversationId, "todo", "failed", name);
      await fx.post(`Couldn't queue the todo: ${err instanceof Error ? err.message : String(err)}`);
      if (!queued) await updateTo(deps.cards.todoResultCard({ routine: name, queuedBy: actor, outcome: "failed", text: pending.todo.text })).catch(logRunEffectError);
    }
  }

  async function handleSkillAction(
    kind: "save-skill" | "cancel-skill",
    proposalId: string | undefined,
    actor: string,
    conversationId: string,
    fx: BotEffects,
  ): Promise<void> {
    if (!proposalId) return;
    const held = deps.skillProposals.peek(proposalId);
    if (held && held.conversationId !== conversationId) {
      await fx.post(CARD_NOT_HERE);
      return;
    }
    const pending = confirmCards.state(proposalId) === "open" ? deps.skillProposals.claim(proposalId) : undefined;
    if (!pending) return lateTap(proposalId, conversationId, "skill", fx);
    confirmCards.answer(proposalId);
    const resultCard = (outcome: "saved" | "cancelled"): object =>
      deps.cards.skillResultCard({ name: pending.skill.name, savedBy: actor, outcome });
    const updateTo = async (card: object): Promise<void> => {
      if (pending.cardActivityId !== undefined) await fx.updateCard(pending.cardActivityId, card);
    };
    if (kind === "cancel-skill") {
      recordCard(pending.conversationId, "skill", "cancelled", pending.skill.name);
      await updateTo(resultCard("cancelled"));
      return;
    }
    let saved = false;
    try {
      await deps.saveSkill(pending.skill.name, pending.skill.body);
      saved = true;
      recordCard(pending.conversationId, "skill", "saved", pending.skill.name);
      await updateTo(resultCard("saved"));
      await fx.post(`Saved skill "${pending.skill.name}".`);
    } catch (err) {
      if (!saved) recordCard(pending.conversationId, "skill", "failed", pending.skill.name);
      await fx.post(`Couldn't save the skill: ${err instanceof Error ? err.message : String(err)}`);
      if (!saved) await updateTo(deps.cards.skillResultCard({ name: pending.skill.name, savedBy: actor, outcome: "failed", body: pending.skill.body })).catch(logRunEffectError);
    }
  }

  // Owner-DM send cards (#689): only this surface's labelled destinations, so a Discord card never
  // lists Teams rows and vice versa. Option ids are opaque; the proposal maps them back to rows.
  function sendRows(send: NonNullable<TeamsBotDeps["send"]>): Array<{ row: Destination; label: string }> {
    const rows = send.destinations().filter((r) => r.surface === send.transport);
    return rows.flatMap((row) => {
      const label = destinationLabel(row, rows);
      return label ? [{ row, label }] : [];
    });
  }
  const sameKey = (a: DestinationKey, b: DestinationKey): boolean => a.surface === b.surface && a.conversationId === b.conversationId;

  // The caller has checked owner + real DM. The card is ordered pick → aliased → most recently
  // seen (Discord shows the first 25, so the pick is never cut), pre-picked only on a confident match.
  async function postSendCard(proposed: ProposedSend, msg: IncomingMessage, fx: BotEffects): Promise<void> {
    const send = deps.send;
    if (!send || !deps.cards.sendCard) return;
    // The card must show everything Send posts, so a body too long to preview is refused.
    if (proposed.text.length > MAX_SEND_CHARS) {
      await fx.post(`That message is too long to confirm on a card (over ${MAX_SEND_CHARS} characters) — shorten it and ask again.`);
      return;
    }
    const all = sendRows(send);
    if (all.length === 0) {
      await fx.post("I don't know any conversations to send to yet — mention me in one once, and it shows up in Bean's Settings → ChatOps.");
      return;
    }
    const { pick } = matchDestination(proposed.destination, all.map((e) => e.row));
    const rank = (row: Destination): number => (pick && sameKey(row, pick) ? 0 : row.alias ? 1 : 2);
    const ordered = [...all].sort((a, b) => rank(a.row) - rank(b.row) || b.row.lastSeen.localeCompare(a.row.lastSeen));
    const rows = new Map<string, DestinationKey>();
    const options = ordered.map(({ row, label }, i) => {
      const id = String(i);
      rows.set(id, { surface: row.surface, conversationId: row.conversationId });
      return { id, label, detail: [row.platformName, row.parentName, SEND_KIND[row.kind]].filter(Boolean).join(" · ") };
    });
    const pickId = pick ? [...rows].find(([, key]) => sameKey(key, pick))?.[0] : undefined;
    const p = send.proposals.add({
      conversationId: msg.conversationId, proposedById: msg.fromId, body: proposed.text, rows, ...(pickId ? { pick: pickId } : {}),
    });
    await postConfirmCard({
      id: p.id, conversationId: msg.conversationId, kind: "send", drop: () => send.proposals.claim(p.id),
      card: deps.cards.sendCard({ proposalId: p.id, body: proposed.text, options, ...(pickId ? { pick: pickId } : {}) }),
    }, fx, (activityId) => send.proposals.setCardActivityId(p.id, activityId));
  }

  // Send / Cancel / (Discord) a destination pick on a send card. The role was checked before this
  // (owner); the real-DM flag and the proposer/conversation binding are checked before the pending
  // proposal is touched, so a refused tap leaves it unchanged. Send re-resolves the row now and
  // posts the body frozen on the card.
  async function handleSendAction(
    kind: "send-confirm" | "send-cancel" | "send-pick", action: CardAction, fx: BotEffects,
  ): Promise<void> {
    const send = deps.send;
    const { proposalId, destination } = action.value;
    if (!send || !proposalId) return;
    // Privacy is never inferred: a missing flag (or a shared chat) refuses.
    if (action.direct !== true) {
      await fx.post("I only send from your DM with me — ask me there.");
      return;
    }
    const peek = send.proposals.peek(proposalId);
    if (peek && (peek.conversationId !== action.conversationId || ![action.fromId, action.fromAltId].includes(peek.proposedById))) {
      await fx.post("Only whoever asked for that send can confirm it, in the chat they asked in.");
      return;
    }
    if (!peek || confirmCards.state(proposalId) !== "open") return lateTap(proposalId, action.conversationId, "send", fx);
    if (kind === "send-pick") {
      if (destination) send.proposals.setPick(proposalId, destination);
      return;
    }
    const settle = async (p: { cardActivityId?: string; body: string }, result: string): Promise<void> => {
      if (p.cardActivityId !== undefined && deps.cards.sendCard) {
        await fx.updateCard(p.cardActivityId, deps.cards.sendCard({ proposalId, body: p.body, options: [], result }));
      } else await fx.post(result);
    };
    if (kind === "send-cancel") {
      const p = send.proposals.claim(proposalId);
      if (!p) return lateTap(proposalId, action.conversationId, "send", fx);
      confirmCards.answer(proposalId);
      recordCard(p.conversationId, "send", "cancelled");
      await settle(p, `Cancelled (by ${action.fromName})`);
      return;
    }
    // Teams submits its ChoiceSet (empty = nothing picked); Discord's select already set the pick.
    const pick = destination ?? peek.pick;
    if (!pick) {
      await fx.post("Pick a destination first.");
      return;
    }
    const key = peek.rows.get(pick);
    if (!key || key.surface !== send.transport) {
      await fx.post("That destination wasn't on this card.");
      return;
    }
    const now = sendRows(send).find((e) => sameKey(e.row, key));
    if (!now) {
      await fx.post("That conversation isn't known any more — pick another.");
      return;
    }
    const p = send.proposals.claim(proposalId);
    if (!p) return lateTap(proposalId, action.conversationId, "send", fx);
    confirmCards.answer(proposalId);
    try {
      await send.enqueue({ transport: key.surface, channel: key.conversationId, body: p.body });
    } catch (err) {
      recordCard(p.conversationId, "send", "failed");
      await settle(p, `Couldn't queue it: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    recordCard(p.conversationId, "send", "sent");
    await settle(p, `Queued → ${now.label}`);
  }

  // Run/Check or Cancel on a sprout-run card. The role was checked before this (owner); the
  // conversation and asker bindings are checked before the claim, so a refused tap leaves the
  // card usable. A tap triggers exactly the action frozen on the card.
  async function handleSproutAction(
    kind: "run-sprout" | "cancel-sprout", proposalId: string | undefined, action: CardAction, fx: BotEffects,
  ): Promise<void> {
    const sprouts = deps.routines?.sprouts;
    if (!proposalId || !sprouts) return;
    const peek = sprouts.proposals.peek(proposalId);
    if (peek && (peek.conversationId !== action.conversationId || ![action.fromId, action.fromAltId].includes(peek.proposedById))) {
      await fx.post("Only whoever asked for that sprout run can confirm it, in the chat they asked in.");
      return;
    }
    const pending = confirmCards.state(proposalId) === "open" ? sprouts.proposals.claim(proposalId) : undefined;
    if (!pending) return lateTap(proposalId, action.conversationId, "sprout", fx);
    confirmCards.answer(proposalId);
    const { plan } = pending;
    const settle = async (result: string): Promise<void> => {
      if (pending.cardActivityId !== undefined) await fx.updateCard(pending.cardActivityId, deps.cards.sproutRunCard({ proposalId, plan, result }));
    };
    if (kind === "cancel-sprout") {
      recordCard(pending.conversationId, "sprout", "cancelled", plan.routine);
      await settle(`Cancelled (by ${action.fromName})`);
      return;
    }
    let result: string;
    let state: CardRecordState = "didn't start";
    if (plan.once) {
      const { at, replaces } = plan.once;
      const r = await deps.routines?.runOnce?.(plan.routine, { at, ...(replaces !== undefined ? { replaces } : {}) }, action.fromId ? { actor: action.fromId } : {})
        ?? { status: "refused" as const, reason: "unavailable" as const };
      recordCard(pending.conversationId, "sprout", r.status === "scheduled" || r.status === "unknown" ? r.status : state, plan.routine);
      await settle(runOnceResultText(plan, r));
      return;
    }
    const forced: [jobId?: undefined, force?: true] = pending.force ? [undefined, true] : [];
    try {
      const t = await sprouts.trigger(plan.routine, plan.action, { ...(pending.channel ? { channel: pending.channel } : {}), ...(action.fromId ? { actor: action.fromId } : {}) }, ...forced);
      if (t.status === "started") state = "running";
      else if (t.status === "checked") state = "checked";
      result = t.status === "started" ? "Started — I'll post the result here."
        : t.status === "checked" ? sproutCheckText(t.result, plan.queuesNew) : `Didn't start: ${t.status === "refused" ? t.reason : "busy"}`;
    } catch (err) {
      result = `Couldn't start: ${err instanceof Error ? err.message : String(err)}`;
    }
    recordCard(pending.conversationId, "sprout", state, plan.routine);
    await settle(result);
  }

  /** `scope` (an admin, #1254) = only the sprouts wholly inside this chat's exposed projects exist:
   * any other name gets the very same "missing" line, so nothing outside the scope leaks. */
  async function runRoutineCommand(c: RoutineCommand, scope?: ChannelScope): Promise<string> {
    const r = deps.routines!;
    const nowT = new Date();
    // Archived sprouts read as gone here (#980); restoring one is a desktop job.
    const live = (await r.load()).filter((x) => !isArchived(x, nowT));
    const all = scope ? live.filter((x) => isSproutAllowed(x, scope.registry, scope.allowed)) : live;
    if (c.kind === "list") {
      if (scope && scope.allowed.length === 0) return noProjectsHere(deps.roles.ownerName);
      if (scope && all.length === 0) return "No sprouts in this chat's projects yet — describe one and I'll draft it.";
      const [projects, skills] = await Promise.all([scope ? scope.registry : deps.loadProjects(), deps.loadSkills()]);
      const disabled = new Set(skills.filter((s) => s.enabled === false).map((s) => s.name));
      // Running one now stays the owner's (runRoutines), so an admin's list doesn't offer it.
      const states = await r.loadStates?.().catch(() => undefined);
      const paused = Object.fromEntries(Object.entries(states ?? {}).flatMap(([n, st]) =>
        st.pausedUntil && Date.parse(st.pausedUntil) > nowT.getTime() ? [[n, st.pausedUntil]] : []));
      return routineListText(all, projects, new Set(skills.map((s) => s.name)), undefined, !scope && r.sprouts !== undefined, disabled, paused);
    }
    const target = c.kind === "enable" && scope ? findLiveSprout(all, c.name, nowT) : undefined;
    if (target?.needsOwnerApproval) return ownerApprovalRefusal(target.name, deps.roles);
    const res = await setSproutEnabled(all, c.name, c.kind === "enable", r.save, nowT);
    return res.outcome === "missing" ? `${res.text} Say \`sprouts\` to list them.` : res.text;
  }

  async function handleRoutineAction(
    kind: "save-routine" | "cancel-routine" | "toggle-routine",
    proposalId: string | undefined,
    action: CardAction,
    role: Role,
    fx: BotEffects,
  ): Promise<void> {
    const r = deps.routines;
    if (!proposalId || !r) return;
    const peek = r.proposals.peek(proposalId);
    if (peek && peek.conversationId !== action.conversationId) {
      await fx.post("That draft belongs to another conversation.");
      return;
    }
    // Bound to the proposer (checked before claim, so the draft stays usable): another admin
    // in the same channel can't save or cancel it.
    const isOwner = role === "owner";
    if (peek && !isOwner && action.fromId !== peek.proposedById) {
      await fx.post(routineDraftRefusal(peek.proposedBy, deps.roles));
      return;
    }
    if (!peek || confirmCards.state(proposalId) !== "open") return lateTap(proposalId, action.conversationId, "sprout draft", fx);
    const recipients = await r.recipients();
    const updateTo = async (card: object | undefined): Promise<void> => {
      if (card && peek.cardActivityId !== undefined) await fx.updateCard(peek.cardActivityId, card);
    };
    if (kind === "toggle-routine") {
      if (!deps.cards.routineProposalCard) return;
      const proposal = { ...peek.proposal, routine: { ...peek.proposal.routine, enabled: !peek.proposal.routine.enabled } };
      // It may have been answered or have expired while the recipients loaded.
      const deadline = confirmCards.deadline(proposalId);
      if (deadline === undefined) return lateTap(proposalId, action.conversationId, "sprout draft", fx);
      const card = deps.cards.withDeadline(
        deps.cards.routineProposalCard(routineCardInput({ ...peek, proposal }, recipients, deps.roles.ownerName)), deadline);
      if (!confirmCards.rendered(proposalId, card)) return lateTap(proposalId, action.conversationId, "sprout draft", fx);
      peek.proposal = proposal;
      await updateTo(card);
      return;
    }
    const pending = r.proposals.claim(proposalId);
    if (!pending) return lateTap(proposalId, action.conversationId, "sprout draft", fx);
    confirmCards.answer(proposalId);
    // A non-owner's Save always lands switched off, whatever the draft (or a forged toggle) says.
    // Home only from the owner's own draft, saved in their 1:1 (the card is bound to its conversation).
    const drafted = pending.proposal.problem
      ? pending.proposal.routine : draftHome(pending.proposal.routine, isOwner && pending.byOwner && action.direct === true);
    // The owner's save approves it; a non-owner's waits for the owner's first `enable` (#1254).
    const routine = isOwner ? ownerApproved(drafted) : { ...drafted, enabled: false, needsOwnerApproval: true };
    const name = String(routine.name);
    const resultCard = (outcome: "saved" | "cancelled" | "failed", problem?: string): object | undefined =>
      deps.cards.routineResultCard?.({ name, by: action.fromName, outcome, enabled: routine.enabled, ...(problem ? { problem } : {}) });
    if (kind === "cancel-routine") {
      recordCard(pending.conversationId, "sprout draft", "cancelled", name);
      await updateTo(resultCard("cancelled"));
      return;
    }
    // `onCard` false = a raw error: posted, never printed on the card.
    const fail = async (problem: string, onCard = true): Promise<void> => {
      recordCard(pending.conversationId, "sprout draft", "failed", name);
      await fx.post(`Couldn't save the sprout: ${problem}`);
      await updateTo(resultCard("failed", onCard ? problem : undefined)).catch(logRunEffectError);
    };
    // Re-validated at save: the household or clis.json may have changed while the card sat.
    // An admin's draft may DM nobody (#1222); the owner's own draft keeps the household.
    const problem = pending.proposal.problem ?? (!pending.byOwner && isCoordinated(routine) ? OWNER_COORDINATION : null) ?? chatRoutineProblem(routine, r.transport, pending.byOwner ? recipients : [], deps.cliModels, pending.channelId, r.destinations?.(), deps.roles.ownerId ? [deps.roles.ownerId] : []);
    if (problem) {
      await fail(problem);
      return;
    }
    if (hasEnded(routine, new Date())) {
      await fail("its end date has passed — ask me again with a later one");
      return;
    }
    const unreadable = unreadableNameProblem(name, await r.unreadable());
    if (unreadable) {
      await fail(unreadable);
      return;
    }
    // An admin's draft never replaces a routine: case-insensitive check here (the filesystem may
    // be case-sensitive), then a create-only write for the race.
    const createOnly = !isOwner || !pending.byOwner;
    if (createOnly && (await r.load()).some((x) => x.name.toLowerCase() === name.toLowerCase())) {
      await fail(nameTaken(name));
      return;
    }
    const current = createOnly ? [] : await r.load();
    const other = caseClash(name, current);
    if (other) {
      await fail(nameTaken(other));
      return;
    }
    const saved = current.find((x) => x.name === name);
    if (!createOnly && definitionSnapshot(name, current) !== pending.proposal.prior) {
      await fail(`"${name}" changed since this card — ask me again`);
      return;
    }
    if (action.direct !== true && saved?.feedBrain) {
      await fail(feedBrainChannelEdit(name));
      return;
    }
    try {
      if (createOnly) await r.create(routine);
      else if (isCoordinated(routine) || (saved && isCoordinated(saved))) {
        const refused = r.replace ? await r.replace(routine, pending.proposal.prior) : "change this one on the desktop";
        if (refused) {
          await fail(refused);
          return;
        }
      } else await r.save(routine);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") await fail(nameTaken(name));
      else await fail(err instanceof Error ? err.message : String(err), false);
      return;
    }
    recordCard(pending.conversationId, "sprout draft", "saved", name);
    if (!isOwner) {
      // Queued right after the write, before any card/reply effect that could throw.
      try {
        await r.notifyOwner(ownerDraftNotice({ ...pending, proposedBy: action.fromName }, recipients, deps.roles.ownerName));
      } catch (err) {
        console.error("routines: owner draft notice failed", err);
      }
    }
    await updateTo(resultCard("saved"));
    if (!isOwner) {
      // Never claim the owner was told: the DM is queued, not delivered.
      await fx.post(`Saved "${name}" (off). Ask ${deps.roles.ownerName} to run \`enable ${name}\`.`);
      return;
    }
    await fx.post(routine.enabled
      ? `Saved sprout "${name}" — it's on. ${todoRunHint(routine, new Date())}`.trim()
      : `Saved sprout "${name}" — it's off. Say \`enable ${name}\` to turn it on.`);
  }

  // Forget button on a remembered card (no longer posted; old cards in chat history still work). The id rides the button itself and delete is
  // idempotent, so no proposal store: a second tap (or a stale card) just says so.
  // A member forgets only their own private facts; the owner (`subject` undefined) forgets any.
  async function handleForget(memoryId: string | undefined, actor: string, actorId: string, subject: string | undefined, fx: BotEffects): Promise<void> {
    if (!memoryId) return;
    const row = (await deps.loadMemories()).find((m) => m.id === memoryId);
    const text = row?.text;
    forgetInEpisodes(actorId, row ? [row] : []); // before the delete, as forget_memory
    const gone = await deps.deleteMemories([memoryId], subject);
    if (gone.length > 0) await fx.post(`Forgot (by ${actor}): ${text ?? "that fact"}`);
    else await fx.post(text === undefined ? "Already forgotten." : "Only the owner can forget shared facts or another member's.");
  }

  // Share button on a private remembered card. Same id-in-the-button, no-proposal-store shape as
  // Forget; the SQL only flips the tapper's own private row, so the owner gets no bypass over a
  // member's either. The owner's own rows are `OWNER_SUBJECT` or (legacy) their platform ids.
  // The reply text comes from the stored row, never the card payload.
  async function handleShare(memoryId: string | undefined, actor: string, actorIds: readonly string[], fx: BotEffects): Promise<void> {
    if (!memoryId) return;
    if (await deps.shareMemory(memoryId, actorIds) === 0) {
      await fx.post("Nothing changed — already shared or forgotten.");
      return;
    }
    const text = (await deps.loadMemories(null, { allSources: true })).find((m) => m.id === memoryId)?.text;
    await fx.post(`Shared with everyone (by ${actor}): ${text ?? "that fact"}. Only the owner can forget it now.`);
  }

  // Cancel button on a reminder receipt: same idempotent, no-proposal-store shape as Forget.
  // `setBy` set = only that person's reminder (non-owners); checked inside the locked update.
  async function handleCancelReminder(reminderId: string | undefined, actor: string, fromId: string, conversationId: string, setBy: string | undefined, direct: boolean, fx: BotEffects): Promise<void> {
    if (!reminderId || !deps.reminders) return;
    const res = await cancelReminder(deps.reminders.file, reminderId, setBy);
    // Echo the text only into the conversation it belongs to (or the setter's own DM).
    const t = res.target as { userId?: unknown } | undefined;
    // Untargeted = the owner's main channel: its text is echoed only in the owner's (setBy unset) own DM.
    const here = reminderInConversation(res.target, deps.reminders.transport, conversationId) ||
      (typeof t?.userId === "string" && t.userId === fromId) || (res.target === undefined && setBy === undefined && direct);
    if (res.outcome === "cancelled") await fx.post(here ? `Reminder cancelled (by ${actor}): ${res.text ?? ""}` : `Reminder cancelled (by ${actor}).`);
    else await fx.post(res.outcome === "forbidden"
      ? "Only whoever set that reminder (or the owner) can cancel it."
      : "That reminder already fired or was cancelled.");
  }

  // Post a live-session proposal from a verbatim instruction — no converse()/LLM in the path, so
  // the prompt reaches the card (and then claude) exactly as typed. Shared by the /live-session
  // slash command and its literal-text form in onMessage. Returns a one-line status for the caller.
  async function proposeLiveSessionFrom(conversationId: string, instruction: string, proposedBy: string, fx: BotEffects): Promise<string> {
    if (!deps.liveSessionsEnabled()) return "Live sessions are disabled here.";
    const running = deps.liveSessions.cli(conversationId) ?? hostHeld(conversationId)?.cli;
    if (running) return liveBusyLine(running);
    const text = instruction.trim();
    if (!text) return "Add a prompt after `/live-session` — e.g. `/live-session investigate the auth bug`.";
    // `resume <id>` never falls through to a fresh session, even when the id is malformed.
    const resumeCmd = /^resume\b([\s\S]*)$/i.exec(text);
    if (resumeCmd) {
      const parsed = parseResumeArg(resumeCmd[1] ?? "");
      if ("error" in parsed) return parsed.error;
      return await proposeResumeLive(conversationId, parsed.id, proposedBy, fx)
        ?? "Proposed continuing that session — tap Start, then type to pick up where it left off.";
    }
    const projects = await deps.loadProjects();
    const first = projects[0];
    if (!first) return "No projects are configured — add one first.";
    // Project/model are picked on the card; to the last started session's project, else the first (user can switch).
    const live: ProposedLiveSession = { projectPath: first.path, instruction: text };
    await fx.post(CARD_LEAD); // no converse() in this path, so no sentence of the model's (#978)
    await postLiveSessionProposal(live, conversationId, proposedBy, fx, true);
    return "Proposed a live session — pick the project/model, edit the prompt if you want, then Start.";
  }

  // Keyword commands accept an optional leading slash: Discord exposes them as real slash
  // commands and users carry the habit to Teams, where they arrive as plain text that must still
  // match. Surface-agnostic normalized form (the `live-session` regex does its own slash match).
  const commandWord = (text: string): string => text.trim().toLowerCase().replace(/^\/+/, "");

  // DMs never have admins; the scope is what admin grants hang off.
  function speakerRole(msg: IncomingMessage): { role: Role; scopeId: string | undefined } {
    const scopeId = msg.direct ? undefined : msg.scopeId;
    const role = deps.roles.roleOf({ fromId: msg.fromId, fromAltId: msg.fromAltId, scopeId });
    if (role === "admin") deps.roles.touch(scopeId, msg.fromId, msg.fromName);
    return { role, scopeId };
  }

  // Channel project scope (#1253): what a non-owner may reach in `scopeId` (nothing in a DM, nothing
  // without grants). undefined = the owner, who is never scoped. Read per use: `unexpose` is immediate.
  async function scopeFor(role: Role, scopeId: string | undefined, registry?: Project[]): Promise<ChannelScope | undefined> {
    if (role === "owner") return undefined;
    const all = registry ?? await deps.loadProjects();
    return { registry: all, allowed: scopeId && deps.channelProjects ? resolveChannelProjects(deps.channelProjects.list(scopeId), all) : [] };
  }

  /** Why a scoped speaker may not run `skillName` in `projectPath` (undefined = may, or unscoped). */
  function outOfScope(scope: ChannelScope | undefined, projectPath: string, skillName: string | undefined): string | undefined {
    if (!scope) return undefined;
    if (scope.allowed.length === 0) return noProjectsHere(deps.roles.ownerName);
    const target = canonicalProjectPath(projectPath);
    const ok = skillName !== undefined
      ? isSkillAllowedForProject(skillName, projectPath, scope.registry, scope.allowed)
      : scope.allowed.some((p) => canonicalProjectPath(p.path) === target);
    return ok ? undefined : PROJECT_NOT_OPEN;
  }

  /** The skills a scoped speaker sees: global ones and those of an exposed project. */
  const scopedSkills = (skills: Skill[], scope: ChannelScope | undefined): Skill[] =>
    scope ? scopedOptions(scope.allowed.map((p) => canonicalProjectPath(p.path)), scope.registry, skills).skills : skills;

  async function dmBlocked(msg: IncomingMessage, role: Role, fx: BotEffects): Promise<boolean> {
    if (!msg.direct || dmAllowed(role, deps.roles)) return false;
    if (firstRefusal(`dm:${msg.fromId}`)) await fx.reply(dmRefusal(deps.roles));
    return true;
  }

  // The runtime check behind every write: refuses (and says so) when the role is short.
  const permittedFor = (role: Role, scopeId: string | undefined, fx: BotEffects) =>
    async (cap: Capability, what: string): Promise<boolean> => {
      if (can(role, cap)) return true;
      await fx.reply(refusal(needs(cap), role, what, deps.roles, scopeId));
      return false;
    };

  // Who may steer the bound live session. Bystanders in restricted mode are kept out of the
  // agent. Members never steer (not even in war-room mode or as a co-driver): live sessions
  // bypass permissions, which is past a member's powers.
  const steers = (msg: IncomingMessage): boolean =>
    deps.liveSessions.canSteer(msg.conversationId, msg.fromId) &&
    deps.roles.roleOf({ fromId: msg.fromId, fromAltId: msg.fromAltId, scopeId: msg.direct ? undefined : msg.scopeId }) !== "member";

  // Chatty on/off need admin; status, mute and unmute are open to anyone addressed. Never a model call.
  async function runChatterCommand(chatter: Chatter, c: ChatterCommand, msg: IncomingMessage, fx: BotEffects): Promise<void> {
    const { role, scopeId } = speakerRole(msg);
    if (await dmBlocked(msg, role, fx)) return;
    if (!scopeId) {
      await fx.reply(c.kind === "memory" ? "Channel memory is per channel — run this in a channel, not a DM."
        : "Chatty mode is per channel — run this in a channel, not a DM.");
      return;
    }
    if (c.kind === "memory") {
      if (c.arg === "status") {
        await fx.reply(chatter.memoryOn(scopeId) ? "Channel memory is on here — I remember facts people share. `memory off` to stop."
          : "Channel memory is off here — I only remember what someone explicitly asks me to.");
        return;
      }
      if (!(await permittedFor(role, scopeId, fx)("channelMemory", "turn channel memory on or off"))) return;
      chatter.setMemoryOn(scopeId, c.arg === "on");
      await (fx.announce ?? fx.reply)(c.arg === "on"
        ? `Channel memory is on${msg.channelName ? ` in ${msg.channelName}` : ""} — I'll remember facts people share here.`
        : "Channel memory is off — I'll only remember what someone explicitly asks me to.");
      return;
    }
    const state = chatter.get(scopeId);
    const now = Date.now();
    const muted = state.mutedUntil !== undefined && state.mutedUntil > now;
    if (c.kind === "chatty") {
      if (c.arg === "status") {
        await fx.reply(!state.enabled ? "Chatty mode is off here — I only answer when addressed."
          : muted ? `Chatty mode is on here, but I'm muted until ${formatMuteEnd(state.mutedUntil!)}.`
          : "Chatty mode is on here — I may chime in when I can help.");
        return;
      }
      if (!(await permittedFor(role, scopeId, fx)("chatty", "turn chatty mode on or off"))) return;
      chatter.setEnabled(scopeId, c.arg === "on");
      if (c.arg === "on") {
        await (fx.announce ?? fx.reply)(`Chatty mode is on${msg.channelName ? ` in ${msg.channelName}` : ""} — ` +
          "I may chime in when I can help. Mention me with `quiet 30m` to mute me for a while, or `unmute` — or react 🤫 on my message to hush me.");
      } else {
        await fx.reply("Chatty mode is off — I'll only answer when addressed.");
      }
      return;
    }
    if (!state.enabled) {
      await fx.reply(NOT_CHATTY);
      return;
    }
    if (c.kind === "unmute") {
      chatter.setMutedUntil(scopeId, undefined);
      await fx.reply(muted ? "Unmuted — I may chime in again." : "I wasn't muted.");
      return;
    }
    const until = now + c.minutes * 60_000;
    chatter.setMutedUntil(scopeId, until);
    await fx.reply(`Okay, I'll stay quiet until ${formatMuteEnd(until)} unless addressed.`);
  }

  // `expose` / `unexpose <project>` (#1253): the owner opens a registered project (case-insensitive
  // name) to this channel or group chat's non-owners, or closes it. Takes effect on the next use.
  async function runExposeCommand(
    c: { kind: "expose" | "unexpose"; name: string }, scopeId: string | undefined,
    permitted: (cap: Capability, what: string) => Promise<boolean>, msg: IncomingMessage, fx: BotEffects,
  ): Promise<void> {
    if (!(await permitted("manageProjects", "change which projects this chat can reach"))) return;
    if (!scopeId) {
      await fx.reply("Projects are opened per channel or group chat — run this there, not in a DM.");
      return;
    }
    if (!deps.channelProjects) {
      await fx.reply("Channel projects aren't available on this bot.");
      return;
    }
    const projects = await deps.loadProjects();
    const want = c.name.toLowerCase();
    const project = projects.find((p) => p.name.toLowerCase() === want);
    if (!project) {
      const known = projects.map((p) => p.name).join(", ");
      await fx.reply(c.name
        ? `I don't know a project called "${c.name}". ${known ? `Projects: ${known}.` : "No projects are registered."}`
        : `Say which project, e.g. \`${c.kind} ${projects[0]?.name ?? "my-app"}\`.`);
      return;
    }
    const where = msg.channelName ? ` in ${msg.channelName}` : " here";
    if (c.kind === "expose") {
      if (!deps.channelProjects.grant(scopeId, project.path)) await fx.reply(`${project.name} is already open${where}.`);
      else await (fx.announce ?? fx.reply)(`Opened ${project.name}${where} — admins can run tasks in it now.`);
      return;
    }
    if (!deps.channelProjects.revoke(scopeId, project.path)) await fx.reply(`${project.name} wasn't open${where}.`);
    else await (fx.announce ?? fx.reply)(`Closed ${project.name}${where} — admins can't run tasks in it any more.`);
  }

  // The CHATOPS_COMMANDS keyword commands, without text-parsing side paths: never calls the model
  // and never forwards to a live CLI. Returns false for anything else (the caller's turn).
  async function onCommand(msg: IncomingMessage, fx: BotEffects): Promise<boolean> {
    const cmd = commandWord(msg.text);
    const conv = msg.conversationId;
    if (cmd === "stop" || cmd === "drivers") {
      if (!deps.liveSessions.has(conv)) {
        await fx.reply("No live session running here.");
        return true;
      }
      if (!steers(msg)) return true;
      if (cmd === "drivers") {
        const co = deps.liveSessions.coDrivers(conv);
        await fx.reply(co.length === 0 ? "No co-drivers yet." : `Co-drivers: ${co.length}.`);
      } else {
        deps.liveSessions.stop(conv); // the registry's onEnded posts the end notice
      }
      return true;
    }
    if (cmd === "continue") {
      if (speakerRole(msg).role !== "owner") await fx.reply("Only the owner can continue a live session.");
      // The main conversation (#998) resumes only through a card: `/continue` posts the confirm card
      // for the session last bound here (the same one Continue live posts), never reopens it directly.
      else if (msg.direct && historyId(conv) === MAIN_CONVERSATION_ID) {
        const sessionId = deps.catalog?.get(conv)?.liveSessionId;
        const refused = sessionId ? await proposeResumeLive(conv, sessionId, msg.fromName, fx) : MAIN_CONTINUE_NONE;
        if (refused) await fx.reply(refused);
      }
      // A linked thread (#1586): the host reopens its desk chat's last session (the host checks its CLIs).
      else if (linkedTo(conv)) {
        const link = linkedTo(conv)!;
        const r = await deps.hostBound!.start({ conversationId: conv, generation: link.generation, action: "resume" });
        if ("refused" in r) await fx.reply(hostStartText(r.refused));
      }
      else if (!deps.liveSessionsEnabled()) await fx.reply("Live sessions are disabled here.");
      else {
        const r = await resumeBoundLive(conv, async () => ({ fx, scopeId: msg.direct ? undefined : msg.scopeId }));
        // On success the mode line is the answer (posted by startLiveSessionAction).
        if ("refused" in r) await fx.reply(CONTINUE_REFUSED[r.refused] ?? "I couldn't reopen that session.");
      }
      return true;
    }
    const awayCmd = deps.away ? parseAwayCommand(msg.text) : undefined;
    if (deps.away && awayCmd) {
      // Owner + real DM only (a Teams targeted `/` pick isn't `direct`). Everyone else hears one
      // fixed line that never reveals the state. Never a model call.
      const ok = msg.direct && can(speakerRole(msg).role, "away");
      await fx.reply(ok ? runAwayCommand(deps.away, awayCmd, Date.now()) : awayRefusal(deps.roles.ownerName));
      return true;
    }
    const chatterCmd = deps.chatter ? parseChatterCommand(msg.text) : undefined;
    // In a DM, mute/unmute stay model turns (the owner may mean the Mac's volume).
    if (deps.chatter && chatterCmd && (chatterCmd.kind === "chatty" || chatterCmd.kind === "memory" || !msg.direct)) {
      await runChatterCommand(deps.chatter, chatterCmd, msg, fx);
      return true;
    }
    const roleCmd = parseRoleCommand(msg.text);
    const routineCmd = deps.routines ? parseRoutineCommand(msg.text) : undefined;
    const liveCmd = /^\/?live-session\b\s*([\s\S]*)$/i.exec(msg.text.trim());
    const exposeCmd = parseExposeCommand(msg.text);
    if (!roleCmd && !routineCmd && !liveCmd && !exposeCmd && cmd !== "cancel" && cmd !== "new") return false;
    const { role, scopeId } = speakerRole(msg);
    const isOwner = role === "owner";
    if (roleCmd === "whoami") {
      const as = { owner: "the owner", admin: "an admin", member: "a member", guest: "a guest" }[role];
      await fx.reply(`You're ${as} here. ` +
        `Your id: ${msg.fromId}${msg.fromAltId ? ` (AAD object id: ${msg.fromAltId})` : ""}.` +
        (scopeId ? ` This chat's id: \`${scopeId}\`.` : ""));
      return true;
    }
    if (roleCmd === "admins") {
      const names = deps.roles.admins(scopeId).map((a) => a.name);
      // The projects this chat exposes are this chat's business; DMs have none (#1253).
      const open = scopeId ? resolveChannelProjects(deps.channelProjects?.list(scopeId) ?? [], await deps.loadProjects()).map((p) => p.name) : undefined;
      await fx.reply(`Owner: ${deps.roles.ownerName}. Admins here: ${names.length > 0 ? names.join(", ") : "none"}.` +
        (open ? ` Projects here: ${open.length > 0 ? open.join(", ") : "none"}.` : ""));
      return true;
    }
    if (await dmBlocked(msg, role, fx)) return true;
    const permitted = permittedFor(role, scopeId, fx);
    if (roleCmd === "add-admin" || roleCmd === "remove-admin") {
      if (!(await permitted("manageAdmins", "change admins"))) return true;
      if (!scopeId) {
        await fx.reply("Admins are per channel or group chat — run this there, not in a DM.");
        return true;
      }
      const targets = msg.mentions ?? [];
      if (targets.length === 0) {
        await fx.reply(`@mention who to ${roleCmd === "add-admin" ? "add" : "remove"}, e.g. \`${roleCmd} @name\`.`);
        return true;
      }
      const changed = roleCmd === "add-admin"
        ? deps.roles.addAdmins(scopeId, targets)
        : deps.roles.removeAdmins(scopeId, targets.map((t) => t.id));
      if (changed.length === 0) {
        await fx.reply("No change — already set that way.");
        return true;
      }
      const names = targets.filter((t) => changed.includes(t.id)).map((t) => t.name).join(", ");
      // A real change is the chat's business: announce it publicly where the surface can.
      await (fx.announce ?? fx.reply)(roleCmd === "add-admin"
        ? `Added ${names} as admin${changed.length > 1 ? "s" : ""}${msg.channelName ? ` in ${msg.channelName}` : ""}.`
        : `Removed ${names}.`);
      return true;
    }
    if (exposeCmd) {
      await runExposeCommand(exposeCmd, scopeId, permitted, msg, fx);
      return true;
    }
    if (cmd === "cancel") {
      if (!(await permitted("cancelRuns", "cancel runs"))) return true;
      // Admins stop only this conversation's runs; the owner stops everything.
      const n = deps.runs.cancelAll(isOwner ? undefined : conv, { id: msg.fromId, name: msg.fromName });
      await fx.reply(n > 0 ? `Cancelled ${n} run(s).` : "Nothing is running.");
      return true;
    }
    if (cmd === "new") {
      if (!(await permitted("fresh", "start a fresh conversation"))) return true;
      // A pending DM episode is written now, before either branch below (never awaited).
      dmEpisodes.end(conv);
      // Ends this conversation's task grant even where the history doesn't reset (the owner's DM),
      // and counts the reset there too, so a run confirmed before it can't grant once it settles.
      const held = grants.get(conv);
      if (held) grants.set(conv, { ...held, grant: revokeGrant(held.grant) });
      resets.set(conv, (resets.get(conv) ?? 0) + 1);
      // The owner's DM is part of the one ongoing conversation (#998): it never resets.
      if (msg.direct && isOwner && deps.mainLog?.cutover()) {
        const { name } = await deps.loadPersona();
        await fx.reply(`This DM is part of your ongoing chat with ${name} — it doesn't reset. ` +
          "For a fresh topic use a channel or a new task chat on the desktop.");
        return true;
      }
      const { archivedId: archived, unbound } = deps.conversations.clear(conv);
      deps.noteProposals.forgetImages(conv);
      // Also fence off pre-reset channel chatter so it can't leak back in as ambient.
      deps.conversations.setAmbientCutoff(conv, Date.now());
      // A bound thread's desk chat hears of it (#1580): the host pings it, and it reads the tombstone.
      if (unbound) deps.onBindingEnded?.({ conversationId: conv, ...unbound });
      await fx.reply((archived
        ? "Fresh start — I've reset my context here. The earlier conversation stays in the desktop app's chat history."
        : "Fresh start — I've cleared this conversation's context.") + (unbound ? " · unlinked from the desk" : ""));
      return true;
    }
    if (routineCmd) {
      if (!(await permitted("sproutToggle", "manage sprouts"))) return true;
      await fx.reply(await runRoutineCommand(routineCmd, await scopeFor(role, scopeId)));
      return true;
    }
    // Literal `/live-session <prompt>` typed as a message (not Discord's slash-command picker):
    // route it verbatim, bypassing converse(), so the LLM never rewrites the prompt the way it
    // does for free-form "start a live session…" phrasing.
    if (!(await permitted("liveSession", "start a live session"))) return true;
    await fx.reply(await proposeLiveSessionFrom(conv, liveCmd?.[1] ?? "", msg.fromName, fx));
    return true;
  }

  // Refused text (a per-turn CLI's next-turn queue is full) never reaches history. Images are
  // staged to files and the agent gets `[Image #N]: /abs/path` lines (all three CLIs read an
  // image by path); history saves `[image attached]`, never a path.
  // `stillSteers` re-checks the sender after the staging await.
  async function steerLive(
    conv: string, fromName: string, text: string, images?: ImageAttachment[], stillSteers: () => boolean = () => true,
  ): Promise<boolean> {
    let agentText = text;
    if (images?.length) {
      const run = deps.liveSessions.generation(conv);
      const paths = await stageImages(images, liveImagesDirFor(conv, deps.liveImagesDir));
      // The session ended, was replaced, or the sender lost steering while staging: nothing is
      // steered; the files are left for the OS purge.
      if (deps.liveSessions.generation(conv) !== run || !stillSteers()) return true;
      const first = deps.liveSessions.takeImageNumbers(conv, paths.length);
      if (first === undefined) return true;
      agentText = [text, ...paths.map((p, i) => `[Image #${first + i}]: ${p}`)].filter(Boolean).join("\n");
    }
    const run = deps.liveSessions.generation(conv);
    if (!deps.liveSessions.send(conv, agentText)) return false;
    const saved = images?.length ? [text, "[image attached]"].filter(Boolean).join("\n") : text;
    noteLiveTurn(conv, run, { role: "user", content: saved });
    appendHistory(conv, { role: "user", content: speakerLine(fromName, saved) });
    return true;
  }

  // Linked threads whose thread agent runs on the host (#1585), from its `bound-live`. `ended` is kept
  // once, so the owner's next line hears the session is gone instead of becoming a Bean turn.
  const hostLive = new Map<string, BoundLive>();
  // Each linked thread's card for its host-held session (#1586): the renderer of the session it shows.
  // `said` = the last agent message rendered since the last turn ended: a final that isn't it (a result-only CLI turn,
  // progress prose before a distinct answer, or the stream missed while the bot was down) is rendered from its result.
  const hostCards = new Map<string, { generation: string; sessionId: string; cli: LiveCli; n: number; render: LiveRenderer; said?: string }>();
  const closeCard = (conv: string): LiveRenderer | undefined => {
    const c = hostCards.get(conv);
    hostCards.delete(conv);
    return c?.render;
  };
  /** Forgets the thread's host route — and stops its card's ticks (its last output is flushed). */
  const dropHost = (conv: string): void => {
    hostLive.delete(conv);
    void closeCard(conv)?.ended();
  };
  /** The thread's cached host route, only while its active binding is still the one it came under: an unlink,
   * `/new` or relink drops it here (the host's `ended` can't name a binding that's already gone). */
  const hostRoute = (conv: string): BoundLive | undefined => {
    const h = deps.hostBound ? hostLive.get(conv) : undefined;
    if (!h) return undefined;
    if (deps.dbFile && bindingFor(deps.dbFile, "discord", conv)?.generation === h.generation) return h;
    dropHost(conv);
    return undefined;
  };
  /** The linked thread's host-held session while it's live (not a kept `ended` marker), unless the bot holds one itself. */
  const hostHeld = (conv: string): BoundLive | undefined => {
    const h = hostRoute(conv);
    return h && h.state !== "ended" && !deps.liveSessions.has(conv) ? h : undefined;
  };
  // The owner a linked thread's host session answers to: the configured owner, also the thread's catalog
  // and binding owner — a changed owner (config edited, thread re-catalogued) steers nothing.
  const hostedOwner = (msg: IncomingMessage): boolean => {
    const id = deps.roles.ownerId;
    if (!id || msg.fromId !== id || deps.catalog?.get(msg.conversationId)?.ownerId !== id) return false;
    return !!deps.dbFile && bindingFor(deps.dbFile, "discord", msg.conversationId)?.ownerId === id;
  };
  // An actual keyword command, not a sentence that starts with one ("stop changing that file"): a command
  // with no argument is the whole line; one with an argument is its name and a space.
  const isCommandLine = (msg: IncomingMessage): boolean => {
    const cmd = commandWord(msg.text);
    return CHATOPS_COMMANDS.some((c) => (c.option ? cmd === c.name || cmd.startsWith(`${c.name} `) : cmd === c.name)) ||
      (!!deps.away && parseAwayCommand(msg.text) !== undefined) || parseExposeCommand(msg.text) !== undefined;
  };
  const boundRefusalText = (r: Exclude<BoundAnswer, { ok: true }>["refused"]): string => {
    switch (r) {
      case "no-session": return HOSTED_ENDED;
      case "stopping": return "The session is stopping — say `continue` once it has to reopen it on the Mac, or keep chatting with Bean.";
      case "queue-full": return TURN_QUEUE_FULL;
      case "stale-generation": return "This thread isn't steering that session any more — keep chatting with Bean.";
      case "unreachable": return "Bean's desktop app didn't confirm that — it may or may not have reached the session. Check the desk before sending it again.";
      default: return hostStartText(r);
    }
  };

  // A message in a linked thread whose session runs on the host: the owner's line steers it by id (the
  // host reads the text from the log), `stop` stops it; never a Bean turn — a refusal posts fixed copy.
  // True = handled here.
  async function onHostedMessage(msg: IncomingMessage, fx: BotEffects, h: BoundLive, host: HostBoundClient, slash = false): Promise<boolean> {
    const conv = msg.conversationId;
    const owner = hostedOwner(msg);
    const trimmed = msg.text.trim();
    const cmd = commandWord(trimmed);
    if (h.state === "ended") {
      // The owner's next line (not a command) hears it ended; anything after that is Bean's again.
      if (!owner || (!trimmed && !msg.images?.length) || isCommandLine(msg)) return false;
      dropHost(conv);
      await fx.reply(HOSTED_ENDED);
      return true;
    }
    deps.conversations.setAmbientCutoff(conv, Date.now());
    // Restricted steering: only the owner drives a linked conversation's session — no co-drivers.
    if (/^[+-]driver\b/i.test(trimmed) || cmd === "drivers") {
      if (owner) await fx.reply(NO_CODRIVERS);
      return true;
    }
    const target = { conversationId: conv, generation: h.generation, sessionId: h.sessionId };
    if (cmd === "stop") {
      if (!owner) return true;
      const r = await host.stop(target);
      await fx.reply("refused" in r ? boundRefusalText(r.refused) : `Stopped ${LIVE_AGENT_NAMES[h.cli]} on the Mac.`);
      if ("refused" in r && r.refused !== "queue-full" && r.refused !== "unreachable") dropHost(conv);
      return true;
    }
    if (cmd === "new" || (deps.away && parseAwayCommand(msg.text)) || parseExposeCommand(msg.text)) {
      await onCommand(msg, fx);
      return true;
    }
    if (/^\/?live-session\b|^\/continue$/i.test(trimmed) || (slash && cmd === "continue")) {
      if (owner) await fx.reply(liveBusyLine(h.cli));
      return true;
    }
    if (!owner || (!trimmed && !msg.images?.length)) return true;
    const images = msg.images?.length ? await stageImages(msg.images, liveImagesDirFor(conv, deps.liveImagesDir)) : [];
    // The session changed while staging: this line isn't for the one it was meant for — say so.
    const now = hostLive.get(conv);
    if (now?.generation !== h.generation || now.sessionId !== h.sessionId || now.state === "ended") {
      await fx.reply("The session changed while your image was uploading — nothing was sent to it. Send it again if you still want it there.");
      return true;
    }
    const saved = images.length ? [msg.text, "[image attached]"].filter(Boolean).join("\n") : msg.text;
    // Said in the thread, so it's in the log whatever the host answers.
    const seq = deps.conversations.appendReturningSeq(conv, { role: "user", content: speakerLine(msg.fromName, saved) });
    if (seq === undefined) return true;
    const r = await host.steer({ ...target, seq, ...(images.length ? { images } : {}) });
    if ("refused" in r) {
      await fx.reply(boundRefusalText(r.refused));
      if (r.refused === "no-session" || r.refused === "stale-generation") dropHost(conv);
    }
    return true;
  }

  // Desk turns running right now, across conversations — the bot-busy cap.
  // ponytail: one global cap; per-conversation if the desk ever sends in bulk.
  let deskInFlight = 0;
  // Desktop chats with a link in flight (#1579): a retry while one runs never opens a second thread.
  const linking = new Set<string>();
  const MAX_DESK_IN_FLIGHT = 4;
  // Desk Continue live clicks between their checks and the registry's bind (effects() awaits): a
  // second one for the same conversation is channel-busy, never a second session.
  const deskResuming = new Set<string>();
  // Threads whose session is being handed to the host (#1589): one hand-over at a time.
  const releasing = new Set<string>();

  // Reopens the conversation's ended owner-started live session from its catalog binding, with
  // no card: the desk's Continue live click, or the owner's `continue` here, is the confirmation.
  // CLI, session id and project come from the catalog row and `findDelegateRun`, never the caller.
  // `getFx` is only called once the request is eligible. Never starts a fresh session.
  async function resumeBoundLive(conv: string, getFx: () => Promise<{ fx: BotEffects; scopeId?: string }>): Promise<DeskAckResult> {
    // A linked thread (#1586) reopens the session its desk chat last ran, on the host.
    const link = linkedTo(conv);
    if (link) {
      if (!deps.roles.ownerId || link.ownerId !== deps.roles.ownerId) return { refused: "not-eligible" };
      return hostStartAck(await deps.hostBound!.start({ conversationId: conv, generation: link.generation, action: "resume" }));
    }
    const catalog = deps.catalog;
    const row = catalog?.get(conv);
    if (!catalog || !row || row.archivedFrom) return { refused: "no-record" };
    const owner = { fromId: row.ownerId, fromAltId: row.ownerAltId };
    if (deps.roles.roleOf(owner) !== "owner") return { refused: "not-eligible" };
    if (deps.liveSessions.has(conv) || deskResuming.has(conv)) return { refused: "channel-busy" };
    // The catalog binding and the delegate_runs row must agree on surface, CLI and session; the
    // project comes from the row (findDelegateRun checks the folder still exists). A
    // conversation with no recorded session never starts fresh.
    const found = row.liveCli && row.liveSessionId ? deps.findDelegateRun?.(row.liveSessionId) : undefined;
    if (!found || "refusal" in found || found.run.surface !== catalog.surface || found.run.cli !== row.liveCli) {
      return { refused: "no-record" };
    }
    const { run } = found;
    if (!isLiveCli(run.cli)) return { refused: "no-record" };
    if (!liveClis().includes(run.cli)) return { refused: "cli-missing" };
    deskResuming.add(conv);
    try {
      let fx: BotEffects, scopeId: string | undefined;
      try {
        ({ fx, scopeId } = await getFx());
      } catch (err) {
        console.warn("bean: live resume target failed:", err instanceof Error ? err.name : "error");
        return { refused: "post-failed" };
      }
      const startedBy = deps.roles.ownerName;
      const pending: PendingLiveSession = {
        id: "desk", conversationId: conv, proposedBy: startedBy, createdAt: Date.now(),
        proposal: {
          projectPath: run.projectPath, instruction: "", steering: "restricted",
          resume: { sessionId: run.sessionId, projectPath: run.projectPath, instruction: run.instruction, cli: run.cli },
        },
      };
      try {
        return await startLiveSessionAction(pending, startedBy, row.ownerId, fx,
          { altId: row.ownerAltId, place: { kind: row.kind, title: row.title }, scopeId }, true);
      } catch (err) {
        // The mode line's post failed after the bind: the session is open all the same.
        console.warn("bean: live resume post failed:", err instanceof Error ? err.name : "error");
        return deps.liveSessions.has(conv) ? { ok: true } : { refused: "post-failed" };
      }
    } finally {
      deskResuming.delete(conv);
    }
  }

  const bot: ReturnType<typeof buildTeamsBot> = {
    // A slash command in a linked thread whose session runs on the host (#1585): stop / drivers / a start
    // or resume go the hosted way (stop it there, refuse the rest); everything else is the usual command.
    async onCommand(msg, fx) {
      const h = hostHeld(msg.conversationId);
      const cmd = commandWord(msg.text);
      if (h && deps.hostBound && (cmd === "stop" || cmd === "drivers" || cmd === "continue" || /^live-session\b/.test(cmd))) {
        return onHostedMessage(msg, fx, h, deps.hostBound, true);
      }
      return onCommand(msg, fx);
    },

    onSproutFailure: sproutDiagnosis,
    cardState: (id) => confirmCards.state(id),
    cardRendered: (id, card) => confirmCards.rendered(id, card),
    cardDeadline: (id) => confirmCards.deadline(id),
    async onDeskTurn(req, effects, ack): Promise<void> {
      const conv = req.conversationId;
      const text = req.text.trim();
      if (text.length > MAX_DESK_TEXT) return ack({ refused: "too-long" });
      const row = deps.catalog?.get(conv);
      // An archive (`/new`'s copy of earlier history) is read-only.
      if (!row || row.archivedFrom) return ack({ refused: "no-record" });
      // The id to act as is the one the catalog recorded, never one the request names, and it
      // must still be the configured owner (a changed owner config hides the old owner's rows).
      const owner = { fromId: row.ownerId, fromAltId: row.ownerAltId };
      if (deps.roles.roleOf(owner) !== "owner") return ack({ refused: "not-eligible" });
      // The owner's DM is part of the main conversation once the cutover is done (#998): the desk
      // talks to it there, never through the synced row.
      if (row.kind === "dm" && deps.mainLog?.cutover()) return ack({ refused: "main-conversation" });
      if (deps.liveSessions.has(conv) && !deps.liveSessions.canSteer(conv, row.ownerId)) return ack({ refused: "channel-busy" });
      // A linked desk chat steering this thread's session (#1589): only under its binding, only into a session.
      const pinned = req.generation !== undefined;
      if (pinned) {
        if (linkedTo(conv)?.generation !== req.generation) return ack({ refused: "stale-generation" });
        if (!deps.liveSessions.has(conv)) return ack({ refused: "no-session" });
      }
      if (deskInFlight >= MAX_DESK_IN_FLIGHT) return ack({ refused: "bot-busy" });
      deskInFlight++;
      try {
        // The echo shows the channel who spoke (by name — shared channels see it too); it's a
        // platform post, never a history turn.
        const fromName = deps.roles.ownerName;
        let target: { fx: BotEffects; scopeId?: string };
        // A pinned steer re-checks its binding after each await: an unlink meanwhile posts and sends nothing.
        const stale = (): boolean => pinned && linkedTo(conv)?.generation !== req.generation;
        try {
          target = await effects();
          if (stale()) return ack({ refused: "stale-generation" });
          await target.fx.post(quoteBlock(deskHeader(req.device, fromName), text));
        } catch (err) {
          console.warn("bean: desk echo failed:", err instanceof Error ? err.name : "error");
          return ack({ refused: "post-failed" });
        }
        const direct = row.kind === "dm";
        const msg: IncomingMessage = {
          conversationId: conv, text, ...owner, fromName, direct,
          ...(direct ? {} : { scopeId: target.scopeId }),
          channelName: direct ? "DM" : row.title,
        };
        if (stale()) return ack({ refused: "stale-generation" });
        // `stop` (typed, or the desk's End) ends the session as the platform command does, never
        // reaching the agent as text. In a conversation that has had a session it is never a Bean
        // turn either — the session may have ended while the echo was in flight. Saved as a line so
        // the desk's pending bubble lands.
        if (commandWord(text) === "stop" && (deps.liveSessions.has(conv) || row.liveCli)) {
          deps.conversations.append(conv, { role: "user", content: speakerLine(fromName, text) });
          ack({ ok: true });
          await onCommand(msg, target.fx);
          return;
        }
        // Re-checked after the echo's await: a session that ended meanwhile takes a normal turn.
        if (deps.liveSessions.has(conv)) {
          deps.conversations.setAmbientCutoff(conv, Date.now());
          return ack(await steerLive(conv, fromName, text) ? { ok: true } : { refused: "queue-full" });
        }
        if (pinned) return ack({ refused: "no-session" }); // it ended meanwhile: the desk's line was for it, not Bean
        ack({ ok: true });
        await bot.onMessage(msg, target.fx);
      } finally {
        deskInFlight--;
      }
    },

    async onDeskResume(req, effects, ack): Promise<void> {
      ack(await resumeBoundLive(req.conversationId, effects));
    },

    async onReleaseLive(req): Promise<ReleaseAckResult> {
      const conv = req.conversationId;
      const link = linkedTo(conv);
      if (!link || link.generation !== req.generation || !deps.roles.ownerId || link.ownerId !== deps.roles.ownerId) {
        return { refused: "stale-generation" };
      }
      const sessionId = deps.catalog?.get(conv)?.liveSessionId;
      const { findDelegateRun: find, recordDelegateRun: record } = deps;
      if (!sessionId || !find || !record) return { refused: "no-record" };
      if (deskResuming.has(conv)) return { refused: "resuming" };
      // Checked and stopped in one tick: no turn can start between the two.
      if (releasing.has(conv) || deps.liveSessions.busy(conv)) return { refused: "busy" };
      releasing.add(conv);
      try {
        // Exited before the row is written: the host's resume never shares the session with a live process.
        await deps.liveSessions.release(conv);
        if (!("refusal" in find(sessionId, "desktop"))) return { ok: true }; // already the desk's: a retried hand-over
        const found = find(sessionId);
        if ("refusal" in found) return { refused: "no-record" };
        return record({ ...found.run, surface: "desktop" }) ? { ok: true } : { refused: "no-record" };
      } finally {
        releasing.delete(conv);
      }
    },

    async onDeskContinue(req, openThread, ack): Promise<void> {
      const catalog = deps.catalog;
      // The owner is the configured one now, never anyone the request names.
      const ownerId = deps.roles.ownerId;
      if (!ownerId) return ack({ refused: "no-owner" });
      if (!catalog) return ack({ refused: "no-record" });
      let thread: { threadId: string; fx: BotEffects; mention: string; quiet: (text: string) => Promise<void>; scopeId?: string };
      try {
        thread = await openThread(ownerId);
      } catch (err) {
        console.warn("bean: desk continue thread failed:", err instanceof Error ? err.name : "error");
        return ack({ refused: "thread-failed" });
      }
      const { threadId, fx, mention, quiet, scopeId } = thread;
      // The last exchange (#1189), its own message after the header: a failure here costs only the excerpt.
      const excerpt = async (): Promise<void> => {
        try {
          const finalBy = (await deps.loadPersona().catch(() => undefined))?.name || "Bean";
          const text = deskExcerpt(req, deps.roles.ownerName, finalBy);
          if (text) await quiet(text);
        } catch (err) {
          console.warn("bean: desk continue excerpt failed:", err instanceof Error ? err.name : "error");
        }
      };
      try {
        catalog.upsert({ conversationId: threadId, place: { kind: "thread", title: req.title }, ownerId, scopeId });
        deps.conversations.append(threadId, { role: "user", content: formatCarriedBlock(req.tail, req.count) });
        // Neither the title nor the tail goes in the post: the only mention is the owner's.
        await fx.post(`${mention} Continued from Bean desktop · ${req.count} message${req.count === 1 ? "" : "s"} carried over`);
      } catch (err) {
        console.warn("bean: desk continue step failed:", err instanceof Error ? err.name : "error");
        return ack({ partial: true, threadId });
      }
      await excerpt();
      ack({ ok: true, threadId });
    },

    async onDeskContinueLink(req, thread, ack): Promise<void> {
      const ownerId = deps.roles.ownerId;
      if (!ownerId) return ack({ refused: "no-owner" });
      const { catalog, dbFile } = deps;
      if (!catalog || !dbFile || catalog.surface !== "discord") return ack({ refused: "no-record" });
      const mine = getBinding(dbFile, req.desktopId);
      if (mine && !mine.ended) return ack({ ok: true, threadId: mine.conversationId });
      if (linking.has(req.desktopId)) return ack({ refused: "bot-busy" });
      linking.add(req.desktopId);
      try {
        let t: Awaited<ReturnType<typeof thread>>;
        try {
          t = await thread(ownerId);
        } catch (err) {
          console.warn("bean: desk link thread failed:", err instanceof Error ? err.name : "error");
          return ack({ refused: "thread-failed" });
        }
        const db = openDb(dbFile);
        try {
          db.exec("BEGIN IMMEDIATE");
          try {
            // An agent chat (#1587): the thread is catalogued as its session's, which keeps running on the host.
            catalog.upsert({
              conversationId: t.threadId, place: { kind: "thread", title: req.title }, ownerId, ...(t.scopeId ? { scopeId: t.scopeId } : {}),
              ...(req.threadAgent ? { live: { cli: req.threadAgent, ...(req.sessionId ? { sessionId: req.sessionId } : {}) } } : {}),
            });
            // NULL surface, like compaction's summary: the log's head summary, never pulled back to the desk.
            if (req.seed.summary) insertTurn(db, t.threadId, { role: "user", content: formatSummaryBlock(req.seed.summary) }, { turnKey: `desktop:summary:${req.desktopId}` });
            for (const turn of req.seed.turns) insertTurn(db, t.threadId, { role: turn.role, content: turn.content }, { surface: "desktop", turnKey: turn.key });
            insertBinding(db, { desktopId: req.desktopId, surface: "discord", conversationId: t.threadId, ownerId });
            db.exec("COMMIT");
          } catch (err) {
            db.exec("ROLLBACK");
            throw err;
          }
        } catch (err) {
          console.warn("bean: desk link failed:", err instanceof Error ? err.name : "error");
          return ack({ partial: true, threadId: t.threadId });
        }
        try {
          await t.fx.post(`${t.mention} Continued from Bean desktop · linked — replies here and on the desk stay in one conversation`);
          const finalBy = req.threadAgent ? LIVE_AGENT_NAMES[req.threadAgent] : (await deps.loadPersona().catch(() => undefined))?.name || "Bean";
          const text = deskExcerpt(req, deps.roles.ownerName, finalBy);
          if (text) await t.quiet(text);
        } catch (err) {
          console.warn("bean: desk link post failed:", err instanceof Error ? err.name : "error");
        }
        ack({ ok: true, threadId: t.threadId });
      } finally {
        linking.delete(req.desktopId);
      }
    },

    onBoundLive(m) {
      hostLive.set(m.conversationId, m);
    },

    onBoundLiveEvent(m, effects) {
      const conv = m.conversationId;
      // Only the thread agent the bot was told of, under the binding that's active now.
      const h = hostRoute(conv);
      if (!h || h.generation !== m.generation || h.sessionId !== m.sessionId) return;
      const card = hostCards.get(conv);
      const same = card?.generation === m.generation && card.sessionId === m.sessionId;
      if (same && m.n <= card.n) return; // a repeat or an older event
      const ev = m.event;
      if (ev.type === "started") {
        void closeCard(conv)?.ended();
        const fxP = effects().then((t) => t.fx);
        const cardP = fxP.then((fx) => fx.post(
          `🟢 Live session in ${ev.project} · on ${deps.roles.ownerName}'s Mac — ${LIVE_AGENT_NAMES[ev.cli]} is this thread's agent: ` +
          `${deps.roles.ownerName}'s messages here go to it, \`stop\` ends it.`,
        ));
        // The card first, then the agent's output under it; a failed card still lets the output through.
        const fx = (): Promise<BotEffects> => cardP.then(() => fxP, () => fxP);
        cardP.catch(logRunEffectError);
        const sink: LiveSessionSink = {
          post: async (text) => { const f = await fx(); return f.postStream ? f.postStream(text) : f.postCard({ content: text }); },
          edit: async (id, text) => { const f = await fx(); await (f.editStream ? f.editStream(id, text) : f.updateCard(id, { content: text })); },
          typing: () => { fxP.then((f) => f.sendTyping?.(), () => {}); },
          sendFile: async (path) => { await deliverImage(await fx(), path); },
        };
        hostCards.set(conv, { generation: m.generation, sessionId: m.sessionId, cli: ev.cli, n: m.n, render: createLiveRenderer(sink) });
        return;
      }
      if (!card || !same) return; // no card for it here (it started before this bot was ready)
      card.n = m.n;
      if (ev.type === "turn-start") card.render.turnStart();
      else if (ev.type === "text") {
        card.said = ev.text;
        card.render.text(ev.text);
      } else if (ev.type === "turn") {
        if (ev.result.trim() && ev.result.trim() !== card.said?.trim()) card.render.text(ev.result);
        delete card.said;
        card.render.turn({ result: ev.result, ...(ev.images ? { images: ev.images } : {}) });
      }
      else {
        closeCard(conv);
        const name = LIVE_AGENT_NAMES[card.cli];
        // A stop (the desk's End, or `stop` here — already answered) needs no line of its own.
        const line = ev.reason === "stopped" ? undefined
          : `${name} ${ev.reason === "failed" ? "failed" : "ended"} on the Mac — say \`continue\` to reopen it.`;
        void card.render.ended().then(async () => { if (line) await (await effects()).fx.post(line); }).catch(logRunEffectError);
      }
    },

    onAmbient(conversationId, scopeId, fx, line) {
      chimeIn?.onAmbient(conversationId, scopeId, fx);
      channelCapture?.onLine(conversationId, scopeId, line, fx);
      void awayTag(conversationId, line, fx.post);
    },

    onAwayTag: awayTag,

    async onReaction(ev) {
      if (!deps.dbFile) return { ignored: "unknown" };
      return dispatchReaction({ ...ev, conversationId: ev.scopeId === undefined ? historyId(ev.conversationId) : ev.conversationId }, {
        dbFile: deps.dbFile, roleOf: (sp) => deps.roles.roleOf(sp),
        ...(deps.plantSeed ? { plantSeed: deps.plantSeed } : {}),
        ...(deps.reminders ? { remindersFile: deps.reminders.file } : {}),
        ...(deps.chatter ? { chatter: deps.chatter } : {}),
        appendTurn: (id, turn, opts) => deps.conversations.append(id, turn, id === MAIN_CONVERSATION_ID && deps.mainLog ? { ...opts, surface: deps.mainLog.surface } : opts),
        onError: (err) => console.error(`[reactions] ${ev.surface} reaction failed: ${err instanceof Error ? err.message : String(err)}`),
      });
    },

    interruptAwayPrepares: () => awayPrepare?.interrupt(),

    proposeLiveSession(args, fx): Promise<string> {
      return proposeLiveSessionFrom(args.conversationId, args.instruction, args.proposedBy, fx);
    },

    async onMessage(msg: IncomingMessage, fx: BotEffects): Promise<void> {
      // Captured for a session that has since ended or been replaced: not a Bean turn.
      if (msg.liveRun !== undefined && deps.liveSessions.generation(msg.conversationId) !== msg.liveRun) return;
      // Any addressed turn from a run's asker drops Bean's pending follow-up on it (#1133).
      addressed.set(`${msg.conversationId}\n${msg.fromId}`, spoke(msg.conversationId, msg.fromId) + 1);
      // Set once the message reaches converse(); the finally reports the turn's end.
      let turnId: string | undefined;
      let turnFailed = false;
      // A channel live-steering capture, awaited by the finally (DM capture is a lull episode instead).
      let capture: Promise<void> | undefined;
      // Any addressed message ends the lull wait and drops an in-flight chime-in here.
      chimeIn?.cancel(msg.conversationId);
      // ...but buffered chatter is still worth remembering: extract it now instead of dropping it.
      channelCapture?.flush(msg.conversationId);
      try {
        const cmd = commandWord(msg.text);
        if (deps.liveSessions.has(msg.conversationId)) {
          // Fence this message out of a later ambient replay: fetchRecent's 15-min window is
          // keyed off this same cutoff, so without advancing it here, the next addressed
          // message after the session ends would re-fetch these already-captured messages
          // from Discord history and hand them to converse() a second time.
          deps.conversations.setAmbientCutoff(msg.conversationId, Date.now());
          const conv = msg.conversationId;
          const trimmed = msg.text.trim();
          const lower = trimmed.toLowerCase();
          // Co-driver management — starter only. `+driver @a @b` grants steering; `-driver @a`
          // revokes; `drivers` lists. Mention ids come from the surface (msg.mentionedIds).
          if (deps.liveSessions.isStarter(conv, msg.fromId)) {
            if (lower.startsWith("+driver") && isBound(conv)) {
              await fx.reply(NO_CODRIVERS);
              return;
            }
            if (lower.startsWith("+driver") || lower.startsWith("-driver")) {
              const grant = lower.startsWith("+driver");
              const ids = msg.mentionedIds ?? [];
              if (ids.length === 0) {
                await fx.reply(`@mention who to ${grant ? "add as a co-driver" : "remove"}, e.g. \`${grant ? "+" : "-"}driver @name\`.`);
                return;
              }
              const changed = ids.filter((id) =>
                grant ? deps.liveSessions.addCoDriver(conv, id) : deps.liveSessions.removeCoDriver(conv, id));
              await fx.reply(changed.length === 0
                ? "No change — already set that way."
                : `${grant ? "Added" : "Removed"} ${changed.length} co-driver(s). Now steering: ${deps.liveSessions.coDrivers(conv).length} co-driver(s) + you.`);
              return;
            }
          }
          // `new` too: a typed reset clears context like Discord's native /new; the session keeps running.
          if (cmd === "stop" || cmd === "drivers" || cmd === "new" || (deps.away && parseAwayCommand(msg.text)) || parseExposeCommand(msg.text)) {
            await onCommand(msg, fx);
            return;
          }
          // A linked thread's owner `/continue` (#1589) moves this session to the host (it asks for it back).
          if (/^\/continue$/i.test(trimmed) && linkedTo(conv) && speakerRole(msg).role === "owner") {
            await onCommand(msg, fx);
            return;
          }
          // A start/resume while one runs is never a steer: the owner hears why, anyone else is dropped.
          // Only a slashed `/continue` counts; a bare `continue` is a word the agent may be waiting for.
          if (/^\/?live-session\b|^\/continue$/i.test(trimmed)) {
            if (speakerRole(msg).role === "owner") await fx.reply(liveBusyLine(deps.liveSessions.cli(conv) ?? "claude"));
            return;
          }
          if (!steers(msg)) return;
          const context = liveContext(conv); // before this steer becomes the session's last one
          if (!(await steerLive(conv, msg.fromName, msg.text, msg.images, () => steers(msg)))) {
            await fx.reply(TURN_QUEUE_FULL);
            return;
          }
          // What the owner types to an agent is their own words too (a co-driver's steering is
          // never captured), scoped by where it was typed (#861): a DM joins the owner's DM episode
          // (#1213: the agent's last result as context; the previous steer is already buffered); a
          // channel or thread saves shared under that channel's memory switch and caps.
          // No receipt card either way — the row shows up in the next digest.
          const steered = msg.typedText ?? msg.text;
          if (speakerRole(msg).role === "owner" && steered.trim()) {
            const transcript: ChatTurn[] = [...context, { role: "user", content: steered, source: "typed" }];
            if (msg.direct) {
              if (await deps.autoMemoryEnabled?.()) {
                dmEpisodes.add({
                  conversationId: conv, speakerId: msg.fromId, owner: true, recall: [msg.fromId, OWNER_SUBJECT, ...(await deps.ownerSubjectIds?.() ?? [])],
                  turns: transcript.filter((t) => t.role !== "user" || t.source === "typed"),
                });
              }
            } else if (msg.scopeId && channelCapture) {
              capture = channelCapture.steer(msg.scopeId, msg.channelName, transcript, await deps.loadProjects());
            }
          }
          return;
        }
        const hosted = hostRoute(msg.conversationId);
        if (hosted && deps.hostBound && await onHostedMessage(msg, fx, hosted, deps.hostBound)) return;
        // Typed `stop` with nothing live stays a model turn, as it always was; so does a typed
        // bare `continue` where no live session was ever bound (it's an ordinary word in a chat).
        // In the owner's DM after the cutover (#998) a bare `continue` is always a Bean turn: the main
        // conversation never reopens an agent without a card tap.
        // A linked thread's `continue` (#1586) reopens its desk chat's session on the host (HOSTED_ENDED says so).
        const plainContinue = cmd === "continue" && !msg.text.trim().startsWith("/") && !linkedTo(msg.conversationId) &&
          (!deps.catalog?.get(msg.conversationId)?.liveSessionId || historyId(msg.conversationId) === MAIN_CONVERSATION_ID);
        if (cmd !== "stop" && !plainContinue && await onCommand(msg, fx)) return;
        const { role, scopeId } = speakerRole(msg);
        const isOwner = role === "owner";
        if (await dmBlocked(msg, role, fx)) return;
        // The owner's own DM is continuable from the desktop; a member's DM never is.
        if (msg.direct && isOwner) {
          deps.catalog?.upsert({ conversationId: msg.conversationId, place: { kind: "dm", title: "DM" }, ownerId: msg.fromId, ownerAltId: msg.fromAltId });
        }
        // Where this turn's history lives (#998): the main conversation only for the owner in a real
        // 1:1 DM, checked here before any history read; anyone else, and every channel, keeps its own.
        const hid = msg.direct && isOwner ? historyId(msg.conversationId) : msg.conversationId;
        const permitted = permittedFor(role, scopeId, fx);
        turnId = randomUUID();
        deps.onActivity?.({ type: "turn", phase: "start", id: turnId, who: msg.fromName, where: msg.channelName });
        // Guests get Bean's own model and nothing else: no catalog, recall, or todo/delegate tools.
        // Members get recall and todo queues (notes are owner-only) (projects scope those), but no skill catalog.
        const canDelegate = can(role, "delegate");
        const canMemory = can(role, "memory");
        // Recall is scoped before ranking: a channel sees shared facts only; a DM adds the
        // speaker's private ones — for the owner, every id their facts live under, so Discord and
        // Teams DMs share one owner (#647). Writes still store msg.fromId. A fact captured from a
        // channel is recalled in that channel and in the owner's DMs only — never in another
        // channel or a member's DM.
        const recall = !msg.direct ? null
          : isOwner ? [msg.fromId, OWNER_SUBJECT, ...(await deps.ownerSubjectIds?.() ?? [])] : msg.fromId;
        const recallScope = msg.direct ? { allSources: isOwner }
          : msg.scopeId ? { source: `${deps.chatter?.surface ?? ""}:${msg.scopeId}` } : {};
        const [allSkills, registry, persona, memories, modelMemory, todoRoutines] = await Promise.all([
          canDelegate ? loadActiveSkills() : [],
          canDelegate || canMemory || can(role, "notes") ? deps.loadProjects() : [], deps.loadPersona(),
          canMemory ? deps.loadMemories(recall, recallScope) : [], deps.loadModelMemory(), can(role, "todos") ? deps.listTodoRoutines(!isOwner) : [],
        ]);
        // Channel scope (#1253): a non-owner sees only this chat's exposed projects, and the global
        // skills plus those they open — fail closed, never Scratch. The owner sees everything.
        const channelScope = await scopeFor(role, scopeId, registry);
        const projects = channelScope?.allowed ?? registry;
        const skills = scopedSkills(allSkills, channelScope);
        // Owner only: who a routine may DM, and the existing names a draft would replace. A channel
        // sink targets the channel, never the session thread (threads archive).
        const routineAuthoring = await routineAuthoringFor(role, msg);
        // Owner only, and only where this process runs the scheduler (headless).
        const sprouts = can(role, "runRoutines") ? deps.routines?.sprouts : undefined;
        const sproutRoutines = sprouts && deps.routines ? (await deps.routines.load()).filter((r) => !isArchived(r, new Date())) : [];
        const detected = deps.detectClis();
        // This conversation's task grant, offered to the model only when the speaker holds it.
        const heldGrant = canDelegate ? grants.get(msg.conversationId) : undefined;
        const offered = heldGrant && matchGrant(heldGrant.grant, { surface: grantSurface, scopeKey: msg.conversationId, actorId: msg.fromId }, Date.now()).ok
          && !outOfScope(channelScope, heldGrant.grant.projectPath, heldGrant.grant.skillName)
          ? heldGrant : undefined;
        let history = await modelHistory(hid);
        if (fx.fetchRecent) {
          // ponytail: fixed 15-min window; the block carries timestamps so the model can
          // scope "the last 10 minutes" itself — parse the user's timeframe if it matters.
          // The cutoff floor keeps repeat mentions from re-injecting chatter already persisted;
          // it lives in the db so it survives a bot restart alongside the history it guards.
          const now = Date.now();
          const sinceMs = Math.max(now - 15 * 60_000, deps.conversations.ambientCutoff(msg.conversationId));
          const ambient = (await fx.fetchRecent(sinceMs)).slice(-50);
          if (ambient.length > 0) {
            deps.conversations.setAmbientCutoff(msg.conversationId, ambient[ambient.length - 1]!.at + 1);
            const block = formatAmbientBlock(ambient, now);
            // Persist what Bean acted on so follow-up mentions read a coherent history;
            // appended after stored turns because the chatter is newer than they are.
            appendHistory(msg.conversationId, { role: "user", content: block }, hid);
            history = [...history, { role: "user", content: block }];
          }
        }
        // The replied-to message: saved (once) like ambient so follow-ups still see it; an
        // unreadable one gets a hint for this turn's model hops only.
        const repliedHint: typeof history = msg.repliedTo?.unavailable ? [{ role: "user", content: REPLIED_UNAVAILABLE }] : [];
        if (msg.repliedTo && !msg.repliedTo.unavailable) {
          const block = formatRepliedBlock(msg.repliedTo);
          if (!history.some((t) => t.content === block)) {
            appendHistory(msg.conversationId, { role: "user", content: block }, hid);
            history = [...history, { role: "user", content: block }];
          }
        }
        // The owner's reply to a sprout's post (#1135) is an answer for that sprout: its todo card, no
        // model turn (so no parallel delegate for the same thing).
        if (await offerSproutAnswer(msg, role, hid, fx)) return;
        // Per-turn (not shared) so `paths` collects only this request's generated files.
        const imageTool = deps.imageGen && can(role, "images")
          ? makeGenerateImageTool({
              ...deps.imageGen,
              saveNoteImage: deps.saveNoteImage,
              // .catch, not void: a rejected progress post (rate limit, transient network)
              // fires outside onMessage's try — unhandled, it kills the whole bot process.
              onStart: () => { fx.post("🎨 Working on your image — this can take a minute…").catch(() => {}); },
            })
          : undefined;
        // The msg.text is what this person typed, so it's the one citable source for remember;
        // the chat-skill follow-up below reuses converseBase without these tools.
        const typed = msg.typedText ?? msg.text;
        const scope = saveScope(typed, msg.direct);
        // Owner paths categorize (#648): the owner's DM only — a member's and any channel don't.
        const ownerDm = isOwner && msg.direct;
        // Sending by name: the owner's real DM only — never a shared chat, a member's DM or a targeted pick.
        const sendHere = ownerDm && deps.send !== undefined && deps.cards.sendCard !== undefined;
        const memoryTools = makeMemoryTools({
          append: deps.appendMemories,
          // Before the delete (#1213): no queued DM episode may write the fact back while it, or the
          // reply after it, is awaited; the texts become the buffered episode's already-known list.
          forget: (ids) => {
            forgetInEpisodes(msg.fromId, memories.filter((m) => ids.includes(m.id)));
            return deps.deleteMemories(ids, isOwner ? undefined : msg.fromId);
          },
          // The owner's private saves are `OWNER_SUBJECT` (#1215), deduped across their legacy ids too.
          memories, projects, latestUserText: typed,
          ...(scope === "private" ? { subjectId: isOwner ? OWNER_SUBJECT : msg.fromId } : {}),
          ...(isOwner ? { dedupeSubjectIds: [OWNER_SUBJECT, msg.fromId, ...(Array.isArray(recall) ? recall : [])] } : {}),
          categorize: ownerDm,
          isOwner,
          classifier: { chat: deps.chat, model: deps.model },
        });
        // Delivery goes where it was asked: the owner's DM → no target (the owner's main channel: desktop
        // + every owner DM); a member's Discord DM → their DM; anything else (a Teams conversation, a
        // Discord channel) → this conversation's full ingress id.
        const reminderTools = deps.reminders && can(role, "reminders")
          ? makeReminderTools({
              file: deps.reminders.file,
              ...(ownerDm ? {} : {
                target: deps.reminders.transport === "teams"
                  ? { transport: "teams" as const, channelId: msg.conversationId }
                  : msg.direct ? { transport: "discord" as const, userId: msg.fromId } : { transport: "discord" as const, channelId: msg.conversationId },
              }),
              setBy: msg.fromId, isOwner, direct: msg.direct, conversationId: msg.conversationId,
            })
          : undefined;
        const todoTools = can(role, "todos")
          ? makeTodoTools({ list: deps.listOpenTodos, cancel: deps.cancelTodo, speakerId: msg.fromId, isOwner })
          : [];
        // background_work (#924): same gate as list_todos. The owner sees everything; anyone else
        // only their own todos and jobs — and a member's DM has no dispatch rows of theirs at all
        // (an unset conversation is the owner's DM).
        const work = deps.backgroundWork;
        if (work && can(role, "todos")) {
          const conversation = msg.direct ? undefined : msg.conversationId;
          const running = deps.routines?.sprouts?.running;
          todoTools.push(makeBackgroundWorkTool({
            file: work.file, stateFile: work.stateFile,
            dispatches: () => (msg.direct && !isOwner ? [] : work.dispatches(conversation)),
            ...(deps.routines ? { routines: deps.routines.load } : {}), view: awarenessView(role, msg.direct),
            ...(isOwner ? (running ? { running } : {}) : { viewer: msg.fromId }),
          }));
        }
        // propose_run only offers `target: chat` skills (run in-line here); propose_delegate is the
        // only path for terminal skills.
        // The tool list is built from the role (action tools run inside converse(), so leaving
        // them out is their gate); proposals are re-checked against the role below.
        // read_sprout / read_skill / run_history: owner only — step instructions and skill bodies are theirs.
        const readTools = isOwner && work && deps.routines
          ? makeSproutReadTools({ routines: deps.routines.load, skills: deps.loadSkills, stateFile: work.stateFile, dbFile: work.file, running: deps.routines.sprouts?.running, view: awarenessView(role, msg.direct) })
          : [];
        const actions = [
          ...(can(role, "notes") ? [noteTool] : []), ...(can(role, "systemControl") ? [systemTool] : []),
          ...(imageTool ? [imageTool.tool] : []), ...readTools,
        ];
        const converseBase = {
          skills, projects, persona, memories, cacheKey: "converse-chatops" as const,
          deps: { chat: deps.chat, model: deps.model, rankByMeaning: deps.rankByMeaning },
          actions,
          delegateAvailable: canDelegate,
          scratchPath: canDelegate && !channelScope ? deps.scratchPath : undefined,
          liveSessionAvailable: can(role, "liveSession") && liveClis().length > 0,
          noteAvailable: can(role, "notes"),
          noteArchiveAvailable: can(role, "notes"),
          // Update a note retrieve_note read this turn (#1429) — notes are owner-only by role.
          noteUpdateAvailable: can(role, "notes"),
          skillAuthoringAvailable: can(role, "skillWrites"),
          roleNote: roleLine(role, deps.roles, scopeId),
          availableClis: detected,
          models: availableModels(deps.cliModels, detected),
          todoRoutines,
          webSearch: deps.webSearchEnabled?.() ?? false,
          speaker: msg.fromName,
          pinOwnerMemories: ownerDm, // #650: the owner's DM only — never a channel or a member
          routineAuthoring,
          sendAvailable: sendHere,
        };
        // Seeds are the owner's (#1157): their own 1:1 only; an unreadable list = none.
        const seeds = ownerDm ? await deps.seeds?.().catch(() => []) ?? [] : [];
        const schedule = ownerDm ? await deps.schedule?.().catch(() => undefined) : undefined;
        // Seeds this turn planted, reworded, snoozed or crossed off, for the DM episode (#1213); a refused one isn't.
        const seedLines: string[] = [];
        const plantSeed = deps.plantSeed && (async (seed: { topicKey: string; text: string }): Promise<PlantOutcome | "off"> => {
          const out = await deps.plantSeed!(seed);
          if (out !== "off" && !("full" in out)) seedLines.push(`[seed planted: ${"added" in out ? out.added.text : out.updated.text}]`);
          return out;
        });
        const resolveSeed = deps.resolveSeed && (async (key: string, status: "done" | "dismissed"): Promise<MindItem | undefined | "off"> => {
          const out = await deps.resolveSeed!(key, status);
          if (out && out !== "off") seedLines.push(`[seed ${status}: ${out.topicKey}]`);
          return out;
        });
        const snoozeSeed = deps.snoozeSeed && (async (key: string, until: Date | null): Promise<MindItem | undefined | "off"> => {
          const out = await deps.snoozeSeed!(key, until);
          if (out && out !== "off") seedLines.push(`[${snoozeLine(out)}]`);
          return out;
        });
        const muteEvent = deps.muteEvent && (async (id: string, muted: boolean): Promise<ScheduleEvent | undefined | "off"> => {
          const out = await deps.muteEvent!(id, muted);
          if (out && out !== "off") seedLines.push(`[${mutedLine(out)}]`);
          return out;
        });
        // Pause/resume by asking (#1234): the owner's own 1:1 only, like plant_seed — never a channel or a member.
        // A later end date (#1236) goes to the scheduler host over the sprout bridge, never a file write here.
        const extendClient = deps.routines?.extend;
        const extend = extendClient && (async (name: string, until: string): Promise<SproutExtendResult> => {
          const out = await extendClient(name, until, { actor: msg.fromId });
          if (out.status === "extended") seedLines.push(`[sprout extended: ${out.name} → ${out.until}]`);
          return out;
        });
        const pauseClient = deps.routines?.pause;
        const pause = pauseClient && (async (name: string, req: SproutPauseRequest): Promise<SproutPauseResult> => {
          const out = await pauseClient(name, req, { actor: msg.fromId });
          if (out.status === "paused") seedLines.push(out.skipped !== undefined ? `[sprout next run skipped: ${out.name}]` : `[sprout paused: ${out.name} → ${out.until}]`);
          if (out.status === "resumed") seedLines.push(`[sprout resumed: ${out.name}]`);
          return out;
        });
        const switchTool = ownerDm && deps.routines
          ? setSproutEnabledTool(await deps.routines.load(), { load: deps.routines.load, save: deps.routines.save, ...(extend ? { extend } : {}), ...(pause ? { pause } : {}) })
          : undefined;
        // search_chats (#1629): the owner's own 1:1 only, and not in converseBase (the chat-skill follow-up
        // reuses it). On the main conversation this chat *is* Home, so Home is left out.
        const searchTool = ownerDm && deps.dbFile
          ? searchChatsTool(deps.dbFile, () => (hid === MAIN_CONVERSATION_ID ? HOME_THREAD_ID : undefined)) : undefined;
        // search_memories (#1650): the same rule. Labelled as this DM's recall labels its facts.
        const memorySearch = ownerDm && canMemory
          ? searchMemoriesTool({ memories, projects, forgotten: memoryTools.forgotten, subject: "everyone here", speaker: msg.fromName }) : undefined;
        // list_notes (#1659): the same rule.
        const notesTool = ownerDm ? listNotesTool(deps.loadNotes, projects) : undefined;
        const result = await converse({
          ...converseBase,
          sproutOnceAvailable: ownerDm && deps.routines?.runOnce !== undefined,
          coordinationAvailable: ownerDm && deps.coordination !== undefined && deps.cards.coordinationCard !== undefined,
          seeds,
          ...(schedule ? { schedule } : {}),
          actions: [...converseBase.actions, ...(canMemory ? memoryTools.tools : []), ...(reminderTools?.tools ?? []), ...todoTools, ...(ownerDm && plantSeed ? [plantSeedTool(plantSeed)] : []),
            ...(ownerDm && resolveSeed ? [resolveSeedTool(resolveSeed, deps.routines?.load)] : []), ...(ownerDm && snoozeSeed ? [snoozeSeedTool(snoozeSeed)] : []), ...(ownerDm && muteEvent ? [muteEventTool(muteEvent)] : []), ...(switchTool ? [switchTool] : []), ...(searchTool ? [searchTool] : []), ...(notesTool ? [notesTool] : []), ...(memorySearch ? [memorySearch] : [])],
          sproutCatalog: sproutRoutines.map((r) => ({ name: r.name, description: r.description, takesTask: r.todoDriven })),
          history: [...history, ...repliedHint], latestUserText: msg.text, latestUserImages: msg.images,
          ...(ownerDm && canMemory ? { memoryCategories: memoryCategories(memories) } : {}),
          ...(offered ? { activeSession: {
            cli: offered.grant.cli, projectPath: offered.grant.projectPath, lastInstruction: offered.instruction,
            projectName: delegateProjectLabel(offered.grant.projectPath, projects),
          } } : {}),
        });
        turnFailed = result.error !== undefined;
        // History keeps only "[image attached]"; the bytes stay in bounded memory for a
        // follow-up "save that to a note". Before any proposal is added so the cap's
        // oldest-first eviction drops this slot, not the new proposal holding the same images.
        if (deps.saveNoteImage && msg.images?.length) deps.noteProposals.rememberImages(msg.conversationId, msg.images);
        appendHistory(msg.conversationId, {
          role: "user",
          content: speakerLine(msg.fromName, msg.images?.length ? `${msg.text}\n[image attached]` : msg.text),
        }, hid);
        // A chat-target run answers in-line here, with no card for converse()'s lead-in to introduce.
        const reply = result.proposedRun?.target === "chat" && result.reply === CARD_LEAD ? "" : result.reply;
        if (reply) {
          appendHistory(msg.conversationId, { role: "assistant", content: reply }, hid);
          // The owner talking to Bean while away here: a reminder, kept out of history.
          const text = isOwner && deps.away?.get().on ? `${reply}\n\n${awayReminder(deps.away)}` : reply;
          // A delegate card's lead in a shared chat tells its requester it's picked up (#1295) — not a
          // cardless continuation, whose pickup stays quiet (its end notifies).
          const lead = result.proposedDelegate && !result.proposedDelegate.continue ? notifyOf(msg.direct, msg.fromId, msg.fromName) : undefined;
          await (lead ? fx.reply(text, lead) : fx.reply(text));
          // The line the owner's role note asks for in a shared chat promises these.
          if (isOwner && !msg.direct && !result.proposedSproutRun && !result.proposedTodo && reply.includes(BLOCKED_IN_DM)) {
            void deps.routines?.load().then(sendHeldDetails, () => {});
          }
        }
        // The owner's main-log exchange shows in the other owner DM too (#1188). Ambient / replied-to
        // blocks, the away reminder and a card's lead-in (v1: its card isn't mirrored) stay here.
        if (ownerDm && hid === MAIN_CONVERSATION_ID && deps.mainLog) {
          const where = deps.mainLog.surface === "teams" ? "Teams" : "Discord";
          const said = [msg.text, ...(msg.images?.length ? [`🖼 image (in ${where})`] : [])].filter((l) => l.trim()).join("\n");
          const repliedTo = msg.repliedTo && !msg.repliedTo.unavailable ? msg.repliedTo : undefined;
          if (said) deps.onOwnerExchange?.(said, reply === CARD_LEAD ? "" : reply, repliedTo);
        }
        // Drains (splices) the collector so a later pass — the chat-target follow-up below
        // shares this same tool instance — never re-sends already-delivered images.
        const deliverImages = async (): Promise<void> => {
          for (const p of imageTool?.paths.splice(0) ?? []) await deliverImage(fx, p);
        };
        await deliverImages();
        // DM auto-capture (#1213): the turn joins the speaker's episode, written after a lull. Only
        // the speaker's typed words are citable (never an audio transcript); a turn that remembered
        // or forgot something explicitly rides as context, and what it forgot is never re-saved.
        // What this turn already tracks (a reminder set, a Seed planted) rides as Bean's line, so
        // the episode doesn't save it again as a plan.
        if (msg.direct && canMemory && !turnFailed && typed.trim() && await deps.autoMemoryEnabled?.()) {
          const explicit = memoryTools.remembered.length > 0 || memoryTools.forgotten.length > 0;
          dmEpisodes.add({
            conversationId: msg.conversationId, speakerId: msg.fromId, owner: ownerDm, recall: recall ?? msg.fromId,
            turns: [
              explicit
                ? { role: "user", content: `${EXPLICIT_CONTEXT} ${typed}` }
                : { role: "user", content: typed, source: "typed" },
              ...(reply ? [{ role: "assistant" as const, content: reply }] : []),
              ...(reminderTools?.set ?? []).map((r): ChatTurn => ({ role: "assistant", content: reminderSetLine(r) })),
              ...(reminderTools?.shifted ?? []).map((content): ChatTurn => ({ role: "assistant", content })),
              ...seedLines.map((content): ChatTurn => ({ role: "assistant", content })),
            ],
          });
        }
        for (const r of reminderTools?.set ?? []) {
          if (deps.cards.reminderCard) {
            await fx.postCard(deps.cards.reminderCard({ reminderId: r.id, text: r.text, at: r.at, ...(r.repeat ? { schedule: describeRepeat(r.repeat) } : {}) }));
          }
        }
        // The main log and a bound thread are bounded before each turn instead (boundMainLog).
        if (hid !== MAIN_CONVERSATION_ID && !isBound(hid)) void maybeCompact(hid, deps.conversations, { chat: deps.chat, model: deps.model });
        if (result.proposedRun) {
          // A `target: chat` skill runs on Bean's own model: resend the composed prompt
          // through this same conversation (mirrors ChatWindow's confirmProposal). No
          // confirm card — it's just another chat reply, no agent harness or side effects.
          if (result.proposedRun.target === "chat") {
            if (!(await permitted("runSkills", "run skills"))) return;
            const run = result.proposedRun;
            // Re-read after the model call (#1253): an `unexpose` meanwhile hides that project's skills.
            const scopeNow = channelScope && await scopeFor(speakerRole(msg).role, scopeId);
            if (scopeNow && !scopedSkills(allSkills, scopeNow).some((s) => s.name === run.skillName)) {
              await fx.reply(PROJECT_NOT_OPEN);
              return;
            }
            const followup = await converse({
              ...converseBase,
              history: [...deps.conversations.history(hid), ...repliedHint],
              latestUserText: run.composedPrompt,
            });
            // Not a speaker line: the user never typed this, so the desktop's transcript leaves it out.
            appendHistory(msg.conversationId, { role: "user", content: `[Skill "${speakerLabel(run.skillName)}" run for ${speakerLabel(msg.fromName)}]\n${run.composedPrompt}` }, hid);
            // Nested proposals from the skill prompt are deliberately ignored — one hop only —
            // except a send card, under the same owner-DM gate as the first hop.
            const sendCard = sendHere ? followup.proposedSend : undefined;
            // A pure tool-use second hop leaves reply empty; never answer with silence.
            // An ignored nested card's lead-in is no answer either.
            const text = (sendCard || followup.reply !== CARD_LEAD ? followup.reply.trim() : "") ||
              (sendCard ? "" : `The ${run.skillName} skill didn't produce a reply — try asking me directly instead.`);
            if (text) {
              appendHistory(msg.conversationId, { role: "assistant", content: text }, hid);
              // reply, not post: this is the turn's answer, so surface extras (Discord voice
              // replies) apply to it too.
              await fx.reply(text);
            }
            await deliverImages(); // the follow-up hop can call generate_image too
            if (sendCard) await postSendCard(sendCard, msg, fx);
            return;
          }
          // Backstop only: terminal-target propose_run isn't offered from chatops, so this
          // can't fire from a well-behaved model — but if it does, point at what works.
          await fx.post(DESKTOP_ONLY);
          return;
        }
        if (result.proposedSend) {
          // Backstop: converse() already refuses an un-offered tool.
          if (!sendHere) return;
          await postSendCard(result.proposedSend, msg, fx);
          return;
        }
        if (result.proposedLiveSession) {
          if (!(await permitted("liveSession", "start a live session"))) return;
          await postLiveSessionProposal(result.proposedLiveSession, msg.conversationId, msg.fromName, fx);
          return;
        }
        if (result.proposedNote) {
          if (!(await permitted("notes", "save notes"))) return;
          const note = result.proposedNote;
          const projectName = note.project
            ? (projects.find((p) => p.path === note.project)?.name ?? note.project)
            : undefined;
          // This turn's images, else the conversation's recent slot ("save that image" as a
          // follow-up). Refs are appended by code on Save, bound to the stored ids.
          const images = deps.saveNoteImage
            ? (msg.images?.length ? msg.images : deps.noteProposals.recentImages(msg.conversationId))
            : undefined;
          const { id } = deps.noteProposals.add({
            note, conversationId: msg.conversationId, proposedBy: msg.fromName, images,
          });
          const card = deps.cards.noteProposalCard({
            proposalId: id, title: note.title, body: note.body, projectName, updating: note.slug !== undefined,
            imageCount: images?.length,
            ...noteChangeOf(note),
          });
          await postConfirmCard({ id, conversationId: msg.conversationId, kind: "note", card, drop: () => deps.noteProposals.claim(id) },
            fx, (activityId) => deps.noteProposals.setCardActivityId(id, activityId));
          return;
        }
        if (result.proposedNoteArchive) {
          if (!(await permitted("notes", "archive notes"))) return;
          const { query } = result.proposedNoteArchive;
          const note = (await deps.searchNotes(query))[0];
          if (!note) {
            await fx.post(`I couldn't find a note matching "${query}".`);
            return;
          }
          const { id } = deps.noteArchiveProposals.add({
            slug: note.slug, title: note.title, conversationId: msg.conversationId, proposedBy: msg.fromName,
          });
          const card = deps.cards.noteArchiveProposalCard({
            proposalId: id, title: note.title, updated: note.updated,
            projectName: note.project ? (projects.find((p) => p.path === note.project)?.name ?? note.project) : undefined,
            // First non-blank, non-heading line (note bodies open with "## Summary").
            snippet: (note.body.split("\n").find((l) => l.trim() && !l.trimStart().startsWith("#")) ?? "").trim().slice(0, 200),
          });
          await postConfirmCard({ id, conversationId: msg.conversationId, kind: "note archive", card, drop: () => deps.noteArchiveProposals.claim(id) },
            fx, (activityId) => deps.noteArchiveProposals.setCardActivityId(id, activityId));
          return;
        }
        if (result.proposedCoordination) {
          if (!ownerDm || !deps.coordination || !deps.cards.coordinationCard) return;
          const out = await deps.coordination.propose(result.proposedCoordination, boardOwner(msg.conversationId, msg.fromId));
          if ("problem" in out) await fx.post(out.problem);
          else await postBoardCard(out.card, msg, fx);
          return;
        }
        if (await postSproutFixCard(result, {
          conversationId: msg.conversationId, fromId: msg.fromId, fromName: msg.fromName, direct: msg.direct,
          ...(msg.channelName ? { channelName: msg.channelName } : {}), isOwner, permitted, persona, sprouts, sproutRoutines, routineAuthoring,
        }, fx)) return;
        if (result.proposedTodo) {
          if (!(await permitted("todos", "queue tasks"))) return;
          const todo = result.proposedTodo;
          // Reported back where it was asked (#923) — except a member's DM: only the owner's DM is
          // a known destination.
          const report = isOwner || !msg.direct ? (msg.direct ? {} : { channel: msg.conversationId }) : undefined;
          const ahead = await deps.pendingTodos?.(todo.routine).catch(() => undefined);
          const held = await todoHeld(todo.routine, isOwner, msg.direct === true);
          if (held?.line === BLOCKED_IN_DM) void sendHeldDetails((await deps.routines?.load())?.filter((r) => r.name === todo.routine) ?? []);
          const runNow = isOwner && deps.queueTodoDispatch !== undefined && can(role, "runRoutines") && deps.routines?.sprouts !== undefined;
          const { id } = deps.todoProposals.add({
            todo, conversationId: msg.conversationId, proposedBy: msg.fromName, requesterId: msg.fromId, member: !isOwner,
            ...(report && deps.queueTodoDispatch ? { report } : {}), ...(held?.force ? { force: true as const } : {}),
          });
          await postConfirmCard({
            id, conversationId: msg.conversationId, kind: "todo", name: todo.routine, drop: () => deps.todoProposals.claim(id),
            card: deps.cards.todoProposalCard({
              proposalId: id, routine: todo.routine, text: todo.text, ...(held ? { held } : {}),
              ...(ahead !== undefined ? { ahead } : {}), ...(runNow && (!held || held.force) ? { runNow: true } : {}),
            }),
          }, fx, (activityId) => deps.todoProposals.setCardActivityId(id, activityId));
          return;
        }
        let proposal = result.proposedDelegate;
        if (!proposal) return;
        if (!(await permitted("delegate", "run tasks"))) return;
        // Backstop (#1253): converse() offered only this chat's projects and skills, never Scratch.
        const blocked = outOfScope(channelScope, proposal.projectPath, proposal.skillName);
        if (blocked) {
          await fx.reply(blocked);
          return;
        }
        // A follow-up to the granted task: continued at once, or the normal card with the reason —
        // and that card starts fresh, never silently on the earlier session.
        let fresh = false;
        if (proposal.continue) {
          const { continue: _c, ...plain } = proposal;
          const why = offered ? await continueTask(msg, plain, offered.grant, detected, skills, fx) : GRANT_MISMATCH_TEXT.none;
          if (why === undefined) return;
          await fx.post(why);
          proposal = plain;
          fresh = true;
        } else if (heldGrant && !offered && heldGrant.grant.actorId === msg.fromId) {
          // The speaker's own grant lapsed (30 idle minutes, /new): say why this one needs a card.
          const lapsed = matchGrant(heldGrant.grant, { surface: grantSurface, scopeKey: msg.conversationId, actorId: msg.fromId }, Date.now());
          if (!lapsed.ok) {
            await fx.post(GRANT_MISMATCH_TEXT[lapsed.reason]);
            fresh = true; // like any fallback card: never onto the lapsed session's thread pointer
          }
        }
        const choice = resolveCliModel(detected, { cli: proposal.cli, model: proposal.model }, modelMemory, deps.cliModels);
        if (!choice) {
          await fx.post(NO_CLI);
          return;
        }
        // Same rule as the live card: a skill the card can't show is dropped, never run unseen.
        const pickable = pickerSkills(skills, registry);
        if (proposal.skillName && !pickable.some((s) => s.name === proposal!.skillName)) {
          const { skillName: _s, ...rest } = proposal;
          proposal = rest;
        }
        const { id } = deps.proposals.add({
          proposal, conversationId: msg.conversationId, proposedBy: msg.fromName, proposedById: msg.fromId,
          ...(msg.channelName ? { channelName: msg.channelName } : {}),
          defaultCli: choice.cli, defaultModel: choice.model, ...(fresh ? { fresh: true as const } : {}),
          ...(msg.direct ? { direct: true as const } : msg.replyToId ? { replyToId: msg.replyToId } : {}),
        });
        const card = deps.cards.proposalCard({
          proposalId: id, skillName: proposal.skillName,
          projectPath: proposal.projectPath === deps.scratchPath ? "__none__" : proposal.projectPath,
          projects: projects.map((p) => ({ name: p.name, path: p.path })), scratch: !channelScope && deps.scratchPath !== undefined,
          instruction: proposal.instruction, clis: detected,
          skills: pickable.map((s) => ({ name: s.name, ...(s.browser ? { browser: true } : {}) })),
          models: availableModels(deps.cliModels, detected), defaultCli: choice.cli, defaultModel: choice.model,
        });
        await postConfirmCard({
          id, conversationId: msg.conversationId, kind: "delegate", ...(proposal.skillName ? { name: proposal.skillName } : {}),
          card, prompt: proposal.instruction, drop: () => deps.proposals.claim(id),
        }, fx, (activityId) => deps.proposals.setCardActivityId(id, activityId));
      } catch (err) {
        turnFailed = true;
        await fx.reply(`Something went wrong: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        if (turnId) deps.onActivity?.({ type: "turn", phase: "end", id: turnId, who: msg.fromName, where: msg.channelName, failed: turnFailed });
        await capture;
      }
    },

    async onCardAction(action: CardAction, fx: BotEffects): Promise<void> {
      const { beanAction, proposalId, projectPath, runId } = action.value;
      // When the tap arrived: a `/new` during the awaits before a confirmed run launches still counts.
      const resetsAtTap = resets.get(action.conversationId) ?? 0;
      // Checked before any claim(), so a refused tap leaves the card usable for someone who may.
      const role = deps.roles.roleOf({ fromId: action.fromId, fromAltId: action.fromAltId, scopeId: action.scopeId });
      const need = cardActionNeeds(beanAction);
      if (!atLeast(role, need)) {
        if (firstRefusal(`card:${action.fromId}:${proposalId ?? runId ?? projectPath ?? beanAction}`)) {
          await fx.post(cardTapRefusal(need, role, deps.roles));
        }
        return;
      }
      if (beanAction === "cancel-run") {
        // An admin cancels only runs started from this conversation; the owner, any run.
        const scope = role === "owner" ? undefined : action.conversationId;
        // A card from before runs were keyed by id has no runId; its run is long gone.
        if (!runId || !deps.runs.cancel(runId, scope, { id: action.fromId, name: action.fromName })) {
          await fx.post(runId && scope ? "That run wasn't started from this conversation, or it already finished." : "That run is no longer running.");
        }
        return;
      }
      if (beanAction === "save-note" || beanAction === "cancel-note") {
        await handleNoteAction(beanAction, proposalId, action.fromName, action.conversationId, fx);
        return;
      }
      if (beanAction === "archive-note" || beanAction === "cancel-archive-note") {
        await handleNoteArchiveAction(beanAction, proposalId, action.fromName, action.conversationId, fx);
        return;
      }
      if (beanAction === "restore-note") {
        // proposalId carries the note id here (the surfaces' generic id slot).
        await handleRestoreNote(proposalId, action.fromName, fx);
        return;
      }
      if (beanAction === "save-skill" || beanAction === "cancel-skill") {
        await handleSkillAction(beanAction, proposalId, action.fromName, action.conversationId, fx);
        return;
      }
      if (beanAction === "save-routine" || beanAction === "cancel-routine" || beanAction === "toggle-routine") {
        await handleRoutineAction(beanAction, proposalId, action, role, fx);
        return;
      }
      if (beanAction === "run-sprout" || beanAction === "cancel-sprout") {
        await handleSproutAction(beanAction, proposalId, action, fx);
        return;
      }
      if (beanAction === "confirm-signal" || beanAction === "cancel-signal" || beanAction === "confirm-group-pause" || beanAction === "cancel-group-pause") {
        await handleBoardAction(proposalId, beanAction.endsWith("-signal") ? "signal" : "group pause", beanAction.startsWith("confirm-"), action, fx);
        return;
      }
      if (beanAction === "send-confirm" || beanAction === "send-cancel" || beanAction === "send-pick") {
        await handleSendAction(beanAction, action, fx);
        return;
      }
      if (beanAction === "run-todo" || beanAction === "queue-todo" || beanAction === "cancel-todo") {
        await handleTodoAction(beanAction, proposalId, action, role === "owner", fx);
        return;
      }
      if (beanAction === "forget-memory") {
        // proposalId carries the memory id here (the surfaces' generic id slot).
        await handleForget(proposalId, action.fromName, action.fromId, role === "owner" ? undefined : action.fromId, fx);
        return;
      }
      if (beanAction === "share-memory") {
        // proposalId carries the memory id here (the surfaces' generic id slot).
        await handleShare(proposalId, action.fromName, role === "owner"
          ? [OWNER_SUBJECT, action.fromId, ...(action.fromAltId ? [action.fromAltId] : [])] : [action.fromId], fx);
        return;
      }
      if (beanAction === "cancel-reminder") {
        // proposalId carries the reminder id here (the surfaces' generic id slot).
        await handleCancelReminder(proposalId, action.fromName, action.fromId, action.conversationId, role === "owner" ? undefined : action.fromId, action.direct === true, fx);
        return;
      }
      if (beanAction === "resume-live") {
        // proposalId carries the CLI session id here (the surfaces' generic id slot).
        const refusal = await proposeResumeLive(action.conversationId, proposalId ?? "", action.fromName, fx);
        if (refusal) await fx.post(refusal);
        return;
      }
      if (beanAction === "start-live" || beanAction === "cancel-live") {
        if (!proposalId) return;
        // Same conversation binding as delegate cards below.
        const peek = deps.liveSessionProposals.get(proposalId);
        if (peek && peek.conversationId !== action.conversationId) {
          await fx.post("That proposal belongs to another conversation.");
          return;
        }
        const v = action.value;
        const submitted = beanAction === "start-live" ? v.instruction : undefined;
        if (!peek || confirmCards.state(proposalId) !== "open") return lateTap(proposalId, action.conversationId, "live session", fx, submitted);
        // Refused before the claim, so the card stays live for picking another skill or CLI.
        if (beanAction === "start-live") {
          const { refusal } = await liveSkill(liveCliOf(peek.proposal, v), liveSkillNameOf(peek.proposal, v));
          if (refusal) {
            await fx.post(refusal);
            return;
          }
          // Effective path: Teams submits it, Discord already wrote its select into the proposal.
          if (!peek.proposal.resume && !(await registeredProject(v.projectPath || peek.proposal.projectPath))) {
            await fx.post("That project isn't registered any more — pick another and press Start again.");
            return;
          }
        }
        const pending = deps.liveSessionProposals.claim(proposalId);
        if (!pending) return lateTap(proposalId, action.conversationId, "live session", fx, submitted);
        confirmCards.answer(proposalId);
        if (beanAction === "cancel-live") {
          recordCard(pending.conversationId, "live session", "cancelled");
          const projectName = await projectLabel(pending.proposal.projectPath, !!pending.proposal.resume);
          if (pending.cardActivityId !== undefined) {
            await fx.updateCard(pending.cardActivityId, deps.cards.liveSessionResultCard({ projectName, startedBy: action.fromName, outcome: "cancelled", ...shownPrompt(pending.proposal) }));
          }
          return;
        }
        // The proposal was only offered while live sessions were enabled, but it can sit
        // unclaimed for up to 10 minutes — re-check the gate here, the one place that
        // actually launches the permissions-bypassed process.
        if (!deps.liveSessionsEnabled()) {
          recordCard(pending.conversationId, "live session", "didn't start");
          const projectName = await projectLabel(pending.proposal.projectPath, !!pending.proposal.resume);
          if (pending.cardActivityId !== undefined) {
            await fx.updateCard(pending.cardActivityId, deps.cards.liveSessionResultCard({ projectName, startedBy: action.fromName, outcome: "cancelled", ...shownPrompt(pending.proposal) }));
          }
          await fx.post("Live sessions are disabled — this session wasn't started.");
          return;
        }
        // On-card selections. Teams merges its ChoiceSet/Input values into the Start submit;
        // Discord already applied them live via per-select updates, so its value omits these
        // (each guard is a no-op when the field is absent).
        // A resumed session's project is locked to its recorded row (startLiveSessionAction).
        if (v.projectPath && !pending.proposal.resume) pending.proposal.projectPath = v.projectPath;
        // Same lock for the CLI; an unknown value is ignored (Start re-checks detection).
        if (isLiveCli(v.cli) && !pending.proposal.resume) pending.proposal.cli = v.cli;
        const liveText = typeof v.instruction === "string" ? v.instruction.trim() : "";
        if (liveText) pending.proposal.instruction = liveText;
        if (v.model !== undefined) pending.proposal.model = v.model || undefined;
        pending.proposal.skillName = liveSkillNameOf(pending.proposal, v);
        if (v.steering === "open" || v.steering === "restricted") pending.proposal.steering = v.steering;
        await startLiveSessionAction(pending, action.fromName, action.fromId, fx,
          role === "owner" && action.place ? { altId: action.fromAltId, place: action.place, scopeId: action.scopeId } : undefined);
        return;
      }
      if (!proposalId) return;
      if (beanAction !== "cancel-proposal" && beanAction !== "confirm") return;
      // Bind the card to its conversation before claiming: a forged
      // submit from another conversation could otherwise launch (or inject text into) a
      // proposal whose run resumes this thread's agent session. Refused without consuming it.
      const peek = deps.proposals.peek(proposalId);
      if (peek && peek.conversationId !== action.conversationId) {
        await fx.post("That proposal belongs to another conversation.");
        return;
      }
      const submitted = beanAction === "confirm" ? action.value.instruction : undefined;
      if (!peek || confirmCards.state(proposalId) !== "open") return lateTap(proposalId, action.conversationId, "delegate", fx, submitted);
      // Edited instruction (Teams' Input.Text merges it into the Run submit). Client-supplied:
      // trim, blank keeps the proposal's text, over-cap is rejected before claim so the card
      // stays usable.
      const edited = typeof submitted === "string" ? submitted.trim() : "";
      if (edited.length > MAX_INSTRUCTION_CHARS) {
        await fx.post(`That prompt is too long (${edited.length} chars, max ${MAX_INSTRUCTION_CHARS}) — shorten it and press Run again.`);
        return;
      }
      // On-card project pick. Client-supplied (a forged Teams submit or Discord select value), so
      // only a registered project or `__none__` (this bot's own scratch workspace) is accepted;
      // refused before claim so the card stays usable. Absent = keep the proposal's project.
      const pickedProject = beanAction === "confirm" ? action.value.projectPath : undefined;
      let projectPick: string | undefined;
      if (pickedProject) {
        projectPick = pickedProject === "__none__"
          ? deps.scratchPath
          : (await deps.loadProjects()).find((pr) => pr.path === pickedProject)?.path;
        if (!projectPick) {
          await fx.post("That project isn't registered any more — pick another and press Run again.");
          return;
        }
      }
      // Channel scope (#1253): the tapper's, on the picks this Run would use (a forged project or skill
      // included), before the claim so a refused tap leaves the card usable. startRun re-checks.
      if (beanAction === "confirm") {
        const v = action.value.skillName;
        const skillPick = v === undefined ? peek.proposal.skillName : v === "__none__" ? undefined : v || undefined;
        const blocked = outOfScope(await scopeFor(role, action.scopeId), projectPick ?? peek.proposal.projectPath, skillPick);
        if (blocked) {
          await fx.post(blocked);
          return;
        }
      }
      const p = deps.proposals.claim(proposalId);
      if (!p) return lateTap(proposalId, action.conversationId, "delegate", fx, submitted);
      confirmCards.answer(proposalId);
      if (beanAction === "cancel-proposal") {
        recordCard(p.conversationId, "delegate", "cancelled", p.proposal.skillName);
        if (p.cardActivityId !== undefined) {
          const projectName = delegateProjectLabel(p.proposal.projectPath, await deps.loadProjects());
          await fx.updateCard(p.cardActivityId, deps.cards.finishedCard({
            projectName, instruction: p.proposal.instruction, startedBy: action.fromName, outcome: "cancelled",
          }));
        }
        return;
      }
      // On-card skill pick (same sentinel as the live-session card). Teams merges its
      // ChoiceSet value into the Run submit; Discord applies it from its per-message selections.
      if (edited && edited !== p.proposal.instruction) {
        p.instructionProposed = p.proposal.instruction;
        p.proposal = { ...p.proposal, instruction: edited };
      }
      if (projectPick) p.proposal = { ...p.proposal, projectPath: projectPick };
      const picked = action.value.skillName;
      if (picked !== undefined) p.proposal.skillName = picked === "__none__" ? undefined : (picked || undefined);
      const detected = deps.detectClis();
      const memory = await deps.loadModelMemory();
      const choice = resolveCliModel(
        detected,
        { cli: action.value.cli as CliName | undefined, model: action.value.model },
        memory,
        deps.cliModels,
      );
      if (!choice) {
        const cli = (action.value.cli as CliName | undefined) || p.defaultCli;
        deps.runs.recordRefused({ cli, projectPath: p.proposal.projectPath }, {
          instruction: p.proposal.instruction, conversationId: p.conversationId,
          audit: auditOf(p, { id: action.fromId, name: action.fromName }),
        });
        recordCard(p.conversationId, "delegate", "didn't start"); // the picked skill isn't resolved yet
        await fx.post(NO_CLI);
        if (p.cardActivityId !== undefined) {
          const projectName = delegateProjectLabel(p.proposal.projectPath, await deps.loadProjects());
          await fx.updateCard(p.cardActivityId, deps.cards.finishedCard({
            projectName, instruction: p.proposal.instruction, startedBy: action.fromName, outcome: "error",
          })).catch(logRunEffectError);
        }
        return;
      }
      // The requester (#1295), not the confirmer: an admin's tap still notifies who asked.
      const notified = { ...p, ...withNotify(notifyOf(p.direct, p.proposedById, p.proposedBy, p.replyToId)) };
      await startRun(notified, choice.cli, choice.model, action.fromName, fx, { actorId: action.fromId, resets: resetsAtTap }, undefined, {
        id: action.fromId, ...(action.fromAltId ? { altId: action.fromAltId } : {}),
        ...(action.scopeId ? { scopeId: action.scopeId } : {}), name: action.fromName,
      });
    },
  };
  return bot;
}
