import type { AvailableModel, CliName, LiveCli, Project } from "@bean/core";
import { normalizeModelSelection, pickEffort } from "@bean/core/models";
import type { CloseTurn } from "@bean/host";
import { AGENT_NAMES } from "../../shared/AgentAvatar.js";
import { newId, userLiveFor, userTargets, type AgentId, type ChatItem, type UserItem } from "../../shared/chat-types.js";
import { HANDOFF_CAPS } from "@bean/core/handoff";
import * as core from "@bean/core/chat-transcript";
import { chatTurns, handoffItems, isLiveAgent, LIVE_AGENTS, sinceSummary } from "@bean/core/chat-transcript";
import { activePlan } from "./chat-cards.js";

// Agent mode's pure pieces (the history mapper is core's chat-transcript-history.ts, shared with the host) —
// kept out of ChatWindow so they test without a DOM. See .memory/project-live-sessions.md.

export {
  AGENT_FINAL_CHARS, agentDelta, boundDisplay, chatTurns, handoffItems, IMAGE_NOT_HANDED, keyedTurns, liveHandoff, modelHistory, pdfNotHanded, sinceSummary, TASK_BACKGROUND,
} from "@bean/core/chat-transcript";
export { cardItemRecord, commitCursor, cursorOf, commitTurn, isLiveAgent, LIVE_AGENTS, sproutOutcome, TAIL_LINES, turnFooter } from "@bean/core/chat-transcript";

/** The opening handoff's item cap — for the placeholder's count. */
export const HANDOFF_ITEMS = HANDOFF_CAPS.items;
/** Renderer copy of live-tasks' CARRY_ITEMS — Continue in Discord's count (an upper bound: the char cap may carry fewer). */
export const CARRY_ITEMS = 60;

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

export const placeSummary = (items: ChatItem[], owners: readonly string[], summary: { text: string; covers: number } | undefined): ChatItem[] =>
  core.placeSummary(items, owners, summary, newId);

export { postTurn } from "@bean/core/prompt";

/** Continue in Discord's excerpt (#1189): the owner's last ask to `agent` and its last finished reply
 * (Bean's when no agent) — another agent's exchange never stands in for it (#1452). */
export function lastExchange(items: ChatItem[], agent?: LiveCli): { lastAsk?: string; lastFinal?: string } {
  // Who an ask went to is read off the row: a multi-recipient row has no `to` on the wire.
  const asked = items.findLast((it) => it.kind === "user" && userTargets(it).includes(agent ?? "bean"));
  const ask = asked && handoffItems([asked])[0];
  const final = handoffItems(items).findLast((h) => h.role === "reply" && h.agent === agent);
  return { ...(ask ? { lastAsk: ask.text } : {}), ...(final ? { lastFinal: final.text } : {}) };
}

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

// Core's live steps, with this window's ids and clock by default.
export const ensureStreaming = (items: ChatItem[], session: string, agent: LiveCli, id: string): ChatItem[] =>
  core.ensureStreaming(items, session, agent, id, new Date().toISOString());
export const consumeLive = (items: ChatItem[], session: string, key: string, agent: LiveCli, count: number, id: string): ChatItem[] =>
  core.consumeLive(items, session, key, agent, count, id, new Date().toISOString());
export const applyLiveEvent = (items: ChatItem[], e: core.LiveUpdate, nextId = newId): ChatItem[] =>
  core.applyLiveEvent(items, e, nextId, new Date().toISOString());

// Transcript handed to rememberOnClose — see chatTurns (typed agent steering is citable; agent finals are context).
// Nothing typed since this window loaded = nothing new to remember (a restored chat's turns were
// covered when it first closed), so no extraction call at all. Only the items after the latest
// rolling summary (#975), so an episode's cost stays bounded.
export const closeTranscript = (items: ChatItem[], typedSinceLoad: boolean): CloseTurn[] =>
  typedSinceLoad ? chatTurns(sinceSummary(items), { memory: true }) : [];

/** A link's excerpt (#1189): the last exchange — none while a plan runs, whose steps stay off the thread (#1587). */
export const linkExcerpt = (items: ChatItem[], agent?: LiveCli): { lastAsk?: string; lastFinal?: string } =>
  activePlan(items) ? {} : lastExchange(items, agent);
