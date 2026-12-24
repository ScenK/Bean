import { useEffect, useRef, useState } from "preact/hooks";
import type { ProposalOutcome } from "@bean/core";
import type { SkillProposalView, StepAttemptView } from "@bean/host";
import { lineDiff } from "./line-diff.js";
import { useCapabilities } from "../../shared/capabilities.js";
import { isRemoteUnsupported, stripIpcPrefix, unsupportedCopy } from "../../shared/remote-refusal.js";

export interface ProposalLists {
  pending: SkillProposalView[];
  applied: SkillProposalView[];
}

const REFUSED: Record<Exclude<ProposalOutcome, { ok: true }>["reason"], string> = {
  gone: "Already handled — refreshed.",
  stale: "Stale — the skill changed since this proposal was drafted.",
  changed: "Can't undo — the skill was edited after this was approved.",
};

/** The Skills panel's retro inbox (#263): review a drafted skill edit as a full-file diff, then
 * approve (stale-checked in main), reject, or undo a recent approve. */
export function ProposalsInbox({ proposals, onChanged }: { proposals: ProposalLists; onChanged: () => Promise<void> }) {
  const [notice, setNotice] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | undefined>(undefined);
  // A Regenerate's rejected draft leaves the list, so its notice lives here until the re-run ends.
  const [regenerating, setRegenerating] = useState<string | undefined>(undefined);
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);
  const caps = useCapabilities();
  // Regenerate re-runs the retro sprout, then rejects: both ops or no button (#1532).
  const canRegenerate = caps.support("skillProposalsReject") === "yes" && caps.support("routinesRunNow") === "yes";
  // The evidence run opened inline (proposal id + run id) and its recorded step attempts, or why not.
  const [evidence, setEvidence] = useState<{ key: string; runId: string; attempts?: StepAttemptView[]; error?: string; retryable?: boolean } | undefined>(undefined);

  const loadEvidence = async (key: string, runId: string): Promise<void> => {
    setEvidence({ key, runId });
    try {
      const attempts = await window.bean.routinesAttempts(runId);
      setEvidence((e) => (e?.key === key ? { key, runId, attempts } : e));
    } catch (err) {
      const unsupported = isRemoteUnsupported(err);
      const error = unsupported ? unsupportedCopy(caps) : stripIpcPrefix(err);
      setEvidence((e) => (e?.key === key ? { key, runId, error, retryable: !unsupported } : e));
    }
  };
  const toggleEvidence = (key: string, runId: string): Promise<void> => {
    if (evidence?.key === key) { setEvidence(undefined); return Promise.resolve(); }
    return loadEvidence(key, runId);
  };

  const act = async (id: string, run: () => Promise<ProposalOutcome>, done?: string): Promise<void> => {
    setBusy(id);
    try {
      const outcome = await run();
      setNotice((n) => ({ ...n, [id]: outcome.ok ? (done ?? "") : REFUSED[outcome.reason] }));
    } catch (err) {
      setNotice((n) => ({ ...n, [id]: err instanceof Error ? err.message : String(err) }));
    } finally {
      setBusy(undefined);
      await onChanged().catch(() => {}); // a failed reload keeps the lists shown; the notice says what happened
    }
  };

  // Regenerate = re-run the retro routine against the current skill and archive this draft. The run is
  // admitted first (#1669): a sprout that can't start now (on hold, busy) must not cost the draft. Run now
  // answers on admission (#1534), so the run's end is polled, then the lists reload with the new draft.
  const regenerate = async (p: SkillProposalView): Promise<void> => {
    let started = false;
    let rejected = false;
    await act(p.id, async () => {
      const run = await window.bean.routinesRunNow(p.routine);
      if (!run.started) throw new Error(`Kept — couldn't re-run "${p.routine}": ${run.blocked ? `it's on hold (${run.blocked.text})` : run.reason}`);
      started = true;
      const outcome = await window.bean.skillProposalsReject(p.id);
      rejected = outcome.ok;
      return outcome;
    });
    if (!started) return;
    setRegenerating(`${rejected ? "Rejected — regenerating" : "Regenerating"} ${p.skill} in background.`);
    while (mounted.current) {
      await new Promise((r) => setTimeout(r, 5000));
      const states = await window.bean.routinesState().catch(() => undefined); // a missed poll just polls again
      if (states && !states[p.routine]?.running) break;
    }
    if (!mounted.current) return;
    setRegenerating(undefined);
    await onChanged().catch(() => {});
  };

  const regenNotice = regenerating ? <div class="bean-skills-notice" role="status">{regenerating}</div> : null;
  if (proposals.pending.length === 0 && proposals.applied.length === 0) {
    return regenNotice ?? <div class="bean-panel-empty">No skill proposals. A retro sprout drafts them from recent runs.</div>;
  }

  return (
    <div class="bean-proposals">
      {regenNotice}
      <div class="bean-launch-label">SKILL PROPOSALS · {proposals.pending.length}</div>
      {proposals.pending.map((p) => (
        <div key={p.id} class="bean-proposal">
          <div class="bean-proposal-head">
            <span class="bean-skills-title">{p.skill}</span>
            <span class="bean-skills-description">from {p.routine} · {new Date(p.createdAt).toLocaleString()}</span>
          </div>
          <div class="bean-proposal-rationale">{p.rationale}</div>
          <div class="bean-skills-row-chips">
            {p.evidence.map((runId) => (
              <button
                key={runId}
                type="button"
                class="bean-skills-tag bean-proposal-evidence"
                aria-expanded={evidence?.key === `${p.id}:${runId}`}
                title="Show this run's steps"
                onClick={() => void toggleEvidence(`${p.id}:${runId}`, runId)}
              >
                run {runId.slice(0, 8)}
              </button>
            ))}
          </div>
          {evidence?.key.startsWith(`${p.id}:`) && evidence.error !== undefined ? (
            <div class="bean-skills-error bean-proposal-evidence-error" role="alert">
              Couldn&apos;t read that run: {evidence.error}
              {evidence.retryable ? (
                <button type="button" class="bean-skills-delete-link" onClick={() => void loadEvidence(evidence.key, evidence.runId)}>Retry</button>
              ) : null}
            </div>
          ) : evidence?.key.startsWith(`${p.id}:`) ? (
            <pre class="bean-proposal-diff">
              {!evidence.attempts ? "Loading…"
                : evidence.attempts.length === 0 ? "No step records left for this run."
                : evidence.attempts.map((a) =>
                  `step ${a.stepId ?? a.stepIndex + 1} round ${a.round} · ${a.kind}${a.cli ? ` · ${a.cli}` : ""} · ${a.ok ? "ok" : "ERROR"}` +
                  `${a.verdict ? ` · VERDICT ${a.verdict}` : ""}${a.truncated ? " · output truncated for remote view" : ""}\n${a.output.slice(-600)}\n`).join("\n")}
            </pre>
          ) : null}
          <pre class="bean-proposal-diff" aria-label={`Changes to ${p.skill}.md`}>
            {lineDiff(p.current ?? "", p.body.trim() + "\n").map((l, i) => (
              <div key={i} class={l.op === "+" ? "bean-diff-add" : l.op === "-" ? "bean-diff-del" : "bean-diff-same"}>
                {l.op} {l.text}
              </div>
            ))}
          </pre>
          {p.stale ? <div class="bean-skills-notice">{REFUSED.stale}</div> : null}
          {notice[p.id] ? <div class="bean-skills-error">{notice[p.id]}</div> : null}
          <div class="bean-card-actions">
            {p.stale ? (
              canRegenerate ? <button type="button" class="bean-btn" disabled={busy === p.id} onClick={() => void regenerate(p)}>Regenerate</button> : null
            ) : (
              <button type="button" class="bean-btn" disabled={busy === p.id} onClick={() => void act(p.id, () => window.bean.skillProposalsApprove(p.id))}>
                Approve
              </button>
            )}
            <button type="button" class="bean-btn bean-btn--ghost" disabled={busy === p.id} onClick={() => void act(p.id, () => window.bean.skillProposalsReject(p.id))}>
              Reject
            </button>
          </div>
        </div>
      ))}
      {proposals.applied.length > 0 ? (
        <>
          <div class="bean-launch-label">RECENTLY APPROVED</div>
          {proposals.applied.map((p) => (
            <div key={p.id} class="bean-proposal bean-proposal--applied">
              <div class="bean-proposal-head">
                <span class="bean-skills-title">{p.skill}</span>
                <span class="bean-skills-description">{p.rationale}</span>
              </div>
              {notice[p.id] ? <div class="bean-skills-error">{notice[p.id]}</div> : null}
              <div class="bean-card-actions">
                <button type="button" class="bean-btn bean-btn--ghost" disabled={busy === p.id} onClick={() => void act(p.id, () => window.bean.skillProposalsUndo(p.id))}>
                  Undo
                </button>
              </div>
            </div>
          ))}
        </>
      ) : null}
    </div>
  );
}
