// Pure logic of "How it got here" (#1788): a work's own entries and its children as a path, in the order they started.
import type { Routine, WorkAsk, WorkEntry, WorkRow } from "@bean/core";
import { agentMark, stepWho, type AgentMark } from "../../shared/marks.js";
import { atText, shortRef, stateWord } from "./desk.js";
import { planWord, whenText, type Detail } from "./work-page.js";

/** `entries` = one entry, or the repeated rounds of one sprout; `now` = the work waits for the owner. */
export type PathStep = { key: string } & ({ kind: "own"; entries: WorkEntry[] } | { kind: "child"; child: WorkRow } | { kind: "now"; ask: WorkAsk; at: string });

/** Columns from old to new; one with several steps holds children, side by side. */
export function buildPath({ work, entries, children }: Pick<Detail, "work" | "entries" | "children">): PathStep[][] {
  // A quiet run did nothing, unless it left something for the owner.
  const own = entries.filter((e) => e.kind !== "leg" || e.status !== "quiet" || e.payload.problem !== undefined);
  const items = [...own.map((e) => ({ at: e.startedAt, e })), ...children.map((c) => ({ at: c.createdAt, c }))]
    .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  const path: PathStep[][] = [];
  for (const item of items) {
    const column = path.at(-1);
    const last = column?.at(-1);
    if ("c" in item) {
      const step: PathStep = { key: item.c.id, kind: "child", child: item.c };
      if (last?.kind === "child") column!.push(step); else path.push([step]);
      continue;
    }
    const { e } = item;
    const before = last?.kind === "own" ? last.entries.at(-1) : undefined;
    if (last?.kind === "own" && e.kind === "leg" && before?.kind === "leg" && before.routine === e.routine && before.payload.agent === e.payload.agent) last.entries.push(e);
    else path.push([{ key: e.id, kind: "own", entries: [e] }]);
  }
  if (work.state === "waiting" && work.ask) {
    const asking = entries.find((e) => e.id === work.entryId);
    path.push([{ key: "now", kind: "now", ask: work.ask, at: asking?.finishedAt ?? asking?.startedAt ?? work.updatedAt }]);
  }
  return path;
}

const LEG = {
  queued: "Queued", running: "Running", ok: "Finished", quiet: "Found nothing", failed: "Failed", "needs-attention": "Stopped by a check",
  stopped: "Stopped", interrupted: "Cut off", cancelled: "Removed",
} as const;
const VERDICT = { accepted: "Accepted", read: "Read", dismissed: "Closed", "sent-back": "Sent back", reopened: "Reopened" } as const;
const NOW: Record<WorkAsk, string> = { accept: "You accept", read: "You read", decide: "You answer", stuck: "You decide" };
const YOU: AgentMark = { label: "You", color: "var(--bean-accent)" };

/** What a node says; `name` = the same for a screen reader, with who ran it. */
export interface StepView { title: string; word: string; when: string; agents: AgentMark[]; color: string; name: string }

export function stepView(s: PathStep, routines: readonly Routine[], bean: string, now: Date): StepView {
  const planned = (routine: string | undefined): string[] => routines.find((r) => r.name === routine)?.steps.map(stepWho) ?? [];
  const view = (title: string, word: string, when: string, who: readonly string[], spoken = title, nobody = "Unknown agent"): StepView => {
    const agents = who.length > 0 ? [...new Set(who)].map((w) => agentMark(w, bean)) : [{ label: nobody, color: "var(--bean-text-dim)" }];
    // One dot: the first agent, a check only when nothing else ran.
    const main = who.find((w) => w !== "command") ?? who[0];
    return { title, word, when, agents, color: main === undefined ? agents[0]!.color : agentMark(main, bean).color, name: [spoken, agents.map((a) => a.label).join(" and "), word, when].join(", ") };
  };
  const yours = (title: string, word: string, when: string): StepView => ({ title, word, when, agents: [YOU], color: YOU.color, name: `${title}, ${word}, ${when}` });
  const short = (iso: string): string => atText(iso, now).replace(/^at /, "");
  if (s.kind === "now") return yours(NOW[s.ask], "Waiting", `since ${short(s.at)}`);
  if (s.kind === "child") {
    const { child: c } = s;
    const title = c.ref ? `${shortRef(c.ref)} ${c.title}` : c.title;
    return view(title, stateWord(c, now), short(c.createdAt), planned(c.leg?.routine), c.ref ? `Ticket ${title}` : title, c.leg ? undefined : "Unassigned");
  }
  const e = s.entries.at(-1)!;
  if (e.kind === "verdict") return yours("You", VERDICT[e.payload.action], whenText(e, now));
  if (e.kind === "plan") {
    const word = planWord(e);
    return view("Plan", word[0]!.toUpperCase() + word.slice(1), whenText(e, now), e.payload.steps.map((x) => x.who));
  }
  const agent = e.kind === "leg" ? e.payload.agent : undefined;
  const title = `${e.routine ?? (agent ? agentMark(agent, bean).label : "Bean")}${s.entries.length > 1 ? ` ×${s.entries.length}` : ""}`;
  if (e.kind === "question") return view(title, !e.payload.settled ? "Asked" : e.payload.settled.by === "replaced" ? "Asked again later" : "Answered", whenText(e, now), planned(e.routine));
  const ran = e.payload.outline?.map((o) => o.who) ?? [];
  return view(title, LEG[e.status], whenText(e, now), ran.length > 0 ? ran : agent ? [agent] : planned(e.routine));
}
