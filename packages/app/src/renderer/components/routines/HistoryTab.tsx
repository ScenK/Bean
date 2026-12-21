import type { RoutineStateView } from "@bean/host";

// This panel is for editing a routine, not reading its output — the last few runs are enough to
// see whether it's healthy, and the Dashboard is where the whole kept history lives.
const HISTORY_SHOWN = 3;

export function statusText(state: RoutineStateView | undefined): string {
  if (!state) return "not run yet";
  if (state.running) return "running…";
  if (state.missed) return "missed last run";
  const last = state.history[0];
  return last ? `last: ${last.status} · ${new Date(last.finishedAt).toLocaleString()}` : "not run yet";
}

export interface HistoryTabProps {
  selected: string | undefined;
  selectedState: RoutineStateView | undefined;
}

// The History tab: the last runs with their digests.
export function HistoryTab(props: HistoryTabProps) {
  const { selected, selectedState } = props;
  return (
    <>
        {selected && selectedState && selectedState.history.length > 0 ? (
          <div class="bean-skills-projects">
            <div class="bean-field-label">RUN HISTORY</div>
            <div class="bean-skills-description">{statusText(selectedState)}</div>
            {selectedState.history.slice(0, HISTORY_SHOWN).map((h, i) => (
              <details key={i} class="bean-routines-history-entry">
                <summary>{h.status} · {new Date(h.finishedAt).toLocaleString()}</summary>
                <pre class="bean-routines-history-digest">{h.digest}</pre>
              </details>
            ))}
            {selectedState.history.length > HISTORY_SHOWN ? (
              <span class="bean-routines-section-note">
                {selectedState.history.length - HISTORY_SHOWN === 1
                  ? "1 older run — read it in the Dashboard."
                  : `${selectedState.history.length - HISTORY_SHOWN} older runs — read them in the Dashboard.`}
              </span>
            ) : null}
          </div>
        ) : null}
    </>
  );
}
