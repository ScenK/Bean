import type { SproutEnd } from "../../src/renderer/components/chat/chat-thread.js";
import type { ChatItem } from "../../src/renderer/shared/chat-types.js";

// The golden transcript's inputs (chat-transcript-golden.test.ts): every ChatItem kind in every state,
// with the fields a save drops, caps or remaps. Ids are unique and fixed.

type Kind = ChatItem["kind"];
type Of<K extends Kind> = Extract<ChatItem, { kind: K }>;
type StateOf<K extends Kind> = Of<K> extends { state: infer S extends string } ? S : never;
type Stateful = { [K in Kind]: [StateOf<K>] extends [never] ? never : K }[Kind];

/** Every state of every stateful kind. */
export const STATES = {
  proposal: ["pending", "confirmed", "cancelled", "expired"],
  delegate: ["pending", "starting", "running", "done", "failed", "cancelled", "dismissed", "expired", "interrupted"],
  note: ["pending", "saving", "saved", "unknown", "dismissed", "expired"],
  skill: ["pending", "saving", "saved", "unknown", "dismissed", "expired"],
  offer: ["pending", "started", "dismissed", "expired"],
  todo: ["pending", "sending", "queued", "running", "done", "dismissed", "expired"],
  sprout: ["pending", "sending", "scheduled", "running", "done", "dismissed", "expired"],
  send: ["pending", "sending", "sent", "unknown", "dismissed", "expired"],
  routine: ["pending", "sending", "saved", "unknown", "dismissed", "expired"],
  coordination: ["pending", "sending", "done", "failed", "unknown", "dismissed", "expired"],
  plan: ["pending", "starting", "started", "cancelled", "expired"],
  memory: ["saved", "undoing", "undone", "kept"],
  forgot: ["saved", "undoing", "restored", "error", "kept"],
} as const satisfies { [K in Stateful]: readonly StateOf<K>[] };

const AT = "2026-12-01T10:00:00.000Z";
const PNG = "data:image/png;base64,AAAA";
const LONG = "x".repeat(20_001); // one past THREAD_TEXT_MAX
const receipt = { label: "claude · abc", command: "claude -r abc", sessionId: "abc", agent: "claude" as const };
const held = { text: "Waiting on ci", on: "ci", canForce: true };
const run = { runId: "run-1" };

/** One item per state: `base` with that state, id `<kind>-<state>`. */
const each = <K extends Stateful>(kind: K, base: Omit<Of<K>, "kind" | "id" | "state">): ChatItem[] =>
  STATES[kind].map((state) => ({ kind, id: `${kind}-${state}`, ...base, state }) as unknown as ChatItem);

const planSteps = [
  { kind: "delegate", id: "build", cli: "claude", instruction: "Build it" },
  { kind: "command", id: "test", command: "pnpm test" },
  { kind: "delegate", id: "check", cli: "codex", instruction: "Check it", checkpoint: "push" },
] satisfies Of<"plan">["plan"]["steps"];
const plan = { projectPath: "/p", steps: planSteps, noteFinale: { title: "Summary" } };
const planRun = {
  generation: 2, stepIndex: 1, cause: "system", active: { kind: "command", command: "pnpm test" },
  steps: [{ id: "build", status: "passed", rounds: 1 }, { id: "test", status: "running", rounds: 1 }, { id: "check", status: "waiting", rounds: 0 }],
} satisfies Partial<Of<"plan">["run"]>;
const PLAN_RUN_STATES = ["running", "paused", "checkpoint", "done", "stopped", "failed", "interrupted"] as const satisfies readonly NonNullable<Of<"plan">["run"]>["state"][];

export const ITEMS: ChatItem[] = [
  // Only the latest summary survives a save.
  { kind: "summary", id: "summary-old", text: "Older summary" },
  { kind: "user", id: "user-typed", text: "hello", source: "typed", at: AT, marker: "[3 hours later]" },
  { kind: "user", id: "user-bean", text: "to Bean", to: "bean" },
  { kind: "user", id: "user-bad-at", text: "no zone", at: "2026-12-01T10:00:00" },
  { kind: "user", id: "user-image", text: "look", images: [PNG] },
  { kind: "user", id: "user-pdf", text: "read this", pdf: { name: "spec.pdf", size: 10 } },
  { kind: "user", id: "user-file", text: "and this", images: [PNG], pdf: { name: "notes.md", size: 10 } },
  { kind: "user", id: "user-long", text: LONG, display: LONG },
  { kind: "user", id: "user-skill", text: "composed prompt", display: "▶ Review", source: "skill" },
  { kind: "user", id: "user-loopback", text: "[delegate result]", display: "📦 Delegate done", source: "loopback" },
  { kind: "user", id: "user-ambient", text: "ambient", source: "ambient" },
  { kind: "user", id: "user-summary", text: "summary", source: "summary" },
  { kind: "user", id: "user-live", text: "fix it", source: "live", to: "claude", live: { session: "s-claude", project: "/p" } },
  { kind: "user", id: "user-pending", text: "and that", source: "live", to: "claude", pending: { claude: "key-1" } },
  { kind: "user", id: "user-bean-queued", text: "waiting", beanQueued: true },
  { kind: "user", id: "user-fan", text: "both of you", targets: ["bean", "claude", "codex"], lives: { claude: { session: "s-claude", project: "/p" }, codex: { session: "s-codex", project: "" } }, pending: { codex: "key-2" } },
  { kind: "user", id: "user-one-target", text: "just codex", targets: ["codex"], lives: { codex: { session: "s-codex", project: "" } } },
  { kind: "user", id: "user-quote-reply", text: "about that", quote: { id: "reply-bean", from: "bean", text: "Hi there" } },
  { kind: "user", id: "user-quote-later", text: "about a later one", quote: { id: "reply-cursor", from: "codex", text: "Looked" } },
  { kind: "user", id: "user-quote-gone", text: "about a trimmed one", quote: { id: "gone", from: "user", text: "Older words" } },
  { kind: "user", id: "user-quote-seed", text: "about a seed", quote: { id: "", from: "seed", text: "Ship the app", excerpt: "You said so" } },

  { kind: "reply", id: "reply-bean", text: "Hi there", at: AT, target: "desktop:user-typed:reply", reactions: ["thumbs_up", "seedling"] },
  { kind: "reply", id: "reply-display", text: "full instruction", display: "short notice" },
  { kind: "reply", id: "reply-image", text: "drew it", images: [{ path: "/tmp/a.png", dataUrl: PNG }] },
  { kind: "reply", id: "reply-long", text: LONG, display: LONG, agent: "claude" },
  { kind: "reply", id: "reply-empty", text: "" },
  { kind: "reply", id: "reply-agent", text: "Done", display: "Working… Done", agent: "claude", at: AT, session: "s-claude", tail: ["Read a.ts"], stepCount: 3, footer: "— turn done (12.3s, $0.04)", turnKey: "live:s-claude:1",
    agentImages: ["/tmp/b.png"], images: [{ path: "/tmp/b.png", dataUrl: PNG }], cursor: { session: "s-claude", anchor: "user-live", seen: ["user-fan", "gone"] } },
  { kind: "reply", id: "reply-cursor", text: "Looked", agent: "codex", cursor: { session: "s-codex", anchor: "gone" } },
  { kind: "reply", id: "reply-cursor-seen", text: "From the start", agent: "opencode", cursor: { seen: ["reply-agent"] } },
  { kind: "reply", id: "reply-streaming", text: "half", agent: "agy", session: "s-agy", tail: ["Bash ls"], stepCount: 1, streaming: true },
  { kind: "working", id: "working-bean", text: "Thinking" },
  { kind: "working", id: "working-agent", text: "Starting", agent: "claude" },

  ...each("proposal", { run: { skillName: "review", projectPath: "/p", composedPrompt: "go", confidence: 1 } }),
  ...each("delegate", {
    proposal: { projectPath: "/p", instruction: "check it", composedPrompt: "go", cli: "claude" }, taskId: "t1", tail: ["Read a.ts"],
    result: "ok", error: "exit 1", final: "last words", agentImages: ["/tmp/c.png"], images: [{ path: "/tmp/c.png", dataUrl: PNG }], effort: "high", receipt,
  }),
  { kind: "delegate", id: "delegate-continued", proposal: { projectPath: "/p", instruction: "more", composedPrompt: "go" }, state: "failed", tail: [], continued: true, completionUnconfirmed: true, error: LONG },
  ...each("note", { note: { title: "Plan", body: "- a", project: "/p", slug: "plan", baseVersion: 2 }, images: [PNG] }),
  ...each("skill", { skill: { name: "review", body: "# Review", updating: false } }),
  ...each("offer", { offer: { projectPath: "/p", instruction: "fix it", cli: "claude" } }),
  ...each("todo", { todo: { routine: "Dev", text: "#1", ahead: 1, held } }),
  { kind: "todo", id: "todo-queued-job", todo: { routine: "Dev", text: "#2" }, state: "queued", jobId: "job-queued", result: "Queued" },
  { kind: "todo", id: "todo-running-job", todo: { routine: "Dev", text: "#3" }, state: "running", jobId: "job-todo" },
  ...each("sprout", { plan: { routine: "Nightly", action: "run", actionLine: "Runs its steps once now", resultsTo: "Home", paused: false, queuesNew: false, held: { text: "Waiting on ci", canForce: true } } }),
  // One running card per way its run can have ended (OUTCOMES).
  ...["ok", "asks", "attention", "failed", "interrupted", "still-running", "no-record"].map((end): ChatItem => ({
    kind: "sprout", id: `sprout-run-${end}`, state: "running", jobId: `job-${end}`,
    plan: { routine: "Nightly", action: "run", actionLine: "Runs its steps once now", resultsTo: "Home", paused: false, queuesNew: false },
  })),
  { kind: "sprout", id: "sprout-check-failed", state: "done", failed: true, result: "Failed", open: { run },
    plan: { routine: "Feed", action: "check", actionLine: "Checks the feed now", resultsTo: "Home", paused: true, queuesNew: true } },
  ...each("send", { card: { id: "c1", destination: "team", body: "hi", pick: "d1", options: [{ id: "d1", surface: "discord", label: "#team", detail: "Server" }] } }),
  ...each("routine", { card: { id: "r1", name: "Nightly", commitment: false, how: ["Every day", "Run it"], tellYou: ["Home"], stops: "Until you turn it off" } }),
  ...each("coordination", { card: { id: "g1", kind: "signal", action: "set", title: "Set ci", change: "red → green", lines: ["Dev can run"] }, notice: "It changed meanwhile" }),
  ...each("plan", { plan }),
  ...PLAN_RUN_STATES.map((state): ChatItem => ({ kind: "plan", id: `plan-run-${state}`, plan, state: "started", planId: `p-${state}`, error: "Not now", note: "Step 1 is done", sprout: "Saved plan", run: { ...planRun, state } })),

  { kind: "status", id: "status-info", text: "Heads up", tone: "info", details: ["one", "two"], open: true },
  { kind: "status", id: "status-done", text: LONG, tone: "done" },
  { kind: "status", id: "status-exiting", text: "Claude ended (2 turns)", tone: "info", receipt: { sessionId: "abc", agent: "claude", label: "claude · abc" }, exiting: "live-1", turnKey: "live:s-claude:end" },
  { kind: "status", id: "status-retry", text: "Bean couldn't answer", tone: "error", retry: { turn: "user-typed", edit: true, doc: "spec.pdf" } },
  { kind: "status", id: "status-delivery", text: "Codex didn't get it", tone: "error", deliveryRetry: { rowId: "user-fan", agent: "codex" } },
  { kind: "status", id: "status-link-open", text: "Linked", tone: "done", link: { action: "open", conversationId: "123" } },
  { kind: "status", id: "status-link-retry", text: "Not linked", tone: "error", link: { action: "retry" } },
  { kind: "status", id: "status-link-check", text: "Unconfirmed", tone: "error", link: { action: "check" } },
  ...each("memory", { saved: [{ id: "m1", text: "likes tea", category: "You" }] }),
  ...each("forgot", { text: "lives in Seattle", row: { id: "m2", text: "lives in Seattle", createdAt: AT, subjectId: "u1" }, error: "It exists again" }),
  { kind: "continued", id: "continued", surface: "discord", conversationId: "123", title: "t".repeat(101) },
  { kind: "task-link", id: "task-link", threadId: "11111111-2222-3333-4444-555555555555", title: "Task" },
  { kind: "post", id: "post-plain", postId: "p1", sprout: "Nightly", at: AT, text: "All good", batch: "b1", reactions: ["heart"] },
  { kind: "post", id: "post-sprout", postId: "p2", sprout: "Nightly", at: AT, text: "All good", postKind: "sprout" },
  { kind: "post", id: "post-pulse", postId: "p3", sprout: "Pulse", at: AT, text: "Still on?", postKind: "pulse", seed: { seedId: "seed-1", seedVersion: 2 } },
  { kind: "post", id: "post-reminder", postId: "p4", sprout: "Reminder", at: AT, text: "Stand up", postKind: "reminder", reactions: ["alarm"] },
  { kind: "dm", id: "dm-user", seq: 1, via: "discord", role: "user", text: "from my phone", at: AT, quote: { id: "reply-bean", from: "bean", text: "Hi there" } },
  { kind: "dm", id: "dm-bean", seq: 2, via: "teams", role: "bean", text: "got it", reactions: ["thumbs_down"] },
  { kind: "dm", id: "dm-bound-user", seq: 3, via: "discord", role: "user", text: "me too", name: "Sam", gen: "g1" },
  { kind: "dm", id: "dm-bound-agent", seq: 4, via: "discord", role: "agent", agent: "codex", text: "Done", gen: "g1", turnKey: "live:s-codex:1" },
  { kind: "dm", id: "dm-bound-status", seq: 5, via: "discord", role: "status", text: "Codex ended", gen: "g1" },
  { kind: "summary", id: "summary-latest", text: "Where we are" },
  // After the summary, so a trim that keeps it shows its place.
  { kind: "user", id: "user-last", text: "go on" },
];

/** The core's record of the runs above: `job-still-running` hasn't ended, `job-no-record` isn't there. */
export const OUTCOMES: (Partial<SproutEnd> & { jobId: string })[] = [
  { jobId: "job-ok", status: "ok", text: "Shipped", open: { run } },
  { jobId: "job-asks", status: "ok", text: "One question", asks: true },
  { jobId: "job-attention", status: "needs-attention", text: "Look at this" },
  { jobId: "job-failed", status: "failed" },
  { jobId: "job-interrupted", status: "interrupted", text: "Restarted" },
  { jobId: "job-still-running" },
  { jobId: "job-todo", status: "ok", text: "Done", open: { work: "w1" } },
  { jobId: "job-queued", status: "failed", text: "Broke" },
];

/** Saved rows a restore drops, or strips of their bad fields. */
export const MALFORMED: unknown[] = [
  null, "text", { kind: "user", text: "no id" }, { kind: "later-kind", id: "x1" },
  { kind: "user", id: "x2", text: "repeated target", targets: ["claude", "claude"] },
  { kind: "user", id: "x3", text: "stamp for an agent it wasn't sent to", targets: ["bean", "claude"], lives: { codex: { session: "s", project: "" } } },
  { kind: "user", id: "x4", text: "unknown agent", to: "gemini", live: { session: "s", project: "" } },
  { kind: "user", id: "x5", text: "bad quote and time", quote: { id: "x4", from: "nobody", text: "?" }, at: "yesterday" },
  { kind: "reply", id: "x6", text: "bad cursor, images and reactions", agent: "claude", cursor: { anchor: 5 }, agentImages: ["relative.png"], reactions: ["shush"], target: "" },
  { kind: "reply", id: "x7", text: "Bean has no cursor", cursor: { anchor: "x4" } },
  { kind: "plan", id: "x8", plan: {}, state: "started" },
  { kind: "continued", id: "x9", surface: "teams", conversationId: "1", title: "t" },
  { kind: "task-link", id: "x10", threadId: "4b33a5fb-dfbf-241c-ba3c-4b234da5abbf", title: "Home" },
  { kind: "post", id: "x11", postId: "p", sprout: "s", at: "a", text: "extra keys", postKind: "other", seed: { seedId: "s", seedVersion: 1 }, evil: true },
  { kind: "dm", id: "x12", seq: 1.5, via: "discord", role: "user", text: "bad seq" },
  { kind: "summary", id: "x13", text: "" },
];
