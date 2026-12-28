import type { ComponentChildren } from "preact";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import type { RoutineStep, WorkAction, WorkActResult, WorkRow } from "@bean/core";
import { PlainText, plainText } from "../../shared/Markdown.js";
import { spineAt, stepAgent } from "../../shared/marks.js";
import { usePersonaName } from "../../shared/persona-name.js";
import { isConnectionLost, stripIpcPrefix } from "../../shared/remote-refusal.js";
import {
  ACTION_LABELS, clock, closedBy, doneAt, foldText, headingOf, idleText, movingView, openSignal, showRows, ticketUrl, trackedText, undrawn, undrawnText, waitingView,
  type DeskAction, type ShownRow,
} from "./desk.js";
import type { Desk, DeskSection } from "./use-desk.js";

const SECTIONS: readonly DeskSection[] = ["waiting", "moving", "recent"];
/** What can change its height above or in a section. */
const PINNED = ".bean-desk-rail, .bean-desk-heading, .bean-desk-sub, .bean-desk [data-row], .bean-desk-count";
type Counts = { routine: string; count: number }[];
/** What a press of an acting button calls: `workAct` kinds that need the row's leg, and the one that doesn't. */
const ACTS = { retry: "retry", runAnyway: "runAnyway", stop: "stop" } as const;

/** Loaded thumbnails, by file id: kept files never change. */
const thumbs = new Map<string, Promise<string | undefined>>();
function Thumb({ work }: { work: WorkRow }) {
  const [src, setSrc] = useState<string | undefined>(undefined);
  const file = work.thumb?.fileId;
  useEffect(() => {
    if (!file) { setSrc(undefined); return; }
    let on = true;
    let image = thumbs.get(file);
    if (!image) {
      image = window.bean.workFile(work.id, file).then((f) => ("missing" in f ? undefined : `data:${f.mime};base64,${f.data}`), () => { thumbs.delete(file); return undefined; });
      thumbs.set(file, image);
    }
    void image.then((s) => { if (on) setSrc(s); });
    return () => { on = false; };
  }, [file]);
  return (
    <div class="bean-desk-thumb" aria-hidden="true">
      {src ? <img src={src} alt="" /> : <div class="bean-desk-sheet"><b>{work.title}</b>{work.summary ? <PlainText text={work.summary} /> : work.reason}</div>}
    </div>
  );
}

function SummaryLine({ text }: { text: string }) {
  const plain = useMemo(() => plainText(text), [text]);
  return <p class="bean-desk-line" title={plain}>{plain}</p>;
}

function StepStrip({ steps, at }: { steps: RoutineStep[]; at: number }) {
  const bean = usePersonaName();
  return (
    <div class="bean-desk-strip">
      {steps.map((s, i) => {
        const { label, color } = stepAgent(s, bean);
        const state = i < at ? "done" : i === at ? "now" : "todo";
        return (
          <span key={i} class={`bean-desk-seg bean-desk-seg--${state}`} style={{ "--step-c": color }}>
            <i class="bean-desk-dot" aria-hidden="true" />{label}{state === "done" ? " ✓" : ""}
          </span>
        );
      })}
    </div>
  );
}

const startedText = (r: { started?: "started" | "next" | "queued"; ahead?: number }, done: string): string =>
  r.started === "next" ? "It runs next." : r.started === "queued" ? (r.ahead ? `Queued, ${r.ahead} task${r.ahead === 1 ? "" : "s"} ahead of it.` : "Queued.") : done;

/** Where the Desk was when a work's page took its place: Back returns there. */
export interface DeskPlace { work: string; scroll: number; readsOpen: boolean; idleOpen: boolean }

/** What needs you, what is moving, what just finished (#1786). */
export function DeskView({ desk, project, showAll, from, open }: {
  desk: Desk; project: string | undefined; showAll: () => void; from: DeskPlace | undefined; open: (place: DeskPlace) => void;
}) {
  const bean = usePersonaName();
  const { away, waiting, error } = desk;
  // Another filter's rows are not this one's.
  const data = desk.data && desk.data.project === project ? desk.data : undefined;
  const now = new Date();
  const [, redraw] = useState(0);
  const [message, setMessage] = useState("");
  const [readsOpen, setReadsOpen] = useState(from?.readsOpen ?? false);
  const [idleOpen, setIdleOpen] = useState(from?.idleOpen ?? false);
  const [confirm, setConfirm] = useState<{ id: string; entryId: string; others: string[] } | undefined>(undefined);
  const acting = useRef(false);
  const [busy, setBusy] = useState("");
  const heading = useRef<HTMLHeadingElement>(null);
  const root = useRef<HTMLDivElement>(null);

  // Rows keep their place while the pointer or focus is in their section, and so does what is above it.
  // Focus a click left behind doesn't count: there the pointer says enough.
  const hover = useRef<DeskSection | undefined>(undefined);
  const focus = useRef<{ section: DeskSection; id: string; keyboard: boolean } | undefined>(undefined);
  const acted = useRef(new Set<string>());
  useLayoutEffect(() => {
    if (!from) return;
    const row = [...root.current?.querySelectorAll<HTMLElement>("[data-row]") ?? []].find((el) => el.dataset.row === from.work);
    (row?.querySelector<HTMLElement>(".bean-desk-title button") ?? heading.current)?.focus({ preventScroll: true });
    if (root.current?.parentElement) root.current.parentElement.scrollTop = from.scroll;
  }, []);
  const show = (w: WorkRow): void => open({ work: w.id, scroll: root.current?.parentElement?.scrollTop ?? 0, readsOpen, idleOpen });
  type Drawn = { project: string | undefined; pages: Record<DeskSection, number>; rows: Record<DeskSection, ShownRow[]>; queued: Counts; undeclared: Counts };
  const drawn = useRef<Drawn | undefined>(undefined);
  const holdsTo = (): number => Math.max(...[hover.current, focus.current?.keyboard ? focus.current.section : undefined].map((s) => (s ? SECTIONS.indexOf(s) : -1)));
  const heldTo = holdsTo();
  /** What is held also keeps its height, so nothing under the pointer moves when a text gets longer or shorter. */
  const pin = (): void => {
    const to = holdsTo();
    for (const el of root.current?.closest(".bean-desk-app")?.querySelectorAll<HTMLElement>(PINNED) ?? []) {
      const section = el.closest<HTMLElement>("[data-section]")?.dataset.section as DeskSection | undefined;
      const hold = to >= 0 && (!section || SECTIONS.indexOf(section) <= to) && !el.querySelector(".bean-desk-confirm");
      if (hold && !el.style.height) el.style.height = `${el.getBoundingClientRect().height}px`;
      else if (!hold) el.style.height = "";
      el.toggleAttribute("data-held", hold);
    }
  };
  const repin = useRef(pin);
  repin.current = pin;
  useEffect(() => {
    const app = root.current?.closest(".bean-desk-app");
    const unpin = (): void => {
      for (const el of app?.querySelectorAll<HTMLElement>(PINNED) ?? []) { el.style.height = ""; el.removeAttribute("data-held"); }
    };
    // Another width wraps the texts differently: measure again.
    const onResize = (): void => { unpin(); repin.current(); };
    window.addEventListener("resize", onResize);
    return () => { window.removeEventListener("resize", onResize); unpin(); }; // the rail outlives the Desk
  }, []);
  const before = drawn.current?.project === project ? drawn.current : undefined;
  const shown: Drawn | undefined = data && ((): Drawn => {
    const held = (s: DeskSection): boolean => before !== undefined && SECTIONS.indexOf(s) <= heldTo;
    const rows = (s: DeskSection): ShownRow[] => showRows(before?.rows[s] ?? [], data[s].items, held(s), acted.current, before !== undefined && data.pages[s] > before.pages[s]);
    /** The one-line-per-sprout counts under the rows: the same rule. */
    const counts = (s: DeskSection, was: Counts | undefined, next: Counts): Counts =>
      (held(s) && was ? was.map((c) => next.find((n) => n.routine === c.routine) ?? c) : next);
    return {
      project, pages: data.pages, rows: { waiting: rows("waiting"), moving: rows("moving"), recent: rows("recent") },
      queued: counts("moving", before?.queued, data.moving.queued), undeclared: counts("recent", before?.undeclared, data.recent.undeclared),
    };
  })();

  /** Focus that went away with its row or button: on to what took its place, the next row, or the heading. */
  useLayoutEffect(() => {
    pin();
    const lost = focus.current;
    const order = lost ? before?.rows[lost.section].map((r) => r.row.id) ?? [] : [];
    drawn.current = shown;
    if (!acting.current) acted.current.clear(); // only the read that follows the action
    if (!lost || (document.activeElement && document.activeElement !== document.body)) return;
    const buttons = [...root.current?.querySelectorAll<HTMLElement>(`[data-section="${lost.section}"] [data-row]`) ?? []];
    const from = order.indexOf(lost.id); // -1: a button below the rows
    const next = order.slice(from < 0 ? -1 : from).flatMap((id) => {
      const row = buttons.find((el) => el.dataset.row === id);
      return row?.querySelector<HTMLElement>(".bean-desk-actions :is(button:not([aria-disabled=true]), a[href])") ?? row?.querySelector<HTMLElement>("button") ?? [];
    })[0];
    focus.current = undefined;
    (next ?? heading.current)?.focus();
  });

  useEffect(() => {
    if (!message) return;
    const t = setTimeout(() => setMessage(""), 10_000);
    return () => clearTimeout(t);
  }, [message]);

  const act = async (w: WorkRow, action: WorkAction, done: string): Promise<void> => {
    if (acting.current || away) return;
    acting.current = true;
    setBusy(w.id);
    setMessage("");
    setConfirm(undefined);
    try {
      const r: WorkActResult = await window.bean.workAct(w.id, action);
      if ("refused" in r) {
        if (r.others?.length && action.kind === "stop") setConfirm({ id: w.id, entryId: action.entryId, others: r.others.map((o) => o.title) });
        else setMessage(/[.!?]$/.test(r.refused) ? r.refused : `${r.refused}.`);
      } else {
        acted.current.add(w.id);
        setMessage(startedText(r, done));
      }
    } catch (err) {
      setMessage(isConnectionLost(err) ? `${stripIpcPrefix(err)} It may have gone through.` : stripIpcPrefix(err));
    }
    await desk.refresh();
    acting.current = false;
    setBusy("");
  };

  const press = (w: WorkRow, action: DeskAction): void => {
    if (action === "open" || action === "answer" || action === "review" || action === "read") {
      show(w);
      return;
    }
    if (action === "openChat") {
      if (w.chat?.threadId) window.bean.openChatSynced("desktop", w.chat.threadId);
      return;
    }
    if (action === "signal") return openSignal(w);
    if (action === "done") { void act(w, { kind: "done", ...(w.entryId ? { entryId: w.entryId } : {}) }, "Done."); return; }
    if (action === "dismiss") { void act(w, { kind: "dismiss" }, "Closed without finishing."); return; }
    if (action === "ticket" || !w.leg) return;
    void act(w, { kind: ACTS[action], entryId: w.leg.id }, action === "stop" ? "Stopping it." : "Started.");
  };

  const button = (w: WorkRow, action: DeskAction, look: string, gone = false) => {
    const label = `${ACTION_LABELS[action]}: ${w.title}`;
    if (action === "ticket") return <a key={action} class={`bean-btn ${look} bean-desk-ticket`} href={ticketUrl(w)} aria-label={label}>{ACTION_LABELS[action]}</a>;
    return (
      <button key={action} type="button" class={look === "link" ? "bean-desk-link" : `bean-btn ${look}`} aria-label={label} aria-disabled={gone || Boolean(away) || busy === w.id} onClick={() => { if (!gone) press(w, action); }}>
        {ACTION_LABELS[action]}
      </button>
    );
  };
  const title = (w: WorkRow) => (
    <h3 class="bean-desk-title">
      <button type="button" onClick={() => show(w)}><i class="bean-desk-spine" style={{ background: spineAt(desk.projects.findIndex((p) => p.name === w.project)) }} aria-hidden="true" />{w.title}</button>
    </h3>
  );
  const where = (w: WorkRow): string => [w.project ?? "No project", w.chat ? "Chat" : w.leg?.routine].filter(Boolean).join(" · ");
  const LEFT = "This has moved on.";

  const waitingRow = ({ row: w, gone }: ShownRow) => {
    const v = waitingView(w, now);
    return (
      <article key={w.id} class="bean-desk-wait" data-row={w.id}>
        <Thumb work={w} />
        <div class="bean-desk-main">
          <p class={`bean-desk-word${w.ask === "stuck" ? " bean-desk-word--stuck" : ""}`}>{v.word}</p>
          {title(w)}
          {!gone && v.line === w.summary ? <SummaryLine text={v.line} /> : <p class="bean-desk-line" title={v.line}>{gone ? LEFT : v.line}</p>}
          {v.more && !gone ? <p class="bean-desk-line">{v.more}</p> : null}
          <p class="bean-desk-dim">{where(w)}</p>
        </div>
        <div class="bean-desk-actions">
          {v.actions.map((a, i) => button(w, a, i > 0 || a === "dismiss" || (w.ask === "read" && !w.chat) ? "bean-btn--ghost" : "", gone))}
        </div>
      </article>
    );
  };

  const movingRow = ({ row: w, gone }: ShownRow) => {
    const steps = data?.routines.find((r) => r.name === w.leg?.routine)?.steps ?? [];
    const step = w.running && steps[w.running.step - 1];
    const v = movingView(w, now, step ? stepAgent(step, bean).label : undefined);
    const asking = confirm?.id === w.id ? confirm : undefined;
    return (
      <article key={w.id} class="bean-desk-row" data-row={w.id}>
        <div class="bean-desk-main">{title(w)}<p class="bean-desk-dim">{where(w)}</p></div>
        <div class="bean-desk-progress">
          {(w.running || w.hold) && steps.length > 0 ? <StepStrip steps={steps} at={w.running ? w.running.step - 1 : -1} /> : null}
          <p class="bean-desk-line">{w.hold && !gone ? <i class="bean-desk-dot bean-desk-dot--hold" aria-hidden="true" /> : null}{gone ? LEFT : v.line}</p>
        </div>
        <div class="bean-desk-actions">{asking ? null : v.actions.map((a) => button(w, a, "link", gone))}</div>
        {asking ? (
          <div class="bean-desk-confirm">
            <span>This run also works on {asking.others.join(", ")}.</span>
            <button type="button" class="bean-btn bean-btn--ghost" onClick={() => setConfirm(undefined)}>Keep it running</button>
            <button type="button" class="bean-btn" aria-disabled={Boolean(away)} onClick={() => void act(w, { kind: "stop", entryId: asking.entryId, all: true }, "Stopping it.")}>Stop all {asking.others.length + 1}</button>
          </div>
        ) : null}
      </article>
    );
  };

  const recentRow = ({ row: w }: ShownRow) => (
    <article key={w.id} class="bean-desk-done" data-row={w.id}>
      <span class="bean-desk-num">{doneAt(w.closedAt ?? w.updatedAt, now)}</span>
      <div class="bean-desk-main">{title(w)}{w.summary ? <span class="bean-desk-dim bean-desk-done-line"><PlainText text={w.summary} /></span> : null}</div>
      <span class="bean-desk-dim"><i class="bean-desk-dot bean-desk-dot--ok" aria-hidden="true" />{closedBy(w)}</span>
    </article>
  );

  const section = (id: DeskSection, label: string | undefined, count: number, body: ComponentChildren) => (
    <section
      class="bean-desk-section" data-section={id} aria-label={label ?? "Waiting for you"}
      onMouseEnter={() => { hover.current = id; pin(); }}
      onMouseLeave={() => { hover.current = undefined; redraw((n) => n + 1); }}
      onFocusIn={(e) => {
        const on = e.target as HTMLElement;
        focus.current = { section: id, id: on.closest<HTMLElement>("[data-row]")?.dataset.row ?? "", keyboard: on.matches(":focus-visible") };
        pin();
      }}
      onFocusOut={(e) => {
        // A row that is being removed blurs first and is gone right after: the layout effect moves focus on.
        const from = e.target as HTMLElement;
        const was = focus.current;
        queueMicrotask(() => {
          if (!from.isConnected || focus.current !== was) return;
          focus.current = undefined;
          redraw((n) => n + 1);
        });
      }}
    >
      {label ? <h2 class="bean-desk-label">{label} <span>{count}{data?.[id].next ? "+" : ""}</span></h2> : null}
      {body}
      {data?.[id].next ? <button type="button" class="bean-desk-link bean-desk-more" onClick={() => desk.showMore(id)}>Show more</button> : null}
    </section>
  );

  const { text, elsewhere } = headingOf(waiting, project);
  const time = desk.data ? ` Showing ${clock(desk.data.at)}.` : "";
  const fresh = shown && data ? undrawn(SECTIONS.map((s) => ({ rows: shown.rows[s], next: data[s].items }))) : 0;
  const reads = shown?.rows.waiting.filter((r) => r.folded) ?? [];
  const idle = shown?.rows.moving.filter((r) => r.folded) ?? [];
  const sum = (c: Counts): number => c.reduce((n, x) => n + x.count, 0);
  return (
    <main class="bean-desk">
      <div class="bean-desk-wrap" ref={root}>
        <h1 class="bean-desk-heading" tabIndex={-1} ref={heading}>{data ? `${text}${elsewhere > 0 ? "." : ""}` : error ? "Couldn't load work" : "Loading work…"}</h1>
        {/* Always there, so a failed refresh moves no row. */}
        <p class="bean-desk-sub">
          {away ? <span>{away}{time}</span>
            : error ? <span>{desk.data ? `Couldn't refresh.${time}` : error} <button type="button" class="bean-desk-link" onClick={() => void desk.refresh()}>Retry</button></span>
            : data && elsewhere > 0 ? <span><span class="bean-desk-elsewhere">{fresh > 0 ? `${fresh} new · ` : ""}{elsewhere} in other projects.</span> <button type="button" class="bean-desk-link" onClick={showAll}>Show all</button></span>
            : fresh > 0 ? <span>{undrawnText(fresh)}</span>
            : data && desk.firstVisit ? <span>{trackedText(data.waiting.trackedSince, now)}</span> : null}
        </p>
        {shown && data ? (
          <>
            {section("waiting", undefined, 0, (
              <>
                {shown.rows.waiting.filter((r) => !r.folded).map(waitingRow)}
                {reads.length > 0 ? (
                  <div class="bean-desk-fold" data-row="reads">
                    <button type="button" class="bean-desk-link" aria-expanded={readsOpen} onClick={() => setReadsOpen(!readsOpen)}>{readsOpen ? "▾" : "▸"} {foldText(reads.map((r) => r.row))}</button>
                  </div>
                ) : null}
                {readsOpen ? reads.map(waitingRow) : null}
              </>
            ))}
            {section("moving", "In progress", data.moving.items.length + sum(data.moving.queued), (
              <>
                {shown.rows.moving.filter((r) => !r.folded).map(movingRow)}
                {idle.length > 0 ? (
                  <div class="bean-desk-fold" data-row="idle">
                    <button type="button" class="bean-desk-link" aria-expanded={idleOpen} onClick={() => setIdleOpen(!idleOpen)}>{idleOpen ? "▾" : "▸"} {idleText(idle.length)}</button>
                  </div>
                ) : null}
                {idleOpen ? idle.map(movingRow) : null}
                {shown.queued.map((q) => <p key={q.routine} class="bean-desk-count">{q.count} queued for {q.routine}</p>)}
                {shown.rows.moving.length + shown.queued.length === 0 ? <p class="bean-desk-dim">Nothing is running.</p> : null}
              </>
            ))}
            {section("recent", "Recently finished", data.recent.items.length + sum(data.recent.undeclared), (
              <>
                {shown.rows.recent.map(recentRow)}
                {shown.undeclared.map((u) => (
                  <p key={u.routine} class="bean-desk-count" data-row={`!${u.routine}`}>
                    {u.routine} finished {u.count === 1 ? "once" : `${u.count} times`} · no ending set
                    {data.routines.some((r) => r.name === u.routine) ? (
                      <button type="button" class="bean-desk-link" aria-label={`Set ending: ${u.routine}`} onClick={() => void window.bean.openComponent("routines", { routine: u.routine, tab: "recipe" })}>Set ending</button>
                    ) : null}
                  </p>
                ))}
                {shown.rows.recent.length + shown.undeclared.length === 0 ? <p class="bean-desk-dim">Nothing finished in the last day.</p> : null}
              </>
            ))}
          </>
        ) : null}
      </div>
      <div class="bean-desk-toast" role="status">{message}</div>
    </main>
  );
}
