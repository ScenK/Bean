import type { ConvoMsg } from "./converse.js";
import type { RoutineAsks } from "./coordination-types.js";
import { CLI_NAMES, type CliName } from "./launcher.js";
import { describeRoutineError, STEP_ID_RE, type Routine, type RoutineChatopsSink, type RoutineSinks, type RoutineStep, type RoutineWatch } from "./routine-store.js";
import { unfence } from "./routine-runner.js";
import { MAX_GATE_ROUNDS, stepEdgeProblems } from "./routine-graph.js";

/** The editable brief Bean drafts from one sentence (screen 2a). It covers the whole saved
 * routine, so nothing gets filled in later; `missing` is the only thing that changes shape. */
export interface RoutineBrief {
  name: string;
  description?: string;
  trigger: "schedule" | "watch";
  cron?: string; // trigger = schedule
  /** trigger = watch: what to watch, as plain text ("Open PRs where my review is requested")
   * or a URL for a site/channel/feed. */
  source?: string;
  sourceKind?: "feed" | "command";
  /** The CLI the watch command will use (e.g. "gh"), shown as "via gh · installed ✓". */
  via?: string;
  everyMinutes?: number;
  /** Watch only: true = just notify on each new item; false = run the steps on each one. */
  notifyOnly?: boolean;
  steps: RoutineStep[];
  sinks: RoutineSinks;
  /** Feed Bean's proactive brain (Seeds & check-ins on Home) — the personal "tell me" destination. */
  feedBrain?: boolean;
  /** `Routine.finalStepDigest`, kept when the brief being refined carries it (the draft prompt never
   * asks for it); dropping it would let a rewrite LLM-summarize a pipeline's exact deliverable. */
  finalStepDigest?: true;
  /** `Routine.asks`, kept from the brief being refined. The model never writes it. */
  asks?: RoutineAsks;
  /** Fields the sentence didn't pin down, each with a plain question for the user. */
  missing: { field: string; question: string }[];
  builder?: { cli?: CliName; model?: string };
}

export interface BriefContext {
  /** Extra CLIs found on the user's PATH (gh, glab, acli, …). */
  tools: string[];
  projects: { name: string; path: string }[];
  skills: { name: string; description: string }[];
  clis: CliName[];
}

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
/** The coding agents that can run a `mode: "plan"` step, in pin order. */
const PLAN_CLIS: readonly CliName[] = ["claude", "codex"];
const str = (v: unknown): v is string => typeof v === "string";

export function briefMessages(sentence: string, ctx: BriefContext, previous?: RoutineBrief): ConvoMsg[] {
  const system = [
    "You turn one sentence into a sprout brief for Bean, a desktop assistant. Reply with ONE JSON object and nothing else.",
    "Shape:",
    `{"name": "kebab-case", "description": "one line, first person, what it does",
 "trigger": "schedule" | "watch",
 "cron": "5-field local-time cron (schedule only)",
 "source": "watch only: plain text of WHAT to watch, or the URL of a site/channel/feed",
 "sourceKind": "feed" (a URL: YouTube channel, blog, RSS/Atom) | "command" (anything needing a CLI or API),
 "via": "the CLI a command watch would use, e.g. gh",
 "everyMinutes": 15,
 "notifyOnly": true | false,
 "steps": [{"kind": "delegate", "skill": "<skill name>", "project": "<project path>", "cli"?: "claude" | "codex" | "opencode" | "agy", "mode"?: "plan", "freshContext"?: true, "instruction": "..."} | {"kind": "chat", "skill": "<optional>", "instruction": "..."} | {"kind": "command", "command": "shell check, e.g. pnpm test", "project"?: "<project path>"}],
   every step may also carry "id": "kebab-case", "gate": {"onFail": "stop" | {"goto": "<step id>", "maxRounds"?: 1-5}}, "next": "<later step id>" | "end",
   or instead of gate/next, "route": {"paths": [{"when": "kebab-label", "goto": "<later step id>" | "end" | "quiet" | "done"}, ...], "otherwise"?: "<later step id>" | "end" | "quiet" | "done"} ("quiet" ends the run ok and delivers nothing — for "nothing worth saying"; "done" delivers the run, then turns the sprout off — for "the thing it watches for happened"),
 "sinks": {"chatops": [{"transport": "discord" | "teams", "channel": "id"}], "chatopsVerbatim"?: true, "note": true, "notify": true},
 "feedBrain": true,
 "finalStepDigest"?: true,
 "missing": [{"field": "steps.0.project" | "sinks" | "source" | "cron" | ..., "question": "plain question"}]}`,
    "Rules:",
    "- trigger is \"watch\" when the user wants something to happen when something new appears (a new video, post, PR, ticket, assignment); \"schedule\" for a fixed time.",
    "- For a YouTube handle like @name use source \"https://www.youtube.com/@name\" and sourceKind \"feed\".",
    "- notifyOnly = true when the user only wants to be told (\"ping me\", \"let me know\"); then steps is []. Otherwise one step per thing Bean should do to each new item; delegate for code/repo/review work, chat for summarising/writing.",
    "- everyMinutes: 5 for work queues (PRs, tickets), 15 for feeds, unless the user says otherwise.",
    "- Keep each existing step's \"id\", \"cli\", \"model\", \"route\", \"continues\", \"mode\" and \"freshContext\" exactly as in the current brief, and \"finalStepDigest\", unless the user changes them; never invent a model, and set cli only when the user names that coding agent or a read-only step needs one.",
    "- Read-only (\"mode\": \"plan\", delegate steps only): set it only when the user says that step must not change anything (\"just review\", \"read-only\", \"don't touch the code\"). Only claude and codex can run read-only, so also set \"cli\" to whichever of them is in the coding-agent list (claude first); if neither is, still set the mode and add a missing entry for \"steps.<n>.cli\". A read-only step can't continue a step that isn't read-only, or the other way round. Example: \"have a separate agent review the change read-only\" → {\"kind\": \"delegate\", \"cli\": \"claude\", \"mode\": \"plan\", \"freshContext\": true, \"instruction\": \"Review the change …\"}.",
    "- Fresh context (\"freshContext\": true, delegate steps only): set it when the user wants a step done independently — \"a fresh pair of eyes\", \"without seeing the earlier steps\", \"unbiased\". That step sees only its own instruction (no earlier outputs, memories or session), so its instruction must say what to look at; never give it \"continues\". It is not read-only: set mode too only when the user also asked for that. Either option can be asked for alone; leave both out otherwise.",
    "- command steps: a deterministic shell check (tests, lint, build) — exit 0 passes. Use one only when the user describes a check a command can run.",
    "- Handing a result to a command: a command step after the first can read the previous step's full output from the file named by $BEAN_PRIOR_OUTPUT_FILE. Pass it as a quoted file path, as data — e.g. \"python3 publish.py \\\"$BEAN_PRIOR_OUTPUT_FILE\\\"\" or \"jq . < \\\"$BEAN_PRIOR_OUTPUT_FILE\\\"\" — never run, source, eval or splice its contents into the command line (no $(cat …), no sh/bash/eval/source on it). The rule above still decides whether a command step belongs at all.",
    "- \"finalStepDigest\": true when the user wants the last step's report delivered as it is (\"send the final report exactly\", \"don't summarise it\"): the run then delivers the final step's own output instead of Bean's summary. It doesn't pick where the report goes — keep sinks and feedBrain as the user said. Leave it out otherwise.",
    "- sinks.chatopsVerbatim: true only when the user wants the Discord/Teams post itself to be the full report; without it a successful run posts Bean's short brief there, even with finalStepDigest. The two are separate choices — set each only when asked.",
    "- Gates: when the user says to stop, loop back, or branch on a step's result, give that step a gate. \"stop if it fails\" = {\"onFail\": \"stop\"}; \"loop back to X up to N times\" = {\"onFail\": {\"goto\": \"<X's id>\", \"maxRounds\": N}} (an earlier step); a goto to a later step is a branch. \"next\": \"end\" ends the run after that step on success. Give a step an id only when an edge points at it, and point edges only at ids in this brief. No gates unless the user asked for that control flow.",
    "- Routes: when the user picks between paths by what a step finds (\"if it's X do A, if it's Y do B, otherwise …\"), give that deciding step a route — at least 2 paths, one per case, each \"when\" a short kebab-case label (never pass/fail) and \"goto\" the id of that path's first step; \"otherwise\" covers everything else (\"end\" to stop). Write the criteria for each label into the deciding step's instruction. Lay each path's steps out after the deciding step; a path that rejoins a shared later step sets \"next\" on its last step to that step's id. Every path that doesn't rejoin, including the last one, ends explicitly: \"goto\": \"end\", or \"next\": \"end\" on its last step. A route step has no gate or next. No routes unless the user described choices.",
    "- Pick a step skill only from the skill list; for a delegate step set project only when the user named one from the project list. For scanning or triaging the user's email/inbox, use a schedule trigger with a delegate step using the \"email-triage\" skill (if listed) and a route {\"paths\": [{\"when\": \"report\", \"goto\": \"end\"}, {\"when\": \"nothing\", \"goto\": \"quiet\"}]}.",
    "- Destinations: \"feedBrain\": true is the user's own channel — set it for personal \"tell me\" / \"keep an eye on\" / monitoring requests (Bean plants Seeds and checks in via Home and the user's DMs; full runs stay in Dashboard), with sinks {} unless they also asked for a note or a desktop notification. Leave feedBrain out for work/project sprouts. Add a Discord/Teams sink only for posting to others, and always with its channel id; when the user asked for Discord/Teams but gave no channel, leave that sink out and add a missing entry for \"sinks\" asking which channel.",
    "- Monitoring routes: for ongoing monitoring (\"keep an eye on\", \"follow updates on\"), the deciding step routes {\"paths\": [{\"when\": \"update\", \"goto\": \"end\"}, {\"when\": \"nothing\", \"goto\": \"quiet\"}]} (or \"report\" for \"update\") so it keeps running; for a one-off commitment (\"tell me when X happens\"), {\"paths\": [{\"when\": \"found\", \"goto\": \"done\"}, {\"when\": \"nothing\", \"goto\": \"quiet\"}]} so it turns itself off once X happened.",
    "- missing: only what the sentence truly leaves open. Leave a field out rather than invent it.",
    `Installed CLIs: ${ctx.tools.join(", ") || "none detected"}.`,
    `Coding agents: ${ctx.clis.join(", ") || "none"}.`,
    `Projects: ${ctx.projects.map((p) => `${p.name} (${p.path})`).join("; ") || "none"}.`,
    `Skills: ${ctx.skills.map((s) => `${s.name}: ${s.description}`).join("; ") || "none"}.`,
  ].join("\n");
  const messages: ConvoMsg[] = [{ role: "system", content: system }];
  if (previous) messages.push({ role: "user", content: `Current brief (keep what still fits):\n${JSON.stringify(previous)}` });
  messages.push({ role: "user", content: sentence });
  return messages;
}

function parseJsonObject(raw: string): Record<string, unknown> {
  const text = unfence(raw.trim());
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("Bean's model didn't return a brief — try rephrasing");
  const parsed: unknown = JSON.parse(text.slice(start, end + 1));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("brief must be a JSON object");
  return parsed as Record<string, unknown>;
}

function cleanStep(v: unknown, ctx: BriefContext): RoutineStep | undefined {
  if (typeof v !== "object" || v === null) return undefined;
  const s = v as Record<string, unknown>;
  const instruction = str(s.instruction) ? s.instruction.trim() : "";
  const skill = str(s.skill) && ctx.skills.some((k) => k.name === s.skill) ? s.skill : undefined;
  // Refining an existing routine: its step ids and pinned harness (with that harness's model)
  // carry over — even one that's disabled right now; dropping it would silently re-route the
  // step, and the editor already warns about it.
  const id = str(s.id) && STEP_ID_RE.test(s.id) ? { id: s.id } : {};
  const project = str(s.project) && ctx.projects.some((p) => p.path === s.project) ? s.project : undefined;
  const edges = cleanEdges(s);
  // Dropping these would silently turn a read-only / isolated step into an unrestricted one. On a
  // command or chat step they're kept too, so parseBrief asks and the save refuses (`lockKindProblems`).
  const lock = { ...(s.mode === "plan" ? { mode: "plan" as const } : {}), ...(s.freshContext === true ? { freshContext: true as const } : {}) };
  if (s.kind === "command" && str(s.command) && s.command.trim()) {
    return { kind: "command", ...id, command: s.command.trim(), ...(project ? { project } : {}), ...lock, ...edges } as RoutineStep;
  }
  if (s.kind === "delegate") {
    const asked = CLI_NAMES.find((c) => c === s.cli);
    // Read-only runs only on claude/codex: re-pin like the editor's toggle (its model belonged to
    // the other agent). Neither enabled = no pin, so the save refuses it rather than running unrestricted.
    const plan = lock.mode === "plan";
    const cli = !plan || asked === "claude" || asked === "codex" ? asked : PLAN_CLIS.find((c) => ctx.clis.includes(c));
    const pinned = cli ? { cli, ...(str(s.model) && s.model && cli === asked ? { model: s.model } : {}) } : {};
    // Shape-only, like an edge: parseBrief drops it when the continues rules reject it.
    const continues = str(s.continues) && STEP_ID_RE.test(s.continues) ? { continues: s.continues } : {};
    return { kind: "delegate", ...id, ...(skill ? { skill } : {}), ...(project ? { project } : {}), ...pinned, instruction, ...continues, ...lock, ...edges };
  }
  return { kind: "chat", ...id, ...(skill ? { skill } : {}), instruction, ...lock, ...edges } as RoutineStep;
}

/** Shape-only: whether the targets exist and point the right way is checked once every step's
 * id is known (parseBrief drops a bad edge rather than the step). */
function cleanEdges(s: Record<string, unknown>): Pick<RoutineStep, "gate" | "next" | "route"> {
  const r = (typeof s.route === "object" && s.route !== null ? s.route : {}) as { paths?: unknown; otherwise?: unknown };
  const route = Array.isArray(r.paths) ? {
    route: {
      // Every path is kept, malformed ones too, so validation drops the route whole rather than
      // sending a lost case down `otherwise`.
      paths: r.paths.map((p) => {
        const { when, goto } = (typeof p === "object" && p !== null ? p : {}) as { when?: unknown; goto?: unknown };
        return { when, goto } as { when: string; goto: string };
      }),
      ...(r.otherwise !== undefined ? { otherwise: r.otherwise as string } : {}),
    },
  } : {};
  const edges = { ...route, ...(str(s.next) && (s.next === "end" || STEP_ID_RE.test(s.next)) ? { next: s.next } : {}) };
  const onFail = (s.gate as { onFail?: unknown } | null | undefined)?.onFail;
  if (onFail === "stop") return { ...edges, gate: { onFail: "stop" } };
  const { goto, maxRounds } = (typeof onFail === "object" && onFail !== null ? onFail : {}) as { goto?: unknown; maxRounds?: unknown };
  if (!str(goto) || !STEP_ID_RE.test(goto)) return edges;
  const rounds = typeof maxRounds === "number" && Number.isInteger(maxRounds) ? { maxRounds: Math.min(Math.max(maxRounds, 1), MAX_GATE_ROUNDS) } : {};
  return { ...edges, gate: { onFail: { goto, ...rounds } } };
}

/** Chat transports the model asked for without a channel or destination name — cleanSinks drops
 * them, so the brief asks instead. */
function targetlessChatops(v: unknown): ("discord" | "teams")[] {
  const raw = (typeof v === "object" && v !== null ? (v as Record<string, unknown>).chatops : undefined);
  const out = new Set<"discord" | "teams">();
  for (const c of Array.isArray(raw) ? raw as (Record<string, unknown> | null)[] : []) {
    const t = c?.transport;
    const target = [c?.alias, c?.channel].some((x) => typeof x === "string" && x.trim() !== "");
    if ((t === "discord" || t === "teams") && !target) out.add(t);
  }
  return [...out];
}

function cleanSinks(v: unknown): RoutineSinks {
  if (typeof v !== "object" || v === null) return {};
  const s = v as Record<string, unknown>;
  const chatops: RoutineChatopsSink[] = [];
  for (const c of Array.isArray(s.chatops) ? s.chatops as (Record<string, unknown> | null)[] : []) {
    const transport = c?.transport;
    if ((transport !== "discord" && transport !== "teams") || chatops.some((x) => x.transport === transport)) continue;
    // A named destination wins over an id: the two are exclusive. Neither = the retired owner-DM
    // sink (#1221), which a save refuses: dropped.
    const alias = typeof c?.alias === "string" ? c.alias.trim() : "";
    const channel = typeof c?.channel === "string" ? c.channel.trim() : "";
    if (alias || channel) chatops.push({ transport, ...(alias ? { alias } : { channel }) });
  }
  return {
    ...(chatops.length > 0 ? { chatops } : {}),
    ...(s.chatopsOnlyOnProblems === true ? { chatopsOnlyOnProblems: true } : {}),
    ...(s.chatopsVerbatim === true ? { chatopsVerbatim: true } : {}),
    ...(s.note === true ? { note: true } : {}),
    ...(s.notify === true ? { notify: true } : {}),
  };
}

const slug = (s: string): string =>
  s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 63) || "new-sprout";

/** Sanitizes the model's brief: unknown skills/projects dropped (and asked about), bad values
 * reset to safe defaults. Throws only when the reply isn't JSON at all. */
export function parseBrief(raw: string, ctx: BriefContext, previous?: RoutineBrief): RoutineBrief {
  const b = parseJsonObject(raw);
  const trigger = b.trigger === "schedule" ? "schedule" : "watch";
  const name = str(b.name) && NAME_RE.test(b.name) ? b.name : slug(str(b.name) ? b.name : "");
  const missing = Array.isArray(b.missing)
    ? b.missing.flatMap((m) => {
      const r = m as Record<string, unknown> | null;
      return r && str(r.field) && str(r.question) && r.question.trim() ? [{ field: r.field, question: r.question.trim() }] : [];
    })
    : [];
  const seenIds = new Set<string>();
  const drafted = Array.isArray(b.steps) ? b.steps.map((s) => cleanStep(s, ctx)).filter((s): s is RoutineStep => s !== undefined) : [];
  // Refining: the model may drop a restriction the user chose — code keeps it (turning one off is the
  // editor's toggle). Before the duplicate-id strip (a repeated id is ambiguous, so it fails) and the
  // edge checks (a carried freshContext drops a `continues`).
  if (Array.isArray(previous?.steps)) carryLocks(previous.steps, drafted, { strict: false, clis: ctx.clis });
  const steps = drafted
    .map((s) => {
      if (!s.id) return s;
      if (!seenIds.has(s.id)) { seenIds.add(s.id); return s; }
      const { id: _dup, ...rest } = s; // a repeated id would fail validation — the editor re-assigns one
      return rest as RoutineStep;
    });
  // A bad edge (missing target, backward next, rounds on a branch, a malformed route) or a
  // rejected `continues` is dropped,
  // never the step — each edge on its own, so a bad `next` can't take a valid stop gate with it,
  // and a route is kept or dropped whole.
  const only = (key: "gate" | "next" | "route" | "continues") => stepEdgeProblems(steps.map((s) => {
    const { gate: _g, next: _n, route: _r, continues: _c, ...rest } = s;
    return (s[key] === undefined ? rest : { ...rest, [key]: s[key] }) as RoutineStep;
  }));
  const bad = { gate: only("gate"), next: only("next"), route: only("route"), continues: only("continues") };
  steps.forEach((s, i) => {
    const { gate, next, route, continues, ...rest } = s;
    const kept = { ...rest, ...(continues && !bad.continues[i] ? { continues } : {}) };
    // A valid route wins: it can't share a step with a gate or next.
    steps[i] = (route && !bad.route[i] ? { ...kept, route }
      : { ...kept, ...(gate && !bad.gate[i] ? { gate } : {}), ...(next && !bad.next[i] ? { next } : {}) }) as RoutineStep;
  });
  steps.forEach((s, i) => {
    const lock = s as { mode?: unknown; freshContext?: unknown };
    if (s.kind !== "delegate" && (lock.mode !== undefined || lock.freshContext !== undefined) && !missing.some((m) => m.field === `steps.${i}.kind`)) {
      missing.push({ field: `steps.${i}.kind`, question: `Step ${i + 1} is a ${s.kind} step, which can't run read-only or from a fresh context — make it a coding-agent step, or drop that.` });
    }
    if (s.kind === "delegate" && s.mode === "plan" && !s.cli && !missing.some((m) => m.field === `steps.${i}.cli`)) {
      missing.push({ field: `steps.${i}.cli`, question: `Step ${i + 1} is read-only, which needs Claude Code or Codex — enable one in Settings, or turn read-only off.` });
    }
  });
  const minutes = typeof b.everyMinutes === "number" && Number.isInteger(b.everyMinutes) && b.everyMinutes >= 1 ? b.everyMinutes : undefined;
  const source = str(b.source) && b.source.trim() ? b.source.trim() : undefined;
  const sourceKind = b.sourceKind === "feed" || b.sourceKind === "command" ? b.sourceKind
    : source && /^https?:\/\//i.test(source) ? "feed" : "command";
  const notifyOnly = trigger === "watch" && (b.notifyOnly === true || steps.length === 0);
  const sinks = cleanSinks(b.sinks);
  // Only an omitted key on unchanged destinations: an explicit false, or a new channel, is the user's call.
  const rawSinks = (typeof b.sinks === "object" && b.sinks !== null ? b.sinks : {}) as Record<string, unknown>;
  if (previous?.sinks?.chatopsVerbatim && !("chatopsVerbatim" in rawSinks) && sinks.chatops?.length
    && JSON.stringify(sinks.chatops) === JSON.stringify(previous.sinks.chatops)) sinks.chatopsVerbatim = true;
  // A Discord/Teams ask with no target is dropped (never a DM to the owner, #1221): ask for the channel.
  const targetless = targetlessChatops(b.sinks).filter((t) => !sinks.chatops?.some((c) => c.transport === t));
  if (targetless.length > 0 && !missing.some((m) => m.field === "sinks")) {
    const where = targetless.map((t) => (t === "discord" ? "Discord channel" : "Teams conversation")).join(" or ");
    missing.push({ field: "sinks", question: `Which ${where} should it post to?` });
  }
  return {
    name,
    ...(str(b.description) && b.description.trim() ? { description: b.description.trim() } : {}),
    trigger,
    ...(trigger === "schedule" && str(b.cron) ? { cron: b.cron.trim() } : {}),
    ...(trigger === "watch" ? {
      ...(source ? { source } : {}),
      sourceKind,
      ...(str(b.via) && b.via.trim() ? { via: b.via.trim() } : {}),
      everyMinutes: minutes ?? (sourceKind === "feed" ? 15 : 5),
      notifyOnly,
    } : {}),
    steps: notifyOnly ? [] : steps,
    sinks,
    ...(b.feedBrain === true ? { feedBrain: true } : {}),
    // Kept through a refine like a step's restrictions: no Builder control turns it off.
    ...(b.finalStepDigest === true || previous?.finalStepDigest ? { finalStepDigest: true as const } : {}),
    ...(previous?.asks ? { asks: previous.asks } : {}),
    missing,
  };
}

/** The routine a brief describes, saved disabled. `watch` is resolved by the builder (feed URL
 * found, or the agent's tested command); the brief's sinks always win — the agent never picks
 * where results go. */
export function briefToRoutine(brief: RoutineBrief, watch?: RoutineWatch, steps?: RoutineStep[]): Routine {
  const finalSteps = brief.trigger === "watch" && brief.notifyOnly ? [] : (steps ?? brief.steps);
  return {
    name: brief.name,
    ...(brief.description ? { description: brief.description } : {}),
    enabled: false,
    ...(brief.trigger === "schedule" ? { cron: brief.cron ?? "0 8 * * *" } : {}),
    ...(watch ? { watch: { ...watch, everyMinutes: brief.everyMinutes ?? watch.everyMinutes } } : {}),
    ...(watch && finalSteps.length > 0 ? { todoDriven: true } : {}),
    steps: finalSteps,
    sinks: brief.sinks,
    ...(brief.feedBrain ? { feedBrain: true } : {}),
    // A notify-only watch has no step to report from.
    ...(brief.finalStepDigest && finalSteps.length > 0 ? { finalStepDigest: true as const } : {}),
    ...(brief.asks && finalSteps.length > 0 ? { asks: brief.asks } : {}),
  };
}

export interface BuildResult {
  routine?: Routine;
  skills: { name: string; markdown: string }[];
  testError?: { message: string; exitCode?: number };
}

const MAX_AGENT_OUTPUT = 1024 * 1024;

/** The object in the last ```json fence that parses (the agent's output is untrusted, so an
 * index scan rather than a backtracking fence regex — CodeQL js/polynomial-redos). Walks fences
 * from the last one back, since a drafted skill's markdown can itself contain ```json. */
function lastJsonFence(raw: string): Record<string, unknown> | undefined {
  const text = raw.slice(-MAX_AGENT_OUTPUT);
  for (let at = text.lastIndexOf("```json"); at >= 0; at = at === 0 ? -1 : text.lastIndexOf("```json", at - 1)) {
    const bodyStart = text.indexOf("\n", at);
    if (bodyStart < 0) continue;
    // JSON can't hold a raw newline inside a string, so the first "\n```" after the opener is
    // this fence's real closer even when a skill's markdown contains fences of its own.
    const close = text.indexOf("\n```", bodyStart);
    try {
      return parseJsonObject(text.slice(bodyStart + 1, close < 0 ? undefined : close));
    } catch { /* not this fence — try the previous one */ }
  }
  try { return parseJsonObject(unfence(text)); } catch { return undefined; }
}

/** Re-applies `from`'s read-only / fresh-context choices to the same step in `to`, in place, or
 * throws — a restriction is never silently lost or moved. Matched only by an id exactly one step
 * in `to` carries (a guessed position, or a duplicated id, could restrict the wrong step and free
 * the right one). `strict` (the build agent's redraft): a read-only step keeps the brief's pinned
 * agent, and a brief still holding a command/chat step with a restriction fails. Otherwise (a
 * refine) only an unsupported agent is re-pinned. A command/chat match keeps the flags, so
 * parseBrief keeps asking and the save keeps refusing. */
function carryLocks(from: RoutineStep[], to: RoutineStep[], opts: { strict: boolean; clis?: CliName[] }): void {
  from.forEach((b, i) => {
    const want = b as { mode?: unknown; freshContext?: unknown; cli?: CliName; model?: string };
    if (want.mode !== "plan" && want.freshContext !== true) return;
    const what = [want.mode === "plan" ? "read-only" : "", want.freshContext === true ? "fresh-context" : ""].filter(Boolean).join(" and ");
    if (opts.strict && b.kind !== "delegate") throw new Error(`step ${i + 1} is a ${b.kind} step, which can't be ${what} — fix it in the brief first`);
    const hits = b.id ? to.flatMap((a, k) => (a?.id === b.id ? [k] : [])) : [];
    const j = hits.length === 1 ? hits[0]! : -1;
    const a = to[j];
    if (!a || (opts.strict && a.kind !== "delegate")) {
      throw new Error(opts.strict ? `the build agent dropped or duplicated step ${i + 1}'s ${what} setting — build it again`
        : `that change would drop step ${i + 1}'s ${what} setting — turn it off on that step first, or rephrase`);
    }
    const lock = { ...(want.mode === "plan" ? { mode: "plan" as const } : {}), ...(want.freshContext === true ? { freshContext: true as const } : {}) };
    if (a.kind !== "delegate") { to[j] = { ...a, ...lock } as RoutineStep; return; }
    const supported = a.cli === "claude" || a.cli === "codex";
    const repin = lock.mode && (opts.strict ? a.cli !== want.cli && (want.cli !== undefined || !supported) : !supported);
    const { model: _m, cli: _c, ...rest } = a;
    const cli = want.cli ?? (opts.strict ? undefined : PLAN_CLIS.find((c) => opts.clis?.includes(c)));
    to[j] = { ...(repin ? { ...rest, ...(cli ? { cli } : {}), ...(cli && cli === want.cli && want.model ? { model: want.model } : {}) } : a), ...lock };
  });
}

/** The build agent's output contract: the LAST fenced ```json block of its final message,
 * `{ routine, skills? }` or `{ routine, testError }`. The brief's name/sinks/feedBrain override the
 * agent's; the result is validated like any saved routine. */
export function parseBuildResult(text: string, brief: RoutineBrief): BuildResult {
  const parsed = lastJsonFence(text);
  if (!parsed) throw new Error("the build agent didn't return the sprout JSON");
  const te = parsed.testError as Record<string, unknown> | string | undefined;
  if (te) {
    const message = str(te) ? te : str(te.message) ? te.message : "the watch command failed its test";
    const exitCode = !str(te) && typeof te.exitCode === "number" ? te.exitCode : undefined;
    return { skills: [], testError: { message, ...(exitCode !== undefined ? { exitCode } : {}) } };
  }
  const r = parsed.routine as Record<string, unknown> | undefined;
  if (typeof r !== "object" || r === null) throw new Error("the build agent's JSON has no sprout");
  const w = r.watch as Record<string, unknown> | undefined;
  if (!w || w.kind !== "command" || !str(w.command) || !w.command.trim()) throw new Error("the built sprout has no watch command");
  const agentSteps = Array.isArray(r.steps) ? [...r.steps as RoutineStep[]] : brief.steps;
  if (agentSteps !== brief.steps) carryLocks(brief.steps, agentSteps, { strict: true });
  const routine = briefToRoutine(brief, { kind: "command", command: w.command.trim() }, agentSteps);
  // The agent may rewrite steps, never where they run (#1535): only folders the brief's own steps named.
  const folder = (s: RoutineStep): string | undefined => (s.kind !== "chat" && s.project ? s.project : undefined);
  const named = new Set(brief.steps.map(folder));
  const stray = routine.steps.map(folder).find((p) => p !== undefined && !named.has(p));
  if (stray !== undefined) throw new Error(`the build agent moved a step to a folder the brief didn't name: ${JSON.stringify(stray)}`);
  const error = describeRoutineError(routine);
  if (error) throw new Error(`the built sprout is invalid: ${error}`);
  const skills = Array.isArray(parsed.skills)
    ? parsed.skills.flatMap((s) => {
      const k = s as Record<string, unknown> | null;
      return k && str(k.name) && NAME_RE.test(k.name) && str(k.markdown) && k.markdown.trim()
        ? [{ name: k.name, markdown: k.markdown }] : [];
    })
    : [];
  return { routine, skills };
}

export type BuildStage = "sent" | "command" | "tested" | "steps" | "validating";

/** Progress markers the build-routine skill prints (`BEAN-STEP: <stage> …`). */
export function buildStageFromLine(line: string): { stage: BuildStage; detail?: string } | undefined {
  const m = /BEAN-STEP:\s*(command|tested|steps)\b\s*(.*)/.exec(line);
  if (!m) return undefined;
  const detail = m[2]!.trim();
  return { stage: m[1] as BuildStage, ...(detail ? { detail } : {}) };
}
