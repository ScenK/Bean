import { useEffect, useState } from "preact/hooks";
import type { HandoffEdge, Routine, SignalEntry, SignalGuard, SignalWriteDecl } from "@bean/core";
import { coordinationOf, SIGNAL_KEY_RE } from "@bean/core/coordination-types";
import { evaluateGuards, guardsText } from "@bean/core/standing";
import type { RoutineStateView } from "@bean/host";
import type { Support } from "../../shared/capabilities.js";
import {
  addRow, bindWrite, checkPreview, declaredKeys, DEFAULT_TTL, guardsSentence, handoffPreview, handoffSourceNotes, loopNote, newEdge, otherWriters, queuePreview, rowProblem, rowsOf,
  setRow, shortTtlNote, signalSourceText, stepLabel, valuesOf, withDraft, type HandoffPreview,
} from "./coordination-text.js";
import type { ScheduleZone } from "./core-zone.js";

// The Sprouts editor's coordination controls (#1669): the header's hold banner, the guards under When,
// the handoffs under Report and the signals under Settings. `board` = support("boardList"): only "yes"
// edits, "no" (an older core, which ignores all of it) reads with a notice, "unknown" just reads.

const val = (e: Event): string => (e.target as HTMLInputElement | HTMLSelectElement).value;
const text = (v: unknown): string => (typeof v === "string" ? v : "");

export const OLD_CORE_NOTICE = "This core ignores holds and handoffs — these sprouts run regardless. Update it in About.";
const OldCoreNotice = ({ board }: { board: Support }) =>
  board === "no" ? <div class="bean-routines-coord-note bean-routines-coord-note--bad" role="note">{OLD_CORE_NOTICE}</div> : null;

const Remove = ({ label, onClick }: { label: string; onClick: () => void }) => (
  <button type="button" class="bean-skills-delete-link" aria-label={label} title="Remove" onClick={onClick}>×</button>
);

/** A field or an entry a hand edit broke: said, with the one thing left to do. */
const Broken = ({ onRemove }: { onRemove: () => void }) => (
  <div class="bean-routines-coord-row"><span class="bean-routines-coord-note--bad">Unreadable entry in the file</span><Remove label="Remove the unreadable entry" onClick={onRemove} /></div>
);
const BrokenField = ({ draft, field, setDraft }: { draft: Routine; field: "writes" | "requires" | "then"; setDraft: (r: Routine) => void }) =>
  draft[field] !== undefined && !Array.isArray(draft[field]) ? <Broken onRemove={() => setDraft({ ...draft, [field]: undefined })} /> : null;

const RowProblem = ({ draft, field, i, started }: { draft: Routine; field: "writes" | "requires" | "then"; i: number; started: boolean }) => {
  const problem = started ? rowProblem(draft, field, i) : undefined; // a row just added isn't wrong yet
  return problem ? <div class="bean-routines-coord-note bean-routines-coord-note--bad" role="note">⚠ {problem}</div> : null;
};

interface EditorProps { draft: Routine; setDraft: (r: Routine) => void; selected: string | undefined; routines: Routine[]; board: Support }

const openSignal = (signal?: string): void => void window.bean.openComponent("dashboard", { view: "signals", ...(signal ? { signal } : {}) });

/** Guards in words, for When's read view and an older core. Nothing without guards. */
export function GuardsRead({ draft, board }: { draft: Routine; board: Support }) {
  const sentence = guardsSentence(coordinationOf(draft).requires);
  return sentence ? (
    <>
      <div class="bean-routines-read-sentence bean-routines-guards-read">{sentence}</div>
      <OldCoreNotice board={board} />
    </>
  ) : null;
}

/** "Hold while… / Only run when…" in When's edit panel. */
export function GuardsEditor({ draft, setDraft, selected, routines, board }: EditorProps) {
  if (board !== "yes") return <GuardsRead draft={draft} board={board} />;
  const all = withDraft(routines, draft, selected);
  const sentence = guardsSentence(coordinationOf(draft).requires);
  const add = (mode: SignalGuard["mode"]): void => setDraft(addRow(draft, "requires", { mode, key: "", is: "" }));
  return (
    <div class="bean-routines-coord">
      <BrokenField draft={draft} field="requires" setDraft={setDraft} />
      <datalist id="bean-signal-keys">{declaredKeys(all).map((k) => <option key={k} value={k} />)}</datalist>
      {rowsOf<SignalGuard>(draft.requires).map((g, i) => {
        if (!g) return <Broken key={i} onRemove={() => setDraft(setRow(draft, "requires", i, undefined))} />;
        const key = text(g.key);
        const values = valuesOf(key, all);
        return (
          <div key={i} class="bean-routines-coord-item">
            <div class="bean-routines-coord-row bean-routines-sentence">
              {g.mode === "needs" ? "Only run when" : "Hold while"}
              <input class="bean-input" type="text" list="bean-signal-keys" spellcheck={false} placeholder="signal" aria-label={`Condition ${i + 1} signal`} value={key}
                onInput={(e) => setDraft(setRow(draft, "requires", i, { ...g, key: val(e).trim() }))} />
              =
              <input class="bean-input" type="text" list={`bean-signal-values-${i}`} spellcheck={false} placeholder="value" aria-label={`Condition ${i + 1} value`} value={text(g.is)}
                onInput={(e) => setDraft(setRow(draft, "requires", i, { ...g, is: val(e).trim() }))} />
              <datalist id={`bean-signal-values-${i}`}>{values.map((v) => <option key={v} value={v} />)}</datalist>
              <Remove label={`Remove condition ${i + 1}`} onClick={() => setDraft(setRow(draft, "requires", i, undefined))} />
            </div>
            <RowProblem draft={draft} field="requires" i={i} started={key !== "" && text(g.is) !== ""} />
            {SIGNAL_KEY_RE.test(key) && values.length === 0 ? (
              <div class="bean-routines-coord-note" role="note">
                Nothing sets this yet · <button type="button" class="bean-routines-custom-link" onClick={() => openSignal(key)}>Set it now</button>
              </div>
            ) : values.length > 0 && text(g.is) && !values.includes(text(g.is)) ? (
              <div class="bean-routines-coord-note" role="note">No sprout sets it to {text(g.is)} — only {values.join(", ")}.</div>
            ) : null}
          </div>
        );
      })}
      {sentence ? <div class="bean-routines-coord-note bean-routines-guards-read">{sentence}</div> : null}
      <div class="bean-routines-coord-row">
        <button type="button" class="bean-routines-sink-add" onClick={() => add("blockIf")}>+ Hold while…</button>
        <span aria-hidden="true">/</span>
        <button type="button" class="bean-routines-sink-add" onClick={() => add("needs")}>Only run when…</button>
      </div>
    </div>
  );
}

const onText = (e: Partial<HandoffEdge>, draft: Routine): string => {
  const on = e.on;
  if (typeof on !== "object" || on === null) return "it finishes ok";
  return `${stepLabel(draft.steps, draft.steps.findIndex((s) => s.id === on.stepId))} chooses ${on.route}`;
};

/** A handoff's preview, by its action. */
const previewOf = (action: HandoffEdge["action"] | undefined, target: string, routines: Routine[], states: Record<string, RoutineStateView>, zone: ScheduleZone, handoffCheck: Support): HandoffPreview =>
  action === "queue" ? queuePreview(target, routines, states, new Date(), zone)
    : action === "check" ? checkPreview(target, routines, states, new Date(), zone) : handoffPreview(target, routines, states, handoffCheck);

const Checks = ({ e, draft }: { e: Partial<HandoffEdge>; draft: Routine }) => <>When {onText(e, draft)}, checks <b>{text(e.target)}</b>{e.includeQuiet ? " — quiet runs too" : ""}</>;

export const OLD_CORE_CHECK_NOTICE = "This core can't check other sprouts, so this sprout won't run by itself. Remove this handoff, or update the core in About.";
/** A core that runs handoffs but refuses a `check` one. One without handoffs at all just ignores it. */
const OldCoreCheckNotice = ({ draft, board, handoffCheck }: { draft: Routine; board: Support; handoffCheck: Support }) =>
  board === "yes" && handoffCheck === "no" && rowsOf<HandoffEdge>(draft.then).some((e) => e?.action === "check")
    ? <div class="bean-routines-coord-note bean-routines-coord-note--bad" role="note">{OLD_CORE_CHECK_NOTICE}</div> : null;

interface HandoffsProps { draft: Routine; routines: Routine[]; states: Record<string, RoutineStateView>; zone: ScheduleZone; board: Support; handoffCheck: Support; openTarget: (name: string) => void }

const OpenIt = ({ name, openTarget }: { name: string; openTarget: (name: string) => void }) => (
  <> · <button type="button" class="bean-routines-custom-link" aria-label={`Open ${name}`} onClick={() => openTarget(name)}>Open it</button></>
);

/** Handoffs in words, for Report's read view and an older core. `removeCheck` = checks can still be removed. */
export function HandoffsRead({ draft, routines, states, zone, board, handoffCheck, openTarget, removeCheck }: HandoffsProps & { removeCheck?: (id: string) => void }) {
  const { then } = coordinationOf(draft);
  if (then.length === 0) return null;
  return (
    <>
      {then.map((e) => {
        const p = board !== "yes" || (e.action === "check" && handoffCheck !== "yes") ? undefined : previewOf(e.action, e.target, routines, states, zone, handoffCheck);
        return (
          <div key={e.id} class="bean-routines-handoff-line">
            {e.action === "check" ? <Checks e={e} draft={draft} />
              : <>When {onText(e, draft)}, {e.action === "queue" ? <>queues “{e.task}” in</> : "starts"} <b>{e.target}</b>{e.includeQuiet ? " — quiet runs too" : ""}</>}
            {p?.bad || p?.warn ? <span class={p.bad ? "bean-routines-coord-note--bad" : ""}> · {p.text}</span> : null}
            {p?.bad && p.fix === "open" ? <OpenIt name={e.target} openTarget={openTarget} /> : null}
            {e.action === "check" && removeCheck ? <> <Remove label={`Remove the check of ${e.target}`} onClick={() => removeCheck(e.id)} /></> : null}
          </div>
        );
      })}
      <OldCoreNotice board={board} />
      <OldCoreCheckNotice draft={draft} board={board} handoffCheck={handoffCheck} />
    </>
  );
}

/** "Then start another sprout…", "Then queue in…" and "Then check a watch…" in Report's edit panel. */
export function HandoffsEditor(props: EditorProps & HandoffsProps & {
  notifyOnly: boolean; canSave: boolean; fixTarget: (name: string, fix: "on" | "switch") => void;
}) {
  const { draft, setDraft, selected, routines, board, states, zone, notifyOnly, canSave, fixTarget, handoffCheck, openTarget } = props;
  if (board !== "yes") {
    return <HandoffsRead draft={draft} routines={routines} states={states} zone={zone} board={board} handoffCheck={handoffCheck} openTarget={openTarget}
      removeCheck={(id) => setDraft(setRow(draft, "then", rowsOf<HandoffEdge>(draft.then).findIndex((e) => e?.id === id), undefined))} />;
  }
  const targets = routines.filter((r) => r.name !== (selected ?? draft.name) && !states[r.name]?.ended?.archived);
  const takers = targets.filter((r) => r.todoDriven);
  const watches = targets.filter((r) => r.watch);
  const routes = draft.steps.flatMap((s, i) => (s.id ? (s.route?.paths ?? []).map((p) => ({ route: p.when, stepId: s.id!, label: `${stepLabel(draft.steps, i)} chooses ${p.when}` })) : []));
  const loop = loopNote(draft.name, withDraft(routines, draft, selected));
  return (
    <div class="bean-routines-coord bean-routines-handoffs">
      <BrokenField draft={draft} field="then" setDraft={setDraft} />
      {rowsOf<HandoffEdge>(draft.then).map((e, i) => {
        if (!e) return <Broken key={i} onRemove={() => setDraft(setRow(draft, "then", i, undefined))} />;
        const target = text(e.target);
        if (e.action === "check" && handoffCheck !== "yes") {
          return (
            <div key={text(e.id) || i} class="bean-routines-coord-row bean-routines-handoff-line">
              <span><Checks e={e} draft={draft} /></span>
              <Remove label={`Remove handoff ${i + 1}`} onClick={() => setDraft(setRow(draft, "then", i, undefined))} />
            </div>
          );
        }
        const on = typeof e.on === "object" && e.on !== null ? routes.findIndex((r) => r.route === (e.on as { route: string }).route && r.stepId === (e.on as { stepId: string }).stepId) : -2;
        const queue = e.action === "queue";
        const { task, dedupeKey } = e as { task?: unknown; dedupeKey?: unknown };
        // One with no steps never hands off (said below), so what a handoff would do is moot.
        const preview = target && !notifyOnly ? previewOf(e.action, target, routines, states, zone, handoffCheck) : undefined;
        const fix = preview?.fix;
        const noteId = `bean-handoff-note-${i}`;
        return (
          <div key={text(e.id) || i} class="bean-routines-coord-item">
            <div class="bean-routines-coord-row bean-routines-sentence">
              When
              <select class="bean-routines-chip-select" aria-label={`Handoff ${i + 1} condition`} value={String(on)}
                onChange={(ev) => {
                  const r = routes[Number(val(ev))];
                  const { on: _on, ...rest } = e;
                  setDraft(setRow(draft, "then", i, r ? { ...rest, on: { route: r.route, stepId: r.stepId } } : rest));
                }}>
                <option value="-2">it finishes ok</option>
                {on === -1 ? <option value="-1">a choice that&apos;s gone</option> : null}
                {routes.map((r, n) => <option key={n} value={String(n)}>{r.label}</option>)}
              </select>
              {queue ? (
                <>
                  queue
                  <input class="bean-input bean-routines-coord-task" type="text" placeholder="Task" aria-label={`Handoff ${i + 1} task`} value={text(task)}
                    onInput={(ev) => setDraft(setRow(draft, "then", i, { ...e, task: val(ev) }))} />
                  in
                </>
              ) : e.action === "check" ? "check" : "start"}
              <select class="bean-routines-chip-select" aria-label={`Handoff ${i + 1} sprout`} aria-describedby={preview ? noteId : undefined} data-handoff-target value={target}
                onChange={(ev) => setDraft(setRow(draft, "then", i, { ...e, target: val(ev) }))}>
                <option value="" disabled>choose a sprout…</option>
                {[...new Set([...(queue ? takers : e.action === "check" ? watches : targets).map((r) => r.name), ...(target ? [target] : [])])].map((n) => <option key={n} value={n}>{n}</option>)}
              </select>
              <label class="bean-routines-sink-row">
                <input type="checkbox" checked={e.includeQuiet === true}
                  onChange={(ev) => {
                    const { includeQuiet: _q, ...rest } = e;
                    setDraft(setRow(draft, "then", i, (ev.target as HTMLInputElement).checked ? { ...rest, includeQuiet: true } : rest));
                  }} />
                quiet runs too
              </label>
              <Remove label={`Remove handoff ${i + 1}`} onClick={() => setDraft(setRow(draft, "then", i, undefined))} />
            </div>
            {queue ? (
              <label class="bean-routines-coord-row">
                Dedupe key
                <input class="bean-input bean-input--boxed" type="text" spellcheck={false} placeholder="optional" aria-label={`Handoff ${i + 1} dedupe key`}
                  title="While a task with the same key waits, another isn't added. Empty = this handoff's own." value={text(dedupeKey)}
                  onInput={(ev) => {
                    const { dedupeKey: _k, ...rest } = e as { dedupeKey?: unknown };
                    setDraft(setRow(draft, "then", i, val(ev) ? { ...rest, dedupeKey: val(ev) } : rest));
                  }} />
              </label>
            ) : null}
            <RowProblem draft={draft} field="then" i={i} started={target !== "" && (!queue || text(task) !== "")} />
            {preview ? (
              <div id={noteId} class={`bean-routines-coord-note${preview.bad ? " bean-routines-coord-note--bad" : ""}`} role="note">
                {preview.text}
                {fix === "open" ? <OpenIt name={target} openTarget={openTarget} /> : fix === "check" ? (
                  <> · <button type="button" class="bean-routines-custom-link" aria-label={`Check ${target}'s watch instead`}
                    onClick={(ev) => {
                      // This button goes away with the edit: leave the cursor on the row.
                      ev.currentTarget.closest(".bean-routines-coord-item")?.querySelector<HTMLElement>("[data-handoff-target]")?.focus();
                      setDraft(setRow(draft, "then", i, { ...e, action: "check" }));
                    }}>Check its watch instead</button></>
                ) : fix ? (
                  <> · <button type="button" class="bean-routines-custom-link" disabled={!canSave} onClick={() => fixTarget(target, fix)}>
                    {fix === "on" ? "Turn it on" : "Switch to After another sprout"}
                  </button></>
                ) : null}
              </div>
            ) : null}
          </div>
        );
      })}
      <OldCoreCheckNotice draft={draft} board={board} handoffCheck={handoffCheck} />
      {handoffSourceNotes(draft).map((n) => <div key={n} class="bean-routines-coord-note" role="note">{n}</div>)}
      {loop ? <div class="bean-routines-coord-note" role="note">{loop}</div> : null}
      {notifyOnly ? null : (
        <div class="bean-routines-coord-row">
          <button type="button" class="bean-routines-sink-add" onClick={() => setDraft(addRow(draft, "then", newEdge(draft, "")))}>+ Then start another sprout…</button>
          {takers.length > 0 ? <button type="button" class="bean-routines-sink-add" onClick={() => setDraft(addRow(draft, "then", newEdge(draft, "", "queue")))}>+ Then queue in…</button> : null}
          {handoffCheck === "yes" && watches.length > 0 ? <button type="button" class="bean-routines-sink-add" onClick={() => setDraft(addRow(draft, "then", newEdge(draft, "", "check")))}>+ Then check a watch…</button> : null}
        </div>
      )}
    </div>
  );
}

const TTL_PRESETS: [string, string][] = [["60", "1 hour"], ["360", "6 hours"], ["1440", "24 hours"], ["4320", "3 days"], ["10080", "7 days"], ["null", "Until cleared"]];
const splitValues = (s: string): string[] => [...new Set(s.split(/[\s,]+/).filter(Boolean))];

/** The closed value list as one text field; it keeps what's typed (a trailing comma) while it means the same. */
function ValuesInput({ values, label, onValues }: { values: string[]; label: string; onValues: (v: string[]) => void }) {
  const [typed, setTyped] = useState(values.join(", "));
  const shown = JSON.stringify(splitValues(typed)) === JSON.stringify(values) ? typed : values.join(", ");
  return <input class="bean-input bean-input--boxed" type="text" spellcheck={false} placeholder="ok, low" aria-label={label} value={shown}
    onInput={(e) => { setTyped(val(e)); onValues(splitValues(val(e))); }} />;
}

function WriteRow({ draft, setDraft, i, w, all }: { draft: Routine; setDraft: (r: Routine) => void; i: number; w: Partial<SignalWriteDecl> & { stepId?: string }; all: Routine[] }) {
  const [custom, setCustom] = useState(false);
  const set = (patch: Partial<SignalWriteDecl>): void => setDraft(setRow(draft, "writes", i, { ...w, ...patch }));
  const key = text(w.key);
  const values = Array.isArray(w.values) ? w.values.filter((v) => typeof v === "string") : [];
  const ttl = String(w.ttlMinutes);
  const isCustom = custom || !TTL_PRESETS.some(([v]) => v === ttl);
  const at = w.on === "step" ? draft.steps.findIndex((s) => s.id !== undefined && s.id === w.stepId) : -1;
  const others = key ? otherWriters(draft.name, key, all) : [];
  const short = shortTtlNote(draft, w);
  return (
    <div class="bean-routines-coord-item" data-write={i}>
      <div class="bean-routines-coord-row">
        <select class="bean-routines-chip-select" aria-label={`Signal ${i + 1} is set by`} value={w.on === "poll" ? "poll" : at >= 0 ? String(at) : ""}
          onChange={(e) => setDraft(bindWrite(draft, i, val(e) === "poll" ? "poll" : Number(val(e))))}>
          <option value="" disabled>choose a step…</option>
          {draft.watch?.kind === "command" || w.on === "poll" ? <option value="poll">Each check of the watch command</option> : null}
          {draft.steps.map((_, n) => <option key={n} value={String(n)}>{stepLabel(draft.steps, n)}</option>)}
        </select>
        <input class="bean-input bean-input--boxed" type="text" spellcheck={false} placeholder="signal" aria-label={`Signal ${i + 1} name`} value={key} onInput={(e) => set({ key: val(e).trim() })} />
        =
        <ValuesInput values={values} label={`Signal ${i + 1} values`} onValues={(v) => set({ values: v })} />
        <label class="bean-routines-coord-row">
          lasts
          <select class="bean-routines-chip-select" data-write-ttl={i} aria-label={`Signal ${i + 1} lasts`} value={isCustom ? "custom" : ttl}
            onChange={(e) => {
              setCustom(val(e) === "custom");
              if (val(e) === "custom") { if (w.ttlMinutes === null) set({ ttlMinutes: DEFAULT_TTL }); } else set({ ttlMinutes: val(e) === "null" ? null : Number(val(e)) });
            }}>
            {TTL_PRESETS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            <option value="custom">Custom…</option>
          </select>
        </label>
        {isCustom ? (
          <label class="bean-routines-coord-row">
            <input class="bean-input bean-input--boxed bean-routines-coord-minutes" type="number" min={1} max={525600} aria-label={`Signal ${i + 1} minutes`}
              value={typeof w.ttlMinutes === "number" && w.ttlMinutes > 0 ? w.ttlMinutes : ""} onInput={(e) => set({ ttlMinutes: Number(val(e)) })} />
            minutes
          </label>
        ) : null}
        <Remove label={`Remove signal ${i + 1}`} onClick={() => setDraft(setRow(draft, "writes", i, undefined))} />
      </div>
      <RowProblem draft={draft} field="writes" i={i} started={key !== "" && values.length > 0} />
      {others.length > 0 ? <div class="bean-routines-coord-note" role="note">Also set by {others.join(", ")} — the last one wins.</div> : null}
      {short ? <div class="bean-routines-coord-note" role="note">{short}</div> : null}
    </div>
  );
}

/** Settings' "Signals it can set". `focusTtl` = the row whose lifetime to put the cursor on (a deep link's). */
export function WritesEditor({ draft, setDraft, selected, routines, board, focusTtl, onFocused }: EditorProps & { focusTtl: number | undefined; onFocused: () => void }) {
  useEffect(() => {
    if (focusTtl === undefined) return;
    const el = document.querySelector<HTMLSelectElement>(`[data-write-ttl="${focusTtl}"]`);
    if (!el) return; // not drawn yet: the core hasn't said it runs signals
    el.scrollIntoView?.({ block: "center" });
    el.focus();
    onFocused();
  }, [focusTtl, board, draft.writes]);
  if (board !== "yes") {
    return (
      <>
        {coordinationOf(draft).writes.map((w, i) => (
          <div key={i} class="bean-routines-read-sentence">
            <b>{w.key}</b> = {w.values.join(", ")} · {w.on === "poll" ? "each check of the watch command" : stepLabel(draft.steps, draft.steps.findIndex((s) => s.id === w.stepId))}
          </div>
        ))}
        <OldCoreNotice board={board} />
      </>
    );
  }
  const all = withDraft(routines, draft, selected);
  const poll = draft.watch?.kind === "command";
  const add = (): void => {
    const i = Array.isArray(draft.writes) ? draft.writes.length : 0;
    setDraft(bindWrite(addRow(draft, "writes", { key: "", values: [], ttlMinutes: DEFAULT_TTL, on: "poll" }), i, poll ? "poll" : draft.steps.length - 1));
  };
  return (
    <>
      <BrokenField draft={draft} field="writes" setDraft={setDraft} />
      {rowsOf<SignalWriteDecl>(draft.writes).map((w, i) => w
        ? <WriteRow key={i} draft={draft} setDraft={setDraft} i={i} w={w} all={all} />
        : <Broken key={i} onRemove={() => setDraft(setRow(draft, "writes", i, undefined))} />)}
      {poll || draft.steps.length > 0 ? <button type="button" class="bean-routines-sink-add" onClick={add}>+ Add a signal…</button> : null}
      <span class="bean-routines-section-note">Other sprouts can hold while, or only run when, a signal has a value. Only the values listed here are accepted.</span>
    </>
  );
}

/** A run by hand its guards refused: an on-demand sprout's standing doesn't say so. */
export interface HoldRefusal { name: string; text: string; canForce: boolean }

/** The header's hold: what blocks, who set it and until when, and the ways past it. */
export function HoldBanner(props: {
  state: RoutineStateView | undefined; guards: readonly SignalGuard[]; refusal: HoldRefusal | undefined; zone: ScheduleZone; asOf: string | undefined; canAct: boolean;
  runAnyway: { label: string; disabled: boolean; run: () => void }; drop: (slotAt: string) => void;
}) {
  const { state, guards, refusal, zone, asOf, canAct, runAnyway, drop } = props;
  const standing = state?.standing;
  const held = standing?.blocked ?? [];
  const group = standing?.kind === "group" ? standing.text : undefined;
  // Who set each one isn't in the 5 s state poll: read when what blocks changes.
  const wanted = JSON.stringify([held, guards]);
  const [read, setRead] = useState<{ wanted: string; signals: ReadonlyMap<string, SignalEntry> }>();
  const signals = read?.wanted === wanted ? read.signals : undefined;
  const now = new Date();
  // A refused run whose standing says nothing: its saved guards against the signals.
  const blocked = held.length > 0 || group || !refusal || !signals ? held : evaluateGuards(guards, [...signals.values()], now).blocked;
  useEffect(() => {
    if (!canAct || group || (held.length === 0 && !refusal)) return;
    let live = true;
    const load = async (): Promise<void> => {
      const found = new Map<string, SignalEntry>();
      for (let after: string | undefined, more = true; more;) {
        const page = await window.bean.boardList({ section: "signals", ...(after !== undefined ? { after } : {}) });
        if (page.section === "signals") for (const s of page.items) found.set(s.key, s);
        after = page.next;
        more = after !== undefined;
      }
      if (live) setRead({ wanted, signals: found });
    };
    void load().catch(() => {}); // the cause still shows; who set it is extra
    return () => { live = false; };
  }, [wanted, refusal, canAct]);
  if (held.length === 0 && !group && !refusal) return null;
  return (
    <div class="bean-routines-banner bean-routines-hold" role="status">
      <div class="bean-routines-hold-causes">
        <b>{standing?.heldSlotAt ? "Its scheduled run is waiting" : "On hold"}</b>
        {blocked.length === 0 ? <span> · {group ?? refusal!.text}</span> : blocked.map((b) => (
          <div key={`${b.guard.mode}:${b.guard.key}:${b.guard.is}`}>
            {guardsText([b])}{signals ? <span class="bean-routines-hold-source"> · {signalSourceText(signals.get(b.guard.key), now, zone)}</span> : null}
          </div>
        ))}
        {asOf ? <span class="bean-routines-hold-source">as of {asOf}</span> : null}
      </div>
      {canAct ? (
        <div class="bean-routines-coord-row">
          {refusal?.canForce === false ? null : <button type="button" class="bean-routines-todo-link" disabled={runAnyway.disabled} onClick={runAnyway.run}>{runAnyway.label}</button>}
          {standing?.heldSlotAt ? <button type="button" class="bean-routines-todo-link" onClick={() => drop(standing.heldSlotAt!)}>Drop this run</button> : null}
          {group || (blocked.length === 0 && guards.length === 0) ? null : (
            <button type="button" class="bean-routines-todo-link" onClick={() => openSignal((blocked[0]?.guard ?? guards[0])?.key)}>Open signal</button>
          )}
        </div>
      ) : null}
    </div>
  );
}
