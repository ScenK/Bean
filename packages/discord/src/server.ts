import {
  beanDir, ensurePrivateBeanDir, scratchDir, configFile, loadConfig, makeOpenAIConverse, projectBeanDir, skillsDir,
  projectsFile, dbFile, loadProjects, pickerSkills, detectClis, type CliName, runDelegate, killAllDelegates, drainOutbox,
  recoverOutbox, outboxErrorLine, OUTBOX_MAX_ATTEMPTS, type OutboxMessage, enqueueOutbox, outboxDir, buildTeamsBot, exitWhenOrphaned,
  ConversationStore, type ConversationPlace, appendDelivery, ProposalStore, RunRegistry, parentActivitySink,
  parentDeskAck, parentSavedSink, parentBoundClient, parentBoundReady, parseBoundLive, parseBoundLiveEvent, parseDeskTurn, parseDeskResume, parseDeskContinue, parseDeskContinueLink, parseReleaseLive, parentReleaseAck, type DeskAckResult,
  type BotEffects, type NotifyOptions, watchCliModels, clisFile, LiveSessionProposalStore, type PendingLiveSession, isLiveCli,
  LiveSessionRegistry, findDelegateRun, recordDelegateSession, availableModels, MAX_INSTRUCTION_CHARS,
  type PendingProposal, type ProposedLiveSession, threadTitle, makeOpenAISpeak, makeOpenAITranscribe,
  MAX_IMAGES_PER_MESSAGE, SUPPORTED_IMAGE_MIMES, type ImageAttachment, makeRoles, makeTurnCap, makeChunkGroups,
  localDay, localTimeZone, DAILY_TURN_CAP, atLeast, cardActionNeeds, cardTapRefusal, dmAllowed, parseRoleCommand,
  parseRoutineCommand, parseChatterCommand, parseAwayCommand, SproutRunProposalStore, type Role, parentSproutTrigger, parentSproutRunning, parentSproutExtend, parentSproutReplace, parentSproutPause, parentSproutOnce, processParentPort,
  sproutRunFacts, recordDestination, forgetDestination, sharedBotDeps, parseExposeCommand, scopedOptions,
  CHIME_EMOJI, outboxBeanMessage, bindingFor, parentMirrorStatus, parentBindingEnded,
} from "@bean/core";
import {
  ChannelType, Client, GatewayIntentBits, MessageReferenceType, Partials, PermissionFlagsBits, ThreadAutoArchiveDuration,
  type Guild, type Interaction, type Message, type MessageCreateOptions, type MessageSnapshot, type TextBasedChannel,
} from "discord.js";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { basename } from "node:path";
import { sendChunks } from "./chunk.js";
import { NOTIFY_CHUNK_LIMIT, notifySend, sameChannelReplyTo } from "./notify.js";
import { renderStream } from "./tables.js";
import { discordCards } from "./components.js";
import { answerLateTap, lateAnswer, redrawCard, submitEdit } from "./late-tap.js";
import { discordDestinations } from "./destinations.js";
import { DEFAULT_ALLOWED_MENTIONS, linkableThread, openContinueThread, ownerOnly, quietPost } from "./desk-continue.js";
import { deliverOutboxDm, sinkMembers, sproutSinkRefusal } from "./outbox-dm.js";
import { boundGiveUp, deliverOutboxChannel } from "./outbox-channel.js";
import { resolveRepliedTo, taggedUserIds, type RefMessage } from "./replied-to.js";
import { discordConfigFile, loadDiscordConfig } from "./discord-config.js";
import { answerSlash, slashCommands, slashMessage } from "./slash.js";
import { discordReaction, recordSent } from "./reactions.js";

const dir = beanDir();
ensurePrivateBeanDir(dir);
const builtinDir = process.env.BEAN_BUILTIN_DIR || projectBeanDir();
const discordConfig = await loadDiscordConfig(discordConfigFile(dir));
const beanConfig = await loadConfig(configFile(dir), dir);
if (!beanConfig.openaiApiKey) throw new Error("openaiApiKey missing in ~/.bean/config.json");
// Spawned by a host (desktop app or bean-core), which owns the scheduler: a sprout-run tap asks it
// over IPC (#637). Run standalone, there is no scheduler, so it never offers runs.
const appSprouts = processParentPort.connected() ? parentSproutTrigger() : undefined;

// Re-scanned per call so a CLI installed after the bot started is picked up.
const clis = (): CliName[] => detectClis().filter((c) => !beanConfig.disabledClis.includes(c));
// Live: an edit to ~/.bean/clis.json refills this array in place (watchCliModels).
const { cliModels } = await watchCliModels(clisFile(builtinDir), clisFile(dir));
const runs = new RunRegistry(runDelegate, { dir, botKind: "discord", onActivity: parentActivitySink, proseOnly: true });
// Kept as its own reference (not just inline in buildTeamsBot's deps) so the outbox delivery
// loop below can append an interrupted-run notice to the same history bot.onMessage reads —
// otherwise a later "retry" in this channel has no idea what it's retrying.
// Hoisted out of the bot deps so the outbox loop's compaction can reuse the same client.
const converseChat = makeOpenAIConverse(beanConfig.openaiApiKey);
// onChange tells the desktop app a history changed (a conversation id only, never text).
// This server's own rows are tagged "discord" (a bound thread's pull reads them as Discord's).
const conversations = new ConversationStore(dbFile(dir), { onChange: parentSavedSink, defaultSurface: "discord" });
const liveSessions = new LiveSessionRegistry(undefined, { dir, onActivity: parentActivitySink, surface: "discord", proseOnly: true });
// Hoisted (not inline in deps) so the /live-session card's project/model dropdowns and the
// edit-prompt modal can read and mutate the pending proposal before Start claims it.
const liveSessionProposals = new LiveSessionProposalStore();
// Hoisted for the same reason: the delegate card's Edit-prompt modal edits the pending proposal
// before Run claims it.
const proposals = new ProposalStore();
// Hosts delegates not tied to a project (a Jira ticket, research); spawn needs the cwd to exist.
const scratchPath = scratchDir(dir);
mkdirSync(scratchPath, { recursive: true });
const roles = makeRoles({
  dbPath: dbFile(dir), surface: "discord",
  ownerId: discordConfig.ownerId, ownerName: discordConfig.ownerName, allowGuestDms: discordConfig.allowGuestDms,
  memberIds: discordConfig.memberIds,
});
// Per-member daily turn cap, checked in messageCreate before any paid pre-work.
const turnCap = makeTurnCap({ dbPath: dbFile(dir), surface: "discord" });
const chunkGroups = makeChunkGroups({ dbPath: dbFile(dir) });
// The at-cap line goes out once per member per day per conversation (this process).
const capNotices = new Set<string>();
let capNoticeDay = "";
const transcribe = makeOpenAITranscribe(beanConfig.openaiApiKey);
const speak = makeOpenAISpeak(beanConfig.openaiApiKey);

const shared = sharedBotDeps({
  dir, builtinDir, surface: "discord", config: beanConfig, desktopNotify: process.env.BEAN_DESKTOP_NOTIFY === "1",
});
const bot = buildTeamsBot({
  ...shared,
  chat: converseChat,
  detectClis: clis,
  cliModels,
  runs,
  turnCap,
  proposals,
  conversations,
  liveSessions,
  // A linked thread's host-held session (#1585): steered and stopped over the app's IPC slot.
  hostBound: parentBoundClient(),
  liveSessionProposals,
  // Always on for Discord (no `liveSessions` opt-in) when a live-capable CLI (claude, codex, opencode or agy)
  // is both detected and not in config's disabledClis list.
  liveSessionsEnabled: () => clis().some(isLiveCli),
  // A `/new` in a desk-bound thread (#1580): the app pings that desk chat.
  onBindingEnded: parentBindingEnded,
  findDelegateRun: (sessionId, surface) => findDelegateRun(dbFile(dir), sessionId, undefined, surface),
  recordDelegateRun: (row) => recordDelegateSession(dbFile(dir), row),
  scratchPath,
  // Away-mode prepares (#909): read-only plan runs, results only in bean.db.
  awayPrepareRun: runDelegate,
  cards: discordCards,
  roles,
  routines: {
    ...shared.routines,
    // Household members — the only people a routine may DM (never the owner: that's feedBrain, #1221).
    recipients: () => Promise.all(sinkMembers(discordConfig).map(async (id) => ({
      id, name: await client.users.fetch(id).then((u) => u.displayName, () => id),
    }))),
    // Standalone or once the host is gone it refuses (#1236): no raw end-date writes from a bot.
    extend: parentSproutExtend(),
    pause: parentSproutPause(),
    runOnce: parentSproutOnce(),
    replace: parentSproutReplace(),
    ...(appSprouts ? {
      sprouts: { trigger: appSprouts, facts: (r) => sproutRunFacts(dbFile(dir), r), proposals: new SproutRunProposalStore(), running: parentSproutRunning() },
    } : {}),
  },
});

// Partials.Channel is REQUIRED for DM message events in discord.js v14 (DM channels
// arrive uncached); Message Content intent must also be enabled in the developer portal.
// Reactions (#1284, non-privileged intents): Message + Reaction partials deliver a reaction on a
// message sent before this process started, and User one from a DM reactor not cached yet.
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages,
    GatewayIntentBits.DirectMessages, GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildMessageReactions, GatewayIntentBits.DirectMessageReactions,
  ],
  partials: [Partials.Channel, Partials.Message, Partials.Reaction, Partials.User],
  allowedMentions: DEFAULT_ALLOWED_MENTIONS,
});

// Named-destination discovery (#685): postable guild channels, plus every conversation Bean is
// addressed in or delivers to.
const destinations = discordDestinations({
  record: (seen) => recordDestination(dbFile(dir), seen),
  forget: (key) => forgetDestination(dbFile(dir), key),
});
const syncGuild = (guild: Guild): void => { for (const channel of guild.channels.cache.values()) destinations.sync(channel); };
client.on("guildCreate", syncGuild);
client.on("channelCreate", (channel) => destinations.sync(channel));
client.on("channelUpdate", (_old, channel) => destinations.sync(channel));
client.on("channelDelete", (channel) => destinations.removed(channel));

// Latest select-menu choices per proposal message id — Discord sends each select change
// as its own interaction, so the values must be cached until the Run button is pressed.
// Entries die with the proposal (deleted on confirm/cancel).
const selections = new Map<string, { cli?: string; model?: string; skillName?: string; projectPath?: string }>();

// Admin scope is the channel, not the thread: a thread's parent channel (computed before
// startThread reassigns the turn's channel). History, cards and runs keep the thread id.
const scopeOf = (channel: TextBasedChannel): string =>
  channel.isThread() ? channel.parentId ?? channel.id : channel.id;

// The conversation catalog's kind and title for a channel (display only).
const placeOf = (channel: TextBasedChannel): ConversationPlace =>
  channel.isDMBased() ? { kind: "dm", title: "DM" }
  : channel.isThread() ? { kind: "thread", title: channel.name }
  : { kind: "channel", title: "name" in channel && channel.name ? `#${channel.name}` : "channel" };

// bot.ts's keyword commands (same optional leading slash). They act on the channel and answer
// in one line, so they never open a session thread. Chatty/mute/unmute reuse core's parser.
// `live-session` is absent on purpose: its card and session get a thread, never the channel.
const KEYWORD_RE = /^\/*(?:(?:cancel|new|stop|drivers|whoami|admins|usage|sprouts|routines)$|(?:add|remove)-admin\b|(?:enable|disable)\s)/i;
const isKeywordCommand = (text: string): boolean =>
  KEYWORD_RE.test(text) || parseChatterCommand(text) !== undefined || parseAwayCommand(text) !== undefined ||
  parseExposeCommand(text) !== undefined;

// A thread Bean opened is a session: every message in it is addressed to Bean. The Discord
// API's ownerId survives restarts, so no local record of owned threads is needed.
const isBeanThread = (channel: TextBasedChannel): boolean =>
  channel.isThread() && channel.ownerId === client.user?.id;

// Rebuild the live-session proposal card from the current (possibly edited) proposal — used to
// re-render in place after the Edit-prompt modal changes the text.
async function liveSessionCardFor(
  proposalId: string,
  proposal: ProposedLiveSession,
): Promise<object> {
  const [projects, skills] = await Promise.all([loadProjects(projectsFile(dir)), shared.loadSkills()]);
  // A resumed session's folder may be unregistered: show its name, never the path (shared channel).
  const projectName = projects.find((p) => p.path === proposal.projectPath)?.name
    ?? (proposal.resume ? basename(proposal.projectPath) || "project" : proposal.projectPath);
  const liveClis = clis().filter(isLiveCli);
  const cli = proposal.resume?.cli ?? proposal.cli ?? liveClis[0] ?? "claude";
  return discordCards.liveSessionProposalCard({
    proposalId, projectName, instruction: proposal.instruction, model: proposal.model, skillName: proposal.skillName,
    steering: proposal.steering,
    projects: projects.map((p) => ({ name: p.name, path: p.path })),
    models: availableModels(cliModels, proposal.resume ? [cli] : liveClis),
    skills: pickerSkills(skills, projects).map((s) => ({ name: s.name })),
    cli,
    ...(proposal.resume ? { clis: [], continues: proposal.resume.instruction, agent: cli } : { clis: liveClis }),
  });
}

// Rebuild the delegate proposal card after an Edit-prompt change. The select defaults come from
// the message's pending `selections` (what Run will send), falling back to the proposal's own.
// A non-owner's proposal offers only what its chat exposes, never Scratch (#1253), like bot.ts's card.
async function delegateCardFor(
  pending: PendingProposal, sel: { cli?: string; model?: string; skillName?: string; projectPath?: string }, scopeId: string | undefined,
): Promise<object> {
  const [registry, allSkills] = await Promise.all([loadProjects(projectsFile(dir)), shared.loadSkills()]);
  const scoped = roles.roleOf({ fromId: pending.proposedById, scopeId }) !== "owner";
  const { projects, skills } = scoped
    ? scopedOptions(scopeId ? shared.channelProjects?.list(scopeId) ?? [] : [], registry, allSkills)
    : { projects: registry, skills: allSkills };
  const skillName = sel.skillName !== undefined
    ? (sel.skillName === "__none__" ? undefined : sel.skillName)
    : pending.proposal.skillName;
  const detected = clis();
  return discordCards.proposalCard({
    proposalId: pending.id,
    projectPath: sel.projectPath ?? (pending.proposal.projectPath === scratchPath ? "__none__" : pending.proposal.projectPath),
    projects: projects.map((p) => ({ name: p.name, path: p.path })), scratch: !scoped,
    skillName, instruction: pending.proposal.instruction, clis: detected,
    skills: pickerSkills(skills, registry).map((s) => ({ name: s.name, ...(s.browser ? { browser: true } : {}) })),
    models: availableModels(cliModels, detected),
    defaultCli: detected.find((c) => c === sel.cli) ?? pending.defaultCli,
    defaultModel: sel.model ?? pending.defaultModel,
  });
}

// Cards posted while answering a voice message, by message id: a Run click on one arrives as a
// separate interaction, and this is how its delegate result knows to be spoken too. Claimed
// (deleted) on the card's first button click, like `selections`.
const voiceCards = new Set<string>();

/** A settled card's message needs neither any more. */
const forgetCard = (messageId: string): void => {
  selections.delete(messageId);
  voiceCards.delete(messageId);
};

// `voiceReply`: the user spoke this turn, so each reply also carries a spoken mp3 — text stays
// for reading where audio can't be played.
// `replyTo`: every message is a reply to that one (a sprout diagnosis under its notice, #1136).
// `turnQuote`: the turn's own message in this channel, quoted only by a notifying reply (#1296).
function effectsFor(
  channel: TextBasedChannel, triggeringMessageId?: string, voiceReply = false, replyTo?: string, turnQuote?: string,
): BotEffects {
  const send = async (options: string | MessageCreateOptions): Promise<Message> => {
    if (!("send" in channel)) throw new Error("channel is not sendable");
    const o: MessageCreateOptions = typeof options === "string" ? { content: options } : options;
    return channel.send(replyTo && !o.reply ? { ...o, reply: { messageReference: replyTo, failIfNotExists: false } } : o);
  };
  // A delegate notify (#1296) @mentions its requester and quotes its request; plain otherwise.
  const sendText = (text: string, notify: NotifyOptions | undefined, quoteId: string | undefined): Promise<Message[]> =>
    notify
      ? sendChunks(text, notifySend(send, notify, quoteId), chunkGroups, undefined, NOTIFY_CHUNK_LIMIT)
      : sendChunks(text, send, chunkGroups);
  // Bean's answers are recorded so a reaction on one resolves (#1284): 👍❤️👎 feedback.
  const speakAlong = async (text: string, notify: NotifyOptions | undefined, quoteId: string | undefined): Promise<void> => {
    recordSent(dbFile(dir), await sendText(text, notify, quoteId), { kind: "reply" });
    if (!voiceReply || !text.trim()) return;
    // Audio is a bonus on top of the text already sent — a TTS failure must not fail the turn.
    try {
      await send({ files: [{ attachment: await speak(text), name: "bean-reply.mp3" }] });
    } catch (err) {
      console.error("voice reply failed:", err);
    }
  };
  return {
    reply: (text, notify) => speakAlong(text, notify, notify ? notify.replyToId ?? turnQuote : undefined),
    postResult: (text, notify) => speakAlong(text, notify, notify?.replyToId),
    // Live sessions re-ping this for a whole turn; fire-and-forget, so it must catch.
    sendTyping: () => { if ("sendTyping" in channel) channel.sendTyping().catch(() => {}); },
    post: async (text) => { recordSent(dbFile(dir), await sendChunks(text, send, chunkGroups), { kind: "reply" }); },
    postCard: async (card) => {
      const { id } = await send(card as MessageCreateOptions);
      if (voiceReply) voiceCards.add(id);
      return id;
    },
    // Live-session stream messages: plain sends, so they never land in voiceCards (no click claims
    // them). Each cumulative snapshot renders its tables (#1085).
    postStream: async (text) => (await send(renderStream(text))).id,
    editStream: async (id, text) => {
      if (!("messages" in channel)) return;
      const msg = await channel.messages.fetch(id);
      await msg.edit({ content: renderStream(text) });
    },
    updateCard: async (activityId, card) => {
      if (!("messages" in channel)) return;
      const msg = await channel.messages.fetch(activityId);
      await msg.edit(card as Parameters<Message["edit"]>[0]);
    },
    sendFile: async (path, caption) => { await send({ content: caption ?? "", files: [path] }); },
    fetchRecent: async (sinceMs) => {
      // Everything in a Bean thread is already a turn in its history — no ambient chatter.
      if (!("messages" in channel) || isBeanThread(channel)) return [];
      const fetched = await channel.messages.fetch({ limit: 50 });
      return [...fetched.values()]
        // Messages addressed to Bean are already in the conversation history — only
        // genuine bystander chatter counts as ambient.
        .filter((m) =>
          m.createdTimestamp >= sinceMs && !m.author.bot && m.id !== triggeringMessageId &&
          m.content && !m.mentions.users.has(client.user?.id ?? ""))
        .sort((a, b) => a.createdTimestamp - b.createdTimestamp)
        .map((m) => ({ fromName: m.author.displayName, text: m.content, at: m.createdTimestamp }));
    },
  };
}

function toRef(m: Message | MessageSnapshot): RefMessage {
  return {
    authorId: m.author?.id,
    fromName: m.member?.displayName ?? m.author?.displayName ?? "someone",
    content: m.content ?? "",
    embeds: m.embeds.map((e) => ({ title: e.title, description: e.description, fields: e.fields })),
    attachments: [...m.attachments.values()].map((a) => ({ name: a.name })),
    at: m.createdTimestamp,
  };
}

client.on("messageCreate", async (message) => {
  try {
    if (message.author.bot) return;
    // A live session already running in this channel is itself the authorization boundary
    // for steering it (core's onMessage applies the starter/co-driver check). Outside one,
    // every addressed speaker gets a turn at their role (owner / admin / guest).
    const liveRun = liveSessions.generation(message.channelId);
    const capturing = liveRun !== undefined;
    const isDm = message.channel.type === ChannelType.DM;
    const scopeId = scopeOf(message.channel);
    // Role before any paid pre-work: a non-owner DM with guest DMs off gets core's one fixed
    // line (or a whoami answer) — no transcription, no downloads.
    const role: Role = roles.roleOf({ fromId: message.author.id, scopeId: isDm ? undefined : scopeId });
    const dmBlocked = isDm && !dmAllowed(role, roles);
    // Only an explicit address (DM, @mention, reply-to-Bean) gets a turn. Naming the bot in
    // passing ("we should add x to bean") is about Bean, not to it — it stays ambient context.
    const addressed =
      isDm ||
      isBeanThread(message.channel) ||
      message.mentions.users.has(client.user?.id ?? "") ||
      message.mentions.repliedUser?.id === client.user?.id;
    const here = message.channel;
    // Same channel/thread, never a new thread; nothing in it pings anyone.
    const postHere = async (text: string): Promise<{ id: string }[]> => {
      if (!("send" in here)) return [];
      return sendChunks(text, async (chunk): Promise<{ id: string }> => here.send({ content: chunk, allowedMentions: { parse: [] } }), chunkGroups);
    };
    const postQuiet = async (text: string): Promise<void> => { await postHere(text); };
    const line = {
      // Household memory capture (#463): the id gates (role), the name only labels a saved fact.
      fromId: message.author.id, name: message.member?.displayName ?? message.author.displayName,
      text: message.content, at: message.createdTimestamp,
      // Away mode (#904): literal tags only (no reply ping, quote or forward).
      taggedIds: taggedUserIds(message.content, client.user?.id), messageId: message.id, link: message.url,
    };
    if (!addressed && !capturing) {
      // Chatter in a channel or user-made thread may earn a text-only chime-in (if `chatty on` in
      // its channel). DMs and Bean threads are always addressed, and capturing never gets here.
      if (message.content && "send" in here) {
        bot.onAmbient(here.id, scopeId, {
          fetchRecent: effectsFor(here).fetchRecent!, post: postQuiet,
          // Recorded so 🤫 on it hushes the channel (#1284).
          postChimeIn: async (text) => { recordSent(dbFile(dir), await postHere(text), { kind: "chime-in" }); },
          // An emoji-only chime-in (#1283): on the newest human message, which is the chatter it read
          // (core drops the reaction when anything newer arrived).
          reactLatest: async (e) => {
            const latest = [...(await here.messages.fetch({ limit: 10 })).values()]
              .filter((m) => !m.author.bot).sort((a, b) => b.createdTimestamp - a.createdTimestamp)[0];
            await latest?.react(CHIME_EMOJI[e]);
          },
        }, {
          ...line, place: placeOf(here),
        });
      }
      return;
    }
    // Tagging Bean and the owner: the normal answer below, plus the away record + line here,
    // in the message's own channel/thread (never the thread a channel turn opens). Never rejects.
    // A live session here bypasses it (documented gap).
    if (!isDm && !capturing && message.content) void bot.onAwayTag(here.id, line, postQuiet);
    if (!dmBlocked) destinations.seen(message.channel, isDm ? message.author.displayName : undefined);
    let text = message.content.replace(new RegExp(`<@!?${client.user?.id ?? ""}>`, "g"), "").trim();
    // A forward arrives with empty content; its snapshot is the thing to talk about.
    const forward = message.reference?.type === MessageReferenceType.Forward ? message.messageSnapshots.first() : undefined;
    // Owner-only `usage`: today's turn counts. Anyone else gets one line (a blocked DM falls
    // through to core's DM refusal) — never a free, uncounted model turn.
    if (!capturing && !dmBlocked && /^\/*usage$/i.test(text)) {
      if (role !== "owner") { await message.reply("Only the owner can see usage."); return; }
      const rows = turnCap.usage();
      await message.reply(rows.length === 0
        ? `No member turns yet today (${localTimeZone()}).`
        : `Today's turns (${localTimeZone()}, cap ${DAILY_TURN_CAP}): ${rows.map((r) => `${r.name} ${r.count}`).join(", ")}.`);
      return;
    }
    // Daily turn cap, before transcription, downloads and the thread title. Only turns headed for
    // converse() count: not the owner, blocked DMs, live-session steering, or a keyword command
    // bot.ts answers itself — mirrored from its checks, and only without audio (a transcript
    // appended to `whoami` turns it into a model turn). Counted on admission, so a turn that
    // later fails still counts.
    // Typed `stop` is absent on purpose: with no live session (capturing turns never count) it stays a model turn.
    const cmd = text.toLowerCase().replace(/^\/+/, "");
    const hasAudio = message.attachments.some((a) => a.contentType?.startsWith("audio/") === true && a.size <= 25 * 1024 * 1024);
    const chatterCmd = parseChatterCommand(text);
    const coreCommand = !hasAudio &&
      (cmd === "cancel" || cmd === "new" || cmd === "drivers" || parseRoleCommand(text) !== undefined || parseRoutineCommand(text) !== undefined ||
        parseAwayCommand(text) !== undefined || parseExposeCommand(text) !== undefined ||
        // A DM mute/unmute is a model turn in bot.ts (the Mac's volume), so it counts there.
        (chatterCmd !== undefined && (!isDm || chatterCmd.kind === "chatty" || chatterCmd.kind === "memory")) ||
        /^\/?live-session\b/i.test(text));
    const usable = text !== "" || hasAudio || forward !== undefined || message.attachments.some((a) => {
      const mime = a.contentType?.split(";")[0]?.trim() ?? "";
      return (SUPPORTED_IMAGE_MIMES as readonly string[]).includes(mime) && a.size <= 10 * 1024 * 1024;
    });
    if (
      role !== "owner" && !capturing && !dmBlocked && !coreCommand && usable &&
      !turnCap.admit({ turnId: message.id, userId: message.author.id, userName: message.author.displayName })
    ) {
      const day = localDay();
      if (day !== capNoticeDay) { capNotices.clear(); capNoticeDay = day; }
      const key = `${message.author.id}:${message.channelId}`;
      if (!capNotices.has(key)) {
        capNotices.add(key);
        await message.reply(`You've used today's ${DAILY_TURN_CAP} messages — resets at midnight (${localTimeZone()}).`);
      }
      return;
    }
    // Voice messages (and other audio clips ≤25MB, the transcription API cap) arrive with empty
    // content — transcribe them into the turn's text so they get a normal reply. In a captured
    // channel only someone who can steer the session pays for a transcription (onMessage would
    // drop anyone else's turn anyway).
    const canTranscribe = !dmBlocked &&
      (!capturing || (role !== "member" && liveSessions.canSteer(message.channelId, message.author.id)));
    let transcribeFailed = false;
    let heardAudio = false;
    // What the sender typed, before any transcript is appended: an attached clip may be someone
    // else's recording, so only this is a direct-memory source (IncomingMessage.typedText).
    const typed = text;
    for (const att of canTranscribe ? message.attachments.values() : []) {
      if (!att.contentType?.startsWith("audio/") || att.size > 25 * 1024 * 1024) continue;
      try {
        const res = await fetch(att.url);
        if (!res.ok) { console.error(`audio fetch failed: ${res.status}`); transcribeFailed = true; continue; }
        const heard = await transcribe(await res.arrayBuffer(), att.name, att.contentType.split(";")[0]!.trim());
        if (heard) { text = text ? `${text}\n\n${heard}` : heard; heardAudio = true; }
      } catch (err) {
        console.error("audio transcription failed:", err);
        transcribeFailed = true;
      }
    }
    // Image attachments (supported vision formats, ≤10MB) ride along as vision input; an
    // image-only message still gets a turn. In a captured channel they're staged for the live
    // agent by path — downloaded only for someone who may steer it (same gate as audio).
    const images: ImageAttachment[] = [];
    // While capturing, what the agent won't get is named back so a phone user knows.
    const skipped: string[] = [];
    for (const att of canTranscribe ? message.attachments.values() : []) {
      if (att.contentType?.startsWith("audio/") && att.size <= 25 * 1024 * 1024) continue; // transcribed above
      const mime = att.contentType?.split(";")[0]?.trim() ?? "";
      if (!(SUPPORTED_IMAGE_MIMES as readonly string[]).includes(mime)) { skipped.push(`${att.name} (unsupported type)`); continue; }
      if (att.size > 10 * 1024 * 1024) { skipped.push(`${att.name} (over 10 MB)`); continue; }
      if (images.length >= MAX_IMAGES_PER_MESSAGE) { skipped.push(`${att.name} (over the ${MAX_IMAGES_PER_MESSAGE}-image limit)`); continue; }
      try {
        const res = await fetch(att.url);
        // A CDN error page base64'd as image bytes would poison the vision call.
        if (!res.ok) { console.error(`attachment fetch failed: ${res.status}`); skipped.push(`${att.name} (download failed)`); continue; }
        // The declared att.size is Discord's claim; the downloaded bytes are what we'd keep.
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.byteLength > 10 * 1024 * 1024) { skipped.push(`${att.name} (over 10 MB)`); continue; }
        images.push({ data: buf.toString("base64"), mimeType: mime });
      } catch (err) {
        console.error("attachment fetch failed:", err);
        skipped.push(`${att.name} (download failed)`);
      }
    }
    if (capturing && skipped.length > 0) await message.reply(`The agent didn't get: ${skipped.join(", ")}.`);
    // A blocked DM still reaches core (as "(image)") so its one refusal line is sent.
    if (!text && images.length === 0 && !forward && !dmBlocked) {
      if (transcribeFailed) await message.reply("I couldn't transcribe that voice message — try again, or type it out.");
      return;
    }
    // A top-level address in a plain text channel opens a session thread on that message; the
    // turn (and its cards, runs, results) then lives in the thread. Not while a live session
    // captures the channel — that session owns the channel's turns.
    // A steer sends only what was typed: an image-only one is just its path lines.
    const turnText = text || (capturing && images.length > 0 ? "" : forward && images.length === 0 ? "(forwarded message)" : "(image)");
    // The message this one replies to (or forwards) — resolved before the thread opens, since the
    // turn then runs under the thread's fresh, empty history. Context only (see core's repliedTo).
    const ref = message.reference;
    const repliedTo = capturing || dmBlocked ? undefined : await resolveRepliedTo(
      forward ? { channelId: message.channelId, forward: toRef(forward) }
        // A reference with no type is a reply (Discord's default); a forward is handled above.
        : ref && ref.type !== MessageReferenceType.Forward ? { channelId: ref.channelId, messageId: ref.messageId }
        : undefined,
      {
        channelId: message.channelId,
        botId: client.user?.id ?? "",
        fetch: async (id) => toRef(await message.channel.messages.fetch(id)),
        groups: chunkGroups,
      },
    );
    let channel: TextBasedChannel = message.channel;
    // Both permissions are checked up front: creating a thread Bean can't then post in would
    // swallow the answer, while skipping it falls back to answering in the channel.
    if (
      !capturing && message.channel.type === ChannelType.GuildText && client.user &&
      !isKeywordCommand(text.trim()) &&
      message.channel.permissionsFor(client.user)?.has([
        PermissionFlagsBits.CreatePublicThreads, PermissionFlagsBits.SendMessagesInThreads,
      ])
    ) {
      // The title call + startThread take a moment; show Bean working in the meantime.
      await message.channel.sendTyping();
      try {
        channel = await message.startThread({
          // The user's words lead; the quoted message only fills in what "this" refers to.
          name: await threadTitle(
            repliedTo && !repliedTo.unavailable
              ? `${turnText}\n\nQuoted message they're replying to:\n> ${repliedTo.text.slice(0, 500).replace(/\n/g, "\n> ")}`
              : turnText,
            { chat: converseChat, model: beanConfig.model },
          ),
          autoArchiveDuration: ThreadAutoArchiveDuration.OneDay,
        });
      } catch (err) {
        // Missing Create Public Threads permission, etc. — answer in the channel as before.
        console.error("startThread failed, replying in channel:", err);
      }
    }
    // Never the parent channel's message once startThread moved the turn into a new thread.
    const replyToId = sameChannelReplyTo(channel.id, message);
    if ("sendTyping" in channel) await channel.sendTyping();
    // Discord's typing indicator lasts ~10s; refresh it while onMessage is still working.
    const typing = "sendTyping" in channel
      ? setInterval(() => channel.sendTyping().catch(() => {}), 8000)
      : undefined;
    try {
      await bot.onMessage(
        {
          conversationId: channel.id, text: turnText, typedText: heardAudio ? typed : undefined, repliedTo, liveRun,
          ...(replyToId ? { replyToId } : {}),
          images: images.length > 0 ? images : undefined,
          fromId: message.author.id, fromName: message.author.displayName, scopeId, direct: isDm,
          // Everyone @mentioned except Bean — feeds `+driver`/`-driver` and `add-admin`/`remove-admin`.
          mentionedIds: [...message.mentions.users.keys()].filter((id) => id !== client.user?.id),
          mentions: [...message.mentions.users.values()]
            .filter((u) => u.id !== client.user?.id && !u.bot)
            .map((u) => ({ id: u.id, name: u.displayName })),
          channelName: isDm ? "DM" : "name" in message.channel && message.channel.name ? `#${message.channel.name}` : undefined,
        },
        effectsFor(channel, message.id, heardAudio, undefined, replyToId),
      );
    } finally {
      clearInterval(typing);
    }
  } catch (err) {
    console.error("messageCreate error:", err);
  }
});

// A pending live proposal, only if it belongs to this channel: a forged customId from
// another channel could otherwise edit it.
function liveProposalIn(id: string, channelId: string | null): PendingLiveSession | undefined {
  const p = liveSessionProposals.get(id);
  return p?.conversationId === channelId ? p : undefined;
}

client.on("interactionCreate", async (interaction: Interaction) => {
  try {
    // Same role check as text messages, scoped to the parent channel (DMs never have admins).
    const role: Role = roles.roleOf({
      fromId: interaction.user.id,
      scopeId: interaction.inGuild() && interaction.channel ? scopeOf(interaction.channel) : undefined,
    });
    if (interaction.isChatInputCommand()) {
      // Every pick is core's onCommand, the same handler a typed command reaches. The answer is
      // ephemeral; cards and live-session posts still go to the channel.
      await interaction.deferReply({ ephemeral: true });
      const channel = interaction.channel ?? await client.channels.fetch(interaction.channelId);
      if (!channel?.isTextBased()) {
        await interaction.editReply("I can't post in this channel.");
        return;
      }
      const inGuild = interaction.inGuild();
      const parent = channel.isThread() ? channel.parent : channel;
      const target = interaction.options.getUser("user");
      const arg = interaction.options.getString("name") ?? interaction.options.getString("prompt") ?? undefined;
      // A top-level live-session pick gets its own thread, like a typed one: a session bound to the
      // channel would capture everyone's messages there. Same permission check as messageCreate;
      // without them (or for a non-owner, who core refuses anyway) it stays in the channel.
      let home: TextBasedChannel = channel;
      if (
        interaction.commandName === "live-session" && role === "owner" && channel.type === ChannelType.GuildText && client.user &&
        channel.permissionsFor(client.user)?.has([
          PermissionFlagsBits.CreatePublicThreads, PermissionFlagsBits.SendMessagesInThreads,
        ])
      ) {
        try {
          home = await channel.threads.create({
            name: (arg ? `Live: ${arg}` : "Live session").slice(0, 100),
            autoArchiveDuration: ThreadAutoArchiveDuration.OneDay,
          });
        } catch (err) {
          console.error("live-session thread failed, using the channel:", err);
        }
      }
      const msg = slashMessage({
        commandName: interaction.commandName,
        user: { id: interaction.user.id, name: interaction.user.displayName },
        target: target ? { id: target.id, name: target.displayName, bot: target.bot } : undefined,
        arg,
        conversationId: home.id,
        scopeId: inGuild ? scopeOf(channel) : undefined,
        direct: !inGuild,
        channelName: !inGuild ? "DM" : parent && "name" in parent && parent.name ? `#${parent.name}` : undefined,
      });
      const fx = effectsFor(home);
      await answerSlash((own) => bot.onCommand(msg, { ...fx, ...own }), {
        editReply: (text) => interaction.editReply(home === channel ? text : `In <#${home.id}>: ${text}`),
        followUp: (text) => interaction.followUp({ content: text, ephemeral: true }),
        announce: async (text) => {
          if (!("send" in channel)) throw new Error("channel is not sendable");
          await channel.send({ content: text, allowedMentions: { parse: [] } });
        },
      });
      return;
    }
    // Every card control (buttons, selects, edit modals) is gated before it touches pending
    // state — core's onCardAction re-checks the ones that reach it. Ephemeral, so the card
    // stays usable for someone who may.
    if (interaction.isButton() || interaction.isStringSelectMenu() || interaction.isModalSubmit()) {
      const need = cardActionNeeds(/^bean:([a-z-]+):/.exec(interaction.customId)?.[1]);
      if (!atLeast(role, need)) {
        await interaction.reply({ content: cardTapRefusal(need, role, roles), ephemeral: true });
        return;
      }
    }
    // Edit-prompt modal submit: apply the new text, then re-render the card in place.
    if (interaction.isModalSubmit()) {
      const m = /^bean:((?:delegate|live)-editsubmit):(.*)$/.exec(interaction.customId);
      if (!m?.[1] || !m[2] || !interaction.isFromMessage()) return;
      const edit = { action: m[1], id: m[2], text: interaction.fields.getTextInputValue("prompt") };
      const text = edit.text.trim();
      await submitEdit(bot, interaction, edit, () => {
        if (edit.action === "live-editsubmit") {
          const pending = liveProposalIn(edit.id, interaction.channelId);
          if (!pending) return undefined;
          if (text) liveSessionProposals.update(edit.id, { instruction: text });
          return () => liveSessionCardFor(edit.id, pending.proposal);
        }
        const pending = proposals.get(edit.id);
        if (!pending || pending.conversationId !== interaction.channelId) return undefined;
        if (text && text.length <= MAX_INSTRUCTION_CHARS) proposals.updateInstruction(pending.id, text);
        return () => delegateCardFor(pending, selections.get(interaction.message.id) ?? {},
          interaction.channel && !interaction.channel.isDMBased() ? scopeOf(interaction.channel) : undefined);
      }, forgetCard);
      return;
    }
    // A confirm card that isn't open any more answers here (#1721), before anything opens a window,
    // acknowledges the tap or stores a pick.
    if (interaction.isButton() || interaction.isStringSelectMenu()) {
      const [, control, id] = /^bean:([a-z-]+):(.*)$/.exec(interaction.customId) ?? [];
      const late = control && id !== undefined ? lateAnswer(bot.cardState(id), control) : undefined;
      if (late) {
        await answerLateTap(interaction, late, forgetCard);
        return;
      }
    }
    // Edit-prompt button: open the modal prefilled with the current prompt. MUST run before any
    // deferUpdate below — showModal has to be the interaction's first response.
    if (interaction.isButton() && interaction.customId.startsWith("bean:delegate-edit:")) {
      const pending = proposals.get(interaction.customId.slice("bean:delegate-edit:".length));
      if (!pending || pending.conversationId !== interaction.channelId) {
        await interaction.reply({ content: "Already started or expired — edit not applied.", ephemeral: true });
        return;
      }
      await interaction.showModal({
        custom_id: `bean:delegate-editsubmit:${pending.id}`,
        title: "Edit the prompt",
        components: [{ type: 1, components: [{
          type: 4, custom_id: "prompt", label: "Instruction (the skill is still applied)",
          style: 2, required: true, max_length: MAX_INSTRUCTION_CHARS, value: pending.proposal.instruction.slice(0, MAX_INSTRUCTION_CHARS),
        }] }],
      });
      return;
    }
    if (interaction.isButton() && interaction.customId.startsWith("bean:live-edit:")) {
      const proposalId = interaction.customId.slice("bean:live-edit:".length);
      const pending = liveProposalIn(proposalId, interaction.channelId);
      if (!pending) { await interaction.reply({ content: "That live-session proposal expired.", ephemeral: true }); return; }
      await interaction.showModal({
        custom_id: `bean:live-editsubmit:${proposalId}`,
        title: "Edit the prompt",
        components: [{ type: 1, components: [{
          type: 4, custom_id: "prompt", label: "Prompt sent to the agent",
          style: 2, required: true, max_length: 4000, value: pending.proposal.instruction.slice(0, 4000),
        }] }],
      });
      return;
    }
    if (!interaction.isButton() && !interaction.isStringSelectMenu()) return;
    const match = /^bean:([a-z-]+):(.*)$/.exec(interaction.customId);
    if (!match?.[1] || match[2] === undefined) return;
    const [, action, payload] = match;
    await interaction.deferUpdate(); // ack within Discord's 3s window before slow work

    if (interaction.isStringSelectMenu()) {
      // Live-session project/model dropdowns write straight to the pending proposal (Start reads
      // it), unlike the delegate card's cli/model which stay in the per-message selections map.
      const liveValue = interaction.values[0];
      if (action.startsWith("live-") && !liveProposalIn(payload, interaction.channelId)) return;
      if (action === "live-project" && liveValue) { liveSessionProposals.update(payload, { projectPath: liveValue }); return; }
      if (action === "live-model" && liveValue) { liveSessionProposals.update(payload, { model: liveValue }); return; }
      if (action === "live-skill" && liveValue) { liveSessionProposals.update(payload, { skillName: liveValue === "__none__" ? undefined : liveValue }); return; }
      if (action === "live-cli") {
        // Switch engine: drop a model the new CLI doesn't offer, then re-render its model list.
        const pending = liveProposalIn(payload, interaction.channelId);
        if (!pending || pending.proposal.resume || !isLiveCli(liveValue)) return;
        const offered = cliModels.find((e) => e.provider === liveValue)?.models ?? [];
        liveSessionProposals.update(payload, {
          cli: liveValue, ...(pending.proposal.model && !offered.includes(pending.proposal.model) ? { model: undefined } : {}),
        });
        await redrawCard(bot, payload, () => liveSessionCardFor(payload, pending.proposal), (card) => interaction.editReply(card));
        return;
      }
      // The send card's destination pick goes through core, which refuses it outside the owner's DM
      // before it touches the pending proposal (Send then uses the stored pick).
      if (action === "send-pick") {
        if (!interaction.channel) return;
        await bot.onCardAction({
          conversationId: interaction.channelId, fromId: interaction.user.id, fromName: interaction.user.displayName,
          direct: interaction.channel.isDMBased(), value: { beanAction: action, proposalId: payload, destination: interaction.values[0] },
        }, effectsFor(interaction.channel));
        return;
      }
      const sel = selections.get(interaction.message.id) ?? {};
      if (action === "cli") sel.cli = interaction.values[0];
      if (action === "model") sel.model = interaction.values[0];
      if (action === "skill") sel.skillName = interaction.values[0];
      if (action === "project") sel.projectPath = interaction.values[0];
      selections.set(interaction.message.id, sel);
      return;
    }

    // War-room ⇄ restricted toggle on the live-session card: flip the pending proposal and
    // re-render in place. Pre-launch config: owner-only like every live-session control (gated above).
    if (action === "live-mode") {
      const pending = liveProposalIn(payload, interaction.channelId);
      if (pending) {
        const next = pending.proposal.steering === "open" ? "restricted" : "open";
        liveSessionProposals.update(payload, { steering: next });
        await redrawCard(bot, payload, () => liveSessionCardFor(payload, { ...pending.proposal, steering: next }), (card) => interaction.editReply(card));
      }
      return;
    }
    if (!interaction.channel) return;
    if (action === "cancel-run") {
      await bot.onCardAction(
        {
          conversationId: interaction.channelId, fromId: interaction.user.id, scopeId: scopeOf(interaction.channel),
          fromName: interaction.user.displayName, value: { beanAction: "cancel-run", runId: payload },
        },
        effectsFor(interaction.channel),
      );
      return;
    }
    const sel = selections.get(interaction.message.id) ?? {};
    selections.delete(interaction.message.id);
    const fx = effectsFor(interaction.channel, undefined, voiceCards.delete(interaction.message.id));
    await bot.onCardAction(
      {
        conversationId: interaction.channelId,
        fromId: interaction.user.id,
        scopeId: scopeOf(interaction.channel),
        fromName: interaction.user.displayName,
        place: placeOf(interaction.channel),
        direct: interaction.channel.isDMBased(),
        value: {
          beanAction: action, proposalId: payload, cli: sel.cli, model: sel.model, skillName: sel.skillName,
          projectPath: sel.projectPath,
        },
      },
      fx,
    );
  } catch (err) {
    console.error("interactionCreate error:", err);
  }
});

// Inbound reactions (#1284): additions only — a removal never undoes anything. Bean's own receipts,
// bots and unknown emoji stop in discordReaction; roles, targets and replays in core.
client.on("messageReactionAdd", (reaction, user) => {
  const ev = discordReaction(reaction, user, {
    botId: client.user?.id, ownerId: discordConfig.ownerId || undefined, ownerName: discordConfig.ownerName,
    place: () => {
      const ch = reaction.message.channel;
      if (!ch) return undefined;
      return ch.isDMBased() ? { conversationId: ch.id } : { conversationId: ch.id, scopeId: scopeOf(ch) };
    },
  });
  if (ev) bot.onReaction(ev).catch((err: unknown) => console.error("messageReactionAdd error:", err));
});

client.on("error", (err) => console.error("client error:", err));

// Desk ingress: the desktop app sends a turn into a catalogued conversation (core's onDeskTurn
// does the eligibility checks, then asks for the channel). A DM, thread or channel id all fetch
// to their channel; anything unsendable fails the echo, which refuses the turn.
// A desk-resume (Continue live) reopens the conversation's ended live session the same way.
// A desk-continue (Continue in Discord, #695) opens a thread under the picked channel — never the
// channel itself — and core catalogs it and carries the desktop chat over.
process.on("message", (raw) => {
  // The host's thread agent for a linked thread (#1585): owner lines there steer it on the host.
  const boundLive = parseBoundLive(raw);
  if (boundLive) {
    bot.onBoundLive(boundLive);
    return;
  }
  // Its card and replies (#1586), rendered in the linked thread.
  const boundEvent = parseBoundLiveEvent(raw);
  if (boundEvent) {
    bot.onBoundLiveEvent(boundEvent, async () => {
      const channel = await client.channels.fetch(boundEvent.conversationId);
      if (!channel?.isTextBased() || !("send" in channel)) throw new Error("channel not sendable");
      return { fx: effectsFor(channel) };
    });
    return;
  }
  // Continue from a plain chat (#1579): open a thread (or verify the one an earlier try opened) and link it.
  const link = parseDeskContinueLink(raw);
  if (link) {
    const thread = async (ownerId: string) => {
      const existing = link.threadId ? await client.channels.fetch(link.threadId) : undefined;
      const t = link.threadId
        ? linkableThread(existing?.isThread() ? existing : null, client.user, link.channelId)
        : await openContinueThread(await client.channels.fetch(link.channelId), client.user, link.title);
      return {
        threadId: t.id, mention: `<@${ownerId}>`, scopeId: scopeOf(t),
        fx: { ...effectsFor(t), post: async (text: string) => { await t.send(ownerOnly(ownerId, text)); } },
        quiet: quietPost((o) => t.send(o), chunkGroups),
      };
    };
    bot.onDeskContinueLink(link, thread, (r) => parentDeskAck(link.requestId, r))
      .catch((err: unknown) => console.error("desk link error:", err));
    return;
  }
  const cont = parseDeskContinue(raw);
  if (cont) {
    const openThread = async (ownerId: string) => {
      const thread = await openContinueThread(await client.channels.fetch(cont.channelId), client.user, cont.title);
      return {
        threadId: thread.id, mention: `<@${ownerId}>`, scopeId: scopeOf(thread),
        fx: { ...effectsFor(thread), post: async (text: string) => { await thread.send(ownerOnly(ownerId, text)); } },
        quiet: quietPost((o) => thread.send(o), chunkGroups),
      };
    };
    bot.onDeskContinue(cont, openThread, (r) => parentDeskAck(cont.requestId, r))
      .catch((err: unknown) => console.error("desk continue error:", err));
    return;
  }
  // Hand-over (#1589): the host takes an adopted thread's session this bot holds.
  const release = parseReleaseLive(raw);
  if (release) {
    bot.onReleaseLive(release).then((r) => parentReleaseAck(release.requestId, r), (err: unknown) => {
      console.error("release error:", err);
      parentReleaseAck(release.requestId, { refused: "no-record" });
    });
    return;
  }
  const req = parseDeskTurn(raw) ?? parseDeskResume(raw);
  if (!req) return;
  const effects = async () => {
    const channel = await client.channels.fetch(req.conversationId);
    if (!channel?.isTextBased() || !("send" in channel)) throw new Error("channel not sendable");
    return { fx: effectsFor(channel), scopeId: scopeOf(channel) };
  };
  const ack = (r: DeskAckResult): void => parentDeskAck(req.requestId, r);
  (req.type === "desk-turn" ? bot.onDeskTurn(req, effects, ack) : bot.onDeskResume(req, effects, ack))
    .catch((err: unknown) => console.error("desk request error:", err));
});

// chatopsServers.stop() (packages/host/src/chatops-servers.ts) sends SIGTERM with no other
// warning — mark any in-flight run interrupted (durable outbox notice to its conversation)
// before this process disappears, instead of just dying mid-run with the requester left hanging.
process.on("SIGTERM", () => {
  runs.interruptAll(); // synchronous — see its doc comment; safe to exit right after
  bot.interruptAwayPrepares(); // synchronous: stops a running prepare, marks it interrupted
  // The process exits next, so a cancel's SIGKILL escalation would never fire: kill every
  // delegate child now (codex gets a detached watchdog that outlives this process).
  killAllDelegates();
  // forceKillAll(), not stopAll(): stop()'s graceful SIGTERM-then-escalate dance schedules its
  // SIGKILL fallback on a setTimeout that would never fire before process.exit below runs,
  // leaving a permissions-bypassed child orphaned if it doesn't honor SIGTERM promptly.
  liveSessions.forceKillAll();
  process.exit(0);
});

client.once("clientReady", async () => {
  console.log(`@bean/discord logged in as ${client.user?.tag} (clis: ${clis().join(", ") || "none"})`);
  // Routing linked threads now: the host answers with every thread agent it holds (#1585).
  parentBoundReady();
  for (const guild of client.guilds.cache.values()) syncGuild(guild);
  // Every core keyword command, from the shared catalog; live-session too (core answers
  // "disabled" when no live-capable CLI is around).
  const commands = slashCommands();
  const app = client.application;
  if (!app) return;
  // guildId set → register to that one server (instant); else global (all guilds Bean is in,
  // ~1h first propagation). Registration silently no-ops if the bot lacks the
  // `applications.commands` OAuth scope — re-invite with that scope if commands never appear.
  if (discordConfig.guildId) {
    await app.commands.set(commands, discordConfig.guildId);
    console.log(`@bean/discord registered ${commands.length} slash command(s) to guild ${discordConfig.guildId}`);
  } else {
    await app.commands.set(commands);
    console.log(`@bean/discord registered ${commands.length} global slash command(s) (first propagation can take ~1h)`);
  }
});

// Routine digests: the main app enqueues outbox files; deliver them to their channel.
// Digest/notice delivery appends straight to the store, bypassing bot.onMessage — which is the
// only other place maybeCompact runs. Without this, a channel that only ever *receives* messages
// (an opted-in routine sink nobody replies in) grows unbounded and the first follow-up ships the
// whole pile. Fire-and-forget, same as bot.ts's call.
// `ownerDm` = the delivery's id when it provably went to the owner's own 1:1 DM: once the cutover is
// done it joins the main conversation instead (#998), so a member's digest never does.
// `mainTurnKey` = a Home post's copy (#1067): its main-log row is the post's own (`post:<id>`).
// `postKind` "pulse" / "reminder" = Bean's own check-in (#1157) / fired reminder (#1344): logged as
// Bean's turn, as the Home drain logs it. A thread bound to a desktop chat has one compactor (boundMainLog).
const appendDelivered = (conversationId: string, body: string, ownerDm?: string, mainTurnKey?: string, postKind?: OutboxMessage["kind"]): void =>
  appendDelivery(conversations, conversationId, body, { chat: converseChat, model: beanConfig.model },
    ownerDm !== undefined && shared.mainLog ? { mainLog: shared.mainLog, deliveryId: ownerDm } : undefined, mainTurnKey, postKind,
    bindingFor(dbFile(dir), "discord", conversationId) !== undefined);

// A failed sprout delivered (#1136): Bean's diagnosis turn, replying under the notice. In the
// background — the drain never waits on a model turn — and after the notice is in history.
const diagnose = (msg: OutboxMessage, channelId: string, noticeId: string | undefined): void => {
  if (!msg.diagnose || !msg.sprout || !msg.context) return;
  const sprout = msg.sprout;
  void (async () => {
    const channel = await client.channels.fetch(channelId);
    if (!channel?.isTextBased()) return;
    await bot.onSproutFailure({
      conversationId: channelId, deliveryId: msg.id, sprout, direct: channel.type === ChannelType.DM,
      ...(channel.type === ChannelType.DM ? {} : { scopeId: scopeOf(channel) }),
    }, effectsFor(channel, undefined, false, noticeId));
  })().catch((err: unknown) => console.error("outbox: sprout diagnosis failed:", outboxErrorLine(err)));
};

const OUTBOX_POLL_MS = 5_000;
// One owner notice for a given-up message. A failed owner DM gets none — that's the channel the
// notice would use, and the notice is itself an owner DM, so its own failure can't loop.
const onOutboxGiveUp = async (msg: OutboxMessage, err: unknown): Promise<void> => {
  console.error(`outbox: discord send gave up after ${OUTBOX_MAX_ATTEMPTS} attempts:`, outboxErrorLine(err));
  // A bound desk mirror (#1578) is reported to the host (the desk shows it), not the owner's DM.
  if (boundGiveUp(msg, parentMirrorStatus)) return;
  if (!msg.channel && !msg.userId) return;
  const target = msg.channel ? `<#${msg.channel}>` : `<@${msg.userId}>`;
  const reason = err instanceof Error ? err.message : String(err);
  await enqueueOutbox(outboxDir(beanDir()), {
    transport: "discord",
    body: `Couldn't deliver${msg.title ? ` "${msg.title}"` : " a message"} to ${target}: ${reason}`,
  }, () => randomUUID());
};
await recoverOutbox(outboxDir(beanDir()), "discord", onOutboxGiveUp);
setInterval(() => {
  void drainOutbox(outboxDir(beanDir()), "discord", async (msg) => {
    // displayBody present = an interrupted-run notice: msg.body carries the full instruction
    // (needed below so a later "retry" has context), too long to post as-is — show the short
    // version instead. Absent for plain messages (routine digests), which already are the
    // display text.
    const text = msg.displayBody ?? (msg.title ? `**${msg.title}**\n${msg.body}` : msg.body);
    // A sprout never DMs the owner, a non-member or a DM channel directly (#1221): dropped, not retried.
    const refuse = (why: string): void => console.error(`outbox: refused sprout "${msg.sprout ?? "?"}" delivery — ${why}`);
    if (!msg.channel) {
      const refused = sproutSinkRefusal(msg, discordConfig);
      if (refused) return refuse(refused);
      // No channel = DM `msg.userId` (a routine sink's `user`), else the owner (the default).
      const { channelId: dmChannelId, messageId, messageIds } = await deliverOutboxDm(msg, text, {
        ownerId: discordConfig.ownerId,
        fetchUser: (id) => client.users.fetch(id),
        groups: chunkGroups,
      });
      // Reminders, Pulse check-ins and sprout digests: what a reaction on them acts on (#1284).
      recordSent(dbFile(dir), messageIds.map((id) => ({ id })), outboxBeanMessage(msg));
      if (dmChannelId) {
        destinations.seen({ id: dmChannelId, type: ChannelType.DM }, client.users.cache.get(msg.userId ?? discordConfig.ownerId)?.displayName);
      }
      // No userId, or the owner's own = the owner's DM; any other user's DM never maps.
      const toOwner = !!discordConfig.ownerId && (!msg.userId || msg.userId === discordConfig.ownerId);
      if (msg.context && dmChannelId) appendDelivered(dmChannelId, msg.body, toOwner ? msg.id : undefined, msg.mainTurnKey, msg.kind);
      if (toOwner && dmChannelId) diagnose(msg, dmChannelId, messageId);
      return;
    }
    const out = await deliverOutboxChannel({ ...msg, channel: msg.channel }, text, {
      fetchChannel: async (id) => {
        const c = await client.channels.fetch(id);
        if (!c?.isTextBased() || !("send" in c)) throw new Error(`channel ${id} not sendable`);
        return c;
      },
      refusal: (type) => sproutSinkRefusal(msg, discordConfig, type),
      groups: chunkGroups,
      // A desk mirror (#1578) goes only to the thread its binding generation is still active on.
      activeGeneration: (id) => bindingFor(dbFile(dir), "discord", id)?.generation,
      report: parentMirrorStatus,
    });
    if ("stale" in out) return;
    if ("refused" in out) return refuse(out.refused);
    const { channel, sent } = out;
    recordSent(dbFile(dir), sent, outboxBeanMessage(msg));
    destinations.seen(channel);
    // A named destination can be the owner's own DM channel: that one maps too (#998).
    const ownerDm = channel.type === ChannelType.DM && !!discordConfig.ownerId && channel.recipientId === discordConfig.ownerId;
    if (msg.displayBody || msg.context) appendDelivered(msg.channel, msg.body, ownerDm ? msg.id : undefined, msg.mainTurnKey, msg.kind);
    diagnose(msg, msg.channel, sent.at(-1)?.id);
  }, onOutboxGiveUp).catch((err: unknown) => console.error("outbox: discord drain failed:", outboxErrorLine(err)));
}, OUTBOX_POLL_MS);

// Die with the desktop app that spawned us — see exitWhenOrphaned's doc comment. Discord
// binds no port, so a stale orphan doesn't announce itself with EADDRINUSE: it just stays
// logged in and answers alongside the new one.
exitWhenOrphaned();

await client.login(discordConfig.botToken);
