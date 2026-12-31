import { randomUUID } from "node:crypto";
import {
  configFile, dbFile, imagesDir, loadConfig, modelMemoryFile, outboxDir, personaFile, projectsFile, remindersFile,
  routinesDir, routineStateFile, skillsDir,
} from "../config.js";
import { setBeanGitIdentity } from "../agent-rules.js";
import { createCoordinationCards } from "../coordination-cards.js";
import { conversationDispatches } from "../dispatch-store.js";
import { listDestinations } from "../destinations.js";
import { appendMemories, deleteMemories, loadMemories, makeRankByMeaning, shareMemory } from "../memory/store.js";
import { maybeDream } from "../memory/dream.js";
import { mainCutover } from "../main-conversation.js";
import { activeSeeds } from "../pulse.js";
import { plantMindItem, resolveMindItemByTopic, snoozeMindItemByTopic } from "../mind-store.js";
import { loadPulseSchedule, setEventMuted } from "../pulse-schedule.js";
import { loadModelMemory, saveModelMemory } from "../model-memory.js";
import { saveNoteImage } from "../note-images.js";
import { archiveNote, loadNotes, restoreNoteOutcome, saveNote, searchNotes } from "../note-store.js";
import { makeOpenAIEmbed, makeOpenAIImageGen } from "../openai-chat.js";
import { enqueueOutbox, outboxErrorLine } from "../outbox.js";
import { loadPersona } from "../persona-store.js";
import { loadProjects } from "../project-registry.js";
import { coordinationSaveProblem, createRoutine, isArchived, loadRoutines, loadRoutineStates, memberTodoEligible, resolveTodoRoutine, saveRoutine, unreadableRoutineFiles } from "../routine-store.js";
import { loadLayeredSkills, saveSkill } from "../skill-library.js";
import { addTodo, cancelPendingTodo, listOpenTodos, pendingTodoCount, queueTodoDispatch } from "../todo-store.js";
import { sproutWorkProject } from "../work-store.js";
import { withSkillUsage } from "../usage-sections.js";
import { reachableHomeDms, sinkRecipients } from "../watch-io.js";
import type { BeanConfig } from "../types.js";
import { parentActivitySink } from "./activity.js";
import type { TeamsBotDeps } from "./bot.js";
import { ConversationCatalog, ownerSubjectIds } from "./catalog.js";
import { makeChatter } from "./chatter.js";
import { makeAway } from "./away.js";
import { claimScopeNotice, makeChannelProjects } from "./channel-projects.js";
import { quoteBlock, quoteWithReply } from "./quote-block.js";
import { NoteArchiveProposalStore } from "./note-archive-proposals.js";
import { NoteProposalStore } from "./note-proposals.js";
import { RoutineProposalStore } from "./routine-proposals.js";
import { SendProposalStore } from "./send-proposals.js";
import { SkillProposalStore } from "./skill-proposals.js";
import { TodoProposalStore } from "./todo-proposals.js";

/** The `buildTeamsBot` deps that are identical on every chatops surface but for the surface tag.
 * Platform-specific keys (roles, cards, chat, runs, conversations, live sessions, the delegate
 * lookups, routine recipients and sprout triggers) stay with each server — never add them here:
 * roles has no default (.memory/safety-chatops-roles.md) and desk-continue / member recipients /
 * headless sprouts are per-surface decisions. */
export type SharedBotDeps = Pick<TeamsBotDeps,
  | "onActivity" | "model" | "rankByMeaning"
  | "loadSkills" | "loadProjects" | "loadPersona" | "loadMemories" | "ownerSubjectIds" | "loadModelMemory" | "saveModelMemory"
  | "noteProposals" | "saveNote" | "saveNoteImage" | "searchNotes" | "loadNotes" | "noteArchiveProposals" | "archiveNote" | "restoreNote"
  | "todoProposals" | "queueTodo" | "queueTodoDispatch" | "pendingTodos" | "listTodoRoutines" | "listOpenTodos" | "cancelTodo" | "backgroundWork"
  | "skillProposals" | "saveSkill"
  | "appendMemories" | "deleteMemories" | "shareMemory" | "dream" | "autoMemoryEnabled"
  | "systemControlsEnabled" | "webSearchEnabled" | "seeds" | "plantSeed" | "resolveSeed" | "snoozeSeed" | "schedule" | "muteEvent" | "imageGen"
  | "catalog" | "mainLog" | "onOwnerExchange" | "chatter" | "away" | "reminders" | "send" | "channelProjects" | "dbFile" | "coordination"
> & {
  routines: Omit<NonNullable<TeamsBotDeps["routines"]>, "recipients" | "sprouts">;
};

export function sharedBotDeps(opts: {
  dir: string;
  builtinDir: string;
  surface: "discord" | "teams";
  config: BeanConfig;
  /** How the spawning core notifies the owner (host env `BEAN_NOTIFY`, #1222); anything else = it can't. */
  notify?: string | undefined;
}): SharedBotDeps {
  const { dir, builtinDir, surface: transport, config } = opts;
  // A bot is its own process: its delegates and live sessions commit as Settings' identity too.
  // ponytail: read at bot start like webSearch; restart the bot after changing it
  setBeanGitIdentity(config.gitName, config.gitEmail);
  const db = dbFile(dir);
  const enqueue = (msg: Parameters<typeof enqueueOutbox>[1]) => enqueueOutbox(outboxDir(dir), msg, () => randomUUID());
  // Channel project scoping (#1253): the owner hears once per surface which admin chats lost task access.
  try {
    const notice = claimScopeNotice(db, transport);
    if (notice) void enqueue({ transport, body: notice }).catch((err: unknown) => console.error("bean: channel scope notice failed:", outboxErrorLine(err)));
  } catch (err) {
    console.error("bean: channel scope notice failed:", err instanceof Error ? err.message : String(err));
  }
  return {
    onActivity: parentActivitySink,
    model: config.model,
    // ponytail: key read at bot start like its other settings; restart the bot after changing it.
    // No key = keyword recall (the SDK throws on an empty key).
    ...(config.openaiApiKey ? { rankByMeaning: makeRankByMeaning(db, makeOpenAIEmbed(config.openaiApiKey)) } : {}),
    // With `usedBy`, so the cards can drop sprout-only step skills (pickerSkills).
    loadSkills: async () => withSkillUsage(
      await loadLayeredSkills(skillsDir(builtinDir), skillsDir(dir)),
      await loadRoutines(routinesDir(dir), true).catch(() => undefined),
    ),
    loadProjects: () => loadProjects(projectsFile(dir)),
    loadPersona: () => loadPersona(personaFile(dir), personaFile(builtinDir)),
    loadMemories: (subject, scope) => loadMemories(db, subject, scope),
    ownerSubjectIds: () => ownerSubjectIds(db, dir),
    loadModelMemory: () => loadModelMemory(modelMemoryFile(dir)),
    saveModelMemory: (m) => saveModelMemory(modelMemoryFile(dir), m),
    noteProposals: new NoteProposalStore(),
    saveNote: (draft) => saveNote(db, draft),
    saveNoteImage: (bytes) => saveNoteImage(db, bytes),
    searchNotes: (query) => searchNotes(db, query),
    loadNotes: () => loadNotes(db),
    noteArchiveProposals: new NoteArchiveProposalStore(),
    archiveNote: (slug) => archiveNote(db, slug),
    restoreNote: (slug) => restoreNoteOutcome(db, slug),
    todoProposals: new TodoProposalStore(),
    // Ten minutes, like every other card here.
    coordination: createCoordinationCards({ dbFile: db, stateFile: routineStateFile(dir), routines: () => loadRoutines(routinesDir(dir), true), expiryMs: 10 * 60_000 }),
    queueTodo: async (routine, text, createdBy) => {
      const target = resolveTodoRoutine(await loadRoutines(routinesDir(dir)), routine, createdBy !== undefined);
      await addTodo(db, routine, text, undefined, undefined, createdBy, await sproutWorkProject(dir, routine));
      return target;
    },
    queueTodoDispatch: async (t, report) => {
      // An answer (#1135) is re-checked here too: owner only (no createdBy), a sprout that takes answers.
      const routine = resolveTodoRoutine(await loadRoutines(routinesDir(dir)), t.routine, t.createdBy !== undefined, new Date(), t.answer === true);
      const q = queueTodoDispatch(db, { ...t, answer: !routine.todoDriven, project: await sproutWorkProject(dir, routine.name) }, { surface: transport, ...(report.channel ? { conversation: report.channel } : {}), ...(report.actor ? { actor: report.actor } : {}) });
      return { routine, jobId: q.jobId, ahead: q.ahead };
    },
    pendingTodos: async (routine) => pendingTodoCount(db, routine),
    listTodoRoutines: async (member) => (await loadRoutines(routinesDir(dir)))
      .filter((r) => !isArchived(r, new Date()) && (member ? memberTodoEligible(r) : r.todoDriven)).map((r) => r.name),
    listOpenTodos: (createdBy) => listOpenTodos(db, createdBy),
    cancelTodo: (id, createdBy) => cancelPendingTodo(db, id, createdBy),
    backgroundWork: { file: db, stateFile: routineStateFile(dir), dispatches: (conversation) => conversationDispatches(db, transport, conversation) },
    skillProposals: new SkillProposalStore(),
    saveSkill: (name, body) => saveSkill(skillsDir(dir), name, body, skillsDir(builtinDir)),
    appendMemories: (m) => appendMemories(db, m),
    deleteMemories: (ids, subject) => deleteMemories(db, ids, subject),
    shareMemory: (id, actor) => shareMemory(db, id, actor),
    // The owner's DM episodes feed the owner pool too (#1215). An hour's grace: the desktop's live
    // "Just remembered · Undo" batch is in another process, so this run can't exclude it by id.
    dream: (llm) => maybeDream({ dbFile: db, ...llm, ownerIds: () => ownerSubjectIds(db, dir), keepNewerThanMs: 60 * 60_000 }),
    // Re-read per DM so a Settings toggle applies without a restart; unreadable config = off.
    autoMemoryEnabled: () => loadConfig(configFile(dir), dir).then((c) => c.autoMemory, () => false),
    systemControlsEnabled: () => config.systemControls,
    webSearchEnabled: () => config.webSearch,
    // Re-read per owner DM so the Settings dial applies without a restart; unreadable config = none.
    seeds: () => loadConfig(configFile(dir), dir).then((c) => activeSeeds(db, c.proactivity), () => []),
    plantSeed: (seed) => loadConfig(configFile(dir), dir).then((c) => (c.proactivity === "off" ? "off" : plantMindItem(db, seed)), () => "off" as const),
    resolveSeed: (key, status) => loadConfig(configFile(dir), dir).then((c) => (c.proactivity === "off" ? "off" : resolveMindItemByTopic(db, key, status)), () => "off" as const),
    snoozeSeed: (key, until) => loadConfig(configFile(dir), dir).then((c) => (c.proactivity === "off" ? "off" : snoozeMindItemByTopic(db, key, until)), () => "off" as const),
    schedule: () => loadConfig(configFile(dir), dir).then((c) => (c.proactivity === "off" ? undefined : loadPulseSchedule(db).events), () => undefined),
    muteEvent: (id, muted) => loadConfig(configFile(dir), dir).then((c) => (c.proactivity === "off" ? "off" : setEventMuted(db, id, muted)), () => "off" as const),
    imageGen: { generate: makeOpenAIImageGen(config.openaiApiKey), model: config.imageModel, imagesDir: imagesDir(dir) },
    catalog: new ConversationCatalog(db, transport),
    // Read per use: the cutover (#999) switches a running bot over with no restart.
    mainLog: { surface: transport, cutover: () => mainCutover(db) },
    // Cross-DM mirror (#1188): the other bot's owner DM, when sinkRecipients can reach it. No
    // `channel` (that bot resolves its own owner), no `context` (the main log holds the turn already).
    onOwnerExchange: (said, reply, repliedTo) => {
      const other = transport === "discord" ? "teams" : "discord";
      const where = transport === "discord" ? "Discord" : "Teams";
      const header = { emoji: "📱", label: `You, on ${where}` };
      // No words of the owner's: Bean's message on a delegate's end, under a header only.
      const exchange = !said ? `> 📱 **Task result, on ${where}**\n\n${reply}`
        : reply ? quoteWithReply(header, said, reply) : quoteBlock(header, said);
      // The message the owner replied to (#1306), short, ahead of their words.
      const body = repliedTo?.text.trim()
        ? `${quoteBlock({ emoji: "↩️", label: `Replying to ${repliedTo.fromName || "a message"}` }, repliedTo.text, 300)}\n\n${exchange}`
        : exchange;
      void sinkRecipients(dir)
        .then((reach) => (reach[other] ? enqueue({ transport: other, body, mirror: true }) : undefined))
        .catch((err: unknown) => console.error(`bean: cross-DM mirror to ${other} failed:`, outboxErrorLine(err)));
    },
    chatter: makeChatter({ dbPath: db, surface: transport }),
    away: makeAway({ dbPath: db, surface: transport }),
    channelProjects: makeChannelProjects(db, transport),
    // Fired by the desktop app's reminder loop into the outbox; each bot's drain delivers them.
    reminders: { file: remindersFile(dir), transport },
    dbFile: db,
    // Owner-DM sends by name (#689): this surface's destinations, delivered by its own outbox drain.
    send: {
      transport,
      destinations: () => listDestinations(db, transport),
      enqueue,
      proposals: new SendProposalStore(),
    },
    routines: {
      transport,
      load: () => loadRoutines(routinesDir(dir)),
      unreadable: () => unreadableRoutineFiles(routinesDir(dir)),
      save: async (r) => {
        const problem = coordinationSaveProblem(r, (await loadRoutines(routinesDir(dir))).find((x) => x.name === r.name));
        if (problem) throw new Error(problem);
        await saveRoutine(routinesDir(dir), r);
      },
      loadStates: () => loadRoutineStates(routineStateFile(dir)),
      create: (r) => createRoutine(routinesDir(dir), r),
      // No channel = the owner's DM.
      notifyOwner: async (body) => { await enqueue({ transport, body }); },
      destinations: () => listDestinations(db, transport),
      homeDms: () => reachableHomeDms(dir),
      ...(opts.notify === "desktop" || opts.notify === "phone" ? { notify: opts.notify } : {}),
      // Re-read per card; unreadable config = unknown (no warning).
      proactivity: () => loadConfig(configFile(dir), dir).then((c) => c.proactivity, () => undefined),
      proposals: new RoutineProposalStore(),
    },
  };
}
