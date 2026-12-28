import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import type { GroupHold, GroupHoldMutation, Proactivity, Routine, RoutineBrief, RoutineChatopsSink, RoutineSave, RoutineWatch, Skill, Project, SproutPauseRequest, SproutPauseResult, SproutRunOnceResult, TodoItem, WatchWindow } from "@bean/core";
import { watchWindowText } from "@bean/core/watch-window";
import { isFolderProblem } from "@bean/core/usage-sections";
import { sproutTriggerAction, type HomeDms } from "@bean/core/sprout-trigger";
import { PanelEmptyState } from "../../shared/PanelEmptyState.js";
import { ChipMenu } from "../../shared/ChipMenu.js";
import { ListFoldToggle, useListFold } from "../../shared/ListFold.js";
import { useCliAvailability } from "../../shared/cli-availability.js";
import { useCapabilities } from "../../shared/capabilities.js";
import { coreAwayText, useCoreRead, useOnAttached } from "../../shared/core-read.js";
import { useCoreStatus } from "../../shared/core-status.js";
import { stripIpcPrefix } from "../../shared/remote-refusal.js";
import { usePersonaName } from "../../shared/persona-name.js";
import type { RoutineStateView, RoutineBuildView, DestinationView } from "@bean/host";
import { canDesktopNotify, cleanChatSinks } from "./chat-sinks.js";
import { stepProblemsText } from "./step-ids.js";
import { BuildPane, DescribePane, ExampleChips, ReviewPane, buildElapsed, ipcErrorMessage } from "./RoutineBuilder.js";
import { ARCHIVED, NEEDS_FIXING, folderName, groupSections, sproutSections, uncheckedSections, withUnreadable, type SproutRow, type UnreadableFile } from "./sprout-sections.js";
import { groupLine, groupNames, holdFor, membersOf, PAUSE_FOR, pauseChange, pauseNotes, resumeChange, resumeNote } from "./group-text.js";
import { groupOf } from "@bean/core/standing";
import { readBoard } from "../../shared/board.js";
import { failureCount, needsReview, watchRowSub, watchStatusLine } from "./watch-status.js";
import { useNewShortcut } from "../../shared/new-shortcut.js";
import { pauseDayRange, pausedText, runOnceText, scheduleZone, wallClock } from "./core-zone.js";
import { cadenceText } from "./cadence.js";
import { NO_NOTIFY, RecipeTab, type TriggerKind } from "./RecipeTab.js";
import { HoldBanner, type HoldRefusal } from "./Coordination.js";
import { addRow, asTriggered, dependentsText, isOrphan, newEdge, NOTHING_STARTS, plainProblem, prefillWrite, rowFixes, startersOf, standingLine } from "./coordination-text.js";
import { asksOf, coordinationOf, describeCoordinationErrors } from "@bean/core/coordination-types";
import type { SproutsTarget, SproutTarget } from "../../../channels.js";
import { SignalsView } from "./SignalsView.js";
import { signalsBadge, usesSignals } from "./signals.js";
import { QueueTab } from "./QueueTab.js";
import { HistoryTab, statusText, type LandedRun } from "./HistoryTab.js";
import { findRun, runKey } from "./runs.js";
import { SettingsTab } from "./SettingsTab.js";

// Which sprouts have ended, and which of those are archived — a change means the definitions moved.
const endedKeyOf = (st: Record<string, RoutineStateView>): string =>
  Object.keys(st).filter((n) => st[n]?.ended).sort().map((n) => `${n}:${st[n]!.ended!.archived}`).join("\n");

type SproutTab = "recipe" | "queue" | "history" | "settings";
const TAB_LABEL: Record<SproutTab, string> = { recipe: "Recipe", queue: "Queue", history: "History", settings: "Settings" };

const emptyRoutine = (): Routine => ({
  name: "",
  enabled: true,
  cron: "0 8 * * *",
  steps: [{ kind: "chat", instruction: "" }],
  sinks: {},
});


export const BUILD_INTERRUPTED = "Build interrupted (core restarted)";


type DotKind = "running" | "failed" | "enabled" | "paused" | "demand" | "off" | "review";

// Enabled = green, running = glowing green, failed/missed = red, paused = grey — a paused watch
// never reads as healthy. An on-demand sprout (schedule, auto off) is in use, not off: it shows its
// run health like any other, and a hollow ring instead of green when idle (green = runs by itself).
// A dated pause (#1566), a paused group (#1671) or a hold on a signal (#1669) is half green: still on, but not running until its day.
export function dotKind(r: Routine, state: RoutineStateView | undefined): DotKind {
  if (needsReview(r, state)) return "review";
  if (!r.enabled && (r.watch || r.triggered || state?.ended)) return "off";
  if (r.watch && failureCount(state) > 0) return "failed"; // matches the row's "check failing"
  if (state?.running) return "running";
  const last = state?.history[0]?.status;
  // `missed` is a schedule's flag: an on-demand sprout keeps a stale one from before it went on demand.
  if ((r.enabled && state?.missed) || (last && last !== "ok")) return "failed"; // needs-attention reds too
  if (r.enabled && (state?.pausedUntil || state?.standing?.blocked?.length || state?.standing?.kind === "group")) return "paused"; // waiting, not failing
  return r.enabled ? "enabled" : "demand";
}

// The refusals a panel click can meet; the rest say their code (the host's detail wins when it has one).
const refusalText = (r: Extract<SproutPauseResult | SproutRunOnceResult, { status: "refused" }>): string =>
  r.detail ?? (r.reason === "standby" ? "another Bean process runs sprouts for this data directory"
    : r.reason === "unpaused" ? "it isn't paused" : `refused (${r.reason})`);


// A textarea that grows to fit its content (no manual resize handle) — so the description
// reads as flowing text in view mode and wraps/grows as you type in edit mode.
function AutoTextarea(props: { value: string; onValue: (v: string) => void; class?: string; placeholder?: string }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const fit = (): void => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  };
  useLayoutEffect(fit, [props.value]);
  // Refit when the width changes too (window resize, list fold) — wrapping changes the height.
  // Height-only callbacks are fit()'s own doing; skip them so it can't loop.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let width = el.clientWidth;
    const ro = new ResizeObserver(() => {
      if (el.clientWidth === width) return;
      width = el.clientWidth;
      fit();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return (
    <textarea
      ref={ref}
      rows={1}
      class={props.class}
      placeholder={props.placeholder}
      value={props.value}
      onInput={(e) => { props.onValue((e.target as HTMLTextAreaElement).value); fit(); }}
    />
  );
}

// Folded list sections by key (project path, "" = Scratch, NEEDS_FIXING) — a renderer view pref
// (pattern: NotesPanel). Absent or unreadable = everything open, except ARCHIVED, which is folded
// by default: its key in the list means *open*.
const FOLDED_SECTIONS_KEY = "bean.routines.foldedSections";
function loadFoldedSections(): string[] {
  try {
    const raw = JSON.parse(localStorage.getItem(FOLDED_SECTIONS_KEY) ?? "null") as unknown;
    if (Array.isArray(raw)) return raw.filter((v): v is string => typeof v === "string");
  } catch { /* fall through to the default */ }
  return [];
}

/** The rail's view (#1671): by project unless the owner picked By group. */
const RAIL_VIEW_KEY = "bean.routines.railView";
function loadByGroup(): boolean {
  try { return localStorage.getItem(RAIL_VIEW_KEY) === "group"; } catch { return false; }
}

// 1a "Routine as a recipe": list rail on the left, a recipe-style editor on the right —
// cadence reads as a sentence, the fan-out is a numbered timeline of delegate steps.
export function RoutinesPanel() {
  const beanName = usePersonaName(); // the main conversation's name (#1001)
  const [routines, setRoutines] = useState<Routine[]>([]);
  const [listFolded, toggleListFold] = useListFold("bean.routines.listFolded");
  const [states, setStatesRead] = useState<Record<string, RoutineStateView>>({});
  // When they were read: what a reconnecting panel's holds are "as of".
  const statesAt = useRef<Date | undefined>(undefined);
  const setStates = (st: Record<string, RoutineStateView>): void => { statesAt.current = new Date(); setStatesRead(st); };
  const [selected, setSelected] = useState<string | undefined>(undefined);
  // Nothing selected and not creating = the detail pane starts blank, not a create form.
  const [creating, setCreating] = useState(false);
  const [draft, setDraft] = useState<Routine>(emptyRoutine());
  const [query, setQuery] = useState("");
  const [error, setError] = useState("");
  const [customCron, setCustomCron] = useState(false);
  // The describe-it builder (2a) is what ＋ New routine opens; builds (2b) live in main.
  const [describing, setDescribing] = useState(false);
  const [drafting, setDrafting] = useState(false);
  const [briefSeed, setBriefSeed] = useState<RoutineBrief | undefined>(undefined);
  const [builds, setBuilds] = useState<RoutineBuildView[]>([]);
  const [selectedBuild, setSelectedBuild] = useState<string | undefined>(undefined);
  // Needs-review routines open on the review card (2c) unless "Open in editor" was picked.
  const [editorFor, setEditorFor] = useState<string | undefined>(undefined);
  const [checking, setChecking] = useState(false);
  const [notice, setNotice] = useState("");
  // Save button feedback, like Settings' Save: "Saving…" while in flight, "Saved ✓" until the next edit.
  const [saving, setSaving] = useState(false);
  const [cancellingRun, setCancellingRun] = useState(false);
  const [savedName, setSavedName] = useState<string | undefined>(undefined);
  // Catalogs that back the per-step skill / project / model pickers (same sources the
  // DelegateCard chips use).
  const [skills, setSkills] = useState<Skill[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  // Named chat destinations for the sink pickers (Settings → ChatOps owns naming them).
  const [chatDestinations, setChatDestinations] = useState<DestinationView[]>([]);
  // Settings' per-bot "DM me check-ins" (#1067); undefined = unknown, so the hint stays out.
  const [homeDms, setHomeDms] = useState<HomeDms | undefined>(undefined);
  const [proactivity, setProactivity] = useState<Proactivity>("medium");
  // A failed read keeps the last list: an empty one would flag every named sink "unknown".
  const reloadDestinations = (): Promise<void> => window.bean.destinationsList().then(setChatDestinations, () => {});
  const { clis, models } = useCliAvailability();
  const caps = useCapabilities();
  // Schedules run on the core's clock (#1536).
  const zone = scheduleZone(caps);
  // Only a local core raises a desktop notification here; a headless one (or an older remote that doesn't say) can't.
  const canNotify = canDesktopNotify(caps);
  // An op the core doesn't run (an older or remote core) offers no control for it (#1532).
  const can = (op: string): boolean => caps.support(op) !== "no";
  // A remote core that's away: open editors stay up, writes wait for it.
  const away = coreAwayText(useCoreStatus());
  // A write control works only while the core is here and runs its op (#1532).
  const canWrite = (op: string): boolean => !away && can(op);
  // Whether the core runs signals, holds and handoffs (#1669): only "yes" edits them or sends `force`.
  const board = caps.support("boardList");
  // Whether it pauses groups (#1671): only "yes" shows any control for it.
  const groupsOn = caps.support("groupHold");
  const [groupHolds, setGroupHolds] = useState<GroupHold[]>([]);
  const readHolds = async (): Promise<void> => {
    if (groupsOn !== "yes") return;
    try { setGroupHolds((await readBoard("groups")).items); } catch { /* the last ones stay; the next poll reads again */ }
  };
  const latestHolds = useRef(readHolds);
  latestHolds.current = readHolds;
  useEffect(() => { void latestHolds.current(); }, [groupsOn]);
  // The Signals view takes the editor's place; the open sprout and its unsaved edits stay behind it.
  const [signalsOpen, setSignalsOpen] = useState(false);
  const [signalFocus, setSignalFocus] = useState<{ signal: string } | undefined>(undefined);
  // Whether the core keeps any signal or handoff: the rail's Signals row stays away until there's something.
  const [boardUsed, setBoardUsed] = useState(false);
  const readBoardUsed = async (): Promise<void> => {
    if (board !== "yes" || boardUsed) return;
    try {
      const pages = await Promise.all((["signals", "events"] as const).map((section) => window.bean.boardList({ section, limit: 1 })));
      setBoardUsed(pages.some((p) => p.items.length > 0));
    } catch {
      setBoardUsed(true); // not known to be empty: the view says what failed
    }
  };
  const latestBoardUsed = useRef(readBoardUsed);
  latestBoardUsed.current = readBoardUsed;
  useEffect(() => { void latestBoardUsed.current(); }, [board]);
  const [groupBusy, setGroupBusy] = useState(false);
  const [groupError, setGroupError] = useState("");
  const [byGroup, setByGroup] = useState(loadByGroup);
  const [triggering, setTriggering] = useState(false);
  // The sprout whose Stop was clicked; "Stopping…" until its runs are gone.
  const [stopping, setStopping] = useState<string | undefined>(undefined);
  // The todo queue for a todo-driven routine — only loaded when there's a saved routine
  // selected and it's todo-driven; empty otherwise (mirrors refreshTodos()'s own guard).
  // Tagged with the sprout they were read for: only the selected one's queue shows or acts (#1532).
  const [todoList, setTodoList] = useState<{ name?: string; items: TodoItem[] }>({ items: [] });
  const [newTodo, setNewTodo] = useState("");
  // Inline edit is pending-items-only; editingId gates which row (if any) shows the input
  // in place of its static text.
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editText, setEditText] = useState("");
  // Drag-to-reorder for pending todos — same interaction as the steps list's ⠿ handle
  // (separate state since the two lists reorder independently).
  const [todoDragId, setTodoDragId] = useState<string | null>(null);
  const [todoOverId, setTodoOverId] = useState<string | null>(null);
  const [foldedSections, setFoldedSections] = useState<string[]>(loadFoldedSections);
  // "Pick projects…" on a Needs fixing row: once that sprout's editor is up, scroll to Listed under.
  const [pickFor, setPickFor] = useState<string | undefined>(undefined);
  // Restore on an ended sprout: once its editor is up, the draft turns back on with no end date.
  const [restoreFor, setRestoreFor] = useState<string | undefined>(undefined);
  // A deep link (#1669): the sprout and tab to open, and a refused signal write to offer in its draft.
  const [deepLink, setDeepLink] = useState<SproutsTarget | undefined>(undefined);
  const [prefillFor, setPrefillFor] = useState<SproutTarget | undefined>(undefined);
  /** The run a link landed on, for the History tab; and how often a link's run wasn't in the history yet. */
  const [landedRun, setLandedRun] = useState<LandedRun | undefined>(undefined);
  const runMisses = useRef(0);
  /** The declared signal (row) whose lifetime gets the cursor once Settings shows it. */
  const [focusTtl, setFocusTtl] = useState<number | undefined>(undefined);
  // "Choose a sprout…": the source being opened, to add a handoff to `target` in its draft…
  const [linkFor, setLinkFor] = useState<{ source: string; target: string } | undefined>(undefined);
  // …and to show it with Report open.
  const [reportFor, setReportFor] = useState<string | undefined>(undefined);
  /** A run by hand that the selected sprout's guards refused. */
  const [refusal, setRefusal] = useState<HoldRefusal | undefined>(undefined);
  // What a trigger switch took out of the draft, by trigger: switching back before Save restores it.
  const triggerStash = useRef<Partial<Record<TriggerKind, Partial<Routine>>>>({});
  // A failed list read: said in the rail with Retry, the last lists kept (never a fake empty one).
  const [listError, setListError] = useState("");
  const [listLoaded, setListLoaded] = useState(false);
  // Each chat sink row's identity (#1532): carried onto its edited copy, so a picker's naming state
  // stays with its sink when a row above it is removed — never with the array index.
  const sinkIds = useRef(new WeakMap<RoutineChatopsSink, number>());
  const nextSinkId = useRef(0);
  const sinkId = (c: RoutineChatopsSink): number => {
    let id = sinkIds.current.get(c);
    if (id === undefined) { id = ++nextSinkId.current; sinkIds.current.set(c, id); }
    return id;
  };
  const sameSink = (from: RoutineChatopsSink, to: RoutineChatopsSink): RoutineChatopsSink => {
    sinkIds.current.set(to, sinkId(from));
    return to;
  };
  const [todosError, setTodosError] = useState("");
  // The editor's tab (Recipe · Queue · History · Settings); back to Recipe on every other sprout.
  const [tab, setTab] = useState<SproutTab>("recipe");

  const endedKey = useRef("");
  /** Resolves with the builds it read; undefined when the read failed. */
  const refresh = async (): Promise<RoutineBuildView[] | undefined> => {
    try {
      const [list, st, bs] = await Promise.all([window.bean.routinesList(), window.bean.routinesState(), window.bean.routinesBuilds(), latestHolds.current()]);
      setRoutines(list);
      endedKey.current = endedKeyOf(st);
      setStates(st);
      setBuilds(bs);
      setListError("");
      setListLoaded(true);
      return bs;
    } catch (e) {
      setListError(stripIpcPrefix(e));
      return undefined;
    }
  };

  const todosSupported = can("todosList");
  const refreshTodos = async (): Promise<void> => {
    if (!(selected && draft.todoDriven && todosSupported)) { setTodoList({ items: [] }); setTodosError(""); return; }
    try {
      const items = await window.bean.todosList(selected);
      setTodoList({ name: selected, items });
      setTodosError("");
    } catch (e) {
      // Another sprout's rows never stand in for this one's; this one's last read stays through a missed poll.
      setTodoList((prev) => (prev.name === selected ? prev : { items: [] }));
      setTodosError(stripIpcPrefix(e));
    }
  };

  // Skills and projects back Needs fixing: until both answer, no sprout is judged against them.
  const catalog = useCoreRead("listProjects", () => Promise.all([window.bean.listSkills(), window.bean.listProjects()]));
  const catalogValue = catalog.state === "ready" ? catalog.value : undefined;
  useEffect(() => {
    if (catalogValue) { setSkills(catalogValue[0]); setProjects(catalogValue[1]); }
  }, [catalogValue]);

  useEffect(() => { void refresh(); void reloadDestinations(); }, []);
  useOnAttached(() => { void refresh(); void reloadDestinations(); void refreshTodos(); });
  useEffect(() => {
    // Re-read on focus: a skill switched off in the Skills window must show here before a resume.
    const load = (): void => {
      // Also re-read on focus: a dial or bot set up meanwhile shows here straight away.
      void window.bean.getConfig().then((c) => setProactivity(c.proactivity ?? "medium"), () => {});
      // Check-ins reach every reachable owner DM (#1184); unknown (an older core without the op) = no line.
      void window.bean.routinesSinkRecipients()
        .then((r) => setHomeDms({ discord: (r.discord ?? 0) > 0, teams: (r.teams ?? 0) > 0 }), () => {});
    };
    const onFocus = (): void => { catalog.reload(); load(); }; // the catalog's first read is its own
    load();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);
  useEffect(() => {
    // Piggyback on the same 5s poll so "running now" chips update live while a todo-driven
    // routine is open.
    const t = setInterval(() => {
      void latestBoardUsed.current();
      if (signalsOpen) { void refresh(); return; } // its connections come from every sprout's definition
      void window.bean.routinesState().then((st) => {
        setStates(st);
        // A sprout that ended (or came back) since the last read: re-read the definitions too, so an
        // open editor isn't holding the pre-ending copy (Save would send its old `enabled`/`until`).
        const key = endedKeyOf(st);
        if (key !== endedKey.current) { endedKey.current = key; void refresh(); }
      }, () => {}); // a missed poll: the next one (or the reattach) reads again
      void latestHolds.current();
      if (todosSupported) void refreshTodos();
    }, 5000);
    return () => clearInterval(t);
  }, [selected, draft.todoDriven, todosSupported, signalsOpen]);
  // A Stop's "Stopping…" ends once that sprout has no live runs left.
  useEffect(() => {
    if (stopping && !states[stopping]?.runningCount) setStopping(undefined);
  }, [states, stopping]);
  // Builds tick faster while one runs; when one finishes its routine appears (needs review).
  const anyBuilding = builds.some((b) => b.status === "building");
  useEffect(() => {
    if (!anyBuilding) return;
    const t = setInterval(() => {
      void window.bean.routinesBuilds().then((bs) => {
        // A changed list re-reads the routines with it: a finished build's routine must land in the same
        // render its build leaves, or it would read as interrupted.
        if (bs.length !== builds.length || bs.some((b, i) => b.status !== builds[i]?.status)) void refresh();
        else setBuilds(bs);
      }, () => {});
    }, 1500);
    return () => clearInterval(t);
  }, [anyBuilding, builds]);
  // A selected build that finished successfully becomes its (needs-review) routine. One that was
  // building and vanished with no routine was lost with the core (builds live in its memory).
  const cancelling = useRef<string | undefined>(undefined);
  const [interrupted, setInterrupted] = useState<string | undefined>(undefined);
  const wasBuilding = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!selectedBuild) { wasBuilding.current = undefined; return; }
    const b = builds.find((x) => x.name === selectedBuild);
    if (b) { wasBuilding.current = b.status === "building" ? b.name : undefined; return; }
    if (routines.some((r) => r.name === selectedBuild)) {
      setSelected(selectedBuild);
      setSelectedBuild(undefined);
    } else if (wasBuilding.current === selectedBuild && cancelling.current !== selectedBuild) {
      setInterrupted(selectedBuild);
      setSelectedBuild(undefined);
    }
  }, [builds, routines, selectedBuild]);
  // Keyed on the selected routine's saved content, not the list's identity: a refresh for some
  // other routine (a build finishing) must not wipe unsaved edits here.
  const savedJson = JSON.stringify(routines.find((r) => r.name === selected) ?? null);
  // The draft's baseline: the copy it was loaded from, or what this panel itself just saved — so the
  // refresh after an own save takes the saved copy whole, while edits made since still count.
  const loaded = useRef<{ name?: string; json: string }>({ json: "" });
  const markSaved = (d: Routine): void => { loaded.current = { name: d.name, json: JSON.stringify(d) }; };
  useEffect(() => {
    if (!selected) return;
    const saved = routines.find((r) => r.name === selected);
    const prev = loaded.current;
    loaded.current = { name: selected, json: savedJson };
    // Unsaved edits when the core moves this sprout (an ending, a flip elsewhere): keep them and
    // take only its switch and end, so Save can't send the pre-ending ones.
    if (saved && prev.name === selected && JSON.stringify(draft) !== prev.json) {
      const { until: _until, ...rest } = draft;
      setDraft({ ...rest, ...(saved.until !== undefined ? { until: saved.until } : {}), enabled: saved.enabled });
      return;
    }
    triggerStash.current = {};
    setDraft(saved ?? emptyRoutine());
    setError("");
    setNotice("");
    setCustomCron(false);
  }, [selected, savedJson]);
  // Pick projects… and Restore come from the rail to edit Listed under / Ends, which live in Settings.
  useEffect(() => { setTab(selected && (pickFor === selected || restoreFor === selected) ? "settings" : (selected && prefillFor?.routine === selected && prefillFor.tab) || "recipe"); }, [selected, creating]);
  // "Saved ✓" stays ~2 s, then the clean save bar goes away.
  useEffect(() => {
    if (savedName === undefined) return;
    const t = setTimeout(() => setSavedName(undefined), 2000);
    return () => clearTimeout(t);
  }, [savedName]);
  // After the reset just above, so the restored draft wins. Saving it re-enables through the host's
  // restore path (a watch re-seeds from now, a schedule restarts from now).
  useEffect(() => {
    if (!restoreFor || restoreFor !== selected) return;
    setRestoreFor(undefined);
    const saved = routines.find((r) => r.name === selected);
    if (!saved) return;
    // From this sprout's own editor: keep its unsaved edits. From another row: its saved copy.
    const { until: _until, ...rest } = draft.name === selected ? draft : saved;
    setDraft({ ...rest, enabled: true });
  }, [restoreFor, selected, savedJson]);
  // A deep link's target, and "Choose a sprout…"'s source: like Restore, after the reset above, and only
  // ever in the draft — an open editor keeps its unsaved edits.
  useEffect(() => {
    const saved = routines.find((r) => r.name === selected);
    if (!saved) return;
    if (linkFor && linkFor.source === selected) {
      setLinkFor(undefined);
      setDraft(addRow(saved, "then", newEdge(saved, linkFor.target)));
    }
    if (!prefillFor || prefillFor.routine !== selected) return;
    if (!prefillFor.prefillWrite || board === "no") { setPrefillFor(undefined); return; }
    if (board !== "yes") return; // until the core says whether it runs signals
    setPrefillFor(undefined);
    const { draft: next, row } = prefillWrite(draft.name === selected ? draft : saved, prefillFor.prefillWrite);
    setDraft(next);
    setFocusTtl(row);
  }, [linkFor, prefillFor, selected, savedJson, board]);
  // Report opened with its editor: once is enough.
  useEffect(() => { if (reportFor !== undefined && reportFor === selected && draft.name === selected) setReportFor(undefined); }, [reportFor, selected, draft.name]);
  useEffect(() => {
    // Read first: the target may be newer than this window's list.
    const open = (t: SproutsTarget): void => { void refresh().finally(() => { runMisses.current = 0; setDeepLink(t); }); };
    window.bean.onSproutsTarget(open);
    void window.bean.getPendingSproutsTarget().then((t) => { if (t) open(t); }, () => {});
  }, []);
  // The owner went elsewhere: a run still being waited for doesn't pull them back.
  useEffect(() => { setDeepLink((t) => (t && "run" in t ? undefined : t)); }, [selected, selectedBuild, creating, describing, signalsOpen]);
  useEffect(() => {
    if (!deepLink) return;
    if ("view" in deepLink) {
      setDeepLink(undefined);
      if (openSignals()) setSignalFocus(deepLink.signal !== undefined ? { signal: deepLink.signal } : undefined);
      return;
    }
    if (!listLoaded) return;
    if ("run" in deepLink) {
      const hit = findRun(states, deepLink.run);
      // A bubble finishes before the scheduler writes the record: give it two more polls.
      if (!hit && ++runMisses.current < 3) return;
      setDeepLink(undefined);
      if (!hit) { setError("That run isn't in the history anymore."); return; }
      if (!leaveDraft(hit.routine)) return;
      select(hit.routine);
      setEditorFor(hit.routine);
      setTab("history");
      setPrefillFor({ routine: hit.routine, tab: "history" });
      setLandedRun({ key: runKey(hit.run), ...(deepLink.noWork ? { noWork: true } : {}) });
      return;
    }
    setDeepLink(undefined);
    const { routine: name } = deepLink;
    if (!leaveDraft(name)) return;
    if (!routines.some((r) => r.name === name)) { setError(`There's no sprout named "${name}".`); return; }
    const to = deepLink.tab ?? (deepLink.prefillWrite ? "settings" : "recipe");
    select(name);
    setEditorFor(name);
    setTab(to);
    setPrefillFor({ ...deepLink, tab: to });
  }, [deepLink, listLoaded, states]);
  useEffect(() => { void refreshTodos(); }, [selected, draft.todoDriven, todosSupported]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = q
      ? routines.filter((r) => r.name.toLowerCase().includes(q) || (r.description ?? "").toLowerCase().includes(q) || (groupOf(r) ?? "").toLowerCase().includes(q))
      : routines;
    // Automatic first, then on demand, paused watches (and after-another-sprout ones) sink to the bottom (dimmed); original order otherwise.
    const rank = (r: Routine): number => (r.enabled ? 0 : r.watch || r.triggered ? 2 : 1);
    return [...list].sort((a, b) => rank(a) - rank(b));
  }, [routines, query]);
  // `listSkills` omits hidden skills, so a step naming one reads as missing here (as in the steps editor).
  // Archived is the core's call (core time), so a remote shell lists exactly what the core does.
  const archivedKey = Object.keys(states).filter((n) => states[n]?.ended?.archived).sort().join("\n");
  const disabledSkills = useMemo(() => new Set(skills.filter((s) => s.enabled === false).map((s) => s.name)), [skills]);
  // Sink problems are the core's call too (#1221): it knows the owners and DM destinations.
  // …plus a desktop notification a headless core can't raise (#1536): listed so it can be unchecked.
  const brokenSinksKey = [...new Set([
    ...Object.keys(states).filter((n) => states[n]?.sinkProblems?.length),
    ...(canNotify ? [] : routines.filter((r) => r.sinks.notify).map((r) => r.name)),
  ])].sort().join("\n");
  // Broken wiring is the core's call alone, so it shows whether or not the catalogs could be read.
  const brokenWiringKey = Object.keys(states).filter((n) => states[n]?.coordinationProblems?.some((p) => p.severity === "error")).sort().join("\n");
  const unreadableJson = JSON.stringify(Object.values(states).flatMap((s) => (s.unreadable ? [s.unreadable] : [])));
  const catalogReady = catalogValue !== undefined;
  const sections = useMemo(
    () => {
      const archived = new Set(archivedKey ? archivedKey.split("\n") : []);
      const wiring = brokenWiringKey ? brokenWiringKey.split("\n") : [];
      const q = query.trim().toLowerCase();
      const files = (JSON.parse(unreadableJson) as UnreadableFile[]).filter((f) => f.file.toLowerCase().includes(q));
      if (!catalogReady) return withUnreadable(uncheckedSections(filtered, archived, new Set(wiring)), files);
      return withUnreadable(sproutSections(
        filtered, projects, new Set(skills.map((s) => s.name)), archived, disabledSkills,
        new Set([...(brokenSinksKey ? brokenSinksKey.split("\n") : []), ...wiring]),
      ), files);
    },
    [filtered, projects, skills, archivedKey, disabledSkills, brokenSinksKey, brokenWiringKey, unreadableJson, query, catalogReady],
  );
  // By group only while some sprout has one, and not on a core that can't pause them.
  const canGroup = groupsOn !== "no" && groupNames(routines).length > 0;
  const shownSections = useMemo(() => (canGroup && byGroup ? groupSections(sections, filtered) : sections), [sections, filtered, canGroup, byGroup]);
  const pickView = (group: boolean): void => {
    setByGroup(group);
    try { localStorage.setItem(RAIL_VIEW_KEY, group ? "group" : "project"); } catch { /* the view still holds this session */ }
  };
  const changeGroup = async (change: GroupHoldMutation): Promise<void> => {
    setGroupBusy(true);
    let failed: string | undefined;
    try {
      if ("conflict" in await window.bean.groupHold(change)) failed = "it changed since you looked — check it and try again";
    } catch (e) {
      failed = ipcErrorMessage(e) ?? "couldn't change it";
    }
    await refresh();
    setGroupError(failed ? `Couldn't ${change.action} ${change.group}: ${failed}` : "");
    setGroupBusy(false);
  };
  const setSectionFolded = (key: string, folded: boolean): void => {
    setFoldedSections((prev) => {
      if (prev.includes(key) === folded) return prev;
      const next = folded ? [...prev, key] : prev.filter((k) => k !== key);
      try { localStorage.setItem(FOLDED_SECTIONS_KEY, JSON.stringify(next)); } catch { /* private mode / quota: fold still works this session */ }
      return next;
    });
  };
  useEffect(() => {
    if (!pickFor || pickFor !== selected) return;
    setPickFor(undefined);
    document.querySelector(".bean-routines-listed")?.scrollIntoView({ block: "center" });
  }, [pickFor, selected]);

  const select = (name: string): void => {
    setSelected(name); setCreating(false); setDescribing(false); setSelectedBuild(undefined); setEditorFor(undefined); setError(""); setInterrupted(undefined); setSignalsOpen(false);
    setRefusal(undefined); setFocusTtl(undefined); setLandedRun(undefined);
  };
  // A sprout that went away leaves a blank draft behind (no name): nothing to lose.
  const unsaved = creating ? JSON.stringify(draft) !== JSON.stringify(emptyRoutine()) : selected !== undefined && draft.name === selected && JSON.stringify(draft) !== savedJson;
  /** Asks before going to `name` drops unsaved edits. Only for what the owner clicks to navigate: restore, pause and errors go through `select`. */
  const leaveDraft = (name: string): boolean =>
    name === selected || !unsaved || confirm(`Open "${name}"?\n\nYour unsaved changes to ${draft.name ? `"${draft.name}"` : "the new sprout"} will be lost.`);
  /** Whether it opened. A blank-form draft has no row to come back to, so it's asked about; a description waits behind the view. */
  const openSignals = (): boolean => {
    if (creating && !leaveDraft("Signals")) return false;
    setCreating(false); setSelectedBuild(undefined); setError(""); setInterrupted(undefined); setSignalsOpen(true); setSignalFocus(undefined);
    void refresh();
    return true;
  };
  const openSprout = (name: string): void => { if (leaveDraft(name)) select(name); };
  // Listed under lives in the editor, so a needs-review sprout skips its review card here.
  const pickProjects = (name: string): void => { if (!leaveDraft(name)) return; select(name); setEditorFor(name); setPickFor(name); setTab("settings"); };
  const restore = (name: string): void => { select(name); setEditorFor(name); setRestoreFor(name); setTab("settings"); };
  // Re-read the registry right before appending, so a project added elsewhere since this window
  // loaded isn't overwritten.
  const registerFolder = async (folder: string): Promise<void> => {
    if (!canWrite("saveProjects")) return;
    if (!confirm(`Register ${folder} as a project?\n\nChat members who can start runs will be able to start runs in this folder.`)) return;
    try {
      const fresh = await window.bean.listProjects();
      const next = fresh.some((p) => p.path === folder) ? fresh : [...fresh, { name: folderName(folder), path: folder }];
      if (next !== fresh) await window.bean.saveProjects(next);
      setProjects(next);
    } catch (e) {
      setError(ipcErrorMessage(e) ?? "couldn't register the folder");
    }
  };
  const selectBuild = (name: string): void => {
    setSelectedBuild(name); setSelected(undefined); setCreating(false); setDescribing(false); setError(""); setInterrupted(undefined); setSignalsOpen(false);
  };
  const startNew = (): void => {
    setSelected(undefined); setSelectedBuild(undefined); setCreating(false); setBriefSeed(undefined); setDescribing(true); setError(""); setInterrupted(undefined); setSignalsOpen(false);
  };
  useNewShortcut(startNew);
  const startBlank = (): void => {
    setDescribing(false); setSelected(undefined); setCreating(true); triggerStash.current = {}; setDraft(emptyRoutine()); setError("");
  };
  const openDraftInEditor = (routine: Routine): void => {
    setDescribing(false); setSelected(undefined); setCreating(true); triggerStash.current = {}; setDraft(routine); setError("");
  };
  const startBuild = async (brief: RoutineBrief): Promise<void> => {
    await window.bean.routinesBuild(brief);
    setBriefSeed(undefined);
    setDescribing(false);
    await refresh();
    selectBuild(brief.name);
  };

  /** `force` = past its guards, once: only offered when the core runs them. */
  const checkNow = async (force = false): Promise<void> => {
    if (!selected) return;
    setChecking(true);
    try {
      const r = await (force && board === "yes" ? window.bean.routinesCheckNow(selected, true) : window.bean.routinesCheckNow(selected));
      setNotice(r.error ? "" : r.blocked && states[selected]?.standing?.kind === "group" ? "Its group is paused, so it wasn't checked" : r.blocked ? "Checked — it's on hold, so nothing new was started" : `Last manual check: ${r.newItems > 0 ? `${r.newItems} new` : "nothing new"}`);
      if (r.error && !r.error.includes("fail")) setError(r.error);
      await refresh();
    } catch (e) {
      setError(stripIpcPrefix(e));
    } finally {
      setChecking(false);
    }
  };

  // maxParallel only means something on a todo-driven sprout — it goes when todo-driven does.
  const dropParallel = ({ maxParallel: _mp, ...rest }: Routine): Routine => rest;

  // Trigger: Schedule XOR Watch XOR After another sprout (one of cron / watch / triggered in the saved
  // JSON). What a switch takes out waits in the stash, so switching back before Save loses nothing.
  const setTrigger = (kind: TriggerKind): void => {
    const from: TriggerKind = draft.triggered ? "after" : draft.watch ? "watch" : "schedule";
    if (kind === from) return;
    const { cron, watch, schedulePending, todoDriven, maxParallel } = draft;
    triggerStash.current[from] = { cron, watch, schedulePending, todoDriven, maxParallel, steps: draft.steps };
    const back = triggerStash.current[kind];
    const blank: Routine["steps"] = [{ kind: "chat", instruction: "" }];
    // Back to a notify-only watch: the blank step added on the way out goes, unless it was filled in.
    const notifyOnly = kind === "watch" && back?.steps?.length === 0 && JSON.stringify(draft.steps) === JSON.stringify(blank);
    const steps = notifyOnly ? [] : draft.steps.length > 0 || kind === "watch" ? draft.steps : blank;
    // Set to undefined, not left out: the key order stays, so a round trip reads as unchanged.
    const base: Routine = { ...draft, cron: undefined, watch: undefined, triggered: undefined, schedulePending: undefined, steps };
    if (kind === "watch") {
      const drains = steps.length > 0;
      setDraft({ ...base, watch: back?.watch ?? { kind: "command", command: "", everyMinutes: 15 }, todoDriven: drains ? true : undefined, maxParallel: drains ? maxParallel ?? back?.maxParallel : undefined });
    } else {
      const own = back ? { todoDriven: back.todoDriven, maxParallel: back.maxParallel } : {};
      setDraft({ ...base, ...own, ...(kind === "after" ? { triggered: true as const } : { cron: back?.cron ?? "0 8 * * *", schedulePending: back?.schedulePending }) });
    }
  };
  const setWatch = (watch: RoutineWatch): void => setDraft({ ...draft, watch });
  const setWatchKind = (kind: RoutineWatch["kind"]): void => {
    const every = draft.watch?.everyMinutes;
    const window = draft.watch?.window;
    const keep = { ...(every ? { everyMinutes: every } : {}), ...(window ? { window } : {}) };
    setWatch(kind === "feed" ? { kind: "feed", url: "", ...keep } : { kind: "command", command: "", ...keep });
  };
  // "Any time" drops the field entirely — never save an empty window.
  const setWatchWindow = (window: WatchWindow | undefined): void => {
    const { window: _old, ...rest } = draft.watch!;
    setWatch(window ? { ...rest, window } : rest);
  };
  // Watch type: notify-only (no steps) or run the steps on each item (todo-driven). Local only —
  // switching to steps needs an instruction before it can validate, so it saves with the rest.
  const setWatchNotifyOnly = (notifyOnly: boolean): void =>
    setDraft(notifyOnly
      ? { ...dropParallel(draft), steps: [], todoDriven: undefined, finalStepDigest: undefined, asks: undefined }
      : { ...draft, steps: draft.steps.length > 0 ? draft.steps : [{ kind: "chat", instruction: "" }], todoDriven: true });

  // The editor holds a Restore (an ended sprout's draft switched back on) until Save sprout.
  const restoring = Boolean(selected && states[selected]?.ended && draft.enabled);

  /** What a save of `r` sends. A core keeps `asks` when it's missing, so clearing a saved one says so. */
  const toSave = (r: Routine): RoutineSave => ({
    ...r, sinks: cleanChatSinks(r.sinks),
    ...(r.asks === undefined && routines.some((x) => x.name === r.name && x.asks !== undefined) ? { asks: null } : {}),
  });

  const toggleEnabled = async (r: Routine): Promise<void> => {
    try {
      await window.bean.routinesSave({ ...r, enabled: !r.enabled });
    } catch (e) {
      // An ended sprout refuses a bare flip — it needs a later end date (Restore).
      select(r.name);
      setError(ipcErrorMessage(e) ?? "couldn't change it");
    }
    await refresh();
  };

  /** Runs a state change that answers why it was refused, then re-reads; a refusal shows like the toggle's error. */
  const changeState = async (name: string, verb: string, call: () => Promise<string | undefined>): Promise<void> => {
    let failed: string | undefined;
    try {
      failed = await call();
    } catch (e) {
      failed = ipcErrorMessage(e) ?? "couldn't change it";
    }
    // Selecting a sprout resets its editor's error, so the error lands after the re-read.
    if (failed) select(name);
    await refresh();
    if (failed) setError(`Couldn't ${verb} it: ${failed}`);
  };
  // A dated pause / skip / resume (#1566).
  const pause = (name: string, req: SproutPauseRequest): Promise<void> =>
    changeState(name, "resume" in req ? "resume" : "pause", async () => {
      const r = await window.bean.routinesPause(name, req);
      return r.status === "refused" ? refusalText(r) : undefined;
    });
  // Cancels the pending one-time run (#1761) the owner sees: another time pending by now stays, and is named.
  const cancelRunOnce = async (r: Routine, at: string): Promise<void> => {
    setCancellingRun(true);
    await changeState(r.name, "cancel", async () => {
      const res = await window.bean.routinesRunOnce(r.name, { cancel: at });
      if (res.status !== "refused") return undefined;
      if (res.reason !== "changed") return refusalText(res);
      const next = (await window.bean.routinesState())[r.name]?.runOnce;
      return next ? `its time changed. ${runOnceText(next.at, r.enabled, new Date(), zone)}` : "it already started or was cancelled";
    });
    setCancellingRun(false);
  };
  // Only a scheduled sprout that's on has runs to pause; watch, on-demand and ended ones don't.
  const canPause = (r: Routine): boolean =>
    r.enabled && Boolean(r.cron) && !r.watch && !r.schedulePending && !states[r.name]?.ended && can("routinesPause");
  // The header's Pause ▾ / Resume ▾ menu (A3): the same pause() calls as the row's select; while a pause
  // is in force it leads with Resume now. Only when the sprout can pause or a pause is in force.
  const headPauseMenu = (r: Routine) => {
    const paused = r.enabled ? states[r.name]?.pausedUntil : undefined;
    const pausable = canPause(r);
    if (!pausable && !(paused && can("routinesPause"))) return null;
    const range = pauseDayRange(new Date(), zone.timeZone);
    return (
      <ChipMenu chipLabel={paused ? "Resume" : "Pause"} chipClass="bean-btn bean-btn--ghost bean-routines-pause-btn" disabled={!canWrite("routinesPause")} menuWidth={260}>
        {(close) => (
          <div class="bean-chip-menu-list bean-routines-pause-menu" aria-label={`${paused ? "Resume" : "Pause"} ${r.name}`}>
            {paused ? (
              <button type="button" class="bean-chip-menu-row" onClick={() => { close(); void pause(r.name, { resume: true }); }}>Resume now</button>
            ) : null}
            {pausable ? (
              <>
                <button type="button" class="bean-chip-menu-row" onClick={() => { close(); void pause(r.name, { skipNext: true }); }}>Skip next run</button>
                <button type="button" class="bean-chip-menu-row" onClick={() => { close(); void pause(r.name, { resumeOn: range.min }); }}>Until tomorrow</button>
                <button type="button" class="bean-chip-menu-row" onClick={() => {
                  const day = document.querySelector<HTMLInputElement>(".bean-routines-pause-day");
                  day?.focus();
                  try { day?.showPicker(); } catch { /* not every engine lets a click open it */ }
                }}>
                  Until a day…
                  <span class="bean-chip-menu-caption">Pick when it starts again</span>
                </button>
                <input
                  type="date"
                  class="bean-input bean-input--boxed bean-routines-pause-day"
                  aria-label={`Resume ${r.name} on`}
                  min={range.min}
                  max={range.max}
                  onChange={(e) => { const v = (e.target as HTMLInputElement).value; if (v) { close(); void pause(r.name, { resumeOn: v }); } }}
                />
              </>
            ) : null}
          </div>
        )}
      </ChipMenu>
    );
  };
  // A pause still in force (the host reports only those): the rail's meta line says so.
  const rowPausedUntil = (r: Routine): string | undefined => (r.enabled ? states[r.name]?.pausedUntil : undefined);

  // The detail header's toggle mirrors the list-row pill, but for an existing routine it must
  // persist right away too — otherwise the next poll's refresh() overwrites the local draft
  // with the still-disabled saved copy and the flip silently reverts.
  const toggleDraftEnabled = async (): Promise<void> => {
    // Switching off a Restore in progress just drops it: the saved sprout is still ended.
    const saved = routines.find((r) => r.name === selected);
    if (saved && restoring) { setDraft(saved); return; }
    const next = { ...draft, enabled: !draft.enabled };
    // Broken wiring refuses a save except a plain switch-off of the saved copy: send that, and keep the edits here.
    // So does a check handoff on a core that doesn't know them.
    const refused = saved && (describeCoordinationErrors(saved).length > 0 || asksOf(saved).error !== undefined || (caps.handoffCheck === "no" && coordinationOf(saved).then.some((e) => e.action === "check")));
    if (saved && draft.enabled && refused) {
      setDraft(next);
      try {
        await window.bean.routinesSave({ ...saved, enabled: false });
      } catch (e) {
        setDraft(draft);
        setError(ipcErrorMessage(e) ?? "couldn't change it");
      }
      await refresh();
      return;
    }
    setDraft(next);
    if (selected) {
      try {
        await window.bean.routinesSave(toSave(next));
        markSaved(next);
      } catch (e) {
        setDraft(draft);
        setError(ipcErrorMessage(e) ?? "couldn't change it");
      }
      await refresh();
    }
  };

  // Same reasoning as toggleDraftEnabled just above: for an already-saved routine, flipping
  // TYPE must persist right away. The Queue section (and its add/edit/reorder calls) is gated
  // on the local draft's todoDriven, but the backend validates todo actions against the
  // on-disk routine — so without this, the queue appears to work but every action against it
  // fails silently until "Save routine" is clicked.
  const setTodoDriven = async (on: boolean): Promise<void> => {
    const next = on ? { ...draft, todoDriven: true } : { ...dropParallel(draft), todoDriven: undefined };
    setDraft(next);
    // A Restore in progress saves with Save sprout, not here (that would turn it back on early).
    if (selected && !restoring) {
      try {
        await window.bean.routinesSave(toSave(next));
        markSaved(next);
        await refresh();
      } catch (e) {
        setError(ipcErrorMessage(e) ?? "couldn't save the type change");
      }
    }
  };

  /** Whether it was saved. */
  const save = async (): Promise<boolean> => {
    setSaving(true);
    setSavedName(undefined);
    try {
      // A save replaces the file of that name (file names ignore case): a new sprout never takes an existing one's.
      if (!selected) {
        const files = (JSON.parse(unreadableJson) as UnreadableFile[]).map((f) => f.file.replace(/\.json$/, ""));
        const taken = [...(await window.bean.routinesList()).map((r) => r.name), ...files].find((n) => n.toLowerCase() === draft.name.toLowerCase());
        if (taken !== undefined) throw new Error(`a sprout named "${taken}" already exists — pick another name`);
      }
      await window.bean.routinesSave(toSave(draft));
      markSaved(draft);
      setError("");
      await refresh();
      setSelected(draft.name);
      setCreating(false);
      setSavedName(draft.name);
      setRefusal(undefined);
      return true;
    } catch (e) {
      const problem = ipcErrorMessage(e);
      setError(problem ? plainProblem(problem, draft.steps) : "save failed — check name, cadence, and steps");
      return false;
    } finally {
      setSaving(false);
    }
  };

  const runNow = async (force = false): Promise<void> => {
    if (!selected) return;
    setTriggering(true);
    try {
      const admitted = await (force && board === "yes" ? window.bean.routinesRunNow(selected, true) : window.bean.routinesRunNow(selected));
      setRefusal(!admitted.started && admitted.blocked ? { name: selected, ...admitted.blocked } : undefined);
      setError(admitted.started || admitted.blocked ? "" : admitted.reason || "couldn't start run");
      await refresh();
    } catch (e) {
      setError(stripIpcPrefix(e));
    } finally {
      // The scheduler's isRunning() flag is set synchronously on start, so by the time refresh()
      // resolves the polled state already reflects it — safe to drop the optimistic flag here
      // and let selectedState.running (polled every 5s) own the button until the run finishes.
      setTriggering(false);
    }
  };

  const stopRuns = async (): Promise<void> => {
    if (!selected) return;
    setStopping(selected);
    try {
      await window.bean.routineStop(selected);
    } catch (e) {
      setStopping(undefined); // a refused Stop: the button comes back, never stuck on "Stopping…"
      setError(stripIpcPrefix(e));
    }
    await refresh();
  };

  const remove = async (): Promise<void> => {
    if (!selected || !canWrite("routinesDelete")) return;
    if (!confirm(`${needsReview(draft, states[selected]) ? "Discard" : "Delete"} sprout "${selected}"?${dependentsText(selected, routines)}`)) return;
    try {
      await window.bean.routinesDelete(selected);
    } catch (e) {
      setError(stripIpcPrefix(e));
      return;
    }
    setSelected(undefined);
    await refresh();
  };

  /** Drops the cron run that waits on a signal. */
  const dropHeld = async (slotAt: string): Promise<void> => {
    if (!selected) return;
    try {
      setNotice(await window.bean.routinesDropHeld(selected, slotAt) ? "Dropped — it runs at its next time" : "That run isn't waiting any more");
    } catch (e) {
      setError(stripIpcPrefix(e));
    }
    await refresh();
  };
  /** "Choose a sprout…" on one nothing starts: saves it, then opens the source's Report with the handoff drafted. */
  const linkFrom = async (source: string): Promise<void> => {
    const target = draft.name;
    if ((!selected || JSON.stringify(draft) !== savedJson) && !(await save())) return;
    select(source);
    setEditorFor(source);
    setLinkFor({ source, target });
    setReportFor(source);
  };
  /** An off handoff target, fixed from Report: turned on, or made to start only after others. */
  const fixTarget = async (name: string, fix: "on" | "switch"): Promise<void> => {
    const r = routines.find((x) => x.name === name);
    if (!r) return;
    if (fix === "switch" && !confirm(`Switch "${name}" to After another sprout?\n\nIt turns on and only starts when another sprout hands off to it. Its ${r.watch ? "watch" : "schedule"} is removed.`)) return;
    try {
      // The save sends the whole definition: never an old copy over a change made elsewhere.
      const now = (await window.bean.routinesList()).find((x) => x.name === name);
      if (JSON.stringify(now) !== JSON.stringify(r)) throw new Error(`"${name}" was changed elsewhere, so nothing was saved — check it and try again`);
      await window.bean.routinesSave(fix === "on" ? { ...r, enabled: true } : asTriggered(r));
    } catch (e) {
      setError(ipcErrorMessage(e) ?? "couldn't change it");
    }
    await refresh();
  };

  // The rail's extra line: a hold, or a sprout nothing starts. A core that's away can't say it's still so.
  const asOf = away && statesAt.current ? wallClock(statesAt.current).hhmm : undefined;
  const rowStanding = (r: Routine): string | undefined => {
    const line = standingLine(r, states[r.name], isOrphan(r, routines), zone);
    return line && asOf ? `${line} · as of ${asOf}` : line;
  };

  const routineRow = (sectionKey: string, { routine: r, also, problems }: SproutRow) => sectionKey === ARCHIVED ? (
    <div
      key={`${sectionKey}:${r.name}`}
      class={`bean-skills-row bean-routines-row bean-routines-row--off${selected === r.name && !signalsOpen ? " bean-skills-row--selected" : ""}`}
      onClick={() => openSprout(r.name)}
    >
      <div class="bean-skills-row-main">
        <div class="bean-skills-row-name">{r.name}</div>
        {r.description ? <div class="bean-routines-row-sub" title={r.description}>{r.description}</div> : null}
        <div class="bean-routines-row-sub">{states[r.name]?.ended?.text}</div>
        {!can("routinesSave") ? null : (
          <div class="bean-routines-fix">
            <button type="button" class="bean-routines-todo-link bean-routines-fix-btn" onClick={(e) => { e.stopPropagation(); restore(r.name); }}>Restore</button>
          </div>
        )}
      </div>
    </div>
  ) : (
    <div
      key={`${sectionKey}:${r.name}`}
      class={`bean-skills-row bean-routines-row${r.enabled || !(r.watch || r.triggered || states[r.name]?.ended) ? "" : " bean-routines-row--off"}${needsReview(r, states[r.name]) ? " bean-routines-row--review" : ""}${selected === r.name && !signalsOpen ? " bean-skills-row--selected" : ""}`}
      onClick={() => openSprout(r.name)}
    >
      <button
        type="button"
        class={`bean-skills-pill${r.enabled ? " bean-skills-pill--on" : ""}`}
        title={r.enabled ? "Runs automatically — click to pause" : r.watch || r.triggered ? "Paused — click to enable" : "On demand — click to run on its schedule"}
        // A needs-review watch enables from its review card (re-check + seed), not a bare flip.
        // A graduated plan's placeholder schedule (#1456) never turns on: its toggle opens the editor to pick one.
        onClick={(e) => {
          e.stopPropagation();
          if (r.schedulePending && !r.enabled) { if (leaveDraft(r.name)) { select(r.name); setEditorFor(r.name); } }
          else if (needsReview(r, states[r.name])) openSprout(r.name);
          else void toggleEnabled(r);
        }}
        disabled={!canWrite("routinesSave")}
      >
        <span class="bean-skills-pill-knob" />
      </button>
      <div class="bean-skills-row-main">
        <div class="bean-skills-row-name">{r.name}</div>
        <div class={`bean-routines-row-sub${!states[r.name]?.ended && rowPausedUntil(r) ? " bean-routines-row-sub--paused" : ""}${needsReview(r, states[r.name]) ? " bean-routines-row-sub--review" : ""}`}>
          {states[r.name]?.ended ? (
            <span>{states[r.name]!.ended!.text}</span>
          ) : rowPausedUntil(r) ? (
            <span>‖ {pausedText(rowPausedUntil(r)!, new Date(), zone)}</span>
          ) : r.watch ? (
            <span class={watchRowSub(r, states[r.name]).bad ? "bean-routines-row-sub--bad" : undefined}>{watchRowSub(r, states[r.name]).text}</span>
          ) : (
            <>
              {/* A disabled schedule sprout runs only when started (chat card, Run now): on demand. */}
              {r.enabled ? cadenceText(r, startersOf(r.name, routines)) : r.triggered ? "Paused" : "On demand"} · {r.steps.length} step{r.steps.length === 1 ? "" : "s"}
              {r.todoDriven ? " · ⚡ todo-driven" : ""}
            </>
          )}
        </div>
        {states[r.name]?.runOnce ? <div class="bean-routines-row-line bean-routines-row-runonce">{runOnceText(states[r.name]!.runOnce!.at, r.enabled, new Date(), zone)}</div> : null}
        {rowStanding(r) ? <div class="bean-routines-row-line bean-routines-row-standing">{rowStanding(r)}</div> : null}
        {also.length > 0 ? <div class="bean-routines-row-line bean-routines-row-note">also: {also.join(", ")}</div> : null}
        {problems.filter((p) => p.kind === "missing-skill").map((p) => (
          <div key={`skill${p.step}`} class="bean-routines-row-line bean-routines-row-line--bad">step {p.step} skill not found</div>
        ))}
        {problems.filter((p) => p.kind === "disabled-skill").map((p) => (
          <div key={`off${p.step}`} class="bean-routines-row-line bean-routines-row-line--bad">step {p.step} skill switched off</div>
        ))}
        {sectionKey === NEEDS_FIXING ? (
          <div class="bean-routines-fix">
            {rowFixes(r, states[r.name]).map((p) => (
              <div key={p} class="bean-routines-fix-line"><span class="bean-routines-fix-text">{p}</span></div>
            ))}
            {!canNotify && r.sinks.notify ? (
              <div class="bean-routines-fix-line"><span class="bean-routines-fix-text">{NO_NOTIFY(caps.host)}</span></div>
            ) : null}
            {[...new Map(problems.flatMap((p) => (p.kind === "unregistered-folder" || p.kind === "ancestor-folder" ? [[p.folder, p] as const] : []))).values()].map((p) => (
              <div key={p.folder} class="bean-routines-fix-line">
                <span class="bean-routines-fix-text">Starts in <code>{p.folder}</code> — not a {caps.host ? `registered project on ${caps.host}` : "project"}</span>
                {p.kind === "unregistered-folder" ? (
                  <button type="button" class="bean-routines-todo-link bean-routines-fix-btn" disabled={!canWrite("saveProjects")} onClick={(e) => { e.stopPropagation(); void registerFolder(p.folder); }}>Register folder</button>
                ) : null}
              </div>
            ))}
            {problems.some(isFolderProblem) ? (
              <button type="button" class="bean-routines-todo-link bean-routines-fix-btn" onClick={(e) => { e.stopPropagation(); pickProjects(r.name); }}>Pick projects…</button>
            ) : null}
          </div>
        ) : null}
      </div>
      <span class={`bean-routines-dot bean-routines-dot--${dotKind(r, states[r.name])}`} />
    </div>
  );

  /** A group section's Pause / Resume, beside its fold button (never inside it), and its line. */
  const groupMenu = (label: string) => {
    const hold = holdFor(label, groupHolds);
    const members = membersOf(label, routines).filter((r) => !states[r.name]?.ended?.archived);
    const queued = resumeNote(members, states);
    return (
      <ChipMenu chipLabel={hold ? "Resume" : "Pause"} chipClass="bean-routines-pause-btn bean-routines-group-btn" ariaLabel={`${hold ? "Resume" : "Pause"} group ${label}`}
        disabled={groupBusy || !canWrite("groupHold")} menuWidth={240}>
        {(close) => (
          <div class="bean-chip-menu-list bean-routines-pause-menu" role="group" aria-label={`${hold ? "Resume" : "Pause"} group ${label}`}>
            {hold ? (
              <button type="button" class="bean-chip-menu-row" onClick={() => { close(); void changeGroup(resumeChange(hold)); }}>
                Resume now
                {queued ? <span class="bean-chip-menu-caption">{queued}</span> : null}
              </button>
            ) : (
              <>
                {PAUSE_FOR.map(([days, text]) => (
                  <button key={text} type="button" class="bean-chip-menu-row" onClick={() => { close(); void changeGroup(pauseChange(label, hold, days, new Date())); }}>{text}</button>
                ))}
                {pauseNotes(members, states).map((n) => <div key={n} class="bean-chip-menu-caption bean-routines-group-note">{n}</div>)}
              </>
            )}
          </div>
        )}
      </ChipMenu>
    );
  };
  const groupStatus = (label: string) => {
    const line = groupLine(membersOf(label, routines).filter((r) => !states[r.name]?.ended?.archived), states, holdFor(label, groupHolds), new Date(), zone);
    return line ? <div class="bean-routines-row-line bean-routines-group-line">{line}</div> : null;
  };

  /** A file in the sprouts folder that doesn't load: nothing to select or switch, only what's wrong. */
  const fileRow = (f: UnreadableFile) => (
    <div key={`file:${f.file}`} class="bean-routines-row bean-routines-row--file">
      <div class="bean-skills-row-main">
        <div class="bean-skills-row-name">{f.file}</div>
        <div class="bean-routines-row-line bean-routines-row-line--bad">Doesn&apos;t load: {f.error}</div>
      </div>
    </div>
  );

  const buildRow = (b: RoutineBuildView) => (
    <div
      key={`build:${b.name}`}
      class={`bean-skills-row bean-routines-row bean-routines-row--build${selectedBuild === b.name ? " bean-skills-row--selected" : ""}`}
      onClick={() => { if (leaveDraft(b.name)) selectBuild(b.name); }}
    >
      <span class={`bean-routines-build-mark${b.status === "failed" ? " bean-routines-build-mark--failed" : ""}`}>{b.status === "failed" ? "!" : ""}</span>
      <div class="bean-skills-row-main">
        <div class="bean-skills-row-name">{b.name}</div>
        <div class={`bean-routines-row-sub${b.status === "failed" ? " bean-routines-row-sub--bad" : ""}`}>
          {b.status === "failed" ? "build failed · open to retry" : `building… · ${buildElapsed(b)}`}
        </div>
      </div>
    </div>
  );

  const badge = signalsBadge(states);
  // Hidden until something uses signals; a deep link opens it anyway.
  const signalsShown = signalsOpen || badge > 0 || usesSignals(routines) || groupHolds.length > 0 || boardUsed;
  const selectedState = selected ? states[selected] : undefined;
  const ended = selectedState?.ended;
  const savedRoutine = selected ? routines.find((r) => r.name === selected) : undefined;
  // Any edit after the save makes the draft differ from disk, so the button reverts by itself.
  const justSaved = savedName !== undefined && savedName === selected && JSON.stringify(draft) === savedJson;
  // The save bar: a draft that differs from disk (or a new sprout) has something to save or discard.
  // The draft loads in an effect after a selection: until then it is the previous sprout's (or the empty
  // one), and an edit typed into that frame would be overwritten — so the editor waits for it.
  const draftStale = Boolean(selected && savedRoutine && draft.name !== selected);
  const dirty = Boolean(selected) && JSON.stringify(draft) !== savedJson;
  const runOnceAt = selectedState?.runOnce?.at;
  const pausedUntil = savedRoutine?.enabled && !restoring ? selectedState?.pausedUntil : undefined;
  // Queue: a saved todo-driven sprout. History: a saved one. A new sprout has Recipe and Settings.
  const tabs: SproutTab[] = ["recipe", ...(selected && draft.todoDriven ? ["queue" as const] : []), ...(selected ? ["history" as const] : []), "settings"];
  const shownTab: SproutTab = tabs.includes(tab) ? tab : "recipe";
  const onTabKey = (e: KeyboardEvent): void => {
    const i = tabs.indexOf(shownTab);
    const next = e.key === "ArrowRight" ? tabs[(i + 1) % tabs.length] : e.key === "ArrowLeft" ? tabs[(i - 1 + tabs.length) % tabs.length]
      : e.key === "Home" ? tabs[0] : e.key === "End" ? tabs[tabs.length - 1] : undefined;
    if (!next) return;
    e.preventDefault();
    setTab(next);
    document.getElementById(`bean-routines-tab-${next}`)?.focus();
  };
  // Discard puts the draft back to the saved sprout; on a new sprout it's Cancel, which leaves creating.
  const discard = (): void => {
    setError("");
    setCustomCron(false);
    triggerStash.current = {};
    if (selected) { if (savedRoutine) setDraft(savedRoutine); return; }
    setCreating(false);
    setDraft(emptyRoutine());
  };
  const reviewing = Boolean(savedRoutine && needsReview(savedRoutine, selectedState) && editorFor !== selected);
  const buildView = selectedBuild ? builds.find((b) => b.name === selectedBuild) : undefined;
  const notifyOnly = Boolean(draft.watch) && draft.steps.length === 0;
  // Enable warns: a pinned harness/model this Mac can't run fails the unattended run.
  const stepProblems = stepProblemsText(draft.steps, clis, models, disabledSkills);
  const status = draft.watch ? watchStatusLine(savedRoutine?.watch ? savedRoutine : draft, selectedState, new Date(), zone) : undefined;
  // Slots come from the saved definition — that's what the scheduler runs.
  const slots = savedRoutine?.todoDriven ? savedRoutine.maxParallel ?? 1 : 1;
  const runningCount = selectedState?.runningCount ?? 0;
  // Parallel sprouts take Run now until every slot is busy; one-at-a-time ones while anything runs.
  // Not `triggering` for parallel: a click at full just comes back "N/N running".
  const isRunningSelected = slots > 1 ? runningCount >= slots : triggering || Boolean(selectedState?.running);
  const slotsText = `${runningCount}/${slots} running`;
  const isStopping = stopping !== undefined && stopping === selected && runningCount > 0;
  const todos = todoList.name !== undefined && todoList.name === selected ? todoList.items : [];
  const pendingCount = todos.filter((t) => t.status === "pending").length;
  const emptyTodoQueue = Boolean(draft.todoDriven) && pendingCount === 0;
  // A saved watch with steps and nothing queued: Run now checks the watch instead (ignoring
  // its window), and anything new drains through the queue.
  // Keyed on the saved definition: Check now runs against it, not the unsaved draft.
  // The shared run-vs-check rule (sproutTriggerAction); notify-only watches have no Run now button.
  const checkInsteadOfRun = emptyTodoQueue && Boolean(savedRoutine && savedRoutine.steps.length > 0
    && sproutTriggerAction(savedRoutine, pendingCount) === "check");
  // The way past a hold, once: the same action Run now would take.
  const forceCheck = notifyOnly || checkInsteadOfRun;
  const runAnyway = {
    label: forceCheck ? "Check anyway" : savedRoutine?.todoDriven ? "Run 1 task anyway" : "Run anyway",
    disabled: isRunningSelected || checking || !canWrite(forceCheck ? "routinesCheckNow" : "routinesRunNow") || (emptyTodoQueue && !forceCheck),
    run: () => void (forceCheck ? checkNow(true) : runNow(true)),
  };
  const orphan = isOrphan(draft, routines.filter((r) => r.name !== draft.name));
  const sources = routines.filter((r) => r.name !== draft.name && r.steps.length > 0 && !states[r.name]?.ended);
  const savedWindow = savedRoutine?.watch?.window;
  const runNowNote = slots > 1 && runningCount >= slots ? slotsText
    : !emptyTodoQueue ? undefined
    : !checkInsteadOfRun ? (draft.watch ? "nothing queued yet" : "queue a todo first")
    : !savedRoutine?.enabled ? "enable to check now"
    : `checks the watch now${savedWindow ? `, even outside ${watchWindowText(savedWindow)}` : ""}`;

  return (
    <div class={listFolded ? "bean-skills bean-skills--folded" : "bean-skills"}>
      <ListFoldToggle folded={listFolded} onToggle={toggleListFold} listId="bean-routines-list" />
      <div class="bean-skills-list" id="bean-routines-list">
        <div class="bean-routines-rail-title">Your sprouts · {routines.length}</div>
        <div class="bean-skills-search">
          <input
            type="text"
            class="bean-skills-search-input"
            placeholder="Search sprouts"
            value={query}
            onInput={(e) => setQuery((e.target as HTMLInputElement).value)}
          />
        </div>
        {away ? <div class="bean-routines-rail-banner" role="status">{away}</div> : null}
        {listError ? (
          <div class="bean-routines-rail-banner bean-routines-list-error" role="alert">
            Couldn&apos;t read the sprouts: {listError}{" "}
            <button type="button" class="bean-routines-todo-link" onClick={() => void refresh()}>Retry</button>
          </div>
        ) : null}
        {catalog.state === "error" ? (
          <div class="bean-routines-rail-banner bean-routines-catalog-error" role="alert">
            Couldn&apos;t read projects and skills, so nothing is checked for fixes: {catalog.message}{" "}
            <button type="button" class="bean-routines-todo-link" onClick={catalog.retry}>Retry</button>
          </div>
        ) : null}
        {groupError ? (
          <div class="bean-routines-rail-banner bean-routines-group-error" role="alert">
            {groupError}{" "}
            <button type="button" class="bean-routines-todo-link" onClick={() => setGroupError("")}>Dismiss</button>
          </div>
        ) : null}
        {signalsShown ? (
          <div
            class={`bean-skills-row bean-routines-signals${signalsOpen ? " bean-skills-row--selected" : ""}`} data-signals-row
            role="button" tabIndex={0} aria-pressed={signalsOpen} onClick={() => openSignals()}
            onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openSignals(); } }}
          >
            <span class="bean-dash-dot bean-dash-dot--signals" />
            <div class="bean-skills-row-main"><div class="bean-skills-row-name">Signals</div></div>
            {badge > 0 ? <span class="bean-dash-row-badge" title="On hold, or refused writes">{badge}</span> : null}
          </div>
        ) : null}
        {canGroup ? (
          <div class="bean-rb-seg bean-rb-seg--small bean-routines-rail-view" role="group" aria-label="List sprouts">
            {([["By project", false], ["By group", true]] as const).map(([label, group]) => (
              <button key={label} type="button" class={`bean-rb-seg-btn${byGroup === group ? " bean-rb-seg-btn--on" : ""}`} aria-pressed={byGroup === group} onClick={() => pickView(group)}>{label}</button>
            ))}
          </div>
        ) : null}
        {describing ? (
          <div
            class={`bean-skills-row bean-routines-row bean-routines-row--build${signalsOpen ? "" : " bean-skills-row--selected"}`} data-describing-row
            role="button" tabIndex={0} aria-pressed={!signalsOpen} onClick={startNew}
            onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); startNew(); } }}
          >
            <span class="bean-routines-row-mark" aria-hidden="true">✦</span>
            <div class="bean-skills-row-main">
              <div class="bean-skills-row-name">New sprout</div>
              <div class="bean-routines-row-sub">{drafting ? "drafting…" : "describe it"}</div>
            </div>
          </div>
        ) : null}
        {builds.map(buildRow)}
        {!listLoaded ? null : routines.length === 0 && builds.length === 0 && !describing && unreadableJson === "[]" ? (
          <div class="bean-panel-empty">No sprouts yet — set up something Bean should run on its own.</div>
        ) : shownSections.length === 0 ? (
          <div class="bean-panel-empty">No sprouts match "{query}".</div>
        ) : (
          shownSections.map((sec) => {
            // A live query opens every section with a hit (empty ones are already gone) and locks
            // folding meanwhile; the stored state returns when the query clears.
            const searching = query.trim() !== "";
            const open = searching || (sec.key === ARCHIVED) === foldedSections.includes(sec.key);
            const grouped = groupsOn === "yes" && sec.key.startsWith("group:");
            return (
              <div key={sec.key} class="bean-routines-section" data-section={sec.key}>
                <div class="bean-routines-rail-head">
                <button
                  type="button"
                  class={`bean-skills-list-label bean-skills-list-label--toggle bean-notes-group bean-routines-rail-section${sec.key === NEEDS_FIXING ? " bean-routines-rail-section--bad" : ""}`}
                  aria-expanded={open}
                  disabled={searching}
                  title={searching ? "Clear the search to fold sections" : undefined}
                  onClick={() => setSectionFolded(sec.key, sec.key === ARCHIVED ? !open : open)}
                >
                  <span class="bean-notes-group-caret">{open ? "\u25be" : "\u25b8"}</span>
                  {sec.label}
                  <span class="bean-notes-group-count">{sec.rows.length + (sec.files?.length ?? 0)}</span>
                </button>
                {grouped ? groupMenu(sec.label) : null}
                </div>
                {grouped ? groupStatus(sec.label) : null}
                {open ? sec.rows.map((row) => routineRow(sec.key, row)) : null}
                {open ? sec.files?.map(fileRow) : null}
              </div>
            );
          })
        )}
        <span class="bean-skills-spacer" />
        <button type="button" class="bean-btn" onClick={startNew}>+ New sprout</button>
        <div class="bean-skills-path">Saved as ~/.bean/routines/*.json{caps.host ? ` on ${caps.host}` : ""} · runs via the scheduler</div>
      </div>

      <div class="bean-skills-detail">
        {/* Stays mounted behind Signals: it owns what was typed. */}
        {describing ? (
          <div style={{ display: signalsOpen ? "none" : "contents" }}>
            <DescribePane
              initial={briefSeed}
              taken={routines.map((r) => r.name)}
              skills={skills}
              projects={projects}
              projectsReady={catalogReady}
              clis={clis}
              models={models}
              onCancel={() => { setDescribing(false); setBriefSeed(undefined); }}
              onBlank={startBlank}
              onBuild={startBuild}
              onOpenEditor={openDraftInEditor}
              onDrafting={setDrafting}
              canWrite={canWrite}
            />
          </div>
        ) : null}
        {signalsOpen ? (
          <>
            {error ? <div class="bean-status bean-status--error" role="alert">{error}</div> : null}
            <SignalsView routines={routines} states={states} zone={zone} away={away} focus={signalFocus} onFocused={() => setSignalFocus(undefined)} refresh={refresh} />
          </>
        ) : describing ? null : buildView ? (
          <>
          {error ? <div class="bean-status bean-status--error">{error}</div> : null}
          <BuildPane
            build={buildView}
            canWrite={canWrite}
            onCancel={() => {
              // The pane stays until the core's list confirms the build is gone (#1536).
              const name = buildView.name;
              cancelling.current = name;
              void window.bean.routinesCancelBuild(name).then(refresh).then((bs) => {
                if (bs && !bs.some((b) => b.name === name)) setSelectedBuild((cur) => (cur === name ? undefined : cur));
              }, (e) => setError(stripIpcPrefix(e))).finally(() => { if (cancelling.current === name) cancelling.current = undefined; });
            }}
            onEditBrief={(brief) => void window.bean.routinesDismissBuild(buildView.name).then(() => {
              setSelectedBuild(undefined); setBriefSeed(brief); setDescribing(true); void refresh();
            }, (e) => setError(stripIpcPrefix(e)))}
            onRetry={(brief) => void window.bean.routinesBuild(brief).then(refresh)
              .catch((e) => setError(ipcErrorMessage(e) ?? "couldn't restart the build"))}
            onDismiss={() => void window.bean.routinesDismissBuild(buildView.name).then(() => { setSelectedBuild(undefined); void refresh(); },
              (e) => setError(stripIpcPrefix(e)))}
          />
          </>
        ) : reviewing && savedRoutine ? (
          <ReviewPane
            routine={savedRoutine}
            state={selectedState}
            clis={clis}
            models={models}
            projects={projects}
            disabledSkills={disabledSkills}
            onDiscard={() => void remove()}
            onOpenEditor={() => setEditorFor(savedRoutine.name)}
            onEnabled={(note) => { void refresh().then(() => { setEditorFor(savedRoutine.name); setNotice(note); }); }}
            canWrite={canWrite}
          />
        ) : draftStale ? null : !selected && !creating ? (
          <>
          {interrupted ? (
            <div class="bean-status bean-status--error bean-routines-build-interrupted" role="alert">
              {BUILD_INTERRUPTED} — &quot;{interrupted}&quot; wasn&apos;t saved. Describe it again to rebuild.
            </div>
          ) : null}
          {error ? <div class="bean-status bean-status--error" role="alert">{error}</div> : null}
          <PanelEmptyState message="Select a sprout to view it, or set up a new one.">
            <ExampleChips taken={routines.map((r) => r.name)} onPick={openDraftInEditor} onBlank={startBlank} />
          </PanelEmptyState>
          </>
        ) : (
        <>
        <div class="bean-routines-head">
          <div class="bean-routines-head-line">
            <div class="bean-skills-header-main">
              {selected ? (
                <>
                  <div class="bean-skills-title-row">
                    <h2 class="bean-routines-name-text">{draft.name}</h2>
                    <span class="bean-skills-badge bean-skills-badge--yours">YOURS</span>
                  </div>
                  <AutoTextarea
                    class="bean-routines-desc-text"
                    placeholder="Add a description…"
                    value={draft.description ?? ""}
                    onValue={(v) => setDraft({ ...draft, description: v || undefined })}
                  />
                </>
              ) : (
                <>
                  <div class="bean-skills-title-row">
                    <input
                      class="bean-input bean-input--boxed bean-routines-name-input"
                      type="text"
                      aria-label="Sprout name"
                      placeholder="sprout-name"
                      value={draft.name}
                      onInput={(e) => setDraft({ ...draft, name: (e.target as HTMLInputElement).value })}
                    />
                  </div>
                  <AutoTextarea
                    class="bean-input bean-input--boxed bean-routines-desc-input"
                    placeholder="Description (optional)"
                    value={draft.description ?? ""}
                    onValue={(v) => setDraft({ ...draft, description: v || undefined })}
                  />
                </>
              )}
            </div>
            <div class="bean-routines-head-actions">
              {savedRoutine && !restoring && !draft.triggered ? headPauseMenu(savedRoutine) : null}
              {selected && !notifyOnly ? (
                <>
                  <button
                    type="button"
                    class="bean-btn bean-routines-run"
                    disabled={!canWrite(checkInsteadOfRun ? "routinesCheckNow" : "routinesRunNow") || isRunningSelected || checking || (emptyTodoQueue && !(checkInsteadOfRun && savedRoutine?.enabled))}
                    onClick={() => void (checkInsteadOfRun ? checkNow() : runNow())}
                  >
                    {checking ? "Checking…" : isRunningSelected ? "Running…" : checkInsteadOfRun ? "Check now" : "Run now"}
                  </button>
                  {runningCount > 0 ? (
                    <button type="button" class="bean-btn bean-btn--ghost bean-routines-stop" disabled={isStopping || !canWrite("routineStop")} onClick={() => void stopRuns()}>
                      {isStopping ? "Stopping…" : runningCount > 1 ? `Stop all ${runningCount} runs` : "Stop"}
                    </button>
                  ) : null}
                </>
              ) : notifyOnly && savedRoutine?.watch && savedRoutine.enabled ? (
                <button type="button" class="bean-btn bean-routines-run" disabled={checking || !canWrite("routinesCheckNow")} onClick={() => void checkNow()}>
                  {checking ? "Checking…" : "Check now"}
                </button>
              ) : null}
            </div>
          </div>
          <div class="bean-routines-status-line">
            <span class="bean-routines-status-switch">
              <button
                type="button"
                role="switch"
                aria-checked={draft.enabled}
                aria-label={`${draft.name || "This sprout"} runs automatically`}
                class={`bean-skills-toggle${draft.enabled ? " bean-skills-toggle--on" : ""}`}
                disabled={Boolean(selected) && !canWrite("routinesSave")}
                onClick={() => void toggleDraftEnabled()}
              >
                <span class="bean-skills-toggle-knob" />
              </button>
              <span class="bean-routines-status-label">{draft.enabled ? "Runs automatically" : draft.watch || draft.triggered ? "Paused" : "On demand — runs only when you start it"}</span>
            </span>
            {draft.watch ? (
              <span class={watchRowSub(draft, selectedState).bad ? "bean-routines-status-bad" : undefined}>{watchRowSub(draft, selectedState).text}</span>
            ) : draft.enabled ? <span>{cadenceText(draft, startersOf(draft.name, routines))}</span> : null}
            {!selected ? <span>Not saved yet</span>
              : runningCount > 0 ? <span class="bean-routines-status-running">● {slotsText}</span>
              : pausedUntil ? <span class="bean-routines-paused">{pausedText(pausedUntil, new Date(), zone)}</span>
              : <span>{statusText(selectedState)}</span>}
            {savedRoutine && runOnceAt ? (
              <span class="bean-routines-runonce">
                {runOnceText(runOnceAt, savedRoutine.enabled, new Date(), zone)}
                {caps.support("routinesRunOnce") === "yes" ? (
                  <>
                    {" · "}
                    <button
                      type="button"
                      class="bean-routines-todo-link"
                      aria-label={`Cancel the one-time run of ${savedRoutine.name}`}
                      disabled={cancellingRun || !canWrite("routinesRunOnce")}
                      onClick={() => void cancelRunOnce(savedRoutine, runOnceAt)}
                    >
                      Cancel
                    </button>
                  </>
                ) : null}
              </span>
            ) : null}
            {selected && draft.todoDriven && todosSupported ? <span>{pendingCount > 0 ? `${pendingCount} queued` : "nothing queued"}</span> : null}
            {selected && !notifyOnly && runNowNote && !(runningCount > 0 && runNowNote === slotsText) ? <span class="bean-routines-run-note">{runNowNote}</span> : null}
          </div>
          {savedRoutine && !restoring ? (
            <HoldBanner
              state={selectedState} guards={coordinationOf(savedRoutine).requires} refusal={refusal?.name === selected ? refusal : undefined} zone={zone} asOf={asOf} canAct={board === "yes" && !away}
              runAnyway={runAnyway} drop={(slotAt) => void dropHeld(slotAt)}
            />
          ) : null}
          {orphan ? (
            <div class="bean-routines-banner bean-routines-hold" role="status">
              <b>{NOTHING_STARTS}</b>
              {board === "yes" && sources.length > 0 ? (
                <ChipMenu chipLabel="Choose a sprout…" chipClass="bean-btn bean-btn--ghost bean-routines-pause-btn" disabled={saving || !canWrite("routinesSave")} menuWidth={260}>
                  {(close) => (
                    <div class="bean-chip-menu-list" aria-label={`Start ${draft.name || "this sprout"} after`}>
                      {sources.map((r) => (
                        <button key={r.name} type="button" class="bean-chip-menu-row" onClick={() => { close(); void linkFrom(r.name); }}>{r.name}</button>
                      ))}
                    </div>
                  )}
                </ChipMenu>
              ) : null}
            </div>
          ) : null}
          {draft.enabled && stepProblems ? (
            <div class="bean-routines-step-missing" role="alert">⚠ {stepProblems}</div>
          ) : null}
          {error ? <div class="bean-routines-banner bean-status--error" role="alert">{error}</div> : null}
          {notice ? <div class="bean-routines-banner bean-routines-banner--notice" role="status">{notice}</div> : null}
          <div class="bean-routines-tabs" role="tablist" aria-label="Sprout" onKeyDown={onTabKey}>
            {tabs.map((t) => (
              <button
                key={t}
                type="button"
                role="tab"
                id={`bean-routines-tab-${t}`}
                aria-controls="bean-routines-tabpanel"
                aria-selected={shownTab === t}
                tabIndex={shownTab === t ? 0 : -1}
                class={`bean-routines-tab${shownTab === t ? " bean-routines-tab--on" : ""}`}
                onClick={() => setTab(t)}
              >
                {TAB_LABEL[t]}
                {t === "queue" && pendingCount > 0 ? <span class="bean-notes-group-count">{pendingCount}</span> : null}
              </button>
            ))}
          </div>
        </div>

        <div class="bean-routines-tabpanel" role="tabpanel" id="bean-routines-tabpanel" aria-labelledby={`bean-routines-tab-${shownTab}`}>
        {shownTab === "recipe" ? (
        <RecipeTab
          key={creating ? "new" : selected ?? ""}
          draft={draft} setDraft={setDraft} selected={selected} creating={creating} savedRoutine={savedRoutine} selectedState={selectedState}
          status={status} notifyOnly={notifyOnly} checking={checking} canWrite={canWrite} checkNow={checkNow} caps={caps} zone={zone}
          customCron={customCron} setCustomCron={setCustomCron} setTrigger={setTrigger} setWatch={setWatch} setWatchKind={setWatchKind} setWatchWindow={setWatchWindow}
          skills={skills} projects={projects} catalogReady={catalogReady} clis={clis} models={models} beanName={beanName} proactivity={proactivity}
          homeDms={homeDms} canNotify={canNotify} chatDestinations={chatDestinations} routines={routines}
          sinkId={sinkId} sameSink={sameSink} refresh={refresh} reloadDestinations={reloadDestinations}
          states={states} fixTarget={(name, fix) => void fixTarget(name, fix)} openTarget={openSprout} startOnReport={reportFor !== undefined && reportFor === selected}
        />
        ) : shownTab === "queue" ? (
        <QueueTab
          draft={draft} selected={selected} caps={caps} todosSupported={todosSupported} todos={todos} todosError={todosError}
          pendingCount={pendingCount} runningCount={runningCount} slots={slots} watchStatus={status?.text} canWrite={canWrite} refreshTodos={refreshTodos} setError={setError}
          newTodo={newTodo} setNewTodo={setNewTodo} editingId={editingId} setEditingId={setEditingId} editText={editText} setEditText={setEditText}
          todoDragId={todoDragId} setTodoDragId={setTodoDragId} todoOverId={todoOverId} setTodoOverId={setTodoOverId}
        />
        ) : shownTab === "history" ? (savedRoutine ? (
        <HistoryTab
          key={savedRoutine.name} routine={savedRoutine} state={selectedState} orphan={isOrphan(savedRoutine, routines)} zone={zone}
          beanName={beanName} landed={landedRun} refresh={refresh}
        />
        ) : null
        ) : (
        <SettingsTab
          draft={draft} setDraft={setDraft} selected={selected} projects={projects} ended={ended} savedRoutine={savedRoutine} notifyOnly={notifyOnly}
          can={can} canWrite={canWrite} restore={restore} setWatchNotifyOnly={setWatchNotifyOnly} setTodoDriven={setTodoDriven} dropParallel={dropParallel} remove={remove}
          reviewing={needsReview(draft, selectedState)} host={caps.host}
          routines={routines} board={board} groups={groupsOn} groupHolds={groupHolds} focusTtl={focusTtl} onFocused={() => setFocusTtl(undefined)}
        />
        )}
        </div>

        {dirty || !selected || saving || justSaved ? (
          <div class="bean-routines-savebar">
            {justSaved && !saving ? null : (
              <>
                <span class="bean-routines-savebar-dot" />
                <span class="bean-routines-savebar-text">{selected ? "Unsaved changes" : "New sprout — not saved yet"}</span>
              </>
            )}
            <span class="bean-skills-spacer" />
            {justSaved && !saving ? null : (
              <button type="button" class="bean-routines-todo-link bean-routines-discard" disabled={saving} onClick={discard}>{selected ? "Discard" : "Cancel"}</button>
            )}
            <button type="button" class="bean-btn" disabled={saving || !canWrite("routinesSave")} onClick={() => void save()}>
              {saving ? "Saving…" : justSaved ? "Saved ✓" : "Save sprout"}
            </button>
          </div>
        ) : null}
        </>
        )}
      </div>
    </div>
  );
}
