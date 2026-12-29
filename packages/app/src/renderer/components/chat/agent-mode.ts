import type { AvailableModel, CliName, KeyedTurn, LiveCli, Project } from "@bean/core";
import { normalizeModelSelection, pickEffort } from "@bean/core/models";
import type { HandoffItem, LiveEvent } from "@bean/host";
import type { CloseTurn } from "@bean/host";
import { AGENT_NAMES } from "../../shared/AgentAvatar.js";
import { agentQuoted, quoteBlock } from "./quote.js";
import { newId, userLiveFor, userTargets, withoutPending, type AgentCursor, type AgentId, type ChatItem, type UserItem } from "../../shared/chat-types.js";
import { cardRecord, COORDINATION_WORDS, runEndState, type CardRecordState } from "@bean/core/card-record";
import { headTail, memoryLoopback, postTurn } from "@bean/core/prompt";
import { HANDOFF_CAPS } from "@bean/core/handoff";
import { RUN_ONCE_UNKNOWN } from "@bean/core/sprout-trigger";
import { documentMarker } from "@bean/core/text-document";
import { activePlan } from "./chat-cards.js";
import { IMAGE_PLACEHOLDER, isOutcomeTurn, SPROUT_UNKNOWN } from "./chat-thread.js";

// Agent mode's pure pieces — the shared history mapper and the live-event reducer —
// kept out of ChatWindow so they test without a DOM. See .memory/project-live-sessions.md.

// Renderer copy of core's LIVE_CLIS (node-free bundle rule: types only from the barrel).
export const LIVE_AGENTS: readonly LiveCli[] = ["claude", "codex", "opencode", "agy"];
export const isLiveAgent = (a: unknown): a is LiveCli => LIVE_AGENTS.includes(a as LiveCli);

/** The opening handoff's item cap — for the placeholder's count. */
export const HANDOFF_ITEMS = HANDOFF_CAPS.items;
/** Renderer copy of live-tasks' CARRY_ITEMS — Continue in Discord's count (an upper bound: the char cap may carry fewer). */
export const CARRY_ITEMS = 60;
/** An agent's final, as Bean's history sees it (head+tail past it). */
export const AGENT_FINAL_CHARS = 16_000;
/** An agent's final as memory extraction's (non-citable) context. */
const MEMORY_FINAL_CHARS = 1000;
export const TAIL_LINES = 30;
/** Heads a spun-off task chat's gathered context in an agent handoff (#1329). */
export const TASK_BACKGROUND = "(Background Bean gathered from my main chat when this task chat opened — context only, not a request.)";

type ChatStatus = "idle" | "working" | "done" | "error";
/** Who the chat header shows (#794): Bean while Bean's own turn runs, else the open live session's
 * agent (working while it runs or stops; model/effort = its launch picks), else Bean with its own
 * status and model. */
export function chatHeader(p: {
  live?: { agent: LiveCli; model?: string; effort?: string; busy: boolean; stopping?: boolean };
  status: ChatStatus;
  model: string;
}): { agent: AgentId; status: ChatStatus; model?: string; effort?: string } {
  const { live, status, model } = p;
  if (status === "working" || !live) return { agent: "bean", status, model };
  return {
    agent: live.agent,
    status: live.busy || live.stopping ? "working" : "idle",
    ...(live.model ? { model: live.model } : {}),
    ...(live.effort ? { effort: live.effort } : {}),
  };
}

/** An agent's open session, as the roster and Stop see it. */
export interface OpenAgent { agent: LiveCli; busy: boolean }

/** Who Stop / Esc Esc ends (#1453): the addressee while its turn runs (Bean's own turn when Bean is
 * addressed), else the one agent working, else Bean's turn. Several agents working elsewhere = none of
 * them — each roster chip has its own Stop. */
export function stopWho(mode: AgentId, open: readonly OpenAgent[], beanBusy: boolean): AgentId | undefined {
  const busy = open.filter((l) => l.busy).map((l) => l.agent);
  if (mode === "bean" ? beanBusy : busy.includes(mode)) return mode;
  if (busy.length === 1) return busy[0];
  return beanBusy ? "bean" : undefined;
}

/** An agent's badge in the `@` menu (#1453): its turn running, its session open, a recorded session
 * `@agent` would reopen, or a fresh start. `here` = the chat's project (chat terms, "" = scratch): a
 * session recorded elsewhere — or with no project, in a scratch chat — starts fresh (sendToAgent). */
export type AgentState = "working" | "open" | "resumable" | "new";
export function agentStates(agents: readonly LiveCli[], open: readonly OpenAgent[], items: readonly ChatItem[], rejected: ReadonlySet<string>, here: string): Partial<Record<LiveCli, AgentState>> {
  return Object.fromEntries(agents.map((a) => {
    const l = open.find((o) => o.agent === a);
    const found = l ? undefined : resumableReceipt(items, a, rejected);
    const resumes = !!found && (found.project === undefined ? here !== "" : found.project === here);
    return [a, l ? (l.busy ? "working" : "open") : resumes ? "resumable" : "new"];
  }));
}

/** `<A> is also working in this project` (#1453): the agents other than the addressee whose turn runs
 * now — every open session shares the chat's one project. */
export function alsoWorking(mode: AgentId, open: readonly OpenAgent[]): string | undefined {
  const names = open.filter((l) => l.busy && l.agent !== mode).map((l) => AGENT_NAMES[l.agent]);
  if (!isLiveAgent(mode) || !names.length) return undefined;
  return `${names.join(" and ")} ${names.length === 1 ? "is" : "are"} also working in this project.`;
}

/** The engine a hand-off offer starts: Claude Code when it's enabled, else the first enabled live agent. */
export function offerAgent(enabled: readonly CliName[]): LiveCli | undefined {
  return enabled.includes("claude") ? "claude" : LIVE_AGENTS.find((a) => enabled.includes(a));
}

/** One agent's chip picks, remembered per agent (#612). `project`: undefined = keep the window's,
 * "" = scratch. `model`: concrete id from clis.json. `efforts`: remembered effort per model id. */
export type AgentPick = { project?: string; model?: string; efforts?: Record<string, string> };
export type AgentPicks = Partial<Record<LiveCli, AgentPick>>;

/** Model-memory keys. The model key is shared with chatops (bot.ts liveModelKey), so a pick on one
 * surface is the next default on the other; project and effort keys are desktop-only — chatops'
 * global `live:project` is never read or written here. */
export const liveModelKey = (cli: LiveCli): string => `live:model:${cli}`;
export const liveProjectKey = (cli: LiveCli): string => `desktop:live:project:${cli}`;
export const liveEffortKey = (cli: LiveCli, model: string): string => `desktop:live:effort:${cli}:${model}`;

/** The models the chip offers an agent: clis.json's, for that CLI. */
export const agentModels = (models: readonly AvailableModel[], agent: LiveCli): AvailableModel[] =>
  models.filter((m) => m.availableOn.includes(agent));

/** A picked/remembered model the agent still offers (normalizing legacy `effortIds` values like
 * `"gemini-4-neon-high"` → `"gemini-4-neon"`); anything stale falls back to the CLI's first
 * configured model, and undefined only when the CLI lists no models in clis.json. */
export const validModel = (models: readonly AvailableModel[], agent: LiveCli, model: string | undefined): string | undefined =>
  normalizeModelSelection(models, agent, model).model ?? agentModels(models, agent)[0]?.id;

/** Resolves an agent's concrete `(model, effort)` pair: remembered/chosen model (else first
 * configured model), and effort (chosen → remembered for that model → implied from legacy id →
 * model's `defaultEffort` → first offered effort; undefined when the model has no efforts). */
export function resolveAgentSelection(
  models: readonly AvailableModel[],
  agent: LiveCli,
  pickedModel: string | undefined,
  pickedEffort?: string,
  rememberedEfforts?: Record<string, string>,
): { model?: string; effort?: string } {
  const norm = normalizeModelSelection(models, agent, pickedModel);
  const model = norm.model ?? agentModels(models, agent)[0]?.id;
  if (!model) return {};
  const effort = pickEffort(
    models,
    agent,
    model,
    pickedEffort,
    rememberedEfforts?.[model] ?? norm.effort,
  );
  return { model, ...(effort ? { effort } : {}) };
}

/** A remembered project to restore: a removed one becomes scratch; undefined = keep the window's. */
// The chat's project gate (#1511): a live agent never launches into a project you haven't seen.
// `established` = the chat's live destination ("" = scratch); `unset` may carry a suggestion (the
// last-used one) that the picker offers first but nothing launches into on its own.
export type ProjectState =
  | { status: "unset"; suggestion?: string }
  | { status: "established"; path: string };
export type ProjectsStatus = "loading" | "loaded" | "error";
export type ProjectGate = "ready" | "loading" | "error" | "pick";
/** The composer's send contract: it clears the draft, images and quote only on `sent`. `hint` = the
 * composer's inline line for a held send (#1512's multi-`@` pre-flight). */
export type SendVerdict = { kind: "sent" } | { kind: "held"; reason: "gate" | "blocked"; hint?: string };
export const SENT: SendVerdict = { kind: "sent" };
/** What a send that would start `liveTargets` must wait for. Precedence is the contract (see
 * .memory/convention-project-gate.md): open sessions pin the project, an explicit Use Scratch beats a
 * failed catalog, the catalog must be in, an established configured project (or scratch) goes, no
 * projects at all means scratch, else pick. */
export function projectGate(input: {
  liveTargets: readonly LiveCli[];
  openCount: number;
  reusingExistingOnly: boolean;
  state: ProjectState;
  projectsStatus: ProjectsStatus;
  projects: readonly Project[];
  explicitScratchOverride?: boolean;
}): ProjectGate {
  const { liveTargets, openCount, reusingExistingOnly, state, projectsStatus, projects } = input;
  if (liveTargets.length === 0 || openCount > 0 || reusingExistingOnly) return "ready";
  if (input.explicitScratchOverride) return "ready";
  if (projectsStatus !== "loaded") return projectsStatus;
  if (state.status === "established" && (state.path === "" || projects.some((p) => p.path === state.path))) return "ready";
  if (projects.length === 0) return "ready";
  return "pick";
}

export type PickerOption = { label: string; action: { kind: "project"; path: string } | { kind: "retry" } | { kind: "scratch" } };
/** The inline picker's choices: the last-used project first (Enter takes it), the others, then
 * scratch; a failed catalog offers Retry and Use Scratch; a loading one nothing (Enter does nothing). */
export function projectPickerOptions(status: ProjectsStatus, projects: readonly Project[], state: ProjectState): PickerOption[] {
  if (status === "loading") return [];
  if (status === "error") return [{ label: "Retry", action: { kind: "retry" } }, { label: "Use Scratch", action: { kind: "scratch" } }];
  const suggested = state.status === "unset" ? projects.find((p) => p.path === state.suggestion) : undefined;
  return [
    ...(suggested ? [{ label: `${suggested.name} · last used ↵`, action: { kind: "project" as const, path: suggested.path } }] : []),
    ...projects.filter((p) => p !== suggested).map((p) => ({ label: p.name, action: { kind: "project" as const, path: p.path } })),
    { label: "Scratch", action: { kind: "project", path: "" } },
  ];
}

/** Where the next live start runs: the established project, else scratch ("") — a suggestion is
 * never launched into (the gate makes you pick it). */
export const projectPathOf = (state: ProjectState): string => (state.status === "established" ? state.path : "");

export const validProject = (projects: readonly { path: string }[], project: string | undefined): string | undefined =>
  project === undefined || project === "" || projects.some((p) => p.path === project) ? project : "";

/** What a hand-off offer's Start launches — the card shows the same. A registered project in the
 * offer wins, else the agent's remembered one (else scratch); the model and effort are the agent's
 * remembered ones (falling back to the CLI's first configured model and default effort). */
export function offerLaunch(
  offerPath: string, agent: LiveCli, picks: AgentPicks, projects: readonly { path: string }[], models: readonly AvailableModel[],
): { projectPath: string; model?: string; effort?: string } {
  const pick = picks[agent];
  const projectPath = projects.some((p) => p.path === offerPath) ? offerPath : validProject(projects, pick?.project) ?? "";
  const { model, effort } = resolveAgentSelection(models, agent, pick?.model, undefined, pick?.efforts);
  return { projectPath, ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
}

/** Whether a delegate card or an ended live session's status row offers Continue live: its receipt
 * carries a live session id (main set it only for a live CLI's id shape), that CLI is enabled, and
 * the chat has no open session of that CLI (`open`, #1452). A row whose child is still `exiting` shows it disabled. */
export function canContinueLive(item: ChatItem, enabled: readonly CliName[], open: readonly LiveCli[]): boolean {
  const receipt = item.kind === "delegate" || item.kind === "status" ? item.receipt : undefined;
  return !!receipt?.sessionId && !!receipt.agent && enabled.includes(receipt.agent) && !open.includes(receipt.agent);
}

/** Where a live session of `agent` is recorded in the chat: an ended one's status-row receipt, a
 * message the session confirmed (`live`, saved as soon as its id arrived — success or not), or the
 * session a completed reply's cursor belongs to. */
const sessionOf = (it: ChatItem, agent: LiveCli): string | undefined =>
  it.kind === "status" && it.receipt?.agent === agent ? it.receipt.sessionId
  : it.kind === "user" ? userLiveFor(it, agent)?.session
  : it.kind === "reply" && it.agent === agent ? it.cursor?.session : undefined;

/** The session `@agent` picks up again (#1452): the newest live session of that CLI recorded in this
 * chat, unless refused (`rejected`: the user then gets a fresh start — never an older one). Delegate
 * receipts never auto-resume. `exiting` = its child is still stopping; `project` = where it ran, when
 * a message it confirmed says (the caller starts fresh if the chat is on another one). Undefined = start fresh. */
export function resumableReceipt(items: readonly ChatItem[], agent: LiveCli, rejected: ReadonlySet<string>):
  { sessionId: string; exiting: boolean; project?: string } | undefined {
  const at = items.findLastIndex((it) => sessionOf(it, agent) !== undefined);
  const it = items[at];
  const sessionId = it && sessionOf(it, agent);
  if (!sessionId || rejected.has(sessionId)) return undefined;
  const stamped = items.find((x): x is UserItem => x.kind === "user" && userLiveFor(x, agent)?.session === sessionId);
  const project = stamped && userLiveFor(stamped, agent)?.project;
  return { sessionId, exiting: it.kind === "status" && it.exiting !== undefined, ...(project !== undefined ? { project } : {}) };
}

// Catch-up cursors (#1452). A chat message an agent is caught up on: a completed handoff item that isn't
// its own (a message to it, its reply). Home posts, owner-DM rows, summaries, cards and status rows never are
// — but a linked chat's pulled Discord rows are (#1583), bar this agent's own finals.
const deltaCandidate = (it: ChatItem, agent: LiveCli): boolean =>
  it.kind === "user" ? !userTargets(it).includes(agent)
  : it.kind === "dm" ? boundRow(it) && it.agent !== agent
  : it.kind === "reply" && !it.streaming && it.agent !== agent;
/** A linked chat's pulled Discord row someone said (#1577: bound rows carry `gen`; Home's DM rows don't). */
const boundRow = (it: Extract<ChatItem, { kind: "dm" }>): boolean => it.gen !== undefined && it.role !== "status";
// Another speaker's bubble still streaming: it completes in place later, so a cursor can't pass it.
const stillComing = (it: ChatItem, agent: LiveCli): boolean => it.kind === "reply" && it.streaming === true && it.agent !== agent;

/** A session's cursor: the one on its agent's newest reply that belongs to that CLI session — another
 * session of the same CLI (a different receipt) never stands in for it. */
export const cursorOf = (items: readonly ChatItem[], agent: LiveCli, session: string | undefined): AgentCursor | undefined =>
  items.findLast((it): it is Extract<ChatItem, { kind: "reply" }> => it.kind === "reply" && it.agent === agent && it.cursor !== undefined && it.cursor.session === session)?.cursor;

/** What `agent` hasn't been handed yet, oldest first: completed messages past its cursor's anchor not
 * already seen, nor in flight (`skip`: sent with a turn that hasn't completed). `lost` = the anchor was
 * trimmed or compacted away, so this is a recap from the oldest kept item (buildDelta bounds it). */
export function agentDelta(items: readonly ChatItem[], agent: LiveCli, cursor: AgentCursor | undefined, skip: ReadonlySet<string>):
  { ids: string[]; items: HandoffItem[]; lost: boolean } {
  const at = cursor?.anchor === undefined ? -1 : items.findIndex((it) => it.id === cursor.anchor);
  const seen = new Set(cursor?.seen);
  const picked = items.slice(at + 1).filter((it) => deltaCandidate(it, agent) && !seen.has(it.id) && !skip.has(it.id));
  return { ids: picked.map((it) => it.id), items: handoffItems(picked), lost: cursor?.anchor !== undefined && at < 0 };
}

/** The cursor once a turn that carried `ids` completed: the anchor moves past every item that is seen
 * or isn't news to this agent, stopping at the first unseen message or a bubble still streaming; seen
 * ids past it stay listed. */
export function commitCursor(items: readonly ChatItem[], agent: LiveCli, cursor: AgentCursor | undefined, ids: Iterable<string>, session?: string): AgentCursor {
  const seen = new Set([...(cursor?.seen ?? []), ...ids]);
  // A lost anchor starts over from the oldest kept item (the recap just covered it).
  let at = cursor?.anchor === undefined ? -1 : items.findIndex((it) => it.id === cursor.anchor);
  while (at + 1 < items.length) {
    const it = items[at + 1]!;
    if (!seen.has(it.id) && (deltaCandidate(it, agent) || stillComing(it, agent))) break;
    at++;
  }
  const after = new Set(items.slice(at + 1).map((it) => it.id));
  const rest = [...seen].filter((id) => after.has(id));
  return { ...(session ? { session } : {}), ...(at >= 0 ? { anchor: items[at]!.id } : {}), ...(rest.length ? { seen: rest } : {}) };
}

/** A successful `turn` of session `sessionId` (Bean's id; `cli` = its CLI session, the receipt): its
 * completed reply carries that session's cursor with `ids` (what that turn was handed) committed.
 * Interrupted or failed turns never get here. */
export function commitTurn(items: ChatItem[], sessionId: string, agent: LiveCli, ids: Iterable<string>, cli?: string): ChatItem[] {
  const at = items.findLastIndex((it) => it.kind === "reply" && it.session === sessionId && !it.streaming);
  if (at < 0) return items;
  const cursor = commitCursor(items, agent, cursorOf(items, agent, cli), ids, cli);
  return items.map((it, i) => (i === at && it.kind === "reply" ? { ...it, cursor } : it));
}

/** `text` led by who it was sent to when that isn't just Bean: `[to Codex] …`, `[to Claude Code, Codex] …`
 * (at most MAX_TARGETS names, so bounded). */
function addressedTo(it: UserItem, text: string): string {
  const to = userTargets(it);
  return to.length === 1 && to[0] === "bean" ? text : `[to ${to.map((a) => AGENT_NAMES[a]).join(", ")}] ${text}`;
}

/** The one mapper behind Bean's `history` and `closeTranscript`. An agent's final becomes
 * `[Claude Code] <result>` (capped) so Bean can refer to what the agent did. `memory: true` is the
 * close-time transcript: what the user typed to an agent is citable like any typed turn (a composed
 * `/skill` prompt is not — `display` marks it), agent finals ride as short non-citable context, and
 * user turns keep their id (main skips turns per-turn capture already handled). A message the user
 * addressed to an agent (`to`) reads `[to Codex] …` in Bean's history, so Bean knows it wasn't asked;
 * the memory transcript keeps the words as typed. */
export function chatTurns(items: ChatItem[], opts: { memory?: boolean } = {}): CloseTurn[] {
  return items.flatMap((it): CloseTurn[] => {
    if (it.kind === "user") {
      if (opts.memory) {
        const source = it.source === "live" ? (it.display ? "skill" : "typed") : it.source;
        // A restored chat's outcome turn has lost its `source` (restoreItems): known by its label instead.
        const loopback = source === "loopback" || isOutcomeTurn(it);
        return [{ role: "user", content: loopback ? memoryLoopback(it.text) : it.text, source, id: it.id }];
      }
      // Image bytes ride only on the current turn; older turns keep a text placeholder.
      // The gap marker (#977) leads the turn as it did when sent (core converse's spokenText).
      const typed = it.quote ? `${quoteBlock(it.quote)}\n\n${it.text}` : it.text;
      const addressed = addressedTo(it, typed);
      const said = it.marker ? `${it.marker}\n${addressed}` : addressed;
      const text = it.images?.length ? `${said}\n${IMAGE_PLACEHOLDER}` : said;
      return [{ role: "user", content: it.pdf ? `${text}\n${documentMarker(it.pdf.name)}` : text, source: it.source }];
    }
    // A Home post: sprout output, never the user's words — a fenced user-role turn the model reads as
    // data, not typed (no memory evidence), and left out of the close-time memory transcript.
    // Bean's own check-in (#1159) or reminder (#1344) is Bean's words: an assistant turn, like a reply (host homePostTurn).
    if (it.kind === "post" && (it.postKind === "pulse" || it.postKind === "reminder")) return [{ role: "assistant", content: it.text }];
    if (it.kind === "post") return opts.memory ? [] : [{ role: "user", content: postTurn(it), source: "loopback" }];
    // A pulled owner-DM row (#1000) is already in the main log, and was never typed here.
    if (it.kind === "dm") return [];
    if (it.kind !== "reply") {
      const record = opts.memory ? undefined : cardItemRecord(it);
      return record ? [{ role: "assistant", content: record }] : [];
    }
    if (!isLiveAgent(it.agent)) return [{ role: "assistant", content: it.text }];
    const text = it.text.trim();
    if (it.streaming || !text) return [];
    const capped = opts.memory
      ? (text.length > MEMORY_FINAL_CHARS ? `${text.slice(0, MEMORY_FINAL_CHARS)}…` : text)
      : headTail(text, AGENT_FINAL_CHARS, (n) => `…[${n} chars omitted]`);
    return [{ role: "assistant", content: `[${AGENT_NAMES[it.agent]}] ${capped}` }];
  });
}

const latestSummary = (items: readonly ChatItem[]): number => items.findLastIndex((it) => it.kind === "summary");

/** The items after the latest rolling summary (#975): what Bean's history and the close-time memory
 * transcript read — a summary is never episode evidence, and what it covers isn't re-read. */
export const sinceSummary = (items: ChatItem[]): ChatItem[] => items.slice(latestSummary(items) + 1);

/** A Bean turn's history (#975): the latest summary's text and the turns of the items after it.
 * `owners[i]` = the item turn i came from, so a reply's new summary lands after what it covers. */
export function modelHistory(items: ChatItem[]): { summary?: string; turns: CloseTurn[]; owners: string[] } {
  const s = items[latestSummary(items)];
  const turns: CloseTurn[] = [];
  const owners: string[] = [];
  for (const it of sinceSummary(items)) for (const t of chatTurns([it])) { turns.push(t); owners.push(it.id); }
  return { ...(s?.kind === "summary" ? { summary: s.text } : {}), turns, owners };
}

/** A reply's new summary (covering the request's first `covers` turns) as a hidden item right after
 * the last item it covers; unchanged when there is none or that item is gone. */
export function placeSummary(items: ChatItem[], owners: readonly string[], summary: { text: string; covers: number } | undefined): ChatItem[] {
  const owner = summary && Number.isInteger(summary.covers) && summary.covers > 0 ? owners[summary.covers - 1] : undefined;
  const at = owner === undefined ? -1 : items.findIndex((it) => it.id === owner);
  if (at < 0 || !summary?.text) return items;
  return [...items.slice(0, at + 1), { kind: "summary", id: newId(), text: summary.text }, ...items.slice(at + 1)];
}

export { postTurn };

/** Renderer copy of core's MAX_DISPLAY_CHARS (a longer `display` is dropped host-side). */
const DM_DISPLAY_CHARS = 20_000;
const DM_CUT = "\n…(full text in Bean's chat)";

/** What the owner's DMs show for a Home item once it lands on the main log (#1187): a live agent's
 * final in full under its name, a card's outcome line (not while it waits on a tap). Typed turns and
 * Bean's replies mirror host-side (#1186), so they carry none. */
function dmDisplay(it: ChatItem, content: string): string | undefined {
  if (it.kind === "reply") {
    if (!isLiveAgent(it.agent)) return undefined;
    const full = `**${AGENT_NAMES[it.agent]}**\n${it.text.trim()}`;
    return full.length > DM_DISPLAY_CHARS ? `${full.slice(0, DM_DISPLAY_CHARS - DM_CUT.length)}${DM_CUT}` : full;
  }
  if (it.kind === "user" || ("state" in it && it.state === "pending")) return undefined;
  return content;
}

const CARD_LINE = /^\[card: (.+) — ([^\]]+)\]$/;
const CARD_DONE = new Set(["finished", "saved", "sent", "archived", "checked", "started", "scheduled", "set", "cleared", "paused", "resumed"]);
const CARD_NOT_DONE = new Set(["failed", "needs attention", "interrupted", "didn't start", "cancelled", "dismissed", "expired"]);

/** What a bound chat's Discord thread shows for a desk item (#1578): only a card's line — waiting on the
 * desk while pending, then its outcome (in-between states show nothing). Its title is the record's kind
 * and catalog name, never the card's text. Typed turns and Bean's replies mirror host-side. */
export function boundDisplay(it: ChatItem, content: string): string | undefined {
  if (it.kind === "user" || it.kind === "reply") return undefined;
  const [, title, state] = CARD_LINE.exec(content) ?? [];
  if (!title || !state) return undefined;
  if (state === "pending") return `🖥 Waiting on the desk: ${title}`;
  if (CARD_DONE.has(state)) return `✅ ${title} (at the desk)`;
  return CARD_NOT_DONE.has(state) ? `✖ ${title} (at the desk)` : undefined;
}

/** Home's turns for the main log (#997), each keyed for the host's dedupe: a user turn or a reply by
 * its item id (the host appends Bean's own turn under the same id), a card by its id + record — each
 * state is one more line, as chatops records outcomes. Posts drain host-side; summaries never ride.
 * `bound` (#1578): a chat bound to a Discord thread — its displays are the thread's (`boundDisplay`). */
export function keyedTurns(items: ChatItem[], bound = false): KeyedTurn[] {
  return items.flatMap((it) => {
    if (it.kind === "post" || it.kind === "summary" || it.kind === "dm") return [];
    // A linked chat's agent finals are on the thread's log already: the host appends them (#1583).
    if (bound && it.kind === "reply" && it.turnKey) return [];
    return chatTurns([it]).flatMap((t): KeyedTurn[] => {
      if (t.role !== "user" && t.role !== "assistant") return [];
      const display = (bound ? boundDisplay : dmDisplay)(it, t.content);
      return [{ key: it.kind === "user" || it.kind === "reply" ? it.id : `${it.id}:${t.content}`, role: t.role, content: t.content, ...(display ? { display } : {}) }];
    });
  });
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

const planRecordState = (s: NonNullable<Extract<ChatItem, { kind: "plan" }>["run"]>["state"] | undefined): CardRecordState =>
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

/** What the renderer offers main for the opening turn's handoff (main keeps the tail). Bean-mode
 * image and document bytes never reach an agent — the turn says one was there. */
export function handoffItems(items: ChatItem[]): HandoffItem[] {
  return items.flatMap((it, i): HandoffItem[] => {
    // A task chat's gathered context (#1329) leads it: background, framed so it reads as no ask.
    if (it.kind === "summary") return i === 0 ? [{ role: "user", text: `${TASK_BACKGROUND}\n${it.text}` }] : [];
    if (it.kind === "user") {
      const marks = [...(it.images?.length ? [IMAGE_NOT_HANDED] : []), ...(it.pdf ? [pdfNotHanded(it.pdf.name)] : [])];
      // A quoted turn keeps its referent: the handoff tail may not reach the quoted message.
      // HandoffItem.to stays one agent on the wire: a row sent to several names them in its text instead.
      const text = [it.quote ? agentQuoted(it.quote, it.text) : it.text, ...marks].join("\n");
      return it.targets ? [{ role: "user", text: addressedTo(it, text) }] : [{ role: "user", text, ...(isLiveAgent(it.to) ? { to: it.to } : {}) }];
    }
    // A linked chat's Discord rows (#1583): what was said there, under who said it.
    if (it.kind === "dm") {
      if (!boundRow(it)) return [];
      if (it.role === "user") return [{ role: "user", text: it.name ? `${it.name} (in Discord): ${it.text}` : it.text }];
      return [{ role: "reply", text: it.text, ...(it.role === "agent" && isLiveAgent(it.agent) ? { agent: it.agent } : {}) }];
    }
    if (it.kind !== "reply" || it.streaming) return [];
    return [{ role: "reply", text: it.text, ...(isLiveAgent(it.agent) ? { agent: it.agent } : {}) }];
  });
}

/** A live session's opening handoff: handoffItems, with a task chat's leading background moved to the
 * newest slot — the host keeps only the newest HANDOFF_ITEMS, which would otherwise drop it first. */
export function liveHandoff(items: ChatItem[]): HandoffItem[] {
  const h = handoffItems(items);
  return items[0]?.kind === "summary" && h.length > 1 ? [...h.slice(1), h[0]!] : h;
}

/** Continue in Discord's excerpt (#1189): the owner's last ask to `agent` and its last finished reply
 * (Bean's when no agent) — another agent's exchange never stands in for it (#1452). */
export function lastExchange(items: ChatItem[], agent?: LiveCli): { lastAsk?: string; lastFinal?: string } {
  // Who an ask went to is read off the row: a multi-recipient row has no `to` on the wire.
  const asked = items.findLast((it) => it.kind === "user" && userTargets(it).includes(agent ?? "bean"));
  const ask = asked && handoffItems([asked])[0];
  const final = handoffItems(items).findLast((h) => h.role === "reply" && h.agent === agent);
  return { ...(ask ? { lastAsk: ask.text } : {}), ...(final ? { lastFinal: final.text } : {}) };
}

export const IMAGE_NOT_HANDED = "[image attached — not handed over]";
/** A Bean-mode document turn in the handoff: the name only, never its path or bytes. */
export const pdfNotHanded = (name: string): string => documentMarker(name, " — not handed over");
/** Renderer copy of live-tasks' LABEL_LIMIT (main-only module). */
export const LABEL_LIMIT = 2000;

// Agent-mode images (#628): the transcript, the saved thread and `typed` hold only `[Image #N]`
// labels; the chat-scoped label map (N → staged/dropped file path) is applied only to the text
// sent to the agent, so no path is ever stored. `preview` (#951) is the image's data URL for the
// composer chip and the sent bubble — renderer memory only, never on a ChatItem, so it is never saved.
export interface LabeledImage { path: string; agent: LiveCli; preview?: string }
export type ImageLabels = ReadonlyMap<number, LabeledImage>;
export const imageLabel = (n: number): string => `[Image #${n}]`;

/** The `[Image #N]` numbers in `text`, in order (repeats kept). */
export const imageLabelNumbers = (text: string): number[] =>
  [...text.matchAll(/\[Image #(\d{1,9})\]/g)].map((m) => Number(m[1]));

/** The labels in `text` that the map knows, once each, in number order. */
export const mappedImageLabels = (text: string, labels: ImageLabels): number[] =>
  [...new Set(imageLabelNumbers(text))].filter((n) => labels.has(n)).sort((a, b) => a - b);

/** The mapped labels in `text` that have a preview, as `{ n, preview }` — the chips and bubble thumbnails. */
export const labelPreviews = (text: string, labels: ImageLabels): Array<{ n: number; preview: string }> =>
  mappedImageLabels(text, labels).flatMap((n) => {
    const preview = labels.get(n)?.preview;
    return preview ? [{ n, preview }] : [];
  });

/** `text` with every `[Image #n]` removed (a chip's ✕), each with at most one space after it;
 * the rest of the draft (indentation, blank lines) is left exactly as typed. */
export const removeImageLabel = (text: string, n: number): string =>
  text.replace(new RegExp(`\\[Image #${n}\\] ?`, "g"), "");

/** The next label number: one past the highest in the chat's user turns, the composer and the map,
 * so a number is never reused (not even one deleted from the composer before sending). */
export function nextImageNumber(items: readonly ChatItem[], composer: string, labels: ImageLabels): number {
  const seen = [
    ...items.flatMap((it) => (it.kind === "user" ? imageLabelNumbers(`${it.text} ${it.display ?? ""}`) : [])),
    ...imageLabelNumbers(composer), ...labels.keys(),
  ];
  return Math.max(0, ...seen) + 1;
}

/** What the agent gets: the label-only text, a blank line, then `[Image #N]: /abs/path` for each
 * mapped label still in it. Unknown or hand-typed labels stay plain text. */
export function withImagePaths(text: string, labels: ImageLabels): string {
  const lines = mappedImageLabels(text, labels).map((n) => `${imageLabel(n)}: ${labels.get(n)!.path}`);
  return lines.length ? `${text}\n\n${lines.join("\n")}` : text;
}

export function turnFooter(t: { durationMs?: number; costUsd?: number; failed?: string; interrupted?: true }): string {
  // Ahead of failed: a stopped turn is the user's doing, not a failure.
  if (t.interrupted) return "— turn interrupted";
  if (t.failed) return `— turn failed: ${t.failed}`;
  const parts = [
    ...(t.durationMs !== undefined ? [`${(t.durationMs / 1000).toFixed(1)}s`] : []),
    ...(t.costUsd !== undefined ? [`$${t.costUsd.toFixed(2)}`] : []),
  ];
  return parts.length ? `— turn done (${parts.join(", ")})` : "— turn done";
}

/** A streaming bubble for the session, unless one is already open (a queued message joins it). */
export function ensureStreaming(items: ChatItem[], session: string, agent: LiveCli, id: string): ChatItem[] {
  if (items.some((it) => it.kind === "reply" && it.session === session && it.streaming)) return items;
  return [...items, { kind: "reply", id, text: "", agent, session, tail: [], streaming: true, at: new Date().toISOString() }];
}

/** The agent picked up `count` messages sent to session `key` (#746): their oldest `count` pending
 * rows clear. If the session's open bubble sits above the newest cleared row, it closes there — kept
 * without a footer when it has content, dropped when empty — and the Working bubble reopens below,
 * so the agent's output after pickup reads under the message it answers. Clears nothing = no change. */
export function consumeLive(items: ChatItem[], session: string, key: string, agent: LiveCli, count: number, id: string): ChatItem[] {
  const cleared = items.flatMap((it, i) => (it.kind === "user" && it.pending?.[agent] === key ? [i] : [])).slice(0, Math.max(0, count));
  const newest = cleared.at(-1);
  if (newest === undefined) return items;
  const open = items.findLastIndex((it) => it.kind === "reply" && it.session === session && it.streaming);
  const next = items.flatMap((it, i): ChatItem[] => {
    if (it.kind === "user" && cleared.includes(i)) return [withoutPending(it, agent)];
    if (i === open && open < newest && it.kind === "reply") return it.display || it.tail?.length ? [{ ...it, streaming: false }] : [];
    return [it];
  });
  return ensureStreaming(next, session, agent, id);
}

/** Fold a live event into the transcript. Rows about the session (handoff, end, failure) are the
 * caller's: this only touches the session's own bubbles, so a late event from an ended session
 * still closes its bubble without speaking for the current mode. */
export function applyLiveEvent(items: ChatItem[], e: LiveEvent, newId: () => string): ChatItem[] {
  const open = items.findLastIndex((it) => it.kind === "reply" && it.session === e.sessionId && it.streaming);
  const patch = (fn: (it: Extract<ChatItem, { kind: "reply" }>) => ChatItem): ChatItem[] =>
    items.map((it, i) => (i === open && it.kind === "reply" ? fn(it) : it));
  if (e.type === "started") return ensureStreaming(items, e.sessionId, e.agent, newId());
  // consumed is the caller's (consumeLive): only it knows which rows belong to the session.
  if (e.type === "session" || e.type === "turn-start" || e.type === "consumed") return items;
  // The agent's messages show as `display`; `text` stays the turn's final result, so history
  // (chatTurns) and saved chats never lose the answer behind long progress prose.
  if (e.type === "text") {
    if (open < 0) return [...items, { kind: "reply", id: newId(), text: "", display: e.text, agent: e.agent, session: e.sessionId, tail: [], streaming: true, at: new Date().toISOString() }];
    return patch((it) => ({ ...it, display: it.display ? `${it.display}\n\n${e.text}` : e.text }));
  }
  if (e.type === "output") {
    // Prose arrives as `text` events; the collapsed steps keep only the `▸ tool` parts.
    const tools = e.line.split(" · ").filter((part) => part.startsWith("▸ "));
    if (!tools.length) return items;
    if (open < 0) return [...items, { kind: "reply", id: newId(), text: "", agent: e.agent, session: e.sessionId, tail: tools.slice(-TAIL_LINES), stepCount: tools.length, streaming: true, at: new Date().toISOString() }];
    return patch((it) => ({
      ...it,
      tail: [...(it.tail ?? []), ...tools].slice(-TAIL_LINES),
      stepCount: (it.stepCount ?? it.tail?.length ?? 0) + tools.length,
    }));
  }
  if (e.type === "turn") {
    const done = { text: e.result, footer: turnFooter(e), streaming: false, ...(e.images?.length ? { agentImages: e.images } : {}), ...(e.key ? { turnKey: e.key } : {}) };
    if (open < 0) return [...items, { kind: "reply", id: newId(), agent: e.agent, session: e.sessionId, tail: [], ...done, at: new Date().toISOString() }];
    // The final answer is usually the last streamed message already — don't show it twice.
    // agy's `result.response` joins every agent_response step with `\n` while `display` joined
    // them with `\n\n`, so compare normalized lines as well as the raw suffix.
    return patch((it) => {
      if (!it.display) return { ...it, ...done };
      const trimmed = e.result.trim();
      const norm = (s: string): string => s.split(/[\r\n]+/).map((l) => l.trim()).filter(Boolean).join("\n");
      const alreadyShown = it.display.endsWith(trimmed) || (trimmed !== "" && norm(it.display).endsWith(norm(trimmed)));
      return { ...it, ...done, display: alreadyShown ? it.display : `${it.display}\n\n${e.result}` };
    });
  }
  // ended: no turn is coming for an open bubble, and the child is gone — Continue live may run.
  return items.map((it) => {
    if (it.kind === "reply" && it.session === e.sessionId && it.streaming) return { ...it, streaming: false, footer: "— turn interrupted" };
    if (it.kind === "status" && it.exiting === e.sessionId) { const { exiting: _, ...rest } = it; return rest; }
    return it;
  });
}

// Transcript handed to rememberOnClose — see chatTurns (typed agent steering is citable; agent finals are context).
// Nothing typed since this window loaded = nothing new to remember (a restored chat's turns were
// covered when it first closed), so no extraction call at all. Only the items after the latest
// rolling summary (#975), so an episode's cost stays bounded.
export const closeTranscript = (items: ChatItem[], typedSinceLoad: boolean): CloseTurn[] =>
  typedSinceLoad ? chatTurns(sinceSummary(items), { memory: true }) : [];

/** A link's excerpt (#1189): the last exchange — none while a plan runs, whose steps stay off the thread (#1587). */
export const linkExcerpt = (items: ChatItem[], agent?: LiveCli): { lastAsk?: string; lastFinal?: string } =>
  activePlan(items) ? {} : lastExchange(items, agent);
