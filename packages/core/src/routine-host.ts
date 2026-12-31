// packages/core/src/routine-host.ts
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import type { ActionTool } from "./converse.js";
import type { CliName } from "./launcher.js";
import type { CommandStepOutcome } from "./command-step.js";
import type { Memory } from "./memory/memory.js";
import { DEFAULT_PERSONA, type Persona } from "./persona.js";
import { chatBriefInput, composeChatBrief, finalStepOutput } from "./routine-chat-brief.js";
import { asksOf, coordinationOf } from "./coordination-types.js";
import type { Skill } from "./types.js";
import { dbFile, outboxDir, routinesDir, routineStateFile } from "./config.js";
import { enqueueOutbox } from "./outbox.js";
import { saveNote } from "./note-store.js";
import { listSkillProposals, RETRO_SKILL, saveSkillProposals, withProposalFooter } from "./retro.js";
import { recordStepAttempt } from "./step-attempts.js";
import type { RetrySeed } from "./retry-last.js";
import { sproutHistory } from "./sprout-read-tools.js";
import { claimAnswers, claimTodo, listTodos, releaseTodo, updateTodoStatus, type TodoItem, type TodoStatus } from "./todo-store.js";
import { releaseTemp } from "./signal-writes.js";
import { loseRunHandoffs, markTodoRun, openRunLegs, settleRunLegs, sproutWorkProject, type LegRun } from "./work-store.js";
import { openDb } from "./db.js";
import {
  chatSinkProblem, DEFAULT_GATE_ROUNDS, loadRoutines, resolveSinkAlias, sinkPolicyProblems, usesGates,
  type Routine, type RoutineChatopsSink, type SinkPolicyContext,
} from "./routine-store.js";
import { loadChatopsOwners } from "./chatops/catalog.js";
import { listDestinations } from "./destinations.js";
import { todoDispatchOrigins } from "./dispatch-store.js";
import { routineRunId, type RunOrigin } from "./routine-scheduler.js";
import { stepGroups, stepName } from "./routine-graph.js";
import {
  hasSeedsSection, runRoutine, withImageLines,
  type CommandStepRequest, type DelegateStepRequest, type DelegateStepResult, type RoutineRunnerDeps, type RoutineRunResult,
} from "./routine-runner.js";

/** What outlives a step; the host removes it when the run ends. */
export interface RoutineHold {
  /** Gated routines and ones with a `continues` step: a todo's per-todo scratch dirs, so a resumed
   * session keeps its workspace. Absent = each step removes its own. */
  scratch?: Set<string>;
  /** Copies of handed-in files (work-files.ts), until their leg settles. */
  staged: Set<string>;
}

/** Status bubble events — the desktop maps them onto its task-status registry. */
export type RoutineHostStatus =
  /** `runId` = the run record's id, which its works' legs carry. `name` is display text (a todo's text for a todo run); `routine` is the sprout's own name. */
  | { type: "start"; id: string; runId: string; name: string; routine: string; detail: string; steps: string[]; startedAt: number }
  | { type: "step"; id: string; step: number; line: string }
  | { type: "finish"; id: string; state: "done" | "failed"; line: string; stopped?: true };

export interface RoutineHostDeps {
  /** ~/.bean — bean.db, outbox, routines and run records all derive from it. */
  dir: string;
  converse: RoutineRunnerDeps["chat"];
  /** Read per run, so a Settings change applies to the next run. */
  getModel: () => string;
  /** config.json's `briefModel` for the chat brief; absent/undefined = getModel(). */
  getBriefModel?: () => string | undefined;
  /** The persona the chat brief speaks in, loaded per delivery; absent = the default persona. */
  loadPersona?: () => Promise<Persona>;
  /** Spawns a delegate step. */
  delegateStep: (
    req: DelegateStepRequest,
    hold?: RoutineHold,
  ) => Promise<DelegateStepResult>;
  commandStep: (req: CommandStepRequest, hold?: RoutineHold) => Promise<CommandStepOutcome>;
  /** Act-now tools for chat steps; the host appends the routine-only `save_note`. */
  tools: ActionTool[];
  /** Loaded fresh per run. */
  loadSkills: () => Promise<Skill[]>;
  /** The recall set chat/delegate steps may draw on — the host decides. */
  memories: () => Promise<Memory[]>;
  seeds?: RoutineRunnerDeps["seeds"];
  rankByMeaning?: RoutineRunnerDeps["rankByMeaning"];
  onStatus?: (e: RoutineHostStatus) => void;
  /** Desktop notification sink; absent (headless `bean-core`, #1221) = `sinks.notify` has only the phones (`onDigest`). `target` names the run, so a click can open what it did. */
  notify?: (msg: { title: string; body: string; target?: { runId: string } }) => Promise<void>;
  /** A run with `sinks.notify` has its report (#1979): the host tells the phones. Never a quiet or stopped run. */
  onDigest?: (d: SproutDigest) => void;
  /** A run had nothing new: whoever asked for it hears that in their chat only. */
  onQuiet?: (runId: string) => void;
  /** Whether a phone would get it now. With neither this nor `notify`, the sink is skipped and each run records why. */
  phonesReady?: () => boolean;
  newId?: () => string;
  /** The scheduler lease: only its holder wakes Pulse on `feedBrain` runs. Absent = held. */
  holdsLease?: () => boolean;
  /** Called after a `feedBrain: true` run finishes with new findings (or a quiet run carrying a
   * `SEEDS` match) so the host can wake the proactive brain right away. */
  onFeedBrainRun?: (routine: Routine, result: RoutineRunResult) => void;
}

/** `runId` = its run record; an expired sprout's last word has none. `at` = when it started (ISO). `todoIds` = the todos it reports on. */
export interface SproutDigest { sprout: string; runId?: string; at: string; digest: string; todoIds: string[] }

export interface RoutineHost {
  /** `todo` (already claimed): run just that todo, as its own bubble/record/digest. `signal` =
   * the run's Stop (see RoutineRunnerDeps.signal). `handoffs` = the outbox ids it stands for. `works` = the works it retries. */
  runOneRoutine: (routine: Routine, todo?: TodoItem, signal?: AbortSignal, claim?: (routine: string) => Promise<TodoItem | undefined>, retry?: RetrySeed, handoffs?: readonly string[], works?: readonly string[]) => Promise<RoutineRunResult>;
  /** The ids of the runs going on in this process: a recovery leaves their work alone. */
  liveRunIds: () => string[];
  /** Resolves with the chat sinks' body when `brief` is set (computed even with no chat sink). */
  deliverDigest: (routine: Routine, result: RoutineRunResult, brief?: boolean, origin?: RunOrigin) => Promise<string | undefined>;
  /** Sinks that won't be delivered (sinkPolicyProblems: unknown/wrong-platform/DM destination, a
   * direct owner DM, a Home sink; a notify sink nothing can deliver), as run-record lines. */
  sinkProblems: (routine: Routine) => Promise<string[]>;
}

/** The glue between the scheduler and `runRoutine()` shared by every routine host (desktop
 * today): builds the runner deps, writes the proposal footer, and fans digests to sinks. */
/** A chat sink posts to the origin's conversation: same transport and resolved conversation id (a
 * thread and its parent channel differ). No channel on both = the owner's DM — except a Discord
 * sink with `user`, which DMs that user instead (Teams ignores `user`). */
export function sameChatTarget(origin: RunOrigin, t: { sink: RoutineChatopsSink; channel?: string | undefined }): boolean {
  if (origin.transport !== t.sink.transport || origin.channel !== t.channel) return false;
  return origin.channel !== undefined || t.sink.transport === "teams" || t.sink.user === undefined;
}

/** A `notify` sink on a host with no desktop (headless `bean-core`) and no phone to tell: it never becomes an owner DM. */
export const NOTIFY_SKIPPED = `notification skipped — this Bean has no desktop, and no phone gets its notifications (see Settings); turn on "Let Bean watch" (feedBrain) for check-ins instead`;

export function createRoutineHost(deps: RoutineHostDeps): RoutineHost {
  const { dir } = deps;
  const newId = deps.newId ?? randomUUID;

  // Act-now note saving for routine chat steps (chat's propose_note stays confirm-first; this is the
  // pre-authorized routine counterpart — the user consented by writing the step). Deliberately not
  // in the host's shared tool pool: that also backs interactive chat, which must stay confirm-first.
  const saveNoteTool: ActionTool = {
    spec: {
      name: "save_note",
      description: "Save a markdown note to the user's notes. Use only when the sprout step's instruction asks for it.",
      parameters: {
        type: "object",
        properties: {
          title: { type: "string", description: "short note title" },
          body: { type: "string", description: "markdown body" },
        },
        required: ["title", "body"],
      },
    },
    run: async (args) => {
      const { title, body } = (args ?? {}) as { title?: unknown; body?: unknown };
      if (typeof title !== "string" || typeof body !== "string") return "error: save_note needs { title, body }";
      const slug = await saveNote(dbFile(dir), { title, body, source: "manual" });
      return `note saved as ${slug}`;
    },
  };

  const liveRuns = new Set<string>();
  /** A work that can't be written never stops the run it is about. */
  const track = <T>(what: string, write: () => T): T | undefined => {
    try {
      return write();
    } catch (err) {
      console.error(`bean: couldn't ${what}`, err);
      return undefined;
    }
  };

  const runOneRoutine = async (routine: Routine, todo?: TodoItem, signal?: AbortSignal, claim?: (routine: string) => Promise<TodoItem | undefined>, retry?: RetrySeed, handoffs?: readonly string[], works?: readonly string[]): Promise<RoutineRunResult> => {
    const id = routineRunId(routine.name, todo?.id);
    const runId = randomUUID();
    const steps = routine.steps.map(stepName);
    deps.onStatus?.({ type: "start", id, runId, name: todo?.text ?? routine.name, routine: routine.name, detail: todo ? `Sprout: ${routine.name}` : routine.description ?? "", steps, startedAt: Date.now() });
    let result: RoutineRunResult | undefined;
    const groups = stepGroups(routine.steps);
    const groupOf = (i: number) => groups.find((g) => i >= g.first && i <= g.last);
    // The running parallel group's bubble: one line for all members, counting down as each lands.
    // `⫴ lint · test · review (1 of 3 left) · round 2`.
    let live: { first: number; last: number; round?: number; left: number } | undefined;
    const showGroup = (g: NonNullable<typeof live>): void => {
      const size = g.last - g.first + 1;
      const tags = [`⫴ ${steps.slice(g.first, g.last + 1).join(" · ")} (${g.left} of ${size} left)`, ...(g.round && g.round > 1 ? [`round ${g.round}`] : [])];
      deps.onStatus?.({ type: "step", id, step: g.first, line: tags.join(" · ") });
    };
    /** ` — test, review failed`: group members whose latest attempt failed ("" when none). */
    const failedMembers = (r: RoutineRunResult): string => {
      const okAt = new Map(r.results.map((x) => [x.index, x.ok])); // the latest attempt wins
      const names = [...okAt].filter(([i, ok]) => !ok && groupOf(i)).map(([i]) => steps[i] || `step ${i + 1}`);
      return names.length ? ` — ${names.join(", ")} failed` : "";
    };
    // A continued session must find its workspace where the earlier step left it.
    const hold: RoutineHold = {
      staged: new Set(),
      ...(usesGates(routine.steps) || routine.steps.some((st) => st.continues !== undefined) ? { scratch: new Set() } : {}),
    };
    const file = dbFile(dir);
    liveRuns.add(runId);
    // The scheduler decides what the run hands on once it ends (`decideHandoffs`).
    const edges = coordinationOf(routine).then;
    const pendingIf = (mayHandOn: boolean) => (mayHandOn ? { handoff: "pending" as const } : {});
    // Without steps the editor doesn't offer it: such a run only passes on what its watch found.
    const declared = routine.steps.length > 0 ? asksOf(routine).asks : undefined;
    const asked = declared ? { asks: declared.for, ...(declared.series ? { series: true as const } : {}) } : {};
    const unsettled = new Set<string>();
    const took = (t: TodoItem | undefined): void => {
      if (!t) return;
      unsettled.add(t.id);
      track(`name the run of task ${t.id}`, () => markTodoRun(openDb(file), t.id, runId, asked));
    };
    const setStatus = async (todoId: string, status: TodoStatus, resultSummary?: string, run?: LegRun): Promise<void> => {
      await updateTodoStatus(file, todoId, status, resultSummary, undefined, { runId, ...pendingIf(edges.length > 0), ...run });
      unsettled.delete(todoId);
    };
    let legs: string[] = []; // a plain run's own; a task has one since it was queued
    const settleRun = (status: Parameters<typeof settleRunLegs>[2], run: LegRun): void => {
      const handoff = pendingIf(edges.some((e) => status !== "quiet" || e.includeQuiet));
      if (legs.length > 0) track(`settle the work of sprout "${routine.name}"`, () => settleRunLegs(openDb(file), legs, status, { ...handoff, ...run }));
    };
    took(todo);
    try {
      if (!routine.todoDriven) {
        const project = await sproutWorkProject(dir, routine.name);
        legs = track(`open the work of sprout "${routine.name}"`, () => openRunLegs(openDb(file), { routine: routine.name, runId, ...asked, ...(project ? { project } : {}), ...(handoffs ? { handoffs } : {}), ...(works ? { works } : {}) })) ?? [];
      }
      // Inside the try: a claimed todo must end done/failed even when the skills can't load.
      const skills = await deps.loadSkills();
      result = await runRoutine(routine, {
        newId: () => runId,
        onStep: (info) => {
          const g = groupOf(info.index);
          if (g) {
            // Every member reports its start; the first one draws the group's line.
            if (info.index !== g.first) return;
            live = { ...g, ...(info.round ? { round: info.round } : {}), left: g.last - g.first + 1 };
            showGroup(live);
            return;
          }
          live = undefined;
          // A looping gate shows its cap: `review · round 2/3 · codex`.
          const onFail = routine.steps[info.index]?.gate?.onFail;
          const loopTarget = typeof onFail === "object" ? routine.steps.findIndex((s) => s.id === onFail.goto) : -1;
          const cap = typeof onFail === "object" && loopTarget >= 0 && loopTarget < info.index ? `/${onFail.maxRounds ?? DEFAULT_GATE_ROUNDS}` : "";
          const tags = [steps[info.index] ?? "", ...(info.round && info.round > 1 ? [`round ${info.round}${cap}`] : []), ...(info.cli ? [info.cli] : [])];
          deps.onStatus?.({ type: "step", id, step: info.index, line: tags.filter(Boolean).join(" · ") });
        },
        chat: deps.converse,
        model: deps.getModel(),
        delegate: (req) => deps.delegateStep(req, hold),
        command: (req) => deps.commandStep(req, hold),
        tools: [...deps.tools, saveNoteTool],
        findSkill: (name) => skills.find((s) => s.name === name),
        memories: deps.memories,
        ...(deps.seeds ? { seeds: deps.seeds } : {}),
        rankByMeaning: deps.rankByMeaning,
        recordAttempt: (a) => {
          recordStepAttempt(dbFile(dir), a);
          if (live && a.stepIndex >= live.first && a.stepIndex <= live.last) { live.left--; showGroup(live); }
        },
        retro: {
          history: sproutHistory({ routines: () => loadRoutines(routinesDir(dir)), stateFile: routineStateFile(dir), dbFile: dbFile(dir) }),
          save: (proposals) => saveSkillProposals(dbFile(dir), proposals),
        },
        // The scheduler's lane-admitted claim when it gives one (#980: stops at the deadline).
        todos: {
          claim: async (r) => {
            const t = await (claim ? claim(r) : claimTodo(file, r, await sproutWorkProject(dir, r)));
            took(t);
            return t;
          },
          setStatus,
          claimAnswers: async (r, limit) => {
            const answers = await claimAnswers(file, r, limit);
            answers.forEach(took);
            return answers;
          },
          release: async (id, note) => { await releaseTodo(file, id, note); unsettled.delete(id); },
        },
        ...(signal ? { signal } : {}),
      }, todo, retry);
      // Before the scheduler saves the record and delivers it to sinks.
      if (routine.steps.some((st) => st.kind === "chat" && st.skill === RETRO_SKILL)) {
        result = withProposalFooter(result, listSkillProposals(dbFile(dir)).length);
      }
      const { record, outline, report } = result;
      settleRun(record.quiet !== undefined ? "quiet" : result.stopped ? "stopped" : record.status, { summary: record.digest, ...(outline ? { outline } : {}), ...(report ? { report } : {}) });
      return result;
    } catch (err) {
      const summary = err instanceof Error ? err.message : String(err);
      for (const id of unsettled) await setStatus(id, "failed", summary.slice(0, 200), { summary }).catch(() => {});
      settleRun("failed", { summary });
      track(`settle the handoffs of sprout "${routine.name}"`, () => loseRunHandoffs(openDb(file), runId));
      throw err;
    } finally {
      liveRuns.delete(runId);
      for (const p of hold.staged) releaseTemp(p); // those a leg took are no longer there
      for (const p of hold.scratch ?? []) rmSync(p, { recursive: true, force: true });
      const status = result?.record.status;
      // A Stop holds only this run: say what's still queued and how to hold it too.
      const queued = result?.stopped && routine.todoDriven
        ? (await listTodos(dbFile(dir), routine.name).catch(() => [])).filter((t) => t.status === "pending").length : 0;
      deps.onStatus?.({
        type: "finish", id, state: status === "ok" ? "done" : "failed",
        ...(result?.stopped ? { stopped: true as const } : {}),
        line: !status ? "Run failed"
          : result?.stopped ? (queued ? `Stopped · ${queued} still queued — disable in Sprouts to hold` : "Stopped")
          : status === "failed" ? `Finished with a failed step${failedMembers(result!)}`
          : status === "needs-attention" ? "Needs attention — a gate stopped it"
          : result?.record.quiet !== undefined ? "Checked · nothing new"
          : `Done · ${steps.length} step${steps.length === 1 ? "" : "s"}`,
      });
    }
  };

  /** What chat sinks post: an ok run summed up as one short brief in the persona's voice,
   * conclusion first (one model call over every step's output, shared by every chat sink). Brief
   * skipped = the final step's output as it is; the sprout asks for it, or nothing to brief = the
   * full digest. Only the chat copy is rewritten: record, note and notification keep `result.digest`.
   * `verbatim` = chatops' `chatopsVerbatim`; the Home post always asks for the brief. */
  const chatSinkBody = async (routine: Routine, result: RoutineRunResult, verbatim = routine.sinks.chatopsVerbatim === true): Promise<string> => {
    // Failed / needs-attention runs keep their problem lines out of a model; a stepless run
    // ("No pending todos", a notify-only watch fire) has nothing to brief.
    if (verbatim || result.record.status !== "ok" || result.stopped || result.results.length === 0) {
      return result.digest;
    }
    let persona: Persona;
    try {
      persona = deps.loadPersona ? await deps.loadPersona() : DEFAULT_PERSONA;
    } catch {
      persona = DEFAULT_PERSONA;
    }
    const final = finalStepOutput(routine, result.results);
    const brief = await composeChatBrief({
      input: chatBriefInput(result.results), final, purpose: routine.description, persona, chat: deps.converse, model: deps.getBriefModel?.() || deps.getModel(),
    });
    // Code, not the model, carries every step's image paths onto the chat copy.
    const body = withImageLines(brief ?? final, result.results);
    return body ? body + (result.footer ?? "") : result.digest;
  };

  /** `origin` = the chat conversation that triggered this run: it gets the result itself (#920),
   * so a chat sink resolving there is skipped. A drain covers many todos: then a conversation
   * counts only when every todo of the run was dispatched from it. */
  const deliverDigest = async (routine: Routine, result: RoutineRunResult, brief = false, origin?: RunOrigin): Promise<string | undefined> => {
    const holds = (): boolean => deps.holdsLease?.() ?? true;
    // Wake the proactive brain as soon as a `feedBrain` run finishes with something to reflect on
    // (any non-quiet run, or a quiet run whose digest carries a non-empty SEEDS section). Skip runs
    // dispatched from chat (`origin` set): the asking chat already gets that result directly.
    if (
      routine.feedBrain === true &&
      !result.stopped &&
      !origin &&
      holds() &&
      (result.record.quiet === undefined || hasSeedsSection(result.record.digest))
    ) {
      deps.onFeedBrainRun?.(routine, result);
    }
    // A route chose "quiet": recorded only — no note, chatops or notification. The
    // record keeps it; a chat that asked for a brief gets the one-line "nothing new".
    if (result.record.quiet !== undefined) {
      if (result.record.id !== undefined) deps.onQuiet?.(result.record.id);
      return brief ? result.digest : undefined;
    }
    if (routine.sinks.notify && !result.stopped) {
      const { id, startedAt } = result.record;
      deps.onDigest?.({ sprout: routine.name, ...(id !== undefined ? { runId: id } : {}), at: startedAt, digest: result.digest, todoIds: [...(result.todoIds ?? []), ...(result.answerIds ?? [])] });
    }
    if (routine.sinks.note) {
      await saveNote(dbFile(dir), {
        title: `sprout: ${routine.name}`,
        body: result.digest,
        source: "manual",
        slug: `routine-${routine.name}`, // update-in-place: one living note per routine
      }, undefined, { upsert: true }); // the only upsert caller: the sink (re)creates its note
    }
    // A notify-only watch fire is always "ok", so the rule would mute it entirely — it doesn't apply
    // there; nor to a sprout's ending (done / expiry), which asks the owner whether to go on.
    const quiet = routine.sinks.chatopsOnlyOnProblems === true && result.record.status === "ok" && routine.steps.length > 0 && result.ending === undefined;
    const sinks = quiet ? [] : routine.sinks.chatops ?? [];
    // Read at enqueue, so a retarget in Settings applies to the next digest.
    const ctx = sinks.length > 0 ? await sinkContext() : undefined;
    const targets = sinks.flatMap((sink) => {
      // Refused (#1221): sinkProblems already marked the run; never fall back to the owner's DM.
      if (!ctx || chatSinkProblem(sink, ctx)) return [];
      if (sink.alias === undefined) return [{ sink, channel: sink.channel }];
      const resolved = resolveSinkAlias(sink, ctx.destinations);
      return "error" in resolved ? [] : [{ sink, channel: resolved.channel }];
    });
    // An ending's "keep watching?" goes to every chat sink, the asking chat's too: its dispatch
    // notice carries only the result, and only the scheduler's elected owner delivers an ending.
    const asked = targets.length > 0 && result.ending === undefined ? askedFrom(result, origin) : [];
    const kept = targets.filter((t) => !asked.some((o) => sameChatTarget(o, t)));
    const chatBody = kept.length > 0 || brief ? await chatSinkBody(routine, result) : result.digest;
    for (const { sink, channel } of kept) {
      await enqueueOutbox(outboxDir(dir), {
        transport: sink.transport, channel, userId: sink.user,
        title: `Sprout: ${routine.name}`, sprout: routine.name, sproutSink: true,
        // A member DM says whose routine it is — they didn't set it up.
        body: sink.user ? `${chatBody}\n\n_Sent by Bean's owner's sprout "${routine.name}"._` : chatBody,
        // Always chat context (#1066): a reply to a digest — or to an ending's "keep watching?" —
        // must have it in history.
        context: true,
        // Not a member's DM (#1136): the diagnosis is the owner's turn.
        ...(result.record.status !== "ok" && !result.stopped && !sink.user ? { diagnose: true as const } : {}),
      }, newId);
    }
    if (routine.sinks.notify && deps.notify) {
      await deps.notify({
        title: `Sprout: ${routine.name}`, body: result.digest,
        ...(result.record.id !== undefined ? { target: { runId: result.record.id } } : {}),
      });
    }
    return brief ? chatBody : undefined;
  };

  const askedFrom = (result: RoutineRunResult, origin: RunOrigin | undefined): RunOrigin[] => {
    if (!result.todoIds) return origin ? [origin] : [];
    try {
      return todoDispatchOrigins(dbFile(dir), result.todoIds);
    } catch (err) {
      console.error("bean: reading todo dispatch origins failed — every chat sink gets the digest", err);
      return [];
    }
  };

  // Read per check, like the bots' configs: an owner set up later applies to the next run.
  const sinkContext = async (): Promise<SinkPolicyContext> => ({
    ownerIds: (await loadChatopsOwners(dir)).map((o) => o.ownerId),
    destinations: listDestinations(dbFile(dir)),
  });
  const sinkProblems = async (routine: Routine): Promise<string[]> => {
    const notify = routine.sinks.notify && !deps.notify && !deps.phonesReady?.() ? [NOTIFY_SKIPPED] : [];
    if (!routine.sinks.chatops?.length && routine.sinks.home === undefined) return notify;
    return [...sinkPolicyProblems(routine, await sinkContext()), ...notify];
  };

  return { runOneRoutine, liveRunIds: () => [...liveRuns], deliverDigest, sinkProblems };
}
