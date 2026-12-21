import type { Project, Routine } from "@bean/core";
import type { RoutineStateView } from "@bean/host";
import { derivedSectionLabel, isListedUnder, toggleListedUnder } from "./sprout-sections.js";
import { pad2 } from "./cadence.js";

// The Ends picker's value: a bare date as is, a date-time (a done ending) as its local day.
const untilDateValue = (until: string | undefined): string => {
  if (!until) return "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(until)) return until;
  const d = new Date(until);
  return Number.isNaN(d.getTime()) ? "" : `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
};

export interface SettingsTabProps {
  draft: Routine;
  setDraft: (r: Routine) => void;
  selected: string | undefined;
  projects: Project[];
  ended: RoutineStateView["ended"];
  savedRoutine: Routine | undefined;
  notifyOnly: boolean;
  can: (op: string) => boolean;
  canWrite: (op: string) => boolean;
  restore: (name: string) => void;
  setWatchNotifyOnly: (notifyOnly: boolean) => void;
  setTodoDriven: (on: boolean) => Promise<void>;
  dropParallel: (r: Routine) => Routine;
  remove: () => Promise<void>;
}

// The Settings tab: Listed under, Ends, Type, Parallel and Delete.
export function SettingsTab(props: SettingsTabProps) {
  const { draft, setDraft, selected, projects, ended, savedRoutine, notifyOnly, can, canWrite, restore, setWatchNotifyOnly, setTodoDriven, dropParallel, remove } = props;
  return (
    <>
            {projects.length > 0 ? (
              <div class="bean-routines-listed">
                <div class="bean-field-label">LISTED UNDER</div>
                <div class="bean-routines-listed-chips">
                  {projects.map((p) => {
                    const on = isListedUnder(draft, p.path);
                    return (
                      <button key={p.path} type="button" class={`bean-rb-chip${on ? " bean-rb-chip--on" : ""}`} aria-pressed={on} title={p.path}
                        onClick={() => setDraft(toggleListedUnder(draft, p.path))}>{p.name}</button>
                    );
                  })}
                  {projects.some((p) => isListedUnder(draft, p.path)) ? null : (
                    <span class="bean-routines-section-note">Follows its steps → {derivedSectionLabel(draft, projects)}</span>
                  )}
                </div>
                <span class="bean-routines-section-note">Only where this sprout appears in lists. Each step still starts in the folder set on that step.</span>
              </div>
            ) : null}
            <div class="bean-routines-listed bean-routines-ends">
              <div class="bean-field-label">ENDS</div>
              <div class="bean-routines-listed-chips">
                <input
                  class="bean-input bean-input--boxed"
                  type="date"
                  aria-label="End date"
                  disabled={Boolean(ended) && !draft.enabled}
                  title={ended && !draft.enabled ? "Restore it to give it a later end date" : undefined}
                  value={untilDateValue(draft.until)}
                  onChange={(e) => {
                    const v = (e.target as HTMLInputElement).value;
                    const { until: _until, ...rest } = draft;
                    setDraft(v ? { ...rest, until: v } : rest);
                  }}
                />
                {ended && savedRoutine && !draft.enabled ? (
                  <>
                    <span class="bean-routines-section-note">{ended.text}</span>
                    {can("routinesSave") ? <button type="button" class="bean-routines-todo-link bean-routines-fix-btn" onClick={() => restore(savedRoutine.name)}>Restore</button> : null}
                  </>
                ) : (
                  <span class="bean-routines-section-note">
                    {ended && draft.enabled ? "Save to turn it back on — it starts again from now." : draft.until ? "Stops after this day." : "Blank = runs until you turn it off."}
                  </span>
                )}
              </div>
            </div>

        <div class="bean-routines-divider" />

        <div class="bean-skills-projects">
          <div class="bean-routines-section-head">
            <div class="bean-field-label">TYPE</div>
          </div>
          {draft.watch ? (
            <div class="bean-routines-type-row">
              <div class="bean-routines-type-buttons">
                <button
                  type="button"
                  class={`bean-btn bean-btn--ghost bean-routines-type-btn${notifyOnly ? " bean-routines-type-btn--on" : ""}`}
                  onClick={() => setWatchNotifyOnly(true)}
                >Just notify me</button>
                <button
                  type="button"
                  class={`bean-btn bean-btn--ghost bean-routines-type-btn${notifyOnly ? "" : " bean-routines-type-btn--on"}`}
                  onClick={() => setWatchNotifyOnly(false)}
                >⚡ Run steps on each new item</button>
              </div>
              <span class="bean-routines-section-note">
                {notifyOnly
                  ? "each new item goes straight to the sinks below — no model, no steps"
                  : "each new item is queued as a todo and runs the steps below"}
              </span>
            </div>
          ) : (
          <div class="bean-routines-type-row">
            <div class="bean-routines-type-buttons">
              <button
                type="button"
                class={`bean-btn bean-btn--ghost bean-routines-type-btn${draft.todoDriven ? "" : " bean-routines-type-btn--on"}`}
                disabled={Boolean(selected) && !canWrite("routinesSave")}
                onClick={() => void setTodoDriven(false)}
              >Always runs</button>
              <button
                type="button"
                class={`bean-btn bean-btn--ghost bean-routines-type-btn${draft.todoDriven ? " bean-routines-type-btn--on" : ""}`}
                disabled={Boolean(selected) && !canWrite("routinesSave")}
                onClick={() => void setTodoDriven(true)}
              >⚡ Todo-driven</button>
            </div>
            <span class="bean-routines-section-note">
              {draft.todoDriven
                ? "runs the steps below on each queued todo — skips the run when the queue is empty"
                : "runs the steps below on every scheduled fire"}
            </span>
          </div>
          )}
          {draft.todoDriven ? (
            <div class="bean-routines-type-row">
              <div class="bean-routines-sentence">
                Run up to{" "}
                <select
                  class="bean-routines-chip-select"
                  value={String(draft.maxParallel ?? 1)}
                  onChange={(e) => {
                    const n = Number((e.target as HTMLSelectElement).value);
                    setDraft(n > 1 ? { ...draft, maxParallel: n } : dropParallel(draft));
                  }}
                >
                  {/* 1–4 = core's MAX_PARALLEL */}
                  {[1, 2, 3, 4].map((n) => <option key={n} value={String(n)}>{n}</option>)}
                </select>{" "}
                at once
              </div>
              <span class="bean-routines-section-note">
                Each queued item runs and reports on its own. The skill must work in its own worktree. 2–3 keeps CLI usage limits in reach.
              </span>
            </div>
          ) : null}
        </div>

        {selected ? (
          <button type="button" class="bean-skills-delete-link bean-routines-delete" disabled={!canWrite("routinesDelete")} onClick={() => void remove()}>Delete sprout…</button>
        ) : null}
    </>
  );
}
