import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { ComponentChildren } from "preact";
import type { Memory, Routine } from "@bean/core";
import { memorySource } from "@bean/core/memory";
import { Markdown } from "../../shared/Markdown.js";
import { PanelEmptyState } from "../../shared/PanelEmptyState.js";
import { ListFoldToggle, useListFold } from "../../shared/ListFold.js";
import { usePersonaName } from "../../shared/persona-name.js";
import {
  attemptSessions, attentionOf, bucketKeyFor, executedPath, flattenRuns, groupRuns, isCutOff, pathName, reviewRuns, sessionSummary,
  splitSteps, stepLabel, stepPassed, stepText, unreadRuns,
  type DashRun, type DashStep, type RunBucket, stepAttempt,
} from "./runs.js";
import type { RoutineStateView, StepAttemptView } from "@bean/host";
import type { DashboardRunTarget, DashboardTarget } from "../../../channels.js";
import { watchDashboardText } from "../routines/watch-status.js";
import { nextRunShort, pausedText, scheduleZone, type ScheduleZone } from "../routines/core-zone.js";
import { isOrphan, plainProblem, standingLine } from "../routines/coordination-text.js";
import { SignalsView } from "./SignalsView.js";
import { signalsBadge, usesSignals } from "./signals.js";
import { ipcErrorMessage } from "../../shared/ipc-error.js";
import { useCapabilities } from "../../shared/capabilities.js";
import { coreAwayText, useOnAttached } from "../../shared/core-read.js";
import { sshCommand } from "../../shared/ssh-command.js";
import { useCoreStatus } from "../../shared/core-status.js";
import { isRemoteUnsupported, stripIpcPrefix, unsupportedCopy } from "../../shared/remote-refusal.js";
import { reportDrop } from "../../shared/report-file.js";
import { rememberedDays, type RememberedDay } from "./remembered.js";

const LOCAL_FILE_HREF = /^file:\/\/(?:localhost)?\//i;

// Renderer-only view prefs (see .memory/convention-renderer-view-prefs-in-localstorage.md):
// which runs you've marked reviewed, and which day headers are folded. Nothing in main or
// another surface needs either.
const REVIEWED_KEY = "bean.dashboard.reviewedRuns";
// Days open by default except older ones (see dayOpenByDefault), so what's stored is the set of
// headers you've *flipped* away from that default — one list instead of a collapsed list plus
// an expanded one.
const FLIPPED_KEY = "bean.dashboard.flippedDays";

function readList(key: string): string[] {
  try {
    const raw = JSON.parse(localStorage.getItem(key) ?? "[]") as unknown;
    return Array.isArray(raw) ? raw.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

function writeList(key: string, value: string[]): void {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* private mode: still works this session */ }
}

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

// `date` is a local `YYYY-MM-DD` out of groupRuns; the Date(y, m, d) form keeps it local
// (Date.parse of a bare ISO date is UTC, which shifts the label a day either side of midnight).
const dayLabel = (date: string, now: Date): string => {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  const then = new Date(y, m - 1, d);
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const days = Math.round((startOfToday - then.getTime()) / 86400000);
  if (days === 0) return "Today";
  if (days === 1) return "Yesterday";
  return then.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" });
};

// Only the newest day starts open — older days are history you go looking for, not something
// to scroll past every morning.
const dayOpenByDefault = (dayIndex: number): boolean => dayIndex === 0;

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

const attemptName = (a: StepAttemptView): string => pathName({ kind: a.kind, id: a.stepId ?? `step-${a.stepIndex + 1}`, round: a.round });

const stepTitle = (step: DashStep): string => {
  if (step.todo === undefined) return `Step ${step.index + 1} failed`;
  return step.todo ? `Failed on todo: ${step.todo}` : "Failed on a queued todo";
};

/** `zone`: the core's (scheduleZone) — schedules run on its clock (#1536). `orphan` = nothing starts it. */
export function nextRunText(routine: Routine | undefined, state: RoutineStateView | undefined, zone: ScheduleZone, now = new Date(), orphan = false): string {
  if (!routine) return "sprout deleted — history kept";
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
  if (routine.watch) return watchDashboardText(routine, state, now, zone);
  if (routine.triggered) return "runs after another sprout";
  try {
    return nextRunShort(routine.cron ?? "", now, zone);
  } catch {
    return "invalid cron — won't be scheduled";
  }
}

// 4a "Night-shift ledger, panel form": rail of days on the left, one time spine on the right.
// The unit of reading is a routine's whole day — a routine that fires several times a day is one
// rail row whose runs the spine reads in order. Failed steps become the numbered NEEDS YOU cards (numbered across the
// day, not per run) and every step that passed collapses into its run's RESOLVED line.
const STARTED = "Started — running in background";
const QUEUED = "Queued again — it runs on the sprout's next pass.";
// The Signals pane's rail key; a run's starts with its date.
const SIGNALS_KEY = "!signals";

/** `open` = a run the Desk opens here (a new object each time); `onTarget` = a run or signals link arrived. */
export function DashboardPanel({ open, onTarget }: { open?: DashboardRunTarget | undefined; onTarget?: () => void }) {
  const beanName = usePersonaName();
  const caps = useCapabilities();
  const zone = scheduleZone(caps);
  // A control only for an op the core runs (#1532): an older remote core has no run ops (#1534).
  const canRetryLast = caps.support("routinesRetryLast") === "yes";
  const canRetryTodo = caps.support("routinesAttempts") === "yes" && caps.support("todosRetry") === "yes";
  const canRunNow = caps.support("routinesRunNow") !== "no";
  // Signals, and running past a hold (an older core would refuse the extra argument).
  const board = caps.support("boardList");
  const groupsOn = caps.support("groupHold") === "yes";
  const attemptsSupport = caps.support("routinesAttempts");
  const memoriesSupported = caps.support("listMemories") !== "no";
  const core = useCoreStatus();
  const away = coreAwayText(core);
  // A remote core's resume commands run on its machine (#1534): labelled, and copyable as one ssh line.
  const remoteTarget = core.kind === "remote" ? core.target : undefined;
  const [routines, setRoutines] = useState<Routine[]>([]);
  const [listFolded, toggleListFold] = useListFold("bean.dashboard.listFolded");
  const [states, setStates] = useState<Record<string, RoutineStateView>>({});
  const [selectedKey, setSelectedKey] = useState<string | undefined>(undefined);
  const [openResolved, setOpenResolved] = useState<string[]>([]);
  // The latest run's digest is the one you came to read, so it starts open and the rest stay
  // shut; this list holds the runs flipped away from that default. Runs are newest-first, so
  // that's index 0.
  const [flippedDigests, setFlippedDigests] = useState<string[]>([]);
  const [reviewed, setReviewed] = useState<string[]>(() => readList(REVIEWED_KEY));
  const [flipped, setFlipped] = useState<string[]>(() => readList(FLIPPED_KEY));
  const [rerunning, setRerunning] = useState(false);
  const [notice, setNotice] = useState("");
  // The card whose Retry/Run again set `notice` — the only one that shows it.
  const [noticeAt, setNoticeAt] = useState("");
  // The run a hold refused on that card (`recordId` = a retry of its last step), if it may run anyway.
  const [refused, setRefused] = useState<{ recordId?: string } | undefined>(undefined);
  // The re-queued todos, by id: every card of one keeps its Queued button and line, whatever `notice` says next.
  const [queued, setQueued] = useState<string[]>([]);
  // Full step outputs live in bean.db, not the run record — fetched when a run's steps are opened.
  // Keyed by recordId; `openOutputs` is which show.
  const [attempts, setAttempts] = useState<Record<string, StepAttemptView[]>>({});
  // A failed attempts read, by recordId: said with Retry, never cached as "no output was kept".
  const [attemptErrors, setAttemptErrors] = useState<Record<string, { message: string; retryable: boolean }>>({});
  const [openOutputs, setOpenOutputs] = useState<string[]>([]);
  const loading = useRef(new Set<string>());
  const [copied, setCopied] = useState("");
  // The run whose report had a local link clicked while its file is on another machine.
  const [elsewhere, setElsewhere] = useState("");
  const [loaded, setLoaded] = useState(false);
  // A run Bean was asked to open (notification / avatar bubble click), held until it shows up in
  // the history: the bubble finishes before the scheduler writes the record, so a fast click can
  // arrive first. Its notice is separate from `notice`, which every selection change clears.
  const [pending, setPending] = useState<DashboardRunTarget | undefined>(undefined);
  const misses = useRef(0);
  const [deepNotice, setDeepNotice] = useState("");
  // The run a target landed on: its digest is the open one, and it is scrolled to.
  const [landed, setLanded] = useState<{ id: string } | undefined>(undefined);
  // The Remembered section (#860): the daily digest's rows, read live from the memory list — the
  // Dashboard stores nothing for it.
  const [memories, setMemories] = useState<Memory[]>([]);
  const [ownerIds, setOwnerIds] = useState<string[]>([]);
  const [forgetError, setForgetError] = useState("");
  // A failed runs read (the last lists kept) and a failed Remembered read (unavailable ≠ empty).
  const [loadError, setLoadError] = useState("");
  const [memoriesError, setMemoriesError] = useState("");
  // Whether the core keeps any signal or handoff: the rail's Signals row stays away until there's something.
  const [boardUsed, setBoardUsed] = useState<boolean | undefined>(undefined);
  const [signalFocus, setSignalFocus] = useState<{ signal: string } | undefined>(undefined);

  const readBoardUsed = async (): Promise<void> => {
    if (board !== "yes") return;
    try {
      const pages = await Promise.all((["signals", "events", ...(groupsOn ? ["groups" as const] : [])] as const).map((section) => window.bean.boardList({ section, limit: 1 })));
      setBoardUsed(pages.some((p) => p.items.length > 0));
    } catch {
      setBoardUsed((was) => was ?? true); // not known to be empty: the pane says what failed
    }
  };

  const refresh = async (): Promise<void> => {
    // A failed memory read must not blank the runs.
    const mem = memoriesSupported
      ? Promise.all([window.bean.listMemories(), window.bean.memoryOwnerIds()]).then(([m, o]) => {
        setMemories(m);
        setOwnerIds(o);
        setMemoriesError("");
      }, (err: unknown) => setMemoriesError(isRemoteUnsupported(err) ? unsupportedCopy(caps) : stripIpcPrefix(err)))
      : Promise.resolve();
    try {
      const [list, st] = await Promise.all([window.bean.routinesList(), window.bean.routinesState()]);
      setRoutines(list);
      setStates(st);
      setLoadError("");
      setLoaded(true);
    } catch (err) {
      setLoadError(stripIpcPrefix(err));
    }
    await mem;
    await readBoardUsed();
  };
  // The poll and the target listener are set up once: they call the latest refresh (its op support).
  const latestRefresh = useRef(refresh);
  latestRefresh.current = refresh;

  const openTarget = (target: DashboardTarget): void => {
    onTarget?.();
    misses.current = 0;
    setDeepNotice("");
    if ("view" in target) {
      setPending(undefined);
      setSelectedKey(SIGNALS_KEY);
      setSignalFocus(target.signal !== undefined ? { signal: target.signal } : undefined);
      return;
    }
    setPending(target);
    void latestRefresh.current();
  };

  useEffect(() => { void refresh(); }, []);
  useEffect(() => { void readBoardUsed(); }, [board, groupsOn]);
  useEffect(() => {
    window.bean.onDashboardTarget(openTarget);
    void window.bean.getPendingDashboardTarget().then((t) => { if (t) openTarget(t); }, () => {});
  }, []);
  useEffect(() => { if (open) openTarget(open); }, [open]);
  // Back from a reconnect: read again, and let a failed output read try again.
  useOnAttached(() => { setAttemptErrors({}); void refresh(); });
  useEffect(() => {
    // Same 5s cadence as the Routines panel — a run that lands while the dashboard is open
    // should show up without a reopen.
    const t = setInterval(() => { void latestRefresh.current(); }, 5000);
    return () => clearInterval(t);
  }, []);

  const runs = useMemo(() => flattenRuns(states), [states]);
  const days = useMemo(() => groupRuns(runs), [runs]);
  const buckets = useMemo(() => days.flatMap((d) => d.buckets), [days]);
  const remembered = useMemo(() => rememberedDays(memories, ownerIds), [memories, ownerIds]);
  const reviewedSet = useMemo(() => new Set(reviewed), [reviewed]);
  const unreadIds = useMemo(
    () => new Set(unreadRuns(runs, reviewedSet).map((r) => r.id)),
    [runs, reviewedSet],
  );

  // The newest day's first routine is the default read — the dashboard opens on "what happened
  // last night" (the newest Remembered day only when nothing has run). History is capped, and a
  // Remembered day empties when its last row is forgotten, so the selection can roll out from
  // under us; fall back to the default rather than leaving the detail pane blank.
  useEffect(() => {
    // Not before the runs read answers: memories landing first would otherwise win the default (#1532).
    if (!loaded && !loadError) return;
    const fallback = buckets[0]?.key ?? remembered[0]?.key;
    const live = selectedKey === SIGNALS_KEY || buckets.some((b) => b.key === selectedKey) || remembered.some((d) => d.key === selectedKey);
    if (!pending && fallback && !live) setSelectedKey(fallback);
  }, [buckets, remembered, selectedKey, pending, loaded, loadError]);
  useEffect(() => { setOpenResolved([]); setFlippedDigests([]); setNotice(""); setRefused(undefined); setQueued([]); setAttempts({}); setAttemptErrors({}); setOpenOutputs([]); setForgetError(""); setElsewhere(""); }, [selectedKey]);

  // Landing: the target's day for that routine, on the run itself. A link may carry another clock's start
  // (a bubble's), so it falls back to the day's newest; the Desk names a record, so nothing else will do.
  // No startedAt means the run itself wasn't recorded — show the routine's latest.
  useEffect(() => {
    if (!pending || !loaded) return;
    const key = pending.startedAt
      ? bucketKeyFor(pending.routine, pending.startedAt)
      : buckets.find((b) => b.routine === pending.routine)?.key;
    const hit = buckets.find((b) => b.key === key);
    const run = hit?.runs.find((r) => r.startedAt === pending.startedAt);
    if (hit && (run || pending !== open)) {
      setPending(undefined);
      setLanded(run && { id: run.id });
      setSelectedKey(hit.key);
      setFlippedDigests([]); // the same bucket again: still land with its digest open
      const i = days.findIndex((d) => d.date === hit.date);
      if (i >= 0 && dayOpenByDefault(i) === flipped.includes(hit.date)) toggleDay(hit.date); // folded: unfold
      if (!pending.startedAt) setDeepNotice("That run wasn't recorded — showing the latest recorded one.");
      return;
    }
    // Each refresh is a look: the immediate one plus a couple of polls covers the record landing.
    misses.current += 1;
    if (misses.current > 2) {
      setPending(undefined);
      setDeepNotice("That run isn't in the history anymore.");
    }
  }, [buckets, pending, loaded]);

  useEffect(() => {
    if (!landed) return;
    const rows = [...document.querySelectorAll<HTMLElement>("[data-run]")];
    const at = rows.findIndex((r) => r.dataset.run === landed.id);
    // The day's newest is right under the title: show that too.
    (at === 0 ? document.querySelector(".bean-dash-title") : rows[at])?.scrollIntoView?.({ block: "start" });
  }, [landed]);

  // A click in the rail is the user taking over: drop any target still waiting.
  const pick = (key: string): void => {
    setPending(undefined);
    setLanded(undefined);
    setDeepNotice("");
    setSignalFocus(undefined);
    setSelectedKey(key);
  };

  const bucket: RunBucket | undefined = buckets.find((b) => b.key === selectedKey);
  // A run of it is going: Run again / Retry last step wait for it (a todo's Retry only re-queues).
  const sproutRunning = Boolean(bucket && states[bucket.routine]?.running);
  // The run it started has ended: its notice goes (a refusal's reason stays).
  useEffect(() => { if (!sproutRunning) setNotice((n) => (n === STARTED ? "" : n)); }, [sproutRunning]);
  const rememberedDay: RememberedDay | undefined = remembered.find((d) => d.key === selectedKey);
  const routine = routines.find((r) => r.name === bucket?.routine);
  const orphan = routine !== undefined && isOrphan(routine, routines);
  const badge = signalsBadge(states);
  const signalsOpen = selectedKey === SIGNALS_KEY;
  // Hidden until something uses signals; a deep link opens it anyway.
  const signalsShown = signalsOpen || badge > 0 || usesSignals(routines) || (board === "yes" && boardUsed === true);
  const now = new Date();

  // Every run of the selected day, split into what needs you and what resolved. The NEEDS YOU
  // cards are numbered across the whole bucket so the morning has one end, not one per run.
  const runViews = useMemo(
    () => (bucket?.runs ?? []).map((run) => ({ run, ...splitSteps(run) })),
    [bucket],
  );
  // Gate and NEEDS YOU cards show a step's text, which the record cuts at 200 characters; the
  // full output lives with the attempts.
  useEffect(() => {
    for (const { run, needs } of runViews) {
      if (run.recordId && [attentionOf(run)?.step, ...needs].some((s) => s?.cut)) void loadAttempts(run.recordId);
    }
  }, [runViews]);
  const unreadHere = (bucket?.runs ?? []).filter((r) => unreadIds.has(r.id)).length;
  const needsTotal = runViews.reduce((n, v) => n + v.needs.length, 0);
  const attentionTotal = runViews.filter((v) => v.run.status === "needs-attention").length;
  // Cut-off runs have no card, so they stay out of needsTotal, which numbers the cards.
  const callTotal = needsTotal + attentionTotal + runViews.filter((v) => isCutOff(v.run)).length;
  const resolvedTotal = runViews.reduce((n, v) => n + v.resolved.length, 0);
  const isNewest = bucket !== undefined && buckets[0]?.key === bucket.key;

  const toggle = (list: string[], set: (v: string[]) => void, key: string): void =>
    set(list.includes(key) ? list.filter((k) => k !== key) : [...list, key]);

  const toggleDay = (date: string): void => {
    setFlipped((prev) => {
      const next = prev.includes(date) ? prev.filter((k) => k !== date) : [...prev, date];
      writeList(FLIPPED_KEY, next);
      return next;
    });
  };

  // Reviewing is scoped to what's on screen — the day you just read, not every older day
  // still sitting unread in the rail.
  const markDayReviewed = (): void => {
    if (!bucket) return;
    const next = reviewRuns(reviewedSet, bucket.runs.map((r) => r.id), runs);
    writeList(REVIEWED_KEY, next);
    setReviewed(next);
  };

  const askBean = (run: DashRun, step: DashStep): void => {
    const loaded = run.recordId ? attempts[run.recordId] : undefined;
    window.bean.runInChat(
      `${stepTitle(step)} in my sprout "${run.routine}" on its ${clock(run.startedAt)} run:\n\n` +
        `${stepText(step, run.steps.length, loaded)}\n\nWhat happened, and what should I do about it?`,
      `Sprout: ${run.routine}`,
    );
  };

  // Attached to a separate chat, unsent (#1715): the avatar's file-drop route, not `runInChat`, which sends.
  const discuss = (run: DashRun): void => {
    void reportDrop(run.routine, run.startedAt, run.digest).then((report) => window.bean.openComponent("chat", [report]));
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

  const toggleAttempts = (runId: string): void => {
    setOpenOutputs((open) => (open.includes(runId) ? open.filter((id) => id !== runId) : [...open, runId]));
    void loadAttempts(runId);
  };

  const copyResume = (command: string): void => {
    navigator.clipboard.writeText(command).then(() => setCopied(command), () => {});
  };

  // `recordId` set = retry that failed run from its last step (#1500); the core re-checks it.
  const rerun = async (at: string, recordId?: string, force = false): Promise<void> => {
    if (!bucket) return;
    setRerunning(true);
    setNotice("");
    setRefused(undefined);
    setNoticeAt(at);
    try {
      const admitted = recordId
        ? await window.bean.routinesRetryLast(bucket.routine, recordId, ...(force ? [true] as const : []))
        : await window.bean.routinesRunNow(bucket.routine, ...(force ? [true] as const : []));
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
  const retry = async (at: string, run: DashRun, step: DashStep | undefined): Promise<void> => {
    if (step?.todo === undefined) return rerun(at);
    setNotice("");
    setRefused(undefined);
    setNoticeAt(at);
    try {
      const runId = run.recordId;
      const list = runId ? attempts[runId] ?? await window.bean.routinesAttempts(runId) : undefined;
      if (runId && list) setAttempts((prev) => ({ ...prev, [runId]: list })); // isQueued reads the cards' todo ids from it
      const todoId = stepAttempt(step, run.steps.length, list)?.todoId;
      if (!todoId) {
        setNotice("Can't tell which todo this was — retry it in the Sprouts panel.");
        return;
      }
      await window.bean.todosRetry(todoId);
      setQueued((prev) => [...prev, todoId]);
    } catch (err) {
      setNotice(ipcErrorMessage(err) ?? "couldn't retry the todo");
    }
  };

  const isQueued = (run: DashRun, step: DashStep | undefined): boolean => {
    const todoId = step && run.recordId ? stepAttempt(step, run.steps.length, attempts[run.recordId])?.todoId : undefined;
    return todoId !== undefined && queued.includes(todoId);
  };

  // Main validates and opens the link; Markdown already stopped it from navigating the window.
  const openReportLink = (e: MouseEvent, run: DashRun): void => {
    const href = (e.target as Element | null)?.closest?.("a[href]")?.getAttribute("href") ?? "";
    if (!LOCAL_FILE_HREF.test(href)) return;
    if (caps.has("pathOpen")) window.bean.dashboardOpenPath(href);
    else setElsewhere(run.id);
  };

  const cardNotice = (at: string, run: DashRun, step: DashStep | undefined) => {
    const requeued = isQueued(run, step);
    // A held sprout doesn't take the re-queued todo on its next pass.
    const held = requeued && routine ? standingLine(routine, states[routine.name], false, zone) : undefined;
    const mine = noticeAt === at;
    // After a refused or started run past the hold, that says more than the queue does.
    const text = requeued && !(mine && notice) ? (held ? `Queued again · ${held}` : QUEUED) : mine ? notice : "";
    const past = held && !(mine && notice) ? {} : mine ? refused : undefined;
    if (!text) return null;
    return (
      <>
        <span class={`bean-dash-notice${text === STARTED || (requeued && text !== notice) ? " bean-dash-notice--ok" : ""}`}>{text}</span>
        {past && board === "yes" ? (
          <button type="button" class="bean-btn bean-btn--ghost" disabled={rerunning || Boolean(away) || sproutRunning} onClick={() => void rerun(at, past.recordId, true)}>
            {routine?.todoDriven && !past.recordId ? "Run 1 task anyway" : "Run anyway"}
          </button>
        ) : null}
      </>
    );
  };

  // Forget is the per-row delete Persona uses: the row leaves the store, so it's gone there too.
  const forget = async (id: string): Promise<void> => {
    setMemories((prev) => prev.filter((m) => m.id !== id));
    try {
      await window.bean.deleteMemories([id]);
      setForgetError("");
    } catch (err) {
      setForgetError(err instanceof Error ? err.message : String(err));
      await refresh();
    }
  };

  // Rows grouped by where they came from, groups in order of their newest row.
  const rememberedView = (day: RememberedDay) => {
    const groups = new Map<string, Memory[]>();
    for (const m of day.rows) {
      const source = memorySource(m);
      groups.set(source, [...(groups.get(source) ?? []), m]);
    }
    return (
      <>
        <div class="bean-dash-header">
          <span class="bean-dash-orb" />
          <div class="bean-dash-header-main">
            <h2 class="bean-dash-title">{dayLabel(day.date, now)} · Remembered</h2>
            <div class="bean-dash-header-sub">
              {plural(day.rows.length, "thing")} {beanName} saved · forget anything that's wrong
            </div>
          </div>
        </div>
        {forgetError ? <div class="bean-dash-notice" role="alert">Forget failed: {forgetError}</div> : null}
        {[...groups].map(([source, rows]) => (
          <div key={source} class="bean-dash-remembered-group">
            <div class="bean-field-label">{source}</div>
            {rows.map((m) => (
              <div key={m.id} class="bean-dash-remembered-row" data-memory-id={m.id}>
                <span class="bean-dash-meta">{clock(m.createdAt)}</span>
                <div class="bean-dash-remembered-main">
                  <div class="bean-dash-remembered-text">{m.text}</div>
                  {m.context ? <div class="bean-dash-meta" title={m.context}>re: {m.context}</div> : null}
                </div>
                <button type="button" class="bean-btn bean-btn--ghost" onClick={() => void forget(m.id)}>Forget</button>
              </div>
            ))}
          </div>
        ))}
        <div class="bean-dash-footer">
          <span>Read live from {beanName}&apos;s memory — the full list is in Persona.</span>
          <button type="button" class="bean-dash-link" onClick={() => void window.bean.openComponent("persona")}>
            Open Persona →
          </button>
        </div>
      </>
    );
  };

  /** What makes a rail row selectable, by mouse and keyboard. */
  const rowProps = (key: string) => ({
    role: "button" as const, tabIndex: 0, "aria-pressed": selectedKey === key,
    class: `bean-skills-row bean-dash-row bean-dash-row--nested${selectedKey === key ? " bean-skills-row--selected" : ""}`,
    onClick: () => pick(key),
    onKeyDown: (e: KeyboardEvent) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      e.preventDefault();
      pick(key);
    },
  });

  const bucketRow = (b: RunBucket) => {
    const unreadHere = b.runs.some((r) => unreadIds.has(r.id));
    const last = b.runs[b.runs.length - 1]!; // oldest — runs are newest-first
    return (
      <div
        key={b.key}
        {...rowProps(b.key)}
      >
        <span class={`bean-dash-dot bean-dash-dot--${b.needs > 0 ? "failed" : b.attention > 0 ? "needs-attention" : "ok"}`} />
        <div class="bean-skills-row-main">
          <div class="bean-skills-row-name">{b.routine}</div>
          <div class="bean-dash-row-sub">
            {plural(b.runs.length, "run")} · {clock(last.startedAt)}
            {b.runs.length > 1 ? ` → ${clock(b.runs[0]!.startedAt)}` : ""}
          </div>
        </div>
        {b.needs + b.attention > 0 ? <span class="bean-dash-row-badge">{b.needs + b.attention}</span> : null}
        {unreadHere ? <span class="bean-dash-row-unread" title="Not reviewed yet" /> : null}
      </div>
    );
  };

  // Routine health: the selected routine's last runs, oldest-left, as one ok/failed bar each.
  const health = [...(bucket ? (states[bucket.routine]?.history ?? []) : [])].reverse();

  const spineRow = (key: string, time: string, kind: "plain" | "call" | "end" | "run", body: ComponentChildren) => (
    <div class="bean-dash-spine-row" key={key}>
      <div class={`bean-dash-time bean-dash-time--${kind}`}>{time}</div>
      <div class="bean-dash-rail">
        <span class={`bean-dash-node bean-dash-node--${kind}`} />
        <span class="bean-dash-line" />
      </div>
      <div class="bean-dash-body">{body}</div>
    </div>
  );

  // One run's slice of the day's spine: its header, its resolved line, its failed-step cards and
  // its digest. `index` is its position in the spine (0 = latest, read first); `ordinal` is its
  // chronological place in the day, so RUN 2 sits above RUN 1 rather than the top row claiming
  // to be the day's first. `firstNeed` is where this run's cards continue the day's count.
  const runSection = (view: (typeof runViews)[number], index: number, firstNeed: number) => {
    const { run, needs, resolved } = view;
    const attention = attentionOf(run);
    const loaded = run.recordId ? attempts[run.recordId] : undefined;
    const outputsOpen = run.recordId !== undefined && openOutputs.includes(run.recordId);
    const runAttempts = outputsOpen ? loaded : undefined;
    const attemptError = run.recordId ? attemptErrors[run.recordId] : undefined;
    const sessions = runAttempts ? attemptSessions(runAttempts, routine?.steps) : [];
    const sessionLine = runAttempts ? sessionSummary(runAttempts) : undefined;
    const ordinal = runViews.length - index;
    const resolvedOpen = openResolved.includes(run.id);
    const digestOpen = (runViews.some((v) => v.run.id === landed?.id) ? run.id === landed?.id : index === 0) !== flippedDigests.includes(run.id);
    // A route ended it quiet: recorded, nothing delivered. A sink problem raised later still shows.
    const quiet = run.quiet !== undefined && run.status === "ok";
    return [
      spineRow(`${run.id}-head`, `run ${ordinal}`, "run", (
        <div class="bean-dash-run-head" data-run={run.id}>
          <span class="bean-dash-run-time">{clock(run.startedAt)} → {clock(run.finishedAt)}</span>
          <span class="bean-dash-meta">
            {plural(run.steps.length, "step")} · {quiet ? "Checked · nothing new" : run.status === "ok" ? "healthy" : run.status === "needs-attention" ? "needs attention" : "failed"}
          </span>
          {quiet ? <span class="bean-dash-meta bean-dash-quiet">{run.quiet}</span> : null}
          {run.steps.length > 0 ? <span class="bean-dash-path">{executedPath(run, routine?.steps)}</span> : null}
        </div>
      )),

      ...(attention
        ? [spineRow(`${run.id}-attention`, "gate", "call", (
            <div class="bean-dash-card bean-dash-card--attention">
              <div class="bean-dash-card-tags">
                <span class="bean-dash-tag">NEEDS ATTENTION</span>
                <span class="bean-dash-meta">{run.routine} · run {ordinal}</span>
              </div>
              <div class="bean-dash-card-title">Stopped at {attention.at}{attention.verdict ? ` · VERDICT: ${attention.verdict}` : ""}</div>
              {attention.step && stepText(attention.step, run.steps.length, loaded) ? (
                <div class="bean-dash-card-text bean-dash-resolved-out">
                  {stepText(attention.step, run.steps.length, loaded)}
                </div>
              ) : null}
              <div class="bean-dash-card-actions">
                {(attention.step?.todo !== undefined ? canRetryTodo : canRunNow) ? (
                  <button type="button" class="bean-btn" disabled={rerunning || Boolean(away) || isQueued(run, attention.step) || (sproutRunning && attention.step?.todo === undefined)} onClick={() => void retry(`${run.id}-attention`, run, attention.step)}>
                    {isQueued(run, attention.step) ? "Queued" : rerunning ? "Starting…" : "Retry"}
                  </button>
                ) : null}
                {cardNotice(`${run.id}-attention`, run, attention.step)}
              </div>
            </div>
          ))]
        : []),

      ...(resolved.length > 0
        ? [spineRow(`${run.id}-resolved`, "", "plain", (
            <div class="bean-dash-resolved">
              <button
                type="button"
                class="bean-dash-resolved-head"
                aria-expanded={resolvedOpen}
                onClick={() => {
                  toggle(openResolved, setOpenResolved, run.id);
                  if (run.recordId) void loadAttempts(run.recordId); // the summaries are cut at 200 characters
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
          ))]
        : []),

      ...needs.map((s, i) => {
        // The core flags the newest run whose last step alone failed (`retryLast` = its record id).
        const retryLast = canRetryLast && s.todo === undefined && run.recordId !== undefined
          && states[run.routine]?.retryLast === run.recordId;
        return spineRow(`${run.id}-need-${s.index}`, stepLabel(s), "call", (
          <div class="bean-dash-card">
            <div class="bean-dash-card-tags">
              <span class="bean-dash-tag">NEEDS YOU · {firstNeed + i + 1} OF {needsTotal}</span>
              <span class="bean-dash-meta">{run.routine} · {s.kind} step · run {ordinal}</span>
            </div>
            <div class="bean-dash-card-title">{stepTitle(s)}</div>
            <div class="bean-dash-card-text bean-dash-resolved-out">{stepText(s, run.steps.length, loaded)}</div>
            <div class="bean-dash-card-actions">
              <button type="button" class="bean-btn" onClick={() => askBean(run, s)}>Ask {beanName}</button>
              {retryLast ? (
                <button
                  type="button"
                  class="bean-btn bean-btn--ghost"
                  disabled={rerunning || Boolean(away) || sproutRunning}
                  onClick={() => void rerun(`${run.id}-need-${s.index}`, run.recordId)}
                >
                  {rerunning ? "Starting…" : "Retry last step"}
                </button>
              ) : null}
              {(s.todo !== undefined ? canRetryTodo : canRunNow) ? (
                <button
                  type="button"
                  class="bean-btn bean-btn--ghost"
                  disabled={rerunning || Boolean(away) || isQueued(run, s) || (sproutRunning && s.todo === undefined)}
                  onClick={() => void retry(`${run.id}-need-${s.index}`, run, s)}
                >
                  {isQueued(run, s) ? "Queued" : rerunning ? "Starting…" : s.todo !== undefined ? "Retry todo" : "Run from the start"}
                </button>
              ) : null}
              {cardNotice(`${run.id}-need-${s.index}`, run, s)}
            </div>
            {retryLast ? <div class="bean-dash-meta">The last step may already have done some of its work.</div> : null}
          </div>
        ));
      }),

      ...(run.recordId
        ? [spineRow(`${run.id}-steps`, "", "plain", (
            <div class="bean-dash-digest">
              <button
                type="button"
                class="bean-dash-digest-head"
                aria-expanded={outputsOpen}
                onClick={() => void toggleAttempts(run.recordId!)}
              >
                <span class="bean-field-label">FULL OUTPUT · RUN {ordinal}</span>
                <span class="bean-dash-resolved-toggle">{outputsOpen ? "Hide ▴" : "Open ▾"}</span>
              </button>
              {outputsOpen && !runAttempts ? (
                attemptsSupport === "no" ? <div class="bean-dash-meta bean-dash-output-error">{unsupportedCopy(caps)}</div>
                : attemptError ? (
                  <div class="bean-dash-meta bean-dash-output-error" role="alert">
                    Couldn&apos;t read this run&apos;s output: {attemptError.message}
                    {attemptError.retryable ? (
                      <button type="button" class="bean-dash-link" onClick={() => void loadAttempts(run.recordId!, true)}>Retry</button>
                    ) : null}
                  </div>
                ) : <div class="bean-dash-meta">Loading…</div>
              ) : null}
              {runAttempts ? (
                runAttempts.length === 0 ? <div class="bean-dash-meta">No step output was kept for this run.</div>
                : (
                  <>
                    {sessionLine ? <div class="bean-dash-meta bean-dash-sessions">{sessionLine}</div> : null}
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
          ))]
        : []),

      ...(run.digest
        ? [spineRow(`${run.id}-digest`, "", "plain", (
            <div class="bean-dash-digest">
              <div class="bean-dash-digest-row">
                <button
                  type="button"
                  class="bean-dash-digest-head"
                  aria-expanded={digestOpen}
                  onClick={() => toggle(flippedDigests, setFlippedDigests, run.id)}
                >
                  <span class="bean-field-label">DIGEST · RUN {ordinal}</span>
                  <span class="bean-dash-resolved-toggle">{digestOpen ? "Hide ▴" : "Read ▾"}</span>
                </button>
                <button type="button" class="bean-btn bean-btn--ghost" aria-label={`Discuss run ${ordinal}'s report`} title="Attach this report to a new chat" onClick={() => discuss(run)}>Discuss</button>
              </div>
              {digestOpen ? (
                <div class="bean-dash-digest-body" onClick={(e) => openReportLink(e, run)}>
                  <Markdown text={run.digest} />
                  {elsewhere === run.id && !caps.has("pathOpen") ? (
                    <div class="bean-dash-notice" role="status">That file is on {caps.host ?? "another machine"} — it can&apos;t be opened here.</div>
                  ) : null}
                </div>
              ) : null}
            </div>
          ))]
        : []),
    ];
  };

  let needCursor = 0;

  return (
    <div class={listFolded ? "bean-skills bean-skills--folded" : "bean-skills"}>
      <ListFoldToggle folded={listFolded} onToggle={toggleListFold} listId="bean-dashboard-list" />
      <div class="bean-skills-list" id="bean-dashboard-list">
        {away ? <div class="bean-dash-meta" role="status">{away}</div> : null}
        {signalsShown ? (
          <div {...rowProps(SIGNALS_KEY)} data-signals-row>
            <span class="bean-dash-dot bean-dash-dot--signals" />
            <div class="bean-skills-row-main"><div class="bean-skills-row-name">Signals</div></div>
            {badge > 0 ? <span class="bean-dash-row-badge" title="On hold, or refused writes">{badge}</span> : null}
          </div>
        ) : null}
        {!memoriesSupported || memoriesError ? (
          <>
            <div class="bean-skills-list-label">Remembered</div>
            <div class="bean-dash-meta bean-dash-remembered-unavailable">
              {memoriesSupported ? `Couldn't read memories: ${memoriesError}` : unsupportedCopy(caps)}
            </div>
          </>
        ) : null}
        {remembered.length > 0 ? (
          <>
            <div class="bean-skills-list-label">Remembered</div>
            {remembered.map((d) => (
              <div
                key={d.key}
                {...rowProps(d.key)}
              >
                <span class="bean-dash-dot bean-dash-dot--remembered" />
                <div class="bean-skills-row-main">
                  <div class="bean-skills-row-name">{dayLabel(d.date, now)}</div>
                  <div class="bean-dash-row-sub">{d.rows.length} {d.rows.length === 1 ? "memory" : "memories"}</div>
                </div>
              </div>
            ))}
          </>
        ) : null}
        <div class="bean-skills-list-label">Runs · {runs.length}</div>
        {loadError ? (
          <div class="bean-dash-meta bean-dash-load-error" role="alert">
            Couldn&apos;t read the runs: {loadError}
            <button type="button" class="bean-dash-link" onClick={() => void refresh()}>Retry</button>
          </div>
        ) : null}
        {!loaded ? null : runs.length === 0 ? (
          <div class="bean-panel-empty">Nothing has run yet — sprouts report here once they finish.</div>
        ) : (
          days.map((day, i) => {
            const open = dayOpenByDefault(i) !== flipped.includes(day.date);
            return (
              <div key={day.date}>
                <button
                  type="button"
                  class="bean-skills-list-label bean-skills-list-label--toggle bean-notes-group"
                  aria-expanded={open}
                  onClick={() => toggleDay(day.date)}
                >
                  <span class="bean-notes-group-caret">{open ? "▾" : "▸"}</span>
                  {dayLabel(day.date, now)}
                  <span class="bean-notes-group-count">{day.runCount}</span>
                </button>
                {open ? day.buckets.map(bucketRow) : null}
              </div>
            );
          })
        )}
        <span class="bean-skills-spacer" />
        {bucket ? (
          <div class="bean-dash-health">
            <div class="bean-field-label">ROUTINE HEALTH</div>
            <div class="bean-dash-health-bars">
              {health.map((h) => (
                <span key={h.startedAt} class={`bean-dash-health-bar bean-dash-health-bar--${h.status}`} />
              ))}
            </div>
            <div class="bean-dash-health-text">
              {plural(health.length, "run")}, {health.filter((h) => h.status === "failed").length} failed
              {health.some((h) => h.status === "needs-attention") ? `, ${health.filter((h) => h.status === "needs-attention").length} need attention` : ""}
              {" · "}{nextRunText(routine, routine ? states[routine.name] : undefined, zone, now, orphan)}
            </div>
            <button type="button" class="bean-dash-link" onClick={() => void window.bean.openComponent("routines")}>
              Open sprouts →
            </button>
          </div>
        ) : null}
      </div>

      <div class="bean-skills-detail">
        {deepNotice ? <div class="bean-dash-meta" role="status">{deepNotice}</div> : null}
        {signalsOpen ? (
          <SignalsView
            routines={routines} states={states} zone={zone} away={away} focus={signalFocus} onFocused={() => setSignalFocus(undefined)}
            refresh={refresh} openRun={openTarget}
          />
        ) : rememberedDay ? rememberedView(rememberedDay) : !bucket ? (
          <PanelEmptyState message={`Pick a day to read what ${beanName} did while you were away.`} />
        ) : (
          <>
            <div class="bean-dash-header">
              <span class="bean-dash-orb" />
              <div class="bean-dash-header-main">
                <h2 class="bean-dash-title">{dayLabel(bucket.date, now)} · {bucket.routine}</h2>
                <div class="bean-dash-header-sub">
                  {plural(bucket.runs.length, "run")}{" · "}
                  {callTotal > 0
                    ? <b class="bean-dash-accent">{callTotal} need{callTotal === 1 ? "s" : ""} your call</b>
                    : "nothing needs you"}
                  {" · "}{resolvedTotal} resolved without you
                </div>
              </div>
              <button
                type="button"
                class="bean-btn bean-btn--ghost"
                disabled={unreadHere === 0}
                onClick={markDayReviewed}
              >
                {unreadHere > 0 ? `Mark this day reviewed (${unreadHere})` : "Day reviewed"}
              </button>
            </div>

            <div class="bean-dash-spine">
              {isNewest
                ? spineRow("here", "now", "end", (
                    <div class="bean-dash-here">
                      <span class="bean-dash-here-text">YOU ARE HERE · {clock(now.toISOString())}</span>
                      <span class="bean-dash-here-line" />
                    </div>
                  ))
                : null}

              {runViews.map((view, i) => {
                const rows = runSection(view, i, needCursor);
                needCursor += view.needs.length;
                return rows;
              })}
            </div>

            <div class="bean-dash-footer">
              <span>{nextRunText(routine, routine ? states[routine.name] : undefined, zone, now, orphan)} — anything here stays until the history rolls over.</span>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
