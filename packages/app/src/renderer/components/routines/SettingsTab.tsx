import type { ComponentChildren } from "preact";
import type { GroupHold, Project, Routine } from "@bean/core";
import { groupOf, sameGroup } from "@bean/core/standing";
import { GROUP_NAME_MAX } from "@bean/core/coordination-types";
import type { RoutineStateView } from "@bean/host";
import { derivedSectionLabel, isListedUnder, toggleListedUnder } from "./sprout-sections.js";
import { adoptGroup, groupNames, holdFor } from "./group-text.js";
import { pad2 } from "./cadence.js";
import type { Support } from "../../shared/capabilities.js";
import { WritesEditor } from "./Coordination.js";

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
  /** A needs-review sprout says Discard, as remove()'s confirm does. */
  reviewing: boolean;
  /** The core's host, when remote: the file it deletes lives there. */
  host: string | undefined;
  routines: Routine[];
  /** support("boardList"): whether signals can be edited here. */
  board: Support;
  /** support("groupHold"): whether groups are edited here. */
  groups: Support;
  groupHolds: GroupHold[];
  /** The declared signal whose lifetime to put the cursor on, until `onFocused`. */
  focusTtl: number | undefined;
  onFocused: () => void;
}

// The Settings tab (D5): a two-column form — Listed under, Type, Parallel, Ends — and the danger row.
// Every control keeps today's handler, note and canWrite disable.
export function SettingsTab(props: SettingsTabProps) {
  const { draft, setDraft, selected, projects, ended, savedRoutine, notifyOnly, can, canWrite, restore, setWatchNotifyOnly, setTodoDriven, dropParallel, remove, reviewing, host, routines, board, groups, groupHolds, focusTtl, onFocused } = props;
  const groupList = groupNames(routines);
  const joining = holdFor(draft.group, groupHolds);
  const savedGroup = savedRoutine && groupOf(savedRoutine);
  const row = (label: string, body: ComponentChildren, cls = "") => (
    <div class={`bean-routines-setting${cls ? ` ${cls}` : ""}`}>
      <div class="bean-routines-setting-label">{label}</div>
      <div class="bean-routines-setting-body">{body}</div>
    </div>
  );
  const chip = (on: boolean, label: string, onClick: () => void, disabled = false) => (
    <button type="button" class={`bean-rb-chip bean-routines-type-btn${on ? " bean-rb-chip--on bean-routines-type-btn--on" : ""}`} aria-pressed={on} disabled={disabled} onClick={onClick}>{label}</button>
  );
  const typeLocked = Boolean(selected) && !canWrite("routinesSave");
  return (
    <div class="bean-routines-settings">
      {projects.length > 0 ? row("Listed under", (
        <>
          <div class="bean-routines-listed-chips">
            {projects.map((p) => {
              const on = isListedUnder(draft, p.path);
              return (
                <button key={p.path} type="button" class={`bean-rb-chip${on ? " bean-rb-chip--on" : ""}`} aria-pressed={on} title={p.path}
                  onClick={() => setDraft(toggleListedUnder(draft, p.path))}>{p.name}</button>
              );
            })}
          </div>
          {projects.some((p) => isListedUnder(draft, p.path)) ? null : (
            <span class="bean-routines-section-note">Follows its steps → {derivedSectionLabel(draft, projects)}</span>
          )}
          <span class="bean-routines-section-note">Only where this sprout appears in lists. Each step still starts in the folder set on that step.</span>
        </>
      ), "bean-routines-listed") : null}

      {groups === "yes" ? row("Group", (
        <>
          <input class="bean-input bean-input--boxed bean-routines-group-input" type="text" list="bean-sprout-groups" spellcheck={false} maxLength={GROUP_NAME_MAX} placeholder="None" aria-label="Group"
            value={typeof draft.group === "string" ? draft.group : ""}
            onInput={(e) => setDraft({ ...draft, group: (e.target as HTMLInputElement).value || undefined })}
            onChange={(e) => setDraft({ ...draft, group: adoptGroup((e.target as HTMLInputElement).value, groupList) })} />
          <datalist id="bean-sprout-groups">{groupList.map((g) => <option key={g} value={g} />)}</datalist>
          {joining && !(savedGroup !== undefined && sameGroup(savedGroup, joining.group)) ? (
            <span class="bean-routines-coord-note bean-routines-coord-note--bad" role="note">This group is paused — saving pauses this sprout.</span>
          ) : null}
          <span class="bean-routines-section-note">Sprouts in one group can be paused and resumed together.</span>
        </>
      )) : draft.group !== undefined ? row("Group", <span class="bean-routines-read-sentence">{String(draft.group)}</span>) : null}

      {row("Type", draft.watch ? (
        <>
          <div class="bean-routines-type-buttons">
            {chip(notifyOnly, "Just notify me", () => setWatchNotifyOnly(true))}
            {chip(!notifyOnly, "⚡ Run steps on each new item", () => setWatchNotifyOnly(false))}
          </div>
          <span class="bean-routines-section-note">
            {notifyOnly
              ? "each new item goes straight to the sinks below — no model, no steps"
              : "each new item is queued as a todo and runs the steps below"}
          </span>
        </>
      ) : (
        <>
          <div class="bean-routines-type-buttons">
            {chip(!draft.todoDriven, "Always runs", () => void setTodoDriven(false), typeLocked)}
            {chip(Boolean(draft.todoDriven), "⚡ Todo-driven", () => void setTodoDriven(true), typeLocked)}
          </div>
          <span class="bean-routines-section-note">
            {draft.todoDriven
              ? "runs the steps below on each queued todo — skips the run when the queue is empty"
              : draft.triggered ? "runs the steps below each time another sprout starts it" : "runs the steps below on every scheduled fire"}
          </span>
        </>
      ))}

      {draft.todoDriven ? row("Parallel", (
        <>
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
        </>
      )) : null}

      {board === "yes" || draft.writes !== undefined ? row("Signals it can set", (
        <WritesEditor draft={draft} setDraft={setDraft} selected={selected} routines={routines} board={board} focusTtl={focusTtl} onFocused={onFocused} />
      ), "bean-routines-writes") : null}

      {row("Ends", (
        <>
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
            ) : null}
          </div>
          <span class="bean-routines-section-note">
            {ended && savedRoutine && !draft.enabled ? "Restore turns it back on with no end date; Save sprout to keep it."
              : ended && draft.enabled ? "Save to turn it back on — it starts again from now." : draft.until ? "Stops after this day." : "Blank = runs until you turn it off."}
          </span>
        </>
      ), "bean-routines-ends")}

      {selected ? (
        <div class="bean-routines-danger">
          <span class="bean-routines-section-note">Deletes ~/.bean/routines/{selected}.json{host ? ` on ${host}` : ""}{draft.todoDriven ? " and its queue" : ""}.</span>
          <span class="bean-skills-spacer" />
          <button type="button" class="bean-btn bean-btn--ghost bean-routines-delete" disabled={!canWrite("routinesDelete")} onClick={() => void remove()}>
            {reviewing ? "Discard sprout…" : "Delete sprout…"}
          </button>
        </div>
      ) : null}
    </div>
  );
}
