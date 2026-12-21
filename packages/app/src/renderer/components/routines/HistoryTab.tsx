import type { RoutineStateView } from "@bean/host";

export function statusText(state: RoutineStateView | undefined): string {
  if (!state) return "not run yet";
  if (state.running) return "running…";
  if (state.missed) return "missed last run";
  const last = state.history[0];
  return last ? `last: ${last.status} · ${new Date(last.finishedAt).toLocaleString()}` : "not run yet";
}

type RunStatus = RoutineStateView["history"][number]["status"];
const STATUS_WORD: Record<RunStatus, string> = { ok: "done", "needs-attention": "needs attention", failed: "failed" };

/** "4m 12s" from a run's start and end; undefined when either is missing or unreadable. */
const durationText = (startedAt: string | undefined, finishedAt: string): string | undefined => {
  const ms = startedAt ? new Date(finishedAt).getTime() - new Date(startedAt).getTime() : NaN;
  if (!Number.isFinite(ms) || ms < 0) return undefined;
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
};

export interface HistoryTabProps {
  selected: string | undefined;
  selectedState: RoutineStateView | undefined;
}

// The History tab (D6): every run the core keeps for this sprout, newest first, the newest open.
// The whole timeline with step output lives in the Dashboard; each run's time opens it there.
export function HistoryTab(props: HistoryTabProps) {
  const { selected, selectedState } = props;
  if (!selected) return null;
  const history = selectedState?.history ?? [];
  const openDashboard = (startedAt?: string): void =>
    void window.bean.openComponent("dashboard", { routine: selected, ...(startedAt ? { startedAt } : {}) });
  return (
    <section class="bean-routines-recipe-section bean-routines-history">
      <div class="bean-routines-section-head">
        <div class="bean-field-label">RUNS</div>
        <span class="bean-skills-spacer" />
        {history.length > 0 ? <button type="button" class="bean-routines-step-editlink" onClick={() => openDashboard()}>Open in Dashboard ↗</button> : null}
      </div>
      {history.length === 0 ? (
        <div class="bean-routines-queue-empty">No runs yet. Its first run will show here with its digest.</div>
      ) : (
        <>
          <div class="bean-routines-section-note">{statusText(selectedState)}</div>
          {history.map((h, i) => {
            const took = durationText(h.startedAt, h.finishedAt);
            return (
              <details key={h.id ?? `${h.startedAt}:${i}`} class={`bean-routines-history-entry bean-routines-history-entry--${h.status}`} open={i === 0}>
                <summary>
                  <span class="bean-routines-history-dot" />
                  <span class="bean-routines-history-status">{STATUS_WORD[h.status] ?? h.status}</span>
                  {h.startedAt ? (
                    <button type="button" class="bean-routines-history-time" title="Open this run in the Dashboard"
                      onClick={(e) => { e.preventDefault(); openDashboard(h.startedAt); }}>{new Date(h.finishedAt).toLocaleString()}</button>
                  ) : <span class="bean-routines-history-time">{new Date(h.finishedAt).toLocaleString()}</span>}
                  {took ? <span class="bean-routines-section-note">{took}</span> : null}
                </summary>
                <pre class="bean-routines-history-digest">{h.digest}</pre>
              </details>
            );
          })}
        </>
      )}
    </section>
  );
}
