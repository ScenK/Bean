import {
  beanDir, ensurePrivateBeanDir, scratchDir, configFile, loadConfig, makeOpenAIConverse, projectBeanDir, dbFile,
  detectClis, type CliName, runDelegate, killAllDelegates, drainOutbox, recoverOutbox, enqueueOutbox, outboxErrorLine, OUTBOX_MAX_ATTEMPTS,
  type OutboxMessage, outboxDir, ownerDmRefs, buildTeamsBot, exitWhenOrphaned, type BotEffects, AmbientStore,
  ConversationStore, appendDelivery, ProposalStore, RunRegistry, parentActivitySink, parentDeskAck, parentSavedSink,
  parseDeskTurn, parseDeskResume, type DeskAckResult, watchCliModels, clisFile, LiveSessionProposalStore,
  LiveSessionRegistry, isLiveCli, findDelegateRun,
  makeRoles, dmAllowed, SproutRunProposalStore, parentSproutTrigger, parentSproutRunning, parentSproutExtend, parentSproutReplace, parentSproutPause, parentSproutOnce, processParentPort, sproutRunFacts,
  recordDestination, sharedBotDeps, type AmbientLine, MAX_IMAGES_PER_MESSAGE, outboxBeanMessage,
} from "@bean/core";
import { stripMentionsText, type IMessageActivity, type IMessageReactionActivity } from "@microsoft/teams.api";
import type { IActivityContext } from "@microsoft/teams.apps";
import express from "express";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { teamsCards } from "./cards.js";
import { addressedToBot } from "./addressing.js";
import { teamsDestinationRecorder, type TeamsChannelData } from "./destinations.js";
import { startDevtunnel } from "./devtunnel.js";
import { downloadImages, downloadUploadedImages, mayDownloadImages, UPLOAD_FALLBACK_NOTICE, uploadedFiles } from "./images.js";
import { bareChannelId, capturePlace, messageLink, cardActionOf, isDirect, placeOf, proactiveEffects, quoteMessageIdFor, refFor, refScope, sproutSinkRefusal } from "./proactive.js";
import { parseQuote } from "./replied-to.js";
import { deliveredAppend, loadTeamsConfig, teamsConfigFile } from "./teams-config.js";
import { createTeamsApp } from "./teams-app.js";
import { plainMentions, teamsText } from "./teams-text.js";
import { emojiReactor, refOf, sendTo, type ActivitiesFor, type ReactionsFor, type TeamsConversationRef } from "./teams-transport.js";
import { makeSentLog, TEAMS_REACTION, teamsReactions } from "./reactions.js";

const dir = beanDir();
ensurePrivateBeanDir(dir);
const builtinDir = process.env.BEAN_BUILTIN_DIR || projectBeanDir();
const teamsConfig = await loadTeamsConfig(teamsConfigFile(dir));
const beanConfig = await loadConfig(configFile(dir), dir);
if (!beanConfig.openaiApiKey) throw new Error("openaiApiKey missing in ~/.bean/config.json");

// Proactive delivery (outbox digests) needs a conversation ref per Teams conversation;
// persisted so a restart doesn't drop routines until someone mentions the bot again.
const conversationRefsFile = join(beanDir(), "teams-conversations.json");
let conversationRefs: Record<string, TeamsConversationRef> = {};
try {
  conversationRefs = JSON.parse(await readFile(conversationRefsFile, "utf8")) as typeof conversationRefs;
} catch { /* first run */ }

// Channel refs are keyed by the bare channel id (see proactive.ts's bareChannelId).
// Refs saved before channel keys went bare are keyed `...;messageid=`: re-key them.
for (const [key, ref] of Object.entries(conversationRefs)) {
  if (ref.conversation?.conversationType !== "channel" || !key.includes(";")) continue;
  delete conversationRefs[key];
  const id = bareChannelId(key);
  conversationRefs[id] ??= { ...ref, activityId: undefined, conversation: { ...ref.conversation, id } };
}

async function rememberConversation(ref: TeamsConversationRef): Promise<void> {
  const raw = ref.conversation?.id;
  if (!raw || !ref.conversation) return;
  const id = ref.conversation.conversationType === "channel" ? bareChannelId(raw) : raw;
  if (conversationRefs[id]) return;
  // activityId dropped: unused by the sends (they post to the conversation id), and kept out of the
  // file as before.
  conversationRefs[id] = { ...ref, activityId: undefined, conversation: { ...ref.conversation, id } };
  await mkdir(dirname(conversationRefsFile), { recursive: true });
  await writeFile(conversationRefsFile, JSON.stringify(conversationRefs, null, 2) + "\n", "utf8");
}

// What Bean sent, so a reaction on it resolves (#1285): replies (👍❤️👎), chime-ins (🤫), and
// outbox posts — fired reminders (⏰), Pulse check-ins with their one Seed (✅), sprout digests.
const sentLog = makeSentLog(dbFile(dir));
const recordReply = (id: string, text: string): void => sentLog.record(id, { kind: "reply" }, text);

// Named-destination discovery (#685): every conversation Bean reads a message in (addressed or
// ambient, via the manifest's RSC read permissions) or delivers to, with the names channelData
// carries (the stored refs above don't keep them).
const destinations = teamsDestinationRecorder((seen) => recordDestination(dbFile(dir), seen));

// Re-scanned per call so a CLI installed after the bot started is picked up.
const clis = (): CliName[] => detectClis().filter((c) => !beanConfig.disabledClis.includes(c));
// Live: an edit to ~/.bean/clis.json refills this array in place (watchCliModels).
const { cliModels } = await watchCliModels(clisFile(builtinDir), clisFile(dir));
const runs = new RunRegistry(runDelegate, { dir, botKind: "teams", onActivity: parentActivitySink, proseOnly: true });
// Kept as its own reference (not just inline in buildTeamsBot's deps) so the outbox delivery
// loop below can append an interrupted-run notice to the same history bot.onMessage reads —
// otherwise a later "retry" in this conversation has no idea what it's retrying.
// Hoisted out of the bot deps so the outbox loop's compaction can reuse the same client.
const converseChat = makeOpenAIConverse(beanConfig.openaiApiKey);
// onChange tells the desktop app a history changed (a conversation id only, never text).
const conversations = new ConversationStore(dbFile(dir), { onChange: parentSavedSink });
// Hoisted (not inline in deps) so the /api/messages handler can check `has()` to capture
// steer messages for a bound session, and the SIGTERM handler can kill them. Mirrors Discord.
const liveSessions = new LiveSessionRegistry(undefined, { dir, onActivity: parentActivitySink, surface: "teams", proseOnly: true });
// Hosts delegates not tied to a project (a Jira ticket, research); spawn needs the cwd to exist.
const scratchPath = scratchDir(dir);
mkdirSync(scratchPath, { recursive: true });

const roles = makeRoles({
  dbPath: dbFile(dir), surface: "teams",
  ownerId: teamsConfig.ownerId, ownerName: teamsConfig.ownerName, allowGuestDms: teamsConfig.allowGuestDms,
});
// No owner = setup mode (fail closed): everyone is a guest; `whoami` shows the ids to configure.
if (!teamsConfig.ownerId) console.warn("teams: no ownerId in teams.json — everyone is a guest. Send `whoami` to Bean, then set ownerId.");

const shared = sharedBotDeps({
  dir, builtinDir, surface: "teams", config: beanConfig, desktopNotify: process.env.BEAN_DESKTOP_NOTIFY === "1",
});
const bot = buildTeamsBot({
  ...shared,
  chat: converseChat,
  detectClis: clis,
  cliModels,
  runs,
  proposals: new ProposalStore(),
  conversations,
  liveSessions,
  liveSessionProposals: new LiveSessionProposalStore(),
  // Same rule as Discord: on whenever a live-capable CLI (claude, codex, opencode or agy) is detected and not
  // disabled. The Teams sink posts/edits via the proactive path (postCard below) so streamed
  // turns land after the triggering turn ends.
  liveSessionsEnabled: () => clis().some(isLiveCli),
  findDelegateRun: (sessionId) => findDelegateRun(dbFile(dir), sessionId),
  scratchPath,
  // Away-mode prepares (#909): read-only plan runs, results only in bean.db.
  awayPrepareRun: runDelegate,
  cards: teamsCards,
  roles,
  // Digests reach a channel/group chat via scopeOf's keys, or the owner's 1:1 (no channel).
  routines: {
    ...shared.routines,
    // Nobody: `user` sinks are Discord-only, and the owner hears through feedBrain (#1221).
    recipients: async () => [],
    // Standalone or once the host is gone it refuses (#1236): no raw end-date writes from a bot.
    extend: parentSproutExtend(),
    pause: parentSproutPause(),
    runOnce: parentSproutOnce(),
    replace: parentSproutReplace(),
    // Spawned by the desktop app (its scheduler host): a sprout-run tap asks the app over IPC
    // (#637). A standalone Teams server has no scheduler, so it never offers runs.
    ...(processParentPort.connected() ? {
      sprouts: {
        trigger: parentSproutTrigger(), facts: (r) => sproutRunFacts(dbFile(dir), r), proposals: new SproutRunProposalStore(),
        running: parentSproutRunning(),
      },
    } : {}),
  },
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
  liveSessions.forceKillAll(); // don't orphan live `claude -p` process groups on shutdown
  process.exit(0);
});

// Ambient (non-mention) channel messages only reach /api/messages if the Teams app manifest
// grants the RSC permission ChannelMessage.Read.Group — see packages/teams/README.md.
const ambient = new AmbientStore(dbFile(dir));

/** Users @mentioned in this activity, minus the bot — feeds core's `+driver`/`-driver` and
 * `add-admin`/`remove-admin`. Only `29:` user ids: tag and channel mentions are not people. */
function mentionedUsers(a: IMessageActivity): { id: string; name: string }[] {
  return (a.entities ?? [])
    .filter((e) => e.type === "mention")
    .map((e) => (e as { mentioned?: { id?: string; name?: string } }).mentioned)
    .filter((m): m is { id: string; name?: string } => !!m?.id && m.id.startsWith("29:") && m.id !== a.recipient.id)
    .map((m) => ({ id: m.id, name: m.name ?? "someone" }));
}

/** A plain post into this activity's own conversation (a channel reply stays in its post), on the
 * activity's own service URL. Plain text never pings on Teams (that needs a mention entity). */
function postHere(a: IMessageActivity): (text: string) => Promise<void> {
  return proactiveEffects(refOf(a), activitiesFor).post;
}

/** The ambient line core reads for an un-addressed message (and, addressed, its away check).
 * `text` is the sender's own words (quote split out). Tagged ids are the explicit `29:` user
 * mentions; a quote's preview carries no mention entities. */
function lineOf(a: IMessageActivity, text: string): AmbientLine {
  return {
    fromId: a.from.id, fromAltId: a.from.aadObjectId, name: a.from.name ?? "someone",
    text, at: Date.now(), bot: a.from.role === "bot",
    taggedIds: mentionedUsers(a).map((m) => m.id),
    ...(a.id ? { messageId: a.id, link: messageLink(a.conversation, a.id, a.channelData) } : {}),
  };
}

/** Admin scope: the bare channel id for channel posts (not the thread), the group chat's id for
 * group chats. Personal chats have none. */
function scopeOf(a: IMessageActivity): string | undefined {
  return refScope({ conversation: a.conversation });
}

/** Effects bound to the incoming turn's conversation, all posted on its own service URL (never
 * `ctx.send`/`ctx.reply`, which would target the reply to a `/` pick — see proactiveEffects).
 * In a group or meeting chat `reply` quotes the triggering message (quoteMessageIdFor). */
function effectsFor(a: IMessageActivity): BotEffects {
  const ref = refOf(a);
  void rememberConversation(ref);
  return proactiveEffects(ref, activitiesFor, quoteMessageIdFor(a), recordReply);
}

async function onMessage(ctx: IActivityContext<IMessageActivity>): Promise<void> {
  const a = ctx.activity;
  const fx = effectsFor(a);
  try {
    await handleMessage(ctx, fx);
  } catch (error) {
    console.error("turn error:", error);
    await fx.reply("Something went wrong handling that message.").catch(() => {});
  }
}

async function handleMessage(ctx: IActivityContext<IMessageActivity>, fx: BotEffects): Promise<void> {
  const a = ctx.activity;
  const value = a.value as Record<string, string> | undefined;
  if (value?.beanAction) {
    await bot.onCardAction(cardActionOf(a, value), fx);
    return;
  }
  // A quote-reply's quoted message is context, never input: split it out of the typed words.
  // Only Bean's own mention is stripped; other people's stay for plainMentions/mentionedUsers.
  const quoted = parseQuote(a, stripMentionsText(a, { accountId: a.recipient.id }) ?? a.text?.trim() ?? "");
  const { repliedTo } = quoted;
  const text = plainMentions(quoted.text, a.entities);
  // A live session bound to this conversation is its own authorization boundary: forward every
  // message (mention or not) so allowed drivers can steer/stop it — core's onMessage decides
  // who may. Mirrors the Discord surface's `capturing` bypass.
  const liveRun = liveSessions.generation(a.conversation.id);
  const capturing = liveRun !== undefined;
  // Never throws.
  const recordSeen = (): Promise<void> => destinations.seen(refOf(a), a.channelData as TeamsChannelData | undefined,
    async (id) => (await ctx.api.meetings.getById(id)).details?.title);
  if (!addressedToBot(a, `28:${teamsConfig.botAppId}`) && !capturing) {
    // Catalog the conversation from plain chatter too, so naming it never needs an @mention.
    // Never a DM here (personal chats are always addressed), so no guest-DM gate applies.
    await recordSeen();
    // Not for Bean — remember it as context for a later mention, but don't reply.
    if (!text) return;
    ambient.append(a.conversation.id, { fromName: a.from.name ?? "someone", text, at: Date.now() });
    // Channel/group chatter may earn a text-only chime-in (if `chatty on` in its scope); personal
    // chats have no scope and never chime in.
    const scopeId = scopeOf(a);
    if (scopeId) {
      const conv = a.conversation.id;
      // An emoji-only chime-in (#1283) lands on this message: core fires the fx of the newest one,
      // and drops the reaction when anything newer arrived. Never on a bot's or a targeted message.
      const chimeReact = a.from.role === "bot" || a.recipient.isTargeted === true ? undefined
        : emojiReactor({ serviceUrl: a.serviceUrl, conversationId: conv, activityId: a.id }, reactionsFor);
      bot.onAmbient(conv, scopeId, {
        fetchRecent: async (sinceMs) => ambient.since(conv, sinceMs), post: postHere(a),
        // Recorded so 🤫 on it hushes the channel (#1285).
        postChimeIn: proactiveEffects(refOf(a), activitiesFor, undefined, (id, t) => sentLog.record(id, { kind: "chime-in" }, t)).post,
        ...(chimeReact ? { reactLatest: (e) => chimeReact(TEAMS_REACTION[e]) } : {}),
      }, {
        // Household memory capture (#463): the id gates (role), the name only labels a saved fact.
        // `text` already has any quote-reply split out (parseQuote).
        ...lineOf(a, text), place: capturePlace({ conversation: a.conversation, bot: a.recipient }),
      });
    }
    return;
  }
  // A `/` pick in a shared chat arrives `personal` but targeted: not a DM (see isDirect).
  const place = placeOf({ conversation: a.conversation, bot: a.recipient });
  const direct = place.kind === "dm";
  // Tagging Bean and the owner: the normal answer below, plus the away record + line (#904).
  // A live session here bypasses it (documented gap). Never rejects.
  if (!direct && !capturing && text) void bot.onAwayTag(a.conversation.id, lineOf(a, text), postHere(a));
  // Role before any paid pre-work: a non-owner DM with guest DMs off gets core's one fixed
  // line (or a whoami answer), so its images are never downloaded.
  const role = roles.roleOf({ fromId: a.from.id, fromAltId: a.from.aadObjectId, scopeId: direct ? undefined : scopeOf(a) });
  const dmBlocked = direct && !dmAllowed(role, roles);
  // Downloaded only after the addressing gate: ambient channel images must not cost
  // token-authenticated fetches for messages Bean immediately discards. In a captured
  // conversation only someone who may steer the session (core's `steers`) pays for them;
  // they're staged for the agent by path.
  const canDownload = mayDownloadImages({
    dmBlocked, capturing, role, canSteer: () => liveSessions.canSteer(a.conversation.id, a.from.id),
  });
  const inline = canDownload ? await downloadImages(ctx.files) : [];
  // Paperclip uploads: real 1:1 DMs only (a `/` pick in a shared chat is not `direct`).
  const uploads = canDownload ? uploadedFiles(a.attachments) : [];
  const uploaded = await downloadUploadedImages(uploads, { direct, max: MAX_IMAGES_PER_MESSAGE - inline.length });
  const images = [...inline, ...uploaded];
  if (uploads.length > 0 && images.length === 0) {
    await postHere(a)(UPLOAD_FALLBACK_NOTICE).catch((err) => console.error("teams upload notice failed:", err instanceof Error ? err.message : err));
  }
  // An image-only message still gets a turn; pure empty messages stay ignored.
  // A blocked DM still reaches core (as "(image)") so its one refusal line is sent.
  if (!text && images.length === 0 && !dmBlocked) return;
  const mentions = mentionedUsers(a);
  // What a delegate's outcome quotes (#1295/#1296): the same anchor this turn's reply quotes.
  const quoteId = quoteMessageIdFor(a);
  fx.fetchRecent = async (sinceMs) => ambient.since(a.conversation.id, sinceMs);
  // Teams clears the typing indicator quickly; resend while onMessage is still working.
  // Fire-and-forget (caught): a failed ping must never fail or crash the turn.
  fx.sendTyping?.();
  const typing = setInterval(() => fx.sendTyping?.(), 5000);
  try {
    await bot.onMessage(
      {
        // A steer sends only what was typed: an image-only one is just its path lines.
        conversationId: a.conversation.id, text: text || (capturing && images.length > 0 ? "" : "(image)"), repliedTo,
        ...(quoteId ? { replyToId: quoteId } : {}),
        images: images.length > 0 ? images : undefined, liveRun,
        fromId: a.from.id, fromAltId: a.from.aadObjectId, fromName: a.from.name ?? "someone",
        scopeId: scopeOf(a), direct,
        mentions, mentionedIds: mentions.map((m) => m.id),
        channelName: place.title,
      },
      fx,
    );
  } finally {
    clearInterval(typing);
    if (!dmBlocked) await recordSeen();
  }
}

/** Inbound reactions (#1285): additions only, on Bean's own messages (all Teams delivers). Bean's
 * receipts, bots and unknown types stop in teamsReactions; roles, targets and replays in core. */
async function onReaction(ctx: IActivityContext<IMessageReactionActivity>): Promise<void> {
  const events = teamsReactions(ctx.activity, { ownerId: teamsConfig.ownerId, ownerName: teamsConfig.ownerName, reactionsFor, sentText: sentLog.text });
  for (const ev of events) await bot.onReaction(ev).catch((err: unknown) => console.error("messageReaction error:", err));
}

const expressApp = express();
// Registers the JWT-validated POST /api/messages on expressApp; listen() below stays Bean's own.
const teamsApp = createTeamsApp(teamsConfig, expressApp, onMessage, onReaction);
// Each send goes to the ref's own regional service URL with the app's bot token.
const activitiesFor: ActivitiesFor = (serviceUrl, conversationId) =>
  teamsApp.api.clone({ serviceUrl }).conversations.activities(conversationId);
const reactionsFor: ReactionsFor = (serviceUrl) => teamsApp.api.clone({ serviceUrl }).reactions;
await teamsApp.initialize();

// Desk ingress: the desktop app sends a turn into a catalogued conversation (core's onDeskTurn
// does the eligibility checks, then asks for the effects). No turn context, so every effect is
// proactive on the stored ref; a conversation Bean never saw has none and fails the echo, which
// refuses the turn (`post-failed`).
// A desk-resume (Continue live) reopens the conversation's ended live session the same way.
process.on("message", (raw) => {
  const req = parseDeskTurn(raw) ?? parseDeskResume(raw);
  if (!req) return;
  const effects = async () => {
    const ref = refFor(conversationRefs, req.conversationId);
    if (!ref) throw new Error("no conversation reference");
    return { fx: proactiveEffects(ref, activitiesFor, undefined, recordReply), scopeId: refScope(ref) };
  };
  const ack = (r: DeskAckResult): void => parentDeskAck(req.requestId, r);
  (req.type === "desk-turn" ? bot.onDeskTurn(req, effects, ack) : bot.onDeskResume(req, effects, ack))
    .catch((err: unknown) => console.error("desk request error:", err));
});

// Die with the desktop app that spawned us — see exitWhenOrphaned's doc comment.
exitWhenOrphaned();

// Opt-in public reachability: a startup failure (bad creds, no CLI) throws here, so Settings
// shows it instead of a "running" bot nobody can reach.
if (teamsConfig.devtunnel) {
  await startDevtunnel(teamsConfig.devtunnel, teamsConfig.port, {
    tenantId: teamsConfig.tenantId, clientId: teamsConfig.botAppId, secret: teamsConfig.botAppPassword,
  });
}

let bindFailed = false;
const server = expressApp.listen(teamsConfig.port, () => {
  // Deferred, and guarded: node runs this callback even when the bind is about to fail with
  // EADDRINUSE (it emits "listening" first, then "error"), so logging synchronously here
  // claims we're serving when we're seconds from exiting. The error lands before this
  // setImmediate, so bindFailed is already true by then.
  setImmediate(() => {
    if (bindFailed) return;
    console.log(`@bean/teams listening on :${teamsConfig.port} (clis: ${clis().join(", ") || "none"})`);
  });
});
// Without this the bind failure is invisible: the tray still shows Teams "running" while an
// older server owns the port and answers every message with whatever code it booted with.
server.on("error", (err: NodeJS.ErrnoException) => {
  bindFailed = true;
  console.error(
    err.code === "EADDRINUSE"
      ? `port ${teamsConfig.port} is already in use — another Bean Teams server is still running.`
      : `server error: ${err.message}`,
  );
  process.exit(1);
});

// Routine digests: the main app enqueues outbox files; deliver them via a proactive message.
// Digest/notice delivery appends straight to the store, bypassing bot.onMessage — which is the
// only other place maybeCompact runs. Without this, a channel that only ever *receives* messages
// (an opted-in routine sink nobody replies in) grows unbounded and the first follow-up ships the
// whole pile. Fire-and-forget, same as bot.ts's call.
// `ownerDm` = the delivery's id when it provably went to the owner's own 1:1 DM: once the cutover is
// done it joins the main conversation instead (#998), so a member's digest never does.
// `mainTurnKey` = a Home post's copy (#1067): its main-log row is the post's own (`post:<id>`).
// `postKind` "pulse" / "reminder" = Bean's own check-in (#1157) / fired reminder (#1344): logged as
// Bean's turn, as the Home drain logs it.
const appendDelivered = (conversationId: string, body: string, ownerDm?: string, mainTurnKey?: string, postKind?: OutboxMessage["kind"]): void =>
  appendDelivery(conversations, conversationId, body, { chat: converseChat, model: beanConfig.model },
    ownerDm !== undefined && shared.mainLog ? { mainLog: shared.mainLog, deliveryId: ownerDm } : undefined, mainTurnKey, postKind);

const OUTBOX_POLL_MS = 5_000;
// One owner-DM notice for a given-up channel message. A failed owner DM gets none — the notice
// would ride that same path, and being an owner DM itself, its own failure can't loop.
const onOutboxGiveUp = async (msg: OutboxMessage, err: unknown): Promise<void> => {
  console.error(`outbox: teams send gave up after ${OUTBOX_MAX_ATTEMPTS} attempts:`, outboxErrorLine(err));
  if (!msg.channel) return;
  const reason = err instanceof Error ? err.message : String(err);
  await enqueueOutbox(outboxDir(beanDir()), {
    transport: "teams",
    body: `Couldn't deliver${msg.title ? ` "${msg.title}"` : " a message"} to conversation ${msg.channel}: ${reason}`,
  }, () => randomUUID());
};
await recoverOutbox(outboxDir(beanDir()), "teams", onOutboxGiveUp);
setInterval(() => {
  void drainOutbox(outboxDir(beanDir()), "teams", async (msg) => {
    // displayBody present = an interrupted-run notice: msg.body carries the full instruction
    // (needed below so a later "retry" has context), too long to post as-is — show the short
    // version instead. Absent for plain messages (routine digests), which already are the
    // display text.
    const text = msg.displayBody ?? (msg.title ? `**${msg.title}**\n\n${msg.body}` : msg.body);
    // No channel = DM the owner directly: their personal (1:1) conversation(s) only, never
    // another user's who once DMed the bot (the default delivery mode). A specific channel
    // targets one known conversation.
    // A channel target resolves via its bare id but is sent to exactly the id given: bare =
    // new post in the channel, `;messageid=` = reply in that thread (e.g. an interrupted run).
    const known = msg.channel ? refFor(conversationRefs, msg.channel) : undefined;
    // A sprout never DMs anyone on Teams (#1221): dropped with a log line, not retried.
    const refused = sproutSinkRefusal(msg, known);
    if (refused) {
      console.error(`outbox: refused sprout "${msg.sprout ?? "?"}" delivery — ${refused}`);
      return;
    }
    const targets = msg.channel
      ? (known ? [known] : [])
      : ownerDmRefs(conversationRefs, teamsConfig.ownerId);
    // Thrown = retried later: the conversation may become known once someone messages the bot.
    if (targets.length === 0) {
      throw new Error(msg.channel
        ? `unknown teams conversation ${msg.channel} (mention the bot there once first)`
        : teamsConfig.ownerId
          ? "no known personal Teams conversation with the owner yet (DM the bot once first)"
          : "no ownerId in teams.json (set it to your Teams user id or AAD object id)");
    }
    let lastErr: unknown;
    let delivered = false;
    for (const ref of targets) {
      try {
        const posted = { id: await sendTo(ref, activitiesFor, { type: "message", text: teamsText(text) }) || undefined };
        delivered = true;
        sentLog.record(posted.id, outboxBeanMessage(msg), text);
        destinations.delivered(ref);
        // Per-target, because a DM fanout has no msg.channel to append to.
        const save = ref.conversation?.id ? deliveredAppend(msg, ref.conversation, text, posted.id) : null;
        if (save === "missing-id") console.error(`outbox: teams post to ${ref.conversation?.id} returned no id; digest not saved`);
        // The owner's own 1:1 (by the ref's user, `29:` or AAD id) — never a member's or a shared chat.
        else if (save) {
          const ownerDm = ownerDmRefs({ ref }, teamsConfig.ownerId).length > 0;
          appendDelivered(save.key, save.body, ownerDm ? msg.id : undefined, msg.mainTurnKey, msg.kind);
          // A failed sprout (#1136): Bean's diagnosis in the notice's thread (`save.key` is the post's
          // reply chain in a channel), in the background; a member's DM never gets one.
          const at = refFor({ [save.key]: ref }, save.key);
          const scopeId = refScope(ref);
          if (msg.diagnose && msg.sprout && at && (ownerDm || !isDirect(ref))) {
            bot.onSproutFailure({
              conversationId: save.key, deliveryId: msg.id, sprout: msg.sprout, direct: isDirect(ref), ...(scopeId ? { scopeId } : {}),
            }, proactiveEffects(at, activitiesFor, undefined, recordReply)).catch((err: unknown) => console.error("outbox: sprout diagnosis failed:", outboxErrorLine(err)));
          }
        }
      } catch (err) {
        console.error("outbox: teams send failed:", outboxErrorLine(err));
        lastErr = err;
      }
    }
    if (!delivered) throw lastErr;
  }, onOutboxGiveUp).catch((err: unknown) => console.error("outbox: teams drain failed:", outboxErrorLine(err)));
}, OUTBOX_POLL_MS);
