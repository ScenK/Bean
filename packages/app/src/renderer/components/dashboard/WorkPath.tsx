import { useLayoutEffect, useRef, useState } from "preact/hooks";
import type { Routine, WorkEntry } from "@bean/core";
import type { RoutineStateView } from "@bean/host";
import type { DashboardRunTarget } from "../../../channels.js";
import { Markdown } from "../../shared/Markdown.js";
import { agentMark } from "../../shared/marks.js";
import { usePersonaName } from "../../shared/persona-name.js";
import { runOf } from "./desk.js";
import { RunSteps } from "./RunSteps.js";
import { entryView, outlineOf, type Detail } from "./work-page.js";
import { buildPath, stepView, type PathStep } from "./work-path.js";

const COL = 116; // .bean-work-path's columns and gap
const GAP = 28;

/** "How it got here" (#1788). The lines show order only. */
export function WorkPath({ detail, routines, states, open, openRun }: {
  detail: Detail; routines: readonly Routine[]; states: Record<string, RoutineStateView>; open: (id: string) => void; openRun: (t: DashboardRunTarget) => void;
}) {
  const bean = usePersonaName();
  const now = new Date();
  const path = buildPath(detail);
  const steps = path.flat();
  const views = new Map(steps.map((s) => [s.key, stepView(s, routines, bean, now)]));
  const [picked, setPicked] = useState<string | undefined>(undefined);
  const [focused, setFocused] = useState<string | undefined>(undefined);
  const box = useRef<HTMLDivElement>(null);
  const empty = steps.length === 0;
  useLayoutEffect(() => { if (box.current) box.current.scrollLeft = box.current.scrollWidth; }, [empty]);

  /** The one Tab stop: where the focus was, else the newest. */
  const stop = steps.find((s) => s.key === focused) ?? steps.at(-1);
  const selected = steps.find((s) => s.key === picked);
  const key = [...new Map([...views.values()].flatMap((v) => v.agents).map((a) => [a.label, a])).values()];
  const rows = Math.max(1, ...path.map((c) => c.length));
  /** A node's middle, in half rows from the top; its column is centred. */
  const middle = (column: readonly PathStep[], i: number): number => rows - column.length + 2 * i + 1;

  const onKeyDown = (e: KeyboardEvent & { currentTarget: HTMLElement }): void => {
    if (!stop || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const at = steps.indexOf(stop);
    const col = path.findIndex((c) => c.includes(stop));
    const beside = (c: PathStep[] | undefined): PathStep | undefined => c?.[Math.min(path[col]!.indexOf(stop), c.length - 1)];
    const to: Record<string, () => PathStep | undefined> = {
      ArrowRight: () => beside(path[col + 1]), ArrowLeft: () => beside(path[col - 1]), ArrowDown: () => steps[at + 1], ArrowUp: () => steps[at - 1],
      Home: () => steps[0], End: () => steps.at(-1),
    };
    if (!Object.hasOwn(to, e.key)) return;
    e.preventDefault();
    const next = to[e.key]!();
    if (next) e.currentTarget.querySelectorAll("button")[steps.indexOf(next)]?.focus();
  };

  const entry = (e: WorkEntry) => {
    const v = entryView(e, now);
    // A run going through several tasks ends some legs before it is over itself: Sprouts has no record of it yet.
    // One older than the whole history was dropped from it.
    const state = e.routine ? states[e.routine] : undefined;
    const oldest = state?.history.at(-1)?.startedAt;
    const going = e.kind === "leg" && (e.status === "running"
      || (e.finishedAt !== undefined && state?.running === true && !state.history.some((r) => r.id === e.runId) && !(oldest && e.startedAt < oldest)));
    const run = e.kind === "leg" && e.runId && !going ? runOf(e, states) : undefined;
    const outline = outlineOf(e);
    const who = [...new Set(outline.map((o) => agentMark(o.who, bean).label))].join(" and ");
    return (
      <li key={e.id}>
        <span class="bean-desk-num">{v.when}</span>
        <div class="bean-desk-main">
          <p><b>{v.who}</b> {v.result}{who ? ` · ${who}` : ""}{run ? <> · <button type="button" class="bean-desk-link" aria-label={`Open the run: ${v.who}, ${v.when}`} onClick={() => openRun(run)}>Open the run</button></> : null}</p>
          {v.summary ? <div class="bean-work-said"><Markdown text={v.summary} /></div> : null}
          {v.text ? <p class="bean-work-said">{v.text}</p> : null}
          {outline.length > 0 ? (
            <ol class="bean-work-steps" aria-label="Its steps">
              {outline.map((o, i) => {
                const { label, color } = agentMark(o.who, bean);
                return <li key={i} style={{ "--step-c": color }}><i class="bean-desk-dot" aria-hidden="true" />{o.label} <span class="bean-desk-dim">{[label, o.verdict ?? (o.ok ? "finished" : "failed"), o.round ? `round ${o.round}` : ""].filter(Boolean).join(" · ")}</span></li>;
              })}
            </ol>
          ) : null}
          {going && e.routine && e.runId ? <RunSteps runId={e.runId} todoId={e.todoId} detail={detail} /> : null}
        </div>
      </li>
    );
  };

  return (
    <details class="bean-desk-section bean-work-path-fold" open>
      <summary><h2 class="bean-desk-label">How it got here</h2></summary>
      {detail.older > 0 ? <p class="bean-desk-dim">{detail.older} earlier {detail.older === 1 ? "step isn't" : "steps aren't"} shown.</p> : null}
      {empty ? <p class="bean-desk-dim">Nothing has run yet.</p> : (
        <>
          <div class="bean-work-path-box" ref={box}>
            <div class="bean-work-path-grid">
              <svg aria-hidden="true" viewBox={`0 0 ${path.length * (COL + GAP) - GAP} ${rows * 2}`} preserveAspectRatio="none">
                {path.slice(1).flatMap((column, c) => path[c]!.flatMap((_, i) => column.map((__, j) => {
                  const x = c * (COL + GAP) + COL;
                  const [from, to, half] = [middle(path[c]!, i), middle(column, j), x + GAP / 2];
                  return <path key={`${c}-${i}-${j}`} d={`M${x} ${from}C${half} ${from} ${half} ${to} ${x + GAP} ${to}`} />;
                })))}
              </svg>
              <ol class="bean-work-path" style={{ gridTemplateRows: `repeat(${rows * 2}, 1fr)` }} onKeyDown={onKeyDown}>
                {path.flatMap((column, c) => column.map((s, i) => {
                  const v = views.get(s.key)!;
                  const yours = s.kind === "now" || (s.kind === "own" && s.entries[0]!.kind === "verdict");
                  return (
                    <li key={s.key} style={{ gridColumn: c + 1, gridRow: `${middle(column, i)} / span 2` }}>
                      <button
                        type="button" class={`bean-work-node${yours ? " bean-work-node--you" : ""}${s.kind === "now" ? " bean-work-node--now" : ""}`}
                        aria-label={v.name} aria-pressed={s.kind === "child" ? undefined : s.key === picked} tabIndex={s === stop ? 0 : -1} style={{ "--step-c": v.color }}
                        onFocus={() => setFocused(s.key)} onClick={() => { if (s.kind === "child") open(s.child.id); else setPicked(s.key); }}
                      >
                        <b><i class="bean-desk-dot" aria-hidden="true" /><span>{v.title}</span></b>
                        <small>{v.word}</small><small>{v.when}</small>
                      </button>
                    </li>
                  );
                }))}
              </ol>
            </div>
          </div>
          <div class="bean-work-key">{key.map((a) => <span key={a.label} style={{ "--step-c": a.color }}><i class="bean-desk-dot" aria-hidden="true" />{a.label}</span>)}</div>
          <div class="bean-work-leg" role="region" aria-label="The selected step">
            {selected?.kind === "own" ? <ol class="bean-work-legs">{selected.entries.map(entry)}</ol>
              : <p class={selected ? undefined : "bean-desk-dim"}>{selected ? "This is where you are now." : "Select a step to see what happened there."}</p>}
          </div>
        </>
      )}
    </details>
  );
}
