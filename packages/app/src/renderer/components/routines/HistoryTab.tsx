import { useEffect, useRef, useState } from "preact/hooks";
import type { Routine, RunRecord } from "@bean/core";
import type { RoutineStateView, StepAttemptView } from "@bean/host";
import { localLinkOf, Markdown } from "../../shared/Markdown.js";
import { ipcErrorMessage } from "../../shared/ipc-error.js";
import { useCapabilities } from "../../shared/capabilities.js";
import { coreAwayText, useOnAttached } from "../../shared/core-read.js";
import { useCoreStatus } from "../../shared/core-status.js";
import { sshCommand } from "../../shared/ssh-command.js";
import { isRemoteUnsupported, stripIpcPrefix, unsupportedCopy } from "../../shared/remote-refusal.js";
import { reportDrop } from "../../shared/report-file.js";
import { nextRunShort, pausedText, type ScheduleZone } from "./core-zone.js";
import { plainProblem, standingLine } from "./coordination-text.js";
import { watchNextText } from "./watch-status.js";
import {
  attemptName, attemptSessions, attentionOf, executedPath, pathName, runKey, sessionSummary, splitSteps, stepAttempt, stepLabel, stepPassed, stepText,
  type RunStep,
} from "./runs.js";

export function statusText(state: RoutineStateView | undefined): string {
  if (!state) return "not run yet";
  if (state.running) return "running…";
  if (state.missed) return "missed last run";
  const last = state.history[0];
  return last ? `last: ${last.status} · ${new Date(last.finishedAt).toLocaleString()}` : "not run yet";
}

const STATUS_WORD: Record<RunRecord["status"], string> = { ok: "done", "needs-attention": "needs attention", failed: "failed" };
const STARTED = "Started — running in background";
const QUEUED = "Queued again — it runs on the sprout's next pass.";

/** "4m 12s" from a run's start and end; undefined when either is missing or unreadable. */
const durationText = (startedAt: string | undefined, finishedAt: string): string | undefined => {
  const ms = startedAt ? new Date(finishedAt).getTime() - new Date(startedAt).getTime() : NaN;
  if (!Number.isFinite(ms) || ms < 0) return undefined;
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
};

const pad2 = (n: number): string => String(n).padStart(2, "0");
const clock = (iso: string): string => {
  const d = new Date(iso);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
};
// A time, with its date when it isn't today.
const whenText = (iso: string, now: Date): string => {
  const d = new Date(iso);
  return d.toDateString() === now.toDateString()
    ? clock(iso) : `${d.toLocaleDateString(undefined, { day: "numeric", month: "short" })} ${clock(iso)}`;
};

const stepTitle = (step: RunStep): string => {
  if (step.todo === undefined) return `Step ${step.index + 1} failed`;
  return step.todo ? `Failed on todo: ${step.todo}` : "Failed on a queued todo";
};

/** `zone`: the core's (scheduleZone) — schedules run on its clock (#1536). `orphan` = nothing starts it. */
export function nextRunText(routine: Routine, state: RoutineStateView | undefined, zone: ScheduleZone, now = new Date(), orphan = false): string {
  // An ended sprout reads like a paused one, with how it ended (the core's words, core time).
  if (state?.ended) return `${state.ended.archived ? "archived · " : ""}${state.ended.text}`;
  if (!routine.enabled) return routine.watch || routine.triggered ? "paused — won't run again until you enable it" : "on demand — runs only when you start it";
  // Where the core says it stands (absent on an older one), before what its trigger alone would say.
  const standing = state?.standing;
  if (standing?.kind === "fix") return `Needs fixing · ${plainProblem(standing.text.replace("Needs fixing · ", ""), routine.steps)}`;
  if (standing?.kind === "paused" && state?.pausedUntil) return pausedText(state.pausedUntil, now, zone);
  const line = standingLine(routine, state, orphan, zone);
  if (line) return line;
  // A watch has no "next run" — say what it's waiting for instead.
  if (routine.watch) return watchNextText(routine, state, now, zone);
  if (routine.triggered) return "runs after another sprout";
  try {
    return nextRunShort(routine.cron ?? "", now, zone);
  } catch {
    return "invalid cron — won't be scheduled";
  }
}

/** The run a link landed on (its `runKey`), a new object each time. `noWork` = the Dashboard looked and it has none. */
export interface LandedRun { key: string; noWork?: true }

export interface HistoryTabProps {
  /** The saved sprout, not the draft. */
  routine: Routine;
  state: RoutineStateView | undefined;
  orphan: boolean;
  zone: ScheduleZone;
  beanName: string;
  landed: LandedRun | undefined;
  refresh: () => Promise<unknown>;
}

// The History tab (D6, #1797): every run the core keeps for this sprout, newest first, the newest open. A run opens
// in place. Failed steps become the NEEDS YOU cards; every step that passed collapses into the RESOLVED line.
export function HistoryTab({ routine, state, orphan, zone, beanName, landed, refresh }: HistoryTabProps) {
  const caps = useCapabilities();
  // A control only for an op the core runs (#1532): an older remote core has no run ops (#1534).
  const canRetryLast = caps.support("routinesRetryLast") === "yes";
  const canRetryTodo = caps.support("routinesAttempts") === "yes" && caps.support("todosRetry") === "yes";
  const canRunNow = caps.support("routinesRunNow") !== "no";
  // Running past a hold (an older core would refuse the extra argument).
  const board = caps.support("boardList");
  const attemptsSupport = caps.support("routinesAttempts");
  const hasWorks = caps.support("workList") === "yes" && caps.workRows === "yes";
  const core = useCoreStatus();
  const away = coreAwayText(core);
  // A remote core's resume commands run on its machine (#1534): labelled, and copyable as one ssh line.
  const remoteTarget = core.kind === "remote" ? core.target : undefined;
  const history = state?.history ?? [];
  /** The open runs. A run that lands later starts shut, so what is being read stays open. */
  const [opened, setOpened] = useState<string[]>(() => (!landed && history[0] ? [runKey(history[0])] : []));
  const [openResolved, setOpenResolved] = useState<string[]>([]);
  const [rerunning, setRerunning] = useState(false);
  const [notice, setNotice] = useState("");
  // The card whose Retry/Run again set `notice` — the only one that shows it.
  const [noticeAt, setNoticeAt] = useState("");
  // The run a hold refused on that card (`recordId` = a retry of its last step), if it may run anyway.
  const [refused, setRefused] = useState<{ recordId?: string } | undefined>(undefined);
  // The re-queued todos, by id: every card of one keeps its Queued button and line, whatever `notice` says next.
  const [queued, setQueued] = useState<string[]>([]);
  // Full step outputs live in bean.db, not the run record — fetched when a run's steps are opened.
  // Keyed by the record's id; `openOutputs` is which show.
  const [attempts, setAttempts] = useState<Record<string, StepAttemptView[]>>({});
  // A failed attempts read, by record id: said with Retry, never cached as "no output was kept".
  const [attemptErrors, setAttemptErrors] = useState<Record<string, { message: string; retryable: boolean }>>({});
  const [openOutputs, setOpenOutputs] = useState<string[]>([]);
  const loading = useRef(new Set<string>());
  const [copied, setCopied] = useState("");
  // The run whose report had a local link clicked while its file is on another machine.
  const [elsewhere, setElsewhere] = useState("");
  const root = useRef<HTMLElement>(null);
  const now = new Date();

  // Back from a reconnect: let a failed output read try again.
  useOnAttached(() => setAttemptErrors({}));
  useEffect(() => {
    if (!landed) return;
    setOpened((prev) => [...prev.filter((k) => k !== landed.key), landed.key]); // last: the one being read
    [...root.current!.querySelectorAll<HTMLElement>("[data-run]")].find((r) => r.dataset.run === landed.key)?.scrollIntoView?.({ block: "center" });
  }, [landed]);
  // A run of it is going: Run again / Retry last step wait for it (a todo's Retry only re-queues).
  const running = Boolean(state?.running);
  // The run it started has ended: its notice goes (a refusal's reason stays).
  useEffect(() => { if (!running) setNotice((n) => (n === STARTED ? "" : n)); }, [running]);
  // The report on screen, for the core's pushes (#1975): of several open runs, the one opened last.
  const reading = history.find((r) => runKey(r) === opened.at(-1))?.id;
  useEffect(() => { window.bean.deviceAttention(reading === undefined ? {} : { activeReportId: reading }); }, [reading]);
  useEffect(() => () => window.bean.deviceAttention({}), []);
  // Gate and NEEDS YOU cards show a step's text, which the record cuts at 200 characters; the
  // full output lives with the attempts.
  useEffect(() => {
    for (const run of history) {
      if (run.id && opened.includes(runKey(run)) && [attentionOf(run)?.step, ...splitSteps(run).needs].some((s) => s?.cut)) void loadAttempts(run.id);
    }
  }, [state, opened]);

  const toggle = (list: string[], set: (v: string[]) => void, key: string): void =>
    set(list.includes(key) ? list.filter((k) => k !== key) : [...list, key]);

  const askBean = (run: RunRecord, step: RunStep): void => {
    window.bean.runInChat(
      `${stepTitle(step)} in my sprout "${routine.name}" on its ${clock(run.startedAt)} run:\n\n` +
        `${stepText(step, run.steps.length, run.id ? attempts[run.id] : undefined)}\n\nWhat happened, and what should I do about it?`,
      `Sprout: ${routine.name}`,
    );
  };

  // Attached to a separate chat, unsent (#1715): the avatar's file-drop route, not `runInChat`, which sends.
  const discuss = (run: RunRecord): void => {
    void reportDrop(routine.name, run.startedAt, run.digest).then((report) => window.bean.openComponent("chat", [report]));
  };

  // A failed read is kept as an error (`retry` reads again); only an answer is cached.
  const loadAttempts = async (runId: string, retry = false): Promise<void> => {
    if (attempts[runId] || loading.current.has(runId) || attemptsSupport === "no" || (attemptErrors[runId] && !retry)) return;
    loading.current.add(runId);
    setAttemptErrors(({ [runId]: _gone, ...rest }) => rest);
    try {
      const list = await window.bean.routinesAttempts(runId);
      setAttempts((prev) => ({ ...prev, [runId]: list }));
    } catch (err) {
      const unsupported = isRemoteUnsupported(err);
      setAttemptErrors((prev) => ({ ...prev, [runId]: { message: unsupported ? unsupportedCopy(caps) : stripIpcPrefix(err), retryable: !unsupported } }));
    } finally {
      loading.current.delete(runId);
    }
  };

  const copyResume = (command: string): void => {
    navigator.clipboard.writeText(command).then(() => setCopied(command), () => {});
  };

  // `recordId` set = retry that failed run from its last step (#1500); the core re-checks it.
  const rerun = async (at: string, recordId?: string, force = false): Promise<void> => {
    setRerunning(true);
    setNotice("");
    setRefused(undefined);
    setNoticeAt(at);
    try {
      const admitted = recordId
        ? await window.bean.routinesRetryLast(routine.name, recordId, ...(force ? [true] as const : []))
        : await window.bean.routinesRunNow(routine.name, ...(force ? [true] as const : []));
      // Admission only (#1534): the run goes on in the core; the 5 s poll shows it.
      const blocked = admitted.started ? undefined : admitted.blocked;
      setNotice(admitted.started ? STARTED : blocked ? `On hold · ${blocked.text}` : admitted.reason || "couldn't start the run");
      if (blocked?.canForce) setRefused(recordId ? { recordId } : {});
      await refresh();
    } catch (err) {
      setNotice(stripIpcPrefix(err));
    } finally {
      setRerunning(false);
    }
  };

  // A todo-driven sprout's run failed on a todo that's now `failed`, so running the sprout again
  // drains nothing: Retry re-queues that todo — by the id its attempt recorded, never a text match,
  // and never by running the sprout (that would drain other todos instead).
  const retry = async (at: string, run: RunRecord, step: RunStep | undefined): Promise<void> => {
    if (step?.todo === undefined) return rerun(at);
    setNotice("");
    setRefused(undefined);
    setNoticeAt(at);
    try {
      const runId = run.id;
      const list = runId ? attempts[runId] ?? await window.bean.routinesAttempts(runId) : undefined;
      if (runId && list) setAttempts((prev) => ({ ...prev, [runId]: list })); // isQueued reads the cards' todo ids from it
      const todoId = stepAttempt(step, run.steps.length, list)?.todoId;
      if (!todoId) {
        setNotice("Can't tell which todo this was — retry it in the Queue tab.");
        return;
      }
      await window.bean.todosRetry(todoId);
      setQueued((prev) => [...prev, todoId]);
    } catch (err) {
      setNotice(ipcErrorMessage(err) ?? "couldn't retry the todo");
    }
  };

  const isQueued = (run: RunRecord, step: RunStep | undefined): boolean => {
    const todoId = step && run.id ? stepAttempt(step, run.steps.length, attempts[run.id])?.todoId : undefined;
    return todoId !== undefined && queued.includes(todoId);
  };

  // Main validates and opens the link; Markdown already stopped it from navigating the window.
  const openReportLink = (e: MouseEvent, run: RunRecord): void => {
    const href = localLinkOf(e);
    if (!href) return;
    if (caps.has("pathOpen")) window.bean.reportOpenPath(href);
    else setElsewhere(runKey(run));
  };

  const cardNotice = (at: string, run: RunRecord, step: RunStep | undefined) => {
    const requeued = isQueued(run, step);
    // A held sprout doesn't take the re-queued todo on its next pass.
    const held = requeued ? standingLine(routine, state, false, zone) : undefined;
    const mine = noticeAt === at;
    // After a refused or started run past the hold, that says more than the queue does.
    const text = requeued && !(mine && notice) ? (held ? `Queued again · ${held}` : QUEUED) : mine ? notice : "";
    const past = held && !(mine && notice) ? {} : mine ? refused : undefined;
    if (!text) return null;
    return (
      <>
        <span class={`bean-dash-notice${text === STARTED || (requeued && text !== notice) ? " bean-dash-notice--ok" : ""}`}>{text}</span>
        {past && board === "yes" ? (
          <button type="button" class="bean-btn bean-btn--ghost" disabled={rerunning || Boolean(away) || running} onClick={() => void rerun(at, past.recordId, true)}>
            {routine.todoDriven && !past.recordId ? "Run 1 task anyway" : "Run anyway"}
          </button>
        ) : null}
      </>
    );
  };

  const runBody = (run: RunRecord) => {
    const key = runKey(run);
    const { needs, resolved } = splitSteps(run);
    const attention = attentionOf(run);
    const loaded = run.id ? attempts[run.id] : undefined;
    const outputsOpen = run.id !== undefined && openOutputs.includes(run.id);
    const runAttempts = outputsOpen ? loaded : undefined;
    const attemptError = run.id ? attemptErrors[run.id] : undefined;
    const sessions = runAttempts ? attemptSessions(runAttempts, routine.steps) : [];
    const sessionLine = runAttempts ? sessionSummary(runAttempts) : undefined;
    const resolvedOpen = openResolved.includes(key);
    // A route ended it quiet: recorded, nothing delivered. A sink problem raised later still shows.
    const quiet = run.quiet !== undefined && run.status === "ok";
    const target = run.id ? { runId: run.id } : { routine: routine.name, startedAt: run.startedAt };
    return (
      <div class="bean-routines-history-run">
        {landed?.key === key && landed.noWork ? <div class="bean-dash-meta" role="status">This run has no work.</div> : null}
        <div class="bean-dash-run-head">
          <span class="bean-dash-meta">{run.steps.length} step{run.steps.length === 1 ? "" : "s"}{quiet ? " · Checked · nothing new" : ""}</span>
          {hasWorks && run.startedAt ? (
            <button type="button" class="bean-routines-step-editlink" onClick={() => void window.bean.openComponent("dashboard", { run: target })}>Open in Dashboard ↗</button>
          ) : null}
          {quiet ? <span class="bean-dash-meta bean-dash-quiet">{run.quiet}</span> : null}
          {run.steps.length > 0 ? <span class="bean-dash-path">{executedPath(run, routine.steps)}</span> : null}
        </div>

        {attention ? (
          <div class="bean-dash-card bean-dash-card--attention">
            <div class="bean-dash-card-tags"><span class="bean-dash-tag">NEEDS ATTENTION</span></div>
            <div class="bean-dash-card-title">Stopped at {attention.at}{attention.verdict ? ` · VERDICT: ${attention.verdict}` : ""}</div>
            {attention.step && stepText(attention.step, run.steps.length, loaded) ? (
              <div class="bean-dash-card-text bean-dash-resolved-out">
                {stepText(attention.step, run.steps.length, loaded)}
              </div>
            ) : null}
            <div class="bean-dash-card-actions">
              {(attention.step?.todo !== undefined ? canRetryTodo : canRunNow) ? (
                <button type="button" class="bean-btn" disabled={rerunning || Boolean(away) || isQueued(run, attention.step) || (running && attention.step?.todo === undefined)} onClick={() => void retry(`${key}-attention`, run, attention.step)}>
                  {isQueued(run, attention.step) ? "Queued" : rerunning ? "Starting…" : "Retry"}
                </button>
              ) : null}
              {cardNotice(`${key}-attention`, run, attention.step)}
            </div>
          </div>
        ) : null}

        {needs.map((s, i) => {
          const at = `${key}-need-${s.index}`;
          // The core flags the newest run whose last step alone failed (`retryLast` = its record id).
          const retryLast = canRetryLast && s.todo === undefined && run.id !== undefined && state?.retryLast === run.id;
          return (
            <div key={s.index} class="bean-dash-card">
              <div class="bean-dash-card-tags">
                <span class="bean-dash-tag">NEEDS YOU · {i + 1} OF {needs.length}</span>
                <span class="bean-dash-meta">{s.kind} step</span>
              </div>
              <div class="bean-dash-card-title">{stepTitle(s)}</div>
              <div class="bean-dash-card-text bean-dash-resolved-out">{stepText(s, run.steps.length, loaded)}</div>
              <div class="bean-dash-card-actions">
                <button type="button" class="bean-btn" onClick={() => askBean(run, s)}>Ask {beanName}</button>
                {retryLast ? (
                  <button
                    type="button"
                    class="bean-btn bean-btn--ghost"
                    disabled={rerunning || Boolean(away) || running}
                    onClick={() => void rerun(at, run.id)}
                  >
                    {rerunning ? "Starting…" : "Retry last step"}
                  </button>
                ) : null}
                {(s.todo !== undefined ? canRetryTodo : canRunNow) ? (
                  <button
                    type="button"
                    class="bean-btn bean-btn--ghost"
                    disabled={rerunning || Boolean(away) || isQueued(run, s) || (running && s.todo === undefined)}
                    onClick={() => void retry(at, run, s)}
                  >
                    {isQueued(run, s) ? "Queued" : rerunning ? "Starting…" : s.todo !== undefined ? "Retry todo" : "Run from the start"}
                  </button>
                ) : null}
                {cardNotice(at, run, s)}
              </div>
              {retryLast ? <div class="bean-dash-meta">The last step may already have done some of its work.</div> : null}
            </div>
          );
        })}

        {run.digest ? (
          <div class="bean-dash-digest">
            <div class="bean-dash-digest-row">
              <span class="bean-field-label">DIGEST</span>
              <button type="button" class="bean-btn bean-btn--ghost" aria-label={`Discuss the report of ${new Date(run.finishedAt).toLocaleString()}`} title="Attach this report to a new chat" onClick={() => discuss(run)}>Discuss</button>
            </div>
            <div class="bean-dash-digest-body" onClick={(e) => openReportLink(e, run)}>
              <Markdown text={run.digest} />
              {elsewhere === key && !caps.has("pathOpen") ? (
                <div class="bean-dash-notice" role="status">That file is on {caps.host ?? "another machine"} — it can&apos;t be opened here.</div>
              ) : null}
            </div>
          </div>
        ) : null}

        {resolved.length > 0 ? (
          <div class="bean-dash-resolved">
            <button
              type="button"
              class="bean-dash-resolved-head"
              aria-expanded={resolvedOpen}
              onClick={() => {
                toggle(openResolved, setOpenResolved, key);
                if (run.id) void loadAttempts(run.id); // the summaries are cut at 200 characters
              }}
            >
              <span class="bean-dash-resolved-count">{resolved.length} RESOLVED</span>
              <span class="bean-dash-resolved-preview">
                {resolved.map((s) => s.summary.split("\n")[0]).join(" · ")}
              </span>
              <span class="bean-dash-resolved-toggle">{resolvedOpen ? "Collapse ▴" : "Expand ▾"}</span>
            </button>
            {resolvedOpen ? (
              <div class="bean-dash-resolved-list">
                {resolved.map((s) => (
                  <div key={s.index} class="bean-dash-resolved-item">
                    <span class="bean-dash-meta">
                      {s.id ? pathName(s) : stepLabel(s)} · {s.kind}{s.cli ? ` · ${s.cli}` : ""}
                      {s.verdict ? ` · ${stepPassed(s) ? "✓" : "✗"} ${s.verdict}` : ""}
                      {s.reusedFrom ? ` · Reused from ${whenText(s.reusedFrom, now)}` : ""}
                    </span>
                    <span class="bean-dash-resolved-out">
                      {stepText(s, run.steps.length, loaded)}
                    </span>
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}

        {run.id ? (
          <div class="bean-dash-digest">
            <button
              type="button"
              class="bean-dash-digest-head"
              aria-expanded={outputsOpen}
              onClick={() => { toggle(openOutputs, setOpenOutputs, run.id!); void loadAttempts(run.id!); }}
            >
              <span class="bean-field-label">FULL OUTPUT</span>
              <span class="bean-dash-resolved-toggle">{outputsOpen ? "Hide ▴" : "Open ▾"}</span>
            </button>
            {outputsOpen && !runAttempts ? (
              attemptsSupport === "no" ? <div class="bean-dash-meta bean-dash-output-error">{unsupportedCopy(caps)}</div>
              : attemptError ? (
                <div class="bean-dash-meta bean-dash-output-error" role="alert">
                  Couldn&apos;t read this run&apos;s output: {attemptError.message}
                  {attemptError.retryable ? (
                    <button type="button" class="bean-dash-link" onClick={() => void loadAttempts(run.id!, true)}>Retry</button>
                  ) : null}
                </div>
              ) : <div class="bean-dash-meta">Loading…</div>
            ) : null}
            {runAttempts ? (
              runAttempts.length === 0 ? <div class="bean-dash-meta">No step output was kept for this run.</div>
              : (
                <>
                  {sessionLine ? <div class="bean-dash-meta">{sessionLine}</div> : null}
                  {runAttempts.map((a, k) => {
                    const { session, last, next, fresh } = sessions[k]!;
                    const following = next === undefined ? undefined : runAttempts[next];
                    const marks = [session === undefined ? "" : `session ${session}`, fresh ? "started fresh" : ""].filter(Boolean);
                    return (
                      <div key={k} class="bean-dash-attempt">
                        <span class="bean-dash-meta">
                          {attemptName(a)} · {a.kind}
                          {a.cli ? ` · ${a.cli}` : ""} · {stepPassed(a) ? "✓" : "✗"}{a.verdict ? ` ${a.verdict}` : ""}
                          {marks.length ? ` · ↻ ${marks.join(", ")}` : ""}
                        </span>
                        {a.truncated ? <div class="bean-dash-meta">Output truncated for remote view — the start was cut.</div> : null}
                        <pre class="bean-dash-attempt-out">{a.output}</pre>
                        {following ? <div class="bean-dash-meta">↻ continued in {attemptName(following)}</div> : null}
                        {/* One resume block per session: on its last attempt, where it carries on from. */}
                        {a.resume && last ? (
                          <div class="bean-dash-resume">
                            {remoteTarget ? <span class="bean-dash-meta">On {core.kind === "remote" ? core.host : ""}:</span> : null}
                            <code>{a.resume}</code>
                            <button type="button" class="bean-btn bean-btn--ghost" onClick={() => copyResume(a.resume!)}>
                              {copied === a.resume ? "Copied" : "Copy"}
                            </button>
                            {remoteTarget ? (
                              <button type="button" class="bean-btn bean-btn--ghost" onClick={() => copyResume(sshCommand(remoteTarget, a.resume!))}>
                                {copied === sshCommand(remoteTarget, a.resume) ? "Copied" : "Copy as ssh command"}
                              </button>
                            ) : null}
                          </div>
                        ) : null}
                      </div>
                    );
                  })}
                </>
              )
            ) : null}
          </div>
        ) : null}
      </div>
    );
  };

  return (
    <section class="bean-routines-recipe-section bean-routines-history" ref={root}>
      <div class="bean-field-label">RUNS</div>
      {history.length === 0 ? (
        <div class="bean-routines-queue-empty">No runs yet. Its first run will show here with its digest.</div>
      ) : (
        <>
          <div class="bean-routines-section-note">{nextRunText(routine, state, zone, now, orphan)}</div>
          {history.map((run) => {
            const key = runKey(run);
            const open = opened.includes(key);
            const took = durationText(run.startedAt, run.finishedAt);
            return (
              <details key={key} class={`bean-routines-history-entry bean-routines-history-entry--${run.status}`} open={open}>
                <summary data-run={key} onClick={(e) => { e.preventDefault(); toggle(opened, setOpened, key); }}>
                  <span class="bean-routines-history-dot" />
                  <span class="bean-routines-history-status">{STATUS_WORD[run.status] ?? run.status}</span>
                  <span>{new Date(run.finishedAt).toLocaleString()}</span>
                  {took ? <span class="bean-routines-section-note">{took}</span> : null}
                </summary>
                {open ? runBody(run) : null}
              </details>
            );
          })}
        </>
      )}
    </section>
  );
}
