import {
  converse, checkDocuments, documentMarker, isArchived, setSproutEnabledTool, OWNER_SUBJECT, saveScope, type RecallScope, scratchDir, makeGenerateImageTool, makeMemoryTools, memoryCategories, type ImageGenDeps,
  checkImageAttachments, compactHistory, gapMarkerLine, availableModels, planSproutRun, planSproutOnce, homeDestination, makeBackgroundWorkTool, makeSproutReadTools, listNotesTool, loadNotes, searchChatsTool, searchMemoriesTool, threadDispatches, type SproutRunBlock,
  type Project, type Skill, type ConverseDeps, type ConverseResult, type ChatRequest, type Persona, type HomeDms,
  type ActiveAgentSession, type SproutExtendResult, type SproutPauseRequest, type SproutPauseResult, type CliName, type Memory, type ActionTool, type AvailableModel, type Routine, type RoutineState, type CliModels, type SendCard,
  type ProposedRoutine, type RoutineAuthoring, type RoutineDraftCard, type CoordinationCards, type SproutRunFacts,
  DESKTOP_CHAT_MAX_BYTES, HOME_THREAD_ID, DEFAULT_PERSONA, type HomePost, type MindItem, type ScheduleEvent, type DesktopChat, type DesktopChatInput, type DesktopChatListing, type DesktopChatHit, type DispatchStatus,
  CHAT_GAP_MS, MAIN_CONVERSATION_ID, checkKeyedTurns, desktopTurnKey, boundMainLog, pauseReminderTool, type ChatTurn, ConversationStore, type KeyedTurn,
  mainSince, homeMainCursor, setHomeMainCursor, type MainSince, taskContextTail, quoteBlock, quoteWithReply, outboxErrorLine, recordBeanMessage, type OutboxMessage,
  savedReplyText, isLiveCli, LIVE_AGENT_NAMES, getBinding, bindingFor, setCursor, materializeBinding, removeBinding, unlinkBinding, reconnectBinding, adoptBinding, delegateRunProject, ConversationCatalog, type Binding, type BoundRef, type MirrorStatus, type LiveCli,
} from "@bean/core";
import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { readFile } from "node:fs/promises";
import type { ClientId, MountPushKind } from "./shell-ops.js";
import type { SyncedChatEvent } from "./bots.js";
import { cancelReminderTool, setReminderTool } from "./action-tools.js";

export interface ChatHandlerDeps {
  loadSkills: (projectDir: string, userDir: string) => Promise<Skill[]>;
  loadProjects: (file: string) => Promise<Project[]>;
  loadPersona: (userFile: string, projectFile: string) => Promise<Persona>;
  loadMemories: (file: string, subject?: string[] | null, scope?: RecallScope) => Promise<Memory[]>;
  /** The owner's subjects (core `ownerSubjectIds`): recall is shared + these (#1215) — never a
   * member's private row — and they read as about the user. Absent = `OWNER_SUBJECT` alone. */
  ownerSubjectIds?: () => Promise<string[]>;
  appendMemories: (file: string, additions: Memory[]) => Promise<void>;
  deleteMemories: (file: string, ids: string[]) => Promise<string[]>;
  converse: ConverseDeps["chat"];
  rankByMeaning?: ConverseDeps["rankByMeaning"];
  getModel: () => string;
  projectSkillsDir: string;
  skillsDir: string;
  projectsFile: string;
  personaFile: string;
  projectPersonaFile: string;
  dbFile: string;
  actions?: ActionTool[];
  delegateAvailable?: () => boolean;
  /** The enabled CLIs (#1508): the agents a plan step or a delegate card may name. Absent = claude only. */
  availableClis?: () => CliName[];
  /** Offer propose_live_session (the hand-off card) to this chat — per request, by sender + mount. */
  liveSessionAvailable?: (clientId: ClientId, mountId: string) => boolean;
  /** Offer propose_plan in this chat (#1454/#1455): a task chat, never Home. Absent = off. */
  planAvailable?: (mountId: string) => boolean;
  /** Whether this client saves notes and keeps a chat's note link (#1541): local windows, and a remote
   * shell that announced `noteLink`. Absent = local windows only. */
  noteLink?: (clientId: ClientId) => boolean;
  /** Config `webSearch`, read per chat request so a Settings toggle applies without restart. */
  webSearch?: () => boolean;
  /** Its scratch workspace hosts delegates that aren't about a project (main.ts creates it). */
  beanDirPath?: string;
  loadRoutines?: () => Promise<Routine[]>;
  /** A sprout's pending todos and whether its watch is seeded — enables propose_sprout_run. */
  sproutFacts?: (routine: Routine) => Promise<SproutRunFacts>;
  /** The run card names the owner DMs a Home post is copied to (#1069); absent = none. */
  homeDms?: () => Promise<HomeDms>;
  /** Enables background_work (#924): the sprouts' state file, the live run counts, and the chat
   * threads this chat (mount) dispatched from. */
  backgroundWork?: {
    stateFile: string;
    running: () => { name: string; runs: number }[] | undefined;
    threadsOf: (mountId: string) => string[];
  };
  /** Enables propose_sprout_run's set time (#1762) for a chat (Home, whose client shows such a card; else undefined):
   * the sprouts' runtime states, for the card's pending run and pause. Used on typed turns only. */
  sproutOnce?: (clientId: ClientId, mountId: string) => (() => Promise<Record<string, RoutineState>>) | undefined;
  /** A routine's pending todos: a todo card's "N ahead in queue" (#923). */
  todoAhead?: (routine: string) => number;
  /** Enables propose_send: matches the spoken destination and keeps the proposal for the Send tap
   * of the chat (mount key) that asked. */
  proposeSend?: (destination: string, body: string, owner: string) => SendCard;
  /** Enables propose_signal / propose_group_pause (#1673) for a chat whose client shows their cards (else
   * undefined). Never in a chat linked to a Discord thread: its replies are public there. */
  coordination?: (clientId: ClientId) => Pick<CoordinationCards, "propose"> | undefined;
  /** Enables propose_routine (#982) for a chat whose client can save it (else undefined): the
   * tool's names (`authoring`, from every sprout) and the card that keeps the draft for its Save. */
  routineDrafts?: (clientId: ClientId) => {
    authoring: (routines: Routine[]) => RoutineAuthoring;
    propose: (proposal: ProposedRoutine, owner: string) => Promise<RoutineDraftCard>;
  } | undefined;
  /** Enables the generate_image action tool. getModel (not a value): imageModel may live
   * behind runtime config someday; onStart drives the 🎨 working indicator of the chat (mount) that asked. */
  imageGen?: {
    generate: ImageGenDeps["generate"]; getModel: () => string; imagesDir: string; onStart?: (mountId?: string) => void;
    saveNoteImage?: ImageGenDeps["saveNoteImage"];
  };
  /** The main conversation's log (#997) when this chat (mount) is Home and the cutover is done; else
   * undefined and the turn runs on the shell's history as before. */
  mainLog?: (mountId: string | undefined) => ConversationStore | undefined;
  /** This chat (mount)'s Discord thread binding (#1576, the thread handlers' `logOf`), if bound: its turns
   * run on the thread's log with that channel's recall. */
  boundLog?: (mountId: string | undefined) => BoundLog | undefined;
  /** The active Seeds this chat (mount) sees (#1157): Home only, none when the dial is off. */
  seeds?: (mountId: string | undefined) => Promise<MindItem[]>;
  /** Pulse's tracked calendar events for this chat (mount) (#1420): Home only, undefined when the dial is off. */
  schedule?: (mountId: string | undefined) => Promise<ScheduleEvent[] | undefined>;
  /** plant_seed (#1172), resolve_seed (#1235), snooze_seed (#1654) and mute_event (#1420) for this chat (mount): Home only; offered on typed turns. */
  seedTools?: (mountId: string | undefined) => ActionTool[];
  /** Whether this chat (mount) is Home: pause_reminder (#1630) is offered there only, on typed turns; needs `remindersFile`. */
  isHome?: (mountId: string | undefined) => boolean;
  /** Enables cancel_reminder (#1233) over this file: typed turns only — never a loopback, skill prompt or routine step. */
  remindersFile?: string;
  /** Enables search_chats (#1629): the thread a chat (mount) is pinned to, which its search leaves out.
   * Offered on typed turns, never in a chat linked to a Discord thread (its replies are public there). */
  currentThread?: (mountId: string | undefined) => string | undefined;
  /** The save behind set_sprout_enabled (#1234) for this chat (mount): Home only (the host's
   * `routines.save`, in the scheduler's per-sprout lane); offered on typed turns, needs `loadRoutines`. */
  sproutSwitch?: (mountId: string | undefined) => {
    save: (r: Routine) => Promise<void>;
    /** A later end date (#1236): the host's `routines.extend`. */
    extend: (name: string, until: string) => Promise<SproutExtendResult>;
    /** A dated pause / skip / resume (#1565): the host's `routines.pause`. */
    pause: (name: string, req: SproutPauseRequest) => Promise<SproutPauseResult>;
  } | undefined;
  /** Mirrors a Home turn newly on the main log into every reachable owner DM (#1186): core
   * `sinkRecipients` (0 / absent = not reachable) and this core's own outbox. */
  mirror?: HomeMirror;
}

/** Core `sinkRecipients` (0 / absent = not reachable) and this core's own outbox (#1186). */
export interface HomeMirror {
  reach: () => Promise<{ discord?: number; teams?: number }>;
  enqueue: (msg: Omit<OutboxMessage, "id" | "createdAt">) => Promise<string>;
}

/** How a Home exchange reads in an owner DM (#1186): the owner's typed words quoted (images as a
 * placeholder), then Bean's reply. `quote` (#1306), the ↩️ block of what the turn replies to, heads it
 * — never alone. Undefined = nothing new to show. */
export function homeMirrorBody(
  said: string | undefined, reply: string | undefined, quote?: string, header: { emoji: string; label: string } = { emoji: "🖥", label: "You, at the desk" },
): string | undefined {
  const body = said !== undefined && reply ? quoteWithReply(header, said, reply)
    : said !== undefined ? quoteBlock(header, said)
      : reply || undefined;
  return body && quote ? `${quote}\n\n${body}` : body;
}

async function mirrorToDms(mirror: HomeMirror, body: string): Promise<void> {
  try {
    const reach = await mirror.reach();
    for (const transport of ["discord", "teams"] as const) {
      if (!reach[transport]) continue;
      // No `context`: the DM's history is the main log, which already holds this turn.
      try { await mirror.enqueue({ transport, body, mirror: true }); } catch (err) {
        console.error(`bean: Home mirror enqueue failed (${transport}):`, outboxErrorLine(err));
      }
    }
  } catch (err) {
    console.error("bean: Home mirror skipped:", outboxErrorLine(err));
  }
}

/** Appends a shell's keyed turns to a log (the main one, or a bound thread's, #1576); a key already there
 * appends nothing. Returns the key and `display` of each newly stored turn (#1187), in order — what the
 * owner's DMs mirror, exactly once. */
function appendDelta(log: ConversationStore, turns: readonly KeyedTurn[], id: string = MAIN_CONVERSATION_ID): Array<{ key: string; display: string }> {
  return turns.flatMap((t) => {
    // A `live:` key is a bound session's row the host appends itself (#1583): the same key, so a re-send adds nothing.
    const fresh = log.append(id, { role: t.role, content: t.content }, { surface: "desktop", turnKey: t.key.startsWith("live:") ? t.key : desktopTurnKey(t.key) });
    return fresh && t.display ? [{ key: t.key, display: t.display }] : [];
  });
}

async function mirrorAll(mirror: HomeMirror | undefined, bodies: readonly string[]): Promise<void> {
  if (mirror) for (const body of bodies) await mirrorToDms(mirror, body);
}

/** A bound desk exchange's header in its Discord thread (#1578): the desk echo's label, naming the owner. */
export const deskHeader = (ownerName: string): { emoji: string; label: string } => ({ emoji: "🖥", label: `${ownerName} · from the desk` });

/** Mirrors desk text newly on a bound thread's log into that thread (#1578): silent, tagged with the
 * binding generation (the bot drops it once that bind is over). No `context`: the log already holds it. */
async function mirrorToThread(mirror: HomeMirror | undefined, b: Binding, bodies: readonly string[]): Promise<void> {
  if (!mirror) return;
  for (const body of bodies) {
    try {
      await mirror.enqueue({ transport: "discord", channel: b.conversationId, mirror: true, bindingGeneration: b.generation, body });
    } catch (err) {
      console.error("bean: thread mirror enqueue failed:", outboxErrorLine(err));
    }
  }
}

/** The chat's live task grant as converse() is offered it (chat-sessions); the name is looked up here. */
export type OfferedSession = Omit<ActiveAgentSession, "projectName">;

/** The trailing note for a message also addressed to live agents (#1508): untrusted wire input, so
 * only distinct allowlisted CLIs (at most 4) count; none = no note. "Also addressed", never "delivered":
 * the agents' admission is decided after this turn starts. */
export function alsoAddressedNote(coRecipients: unknown): string | undefined {
  const clis = Array.isArray(coRecipients) ? [...new Set(coRecipients.filter(isLiveCli))].slice(0, 4) : [];
  if (clis.length === 0) return undefined;
  return `This message was also addressed to ${clis.map((c) => LIVE_AGENT_NAMES[c]).join(", ")} (who may reply ` +
    "separately); answer only your own part — don't propose the same task to them or summarize unasked.";
}

export function buildChatHandler(deps: ChatHandlerDeps) {
  // signal = the turn's Stop (registerIpc's per-mount controller); converse() then resolves `stopped`.
  return async (
    req: ChatRequest, clientId?: ClientId, mountId?: string, signal?: AbortSignal, active?: OfferedSession,
    /** Code-built guidance for this turn only (an automatic follow-up's, #1132): system text, never history. */
    turnNote?: string,
    /** Out: what this turn's tools now track, as Bean lines (`[reminder set for …]`, `[seed planted: …]`)
     * for the chat's memory episode, so it isn't re-saved as a plan (#1214). A refused call adds none. */
    tracked?: string[],
  ): Promise<ConverseResult> => {
    const arrived = new Date(); // the gap marker's time (#977): when the message came, not after compaction
    // The renderer's imageFileGuard is UX only; main re-checks before anything reaches OpenAI (#733).
    if (req.images !== undefined) checkImageAttachments(req.images);
    // Renderer input is untrusted: a spoofed (non-%PDF-), unreadable or oversize document fails the turn here.
    const documents = checkDocuments(req.documents);
    const ownerIds = (await deps.ownerSubjectIds?.()) ?? [OWNER_SUBJECT];
    // Resolved before recall (#1576): a bound chat's replies are public in its channel. Only the current
    // generation under the configured owner runs on the thread's log; else the turn runs `unbound`.
    const bound = deps.boundLog?.(mountId);
    const boundOk = bound !== undefined && !bound.ownerChanged && req.bindingGeneration === bound.binding.generation;
    // A generation with no active binding behind it (a `/new` tombstoned it) is stale too: the shell
    // still thinks it's public in the channel, so recall stays the channel's and the turn runs unbound.
    const channelSafe = bound !== undefined || req.bindingGeneration !== undefined;
    // Whether that binding is still the current one: re-read right before each (synchronous) log write,
    // since a Discord `/new` or an owner change can land during any await of this turn.
    const stillBound = (): boolean => {
      const now = deps.boundLog?.(mountId);
      return boundOk && !!now && !now.ownerChanged && now.binding.generation === bound?.binding.generation;
    };
    const [skills, projects, persona, memories, allRoutines] = await Promise.all([
      deps.loadSkills(deps.projectSkillsDir, deps.skillsDir),
      deps.loadProjects(deps.projectsFile),
      deps.loadPersona(deps.personaFile, deps.projectPersonaFile),
      // The owner's view, scoped in SQL like the owner's DM (#1215): shared + the owner's subjects,
      // every channel's captures, nothing expired. Members' private rows stay in Persona only.
      // A bound chat (stale or not) recalls like its channel: shared facts plus that channel's captures.
      channelSafe ? deps.loadMemories(deps.dbFile, null, bound?.scopeId ? { source: `discord:${bound.scopeId}` } : {})
        : deps.loadMemories(deps.dbFile, ownerIds, { allSources: true }),
      deps.loadRoutines?.() ?? Promise.resolve([] as Routine[]),
    ]);
    // Archived sprouts (#980) are out of the run catalog and the todo picker (a draft may still reuse a name).
    const routines = allRoutines.filter((r) => !isArchived(r, new Date()));
    // Both cards are confirmed in the chat (mount) that asked: no chat, no card.
    const drafts = clientId === undefined || mountId === undefined ? undefined : deps.routineDrafts?.(clientId);
    const enabled = skills.filter((s) => s.enabled !== false);
    const todoRoutines = routines.filter((r) => r.todoDriven).map((r) => r.name);
    // Per-request (not shared) so `paths` collects only this turn's generated files.
    const imageTool = deps.imageGen
      ? makeGenerateImageTool({
          generate: deps.imageGen.generate,
          model: deps.imageGen.getModel(),
          imagesDir: deps.imageGen.imagesDir,
          onStart: () => deps.imageGen?.onStart?.(mountId),
          saveNoteImage: deps.imageGen.saveNoteImage,
        })
      : undefined;
    // Direct remember/forget only on a turn the user typed — never on a delegate loopback or
    // a composed skill prompt, whose text isn't the user's own words (memory/extract.ts).
    const memoryTools = req.source === "typed" && req.incognito !== true
      ? makeMemoryTools({
          append: (m) => deps.appendMemories(deps.dbFile, m),
          forget: (ids) => deps.deleteMemories(deps.dbFile, ids),
          memories, projects, latestUserText: req.message,
          // The owner's private pool (#1215), like the owner's DM: "for everyone" shares it.
          ...(saveScope(req.message, true) === "private" ? { subjectId: OWNER_SUBJECT } : {}),
          dedupeSubjectIds: ownerIds,
          categorize: true, // the desktop is the owner's own machine (#648)
          isOwner: true,
          classifier: { chat: deps.converse, model: deps.getModel() },
        })
      : undefined;
    const work = deps.backgroundWork;
    // A chat linked to a Discord thread answers into that thread: no signal or wiring there.
    const view = channelSafe ? "admin" as const : "owner" as const;
    // The desktop is the owner's own machine: background_work shows everything (no viewer).
    const workTool = work
      ? makeBackgroundWorkTool({
          file: deps.dbFile, stateFile: work.stateFile, view, ...(deps.loadRoutines ? { routines: deps.loadRoutines } : {}), running: async () => work.running(),
          dispatches: () => (mountId === undefined ? [] : work.threadsOf(mountId).flatMap((t) => threadDispatches(deps.dbFile, t))),
        })
      : undefined;
    // The desktop is the owner's: read_sprout / read_skill / run_history over every sprout and skill.
    const readTools = work && deps.loadRoutines
      ? makeSproutReadTools({ routines: deps.loadRoutines, skills: async () => skills, stateFile: work.stateFile, dbFile: deps.dbFile, running: async () => work.running(), view })
      : [];
    // Like remember: only the owner's own typed words plant a seed — never a loopback or skill prompt.
    const seedTools = req.source === "typed" ? deps.seedTools?.(mountId) ?? [] : [];
    const cancelTool = req.source === "typed" && deps.remindersFile !== undefined ? cancelReminderTool(deps.remindersFile) : undefined;
    const pauseTool = req.source === "typed" && deps.remindersFile !== undefined && deps.isHome?.(mountId) ? pauseReminderTool(deps.remindersFile, (line) => tracked?.push(line)) : undefined;
    const { currentThread } = deps;
    const searchTool = req.source === "typed" && !channelSafe && currentThread
      ? searchChatsTool(deps.dbFile, () => currentThread(mountId)) : undefined;
    // Every note's title (#1659): the same rule as search_chats.
    const notesTool = req.source === "typed" && !channelSafe ? listNotesTool(() => loadNotes(deps.dbFile), projects) : undefined;
    // Every loaded fact (#1650): where the owner may forget one, but never in a chat linked to a thread.
    const memorySearch = memoryTools && !channelSafe
      ? searchMemoriesTool({ memories, projects, forgotten: memoryTools.forgotten, ownerIds }) : undefined;
    // A repeating reminder (#1357) only on a typed turn: the shared set_reminder refuses `repeat`.
    const setTool = req.source === "typed" && deps.remindersFile !== undefined ? setReminderTool(deps.remindersFile, true) : undefined;
    const sproutIo = req.source === "typed" && deps.loadRoutines ? deps.sproutSwitch?.(mountId) : undefined;
    const switchTool = sproutIo && deps.loadRoutines ? setSproutEnabledTool(allRoutines, { load: deps.loadRoutines, ...sproutIo }) : undefined;
    const track = (t: ActionTool): ActionTool => (!["set_reminder", "plant_seed", "resolve_seed", "snooze_seed", "mute_event", "cancel_reminder", "set_sprout_enabled"].includes(t.spec.name) ? t : {
      ...t,
      run: async (args, ctx) => {
        const out = await t.run(args, ctx);
        const { text, at } = (args ?? {}) as { text?: unknown; at?: unknown };
        if (t.spec.name === "set_reminder" && out.startsWith("reminder saved")) tracked?.push(`[reminder set for ${String(at)}: ${String(text)}]`);
        const series = /^repeating reminder saved: (.*), next /s.exec(out)?.[1];
        if (t.spec.name === "set_reminder" && series) tracked?.push(`[repeating reminder set, ${series}: ${String(text)}]`);
        const seed = /^(?:seed planted|existing seed reworded): (.*)/.exec(out)?.[1];
        if (t.spec.name === "plant_seed" && seed) tracked?.push(`[seed planted: ${seed}]`);
        const resolved = /^seed (done|dismissed): \[(.*?)\] /.exec(out);
        if (t.spec.name === "resolve_seed" && resolved) tracked?.push(`[seed ${resolved[1]}: ${resolved[2]}]`);
        const snoozed = /^seed (?:snoozed until|awake again).*/.exec(out)?.[0];
        if (t.spec.name === "snooze_seed" && snoozed) tracked?.push(`[${snoozed}]`);
        const muted = /^heads-up (?:muted|back on): .*/.exec(out)?.[0];
        if (t.spec.name === "mute_event" && muted) tracked?.push(`[${muted}]`);
        const cancelled = /^reminder cancelled: (.*)$/s.exec(out)?.[1];
        if (t.spec.name === "cancel_reminder" && cancelled) tracked?.push(`[reminder cancelled: ${cancelled}]`);
        const switched = /^(Paused|Resumed|Skipped) "([^"]*)"/.exec(out);
        if (t.spec.name === "set_sprout_enabled" && switched) tracked?.push(`[sprout ${switched[1]!.toLowerCase()}: ${switched[2]}]`);
        const extended = /^Extended "([^"]*)"/.exec(out)?.[1];
        if (t.spec.name === "set_sprout_enabled" && extended) tracked?.push(`[sprout extended: ${extended} → ${(args as { until?: string }).until}]`);
        return out;
      },
    });
    const actions = [...(deps.actions ?? []).map((t) => (setTool && t.spec.name === "set_reminder" ? setTool : t)).map(track), ...(imageTool ? [imageTool.tool] : []), ...(memoryTools?.tools ?? []), ...(workTool ? [workTool] : []), ...readTools, ...seedTools.map(track), ...(cancelTool ? [track(cancelTool)] : []), ...(pauseTool ? [pauseTool] : []), ...(switchTool ? [track(switchTool)] : []), ...(searchTool ? [searchTool] : []), ...(notesTool ? [notesTool] : []), ...(memorySearch ? [memorySearch] : [])];
    const home = deps.mainLog?.(mountId);
    // Home's main log or (#1576) a bound thread's: the same keyed flow under that conversation's id.
    // Home-only behavior (DM mirror, reply reactions) stays keyed on `home`.
    // Checked again here, after the loaders: no await between this and the delta append below.
    const boundLive = !home && stillBound();
    const log = home ?? (boundLive ? new ConversationStore(deps.dbFile) : undefined);
    const logId = home ? MAIN_CONVERSATION_ID : bound?.binding.conversationId ?? MAIN_CONVERSATION_ID;
    let history: ChatTurn[];
    let gapMarker: string | undefined;
    let newSummary: { text: string; covers: number } | undefined;
    // This turn's quote (#1306): kept out of the log until the turn's outcome is known (#1421), and its
    // display held for the exchange's mirror, never sent before converse().
    let quoteTurn: KeyedTurn | undefined;
    if (log) {
      // The main conversation (#997): the history is the log — its summary and turns — never the
      // shell's items. The gap is judged from the log's own times, before this turn's delta lands.
      const delta = checkKeyedTurns(req.delta);
      const last = log.lastTurnAt(logId);
      if (last !== undefined && arrived.getTime() - Date.parse(last) >= CHAT_GAP_MS) gapMarker = gapMarkerLine(arrived);
      const quoteKey = req.turnId !== undefined ? `${req.turnId}:quote` : undefined;
      quoteTurn = delta.find((t) => t.key === quoteKey);
      const shown = appendDelta(log, delta.filter((t) => t !== quoteTurn), logId);
      // A quote never mirrors alone: it heads its own exchange, and a re-sent one has none.
      const shownBodies = shown.filter((s) => !s.key.endsWith(":quote")).map((s) => s.display);
      if (home && req.incognito !== true) await mirrorAll(deps.mirror, shownBodies);
      else if (bound && req.incognito !== true) await mirrorToThread(deps.mirror, bound.binding, shownBodies);
      // The desktop budget (#975) on the log, before the model sees it (core boundMainLog).
      history = await boundMainLog(log, { chat: deps.converse, model: deps.getModel() }, signal, logId);
      // The model still reads this turn's quote, right before the message (unless a re-send already logged it).
      if (quoteTurn && !log.hasTurn(logId, desktopTurnKey(quoteTurn.key), quoteTurn.role)) {
        history = [...history, { role: quoteTurn.role, content: quoteTurn.content }];
      }
    } else {
      // Bounded here, on the core (a remote shell never holds the API key): the summary rides back
      // with the reply and the shell keeps it as a hidden item (#975).
      const compacted = await compactHistory(req.history, req.summary, { chat: deps.converse, model: deps.getModel() }, signal);
      history = compacted.history;
      newSummary = compacted.summary;
      // The shell says a long gap came before this message (#977); the time is the core's, which a
      // remote shell can't know. It rides back so the shell keeps it on the turn, frozen.
      if (req.gap === true) gapMarker = gapMarkerLine(arrived);
    }
    // A mixed `@bean` fan-out (#1508): the agents this message also went to, as fixed trailing system
    // text — `req.message` stays the user's own words for memory, recall and the Home mirror.
    const alsoAddressed = alsoAddressedNote(req.coRecipients);
    const roleNote = [turnNote, alsoAddressed].filter(Boolean).join("\n\n");
    // An unreadable list never fails the turn: it just has none.
    let seeds: MindItem[] = [];
    try { seeds = (await deps.seeds?.(mountId)) ?? []; } catch { /* none this turn */ }
    let schedule: ScheduleEvent[] | undefined;
    try { schedule = await deps.schedule?.(mountId); } catch { /* none this turn */ }
    const coordination = clientId !== undefined && mountId !== undefined && !channelSafe ? deps.coordination?.(clientId) : undefined;
    const sproutStates = req.source === "typed" && clientId !== undefined && mountId !== undefined && !channelSafe ? deps.sproutOnce?.(clientId, mountId) : undefined;
    const result = await converse({
      cacheKey: "converse-desktop",
      history,
      seeds,
      ...(schedule ? { schedule } : {}),
      latestUserText: req.message,
      gapMarker,
      latestUserImages: req.images,
      documents,
      // A skill turn IS the run: offering propose_run again makes the model re-propose it forever.
      skills: req.source === "skill" ? enabled.filter((s) => s.target !== "chat") : enabled,
      projects,
      persona,
      memories,
      ownerIds,
      pinOwnerMemories: !channelSafe, // the desktop is the owner's own machine (#650) — not a channel-bound chat (#1576)
      ...(memoryTools ? { memoryCategories: memoryCategories(memories) } : {}),
      deps: { chat: deps.converse, model: deps.getModel(), rankByMeaning: deps.rankByMeaning, ...(req.effort ? { effort: req.effort } : {}) },
      droppedUrl: req.droppedUrl,
      actions,
      linkedNote: req.linkedNote,
      // Update a note Bean read this turn (#1428): a client that saves notes and keeps the link (#1541).
      noteUpdateAvailable: clientId === undefined || (deps.noteLink?.(clientId) ?? clientId >= 0),
      delegateAvailable: deps.delegateAvailable?.() ?? false,
      availableClis: deps.availableClis?.() ?? [],
      scratchPath: deps.beanDirPath ? scratchDir(deps.beanDirPath) : undefined,
      liveSessionAvailable: clientId !== undefined && mountId !== undefined && (deps.liveSessionAvailable?.(clientId, mountId) ?? false),
      planAvailable: mountId !== undefined && (deps.planAvailable?.(mountId) ?? false),
      liveSessionHost: "desktop",
      todoRoutines,
      sproutCatalog: deps.sproutFacts ? routines.map((r) => ({ name: r.name, description: r.description, takesTask: r.todoDriven })) : [],
      sproutOnceAvailable: sproutStates !== undefined,
      webSearch: deps.webSearch?.() ?? false,
      sendAvailable: deps.proposeSend !== undefined && mountId !== undefined,
      coordinationAvailable: coordination !== undefined,
      ...(drafts ? { routineAuthoring: drafts.authoring(allRoutines) } : {}),
      ...(active ? { activeSession: {
        ...active, projectName: projects.find((p) => p.path === active.projectPath)?.name ?? (basename(active.projectPath) || "scratch"),
      } } : {}),
      ...(roleNote ? { roleNote } : {}),
      signal,
    });
    if (newSummary) result.summary = newSummary;
    if (gapMarker) result.gapMarker = gapMarker;
    if (channelSafe && !boundLive) result.unbound = true;
    if (result.proposedSend && deps.proposeSend && mountId !== undefined) {
      result.sendCard = deps.proposeSend(result.proposedSend.destination, result.proposedSend.text, mountId);
      delete result.proposedSend;
    }
    if (result.proposedCoordination && coordination && mountId !== undefined) {
      const out = await coordination.propose(result.proposedCoordination, mountId);
      if ("card" in out) result.coordinationCard = out.card;
      else result.reply = out.problem;
      delete result.proposedCoordination;
    }
    if (result.proposedRoutine && drafts && mountId !== undefined) {
      result.routineDraft = await drafts.propose(result.proposedRoutine, mountId);
      delete result.proposedRoutine;
    }
    if (result.proposedSproutRun && deps.sproutFacts) await planSproutCard(result, routines, deps.sproutFacts, homeDestination(persona.name, await deps.homeDms?.()), sproutStates);
    if (result.proposedTodo && deps.todoAhead) {
      try { result.proposedTodo = { ...result.proposedTodo, ahead: deps.todoAhead(result.proposedTodo.routine) }; } catch { /* the card just omits it */ }
      const target = routines.find((r) => r.name === result.proposedTodo!.routine);
      const held = target && (await deps.sproutFacts?.(target))?.held;
      if (held) result.proposedTodo.held = held;
    }
    if (imageTool && imageTool.paths.length > 0) {
      result.generatedImages = await Promise.all(imageTool.paths.map(async (path) => ({
        path,
        dataUrl: `data:image/png;base64,${(await readFile(path)).toString("base64")}`,
      })));
    }
    if (memoryTools && memoryTools.remembered.length > 0) result.remembered = memoryTools.remembered;
    if (memoryTools && memoryTools.forgotten.length > 0) result.forgotten = memoryTools.forgotten;
    // A failed Home turn stays out of the log and the DMs (#1421): a clean failure leaves no trace (a
    // retry logs the question once); one that already ran an action tool keeps the user line, the
    // side effect's cause — never the error reply.
    const failed = result.error !== undefined && !result.stopped;
    // Re-checked last, after every await of the turn (model call, cards, images): a `/new` or an owner
    // change meanwhile means this exchange belongs to the old thread — never logged into the reset one.
    const lost = boundLive && !stillBound();
    if (lost) result.unbound = true;
    if (log && !lost && !(failed && !result.actionsRan)) {
      // This turn and its reply join the log, keyed by the shell's turn id: the shell's own copy of
      // the user turn (a later delta, a save) then appends nothing. The next turn bounds the log.
      const quoteShown = quoteTurn ? appendDelta(log, [quoteTurn], logId)[0]?.display : undefined;
      const key = req.turnId ?? randomUUID();
      const said = [
        gapMarker ? `${gapMarker}\n${req.message}` : req.message,
        ...(req.images?.length ? ["[image attached]"] : []),
        ...documents.map((d) => documentMarker(d.filename)),
      ].join("\n");
      const userNew = log.append(logId, { role: "user", content: said }, { surface: "desktop", turnKey: desktopTurnKey(key) });
      const replyKey = desktopTurnKey(`${key}:reply`);
      const replyNew = !failed && result.reply.trim() !== ""
        && log.append(logId, { role: "assistant", content: result.reply }, { surface: "desktop", turnKey: replyKey });
      // Bound now (#1286), so 👍❤️👎 on it still apply after compaction folds the turn away.
      if (replyNew && home) {
        try { recordBeanMessage(deps.dbFile, "desktop", [replyKey], { kind: "reply" }); } catch (err) {
          console.error("bean: Home reply binding failed:", outboxErrorLine(err));
        }
      }
      // Newly stored = exactly once (a re-sent turn key stores nothing). Raw text, not the log's (no gap marker).
      const typed = userNew && req.source === "typed"
        ? [req.message, ...(req.images?.length ? ["🖼 image (on your Mac)"] : [])].filter((l) => l.trim()).join("\n")
        : undefined;
      // A failed or stopped turn's exchange goes without its quote (#1306).
      const quote = result.error || result.stopped ? undefined : quoteShown;
      if (deps.mirror && req.incognito !== true) {
        // Home → the owner's DMs; a bound chat (#1578) → its thread, under the desk echo's header.
        const body = homeMirrorBody(typed, replyNew ? result.reply : undefined, quote, home ? undefined : bound && deskHeader(bound.ref.ownerName));
        if (body && home) await mirrorToDms(deps.mirror, body);
        else if (body && bound) await mirrorToThread(deps.mirror, bound.binding, [body]);
      }
    }
    return result;
  };
}

const SPROUT_BLOCKED: Record<SproutRunBlock, (name: string) => string> = {
  off: (name) => `${name} is off — turn it on in Sprouts.`,
  review: (name) => `${name} needs its first review in Bean's Sprouts panel.`,
  empty: (name) => `${name}'s queue is empty — queue a todo first.`,
};

/** Whether a chat may set a sprout run for a time (#1762): Home, in a local window or a remote shell that shows
 * such a card as one (an older shell would show it as a plain Run). */
export const canRunSproutOnce = (
  attachments: { isClient: (c: ClientId) => boolean; hasFeature: (c: ClientId, f: "sproutRunOnce") => boolean }, clientId: ClientId, thread: string | undefined,
): boolean => thread === HOME_THREAD_ID && (!attachments.isClient(clientId) || attachments.hasFeature(clientId, "sproutRunOnce"));

/** Freezes the run-vs-check decision onto the card, or swaps the card for a fixed reply. */
async function planSproutCard(
  result: ConverseResult, routines: Routine[], facts: NonNullable<ChatHandlerDeps["sproutFacts"]>, home: string,
  states?: () => Promise<Record<string, RoutineState>>,
): Promise<void> {
  const { routine: name, at } = result.proposedSproutRun!;
  delete result.proposedSproutRun;
  const routine = routines.find((r) => r.name === name);
  if (!routine) return; // converse already refused names outside the catalog
  const { pending, seeded, held } = await facts(routine);
  const out = at !== undefined ? planSproutOnce(routine, at, home, new Date(), (await states?.())?.[name], held)
    : planSproutRun(routine, pending, seeded, home, held);
  if ("plan" in out) result.sproutRun = out.plan;
  else if ("problem" in out) result.reply = out.problem;
  else result.reply = SPROUT_BLOCKED[out.blocked](name);
}

export interface ModelsHandlerDeps {
  getAvailableClis: () => CliName[];
  getCliModels: () => CliModels[];
  /** Re-read clis.json before answering (watchCliModels' reload). */
  reload?: () => Promise<void>;
}

export function buildModelsHandler(deps: ModelsHandlerDeps) {
  return async (): Promise<AvailableModel[]> => {
    await deps.reload?.(); // the picker asks on window focus: re-read clis.json, don't wait out the poll
    return availableModels(deps.getCliModels(), deps.getAvailableClis());
  };
}

export interface ModelMemoryHandlerDeps {
  loadModelMemory: (file: string) => Promise<Record<string, string>>;
  saveModelMemory: (file: string, memory: Record<string, string>) => Promise<void>;
  modelMemoryFile: string;
}

export function buildModelMemoryHandlers(deps: ModelMemoryHandlerDeps) {
  // Sets queue on one chain: concurrent load-mutate-saves would otherwise drop each other's keys.
  let writes: Promise<void> = Promise.resolve();
  return {
    get: async (skillName: string): Promise<string | undefined> =>
      (await deps.loadModelMemory(deps.modelMemoryFile))[skillName],
    set: (skillName: string, modelId: string): Promise<void> => {
      const next = writes.then(async () => {
        const memory = await deps.loadModelMemory(deps.modelMemoryFile);
        memory[skillName] = modelId;
        await deps.saveModelMemory(deps.modelMemoryFile, memory);
      });
      writes = next.catch(() => {}); // one failed write mustn't wedge the rest
      return next;
    },
  };
}

/** A chat window's transcript save. `items` are the renderer's normalized ChatItems — opaque here. */
export interface ChatThreadSaveRequest {
  id: string; title: string; items: unknown[]; noteSlug?: string;
  /** Home on the main log (#997): the turns new since the shell's last ack — card outcomes and live
   * finals flush with the save, not only with the next model turn. */
  turns?: KeyedTurn[];
  /** Home on the main log (#1000): the pull cursor of the owner-DM rows this save holds. */
  mainCursor?: number;
  /** A bound chat (#1576): the binding generation the shell holds, and the pull cursor of the thread
   * rows this save holds. Stale or missing = the items save, `turns` and the cursor are dropped (`unbound`). */
  bindingGeneration?: string;
  bindingCursor?: number;
  /** False: nothing conversational changed (an End/Stop row, a card settling) — the thread keeps its
   * sidebar spot. Absent = true. */
  touch?: boolean;
  /** Kept in memory with the chat, for a device that takes it over. */
  resume?: ChatResume;
}
/** What a chat's device has that its saved transcript drops. */
export interface ChatResume {
  /** The last push (`n`) the saved items hold, but for `except`: ones the page couldn't place yet. */
  upTo: number;
  except?: number[];
  /** Items the save made inert, as they are: a waiting card, a running task, a streaming reply. */
  items: unknown[];
  /** Who the composer talks to, and the chat's open agent sessions. */
  mode: string;
  lives: unknown[];
}
/** A push that changes the transcript; its payload's `n` counts them per chat. */
export interface MissedPush { kind: MountPushKind; payload: unknown }
/** A Bean turn's end, pushed too: the answer to `chat` is lost with a connection. Images as paths only. */
export interface ReplyPush { mountId: string; turnId: string; n?: number; result?: ConverseResult; failed?: string }
/** `unbound` (#1576): the save held a stale or missing binding generation — the items saved, the turns
 * and the cursor didn't. Never a refusal. */
export interface ChatThreadAck {
  id: string; title: string; updatedAt: string; home?: true; unbound?: true;
  /** The Discord thread this chat is linked to now (#1580), as the listing's `linkedTo`; absent = none. */
  linkedTo?: string;
  /** The listing's `work`: it has a work in the Dashboard (#1792). */
  work?: true;
}

/** Where a chat's Discord thread delivery stands (#1576): `owner-changed` = the configured owner no
 * longer owns the thread, so every bound op behaves as unbound (read-only). */
export type BoundDelivery = { state: "ok" | "offline" | "unreachable" | "owner-changed"; waiting?: number };
/** A bound chat as `chatThreadGet` shows it (#1576). */
export interface BoundView {
  surface: "discord"; conversationId: string; title: string; generation: string; cursor: number; delivery: BoundDelivery;
  /** #1588: the project the thread's catalogued live session ran in (`delegate_runs`) — the chat's terminal
   * opens there, and the project gate accepts it though projects.json may not list it. */
  project?: string;
}
/** Which log a chat (mount) runs on (#1576): Home's main log, a bound thread's, or none (the shell's
 * history). `ownerChanged` = the catalog or binding owner isn't the configured one: unbound, read-only. */
export type ChatLog =
  | { kind: "home" }
  | { kind: "bound"; binding: Binding; ref: BoundRef; title: string; scopeId?: string; ownerChanged?: true }
  | undefined;
export type BoundLog = Extract<ChatLog, { kind: "bound" }>;
/** What a chat restores: a saved thread, or `missing` when the picked one is gone (deleted or
 * pruned) — the chat opens empty with a status row. */
export type PendingChatThread = {
  id: string; title: string; items: unknown[]; noteSlug: string | null; sprouts?: SproutOutcome[];
  /** Just taken over from another device: what it had on top of the saved transcript, and the pushes it never saved. */
  resume?: ChatResume;
  missed?: MissedPush[];
  /** Home (#960): its pending posts, handed to this chat to append and drain with its next save.
   * `log` (#997): Home's model history is the main log — the shell sends deltas, not history.
   * `cursor` (#1000): where its owner-DM pull left off (0 = never pulled). */
  home?: { posts: HomePost[]; log?: true; cursor?: number };
  /** A desk chat bound to a Discord thread (#1576). */
  binding?: BoundView;
  /** Its binding ended while it was closed (#1580): what the thread left it, read once. */
  unbound?: BindingEnd;
  /** An older plain Continue left it read-only (#1581) and its thread can take it back: Reconnect here. */
  reconnectable?: true;
  /** Adopted from an owner's Discord live thread just now (#1588): the thread's last session (the desk's
   * Continue live resumes it); its project rides `binding.project`. */
  adopted?: { session?: { agent: LiveCli; sessionId: string } };
} | { missing: true };

/** An ended binding, materialized for the desk (#1580): `summary` = the thread's latest summary and tail as
 * one summary text ("" = nothing), `reason` = how it ended, `title` = the thread's. Handed out once. */
export interface BindingEnd { summary: string; reason: "reset" | "unlinked"; title: string }
/** Unlink's answer (#1580): the materialized context, or why it wasn't unlinked (a stale generation). */
export type UnbindReply = BindingEnd | { failed: string };
/** Reconnect here's answer (#1581): the new binding, or why not. `session` (#1589): an agent-mode Continue's
 * thread's catalogued session — the desk's Continue live resumes it (handed over first while the bot runs it). */
export type ReconnectReply = { linked: BoundView; session?: { agent: LiveCli; sessionId: string } } | { failed: string };

/** A sprout run a desktop chat started (#921), as its card learns it: `status` absent = still
 * running; `text` = the finish line + the run's brief, fenced as data (dispatchContext) — the
 * result turn the chat loops back. Pushed (`sprout` mount push, with `mountId`) when the run's
 * dispatch is delivered, and listed with a restored thread (`sprouts`) for the cards it holds. */
export interface SproutOutcome extends SproutWork { jobId: string; status?: DispatchStatus; text?: string }
/** `open` = the work the run did, or the run when that is several; `asks` = one waits on something the run asked (#1795).
 * Absent = no run to open, or the core is older. */
export interface SproutWork { open?: { work: string } | { run: { runId: string } }; asks?: true }
export type SproutEvent = SproutWork & Required<Pick<SproutOutcome, "jobId" | "status" | "text">> & { mountId: string };
/** A run's admission, pushed the same way before its end (no `status`): a remote shell whose start
 * reply a dropped link lost learns the run's job id from it (#922). The chat ignores it. */
export interface SproutStarted { mountId: string; jobId: string; name: string }
export type SproutPush = SproutEvent | SproutStarted;

export interface ChatThreadHandlerDeps {
  saveDesktopChat: (file: string, chat: DesktopChatInput, now?: Date, touch?: boolean) => { title: string; updatedAt: string };
  getDesktopChat: (file: string, id: string) => DesktopChat | undefined;
  /** `forget` = the chat went off the record: its work goes too (#1792). */
  deleteDesktopChat: (file: string, id: string, forget?: boolean) => void;
  starDesktopChat: (file: string, id: string, starred: boolean) => string | undefined;
  renameDesktopChat: (file: string, id: string, title: string) => string | undefined;
  groupDesktopChats: (file: string, ids: string[], name: string | null) => string[];
  renameDesktopChatGroup: (file: string, from: string, to: string) => string[];
  listDesktopChats: (file: string) => DesktopChatListing[];
  /** Sidebar message search (#1352); absent = no message hits (title search only). */
  searchDesktopChats?: (file: string, query: string) => DesktopChatHit[];
  /** Home posts (#960); absent = Home opens with no posts and a save drains nothing. */
  listPendingHomePosts?: (file: string) => HomePost[];
  saveDesktopChatDraining?: (file: string, chat: DesktopChatInput, drained: readonly string[], now?: Date, opts?: { mainLog?: boolean }) => { title: string; updatedAt: string };
  /** The main conversation's log once the cutover is done (#997); undefined before it. */
  mainLog?: () => ConversationStore | undefined;
  /** A save drained Home posts (#961): the host recounts its bubble. */
  onDrained?: () => void;
  /** This chat (mount) was saved. */
  onSaved?: (key: string) => void;
  /** Whether this thread has a work in the Dashboard (#1792). */
  hasWork?: (id: string) => boolean;
  /** Mirrors a saved card outcome / live final newly on the main log into the owner DMs (#1187). */
  mirror?: HomeMirror;
  /** The persona's name: the main conversation's title (#1001) and the cutover's status line (#1000). */
  personaName?: () => string;
  /** The configured Discord owner (#1576), re-read on every bound op; undefined = none, so a bound chat
   * reports `owner-changed`. Absent = bindings aren't wired: no chat is bound. */
  discordOwner?: () => { ownerId: string; ownerName: string } | undefined;
  /** The Discord bot's reach for a bound thread (#1581): `offline` = not running, `waiting` = its mirrors
   * still queued in the outbox. Absent = always reachable. */
  discordDelivery?: (conversationId: string) => { offline: boolean; waiting: number };
  now?: () => Date;
  dbFile: string;
}

/** Home's owner-DM pull (#1000): the core read, plus — on the first pull with history to mention (core
 * `cutoverAt`) — the cutover's status line; the shell shows it once (by its text). */
export interface MainPull extends Omit<MainSince, "cutoverAt"> { cutover?: string }

/** A bound chat's thread pull (#1576): `generation` = the one asked about; `unbound` = it's stale, or the
 * chat isn't bound (any more) — no rows. `delivery` (#1581) = where its mirrors stand now; `owner-changed`
 * comes with no rows (the chat is read-only until it unlinks). */
export type BoundPull = MainPull & { generation: string; hasMore?: boolean; reset?: true; unbound?: true | BindingEnd; delivery?: BoundDelivery };

export const cutoverLine = (name: string): string =>
  `Your Discord and Teams DMs are now part of this conversation — ${name} remembers them.`;

/** A saved `post` item the shell's restore keeps (chat-thread.ts normalizeItem — keep in step): only
 * such an item may drain its post, so a drained post always comes back with the transcript. */
function postShape(it: unknown): { postId: string } | undefined {
  const p = it as { kind?: unknown; id?: unknown; postId?: unknown; sprout?: unknown; at?: unknown; text?: unknown; postKind?: unknown } | null;
  // `postKind` (#1157): optional; "pulse" = Bean's own check-in, "reminder" = a fired reminder (#1344). The drain's main-log role comes from
  // the stored row, never from this item.
  return typeof p === "object" && p !== null && p.kind === "post" && typeof p.id === "string" && typeof p.postId === "string"
    && typeof p.sprout === "string" && typeof p.at === "string" && typeof p.text === "string"
    && (p.postKind === undefined || p.postKind === "sprout" || p.postKind === "pulse" || p.postKind === "reminder") ? { postId: p.postId } : undefined;
}

/** `chatThreadGet`'s name for today's Home thread (#960) — the shell can't know the core-local date. */
export const HOME_TARGET = "home";

export const THREAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Chat sessions ("mounts") inside chat windows. A mount id is a renderer-made UUID attached to
 * exactly one client (push.ts); every per-chat request names it, and main keys that chat's thread
 * pin, incognito latch, memory state and delegate tasks by it — so one window can hold several chats. */
export function buildChatMounts() {
  const mounts = new Map<string, ClientId>(); // mount id → the client it's attached to
  // ponytail: one UUID per chat mount per app run; kept so a released id can't be re-attached, and
  // so a late push for it (a memory receipt, a cancelled task) still reaches the window that held it.
  const released = new Map<string, ClientId>();
  return {
    /** False = refused: not a UUID, already attached, or released. */
    attach: (clientId: ClientId, id: unknown): boolean => {
      if (typeof id !== "string" || !THREAD_ID.test(id) || mounts.has(id) || released.has(id)) return false;
      mounts.set(id, clientId);
      return true;
    },
    /** The state key for a request — throws unless `id` is a mount attached to this client. */
    key: (clientId: ClientId, id: unknown): string => {
      if (typeof id !== "string" || mounts.get(id) !== clientId) throw new Error("unknown chat session");
      return id;
    },
    /** True = it was this client's mount (the caller then drops that chat's state). */
    release: (clientId: ClientId, id: unknown): boolean => {
      if (typeof id !== "string" || mounts.get(id) !== clientId) return false;
      mounts.delete(id);
      released.set(id, clientId);
      return true;
    },
    ofClient: (clientId: ClientId): string[] => [...mounts].flatMap(([id, c]) => (c === clientId ? [id] : [])),
    /** The client a mount is attached to now (never a released one). */
    holder: (id: string): ClientId | undefined => mounts.get(id),
    /** Where a mount-tagged push goes: the client holding the mount, or the one that last held it. */
    clientOf: (id: string): ClientId | undefined => mounts.get(id) ?? released.get(id),
  };
}

/** Where a bot's synced-chat event goes. The main log (#1000) is not a sidebar row: only a text-free
 * `main` ping to the chat holding Home on it. Any other conversation is a sidebar event, and (#1576) a
 * `saved` one for a Discord thread also pings every open chat bound to it, which pulls its rows. */
export function routeSynced(
  e: SyncedChatEvent,
  threads: Pick<ReturnType<typeof buildChatThreadHandlers>, "holderOf" | "isMain" | "mountsBoundTo">,
  out: { sidebar: (e: SyncedChatEvent) => void; ping: (mountKey: string) => void },
): void {
  if (e.conversationId !== MAIN_CONVERSATION_ID) {
    out.sidebar(e);
    if (e.saved && e.surface === "discord" && e.conversationId) for (const k of threads.mountsBoundTo(e.conversationId)) out.ping(k);
    return;
  }
  const home = threads.holderOf(HOME_THREAD_ID);
  if (home !== undefined && threads.isMain(home)) out.ping(home);
}

/** Desktop chat history (see .memory/project-desktop-chat-history.md). Per chat (mount key): the
 * one thread it writes — pinned by its first save or its restore, and never held by two chats —
 * and the sticky unsavable latch, set on incognito toggle-on *before* the row is deleted and
 * re-checked on every write, the final close write included. Toggling incognito off never clears it. */
export function buildChatThreadHandlers(deps: ChatThreadHandlerDeps) {
  const threads = new Map<string, string>(); // mount key → thread id; dropped at release
  const unsavable = new Set<string>();
  // Per chat: the Home posts handed to it with Home — the only ids its saves may drain.
  const handed = new Map<string, { thread: string; ids: Set<string> }>();
  const now = (): Date => deps.now?.() ?? new Date();
  const isHome = (id: string): boolean => id === HOME_THREAD_ID;
  // The main conversation is named after the persona (#1001), whatever title it was stored under.
  const mainTitle = (): string => {
    try { return deps.personaName?.() || DEFAULT_PERSONA.name; } catch { return DEFAULT_PERSONA.name; }
  };
  const holder = (id: string): string | undefined => [...threads].find(([, t]) => t === id)?.[0];
  // Mount key → the conversation its pinned chat is bound to (#1576): where a bot's `saved` ping goes.
  const boundMounts = new Map<string, string>();
  let store: ConversationStore | undefined;
  const boundStore = (): ConversationStore => (store ??= new ConversationStore(deps.dbFile));
  /** A binding's catalog row and the configured owner; `ok` = both, and the binding, name the same owner. */
  const ownership = (binding: Binding) => {
    const row = new ConversationCatalog(deps.dbFile, binding.surface).get(binding.conversationId);
    let owner: { ownerId: string; ownerName: string } | undefined;
    try { owner = deps.discordOwner?.(); } catch { owner = undefined; }
    return { row, owner, ok: owner !== undefined && row?.ownerId === owner.ownerId && binding.ownerId === owner.ownerId };
  };
  /** A thread's active binding, its owner re-checked against the catalog and the configured owner. */
  const boundOf = (id: string): BoundLog | undefined => {
    if (!deps.discordOwner) return undefined;
    const binding = getBinding(deps.dbFile, id);
    if (!binding || binding.ended) return undefined;
    const { row, owner, ok } = ownership(binding);
    return {
      kind: "bound", binding, title: row?.title ?? "",
      ref: { conversationId: binding.conversationId, ownerName: owner?.ownerName ?? "the owner", ...(row?.liveCli ? { liveCli: row.liveCli } : {}) },
      ...(row?.scopeId ? { scopeId: row.scopeId } : {}),
      ...(ok ? {} : { ownerChanged: true as const }),
    };
  };
  /** Pins a chat to a thread and indexes its binding. */
  const pin = (key: string, id: string): void => {
    threads.set(key, id);
    const b = isHome(id) || !deps.discordOwner ? undefined : getBinding(deps.dbFile, id);
    if (b && !b.ended) boundMounts.set(key, b.conversationId);
    else boundMounts.delete(key);
  };
  /** This chat's ended binding (a tombstone, of `generation` when given), materialized and removed —
   * so it's handed out once (removeBinding is generation-checked: a racing claim gets undefined). Only
   * under the owner it was bound for, as every bound read: after an owner change nothing is read and the
   * tombstone stays (the desk goes on unbound, without the thread's context). */
  const claimEnded = (id: string, generation?: string): BindingEnd | undefined => {
    if (!deps.discordOwner) return undefined; // bindings aren't wired: no chat is bound
    const b = getBinding(deps.dbFile, id);
    if (!b?.ended || (generation !== undefined && b.generation !== generation)) return undefined;
    const { row, ok } = ownership(b);
    if (!ok) return undefined;
    const summary = materializeBinding(deps.dbFile, b);
    return removeBinding(deps.dbFile, id, b.generation) ? { summary, reason: b.ended, title: row?.title ?? "" } : undefined;
  };
  const logOf = (key: string): ChatLog => {
    const id = threads.get(key);
    if (id === undefined) return undefined;
    if (isHome(id)) return deps.mainLog?.() ? { kind: "home" } : undefined;
    return boundOf(id);
  };
  // Conversation → the binding generation whose thread mirror the bot last reported failed (#1578).
  // In memory: a restarted core forgets it until the next mirror fails again.
  const unreachable = new Map<string, string>();
  const delivery = (b: BoundLog): BoundDelivery => {
    if (b.ownerChanged) return { state: "owner-changed" };
    if (unreachable.get(b.binding.conversationId) === b.binding.generation) return { state: "unreachable" };
    let reach: { offline: boolean; waiting: number } | undefined;
    try { reach = deps.discordDelivery?.(b.binding.conversationId); } catch { reach = undefined; }
    return reach?.offline ? { state: "offline", waiting: reach.waiting } : { state: "ok" };
  };
  const boundView = (b: BoundLog): BoundView => {
    const session = b.ownerChanged ? undefined : new ConversationCatalog(deps.dbFile, "discord").get(b.binding.conversationId)?.liveSessionId;
    const project = session ? delegateRunProject(deps.dbFile, session) : undefined;
    return {
      surface: b.binding.surface, conversationId: b.binding.conversationId, title: b.title, generation: b.binding.generation,
      cursor: b.binding.cursor, delivery: delivery(b), ...(project ? { project } : {}),
    };
  };
  /** The conversation an older plain Continue pointed this saved chat at (#1581): its stored `continued` item. */
  const continuedIn = (items: unknown): string | undefined => {
    const it = (Array.isArray(items) ? items : []).find((x) => (x as { kind?: unknown } | null)?.kind === "continued") as
      { surface?: unknown; conversationId?: unknown } | undefined;
    return it?.surface === "discord" && typeof it.conversationId === "string" ? it.conversationId : undefined;
  };
  /** Whether that thread can take the chat back: the current owner's, not archived — a plain Continue's, or since #1589
   * an agent-mode one's (its session lands bot-held or ended in the reconnected chat). */
  const reconnectable = (conversationId: string): boolean => {
    if (!deps.discordOwner) return false;
    let owner: { ownerId: string } | undefined;
    try { owner = deps.discordOwner(); } catch { owner = undefined; }
    const row = new ConversationCatalog(deps.dbFile, "discord").get(conversationId);
    return owner !== undefined && row?.kind === "thread" && row.ownerId === owner.ownerId && !row.archivedFrom;
  };
  const mountsBoundTo = (conversationId: string): string[] => [...boundMounts].flatMap(([k, c]) => (c === conversationId ? [k] : []));
  /** A saved thread for this chat to restore (pinned to it), or `missing` when it's gone. Home
   * (`HOME_TARGET` or its id) is never missing: an empty thread until its first save, with the
   * pending posts. */
  const get = (key: string, target: unknown): PendingChatThread => {
    const id = target === HOME_TARGET ? HOME_THREAD_ID : target;
    if (typeof id !== "string" || !THREAD_ID.test(id)) throw new Error("chat thread id must be a UUID");
    const pinned = threads.get(key);
    if (pinned !== undefined && pinned !== id) throw new Error("this chat saves a different chat thread");
    const other = holder(id);
    if (other !== undefined && other !== key) throw new Error("that chat is already open");
    const home = isHome(id);
    const row = deps.getDesktopChat(deps.dbFile, id);
    if (!row && !home) return { missing: true };
    let items: unknown = [];
    if (row) try { items = JSON.parse(row.itemsJson); } catch { items = []; }
    if (!unsavable.has(key)) pin(key, id);
    const thread = { id, title: home ? mainTitle() : row!.title, items: Array.isArray(items) ? items : [], noteSlug: row?.noteSlug ?? null };
    if (!home) {
      const b = boundOf(id);
      if (b) return { ...thread, binding: boundView(b) };
      const ended = unsavable.has(key) ? undefined : claimEnded(id);
      if (ended) return { ...thread, unbound: ended };
      const to = continuedIn(thread.items);
      return to !== undefined && !unsavable.has(key) && reconnectable(to) ? { ...thread, reconnectable: true } : thread;
    }
    if (unsavable.has(key)) return thread;
    const posts = deps.listPendingHomePosts?.(deps.dbFile) ?? [];
    handed.set(key, { thread: id, ids: new Set([...(handed.get(key)?.thread === id ? handed.get(key)!.ids : []), ...posts.map((p) => p.id)]) });
    return { ...thread, home: { posts, ...(deps.mainLog?.() ? { log: true as const, cursor: homeMainCursor(deps.dbFile) } : {}) } };
  };
  /** A saved thread to look at only: nothing is pinned, drained or claimed. */
  const peek = (target: string): { id: string; title: string; items: unknown[]; home?: true } | undefined => {
    const id = target === HOME_TARGET ? HOME_THREAD_ID : target;
    const row = deps.getDesktopChat(deps.dbFile, id);
    if (!row) return undefined;
    let items: unknown = [];
    try { items = JSON.parse(row.itemsJson); } catch { items = []; }
    return { id, title: isHome(id) ? mainTitle() : row.title, items: Array.isArray(items) ? items : [], ...(isHome(id) ? { home: true as const } : {}) };
  };
  /** Home is pinned in the sidebar: never deleted, starred, renamed or grouped. */
  const notHome = (id: string, what: string): void => {
    if (isHome(id)) throw new Error(`Home can't be ${what}`);
  };
  return {
    list: (): DesktopChatListing[] => deps.listDesktopChats(deps.dbFile).map((t) => (isHome(t.id) ? { ...t, title: mainTitle(), home: true } : t)),
    /** Sidebar message search (#1352): threads whose shown text contains the query, Home included. */
    search: (query: unknown): DesktopChatHit[] => {
      if (typeof query !== "string") throw new Error("search query must be a string");
      return deps.searchDesktopChats?.(deps.dbFile, query) ?? [];
    },
    /** Sidebar delete: never a thread an open chat holds. */
    delete: (id: unknown): void => {
      if (typeof id !== "string" || !THREAD_ID.test(id)) throw new Error("chat thread id must be a UUID");
      notHome(id, "deleted");
      if (holder(id) !== undefined) throw new Error("an open chat can't be deleted");
      deps.deleteDesktopChat(deps.dbFile, id);
    },
    /** Sidebar star: any thread, open or not. The thread's `updatedAt`, or undefined when it's gone. */
    star: (id: unknown, starred: unknown): string | undefined => {
      if (typeof id !== "string" || !THREAD_ID.test(id)) throw new Error("chat thread id must be a UUID");
      if (typeof starred !== "boolean") throw new Error("starred must be a boolean");
      notHome(id, "starred");
      return deps.starDesktopChat(deps.dbFile, id, starred);
    },
    /** Sidebar rename: any thread, open or not. The stored title, or undefined when it's gone. */
    rename: (id: unknown, title: unknown): string | undefined => {
      if (typeof id !== "string" || !THREAD_ID.test(id)) throw new Error("chat thread id must be a UUID");
      if (typeof title !== "string") throw new Error("title must be a string");
      notHome(id, "renamed");
      return deps.renameDesktopChat(deps.dbFile, id, title);
    },
    /** Sidebar group (stars too) / ungroup (`null`, keeps the star): 1–100 unique UUIDs, open or not.
     * The ids it updated; gone ones are skipped. */
    group: (ids: unknown, name: unknown): string[] => {
      if (!Array.isArray(ids) || ids.length === 0 || ids.length > 100) throw new Error("chat thread ids must be 1–100 UUIDs");
      if (!ids.every((id) => typeof id === "string" && THREAD_ID.test(id))) throw new Error("chat thread id must be a UUID");
      if (new Set(ids.map((id: string) => id.toLowerCase())).size !== ids.length) throw new Error("chat thread ids must be unique");
      if (name !== null && typeof name !== "string") throw new Error("group name must be a string or null");
      for (const id of ids as string[]) notHome(id, "grouped");
      return deps.groupDesktopChats(deps.dbFile, ids as string[], name);
    },
    /** Sidebar group rename (onto an existing name, they merge): the moved ids. */
    groupRename: (from: unknown, to: unknown): string[] => {
      if (typeof from !== "string" || typeof to !== "string") throw new Error("group names must be strings");
      return deps.renameDesktopChatGroup(deps.dbFile, from, to);
    },
    get,
    peek,
    /** Undefined = refused by the latch (quietly: the renderer already stopped saving). */
    /** `keepNote`: the saved note link stays whatever the request says — a remote shell can't look
     * notes up (no `listNotes` over SSH), so its save would otherwise unlink the chat (#997). */
    save: (key: string, req: unknown, opts: { keepNote?: boolean } = {}): ChatThreadAck | undefined => {
      if (unsavable.has(key)) return undefined;
      const o = req as Partial<ChatThreadSaveRequest> | null;
      if (!o || typeof o.id !== "string" || !THREAD_ID.test(o.id)) throw new Error("chat thread id must be a UUID");
      if (typeof o.title !== "string" || !Array.isArray(o.items)) throw new Error("malformed chat thread");
      if (o.noteSlug !== undefined && o.noteSlug !== null && typeof o.noteSlug !== "string") throw new Error("malformed chat thread");
      const pinned = threads.get(key);
      if (pinned !== undefined && pinned !== o.id) throw new Error("this chat saves a different chat thread");
      const other = holder(o.id);
      if (other !== undefined && other !== key) throw new Error("another open chat saves this thread");
      const itemsJson = JSON.stringify(o.items);
      if (Buffer.byteLength(itemsJson, "utf8") > DESKTOP_CHAT_MAX_BYTES) throw new Error("desktop chat is too large to save");
      const log = isHome(o.id) ? deps.mainLog?.() : undefined;
      // A bound chat (#1576) flushes to its thread's log only under the current generation and owner;
      // otherwise the items still save (never a refusal), the turns and the cursor are dropped.
      const bound = isHome(o.id) ? undefined : boundOf(o.id);
      const boundOk = bound !== undefined && !bound.ownerChanged && o.bindingGeneration === bound.binding.generation;
      const unbound = (bound !== undefined || o.bindingGeneration !== undefined) && !boundOk;
      // Checked before anything is written; appended before the save, so a failed save re-sends them.
      const turns = log || boundOk ? checkKeyedTurns(o.turns) : [];
      const at = now();
      const noteSlug = opts.keepNote ? deps.getDesktopChat(deps.dbFile, o.id)?.noteSlug ?? null : o.noteSlug ?? null;
      const chat = { id: o.id, title: o.title, itemsJson, noteSlug };
      // The save stays synchronous; mirrorToDms logs its own failures, never throws.
      if (log) void mirrorAll(deps.mirror, appendDelta(log, turns).map((s) => s.display));
      if (boundOk) void mirrorToThread(deps.mirror, bound.binding, appendDelta(boundStore(), turns, bound.binding.conversationId).map((s) => s.display));
      // Home posts (#960) drain with the save that holds them: the `post` items in this transcript
      // whose ids were handed to this chat with this thread — never another chat's, never a guess.
      const mine = handed.get(key);
      const drained = mine?.thread !== o.id ? [] : [...new Set(o.items.flatMap((it) => {
        const p = postShape(it);
        return p && mine.ids.has(p.postId) ? [p.postId] : [];
      }))];
      // The stored title, not the renderer's: a rename since the first save wins over the open chat's copy.
      const { title, updatedAt } = drained.length > 0 && deps.saveDesktopChatDraining
        ? deps.saveDesktopChatDraining(deps.dbFile, chat, drained, at, { mainLog: log !== undefined })
        : deps.saveDesktopChat(deps.dbFile, chat, at, o.touch !== false);
      for (const x of drained) mine?.ids.delete(x);
      // After the save that holds the pulled rows: a cursor lost here only re-pulls (deduped by seq).
      if (log && typeof o.mainCursor === "number") setHomeMainCursor(deps.dbFile, o.mainCursor);
      // Forward only (core setCursor), and only for this generation.
      if (boundOk && typeof o.bindingCursor === "number") setCursor(deps.dbFile, o.id, bound.binding.generation, o.bindingCursor);
      pin(key, o.id);
      if (drained.length > 0) deps.onDrained?.();
      deps.onSaved?.(key);
      return { id: o.id, title, updatedAt, ...(isHome(o.id) ? { home: true as const } : {}), ...(unbound ? { unbound: true as const } : {}),
        ...(bound ? { linkedTo: bound.title } : {}), ...(deps.hasWork?.(o.id) ? { work: true as const } : {}) };
    },
    /** 🕶 on: latch first, then delete the chat's saved row. Off: nothing — the latch is sticky. */
    setIncognito: (key: string, on: boolean): void => {
      if (!on) return;
      // Home can't go off the record (the shell opens a separate chat instead); never deleted here.
      const pinned = threads.get(key);
      if (pinned !== undefined && isHome(pinned)) return;
      unsavable.add(key);
      const id = threads.get(key);
      if (id !== undefined) deps.deleteDesktopChat(deps.dbFile, id, true);
    },
    /** The open chat (mount key) that holds this thread, if any. */
    holderOf: holder,
    /** The same, for a `chatThreadGet` target. */
    holderOfTarget: (target: unknown): string | undefined => (typeof target === "string" ? holder(target === HOME_TARGET ? HOME_THREAD_ID : target) : undefined),
    /** False = off the record (sticky): the chat exists only on its device. */
    savable: (key: string): boolean => !unsavable.has(key),
    /** The thread this chat writes, once pinned. */
    pinnedOf: (key: string): string | undefined => threads.get(key),
    /** Whether this chat (mount key) is Home on the main log (#997). Home-only behavior keys on this. */
    isMain: (key: string): boolean => threads.get(key) === HOME_THREAD_ID && deps.mainLog?.() !== undefined,
    /** Which log this chat (mount key) runs on (#1576). */
    logOf,
    /** This chat's binding as `chatThreadGet` shows it, re-read now (#1579) — and indexed, so a bot's
     * `saved` ping for the thread reaches this chat. Undefined = not pinned, Home, or not bound. */
    /** Unlink (#1580): ends this chat's binding under `generation` and hands back what the thread leaves it.
     * A stale generation (the chat moved on, or a `/new` ended it first) is refused. */
    unbind: (key: string, generation: unknown): UnbindReply => {
      if (typeof generation !== "string") throw new Error("binding generation must be a string");
      const id = threads.get(key);
      const was = id === undefined || isHome(id) ? undefined : boundOf(id);
      if (id === undefined || isHome(id) || !unlinkBinding(deps.dbFile, id, generation)) {
        return { failed: "This chat isn't linked any more." };
      }
      pin(key, id);
      // Another owner's thread now (#1581): the link ends and nothing of the thread is read.
      if (was?.ownerChanged) {
        removeBinding(deps.dbFile, id, generation);
        return { summary: "", reason: "unlinked", title: was.title };
      }
      return claimEnded(id, generation) ?? { summary: "", reason: "unlinked", title: "" };
    },
    /** Reconnect here (#1581): binds this chat to the thread an older plain Continue moved it to — only the
     * one its saved pointer names, only the current owner's thread (an agent-mode one too, #1589). The cursor starts
     * at the carried block, so the first pull shows only what Discord added after it. */
    reconnect: (key: string, conversationId: unknown): ReconnectReply => {
      if (typeof conversationId !== "string") throw new Error("conversation id must be a string");
      const id = threads.get(key);
      const row = id === undefined || isHome(id) ? undefined : deps.getDesktopChat(deps.dbFile, id);
      let items: unknown = [];
      if (row) try { items = JSON.parse(row.itemsJson); } catch { items = []; }
      let owner: { ownerId: string } | undefined;
      try { owner = deps.discordOwner?.(); } catch { owner = undefined; }
      const refused = { failed: "This chat can't reconnect to that thread." };
      if (!row || !owner || unsavable.has(key) || continuedIn(items) !== conversationId) return refused;
      let b: Binding | undefined;
      try {
        b = reconnectBinding(deps.dbFile, "discord", conversationId, owner.ownerId, row.id, now());
      } catch {
        return { failed: "That thread is already linked to another chat." };
      }
      if (!b) return refused;
      pin(key, row.id);
      const view = boundOf(row.id);
      if (!view) return refused;
      const cat = new ConversationCatalog(deps.dbFile, "discord").get(conversationId);
      return { linked: boundView(view), ...(cat?.liveCli && cat.liveSessionId ? { session: { agent: cat.liveCli, sessionId: cat.liveSessionId } } : {}) };
    },
    /** Open here (#1588): an owner's Discord live thread as a desk chat, on this fresh chat (mount) — a new
     * desktop chat bound to it (core adoptBinding re-checks the catalog row under the configured owner), or the
     * one already bound to it. Throws a user-facing reason when refused. */
    adopt: (key: string, conversationId: unknown): PendingChatThread => {
      if (typeof conversationId !== "string") throw new Error("conversation id must be a string");
      let owner: { ownerId: string } | undefined;
      try { owner = deps.discordOwner?.(); } catch { owner = undefined; }
      if (!owner || threads.has(key) || unsavable.has(key)) throw new Error("This chat can't open that thread.");
      const fresh = randomUUID();
      const b = adoptBinding(deps.dbFile, "discord", conversationId, owner.ownerId, fresh, now());
      if (!b) throw new Error("That thread can't open as a desk chat.");
      const thread = get(key, b.desktopId);
      if ("missing" in thread || b.desktopId !== fresh) return thread;
      const row = new ConversationCatalog(deps.dbFile, "discord").get(conversationId);
      return { ...thread, adopted: row?.liveCli && row.liveSessionId ? { session: { agent: row.liveCli, sessionId: row.liveSessionId } } : {} };
    },
    /** A linked chat's agent session row (#1583): appended to its thread's log only while `generation` is still
     * its active binding under the current owner; the key makes it once-only (a desk save re-sending it adds nothing). */
    appendLive: (desktopId: string, generation: string, key: string, content: string): void => {
      const b = boundOf(desktopId);
      if (!b || b.ownerChanged || b.binding.generation !== generation) return;
      boundStore().append(b.binding.conversationId, { role: "assistant", content }, { surface: "desktop", turnKey: key });
    },
    /** Every open bound chat (#1581): a Discord bot start/stop changes their delivery. */
    boundMounts: (): string[] => [...boundMounts.keys()],
    bindingOf: (key: string): BoundView | undefined => {
      const id = threads.get(key);
      if (id === undefined || isHome(id)) return undefined;
      pin(key, id);
      const b = boundOf(id);
      return b && boundView(b);
    },
    /** The open chats (mount keys) bound to a conversation (#1576): a bot's `saved` ping for it goes there. */
    mountsBoundTo,
    /** A bot's report on a bound thread mirror (#1578): `mirror-failed` marks that generation's delivery
     * `unreachable`, a later `mirror-ok` clears it; a stale generation is ignored. Returns the open chats
     * bound to it when the state changed (they get a `main` push), else none. */
    mirrorStatus: (s: MirrorStatus): string[] => {
      if (bindingFor(deps.dbFile, "discord", s.conversationId)?.generation !== s.generation) return [];
      const was = unreachable.get(s.conversationId) === s.generation;
      if (s.type === "mirror-failed") unreachable.set(s.conversationId, s.generation);
      else unreachable.delete(s.conversationId);
      return was === (s.type === "mirror-failed") ? [] : mountsBoundTo(s.conversationId);
    },
    /** A bound chat's thread rows past `cursor` (#1576), for `generation` only: a stale one, an unbound
     * chat or a changed owner answers `unbound` with no rows. */
    boundSince: (key: string, cursor: unknown, generation: unknown): BoundPull => {
      if (typeof generation !== "string") throw new Error("binding generation must be a string");
      const from = typeof cursor === "number" && Number.isSafeInteger(cursor) && cursor > 0 ? cursor : 0;
      const b = logOf(key);
      // Another owner's thread now (#1581): no rows, the chat goes read-only until it unlinks.
      if (b?.kind === "bound" && b.ownerChanged && b.binding.generation === generation) {
        return { rows: [], cursor: from, trimmed: false, generation, delivery: { state: "owner-changed" } };
      }
      if (b?.kind !== "bound" || b.ownerChanged || b.binding.generation !== generation) {
        // This generation's tombstone (#1580, a `/new` or an unlink): its context goes with the answer.
        const id = threads.get(key);
        const ended = id === undefined || isHome(id) ? undefined : claimEnded(id, generation);
        if (ended) pin(key, id!);
        return { rows: [], cursor: from, trimmed: false, generation, unbound: ended ?? true };
      }
      return { ...mainSince(deps.dbFile, from, b.ref), generation, delivery: delivery(b) }; // a bound pull never has a cutover line
    },
    /** The owner's DM exchanges past `cursor` (#1000) — only for the chat holding Home on the log. */
    mainSince: async (key: string, cursor: unknown): Promise<MainPull> => {
      if (threads.get(key) !== HOME_THREAD_ID || !deps.mainLog?.()) throw new Error("not the main conversation");
      const from = typeof cursor === "number" && Number.isSafeInteger(cursor) && cursor > 0 ? cursor : 0;
      const { cutoverAt, ...pull } = mainSince(deps.dbFile, from);
      if (cutoverAt === undefined) return pull;
      return { ...pull, cutover: cutoverLine(mainTitle()) };
    },
    /** Home's recent turns, bounded (#1328) — read synchronously, for the chat holding Home only: the
     * main log once the cutover holds, else the saved Home thread's user/Bean bubbles. */
    homeTurns: (key: string): ChatTurn[] => {
      if (threads.get(key) !== HOME_THREAD_ID) throw new Error("Only Home can start a task from its context.");
      const log = deps.mainLog?.();
      if (log) return taskContextTail(log.history(MAIN_CONVERSATION_ID));
      const row = deps.getDesktopChat(deps.dbFile, HOME_THREAD_ID);
      let items: unknown = [];
      if (row) try { items = JSON.parse(row.itemsJson); } catch { items = []; }
      return taskContextTail((Array.isArray(items) ? items : []).flatMap((it): ChatTurn[] => {
        const o = it as { kind?: unknown; text?: unknown; agentImages?: unknown } | null;
        if (!o || typeof o.text !== "string") return [];
        return o.kind === "user" ? [{ role: "user", content: o.text }] : o.kind === "reply" ? [{ role: "assistant", content: savedReplyText(o.text, o.agentImages) }] : [];
      }));
    },
    exists: (id: string): boolean => deps.getDesktopChat(deps.dbFile, id) !== undefined,
    /** The chat mount is gone: its thread is free to delete or reopen. */
    release: (key: string): void => {
      threads.delete(key);
      boundMounts.delete(key);
      unsavable.delete(key);
      handed.delete(key);
    },
  };
}
