import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { effortLabel, modelEfforts } from "@bean/core/models";
import { isTextDocument, readTextDocument } from "@bean/core/text-document";
import type { LiveCli } from "@bean/core";
import { PROJECT_LOCKED } from "../renderer/components/chat/AgentPill.js";
import { agentModels, imageLabel, isLiveAgent, mappedImageLabels } from "../renderer/components/chat/agent-mode.js";
import { routeOf } from "../renderer/components/chat/mentions.js";
import { quoteOf } from "../renderer/components/chat/quote.js";
import { offeredReactions } from "../renderer/components/chat/reactions.js";
import { legacyAgentSlash, resolveSlash, slashMenu } from "../renderer/components/chat/slash-commands.js";
import { AGENT_NAMES } from "../renderer/shared/AgentAvatar.js";
import { useCapabilities } from "../renderer/shared/capabilities.js";
import { DOC_NO_PATH, docFileGuard, imageFileGuard, insertDroppedPath, isDocument, type ReactionName } from "../renderer/shared/chat-types.js";
import { coreOffline, useCoreStatus } from "../renderer/shared/core-status.js";
import { usePersonaName } from "../renderer/shared/persona-name.js";
import { unsupportedCopy } from "../renderer/shared/remote-refusal.js";
import { post } from "./native.js";
import { buildRows, projectOptions, runAction, threadButtons, type PanelProps, type RowContext } from "./rows.js";
import { answerChat, flushChat, showChat, translate } from "./screen.js";
import type { Action, Asks, ChatView, Field, SendResult } from "./wire.js";

// ChatPanel's stand-in for a page nobody sees: SwiftUI draws the chat and owns the draft.
export * from "../renderer/components/chat/ChatPanel.js";

interface Panel extends RowContext {
  textDocuments: "yes" | "no" | "unknown";
  host: string;
  /** A send waits for its project: the field shows though Bean is addressed. */
  gated: boolean;
}

const sizeOf = (base64: string): number => Math.floor((base64.length * 3) / 4);
/** What goes in place of the composer, and what its buttons do. */
function readOnly(p: Panel): { text: string; buttons: Array<Action & { run: (v: Record<string, string>) => unknown }> } | undefined {
  const { leave, linked } = p;
  if (leave) {
    return { text: leave.title, buttons: [{ id: "keep", label: "Keep working", run: leave.onKeep }, { id: "leave", label: leave.stop, style: "danger", run: leave.onLeave }] };
  }
  if (p.away) return { text: p.away.text, buttons: p.away.action && p.onAway ? [{ id: "away", label: p.away.action, run: p.onAway, ...(p.offline ? { blocked: `Waiting for ${p.host}…` } : {}) }] : [] };
  if (p.continued) return { text: `Continued in Discord · ${p.continued.title}`, buttons: threadButtons(p) };
  if (linked?.delivery?.state !== "owner-changed") return undefined;
  return {
    text: "This thread belongs to a different Discord owner now — unlink to keep chatting here.",
    buttons: p.onUnlinkThread ? [{ id: "unlink", label: "Unlink", run: p.onUnlinkThread, ...(p.offline ? { blocked: `Waiting for ${p.host}…` } : {}) }] : [],
  };
}

function projectField(p: Panel): Field {
  const open = p.roster?.[0]?.projectPath;
  const st = p.projectState;
  const value = open ?? (st.status === "established" ? st.path : p.projects.length ? "?" : "");
  const all = projectOptions(p.projects, value === "?" ? "" : value, "Scratch");
  return {
    id: "project", label: "Project", kind: "pick", value,
    options: open !== undefined ? all.filter((o) => o.id === open) : [
      ...(value === "?" ? [{ id: "?", label: "Choose project" }] : []),
      ...all.map((o) => (st.status === "unset" && o.id === st.suggestion ? { ...o, detail: "last used" } : o)),
    ],
  };
}

function viewOf(p: Panel): ChatView {
  const { mode, live } = p;
  const agent = isLiveAgent(mode) ? mode : undefined;
  const nameOf = (id: string): string => p.runModels.find((m) => m.id === id)?.label ?? id;
  const model = live ? live.model ?? "" : agent ? p.agentModel : p.model;
  const models = agent && !live ? agentModels(p.runModels, agent).map((m) => ({ id: m.id, label: m.label })) : model ? [{ id: model, label: nameOf(model) }] : [];
  const effort = live ? live.effort : p.agentEffort;
  // An open session's model and effort are fixed: only what it runs with is listed.
  const efforts = live ? (effort ? [effort] : []) : agent ? modelEfforts(p.runModels, agent, model)?.efforts ?? [] : p.beanEfforts ?? [];
  const stop = p.stopTarget;
  const closed = readOnly(p);
  const placeOf = (path: string): string => p.projects.find((x) => x.path === path)?.name ?? (path || "scratch");
  return {
    mountId: p.mountId, draftKey: p.home ? "home" : p.threadId ?? p.mountId, home: p.home === true, beanName: p.beanName, incognito: p.incognito, canIncognito: p.linked === undefined, mode,
    agents: [{ who: "bean", name: p.beanName, open: false }, ...p.clis.filter(isLiveAgent).map((who) => ({ who, name: AGENT_NAMES[who], open: p.openAgents?.includes(who) === true }))],
    open: (p.roster ?? []).map((r) => ({
      who: r.agent, busy: r.busy, stopping: r.stopping === true, project: placeOf(r.projectPath),
      ...(r.model ? { model: `${nameOf(r.model)}${r.effort ? ` · ${effortLabel(r.effort)}` : ""}` } : {}),
    })),
    busy: p.busy || p.roster?.some((r) => r.busy) === true,
    ...(stop ? { stop: { label: stop.stopping ? "Stopping…" : stop.agent ? `Stop ${AGENT_NAMES[stop.agent]}` : "Stop" } } : {}),
    model: { id: "model", label: "Model", kind: "pick", value: model, options: models },
    ...(efforts.length ? { effort: { id: "effort", label: "Effort", kind: "pick" as const, value: effort ?? "", options: [...(agent ? [] : [{ id: "", label: "default" }]), ...efforts.map((e) => ({ id: e, label: effortLabel(e) }))] } } : {}),
    ...(agent || p.gated ? { project: projectField(p) } : {}),
    skills: slashMenu("/", mode, { skills: p.skills, delegate: { projects: p.projects, clis: p.clis, models: p.runModels, delegateCli: p.delegateCli, lastUsedModels: p.lastUsedModels } })
      .map((s) => ({ name: s.slug, description: s.description || s.caption })),
    ...(p.pdf && !agent ? { document: { name: p.pdf.filename, sent: p.pdf.sent } } : {}),
    ...(closed ? { readOnly: { text: closed.text, actions: closed.buttons.map(({ run: _, ...a }) => a) } } : {}),
    newPosts: p.homePosts === true,
  };
}

export function ChatPanel(props: PanelProps) {
  const caps = useCapabilities();
  const core = useCoreStatus();
  const beanName = usePersonaName();
  const [swap, onSwap] = useState<RowContext["swap"]>(undefined);
  const [bots, setBots] = useState<RowContext["bots"]>({});
  const gated = useRef(false);
  const sending = useRef(false);
  const { hidden } = props;
  const now = useRef<Panel>(undefined as unknown as Panel);
  now.current = {
    ...props, beanName, bots, swap, onSwap, gated: gated.current,
    offline: coreOffline(core), host: caps.host ?? "the core", textDocuments: caps.textDocuments,
    canForce: caps.support("chatBoardConfirm") === "yes",
    blocked: (op) => ({ yes: undefined, no: unsupportedCopy(caps), unknown: "Waiting for the core…" })[caps.support(op)],
  };

  const rows = () => buildRows(now.current);
  // Every render: any prop may change a row. screen.ts posts only what did.
  useLayoutEffect(() => { if (!hidden) showChat(() => ({ view: viewOf(now.current), rows: rows() })); });

  const send = async ({ text: draft, images = [], quote }: Parameters<Asks["send"]>[0]): Promise<SendResult> => {
    const p = now.current;
    const held = (hint?: string): SendResult => ({ kind: "held", ...(hint ? { hint } : {}) });
    if (p.away) return held(p.away.text);
    if (p.offline) return held(`Waiting for ${p.host}…`);
    if (sending.current) return held("The last message is still being sent.");
    for (const [i, img] of images.entries()) {
      const problem = imageFileGuard(img.mimeType, sizeOf(img.data), i);
      if (problem) return held(problem);
    }
    const { mode } = p;
    const skills = { skills: p.skills };
    const route = routeOf(draft, mode);
    // Reaches only live agents with a message: it goes even while Bean answers.
    const liveOnly = !route.bare && (route.to.every(isLiveAgent) || (route.to.length > 1 && route.to.some(isLiveAgent))) && !resolveSlash(route.ask, route.to[0]!, skills);
    if (p.busy && !p.canQueue && !liveOnly) return held(`${beanName} is still answering.`);
    const legacy = legacyAgentSlash(draft, mode, skills);
    if (legacy) return held(`Use @${legacy} — / is for skills now.`);
    const one = route.mentioned && route.to.length === 1 ? route.to[0]! : undefined;
    if (one && isLiveAgent(one) && images.length > 0 && resolveSlash(route.ask, one, skills)) return held(`Send @${one} /skill without images — attach them in the next message.`);
    if (p.busy && !liveOnly && (route.mentioned || resolveSlash(draft, mode, skills))) return held(`${beanName} is still answering — send the command once the reply is in.`);
    const stray = route.to.includes("bean") ? mappedImageLabels(draft, p.imageLabels) : [];
    if (stray.length > 0) {
      const agent = p.imageLabels.get(stray[0]!)?.agent;
      const single = stray.length === 1;
      return held(`${stray.map(imageLabel).join(", ")} ${single ? "was" : "were"} attached for ${agent ? AGENT_NAMES[agent] : "an agent"} — attach ${single ? "it" : "them"} again to show ${beanName}.`);
    }
    const quoted = quote === undefined ? undefined : p.items.find((it) => it.id === quote);
    const q = quoted && quoteOf(quoted);
    if (quote !== undefined && !q) return held("The message you're replying to is no longer in this chat.");
    sending.current = true;
    if (p.stagedRef) p.stagedRef.current = images.length; // a switch away while they upload keeps the chat
    try {
      let text = draft.trim();
      let rest = images;
      // The addressed agent reads images as files, named by labels in the text. An `@agent` send stages its own.
      if (isLiveAgent(mode) && !route.mentioned && images.length > 0) {
        let paths: string[];
        try { paths = await Promise.all(images.map(p.onStageImage)); } catch { return held("Couldn't attach that image."); }
        paths.forEach((path, i) => {
          const label = p.onImageLabel(path, text, mode, `data:${images[i]!.mimeType};base64,${images[i]!.data}`);
          text = insertDroppedPath(text, label, text.length, text.length).value;
        });
        text = text.trimEnd();
        rest = [];
      }
      text ||= rest.length > 0 ? "(image)" : p.pdf && !p.pdf.sent && mode === "bean" ? (isTextDocument(p.pdf.filename) ? "(file)" : "(PDF)") : "";
      if (!text) return held();
      const verdict = await now.current.onSend(text, rest.length > 0 ? rest : undefined, q);
      if (verdict.kind === "sent") { gated.current = false; return verdict; }
      if (verdict.reason !== "gate") return held(verdict.hint);
      const { projectsStatus } = now.current;
      if (projectsStatus === "loading") return held(`Loading projects from ${p.host}… send it again in a moment.`);
      if (projectsStatus === "error") p.onRetryProjects();
      gated.current = true;
      now.current = { ...now.current, gated: true };
      flushChat(); // the picker's options must be there before this answer
      return { kind: "held", pickProject: true, ...(projectsStatus === "error" ? { hint: `Couldn't load projects from ${p.host}` } : {}) };
    } finally {
      sending.current = false;
      if (p.stagedRef) p.stagedRef.current = 0;
    }
  };

  const pick = ({ field, value }: { field: string; value: string }): void => {
    const p = now.current;
    if (field === "project") {
      if (value === "?") return;
      const taken = value === "" && p.projectsStatus === "error" ? p.onUseScratch() : p.onPickProject(value);
      if (!taken) throw new Error(PROJECT_LOCKED);
      return;
    }
    if (p.live) throw new Error("End session to change model");
    if (p.busy) throw new Error(`${beanName} is still answering.`);
    if (field === "effort") p.onPickEffort(value || undefined);
    else if (isLiveAgent(p.mode)) p.onPickModel(value);
  };

  const attachDocument = ({ name, data, mimeType }: Parameters<Asks["attachDocument"]>[0]): string | null => {
    const p = now.current;
    if (p.mode !== "bean") return DOC_NO_PATH;
    if (!isDocument(mimeType, name)) return "Only PDFs and .txt, .md or .csv files can be attached.";
    const isText = isTextDocument(name);
    const problem = docFileGuard(name, sizeOf(data));
    if (problem) return problem;
    if (isText && p.textDocuments !== "yes") return p.textDocuments === "unknown" ? "Waiting for the core…" : `The core on ${p.host} is too old to read text files — update it to attach this one.`;
    const read = isText ? readTextDocument(data) : undefined;
    if (read && "problem" in read) return read.problem;
    p.onAttachPdf({ data, filename: name || "document.pdf", size: sizeOf(data), path: "" });
    return null;
  };

  useLayoutEffect(() => {
    if (hidden) return;
    answerChat({
      send, attachDocument, pick, translate,
      removeDocument: () => now.current.onRemovePdf(),
      stop: () => { if (now.current.stopTarget && !now.current.stopTarget.stopping) now.current.onStopTurn(); },
      stopAgent: ({ who }) => now.current.onStopAgent(who as LiveCli),
      endAgent: ({ who }) => now.current.onEndAgent(who as LiveCli),
      pickAgent: ({ who }) => {
        if (now.current.busy) throw new Error(`${now.current.beanName} is still answering.`);
        now.current.onPickAgent(who);
      },
      toggleIncognito: () => {
        if (now.current.linked) throw new Error("Linked to Discord — unlink first.");
        now.current.onToggleIncognito();
      },
      react: ({ row, reaction }) => {
        const p = now.current;
        const it = p.items.find((x) => x.id === row);
        if (it && !p.reactBusy?.has(`${row}:${reaction}`) && offeredReactions(it, p.incognito).includes(reaction as ReactionName)) p.onReact?.(row, reaction as ReactionName);
      },
      rowAction: async ({ row, action }) => { await runAction(rows(), row, action); },
      cardAction: async ({ row, action, values }) => { await runAction(rows(), row, action, values); },
      cardFields: ({ row, values }) => rows().find((b) => b.row.id === row)?.fields?.(values) ?? [],
      viewAction: async ({ action }) => {
        const b = readOnly(now.current)?.buttons.find((x) => x.id === action);
        if (b?.blocked) throw new Error(b.blocked);
        await b?.run({});
      },
      homePosts: () => now.current.onHomePosts?.(),
    });
    now.current.onSlashOpen(); // the skills may have changed since it was last on screen
  }, [hidden]);

  const { refill, prefillUrl, initialQuote, mountId, reactFailed } = props;
  useEffect(() => {
    if (refill) post({ type: "refill", mountId, text: refill.text, ...(refill.images?.length ? { images: refill.images } : {}), ...(refill.quote?.id ? { quote: refill.quote.id } : {}) });
  }, [refill]);
  useEffect(() => { if (typeof prefillUrl === "string") post({ type: "refill", mountId, text: `${prefillUrl} ` }); }, [prefillUrl]);
  useEffect(() => { if (initialQuote?.id) post({ type: "refill", mountId, text: "", quote: initialQuote.id }); }, []);
  const failures = useRef(0);
  useEffect(() => {
    const n = reactFailed?.size ?? 0;
    if (n > failures.current && !hidden) post({ type: "notice", text: "That reaction didn't go through." });
    failures.current = n;
  }, [reactFailed]);
  // A message card says when its bot is off, as SendCard does.
  const sends = props.items.some((it) => it.kind === "send" && it.state === "pending");
  useEffect(() => {
    if (sends) window.bean.chatopsStatus().then((s) => { if (s) setBots({ discord: s.discord.running, teams: s.teams.running }); }, () => {});
  }, [sends]);

  return null;
}
