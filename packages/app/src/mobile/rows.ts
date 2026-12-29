import type { ComponentChildren, VNode } from "preact";
import type { CliName, LiveCli, Project, SproutChange } from "@bean/core";
import { COORDINATION_WORDS } from "@bean/core/card-record";
import { FOLLOW_UP_MAX } from "@bean/core/delegate-grant";
import { SKILL_BROWSER_NOTES, skillBrowserChange } from "@bean/core/frontmatter";
import { effortLabel, modelEfforts, normalizeModelSelection, pickEffort, pickModel, resolveCliModelSelection } from "@bean/core/models";
import { runAnywayLabel } from "@bean/core/sprout-trigger";
import { imageFileLinks } from "../renderer/components/chat/agent-images.js";
import { canContinueLive, isLiveAgent, labelPreviews, LIVE_AGENTS, offerAgent, sproutOutcome } from "../renderer/components/chat/agent-mode.js";
import { outcomeText, type CardTone } from "../renderer/components/chat/CardBubble.js";
import type { ChatPanel } from "../renderer/components/chat/ChatPanel.js";
import { dividerLabel, isOutcomeTurn, timeDividers, TRIM_NOTICE, trimNoticeText } from "../renderer/components/chat/chat-thread.js";
import { retryWarning } from "../renderer/components/chat/fan-out.js";
import { failLine, pausedKind, planCardState, planEnded, planOffered, railWhere, reassignAsk, sproutDisclosure, stepWord, type PlanBar, type PlanCard } from "../renderer/components/chat/PlanCard.js";
import { offeredReactions } from "../renderer/components/chat/reactions.js";
import { draftReplaceLine } from "../renderer/components/chat/RoutineDraftCard.js";
import { AGENT_NAMES, agentLabel } from "../renderer/shared/AgentAvatar.js";
import { formatSize, hasPending, itemAgent, userTargets, type AgentId, type ChatItem, type ChatQuote } from "../renderer/shared/chat-types.js";
import type { Action, Card, Field, FieldOption, Row } from "./wire.js";

export type PanelProps = Parameters<typeof ChatPanel>[0];
type Item<K extends ChatItem["kind"]> = Extract<ChatItem, { kind: K }>;

/** The chat's panel props, plus what the desktop's cards read by themselves. */
export interface RowContext extends PanelProps {
  beanName: string;
  offline: boolean;
  /** Why a card's core op can't run; undefined = it can. */
  blocked: (op: string) => string | undefined;
  canForce: boolean;
  /** Which chat bots run, once known. */
  bots: { discord?: boolean; teams?: boolean };
  /** "Use another agent" picked on a paused plan, for that pause only: asks before it runs. */
  swap?: { cli: LiveCli; generation: number };
  onSwap: (swap: { cli: LiveCli; generation: number } | undefined) => void;
}

/** What an action runs; `v` = every field's value. A thrown message is shown to the user. */
type Run = (v: Record<string, string>) => unknown;
/** A row and what its buttons do. */
export interface Built {
  row: Row;
  run: Record<string, Run>;
  /** The card's fields with `values` picked. */
  fields?: (values: Record<string, string>) => Field[];
}
type Button = Action & { run: Run };

const button = (id: string, label: string, run: Run, more: { style?: Action["style"]; blocked?: string } = {}): Button =>
  ({ id, label, run, ...(more.style ? { style: more.style } : {}), ...(more.blocked ? { blocked: more.blocked } : {}) });
const offlineText = "Waiting for the core…";

function built(row: Omit<Row, "actions" | "card">, buttons: Button[], card?: Omit<Card, "actions" | "fields">, fields?: Built["fields"]): Built {
  const actions = buttons.map(({ run: _, ...a }) => a);
  return {
    row: { ...row, ...(card ? { card: { ...card, ...(fields ? { fields: fields({}) } : {}), actions } } : actions.length ? { actions } : {}) },
    run: Object.fromEntries(buttons.map((b) => [b.id, b.run])),
    ...(fields ? { fields } : {}),
  };
}

const text = (id: string, label: string, value: string, kind: Field["kind"] = "text"): Field => ({ id, label, kind, value });
/** Fields whose options don't depend on each other. */
const plain = (...fields: Field[]): Built["fields"] => (values) => fields.map((f) => ({ ...f, value: values[f.id] ?? f.value }));
const lines = (...parts: Array<string | false | undefined | null>): string | undefined => parts.filter(Boolean).join("\n\n") || undefined;
const firstLine = (s: string): string => s.trim().split("\n", 1)[0]!.slice(0, 120);
/** Fenced past any fence the text itself holds. */
function fenced(body: string, lang = ""): string {
  const longest = Math.max(2, ...[...body.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = "`".repeat(longest + 1);
  return `${fence}${lang}\n${body}\n${fence}`;
}
const diff = (removed: readonly string[] = [], added: readonly string[] = []): string | undefined =>
  (removed.length + added.length ? fenced([...removed.map((l) => `- ${l}`), ...added.map((l) => `+ ${l}`)].join("\n"), "diff") : undefined);

const CARD_STATE: Record<CardTone, Card["state"]> = { running: "busy", done: "done", failed: "failed", idle: "over" };
type Status = Pick<Card, "state" | "stateText">;
const ASKS: Status = { state: "asks" };
const is = (state: Card["state"], stateText: string): Status => ({ state, stateText });
/** The states every one-tap confirm card shares. */
const COMMON = { unknown: is("over", "Outcome unknown"), expired: is("over", "Expired") };
const mayHave = (where: string): string => `May have gone through — check ${where}.`;

export function projectOptions(projects: readonly Project[], current: string, scratch: string): FieldOption[] {
  return [
    ...(current && !projects.some((p) => p.path === current) ? [{ id: current, label: current }] : []),
    ...projects.map((p) => ({ id: p.path, label: p.name })),
    { id: "", label: scratch },
  ];
}

const quoteOut = (q: ChatQuote, beanName: string): NonNullable<Row["quote"]> =>
  ({ who: q.from === "seed" ? "🌱 About a seed" : q.from === "user" ? "You" : agentLabel(q.from, beanName), text: q.text });

/** Reactions kept on `it` and the ones it offers. */
function reactions(it: ChatItem, c: RowContext): Pick<Row, "reactions" | "reactable"> {
  const kept = "reactions" in it ? it.reactions : undefined;
  const offered = c.onReact ? offeredReactions(it, c.incognito) : [];
  return { ...(kept?.length ? { reactions: kept } : {}), ...(offered.length ? { reactable: offered } : {}) };
}

/** Its thumbnails, and a file link for each agent image that has none. */
function images(it: Item<"reply"> | Item<"delegate">): { images?: string[]; links?: string } {
  const unloaded = it.agentImages?.filter((p) => !it.images?.some((img) => img.path === p));
  return {
    ...(it.images?.length ? { images: it.images.map((i) => i.dataUrl) } : {}),
    ...(unloaded?.length ? { links: imageFileLinks(unloaded) } : {}),
  };
}

function me(it: Item<"user">, c: RowContext): Built {
  const to = userTargets(it);
  const withBean = to.includes("bean") && (to.length > 1 || hasPending(it));
  const named: AgentId[] = [...new Set([...(withBean ? ["bean" as const] : []), ...to.filter(isLiveAgent), ...LIVE_AGENTS.filter((a) => it.pending?.[a] !== undefined)])];
  const waiting = named.filter((a) => (a === "bean" ? it.beanQueued : it.pending?.[a] !== undefined));
  const pending = named.length > 1 ? (waiting.length ? `Not read yet: ${waiting.map((a) => agentLabel(a, c.beanName)).join(", ")}` : undefined)
    : it.beanQueued ? "Queued" : hasPending(it) ? "Not read yet" : undefined;
  const pics = [...(it.images ?? []), ...labelPreviews(`${it.text} ${it.display ?? ""}`, c.imageLabels).map((l) => l.preview)];
  return built({
    id: it.id, kind: "me", text: it.display ?? it.text,
    ...(it.at ? { at: it.at } : {}), ...(it.quote ? { quote: quoteOut(it.quote, c.beanName) } : {}),
    ...(pics.length ? { images: pics } : {}), ...(it.pdf ? { file: `${it.pdf.name} · ${formatSize(it.pdf.size)}` } : {}),
    ...(named.length ? { to: named } : {}), ...(pending ? { pending } : {}),
  }, []);
}

function reply(it: Item<"reply">, c: RowContext): Built {
  const pics = images(it);
  return built({
    id: it.id, kind: "say", who: it.agent ?? "bean", text: lines(it.display ?? it.text, pics.links) ?? "",
    ...(it.at ? { at: it.at } : {}), ...(pics.images ? { images: pics.images } : {}),
    ...(it.tail?.length ? { steps: it.tail, stepCount: it.stepCount ?? it.tail.length } : {}),
    ...(it.streaming ? { streaming: true } : {}), ...(it.footer ? { footer: it.footer } : {}), ...reactions(it, c),
  }, []);
}

function status(it: Item<"status">, c: RowContext): Built {
  const row = (t: string, ...buttons: Button[]): Built =>
    built({ id: it.id, kind: "status", text: t.replace(/^[✓✗⚠]\uFE0F? /u, ""), tone: it.tone, // the screen draws the tone's own mark
      ...(it.details?.length ? { details: it.details } : {}) }, buttons);
  const link = it.link;
  if (link?.action === "open") return row(it.text, button("open", "Open in Discord", () => c.onOpenLinked?.(link.conversationId)));
  if (link) {
    return row(it.text, button("link", link.action === "retry" ? "Retry link" : "Check again", () => c.onLinkAction?.(it.id),
      c.offline ? { blocked: offlineText } : c.incognito ? { blocked: "This chat is off the record." } : {}));
  }
  if (it.deliveryRetry && !c.continued && !c.away) {
    return row(`${it.text}${retryWarning(c.items, it.deliveryRetry.rowId, it.deliveryRetry.agent)}`,
      button("retry", "Retry", () => c.onRetryDelivery(it.id), c.offline ? { blocked: offlineText } : {}));
  }
  if (it.retry && it.id === c.retryRowId) {
    return row(it.text, button("retry", it.retry.edit ? "Edit & resend" : "Try again", () => c.onRetryTurn(it.id), c.busy ? { blocked: `${c.beanName} is still answering.` } : {}));
  }
  if (it.receipt && !c.continued && !c.away && canContinueLive(it, c.clis, c.openAgents ?? [])) {
    return row(it.text, button("live", "Continue live", () => c.onContinueLive(it.id), it.exiting ? { blocked: "Waiting for the agent to exit…" } : {}));
  }
  return row(it.text === TRIM_NOTICE ? trimNoticeText(c.beanName) : it.text);
}

function dm(it: Item<"dm">, c: RowContext): Built {
  const via = `via ${it.via === "discord" ? "Discord" : "Teams"}`;
  if (it.role === "status") return built({ id: it.id, kind: "status", tone: "info", text: `${it.text} · ${via}` }, []);
  const common = { id: it.id, text: it.text, ...(it.at ? { at: it.at } : {}), ...(it.quote ? { quote: quoteOut(it.quote, c.beanName) } : {}) };
  if (it.role === "user") return built({ ...common, kind: "me", via: it.name ? `${it.name} · ${via}` : via }, []);
  return built({ ...common, kind: "say", who: it.role === "agent" ? it.agent ?? "bean" : "bean", via, ...reactions(it, c) }, []);
}

const say = (it: Item<"post">, c: RowContext): Built => built({
  id: it.id, kind: "say", who: "bean", text: it.text, at: it.at,
  ...(it.postKind === "reminder" ? {} : { via: it.postKind === "pulse" ? `${c.beanName} noticed` : `🌱 ${it.sprout}` }), ...reactions(it, c),
}, []);

const cardRow = (it: ChatItem, card: Omit<Card, "actions" | "fields">, buttons: Button[], fields?: Built["fields"]): Built =>
  built({ id: it.id, kind: "card", who: isLiveAgent(card.icon) ? card.icon : "bean" }, buttons, card, fields);

function proposal(it: Item<"proposal">, c: RowContext): Built {
  const chat = it.run.target === "chat";
  const pending = chat && it.state === "pending";
  const st = pending ? ASKS : it.state === "confirmed" ? is("done", chat ? "Running in chat" : "Launched in Terminal") : it.state === "cancelled" ? is("over", "Cancelled") : COMMON.expired;
  return cardRow(it, { icon: "skill", title: it.run.skillName, ...(chat ? { sub: "runs in chat" } : {}), ...st, ...(pending ? {} : { body: it.run.composedPrompt }) }, pending ? [
    button("run", "Confirm & run", (v) => c.onConfirm(it.id, v.extra?.trim() ? `${v.prompt}\n\n## Task\n${v.extra.trim()}` : v.prompt!, it.run), { style: "primary" }),
    button("cancel", "Cancel", () => c.onCancel(it.id)),
  ] : [], pending ? plain(text("extra", "Extra instructions", ""), text("prompt", "Prompt", it.run.composedPrompt, "long")) : undefined);
}

const SAVE = { saving: is("busy", "Saving"), saved: is("done", "Saved"), dismissed: is("over", "Dismissed"), ...COMMON, pending: ASKS };

function note(it: Item<"note">, c: RowContext): Built {
  const n = it.note;
  const pending = it.state === "pending";
  const updating = n.slug !== undefined;
  const version = n.baseVersion ?? (updating && n.slug === c.linkedNote?.slug ? c.linkedNote?.version : undefined);
  const blocked = c.blocked("saveNote");
  const save = (asNew: boolean): Run => (v) =>
    c.onNoteSave(it.id, { ...n, title: v.title!, body: v.body! }, asNew, it.images?.length && v.images ? it.images : undefined);
  return cardRow(it, {
    icon: "note", title: updating ? "Update note" : "Save a note", sub: [n.title, c.projects.find((p) => p.path === n.project)?.name].filter(Boolean).join(" · "), ...SAVE[it.state],
    body: lines(
      it.state === "unknown" && mayHave("Notes"),
      updating && [n.originalTitle && `"${n.originalTitle}"`, version && `v${version} → v${version + 1}`].filter(Boolean).join(" · "),
      diff(n.removed, n.added),
      !pending && `**${n.title}**\n\n${n.body}`,
    ),
  }, pending ? [
    button("save", updating ? "Update" : "Save", save(false), { style: "primary", blocked }),
    ...(updating ? [button("saveNew", "Save as new note", save(true), { blocked })] : []),
    button("dismiss", "Dismiss", () => c.onNoteDismiss(it.id)),
  ] : [], pending ? plain(
    text("title", "Title", n.title), text("body", "Note", n.body, "long"),
    ...(it.images?.length ? [text("images", `${it.images.length} image(s) attached`, "true", "toggle")] : []),
  ) : undefined);
}

function skill(it: Item<"skill">, c: RowContext): Built {
  const s = it.skill;
  const pending = it.state === "pending";
  const existing = (name: string) => c.skills.find((x) => x.name === name.trim());
  const nameProblem = (name: string): string | undefined => (!name.trim() ? "Name is required" : /[/\\]|\.\./.test(name) ? "Name can't contain / \\ or .." : undefined);
  const collides = existing(s.name);
  const browser = skillBrowserChange(s.body, collides?.browser === true);
  return cardRow(it, {
    icon: "skill", title: collides ? "Update skill" : "Draft skill", sub: collides ? `${s.name} · replaces existing` : s.name, ...SAVE[it.state],
    body: lines(it.state === "unknown" && mayHave("Skills"), browser && SKILL_BROWSER_NOTES[browser], !pending && fenced(s.body)),
  }, pending ? [
    button("save", collides ? "Update skill" : "Save skill", (v) => {
      const name = v.name!.trim();
      const problem = nameProblem(name);
      if (problem) throw new Error(problem);
      // The desktop card says "replaces existing" as you type; this one was drawn before the edit.
      if (existing(name) && name !== s.name) throw new Error(`There is already a skill named "${name}" — pick another name.`);
      const now = skillBrowserChange(v.body!, collides?.browser === true);
      if (now && now !== browser) throw new Error(`${SKILL_BROWSER_NOTES[now]} — change that on your Mac.`);
      c.onSkillSave(it.id, { ...s, name, body: v.body! });
    }, { style: "primary", blocked: c.blocked("saveSkill") }),
    button("dismiss", "Dismiss", () => c.onSkillDismiss(it.id)),
  ] : [], pending ? plain(text("name", "Name", s.name), text("body", "Skill", s.body, "long")) : undefined);
}

function todo(it: Item<"todo">, c: RowContext): Built {
  const t = it.todo;
  const anyway = !!t.held?.canForce && c.canForce;
  const runLabel = anyway ? runAnywayLabel({ action: "run", todoDriven: true }) : "Run now";
  const ahead = t.ahead === undefined ? undefined : t.ahead === 0 ? "nothing ahead in queue" : `${t.ahead} ahead in queue`;
  const ended = it.state === "done" ? outcomeText(sproutOutcome(it), it.result) : undefined;
  const st = ended ? is(CARD_STATE[ended.tone], ended.label)
    : { pending: ASKS, sending: is("busy", "Sending"), running: is("busy", "Running"), queued: is("busy", "Queued"), done: ASKS, dismissed: is("over", "Dismissed"), expired: COMMON.expired }[it.state];
  const run = button("run", runLabel, () => c.onTodoDispatch(it.id, "run"), { style: "primary" });
  return cardRow(it, {
    icon: "todo", title: `Sprout "${t.routine}"`, sub: t.text, ...st,
    body: lines(t.text, it.state === "pending" && `${runLabel} runs only this task${ahead ? ` · Queue: ${ahead}` : ""}`, it.state === "pending" && t.held && `On hold: ${t.held.text}`),
    ...((ended ? ended.detail : it.result) ? { result: ended ? ended.detail : it.result } : {}),
  }, it.state === "pending" ? [run, button("queue", "Queue", () => c.onTodoDispatch(it.id, "queue")), button("dismiss", "Dismiss", () => c.onTodoDismiss(it.id))]
    : it.state === "queued" && anyway ? [run] : []);
}

function sprout(it: Item<"sprout">, c: RowContext): Built {
  const p = it.plan;
  const check = p.action === "check";
  const pending = it.state === "pending";
  const ended = it.state === "done" ? outcomeText(sproutOutcome(it), it.result) : undefined;
  const st = ended ? is(CARD_STATE[ended.tone], ended.label)
    : { pending: ASKS, sending: is("busy", "Scheduling"), scheduled: is("done", "Scheduled"), running: is("busy", check ? "Checking" : "Running"), done: ASKS, dismissed: is("over", "Cancelled"), expired: COMMON.expired }[it.state];
  const result = ended ? ended.detail : it.state === "scheduled" ? it.result : undefined;
  return cardRow(it, {
    icon: "sprout", title: `Sprout "${p.routine}"`, sub: pending ? p.actionLine : p.paused ? "On demand · runs once" : undefined, ...st,
    body: pending ? lines(p.actionLine, ...(p.notes ?? []), p.held && `On hold: ${p.held.text}`, p.thenTargets && `Then hands off to: ${p.thenTargets.join(", ")}`, `Results go to ${p.resultsTo}`) : undefined,
    ...(result ? { result } : {}),
  }, pending ? [
    button("run", p.once ? "Schedule" : p.held?.canForce && c.canForce ? runAnywayLabel(p) : check ? "Check now" : "Run", () => c.onSproutTrigger(it.id), { style: "primary" }),
    button("cancel", "Cancel", () => c.onSproutDismiss(it.id)),
  ] : []);
}

const PLATFORM = { discord: "Discord", teams: "Teams" } as const;
function send(it: Item<"send">, c: RowContext): Built {
  const pending = it.state === "pending";
  const st = { pending: ASKS, sending: is("busy", "Sending"), sent: is("done", "Queued"), dismissed: is("over", "Cancelled"), ...COMMON }[it.state];
  const options = it.card.options.map((o) => ({
    id: o.id, label: o.label,
    detail: [PLATFORM[o.surface], o.detail, c.bots[o.surface] === false && "the bot is off — this posts when it starts"].filter(Boolean).join(" · "),
  }));
  return cardRow(it, {
    icon: "send", title: "Send a message", sub: `To "${it.card.destination}"`, ...st,
    body: lines(it.state === "unknown" && mayHave("the channel"), it.card.body, pending && "*Posts as Bean*", pending && !options.length && "No named conversations yet — name one in Settings → ChatOps on your Mac."),
  }, pending ? [
    button("send", "Send", (v) => {
      if (!options.some((o) => o.id === v.destination)) throw new Error("Pick a conversation first.");
      c.onSendConfirm(it.id, v.destination!);
    }, { style: "primary", blocked: c.blocked("sendToDestination") }),
    button("cancel", "Cancel", () => c.onSendDismiss(it.id)),
  ] : [], pending ? plain({ id: "destination", label: "Destination", kind: "pick", value: it.card.pick ?? "", options }) : undefined);
}

function coordination(it: Item<"coordination">, c: RowContext): Built {
  const { card } = it;
  const { verb, done } = COORDINATION_WORDS[card.action];
  const st = { pending: ASKS, sending: is("busy", "Sending"), done: is("done", done), failed: is("failed", "Not changed"), dismissed: is("over", "Cancelled"), ...COMMON }[it.state];
  return cardRow(it, {
    icon: "signal", title: card.title, sub: card.change, ...st,
    body: lines(it.state === "unknown" && mayHave("Signals"), it.notice, card.change, ...card.lines),
  }, it.state === "pending" ? [
    button("confirm", verb, () => c.onCoordination(it.id, true), { style: "primary", blocked: c.blocked("chatBoardConfirm") }),
    button("cancel", "Cancel", () => c.onCoordination(it.id, false)),
  ] : []);
}

const changeText = (x: SproutChange): string => (x.removed || x.added
  ? `**${x.label}:**\n\n${diff(x.removed, x.added) ?? ""}` : `**${x.label}:** ${x.from ?? "not set"} → ${x.to ?? "removed"}`);
function routine(it: Item<"routine">, c: RowContext): Built {
  const { card } = it;
  const st = { pending: ASKS, sending: is("busy", "Saving"), saved: is("done", "Saved"), dismissed: is("over", "Cancelled"), ...COMMON }[it.state];
  const row = (label: string, ls: readonly string[] | undefined): string | undefined => (ls?.length ? `**${label}**\n\n${ls.join("\n\n")}` : undefined);
  return cardRow(it, {
    icon: "sprout", title: `Sprout "${card.name}"`, sub: draftReplaceLine(card) ?? "draft", ...st,
    ...(card.problem ? { error: `Can't save: ${card.problem}` } : {}),
    body: lines(it.state === "unknown" && mayHave("Sprouts"), draftReplaceLine(card), ...(card.problem ? [] : [
      ...(card.changes ? ["**What changes**", ...card.changes.map(changeText), card.changes.length ? "Nothing else changes." : "Nothing changes."] : []),
      row(card.commitment ? "Watch for" : "About", card.ask ? [card.ask] : undefined), row("How", card.how), row("Tell you", card.tellYou), row("Stops", card.stops ? [card.stops] : undefined),
    ])),
  }, it.state === "pending" ? [
    ...(card.problem ? [] : [button("save", "Save", () => c.onRoutineDraftSave(it.id), { style: "primary", blocked: c.blocked("routineDraftSave") })]),
    button("cancel", "Cancel", () => c.onRoutineDraftDismiss(it.id)),
  ] : []);
}

function offer(it: Item<"offer">, c: RowContext): Built {
  const agent = offerAgent(c.clis);
  const launch = c.offerLaunch(it.offer.projectPath);
  const model = launch.model && (c.runModels.find((m) => m.id === launch.model)?.label ?? launch.model);
  const st = { pending: ASKS, started: is("done", "Started"), dismissed: is("over", "Not now"), expired: COMMON.expired }[it.state];
  return cardRow(it, {
    icon: agent ?? "bean", ...st, body: it.offer.instruction,
    ...(agent ? {
      title: "Hand over this chat?",
      sub: [AGENT_NAMES[agent], c.projects.find((p) => p.path === launch.projectPath)?.name ?? "scratch", model, launch.effort && effortLabel(launch.effort)].filter(Boolean).join(" · "),
    } : { title: "A job for a coding agent", sub: "None is turned on in Settings" }),
  }, it.state === "pending" ? [
    button("start", "Start", () => c.onOfferStart(it.id), { style: "primary", ...(agent ? {} : { blocked: "No coding agent is turned on in Settings." }) }),
    button("dismiss", "Not now", () => c.onOfferDismiss(it.id)),
  ] : []);
}

const DELEGATE_STATE: Record<Item<"delegate">["state"], Status> = {
  pending: ASKS, starting: is("busy", "Starting"), running: is("busy", "Working"), done: is("done", "Finished"), failed: is("failed", "Failed"),
  cancelled: is("over", "Cancelled"), dismissed: is("over", "Dismissed"), expired: is("over", "Expired"), interrupted: is("failed", "Interrupted"),
};

/** What a delegate card would run with `v` picked: DelegateCard's own resolution. */
function delegateChoice(it: Item<"delegate">, c: RowContext, v: Record<string, string>) {
  const skillName = it.proposal.skillName;
  const lastModel = skillName ? c.lastUsedModels[skillName] : undefined;
  const lastEffort = skillName ? c.lastUsedEfforts?.[skillName] : undefined;
  const picked = (v.cli ?? it.proposal.cli) as CliName | undefined;
  const model = v.model ?? it.proposal.model;
  const preferred = c.clis.includes(c.delegateCli as CliName) ? c.delegateCli as CliName : c.clis[0];
  const cli = (picked && c.clis.includes(picked) ? picked : undefined) ?? resolveCliModelSelection(c.runModels, c.clis, {
    ...(preferred ? { cli: preferred } : {}), ...(model ?? lastModel ? { lastUsed: model ?? lastModel } : {}),
  })?.cli;
  const norm = cli ? normalizeModelSelection(c.runModels, cli, pickModel(c.runModels, cli, model, lastModel)) : {};
  const effort = cli && norm.model ? pickEffort(c.runModels, cli, norm.model, v.effort ?? it.effort, lastEffort ?? norm.effort) : undefined;
  return { projectPath: v.project ?? it.proposal.projectPath, cli, model: norm.model, effort };
}

function delegateFields(it: Item<"delegate">, c: RowContext, v: Record<string, string>): Field[] {
  const at = delegateChoice(it, c, v);
  const skillName = it.proposal.skillName;
  // The skill's own projects first, as on the desktop's card.
  const projects = skillName ? [...c.projects].sort((a, b) => Number(!!b.skills?.includes(skillName)) - Number(!!a.skills?.includes(skillName))) : c.projects;
  const { cli } = at;
  const models = cli ? c.runModels.filter((m) => m.availableOn.includes(cli)) : [];
  const efforts = cli && at.model ? modelEfforts(c.runModels, cli, at.model)?.efforts ?? [] : [];
  return [
    { id: "project", label: "Project", kind: "pick", value: at.projectPath, options: projectOptions(projects, it.proposal.projectPath, "No project — scratch") },
    ...(cli ? [{ id: "cli", label: "Agent", kind: "pick" as const, value: cli, options: c.clis.map((x) => ({ id: x, label: AGENT_NAMES[x] })) }] : []),
    ...(at.model ? [{ id: "model", label: "Model", kind: "pick" as const, value: at.model, options: models.map((m) => ({ id: m.id, label: m.label })) }] : []),
    ...(at.effort ? [{ id: "effort", label: "Effort", kind: "pick" as const, value: at.effort, options: efforts.map((e) => ({ id: e, label: effortLabel(e) })) }] : []),
    { id: "prompt", label: "Task", kind: "long", value: v.prompt ?? it.proposal.composedPrompt },
  ];
}

function delegate(it: Item<"delegate">, c: RowContext): Built {
  const p = it.proposal;
  const pending = it.state === "pending";
  const at = delegateChoice(it, c, {});
  const cli = pending ? at.cli : p.cli ?? (it.state === "dismissed" || it.state === "expired" ? at.cli : undefined);
  const project = c.projects.find((x) => x.path === p.projectPath)?.name ?? (p.projectPath || "scratch");
  const browser = c.skills.find((s) => s.name === p.skillName)?.browser === true;
  const pics = images(it);
  const task = p.skillName && p.instruction.startsWith(`${p.skillName} — `) ? p.instruction.slice(p.skillName.length + 3) : p.instruction;
  const st = it.state === "failed" && it.completionUnconfirmed ? is("failed", "Unconfirmed") : DELEGATE_STATE[it.state];
  const result = it.state === "done" ? it.result : it.state === "failed" || it.state === "cancelled" ? it.final : undefined;
  return cardRow(it, {
    icon: cli ?? "bean", ...st,
    title: it.continued ? (p.followUp ? `↻ following up (${p.followUp}/${FOLLOW_UP_MAX})` : "↻ continuing") : firstLine(task),
    sub: [cli ? AGENT_NAMES[cli] : "agent", project, p.skillName].filter(Boolean).join(" · "),
    body: lines(!pending && task, browser && `🌐 uses your browser${pending && cli === "codex" ? " and computer" : ""}`,
      !pending && !it.continued && it.id === c.grantCardId && "Follow-ups of this task continue this session automatically while this chat is open."),
    ...(it.state === "running" && it.tail.length ? { steps: it.tail.map((t) => ({ text: t })) } : {}),
    ...(lines(result, pics.links) ? { result: lines(result, pics.links) } : {}),
    ...(it.state === "failed" && it.error ? { error: it.error } : {}),
    ...(pics.images ? { images: pics.images } : {}),
  }, pending ? [
    button("start", "Start", (v) => {
      const now = delegateChoice(it, c, v);
      c.onDelegateConfirm(it.id, v.prompt!, { projectPath: now.projectPath, ...(now.model ? { model: now.model } : {}), ...(now.effort ? { effort: now.effort } : {}), ...(now.cli ? { cli: now.cli } : {}) });
    }, { style: "primary", ...(cli ? {} : { blocked: "Enable a CLI in Settings" }) }),
    button("dismiss", "Not now", () => c.onDelegateDismiss(it.id)),
  ] : [
    ...(it.state === "running" ? [button("stop", it.continued ? "Stop" : "Cancel", () => c.onDelegateCancelTask(it.id), { style: "danger" })] : []),
    ...(!c.continued && !c.away && canContinueLive(it, c.clis, c.openAgents ?? []) ? [button("live", "Continue live", () => c.onContinueLive(it.id))] : []),
    ...(it.id === c.runAgainCardId ? [button("again", it.state === "expired" ? "Start again" : "Run again", () => c.onDelegateRunAgain(it.id))] : []),
  ], pending ? (v) => delegateFields(it, c, v) : undefined);
}

/** The props ChatSession gave a component it hands down already built. */
const propsOf = <C extends (p: never) => unknown>(node: ComponentChildren): Parameters<C>[0] | undefined => (node as VNode<Parameters<C>[0]> | null)?.props;

function plan(raw: Item<"plan">, c: RowContext): Built {
  const p = propsOf<typeof PlanCard>(c.renderPlan(raw))!;
  const bar = propsOf<typeof PlanBar>(c.planBar);
  const { item: it, again } = p;
  const { run } = it;
  const steps = it.plan.steps;
  const tone = planCardState(it);
  const on = bar && bar.item.id === it.id && run && it.planId !== undefined && !planEnded(it) ? bar : undefined;
  const at = run?.stepIndex ?? 0;
  const step = steps[at];
  const others = on && run?.state === "paused" && run.reassignable && step?.kind === "delegate" ? on.agents.filter((a) => a !== step.cli) : [];
  const swap = c.swap && c.swap.generation === run?.generation && others.includes(c.swap.cli) ? c.swap.cli : undefined;
  const control = (id: Parameters<NonNullable<typeof on>["onControl"]>[0], label: string, style?: Action["style"]): Button => button(id, label, () => on!.onControl(id), style ? { style } : {});
  const kind = pausedKind(it);
  const done = it.planId !== undefined && run?.state === "done";
  const graduate = done && p.canGraduate && !it.sprout;
  const controls = !on ? []
    : run!.state === "running" ? [control("pause", "Pause"), control("stop", "Stop", "danger")]
    : run!.state === "checkpoint" ? [control("approve", "Continue", "primary"), control("stop", "Stop", "danger")]
    : swap && step ? [
      button("swap", `Run with ${AGENT_NAMES[swap]}`, () => on.onReassign(step.id, swap).finally(() => c.onSwap(undefined)), { style: "primary" }),
      button("keep", "Cancel", () => c.onSwap(undefined)),
    ]
    : kind === "exhausted" ? [control("oneMore", "One more", "primary"), control("skip", "Skip"), control("stop", "End", "danger")]
    : [
      control("resume", kind === "failed" ? "Retry" : kind === "command" ? "Run again" : "Resume", "primary"), control("skip", "Skip"), control("stop", "Stop", "danger"),
      ...others.map((cli) => button(`use:${cli}`, `Use ${AGENT_NAMES[cli]}`, () => c.onSwap({ cli, generation: run!.generation }))),
    ];
  const waits = on && (run!.state === "paused" || run!.state === "checkpoint");
  return cardRow(it, {
    icon: "plan", title: `Plan · ${steps.length} step${steps.length === 1 ? "" : "s"}`, sub: p.projectName,
    ...(!tone ? ASKS : is(waits ? "asks" : CARD_STATE[tone[1]], on ? railWhere(it) : tone[0])),
    body: lines(
      it.state === "pending" && it.note,
      it.state === "pending" && "Live agents run with permissions bypassed and may edit the repo's scripts before a command runs. To change the plan, reply to Bean.",
      swap && step?.kind === "delegate" ? reassignAsk(it, at, step.cli, swap)
        : on ? run!.reason && `${run!.reason}${kind === "command" ? " — the check may have finished meanwhile; Run again repeats it" : ""}`
        : planEnded(it) && run?.reason,
      run?.note && "Note saved",
      planOffered(it) && "The project may have changed since the earlier steps ran.",
      again?.note,
      it.sprout && `Saved as the sprout "${it.sprout}" — on demand until you pick a schedule in Sprouts on your Mac.`,
      graduate && sproutDisclosure(it.plan),
    ),
    ...(it.error ? { error: it.error } : {}),
    steps: [...steps.map((s) => {
      const live = run?.steps.find((x) => x.id === s.id);
      const was = run?.reassigned?.find((r) => r.stepId === s.id)?.from;
      const st = live?.status;
      return {
        text: [
          `${s.kind === "delegate" ? `${AGENT_NAMES[s.cli]}${was ? ` (was ${AGENT_NAMES[was]})` : ""}` : "Check"}: ${s.kind === "command" ? s.command : s.instruction}`,
          [stepWord(s, live), s.checkpoint === "push" && "asks before it runs", failLine(s, steps)].filter(Boolean).join(" · "),
        ].filter(Boolean).join("\n"),
        ...(st === "passed" ? { state: "done" as const } : st === "running" || st === "waiting" ? { state: "now" as const } : st === "failed" || st === "interrupted" ? { state: "failed" as const } : {}),
      };
    }), ...(it.plan.noteFinale ? [{ text: `Note: Save new note "${it.plan.noteFinale.title}"`, ...(run?.note ? { state: "done" as const } : {}) }] : [])],
  }, [
    ...(it.state === "pending" ? [button("start", "Start", p.onStart, { style: "primary" }), button("cancel", "Cancel", p.onCancel)] : []),
    ...controls,
    ...(planOffered(it) ? [button("continue", `Continue from step ${(run?.expired?.stepIndex ?? 0) + 1}…`, p.onContinue, { style: "primary" })] : []),
    ...(again ? [button("again", again.label, () => p.onAgain?.())] : []),
    ...(graduate ? [button("sprout", "Save as Sprout", async (v) => {
      if (!v.name?.trim()) throw new Error("Give the sprout a name first.");
      const problem = await p.onGraduate(v.name.trim());
      if (problem) throw new Error(problem);
    })] : []),
    ...(run?.note && it.planId ? [button("undoNote", "Undo note", p.onUndoNote)] : []),
  ], graduate ? plain(text("name", "Sprout name", it.plan.noteFinale?.title ?? "")) : undefined);
}

function receipt(it: Item<"memory"> | Item<"forgot">, c: RowContext): Built {
  const undo = (run: Run): Button => button("undo", "Undo", run, it.state === "undoing" ? { blocked: "Undoing…" } : {});
  if (it.kind === "memory") {
    const facts = it.saved.map((m) => (m.category ? `${m.text} (${m.category})` : m.text)).join("; ");
    const undone = it.state === "undone";
    return built({ id: it.id, kind: "status", tone: undone ? "info" : "done", text: `${undone ? "Forgot" : "Remembered"}: ${facts}` },
      undone || it.state === "kept" ? [] : [undo(() => c.onMemoryUndo(it.id))]);
  }
  return built({
    id: it.id, kind: "status", tone: it.state === "error" ? "error" : it.state === "restored" ? "info" : "done",
    text: `🧠 ${it.state === "restored" ? "Restored" : "Forgot"} — ${it.text}${it.state === "error" ? ` · Couldn't restore: ${it.error ?? "unknown error"}` : ""}`,
  }, it.state === "restored" || it.state === "kept" ? [] : [undo(() => c.onForgetUndo(it.id))]);
}

/** Where a chat that moved to Discord goes on. */
export const threadButtons = (c: RowContext): Button[] => [
  ...(c.onReconnect ? [button("reconnect", "Reconnect here", c.onReconnect, c.offline ? { blocked: offlineText } : c.busy ? { blocked: `${c.beanName} is still answering.` } : {})] : []),
  button("thread", c.onReconnect ? "View thread" : "Open thread", () => c.onOpenContinued?.()),
];

/** null = shows nothing; not undefined, so that a kind missing here fails the type check. */
function item(it: ChatItem, c: RowContext): Built | null {
  switch (it.kind) {
    case "user": return me(it, c);
    case "reply": return reply(it, c);
    case "working": return built({ id: it.id, kind: "working", who: itemAgent(it) ?? "bean", text: it.text }, []);
    case "status": return status(it, c);
    case "post": return say(it, c);
    case "dm": return dm(it, c);
    case "task-link": return built({ id: it.id, kind: "status", tone: "done", text: `Moved to a task chat · ${it.title}` }, [button("open", "Open", () => c.onOpenTask?.(it.threadId))]);
    case "continued": return built({ id: it.id, kind: "status", tone: "done", text: `Continued in Discord · ${it.title}` }, threadButtons(c));
    case "memory": case "forgot": return receipt(it, c);
    case "proposal": return proposal(it, c);
    case "note": return note(it, c);
    case "skill": return skill(it, c);
    case "todo": return todo(it, c);
    case "sprout": return sprout(it, c);
    case "send": return send(it, c);
    case "coordination": return coordination(it, c);
    case "routine": return routine(it, c);
    case "offer": return offer(it, c);
    case "delegate": return delegate(it, c);
    case "plan": return plan(it, c);
    case "summary": return null;
  }
}

/** What the desktop says in bars around the composer, as the last rows. */
function bars(c: RowContext): Built[] {
  const bar = (id: string, tone: Row["tone"], t: string, ...buttons: Button[]): Built => built({ id: `bar-${id}`, kind: "status", tone, text: t }, buttons);
  const offline = c.offline ? { blocked: offlineText } : {};
  const out: Built[] = [];
  if (c.linked?.delivery?.state === "unreachable" && c.onUnlinkThread) {
    out.push(bar("unreachable", "error", `Can't reach #${c.linked.title} in Discord (deleted or no access). Unlinking keeps this chat's history.`,
      button("unlink", "Unlink", c.onUnlinkThread, c.busy ? { blocked: `${c.beanName} is still answering.` } : offline)));
  }
  if (c.onReopen) out.push(bar("reopen", "info", "This chat was closed on the core while you were away — copy anything unsent, then reopen it to pick up its agent session.", button("reopen", "Reopen", c.onReopen, offline)));
  if (c.moving && !c.away) out.push(bar("moving", "info", c.moving));
  if (c.botHeld) {
    out.push(bar("bot", "info", `${AGENT_NAMES[c.botHeld]} · running in Discord bot`,
      ...(c.onBotStop ? [button("stop", "Stop", c.onBotStop)] : []), ...(c.onBotContinue ? [button("live", "Continue live here", c.onBotContinue, offline)] : [])));
  } else if (c.botEnded && !c.roster?.length) {
    out.push(bar("bot", "info", `${AGENT_NAMES[c.botEnded]} · ended`, ...(c.onBotContinue ? [button("live", "Continue live", c.onBotContinue, offline)] : [])));
  }
  if (c.mode !== "bean" && c.incognito) out.push(bar("record", "info", `Off the record covers ${c.beanName} only — ${AGENT_NAMES[c.mode]} keeps its own transcript.`));
  return out;
}

/** The chat as the native UI draws it, in order. */
export function buildRows(c: RowContext): Built[] {
  const dividers = timeDividers(c.items);
  const out: Built[] = [];
  const add = (it: ChatItem): void => {
    const at = dividers.get(it.id);
    if (at) out.push(built({ id: `gap-${it.id}`, kind: "divider", text: dividerLabel(at) }, []));
    const row = isOutcomeTurn(it) ? null : item(it, c); // its card already shows the outcome
    if (row) out.push(row);
  };
  const batches = new Set<string>();
  for (const it of c.items) {
    if (it.kind !== "post" || it.batch === undefined || it.postKind === "pulse" || it.postKind === "reminder") { add(it); continue; }
    if (batches.has(it.batch)) continue;
    batches.add(it.batch);
    const batch = c.items.filter((x) => x.kind === "post" && x.batch === it.batch);
    if (batch.length > 1) out.push(built({ id: `batch-${it.batch}`, kind: "divider", text: `While you were away · ${batch.length}` }, []));
    batch.forEach(add);
  }
  return [...out, ...bars(c)];
}

/** Runs a row's button: the fields' shown values, with the user's on top. */
export function runAction(rows: readonly Built[], rowId: string, action: string, values: Record<string, string> = {}): unknown {
  const b = rows.find((x) => x.row.id === rowId);
  const shown = (b?.row.card?.actions ?? b?.row.actions)?.find((a) => a.id === action);
  const run = b?.run[action];
  if (!b || !shown || !run) throw new Error("That can't be done any more.");
  if (shown.blocked) throw new Error(shown.blocked);
  return run({ ...values, ...Object.fromEntries((b.fields?.(values) ?? []).map((f) => [f.id, f.value])) });
}
