import { useEffect, useRef, useState } from "preact/hooks";
import type { StepAttemptView } from "@bean/host";
import { useCapabilities } from "../../shared/capabilities.js";
import { isRemoteUnsupported, stripIpcPrefix, unsupportedCopy } from "../../shared/remote-refusal.js";
import { attemptName, stepPassed } from "../routines/runs.js";
import type { Detail } from "./work-page.js";

/** The finished steps of a run that is going (#1855), read again with each new `detail` (the page's poll). `todoId` = only that task's. */
export function RunSteps({ runId, todoId, detail }: { runId: string; todoId: string | undefined; detail: Detail }) {
  const caps = useCapabilities();
  const support = caps.support("routinesAttempts");
  const [steps, setSteps] = useState<StepAttemptView[] | undefined>(undefined);
  const [error, setError] = useState<{ message: string; retryable: boolean } | undefined>(undefined);
  const reading = useRef(false);
  const read = async (): Promise<void> => {
    if (support !== "yes" || reading.current) return;
    reading.current = true;
    try {
      const all = await window.bean.routinesAttempts(runId);
      setSteps(todoId === undefined ? all : all.filter((a) => a.todoId === todoId));
      setError(undefined);
    } catch (err) {
      const retryable = !isRemoteUnsupported(err);
      setError({ message: retryable ? `Couldn't read its finished steps: ${stripIpcPrefix(err)}` : unsupportedCopy(caps), retryable });
    }
    reading.current = false;
  };
  useEffect(() => { void read(); }, [detail, support]);

  if (support === "no") return <p class="bean-desk-dim">{unsupportedCopy(caps)}</p>;
  return (
    <>
      {error ? <p class="bean-desk-dim" role="alert">{error.message}{error.retryable ? <> <button type="button" class="bean-desk-link" onClick={() => void read()}>Retry</button></> : null}</p> : null}
      {!steps ? (error ? null : <p class="bean-desk-dim">Loading…</p>) : steps.length === 0 ? <p class="bean-desk-dim">No step is done yet.</p> : steps.map((a, i) => (
        <div key={i} class="bean-dash-attempt">
          <span class="bean-dash-meta">{attemptName(a)} · {a.kind}{a.cli ? ` · ${a.cli}` : ""} · {stepPassed(a) ? "✓" : "✗"}{a.verdict ? ` ${a.verdict}` : ""}</span>
          {a.truncated ? <div class="bean-dash-meta">Output truncated for remote view — the start was cut.</div> : null}
          <pre class="bean-dash-attempt-out">{a.output}</pre>
        </div>
      ))}
    </>
  );
}
