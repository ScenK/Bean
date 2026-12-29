import { h } from "preact";
import { describe, expect, it, vi } from "vitest";
import type { InteractivePlan } from "@bean/core";
import { buildRows, runAction, type Built, type RowContext } from "../src/mobile/rows.js";
import { delta } from "../src/mobile/screen.js";
import type { Row } from "../src/mobile/wire.js";
import { PlanBar, PlanCard } from "../src/renderer/components/chat/PlanCard.js";
import { TRIM_NOTICE } from "../src/renderer/components/chat/chat-thread.js";
import type { ChatItem } from "../src/renderer/shared/chat-types.js";

type Of<K extends ChatItem["kind"]> = Extract<ChatItem, { kind: K }>;
const ctx = (more: Partial<RowContext> = {}): RowContext => ({
  items: [], busy: false, incognito: false, mode: "bean", clis: ["claude", "codex"], openAgents: [], roster: [], skills: [],
  projects: [{ name: "app", path: "/p/app" }, { name: "lib", path: "/p/lib", skills: ["review"] }],
  runModels: [
    { id: "opus", label: "opus", availableOn: ["claude"], effortsByCli: { claude: { efforts: ["low", "high"], defaultEffort: "high" } } },
    { id: "gpt", label: "gpt", availableOn: ["codex"] },
  ],
  lastUsedModels: {}, delegateCli: "", imageLabels: new Map(), offerLaunch: (projectPath: string) => ({ projectPath, model: "opus", effort: "high" }),
  beanName: "Bean", offline: false, blocked: () => undefined, canForce: true, bots: {}, onSwap: vi.fn(), renderPlan: () => null,
  ...more,
} as unknown as RowContext);
const build = (items: ChatItem[], more: Partial<RowContext> = {}): Built[] => buildRows(ctx({ ...more, items }));
const one = (it: ChatItem, more: Partial<RowContext> = {}): Row => build([it], more)[0]!.row;
const labels = (r: Row): string[] => (r.card?.actions ?? r.actions ?? []).map((a) => a.label);
/** Runs a button of the only row. */
const tap = (it: ChatItem, action: string, more: Partial<RowContext>, values: Record<string, string> = {}): unknown => runAction(build([it], more), it.id, action, values);

describe("messages", () => {
  it("a user message names who it went to and who hasn't read it", () => {
    const base = { kind: "user", id: "u", text: "long prompt", display: "▶ brief" } as const;
    expect(one(base)).toEqual({ id: "u", kind: "me", text: "▶ brief" });
    expect(one({ ...base, beanQueued: true }).pending).toBe("Queued");
    expect(one({ ...base, to: "claude", pending: { claude: "k" } })).toMatchObject({ to: ["claude"], pending: "Not read yet" });
    expect(one({ ...base, targets: ["bean", "claude", "codex"], pending: { codex: "k" } })).toMatchObject({ to: ["bean", "claude", "codex"], pending: "Not read yet: Codex" });
    expect(one({ ...base, pdf: { name: "a.pdf", size: 2048 }, images: ["data:1"], quote: { id: "", from: "user", text: "q" } }))
      .toMatchObject({ file: "a.pdf · 2 KB", images: ["data:1"], quote: { who: "You", text: "q" } });
    // A run's outcome turn: its card already shows it.
    expect(build([{ ...base, display: "📦 Delegate finished" }])).toEqual([]);
  });

  it("a reply carries its steps, images and reactions; one that never loaded is a link", () => {
    const r: Of<"reply"> = { kind: "reply", id: "r", text: "done", agent: "claude", tail: ["Read a"], stepCount: 4, streaming: true, agentImages: ["/t/a.png", "/t/b.png"], images: [{ path: "/t/a.png", dataUrl: "data:a" }] };
    expect(one(r)).toMatchObject({ kind: "say", who: "claude", steps: ["Read a"], stepCount: 4, streaming: true, images: ["data:a"], text: "done\n\n[b.png](file:///t/b.png)" });
    const bean: Of<"reply"> = { kind: "reply", id: "r", text: "hi", target: "t", reactions: ["heart"] };
    expect(one(bean, { onReact: vi.fn() })).toMatchObject({ who: "bean", reactions: ["heart"], reactable: ["thumbs_up", "heart", "thumbs_down", "seedling"] });
    expect(one(bean).reactable).toBeUndefined();
  });

  it("folds posts drained together under one line, and marks where the chat resumed", () => {
    const post = (id: string, more: Partial<Of<"post">> = {}): ChatItem => ({ kind: "post", id, postId: id, sprout: "News", at: "2026-01-02T10:00:00Z", text: id, ...more });
    const rows = build([
      { kind: "user", id: "u", text: "a", at: "2026-01-01T09:00:00Z" }, post("p1", { batch: "b" }), { kind: "working", id: "w", text: "Thinking" }, post("p2", { batch: "b" }),
      post("p3", { postKind: "pulse" }), post("p4", { postKind: "reminder" }),
    ]).map((b) => b.row);
    expect(rows.map((r) => [r.id, r.kind, r.via])).toEqual([
      ["u", "me", undefined], ["batch-b", "divider", undefined], ["gap-p1", "divider", undefined], ["p1", "say", "🌱 News"], ["p2", "say", "🌱 News"], ["w", "working", undefined],
      ["p3", "say", "Bean noticed"], ["p4", "say", undefined],
    ]);
    expect(rows[1]!.text).toBe("While you were away · 2");
  });

  it("a DM line says where it was written; a summary shows nothing", () => {
    const line = { kind: "dm", id: "d", seq: 1, via: "discord", text: "yo" } as const;
    expect(one({ ...line, role: "user", name: "Ann" })).toMatchObject({ kind: "me", via: "Ann · via Discord" });
    expect(one({ ...line, role: "agent", agent: "codex" })).toMatchObject({ kind: "say", who: "codex", via: "via Discord" });
    expect(one({ ...line, role: "status" })).toMatchObject({ kind: "status", text: "yo · via Discord" });
    expect(build([{ kind: "summary", id: "s", text: "x" }])).toEqual([]);
  });
});

describe("status lines", () => {
  const s: Of<"status"> = { kind: "status", id: "s", text: "Oops", tone: "error" };

  it("offer their button only while it applies", () => {
    expect(one({ ...s, text: TRIM_NOTICE }, { beanName: "Mocha" }).text).toContain("Mocha remembers");
    const failed = { ...s, retry: { turn: "u", edit: true as const } };
    expect(labels(one(failed))).toEqual([]);
    expect(labels(one(failed, { retryRowId: "s" }))).toEqual(["Edit & resend"]);
    expect(one(failed, { retryRowId: "s", busy: true }).actions![0]!.blocked).toBe("Bean is still answering.");
    const ended = { ...s, receipt: { sessionId: "x", agent: "claude" as const, label: "l" } };
    expect(labels(one(ended))).toEqual(["Continue live"]);
    expect(labels(one(ended, { openAgents: ["claude"] }))).toEqual([]);
    expect(labels(one(ended, { away: { text: "Open on your Mac." } }))).toEqual([]); // the chat isn't here: a tap would do nothing
    expect(one({ ...ended, exiting: "1" }).actions![0]!.blocked).toContain("Waiting for the agent");
    const leg = { ...s, deliveryRetry: { rowId: "u", agent: "codex" as const } };
    expect(one(leg, { offline: true }).actions![0]).toMatchObject({ label: "Retry", blocked: "Waiting for the core…" });
    expect(labels(one({ ...s, link: { action: "check" } }))).toEqual(["Check again"]);
  });

  it("a blocked button refuses with its reason, a gone one with a plain one", () => {
    const onRetryTurn = vi.fn();
    const failed = { ...s, retry: { turn: "u" } };
    expect(() => tap(failed, "retry", { retryRowId: "s", busy: true, onRetryTurn })).toThrow("still answering");
    expect(() => tap(failed, "retry", { onRetryTurn })).toThrow("can't be done");
    tap(failed, "retry", { retryRowId: "s", onRetryTurn });
    expect(onRetryTurn).toHaveBeenCalledExactlyOnceWith("s");
  });

  it("memory receipts undo until they're settled; moved chats link on", () => {
    const m: Of<"memory"> = { kind: "memory", id: "m", saved: [{ id: "1", text: "likes tea", category: "food" }], state: "saved" };
    expect(one(m)).toMatchObject({ text: "Remembered: likes tea (food)", actions: [{ label: "Undo" }] });
    expect(labels(one({ ...m, state: "kept" }))).toEqual([]);
    expect(one({ ...m, state: "undone" }).text).toBe("Forgot: likes tea (food)");
    expect(one({ kind: "forgot", id: "f", text: "x", state: "error", error: "busy" })).toMatchObject({ tone: "error", text: "🧠 Forgot — x · Couldn't restore: busy", actions: [{ label: "Undo" }] });
    expect(labels(one({ kind: "task-link", id: "t", threadId: "9", title: "T" }))).toEqual(["Open"]);
    const moved: Of<"continued"> = { kind: "continued", id: "c", surface: "discord", conversationId: "1", title: "T" };
    expect(labels(one(moved))).toEqual(["Open thread"]);
    expect(labels(one(moved, { onReconnect: vi.fn() }))).toEqual(["Reconnect here", "View thread"]);
  });

  it("the desktop's bars come last", () => {
    const rows = build([s], { botHeld: "claude", onBotStop: vi.fn(), onBotContinue: vi.fn(), onReopen: vi.fn(), mode: "codex", incognito: true }).map((b) => b.row);
    expect(rows.map((r) => r.id)).toEqual(["s", "bar-reopen", "bar-bot", "bar-record"]);
    expect(labels(rows[2]!)).toEqual(["Stop", "Continue live here"]);
  });
});

describe("confirm cards", () => {
  const settled = (it: ChatItem): void => { const { card } = one(it); expect(card!.state).not.toBe("asks"); expect(card!.actions).toEqual([]); expect(card!.fields).toBeUndefined(); };

  it("a skill run composes the prompt with the extra instructions", () => {
    const it: Of<"proposal"> = { kind: "proposal", id: "p", state: "pending", run: { skillName: "brief", target: "chat", composedPrompt: "do" } as Of<"proposal">["run"] };
    const onConfirm = vi.fn();
    tap(it, "run", { onConfirm }, { extra: " short " });
    expect(onConfirm).toHaveBeenCalledWith("p", "do\n\n## Task\nshort", it.run);
    settled({ ...it, state: "confirmed" });
    settled({ ...it, run: { ...it.run, target: "terminal" } } as ChatItem); // a pre-Terminal-removal card
  });

  it("a note update shows its diff and can be saved as new", () => {
    const it: Of<"note"> = { kind: "note", id: "n", state: "pending", images: ["data:x"], note: { title: "T", body: "B", slug: "s", baseVersion: 2, originalTitle: "Old", added: ["a"], removed: ["b"] } as Of<"note">["note"] };
    const r = one(it);
    expect(r.card).toMatchObject({ title: "Update note", body: "\"Old\" · v2 → v3\n\n```diff\n- b\n+ a\n```" });
    expect(labels(r)).toEqual(["Update", "Save as new note", "Dismiss"]);
    const onNoteSave = vi.fn();
    tap(it, "saveNew", { onNoteSave }, { body: "B2", images: "" });
    expect(onNoteSave).toHaveBeenCalledWith("n", expect.objectContaining({ title: "T", body: "B2" }), true, undefined);
    expect(one(it, { blocked: (op) => (op === "saveNote" ? "too old" : undefined) }).card!.actions.map((a) => a.blocked)).toEqual(["too old", "too old", undefined]);
    settled({ ...it, state: "unknown" });
  });

  it("a skill draft never replaces another skill unannounced", () => {
    const it: Of<"skill"> = { kind: "skill", id: "k", state: "pending", skill: { name: "new", body: "b" } as Of<"skill">["skill"] };
    const skills = [{ name: "taken", description: "" }] as RowContext["skills"];
    const onSkillSave = vi.fn();
    expect(() => tap(it, "save", { skills, onSkillSave }, { name: "taken" })).toThrow("already a skill");
    expect(() => tap(it, "save", { skills, onSkillSave }, { name: "../x" })).toThrow("can't contain");
    expect(() => tap(it, "save", { skills, onSkillSave }, { body: "---\nbrowser: true\n---\nb" })).toThrow("browser");
    tap(it, "save", { skills, onSkillSave }, { name: " ok " });
    expect(onSkillSave).toHaveBeenCalledWith("k", { name: "ok", body: "b" });
    expect(one({ ...it, skill: { ...it.skill, name: "taken" } }, { skills }).card).toMatchObject({ title: "Update skill", sub: "taken · replaces existing" });
    settled({ ...it, state: "saved" });
  });

  it("todo and sprout runs say what holds them and how they ended", () => {
    const t: Of<"todo"> = { kind: "todo", id: "t", state: "pending", todo: { routine: "Fix", text: "bug", ahead: 2, held: { text: "paused", canForce: true } } as Of<"todo">["todo"] };
    expect(labels(one(t))).toEqual(["Run 1 task anyway", "Queue", "Dismiss"]);
    expect(labels(one(t, { canForce: false }))).toEqual(["Run now", "Queue", "Dismiss"]);
    expect(labels(one({ ...t, state: "queued" }))).toEqual(["Run 1 task anyway"]);
    settled({ ...t, state: "done", result: "Finished" });
    const s: Of<"sprout"> = { kind: "sprout", id: "s", state: "pending", plan: { routine: "News", action: "check", actionLine: "Checks once", resultsTo: "this chat" } as Of<"sprout">["plan"] };
    expect(labels(one(s))).toEqual(["Check now", "Cancel"]);
    expect(one(s).card!.body).toBe("Checks once\n\nResults go to this chat");
    settled({ ...s, state: "done", result: "Checked" });
  });

  it("a message goes only to a picked conversation", () => {
    const it: Of<"send"> = { kind: "send", id: "m", state: "pending", card: { id: "c", destination: "team", body: "hey", options: [{ id: "1", surface: "discord", label: "#a" }] } as unknown as Of<"send">["card"] };
    const onSendConfirm = vi.fn();
    expect(() => tap(it, "send", { onSendConfirm })).toThrow("Pick a conversation");
    tap(it, "send", { onSendConfirm }, { destination: "1" });
    expect(onSendConfirm).toHaveBeenCalledWith("m", "1");
    expect(one(it, { bots: { discord: false } }).card!.fields![0]!.options![0]!.detail).toContain("bot is off");
    settled({ ...it, state: "sent" });
  });

  it("signals and sprout drafts", () => {
    const c: Of<"coordination"> = { kind: "coordination", id: "c", state: "pending", card: { id: "1", kind: "signal", action: "clear", title: "Signal x", change: "x goes", lines: ["l"] } as unknown as Of<"coordination">["card"] };
    expect(labels(one(c))).toEqual(["Clear", "Cancel"]);
    expect(one({ ...c, state: "failed", notice: "moved" }).card).toMatchObject({ state: "failed", stateText: "Not changed", body: "moved\n\nx goes\n\nl" });
    const r: Of<"routine"> = { kind: "routine", id: "r", state: "pending", card: { id: "1", name: "News", replaces: "live", how: ["daily"], tellYou: ["here"] } as unknown as Of<"routine">["card"] };
    expect(one(r).card).toMatchObject({ sub: "Replaces «News»" });
    expect(labels(one(r))).toEqual(["Save", "Cancel"]);
    expect(labels(one({ ...r, card: { ...r.card, problem: "no cron" } }))).toEqual(["Cancel"]);
    settled({ ...r, state: "saved" });
  });

  it("a hand-over offer needs an agent", () => {
    const it: Of<"offer"> = { kind: "offer", id: "o", state: "pending", offer: { projectPath: "/p/app", instruction: "go" } as Of<"offer">["offer"] };
    expect(one(it).card).toMatchObject({ icon: "claude", sub: "Claude Code · app · opus · high" });
    expect(one(it, { clis: [] }).card!.actions[0]!.blocked).toContain("No coding agent");
    settled({ ...it, state: "started" });
  });
});

describe("agent runs", () => {
  const d: Of<"delegate"> = { kind: "delegate", id: "d", state: "pending", tail: [], proposal: { projectPath: "/p/app", instruction: "review — the diff", composedPrompt: "P", skillName: "review" } as Of<"delegate">["proposal"] };

  it("the fields follow the picked CLI, and run as shown", () => {
    const b = build([d])[0]!;
    const value = (v: Record<string, string>): Record<string, string> => Object.fromEntries(b.fields!(v).map((f) => [f.id, f.value]));
    expect(b.row.card).toMatchObject({ icon: "claude", title: "the diff", sub: "Claude Code · app · review" });
    expect(b.fields!({})[0]!.options!.map((o) => o.label)).toEqual(["lib", "app", "No project — scratch"]);
    expect(value({})).toEqual({ project: "/p/app", cli: "claude", model: "opus", effort: "high", prompt: "P" });
    expect(value({ cli: "codex", model: "opus", effort: "high" })).toEqual({ project: "/p/app", cli: "codex", model: "gpt", prompt: "P" });
    const onDelegateConfirm = vi.fn();
    tap(d, "start", { onDelegateConfirm }, { project: "", cli: "codex", prompt: "P2" });
    expect(onDelegateConfirm).toHaveBeenCalledWith("d", "P2", { projectPath: "", model: "gpt", cli: "codex" });
    expect(one(d, { clis: [] }).card!.actions[0]!.blocked).toBe("Enable a CLI in Settings");
  });

  it("once started it offers only what its state allows", () => {
    expect(one({ ...d, state: "running", tail: ["Read"] }).card).toMatchObject({ state: "busy", stateText: "Working", steps: [{ text: "Read" }], actions: [{ label: "Cancel" }] });
    const failed: ChatItem = { ...d, state: "failed", error: "boom", final: "I tried", receipt: { label: "l", command: "c", sessionId: "s", agent: "claude" } };
    expect(one(failed, { runAgainCardId: "d" }).card).toMatchObject({ state: "failed", error: "boom", result: "I tried", actions: [{ label: "Continue live" }, { label: "Run again" }] });
    expect(labels(one(failed, { continued: { title: "t" } }))).toEqual([]);
    expect(one({ ...d, state: "failed", completionUnconfirmed: true }).card!.stateText).toBe("Unconfirmed");
    expect(labels(one({ ...d, state: "expired" }, { runAgainCardId: "d" }))).toEqual(["Start again"]);
    expect(one({ ...d, state: "done", result: "R" }, { grantCardId: "d" }).card).toMatchObject({ result: "R", body: expect.stringContaining("Follow-ups") });
  });
});

describe("plans", () => {
  const steps = [{ id: "a", kind: "delegate", cli: "claude", instruction: "build" }, { id: "b", kind: "command", command: "make test" }];
  const p: Of<"plan"> = { kind: "plan", id: "p", state: "pending", plan: { projectPath: "/p/app", steps, noteFinale: { title: "Log" } } as unknown as InteractivePlan };
  const onControl = vi.fn();
  const onReassign = vi.fn(async () => {});
  const onGraduate = vi.fn(async () => undefined as string | undefined);
  // What ChatSession hands the panel.
  const props = (more: Partial<RowContext> = {}, bar?: Of<"plan">): Partial<RowContext> => ({
    renderPlan: (item) => h(PlanCard, { item, projectName: "app", canOpenNote: true, canGraduate: true, onStart: vi.fn(), onCancel: vi.fn(), onContinue: vi.fn(async () => {}), onUndoNote: vi.fn(), onOpenNote: vi.fn(), onGraduate, onSetSchedule: vi.fn() }),
    planBar: bar ? h(PlanBar, { item: bar, agents: ["claude", "codex"], onReassign, onControl }) : null, ...more,
  });
  const at = (run: Record<string, unknown>): Of<"plan"> => ({ ...p, state: "started", planId: "x", run: { generation: 1, cause: "system", stepIndex: 0, steps: [{ id: "a", status: "running", rounds: 1 }, { id: "b", status: "pending", rounds: 0 }], ...run } as unknown as NonNullable<Of<"plan">["run"]> });

  it("starts, and lists its steps", () => {
    const { card } = one(p, props());
    expect(card!.actions.map((a) => a.label)).toEqual(["Start", "Cancel"]);
    expect(card!.steps!.map((s) => s.text)).toEqual(["Claude Code: build", "Check: make test\nif it fails, the plan stops", "Note: Save new note \"Log\""]);
  });

  it("carries the plan bar's controls", () => {
    const running = at({ state: "running" });
    expect(one(running, props({}, running)).card).toMatchObject({ state: "busy", stateText: "Running · step 1 of 2", actions: [{ label: "Pause" }, { label: "Stop" }], steps: [{ state: "now" }, {}, {}] });
    expect(labels(one(running, props()))).toEqual([]); // a reloaded chat controls nothing
    const paused = at({ state: "paused", reassignable: true, reason: "limit", steps: [{ id: "a", status: "failed", rounds: 1 }, { id: "b", status: "pending", rounds: 0 }] });
    expect(labels(one(paused, props({}, paused)))).toEqual(["Retry", "Skip", "Stop", "Use Codex"]);
    const asked = props({ swap: { cli: "codex", generation: 1 } }, paused);
    expect(one(paused, asked).card!.body).toContain("Run step 1 with Codex instead of Claude Code?");
    tap(paused, "swap", asked);
    expect(onReassign).toHaveBeenCalledWith("a", "codex");
    // The plan moved on meanwhile: the question is void.
    expect(labels(one(paused, props({ swap: { cli: "codex", generation: 0 } }, paused)))).toContain("Retry");
    tap(paused, "skip", props({}, paused));
    expect(onControl).toHaveBeenCalledWith("skip");
  });

  it("a finished one can become a sprout", async () => {
    const done = at({ state: "done", stepIndex: null });
    expect(one(done, props()).card).toMatchObject({ state: "done", stateText: "Finished", fields: [{ id: "name", value: "Log" }], actions: [{ label: "Save as Sprout" }] });
    await tap(done, "sprout", props(), { name: "Nightly" });
    expect(onGraduate).toHaveBeenCalledWith("Nightly");
    onGraduate.mockResolvedValueOnce("name taken");
    await expect(tap(done, "sprout", props())).rejects.toThrow("name taken");
  });
});

describe("delta", () => {
  it("sends every id but only the rows that differ", () => {
    const a: Row = { id: "a", kind: "say", text: "x", steps: ["1"] };
    const sent = new Map([["a", a], ["b", { id: "b", kind: "status", text: "y", actions: [{ id: "r", label: "Retry" }] } as Row]]);
    expect(delta(sent, [{ ...a, steps: ["1"] }, { id: "b", kind: "status", text: "y", actions: [{ id: "r", label: "Retry", blocked: "busy" }] }, { id: "c", kind: "me" }]))
      .toMatchObject({ order: ["a", "b", "c"], rows: [{ id: "b" }, { id: "c" }] });
    expect(delta(sent, [{ ...a, steps: undefined }]).rows).toHaveLength(1);
  });
});
