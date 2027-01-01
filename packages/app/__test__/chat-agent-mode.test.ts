// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { HOME_THREAD_ID, type ChatTurn, type LiveCli } from "@bean/core";
import {
  AGENT_FINAL_CHARS, TAIL_LINES, agentStates, alsoWorking, stopWho, applyLiveEvent, consumeLive, canContinueLive, chatHeader, chatTurns, liveModelKey, liveProjectKey, offerAgent, offerLaunch,
  turnFooter, validModel, validProject, projectGate, projectPickerOptions, projectPathOf, type ProjectState, handoffItems, nextImageNumber, mappedImageLabels, removeImageLabel, IMAGE_NOT_HANDED, pdfNotHanded,
} from "../src/renderer/components/chat/agent-mode.js";
import { stagedRefs } from "../src/renderer/components/chat/staged-images.js";
import { continueCopy } from "../src/renderer/components/chat/ContinueDiscord.js";
import { routeOf, mentionInsert, mentionMenu, mentionPick, mentionTokenAnywhere, parseMentions } from "../src/renderer/components/chat/mentions.js";
import { buildHandoff, HANDOFF_CAPS } from "@bean/core/handoff";
import { MEMORY_LOOPBACK_CHARS } from "@bean/core/prompt";
import { ChatWindow } from "../src/renderer/components/chat/ChatWindow.js";
import { AGENT_NAMES } from "../src/renderer/shared/AgentAvatar.js";
import { DOC_NO_PATH, type AgentId, type ChatItem } from "../src/renderer/shared/chat-types.js";
import { normalizeForSave, restoreItems } from "../src/renderer/components/chat/chat-thread.js";
import type { LiveEvent } from "@bean/host";
import type { DelegateEvent } from "@bean/host";
import { LOCAL_CORE, roomBean } from "./room-bean.js";

let n = 0;
const id = (): string => `t${++n}`;

describe("agent-mode helpers", () => {
  it("chatHeader shows whoever is answering: Bean's own turn, else the live agent, else Bean (#794)", () => {
    const bean = { status: "idle" as const, model: "gpt-5" };
    expect(chatHeader(bean)).toEqual({ agent: "bean", status: "idle", model: "gpt-5" });
    expect(chatHeader({ ...bean, live: { agent: "claude", model: "opus", busy: true } })).toEqual({ agent: "claude", status: "working", model: "opus" });
    expect(chatHeader({ ...bean, live: { agent: "codex", model: "o3", busy: false } })).toEqual({ agent: "codex", status: "idle", model: "o3" });
    expect(chatHeader({ ...bean, live: { agent: "codex", busy: false, stopping: true } })).toEqual({ agent: "codex", status: "working" });
    expect(chatHeader({ ...bean, live: { agent: "opencode", busy: false } })).toEqual({ agent: "opencode", status: "idle" });
    expect(chatHeader({ status: "working", model: "gpt-5", live: { agent: "claude", busy: false } })).toEqual({ agent: "bean", status: "working", model: "gpt-5" });
    expect(chatHeader({ ...bean, status: "error", live: undefined })).toEqual({ agent: "bean", status: "error", model: "gpt-5" });
  });
  it("routes an @agent anywhere (#1512): bare switch, switch + ask, mention before slash, mid-sentence, several fan out", () => {
    const r = (t: string, mode: AgentId = "bean") => { const { to, ask, switches, bare } = routeOf(t, mode); return { to, ask, switches, bare }; };
    expect(r("@claude")).toEqual({ to: ["claude"], ask: "", switches: true, bare: true });
    expect(r("  @claude fix X\nplease")).toEqual({ to: ["claude"], ask: "fix X\nplease", switches: true, bare: false });
    expect(r("@bean hi", "codex")).toEqual({ to: ["bean"], ask: "hi", switches: true, bare: false });
    expect(r("@Agy fix X")).toEqual({ to: ["agy"], ask: "fix X", switches: true, bare: false });
    expect(r("@codex /review the diff")).toEqual({ to: ["codex"], ask: "/review the diff", switches: true, bare: false });
    expect(r("帮我看看 @claude")).toEqual({ to: ["claude"], ask: "帮我看看", switches: true, bare: false });
    expect(r("have @claude research it")).toEqual({ to: ["claude"], ask: "have @claude research it", switches: true, bare: false });
    // Several take over from Bean only, the first of them; a bare list holds for a message.
    expect(r("帮我拟定5条例子 ,@claude,@codex,@agy")).toEqual({ to: ["claude", "codex", "agy"], ask: "帮我拟定5条例子", switches: true, bare: false });
    expect(r("@claude @codex fix it", "agy")).toMatchObject({ switches: false });
    expect(r("@claude @bean fix it")).toMatchObject({ switches: false });
    expect(r("＠claude ＠codex fix it")).toEqual({ to: ["claude", "codex"], ask: "fix it", switches: true, bare: false });
    expect(r("@claude @codex")).toEqual({ to: ["claude", "codex"], ask: "", switches: false, bare: true });
    // Not mentions: plain text to the addressee.
    expect(r("@claudex", "codex")).toEqual({ to: ["codex"], ask: "@claudex", switches: false, bare: false });
    expect(r("mail me@claude.ai")).toEqual({ to: ["bean"], ask: "mail me@claude.ai", switches: false, bare: false });
    expect(r("/claude")).toEqual({ to: ["bean"], ask: "/claude", switches: false, bare: false });
    expect(routeOf("fix it", "codex").mentioned).toBe(false);
    expect(routeOf("@codex fix it", "codex")).toMatchObject({ mentioned: true, switches: false });
  });

  it("the @ menu: the anywhere token before the caret, Bean + installed agents by id or name, picks keep the draft", () => {
    expect(mentionTokenAnywhere("@co", 3)).toBe("@co");
    expect(mentionTokenAnywhere("@co fix", 3)).toBe("@co");
    expect(mentionTokenAnywhere("tell @cl", 8)).toBe("@cl");
    expect(mentionTokenAnywhere("例子,@cl", 6)).toBe("@cl");
    expect(mentionTokenAnywhere("a@b", 3)).toBe("");
    expect(mentionTokenAnywhere("hi", 2)).toBe("");
    expect(mentionMenu("＠co", ["codex"]).map((e) => e.agent)).toEqual(["codex"]);
    const names = (t: string, agents: LiveCli[]): string[] => mentionMenu(t, agents).map((e) => e.agent);
    expect(names("@", ["claude"])).toEqual(["bean", "claude"]);
    expect(names("@c", ["claude", "codex"])).toEqual(["claude", "codex"]);
    expect(names("@anti", ["agy"])).toEqual(["agy"]);
    expect(names("@co", ["claude"])).toEqual([]);
    expect(names("co", ["codex"])).toEqual([]);
    expect(mentionMenu("@cod", ["codex"])).toEqual([{ agent: "codex", command: "@codex", caption: "Codex" }]);
    expect(mentionPick("@co fix it", "@co", "@codex")).toBe("@codex fix it");
    expect(mentionInsert("ask @cl now", 7, "@cl", "@claude")).toEqual({ value: "ask @claude now", caret: 12 });
  });

  it("parseMentions (#1509): anywhere @agent outside code and quotes; ask drops only edge clusters", () => {
    const who = (t: string): string[] => parseMentions(t).recipients;
    const ask = (t: string): string => parseMentions(t).ask;
    // Leading, middle, trailing.
    expect(parseMentions("@claude fix X")).toEqual({ recipients: ["claude"], ask: "fix X", sticky: true, spans: [{ start: 0, end: 7, agent: "claude" }] });
    expect(parseMentions("have @claude research it")).toEqual({ recipients: ["claude"], ask: "have @claude research it", sticky: true, spans: [{ start: 5, end: 12, agent: "claude" }] });
    expect(parseMentions("review the diff @Codex")).toEqual({ recipients: ["codex"], ask: "review the diff", sticky: true, spans: [{ start: 16, end: 22, agent: "codex" }] });
    // Comma-separated (`,` / `，` / `、`) and conjunction-joined clusters.
    expect(parseMentions("@claude, @codex fix it")).toMatchObject({ recipients: ["claude", "codex"], ask: "fix it", sticky: false });
    expect(parseMentions("@claude，@codex：修一下")).toMatchObject({ recipients: ["claude", "codex"], ask: "修一下" });
    expect(parseMentions("@claude、@agy、@opencode 看看")).toMatchObject({ recipients: ["claude", "agy", "opencode"], ask: "看看" });
    // Only punctuation separates a cluster: a word between mentions keeps the rest verbatim.
    expect(parseMentions("@claude 跟 @codex 确认后再发布")).toMatchObject({ recipients: ["claude", "codex"], ask: "跟 @codex 确认后再发布" });
    expect(ask("compare notes and @claude, @codex")).toBe("compare notes and");
    // CJK-adjacent stays interior verbatim; full-width ＠.
    expect(parseMentions("请@claude和@codex看一下")).toEqual({
      recipients: ["claude", "codex"], ask: "请@claude和@codex看一下", sticky: false,
      spans: [{ start: 1, end: 8, agent: "claude" }, { start: 9, end: 15, agent: "codex" }],
    });
    expect(parseMentions("＠Claude 帮我看")).toMatchObject({ recipients: ["claude"], ask: "帮我看", spans: [{ start: 0, end: 7, agent: "claude" }] });
    // Duplicates: every span kept, recipients deduped in first-seen order.
    const dup = parseMentions("@codex then @claude then @codex again");
    expect(dup.recipients).toEqual(["codex", "claude"]);
    expect(dup.spans.map((s) => s.agent)).toEqual(["codex", "claude", "codex"]);
    expect(dup.ask).toBe("then @claude then @codex again");
    expect(parseMentions("@claude @claude hi")).toMatchObject({ recipients: ["claude"], ask: "hi", sticky: true });
    // Bare single vs bare multi.
    expect(parseMentions("  @claude  ")).toMatchObject({ recipients: ["claude"], ask: "", sticky: true });
    expect(parseMentions("@claude @codex")).toMatchObject({ recipients: ["claude", "codex"], ask: "", sticky: false });
    // Escapes: not a mention, backslash stripped from the ask.
    expect(parseMentions("tell \\@claude hi")).toEqual({ recipients: [], ask: "tell @claude hi", sticky: false, spans: [] });
    expect(parseMentions("@codex ask \\＠agy too")).toMatchObject({ recipients: ["codex"], ask: "ask ＠agy too" });
    // No mentions.
    expect(parseMentions("  plain text  ")).toEqual({ recipients: [], ask: "plain text", sticky: false, spans: [] });
    expect(parseMentions("@someone hi")).toEqual({ recipients: [], ask: "@someone hi", sticky: false, spans: [] });
    // Negatives: emails, paths, hyphenated / dotted / longer names.
    for (const t of ["user@claude.ai", "see @codex/cli", "@claude-foo", "@claude.ai", "@claudette", "@claude_x", "x_@claude"]) expect(who(t)).toEqual([]);
    expect(who("@claude. thanks")).toEqual(["claude"]);
    expect(who("(@claude)")).toEqual(["claude"]);
    // Code and quotes.
    expect(who("run `@claude` now")).toEqual([]);
    expect(who("run ``a ` @claude`` now @codex")).toEqual(["codex"]);
    expect(who("```ts\n@claude\n```\n@codex go")).toEqual(["codex"]);
    expect(who("~~~\n@claude\n~~~~\n@agy go")).toEqual(["agy"]);
    expect(who("````\n```\n@claude\n````")).toEqual([]);
    expect(who("@codex look:\n```\n@claude")).toEqual(["codex"]);
    expect(who("@codex `unterminated @claude")).toEqual(["codex"]);
    expect(who("```@claude``` ask @codex")).toEqual(["codex"]);
    expect(who("a `b\n```\n@claude` x\n```")).toEqual([]);
    expect(who("a `b\n> @claude ` x")).toEqual([]);
    expect(who("> @claude said\n@codex reply")).toEqual(["codex"]);
    expect(who("  > @claude")).toEqual([]);
    expect(ask("@codex check `@claude` usage")).toBe("check `@claude` usage");
  });

  it("mentionTokenAnywhere (#1509): opens after punctuation, CJK and ＠; closed in code or mid-identifier", () => {
    const tok = (v: string): string => mentionTokenAnywhere(v, v.length);
    expect(tok("@")).toBe("@");
    expect(tok("tell @cl")).toBe("@cl");
    expect(tok("hi,@co")).toBe("@co");
    expect(tok("(@a")).toBe("@a");
    expect(tok("请@cl")).toBe("@cl");
    expect(tok("你好＠co")).toBe("＠co");
    expect(mentionTokenAnywhere("@co fix", 3)).toBe("@co");
    expect(tok("a@b")).toBe("");
    expect(tok("user@claude")).toBe("");
    expect(tok("\\@cl")).toBe("");
    expect(tok("@claude-")).toBe("");
    expect(tok("hi")).toBe("");
    expect(tok("run `@cl")).toBe("");
    expect(tok("run ``x ` @cl")).toBe("");
    expect(tok("```\n@cl")).toBe("");
    expect(tok("> @cl")).toBe("");
    expect(tok("`code` @cl")).toBe("@cl");
    expect(tok("```\nx\n```\n@cl")).toBe("@cl");
  });

  it("multi-agent helpers (#1453): Esc Esc's target, @ menu badges, the concurrent notice", () => {
    const open = (...xs: Array<[LiveCli, boolean]>) => xs.map(([agent, busy]) => ({ agent, busy }));
    // The addressee's own turn first, else the one agent working, else Bean's turn; several elsewhere = none.
    expect(stopWho("claude", open(["claude", true], ["codex", true]), false)).toBe("claude");
    expect(stopWho("bean", open(["codex", true]), true)).toBe("bean");
    expect(stopWho("claude", open(["claude", false], ["codex", true]), false)).toBe("codex");
    expect(stopWho("bean", open(["claude", true], ["codex", true]), false)).toBeUndefined();
    expect(stopWho("claude", open(["claude", false], ["codex", true], ["agy", true]), true)).toBe("bean");
    expect(stopWho("bean", [], false)).toBeUndefined();
    const items: ChatItem[] = [{ kind: "user", id: "u", text: "hi", to: "agy", live: { session: "ag-1", project: "" } }];
    expect(agentStates(["claude", "codex", "agy", "opencode"], open(["claude", true], ["codex", false]), items, new Set(), ""))
      .toEqual({ claude: "working", codex: "open", agy: "resumable", opencode: "new" });
    expect(agentStates(["agy"], [], items, new Set(["agy"]), "")).toEqual({ agy: "new" });
    // Recorded in another project than the chat's: the next send starts fresh, so the badge says new.
    expect(agentStates(["agy"], [], items, new Set(), "/p")).toEqual({ agy: "new" });
    const unpinned: ChatItem[] = [{ kind: "status", id: "s", text: "ended", tone: "info", receipt: { sessionId: "ag-2", agent: "agy", label: "l" } }];
    expect(agentStates(["agy"], [], unpinned, new Set(), "")).toEqual({ agy: "new" });
    expect(agentStates(["agy"], [], unpinned, new Set(), "/p")).toEqual({ agy: "resumable" });
    expect(mentionMenu("@", ["claude"], { claude: "working" })).toEqual([
      { agent: "bean", command: "@bean", caption: "Bean" }, { agent: "claude", command: "@claude", caption: "Claude Code", state: "working" },
    ]);
    expect(alsoWorking("claude", open(["claude", true], ["codex", true]))).toBe("Codex is also working in this project.");
    expect(alsoWorking("claude", open(["codex", true], ["agy", true]))).toBe("Codex and Antigravity are also working in this project.");
    expect(alsoWorking("bean", open(["codex", true]))).toBeUndefined();
    expect(alsoWorking("claude", open(["codex", false]))).toBeUndefined();
  });

  it("an offer starts Claude Code when enabled, else the first enabled live agent", () => {
    expect(offerAgent(["codex", "claude"])).toBe("claude");
    expect(offerAgent(["opencode", "codex"])).toBe("codex");
    expect(offerAgent([])).toBeUndefined();
  });

  it("maps agent finals into Bean's history as [Agent] <result>, capped; streaming bubbles stay out", () => {
    const items: ChatItem[] = [
      { kind: "user", id: "u1", text: "hi", source: "typed" },
      { kind: "reply", id: "r1", text: "hello" },
      { kind: "user", id: "u2", text: "fix X", source: "live" },
      { kind: "reply", id: "r2", text: `${"h".repeat(AGENT_FINAL_CHARS)}${"t".repeat(8000)}`, agent: "claude", session: "s1" },
      { kind: "reply", id: "r3", text: "", agent: "claude", session: "s1", streaming: true, tail: ["Read a.ts"] },
    ];
    const turns = chatTurns(items);
    expect(turns.map((t) => t.role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(turns[2]).toMatchObject({ content: "fix X", source: "live" });
    // Past AGENT_FINAL_CHARS: 60/40 head+tail inside the cap, the exact omitted count between.
    const final = turns[3]!.content.slice("[Claude Code] ".length);
    expect(final.length).toBeLessThanOrEqual(AGENT_FINAL_CHARS);
    const [head, marker, tail] = final.split("\n");
    const kept = head!.length + tail!.length;
    expect(marker).toBe(`…[${AGENT_FINAL_CHARS + 8000 - kept} chars omitted]`);
    expect(head).toBe("h".repeat(Math.floor(kept * 0.6)));
    expect(tail).toBe("t".repeat(kept - head!.length));
    // Close-time transcript: typed steering is citable, a composed skill prompt is not, and an
    // agent final is short context; user turns keep their id.
    const memory = chatTurns([...items, { kind: "user", id: "u3", text: "composed", display: "/review", source: "live" }], { memory: true });
    expect(memory.slice(0, 3)).toEqual([
      { role: "user", content: "hi", source: "typed", id: "u1" },
      { role: "assistant", content: "hello" },
      { role: "user", content: "fix X", source: "typed", id: "u2" },
    ]);
    expect(memory[3]!.content.length).toBe("[Claude Code] ".length + 1000 + 1);
    expect(memory[4]).toEqual({ role: "user", content: "composed", source: "skill", id: "u3" });
  });

  it("caps a loopback turn at MEMORY_LOOPBACK_CHARS in the memory transcript only (#1507)", () => {
    const text = "d".repeat(MEMORY_LOOPBACK_CHARS + 500);
    const items: ChatItem[] = [{ kind: "user", id: "l1", text, display: "📦 Delegate finished", source: "loopback" }];
    expect(chatTurns(items)[0]!.content).toBe(text);
    const [memory] = chatTurns(items, { memory: true });
    expect(memory!.content.length).toBe(MEMORY_LOOPBACK_CHARS);
    expect(memory).toMatchObject({ source: "loopback", id: "l1" });
  });

  it("a reopened chat's loopback (source dropped on restore) is still capped in the memory transcript (#1507)", () => {
    const text = "d".repeat(MEMORY_LOOPBACK_CHARS + 500);
    const saved = normalizeForSave([
      { kind: "user", id: "l1", text, display: "📦 Delegate failed", source: "loopback" },
    ]);
    const restored = restoreItems(saved);
    const memory = chatTurns([...restored, { kind: "user", id: "u2", text: "thanks", source: "typed" }], { memory: true });
    expect(memory[0]!.content.length).toBe(MEMORY_LOOPBACK_CHARS);
    expect(memory[1]).toEqual({ role: "user", content: "thanks", source: "typed", id: "u2" });
  });

  it("maps every card to one record line from its state (#941); none in the memory transcript or a handoff", () => {
    const plan = { routine: "pr-digest", action: "run" as const, actionLine: "Runs its steps once now", resultsTo: "this chat", paused: false, queuesNew: false };
    const sprout = (patch: Partial<Extract<ChatItem, { kind: "sprout" }>>): ChatItem => ({ kind: "sprout", id: "s", plan, state: "pending", ...patch });
    const items: ChatItem[] = [
      { kind: "user", id: "u1", text: "run the pr digest", source: "typed" },
      sprout({}),
      sprout({ state: "running", jobId: "j" }),
      sprout({ state: "done", jobId: "j", result: "Finished" }),
      sprout({ state: "done", jobId: "j", result: "Failed" }),
      sprout({ state: "done", result: "Didn't start: busy" }),
      sprout({ state: "done", plan: { ...plan, action: "check" }, result: "nothing new" }),
      sprout({ state: "done", plan: { ...plan, action: "check" }, result: "feed unreachable", failed: true }),
      sprout({ state: "done", jobId: "j", result: "Started — see the Dashboard for how it went" }),
      { kind: "todo", id: "t", todo: { routine: "fixer", text: "SECRET todo text" }, state: "done", jobId: "j", result: "Needs attention" },
      { kind: "note", id: "n", note: { title: "SECRET title", body: "SECRET body" }, state: "saved" },
      { kind: "skill", id: "k", skill: { name: "summarize", body: "SECRET", updating: false }, state: "pending" },
      { kind: "send", id: "x", card: { id: "c", destination: "SECRET place", body: "SECRET", options: [] }, state: "sent" },
      { kind: "routine", id: "w", card: { id: "c", name: "album-watch", ask: "SECRET ask", commitment: true, how: ["SECRET"], tellYou: ["Home"] }, state: "saved" },
      { kind: "routine", id: "w2", card: { id: "c2", name: "bad-watch", commitment: false, how: [], tellYou: [], problem: "SECRET reason" }, state: "pending" },
      { kind: "proposal", id: "p", run: { skillName: "review", projectPath: "/SECRET/path" } as never, state: "confirmed" },
      { kind: "delegate", id: "d", proposal: { projectPath: "/SECRET", instruction: "SECRET", composedPrompt: "SECRET" }, state: "done", tail: [], result: "SECRET" },
      { kind: "offer", id: "o", offer: { projectPath: "/SECRET", instruction: "SECRET" }, state: "expired" },
      { kind: "user", id: "u2", text: "tell me when it's done", source: "typed" },
    ];
    const records = chatTurns(items).filter((t) => t.role === "assistant").map((t) => t.content);
    expect(records).toEqual([
      '[card: sprout "pr-digest" — pending]',
      '[card: sprout "pr-digest" — running]',
      '[card: sprout "pr-digest" — finished]',
      '[card: sprout "pr-digest" — failed]',
      '[card: sprout "pr-digest" — didn\'t start]',
      '[card: sprout "pr-digest" — checked]',
      '[card: sprout "pr-digest" — failed]',
      '[card: sprout "pr-digest" — unknown]',
      '[card: todo "fixer" — needs attention]',
      "[card: note — saved]",
      '[card: skill "summarize" — pending]',
      "[card: send — sent]",
      '[card: sprout draft "album-watch" — saved]',
      '[card: sprout draft "bad-watch" — failed]',
      '[card: run "review" — started]',
      "[card: delegate — finished]",
      "[card: live session — expired]",
    ]);
    for (const r of records) expect(r).not.toContain("SECRET");
    expect(chatTurns(items, { memory: true }).filter((t) => t.role === "assistant")).toEqual([]);
    expect(handoffItems(items).every((it) => it.role === "user")).toBe(true);
  });

  it("streams output into one bubble per turn and closes it on the turn result", () => {
    const ev = (e: Partial<LiveEvent> & { type: LiveEvent["type"] }): LiveEvent => ({ sessionId: "s1", agent: "codex", seq: 1, ...e } as LiveEvent);
    let items = applyLiveEvent([], ev({ type: "started", projectPath: "/p", handedOver: 0 }), id);
    // Prose shows in the bubble; only `▸ tool` parts go to the collapsed steps.
    items = applyLiveEvent(items, ev({ type: "text", text: "Checking." }), id);
    items = applyLiveEvent(items, ev({ type: "output", line: "Checking. · ▸ Bash" }), id);
    items = applyLiveEvent(items, ev({ type: "output", line: "Checking." }), id);
    expect(items[0]).toMatchObject({ text: "", display: "Checking.", tail: ["▸ Bash"], streaming: true });
    items = applyLiveEvent(items, ev({ type: "text", text: "Done." }), id);
    items = applyLiveEvent(items, ev({ type: "turn", result: "Done.", durationMs: 12_300, costUsd: 0.04 }), id);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "reply", agent: "codex", text: "Done.", display: "Checking.\n\nDone.", tail: ["▸ Bash"], streaming: false, footer: "— turn done (12.3s, $0.04)" });
    // Next turn's output opens a new bubble; ending the session closes it.
    items = applyLiveEvent(items, ev({ type: "output", line: "▸ shell" }), id);
    items = applyLiveEvent(items, ev({ type: "ended", reason: "stopped" }), id);
    expect(items[1]).toMatchObject({ streaming: false, footer: "— turn interrupted", stepCount: 1 });
    expect(turnFooter({ failed: "boom" })).toBe("— turn failed: boom");
  });

  it("keeps tail capped at TAIL_LINES while stepCount tracks the real total", () => {
    const ev = (line: string): LiveEvent => ({ sessionId: "s1", agent: "agy", seq: 1, type: "output", line } as LiveEvent);
    let items = applyLiveEvent([], { sessionId: "s1", agent: "agy", seq: 1, type: "started", projectPath: "/p", handedOver: 0 } as LiveEvent, id);
    const total = TAIL_LINES + 5;
    for (let i = 1; i <= total; i++) items = applyLiveEvent(items, ev(`▸ tool_${i}`), id);
    const reply = items[0] as Extract<ChatItem, { kind: "reply" }>;
    expect(reply.stepCount).toBe(total);
    expect(reply.tail).toHaveLength(TAIL_LINES);
    expect(reply.tail![0]).toBe("▸ tool_6");
    expect(reply.tail!.at(-1)).toBe(`▸ tool_${total}`);
  });

  it("doesn't duplicate multi-step prose when agy's turn result joins the same steps with single newlines", () => {
    const ev = (e: Partial<LiveEvent> & { type: LiveEvent["type"] }): LiveEvent => ({ sessionId: "s1", agent: "agy", seq: 1, ...e } as LiveEvent);
    let items = applyLiveEvent([], ev({ type: "started", projectPath: "/p", handedOver: 0 }), id);
    items = applyLiveEvent(items, ev({ type: "text", text: "Waiting on build." }), id);
    items = applyLiveEvent(items, ev({ type: "text", text: "Build passed.\n\nAll done." }), id);
    items = applyLiveEvent(items, ev({ type: "turn", result: "Waiting on build.\nBuild passed.\n\nAll done.\n", durationMs: 5000 }), id);
    expect(items[0]).toMatchObject({
      display: "Waiting on build.\n\nBuild passed.\n\nAll done.",
      text: "Waiting on build.\nBuild passed.\n\nAll done.\n",
      streaming: false,
    });
    // Genuine new text in the final result still appends.
    let items2 = applyLiveEvent([], ev({ type: "started", projectPath: "/p", handedOver: 0 }), id);
    items2 = applyLiveEvent(items2, ev({ type: "text", text: "Working on it." }), id);
    items2 = applyLiveEvent(items2, ev({ type: "turn", result: "Final answer.", durationMs: 1000 }), id);
    expect(items2[0]).toMatchObject({ display: "Working on it.\n\nFinal answer.", text: "Final answer." });
  });

  it("an interrupted turn closes its bubble with the partial text kept; turn-start changes nothing", () => {
    const ev = (e: Partial<LiveEvent> & { type: LiveEvent["type"] }): LiveEvent => ({ sessionId: "s1", agent: "claude", seq: 1, ...e } as LiveEvent);
    let items = applyLiveEvent([], ev({ type: "started", projectPath: "/p", handedOver: 0 }), id);
    items = applyLiveEvent(items, ev({ type: "turn-start" }), id);
    items = applyLiveEvent(items, ev({ type: "text", text: "Half an ans" }), id);
    items = applyLiveEvent(items, ev({ type: "output", line: "▸ Bash" }), id);
    items = applyLiveEvent(items, ev({ type: "turn", result: "", durationMs: 900, interrupted: true }), id);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ display: "Half an ans", tail: ["▸ Bash"], streaming: false, footer: "— turn interrupted" });
    // Interrupted wins over failed (a killed per-turn child can carry both shapes).
    expect(turnFooter({ interrupted: true, failed: "codex exited with code 143" })).toBe("— turn interrupted");
  });

  it("the handoff row's lines are the exact bounded text the agent got, truncation marked", () => {
    const items: ChatItem[] = [
      { kind: "user", id: "u1", text: "a", to: "codex" },
      { kind: "reply", id: "r1", text: "b".repeat(HANDOFF_CAPS.itemChars + 500), agent: "codex", session: "s" },
    ];
    const r = buildHandoff(handoffItems(items), "go");
    if ("error" in r) throw new Error(r.error);
    expect(r.lines).toEqual(["User → Codex: a", expect.stringMatching(/^Codex: b+\n… \[\d+ chars omitted\] …\nb+$/)]);
    expect(r.prompt).toContain(r.lines.join("\n\n"));
  });
});

// ChatWindow end to end against a fake window.bean.
describe("consumeLive (#746)", () => {
  const user = (id: string, pending?: string, agent: LiveCli = "claude"): ChatItem => ({ kind: "user", id, text: id, source: "live", ...(pending ? { pending: { [agent]: pending } } : {}) });
  const reply = (id: string, extra: Partial<Extract<ChatItem, { kind: "reply" }>> = {}): ChatItem =>
    ({ kind: "reply", id, text: "", agent: "claude", session: "s1", tail: [], streaming: true, ...extra });
  const ids = (items: ChatItem[]): string[] => items.map((it) => it.id);

  it("splits an open bubble above the picked-up row: kept with no footer, the Working bubble reopens below", () => {
    const out = consumeLive([user("a"), reply("r1", { display: "prose", tail: ["▸ Bash"] }), user("b", "k")], "s1", "k", "claude", 1, "r2");
    expect(ids(out)).toEqual(["a", "r1", "b", "r2"]);
    expect(out[1]).toMatchObject({ display: "prose", tail: ["▸ Bash"], streaming: false, text: "" });
    expect(out[1]).not.toHaveProperty("footer");
    expect(out[2]).not.toHaveProperty("pending");
    expect(out[3]).toMatchObject({ kind: "reply", streaming: true, session: "s1" });
  });

  it("drops an empty open bubble above the row; one already below it stays (idle send)", () => {
    expect(ids(consumeLive([reply("r1"), user("b", "k")], "s1", "k", "claude", 1, "r2"))).toEqual(["b", "r2"]);
    const idle = [user("b", "k"), reply("r1")];
    const out = consumeLive(idle, "s1", "k", "claude", 1, "r2");
    expect(ids(out)).toEqual(["b", "r1"]);
    expect(out[1]).toBe(idle[1]);
  });

  it("clears the oldest `count` rows of that key only; clearing none changes nothing", () => {
    const items = [user("a", "k", "codex"), user("b", "old", "codex"), user("c", "k", "codex"), user("d", "k", "codex")];
    const out = consumeLive(items, "s1", "k", "codex", 2, "r");
    expect(out.map((it) => (it.kind === "user" ? it.pending?.codex : "reply"))).toEqual([undefined, "old", undefined, "k", "reply"]);
    expect(out[0]).not.toHaveProperty("pending"); // an emptied map goes, never `{}`
    // A row sent to two agents (#1510): one picking it up leaves the other's entry waiting.
    const both: ChatItem = { kind: "user", id: "m", text: "m", targets: ["claude", "codex"], pending: { claude: "k", codex: "k2" } };
    const after = consumeLive([both], "s1", "k", "claude", 1, "r");
    expect(after[0]).toMatchObject({ pending: { codex: "k2" } });
    expect(after[0]).not.toHaveProperty("pending.claude");
    const none = [user("b", "old"), reply("r1", { display: "x" })];
    expect(consumeLive(none, "s1", "k", "claude", 1, "r")).toBe(none);
    expect(consumeLive([user("a", "k")], "s1", "k", "claude", 0, "r")).toHaveLength(1);
  });

  it("the turn's final result lands on the newest bubble; history keeps exactly one copy", () => {
    const ev = (e: Partial<LiveEvent> & { type: LiveEvent["type"] }): LiveEvent => ({ sessionId: "s1", agent: "claude", seq: 1, ...e } as LiveEvent);
    let items = applyLiveEvent([user("a")], ev({ type: "text", text: "Before." }), id);
    items = [...items, user("b", "k")];
    expect(applyLiveEvent(items, ev({ type: "consumed", count: 1 }), id)).toBe(items);
    items = consumeLive(items, "s1", "k", "claude", 1, id());
    items = applyLiveEvent(items, ev({ type: "text", text: "After." }), id);
    items = applyLiveEvent(items, ev({ type: "turn", result: "After.", durationMs: 10 }), id);
    const replies = items.filter((it): it is Extract<ChatItem, { kind: "reply" }> => it.kind === "reply");
    expect(replies.map((r) => [r.display, r.text, r.footer])).toEqual([["Before.", "", undefined], ["After.", "After.", "— turn done (0.0s)"]]);
    expect(chatTurns(items).filter((t) => t.role === "assistant")).toEqual([{ role: "assistant", content: "[Claude Code] After." }]);
  });
});

describe("canContinueLive", () => {
  const card = (receipt?: { label: string; command: string; sessionId?: string; agent?: "claude" | "codex" }): ChatItem => ({
    kind: "delegate", id: "d", proposal: { projectPath: "/p", instruction: "i", composedPrompt: "i" }, state: "done", tail: [],
    ...(receipt ? { receipt } : {}),
  });
  it("needs a live receipt, an enabled CLI and no open session of that CLI in the chat (#1452)", () => {
    const live = { label: "l", command: "c", sessionId: "s", agent: "claude" as const };
    expect(canContinueLive(card(live), ["claude"], [])).toBe(true);
    expect(canContinueLive(card(live), ["claude"], ["claude"])).toBe(false);
    // A sibling agent's open session doesn't hide it.
    expect(canContinueLive(card(live), ["claude", "codex"], ["codex"])).toBe(true);
    expect(canContinueLive(card(live), ["codex"], [])).toBe(false);
    expect(canContinueLive(card({ label: "l", command: "c" }), ["claude"], [])).toBe(false);
    expect(canContinueLive(card(), ["claude"], [])).toBe(false);
  });

  it("also offers it on an ended live session's status row; its child's ended event clears `exiting`", () => {
    const row: ChatItem = { kind: "status", id: "r", text: "ended", tone: "info", receipt: { sessionId: "sess-a", agent: "codex", label: "l" }, exiting: "s1" };
    expect(canContinueLive(row, ["codex"], [])).toBe(true);
    expect(canContinueLive({ kind: "status", id: "x", text: "t", tone: "info" }, ["codex"], [])).toBe(false);
    const ev = (type: "session" | "ended"): LiveEvent => (type === "session"
      ? { sessionId: "s1", agent: "codex", seq: 2, type, receipt: { sessionId: "sess-a", agent: "codex", label: "l" } }
      : { sessionId: "s1", agent: "codex", seq: 3, type, reason: "stopped" });
    expect(applyLiveEvent([row], ev("session"), () => "n")).toEqual([row]);
    expect(applyLiveEvent([row], ev("ended"), () => "n")).toEqual([{ kind: "status", id: "r", text: "ended", tone: "info", receipt: row.receipt }]);
  });
});

describe("per-agent picks helpers (#612)", () => {
  const models = [
    { id: "sonnet", label: "sonnet", availableOn: ["claude" as const] },
    { id: "gpt-5", label: "gpt-5", availableOn: ["codex" as const, "opencode" as const] },
  ];
  const projects = [{ path: "/p" }, { path: "/q" }];

  it("keys: the model key is chatops' live:model:<cli>, the project key is desktop-only", () => {
    expect(liveModelKey("claude")).toBe("live:model:claude");
    expect(liveProjectKey("codex")).toBe("desktop:live:project:codex");
  });

  it("a stale or other-CLI model falls back to that CLI's first configured model; a removed project is scratch; absent keeps", () => {
    expect(validModel(models, "claude", "sonnet")).toBe("sonnet");
    expect(validModel(models, "claude", "gpt-5")).toBe("sonnet");
    expect(validModel(models, "claude", "opus-old")).toBe("sonnet");
    expect(validModel(models, "claude", "")).toBe("sonnet");
    expect(validModel([], "claude", "sonnet")).toBeUndefined();
    expect(validProject(projects, "/p")).toBe("/p");
    expect(validProject(projects, "/gone")).toBe("");
    expect(validProject(projects, "")).toBe("");
    expect(validProject(projects, undefined)).toBeUndefined();
  });

  it("an offer's registered project wins, else the agent's remembered one, else scratch; model is the agent's or first configured", () => {
    const picks = { claude: { project: "/q", model: "sonnet" } };
    expect(offerLaunch("/p", "claude", picks, projects, models)).toEqual({ projectPath: "/p", model: "sonnet" });
    expect(offerLaunch("/scratch-abs", "claude", picks, projects, models)).toEqual({ projectPath: "/q", model: "sonnet" });
    expect(offerLaunch("/scratch-abs", "codex", picks, projects, models)).toEqual({ projectPath: "", model: "gpt-5" });
  });
});

describe("agent-mode image labels", () => {
  const labels = new Map([[1, { id: "a", agent: "claude" as const }], [3, { id: "c", agent: "claude" as const }]]);

  it("a send names each mapped label its words hold once, in number order; unknown labels stay text", () => {
    expect(stagedRefs("see [Image #3] and [Image #1], again [Image #3], [Image #2]", labels)).toEqual([{ id: "a", label: 1 }, { id: "c", label: 3 }]);
    expect(stagedRefs("no images", labels)).toEqual([]);
    expect(mappedImageLabels("[Image #2] [Image #3]", labels)).toEqual([3]);
  });

  it("the next number is one past the highest in the user turns, the composer and the map — never reused", () => {
    const items: ChatItem[] = [{ kind: "user", id: "u", text: "[Image #5]" }, { kind: "reply", id: "r", text: "[Image #9]" }];
    expect(nextImageNumber(items, "[Image #6]", labels)).toBe(7);
    expect(nextImageNumber([], "", new Map())).toBe(1);
    expect(nextImageNumber([], "", labels)).toBe(4); // #3 was deleted from the composer: still not reused
  });

  it("removing a label keeps the rest of the draft exactly as typed (#951)", () => {
    const draft = "fix [Image #1] here:\n    def f():\n        return  1\n[Image #12] [Image #1]";
    expect(removeImageLabel(draft, 1)).toBe("fix here:\n    def f():\n        return  1\n[Image #12] ");
  });

  it("hand-off marks earlier Bean-mode image turns", () => {
    expect(handoffItems([{ kind: "user", id: "u", text: "what is this", images: ["data:image/png;base64,AA"] }]))
      .toEqual([{ role: "user", text: `what is this\n${IMAGE_NOT_HANDED}` }]);
  });

  it("projectGate (#1511): its six precedence steps, in order", () => {
    const P = [{ name: "p", path: "/p" }, { name: "q", path: "/q" }];
    const unset: ProjectState = { status: "unset", suggestion: "/p" };
    const base = { liveTargets: ["claude"] as LiveCli[], openCount: 0, reusingExistingOnly: false, state: unset, projectsStatus: "loaded" as const, projects: P };
    // 1. no launch, an open session's pin, or reusing what's open
    expect(projectGate({ ...base, liveTargets: [] })).toBe("ready");
    expect(projectGate({ ...base, openCount: 1, projectsStatus: "error" })).toBe("ready");
    expect(projectGate({ ...base, reusingExistingOnly: true, projectsStatus: "loading" })).toBe("ready");
    // 2. Use Scratch on the error picker beats the failed catalog
    expect(projectGate({ ...base, projectsStatus: "error", explicitScratchOverride: true })).toBe("ready");
    // 3. the catalog must be in — even an established project waits (it may have been removed)
    expect(projectGate({ ...base, projectsStatus: "loading", state: { status: "established", path: "/p" } })).toBe("loading");
    expect(projectGate({ ...base, projectsStatus: "error", state: { status: "established", path: "/p" } })).toBe("error");
    // 4. established and still configured, or scratch
    expect(projectGate({ ...base, state: { status: "established", path: "/q" } })).toBe("ready");
    expect(projectGate({ ...base, state: { status: "established", path: "" } })).toBe("ready");
    // a restored project that was removed since is not ready
    expect(projectGate({ ...base, state: { status: "established", path: "/gone" } })).toBe("pick");
    // 5. no projects at all: scratch, no question
    expect(projectGate({ ...base, projects: [] })).toBe("ready");
    expect(projectGate({ ...base, projects: [], state: { status: "established", path: "/gone" } })).toBe("ready");
    // 6. otherwise pick — a suggestion is never launched into
    expect(projectGate(base)).toBe("pick");
    expect(projectPathOf(unset)).toBe("");
    expect(projectPathOf({ status: "established", path: "/q" })).toBe("/q");
  });

  it("the picker's choices: last used first, the rest, Scratch; Retry + Use Scratch on error; none while loading", () => {
    const P = [{ name: "p", path: "/p" }, { name: "q", path: "/q" }];
    const labels = (o: ReturnType<typeof projectPickerOptions>): string[] => o.map((x) => x.label);
    expect(labels(projectPickerOptions("loaded", P, { status: "unset", suggestion: "/q" }))).toEqual(["q · last used ↵", "p", "Scratch"]);
    expect(labels(projectPickerOptions("loaded", P, { status: "unset", suggestion: "/gone" }))).toEqual(["p", "q", "Scratch"]);
    expect(projectPickerOptions("loaded", [], { status: "unset" })).toEqual([{ label: "Scratch", action: { kind: "project", path: "" } }]);
    expect(labels(projectPickerOptions("error", P, { status: "unset" }))).toEqual(["Retry", "Use Scratch"]);
    expect(projectPickerOptions("loading", P, { status: "unset" })).toEqual([]);
  });

  it("hand-off marks earlier Bean-mode PDF turns by name only", () => {
    expect(handoffItems([{ kind: "user", id: "u", text: "sum up", pdf: { name: "r.pdf", size: 9 } }]))
      .toEqual([{ role: "user", text: "sum up\n[PDF attached: r.pdf — not handed over]" }]);
    expect(pdfNotHanded("r.pdf")).toBe("[PDF attached: r.pdf — not handed over]");
  });
});

describe("ChatWindow agent mode", () => {
  let chats: ReturnType<typeof roomBean>;
  const listeners: Record<string, (arg: unknown) => void> = {};
  let bean: Record<string, ReturnType<typeof vi.fn>>;
  let root: HTMLDivElement;

  const flush = async (): Promise<void> => { await act(async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0)); }); };
  const send = async (text: string): Promise<void> => {
    const ta = root.querySelector("textarea.bean-input--composer") as HTMLTextAreaElement;
    ta.value = text;
    await act(async () => { ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    await flush();
  };
  // Enter on the composer as it is (no new text): the project picker's highlighted choice (#1511).
  const enter = async (): Promise<void> => {
    const ta = root.querySelector("textarea.bean-input--composer") as HTMLTextAreaElement;
    await act(async () => { ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    await flush();
  };
  const click = async (label: string): Promise<void> => {
    const btn = [...root.querySelectorAll("button")].find((b) => b.textContent?.trim() === label);
    if (!btn) throw new Error(`no button "${label}"`);
    await act(async () => { btn.click(); });
    await flush();
  };
  const live = async (e: Omit<LiveEvent, "agent" | "seq" | "sessionId">): Promise<void> => {
    await act(async () => { listeners.onLiveEvent!({ sessionId: "s1", agent: "claude", seq: 1, ...e }); });
    await flush();
  };
  const chatCalls = (): Array<{ message: string; source: string; history: ChatTurn[] }> => bean.chat!.mock.calls.map((c) => c[0]);

  beforeEach(() => {
    bean = {
      ...LOCAL_CORE,
      getModel: vi.fn(async () => "m"),
      getTheme: vi.fn(async () => "light"),
      listProjects: vi.fn(async () => []),
      listSkills: vi.fn(async () => []),
      availableClis: vi.fn(async () => ["claude"]),
      availableModels: vi.fn(async () => []),
      chat: vi.fn(async () => ({ reply: "ok", model: "m" })),
      liveStart: vi.fn(async () => ({ sessionId: "s1", handedOver: 2 })),
      liveSend: vi.fn((): { caughtUp: number; truncated: boolean } | { error: string } => ({ caughtUp: 0, truncated: false })),
      liveStop: vi.fn(),
      delegateStart: vi.fn(async () => "task1"),
      allowChatClose: vi.fn(),
      claimChatClose: vi.fn(async () => true),
    };
    chats = roomBean(bean, listeners);
    root = document.createElement("div");
    document.body.appendChild(root);
  });
  afterEach(() => { render(null, root); document.body.innerHTML = ""; });

  it("a live turn's images show as thumbnails under the reply; one that didn't load stays a file link (#1407)", async () => {
    bean.chatPreviewFile = vi.fn(async (raw: string) => raw.endsWith("/ok.png")
      ? { kind: "image", path: "/g/ok.png", name: "ok.png", ext: ".png", size: 4, dataUrl: "data:image/png;base64,AAAA" }
      : { kind: "error", message: "Couldn't read image." });
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    await send("@claude draw");
    await live({ type: "started", projectPath: "/scratch", handedOver: 0 });
    await live({ type: "turn", result: "Drew two.", images: ["/g/ok.png", "/g/bad one.png"] });
    expect(bean.chatPreviewFile!.mock.calls.map((c) => c[0])).toEqual(["file:///g/ok.png", "file:///g/bad%20one.png"]);
    const bubble = [...root.querySelectorAll(".bean-bubble--bean")].find((b) => b.textContent?.includes("Drew two."))!;
    expect([...bubble.querySelectorAll(".bean-chat-thumb img")].map((i) => i.getAttribute("src"))).toEqual(["data:image/png;base64,AAAA"]);
    expect([...bubble.querySelectorAll(".bean-agent-image-links a")].map((a) => a.getAttribute("href"))).toEqual(["file:///g/bad%20one.png"]);
    // a thumbnail Chromium can't decode falls back to its link too
    await act(async () => { bubble.querySelector(".bean-chat-thumb img")!.dispatchEvent(new Event("error")); });
    expect(bubble.querySelector(".bean-chat-thumb")).toBeNull();
    expect([...bubble.querySelectorAll(".bean-agent-image-links a")].map((a) => a.getAttribute("href"))).toEqual(["file:///g/ok.png", "file:///g/bad%20one.png"]);
  });

  it("a delegate's images show on its card, done or failed; one that didn't load stays a file link (#1408)", async () => {
    bean.chatPreviewFile = vi.fn(async (raw: string) => raw.endsWith("/ok.png")
      ? { kind: "image", path: "/g/ok.png", name: "ok.png", ext: ".png", size: 4, dataUrl: "data:image/png;base64,AAAA" }
      : { kind: "error", message: "Couldn't read image." });
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    const proposal = { projectPath: "/p", instruction: "draw", composedPrompt: "draw" };
    const cards = (): Element[] => [...root.querySelectorAll(".bean-card")];
    for (const [taskId, e] of [
      ["task1", { type: "done", result: "Drew two." }],
      ["task2", { type: "failed", message: "codex exited with code 1" }],
    ] as const) {
      bean.delegateStart!.mockResolvedValueOnce(taskId);
      bean.chat!.mockResolvedValueOnce({ reply: "on it", model: "m", proposedDelegate: proposal });
      bean.chat!.mockResolvedValueOnce({ reply: "noted", model: "m" }); // the outcome loopback
      await send("draw");
      await click("Delegate");
      await act(async () => { listeners.onDelegateEvent!({ taskId, ...e, images: ["/g/ok.png", "/g/bad one.png"] } satisfies DelegateEvent); });
      await flush();
      const card = cards().at(-1)!;
      // Visible without "Show result"
      expect([...card.querySelectorAll(".bean-chat-thumb img")].map((i) => i.getAttribute("src"))).toEqual(["data:image/png;base64,AAAA"]);
      expect([...card.querySelectorAll(".bean-agent-image-links a")].map((a) => a.getAttribute("href"))).toEqual(["file:///g/bad%20one.png"]);
    }
    expect(bean.chatPreviewFile!.mock.calls).toHaveLength(4);
    // A replayed done (remote reconnect) loads nothing again.
    await act(async () => { listeners.onDelegateEvent!({ taskId: "task1", type: "done", result: "Drew two.", images: ["/g/ok.png"] } satisfies DelegateEvent); });
    await flush();
    expect(bean.chatPreviewFile!.mock.calls).toHaveLength(4);
  });

  it("a pushed prompt that isn't Add to current chat (a Plan skill) goes to Bean even in agent mode", async () => {
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    await send("@claude");
    await act(async () => { bean.getPendingChatPrompt = vi.fn().mockResolvedValueOnce({ prompt: "run the skill", label: "skill" }); listeners.onChatPrompt!(undefined); });
    await flush();
    expect(bean.liveStart).not.toHaveBeenCalled();
    expect(bean.chat).toHaveBeenCalledWith(expect.objectContaining({ message: "run the skill" }), expect.any(String));
  });

  it("Add to current chat goes to whoever is talking: the live agent (note in the ask), then Bean once it ends", async () => {
    bean.listNotes = vi.fn(async () => [{ slug: "plan", title: "Plan", version: 2, body: "step one" }]);
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    await send("@claude fix X");
    await live({ type: "started", projectPath: "/scratch", handedOver: 0 });
    const note = { prompt: "Pick up Plan.", label: "Continue: Plan", noteSlug: "plan", here: true };
    await act(async () => { bean.getPendingChatPrompt = vi.fn().mockResolvedValueOnce(note); listeners.onChatPrompt!(undefined); });
    await flush();
    expect(bean.liveSend).toHaveBeenCalledWith("s1", expect.stringContaining("Pick up Plan."), expect.any(String));
    expect(bean.liveSend!.mock.calls[0]![1]).toContain("<<<\nstep one\n>>>");
    expect(bean.chat).not.toHaveBeenCalled();

    await send("@bean");
    await act(async () => { bean.getPendingChatPrompt = vi.fn().mockResolvedValueOnce(note); listeners.onChatPrompt!(undefined); });
    await flush();
    expect(bean.chat).toHaveBeenCalledWith(expect.objectContaining({ message: "Pick up Plan." }), expect.any(String));
    expect(chats.room().noteSlug).toBe("plan"); // the core reads the note from there
    expect(bean.liveSend).toHaveBeenCalledTimes(1);
  });

  it("@claude streams the agent, a delegate loopback still goes to Bean, @bean returns with the agent's result in history", async () => {
    bean.listProjects!.mockResolvedValue([{ name: "p", path: "/p" }]);
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();

    // A Bean turn that proposes a delegate, confirmed — its result will loop back later.
    bean.chat!.mockResolvedValueOnce({ reply: "on it", model: "m", proposedDelegate: { projectPath: "/p", instruction: "audit", composedPrompt: "audit" } });
    await send("hi bean");
    await click("Delegate");
    expect(bean.delegateStart).toHaveBeenCalledTimes(1);

    await send("@claude fix X");
    // Cold start (#1511): held on the picker, which offers the confirmed delegate's project first.
    expect(bean.liveStart).not.toHaveBeenCalled();
    expect(root.querySelector(".bean-project-picker")?.textContent).toContain("Pick a project for Claude Code:p · last used ↵Scratch");
    await enter();
    expect(bean.liveStart).toHaveBeenCalledWith(expect.objectContaining({ agent: "claude", projectPath: "/p", ask: "fix X" }), expect.any(String));
    expect(bean.liveStart!.mock.calls[0]![0].history.map((h: { text: string }) => h.text)).toEqual(["hi bean", "on it"]);
    await live({ type: "started", projectPath: "/scratch", handedOver: 2 });
    expect(root.textContent).toContain("Handed over 2 messages → Claude Code");
    for (let i = 1; i <= TAIL_LINES + 2; i++) await live({ type: "output", line: `▸ step_${i}` });
    expect(root.querySelector(".bean-agent-tail summary")?.textContent).toBe(`${TAIL_LINES + 2} steps`);
    const pre = root.querySelector(".bean-agent-tail pre")?.textContent ?? "";
    expect(pre.startsWith("… 2 earlier steps\n▸ step_3\n")).toBe(true);
    expect(pre.endsWith(`▸ step_${TAIL_LINES + 2}`)).toBe(true);
    await live({ type: "turn", result: "Fixed X in x.ts", durationMs: 1000 });
    expect(root.textContent).toContain("Fixed X in x.ts");

    // Typed text in agent mode steers the session.
    await send("also add a test");
    expect(bean.liveSend).toHaveBeenCalledWith("s1", "also add a test", expect.any(String));

    // The delegate finishes while the agent is live: its loopback is a Bean turn, never live-send.
    // A follow-up the host refused comes back as a needs-you line with no card (#1132).
    bean.chat!.mockResolvedValueOnce({ reply: "", model: "m", delegateNotice: "Bean stopped following up on its own: x" });
    await act(async () => { listeners.onDelegateEvent!({ taskId: "task1", type: "done", result: "audit ok" } satisfies DelegateEvent); });
    await flush();
    expect(chatCalls().at(-1)).toMatchObject({ source: "loopback" });
    expect(root.textContent).toContain("Bean stopped following up on its own: x");
    // The outcome turn itself isn't drawn: the card already says how the run ended.
    expect(root.textContent).not.toContain("📦 Delegate finished");
    expect(root.querySelector(".bean-delegate-state--done")?.textContent).toBe("Finished");
    expect(bean.liveSend).toHaveBeenCalledTimes(1);

    // Switching to Bean keeps Claude's session open (#1452).
    await send("@bean");
    expect(bean.liveStop).not.toHaveBeenCalled();
    await send("what did claude do?");
    const last = chatCalls().at(-1)!;
    expect(last).toMatchObject({ message: "what did claude do?", source: "typed" });
    expect(last.history.some((t) => t.role === "assistant" && t.content === "[Claude Code] Fixed X in x.ts")).toBe(true);
    // What the user sent the agent reads as addressed to it in Bean's history (#1450).
    expect(last.history.some((t) => t.role === "user" && t.content === "[to Claude Code] fix X")).toBe(true);

    // Back to Claude: the same session, its send carrying only what it missed since its last turn.
    await send("@claude and now?");
    expect(bean.liveStart).toHaveBeenCalledTimes(1);
    const call = bean.liveSend!.mock.calls.at(-1)!;
    expect(call.slice(0, 2)).toEqual(["s1", "and now?"]);
    const delta = call[3] as Array<{ role: string; text: string }>;
    expect(delta.map((d) => d.text).slice(-2)).toEqual(["what did claude do?", "ok"]);
    expect(delta.some((d) => d.text === "fix X" || d.text === "hi bean")).toBe(false);
    await click("End");
    await live({ type: "ended", reason: "stopped" });
  });

  it("a forget turn shows one Forgot row per fact; Undo re-appends the identical row, and a failed append is retryable", async () => {
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    const x = { id: "x1", text: "Lives in Seattle", createdAt: "2026-07-01T00:00:00.000Z", projectPath: "/p", subjectId: "u1" };
    const y = { id: "y1", text: "Uses zed", createdAt: "2026-07-02T00:00:00.000Z" };
    bean.chat!.mockResolvedValueOnce({ reply: "Forgotten.", model: "m", forgotten: [x, y] });
    await send("forget where I live and my editor");
    const rows = (): HTMLElement[] => [...root.querySelectorAll<HTMLElement>(".bean-status--forgot")];
    expect(rows().map((r) => r.textContent)).toEqual(["🧠 Forgot — Lives in SeattleUndo", "🧠 Forgot — Uses zedUndo"]);

    bean.appendMemories = vi.fn().mockRejectedValueOnce(new Error("UNIQUE constraint failed: memories.id")).mockResolvedValueOnce(undefined);
    const undo = async (row: HTMLElement): Promise<void> => {
      await act(async () => { row.querySelector("button")!.click(); });
      await flush();
    };
    await undo(rows()[0]!);
    expect(rows()[0]!.textContent).toContain("a memory with this id already exists");
    await undo(rows()[0]!); // retry
    expect(bean.appendMemories).toHaveBeenLastCalledWith([x]);
    expect(rows()[0]!.textContent).toBe("🧠 Restored — Lives in Seattle");
  });

  it("Bean's hand-off offer: Start runs the /claude handoff once with the ask line; Not now leaves Bean in charge", async () => {
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    const offer = { reply: "This needs hands-on work.", model: "m", proposedLiveSession: { projectPath: "/scratch-abs", instruction: "Add OAuth login" } };

    bean.chat!.mockResolvedValueOnce(offer);
    await send("build oauth login for me");
    expect(root.textContent).toContain("This looks like a job for Claude Code in scratch. Hand over this chat?");
    await click("Not now");
    expect(bean.liveStart).not.toHaveBeenCalled();
    await send("thanks");
    expect(chatCalls().at(-1)).toMatchObject({ message: "thanks", source: "typed" });

    bean.chat!.mockResolvedValueOnce(offer);
    await send("ok, let's do it");
    const start = [...root.querySelectorAll("button")].filter((b) => b.textContent?.trim() === "Start").at(-1)!;
    bean.roomCard = vi.fn();
    await act(async () => { start.click(); start.click(); });
    await flush();
    expect(bean.roomCard.mock.calls).toEqual([[expect.objectContaining({ incarnation: chats.room().incarnation, do: "confirm", edits: { kind: "offer", cli: "claude", projectPath: "" } })]]);
    expect(bean.liveStart).toHaveBeenCalledTimes(1);
    // Same deterministic handoff as /claude: the transcript so far, then the model's ask line.
    // A project Bean doesn't know (core's scratch path) maps to the window's "" scratch.
    expect(bean.liveStart).toHaveBeenCalledWith(expect.objectContaining({ agent: "claude", projectPath: "", ask: "Add OAuth login" }), expect.any(String));
    expect(bean.liveStart!.mock.calls[0]![0].history.map((h: { text: string }) => h.text))
      .toEqual(["build oauth login for me", "This needs hands-on work.", "thanks", "ok", "ok, let's do it", "This needs hands-on work."]);
    await live({ type: "started", projectPath: "/scratch", handedOver: 6 });
    await send("use GitHub as the provider");
    expect(bean.liveSend).toHaveBeenCalledWith("s1", "use GitHub as the provider", expect.any(String));
  });

  it("Continue live on a finished delegate: one session on a double click, sends only the id, next message continues it", async () => {
    bean.listProjects!.mockResolvedValue([{ name: "p", path: "/p" }]);
    bean.liveResume = vi.fn(() => ({ sessionId: "s1", agent: "claude", projectPath: "/p" }));
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    bean.chat!.mockResolvedValueOnce({ reply: "on it", model: "m", proposedDelegate: { projectPath: "/p", instruction: "audit", composedPrompt: "audit" } });
    await send("hi bean");
    await click("Delegate");
    const receipt = { label: "claude · sess…", command: "cd '/p' && claude --resume sess-1", sessionId: "sess-1", agent: "claude" as const };
    await act(async () => { listeners.onDelegateEvent!({ taskId: "task1", type: "done", result: "audit ok", receipt } satisfies DelegateEvent); });
    await flush();

    const btn = [...root.querySelectorAll("button")].find((b) => b.textContent?.includes("Continue live"))!;
    await act(async () => { btn.click(); btn.click(); });
    await flush();
    expect(bean.liveResume).toHaveBeenCalledTimes(1);
    expect(bean.liveResume).toHaveBeenCalledWith("sess-1", expect.any(String));
    expect(bean.liveStart).not.toHaveBeenCalled();
    expect(root.querySelector(".bean-agent-banner")?.textContent).toContain("Claude Code · p");
    // Hidden while the session is live.
    expect([...root.querySelectorAll("button")].some((b) => b.textContent?.includes("Continue live"))).toBe(false);
    // Lazy resume: main's `started` must not open a Working bubble before anything is sent.
    await live({ type: "started", projectPath: "/p", handedOver: 0, waiting: true });
    expect(root.querySelector(".bean-bubble--working")).toBeNull();

    await send("now fix what you found");
    expect(root.querySelector(".bean-bubble--working")).not.toBeNull();
    // Its first send catches it up on the chat it hasn't seen (no cursor yet: everything kept, bounded).
    expect(bean.liveSend).toHaveBeenCalledWith("s1", "now fix what you found", expect.any(String), expect.any(Array));
    expect((bean.liveSend!.mock.calls.at(-1)![3] as Array<{ text: string }>).map((d) => d.text).slice(0, 2)).toEqual(["hi bean", "on it"]);
  });

  it("a Continue live rejected on its first send hands the typed text back to the composer", async () => {
    bean.listProjects!.mockResolvedValue([{ name: "p", path: "/p" }]);
    bean.liveResume = vi.fn(() => ({ sessionId: "s1", agent: "claude", projectPath: "/p" }));
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    bean.chat!.mockResolvedValueOnce({ reply: "on it", model: "m", proposedDelegate: { projectPath: "/p", instruction: "audit", composedPrompt: "audit" } });
    await send("hi bean");
    await click("Delegate");
    const receipt = { label: "l", command: "c", sessionId: "sess-1", agent: "claude" as const };
    await act(async () => { listeners.onDelegateEvent!({ taskId: "task1", type: "done", result: "ok", receipt } satisfies DelegateEvent); });
    await flush();
    await click("Continue live");
    await live({ type: "started", projectPath: "/p", handedOver: 0 });
    await send("what changed?");
    await live({ type: "ended", reason: "failed", error: "Couldn't reopen that session (expired or removed on the host). Nothing was sent." });
    const ta = root.querySelector("textarea.bean-input--composer") as HTMLTextAreaElement;
    expect(ta.value).toBe("what changed?");
    expect(root.textContent).toContain("Couldn't reopen that session");
  });

  it("a refused Continue live reports why and leaves Bean in charge", async () => {
    bean.liveResume = vi.fn(() => ({ error: "I have no record of that run." }));
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    bean.chat!.mockResolvedValueOnce({ reply: "on it", model: "m", proposedDelegate: { projectPath: "/p", instruction: "audit", composedPrompt: "audit" } });
    await send("hi bean");
    await click("Delegate");
    await act(async () => { listeners.onDelegateEvent!({ taskId: "task1", type: "failed", message: "x", receipt: { label: "l", command: "c", sessionId: "sess-1", agent: "claude" } } satisfies DelegateEvent); });
    await flush();
    const btn = [...root.querySelectorAll("button")].find((b) => b.textContent?.includes("Continue live"))!;
    await act(async () => { btn.click(); });
    await flush();
    expect(root.textContent).toContain("I have no record of that run.");
    expect(root.querySelector(".bean-agent-banner")).toBeNull();
    await send("ok");
    expect(chatCalls().at(-1)).toMatchObject({ message: "ok", source: "typed" });
  });

  it("closing an off-the-record chat mid-session asks first, then ends the session and closes; a saved chat's runs on (#1951)", async () => {
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    await click("Off the record");
    await send("@claude go");
    await live({ type: "started", projectPath: "/scratch", handedOver: 0 });
    await act(async () => { listeners.onReviewBeforeClose!({ mode: "review", requestId: 1 }); });
    await flush();
    expect(bean.allowChatClose).not.toHaveBeenCalled();
    expect(root.textContent).toContain("Claude Code is still running");
    await click("End Claude Code session & close");
    expect(bean.liveStop).toHaveBeenCalledWith("s1", expect.any(String), true);
    expect(bean.allowChatClose).toHaveBeenCalledTimes(1);
  });

  // #1439: Cmd+W (`tuck`) hides the window — no card — while anything would be lost or stopped.
  describe("Cmd+W (tuck)", () => {
    const tuck = async (requestId = 1): Promise<void> => {
      await act(async () => { listeners.onReviewBeforeClose!({ mode: "tuck", requestId }); });
      await flush();
    };
    const composer = (): HTMLTextAreaElement => root.querySelector("textarea.bean-input--composer") as HTMLTextAreaElement;

    it("mid-session closes the window: no card, the session keeps running in the core (#1951)", async () => {
      bean.hideChat = vi.fn();
      await act(async () => { render(h(ChatWindow, {}), root); });
      await flush();
      await send("@claude go");
      await live({ type: "started", projectPath: "/scratch", handedOver: 0 });
      await tuck(4);
      expect(bean.hideChat).not.toHaveBeenCalled();
      expect(root.textContent).not.toContain("Claude Code is still running");
      expect(bean.liveStop).not.toHaveBeenCalled();
      expect(bean.allowChatClose).toHaveBeenCalledWith(4);
    });

    it("an idle chat closes", async () => {
      bean.hideChat = vi.fn();
      await act(async () => { render(h(ChatWindow, {}), root); });
      await flush();
      await send("hi bean");
      await tuck(2);
      expect(bean.hideChat).not.toHaveBeenCalled();
      expect(bean.allowChatClose).toHaveBeenCalledWith(2);
    });

    it("an unsent draft in a fresh chat or edits in a card hide it", async () => {
      bean.hideChat = vi.fn();
      await act(async () => { render(h(ChatWindow, {}), root); });
      await flush();
      composer().value = "half a thought";
      await tuck(1);
      expect(bean.hideChat).toHaveBeenLastCalledWith(1);

      composer().value = "";
      bean.chat!.mockResolvedValueOnce({ reply: "on it", model: "m", proposedDelegate: { projectPath: "/p", instruction: "audit", composedPrompt: "audit" } });
      await send("audit");
      const prompt = root.querySelector(".bean-card textarea") as HTMLTextAreaElement;
      await act(async () => { prompt.value = "audit it all"; prompt.dispatchEvent(new Event("input", { bubbles: true })); });
      await tuck(2);
      expect(bean.hideChat).toHaveBeenLastCalledWith(2);
      expect(bean.allowChatClose).not.toHaveBeenCalled();
    });

    it("a choice picked on a card hides it, until that card settles: another untouched one doesn't", async () => {
      bean.hideChat = vi.fn();
      const audit = { reply: "on it", model: "m", proposedDelegate: { projectPath: "/p", instruction: "audit", composedPrompt: "audit" } };
      await act(async () => { render(h(ChatWindow, {}), root); });
      await flush();
      bean.chat!.mockResolvedValueOnce(audit);
      await send("audit");
      await act(async () => { (root.querySelector(".bean-delegate .bean-chip-menu button") as HTMLElement).click(); });
      await act(async () => { (root.querySelector(".bean-chip-menu-row--no-project") as HTMLElement).click(); });
      await flush();
      await tuck(1);
      expect(bean.hideChat).toHaveBeenCalledTimes(1);
      expect(bean.allowChatClose).not.toHaveBeenCalled();

      await click("Dismiss");
      bean.chat!.mockResolvedValueOnce(audit);
      await send("audit again");
      expect(root.querySelector(".bean-delegate .bean-chip-menu")).not.toBeNull();
      await tuck(2);
      expect(bean.hideChat).toHaveBeenCalledTimes(1);
      expect(bean.allowChatClose).toHaveBeenCalledWith(2);
    });

    it("a card still waiting on you closes: the core holds it (#1951)", async () => {
      bean.hideChat = vi.fn();
      await act(async () => { render(h(ChatWindow, {}), root); });
      await flush();
      bean.chat!.mockResolvedValueOnce({ reply: "on it", model: "m", proposedDelegate: { projectPath: "/p", instruction: "audit", composedPrompt: "audit" } });
      await send("audit");
      await tuck(2);
      expect(bean.hideChat).not.toHaveBeenCalled();
      expect(bean.allowChatClose).toHaveBeenCalledWith(2);
    });

    it("an off-the-record chat with something said in it hides the window: a close would end it (#1951)", async () => {
      bean.hideChat = vi.fn();
      await act(async () => { render(h(ChatWindow, {}), root); });
      await flush();
      await click("Off the record");
      await send("between us");
      await tuck(3);
      expect(bean.hideChat).toHaveBeenCalledWith(3);
      expect(bean.allowChatClose).not.toHaveBeenCalled();
    });

    it("the chat is inert while main answers the close; a declined close gives it back", async () => {
      bean.hideChat = vi.fn();
      let answer: (ok: boolean) => void = () => {};
      bean.claimChatClose = vi.fn(() => new Promise<boolean>((r) => { answer = r; }));
      await act(async () => { render(h(ChatWindow, {}), root); });
      await flush();
      await send("hi bean");
      await tuck(1);
      expect(bean.claimChatClose).toHaveBeenCalledWith(1);
      const inert = (): boolean => [...root.querySelectorAll<HTMLElement>("*")].some((el) => el.inert && el.contains(composer()));
      expect(inert()).toBe(true);
      await act(async () => { answer(false); });
      await flush();
      expect(inert()).toBe(false);
      expect(bean.allowChatClose).not.toHaveBeenCalled();
    });

    it("a tuck main called off (the window re-summoned) sends no close", async () => {
      bean.hideChat = vi.fn();
      bean.claimChatClose = vi.fn(async () => false);
      await act(async () => { render(h(ChatWindow, {}), root); });
      await flush();
      await send("hi bean");
      await tuck(1);
      expect(bean.claimChatClose).toHaveBeenCalledWith(1);
      expect(bean.allowChatClose).not.toHaveBeenCalled();
      expect(bean.hideChat).not.toHaveBeenCalled();
    });

    it("an off-the-record chat's unsent draft hides it too", async () => {
      bean.hideChat = vi.fn();
      bean.setChatIncognito = vi.fn();
      await act(async () => { render(h(ChatWindow, {}), root); });
      await flush();
      await send("hi bean");
      await click("Off the record");
      composer().value = "keep this between us";
      await tuck(1);
      expect(bean.hideChat).toHaveBeenCalledWith(1);
      expect(bean.allowChatClose).not.toHaveBeenCalled();
    });

  });

  it("Stop & close keeps the card up, both actions off, until the work stops; a stop a newer close superseded never answers it", async () => {
    bean.showChatForReview = vi.fn();
    bean.chatCloseStopping = vi.fn();
    bean.delegateCancel = vi.fn();
    let checked: () => void = () => {};
    bean.delegateRefusal = vi.fn(() => new Promise<void>((r) => { checked = r; }));
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    await click("Off the record"); // its work ends with the window
    bean.chat!.mockResolvedValueOnce({ reply: "on it", model: "m", proposedDelegate: { projectPath: "/p", instruction: "audit", composedPrompt: "audit" } });
    await send("audit");
    await click("Delegate"); // its check hangs: the stop waits on it
    await act(async () => { listeners.onReviewBeforeClose!({ mode: "review", requestId: 5 }); });
    await flush();
    await click("Stop & close");
    expect(bean.chatCloseStopping).toHaveBeenCalledWith(5); // before the hung stop: a remote quit stops waiting on the card (#1440)
    const buttons = [...root.querySelectorAll<HTMLButtonElement>(".bean-memory-review button")];
    expect(buttons.map((b) => [b.textContent, b.disabled])).toEqual([["Keep working", true], ["Stopping…", true]]);
    await act(async () => { listeners.onReviewBeforeClose!({ mode: "quit", requestId: 6 }); });
    await flush();
    await act(async () => { checked(); });
    await flush();
    expect(bean.allowChatClose).toHaveBeenCalledTimes(1);
    expect(bean.allowChatClose).toHaveBeenCalledWith(6);
  });

  it("while Stop & close stops and saves, the chat under the card is inert, keys are swallowed, and the card stays until main approves", async () => {
    bean.showChatForReview = vi.fn();
    bean.delegateCancel = vi.fn();
    let checked: () => void = () => {};
    bean.delegateRefusal = vi.fn(() => new Promise<void>((r) => { checked = r; }));
    let claimed: (ok: boolean) => void = () => {};
    bean.claimChatClose = vi.fn(() => new Promise<boolean>((r) => { claimed = r; }));
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    await click("Off the record"); // its work ends with the window
    bean.chat!.mockResolvedValueOnce({ reply: "on it", model: "m", proposedDelegate: { projectPath: "/p", instruction: "audit", composedPrompt: "audit" } });
    await send("audit");
    await click("Delegate");
    await act(async () => { listeners.onReviewBeforeClose!({ mode: "review", requestId: 5 }); });
    await flush();
    await click("Stop & close");
    const composers = (): number => root.querySelectorAll("textarea.bean-input--composer").length;
    const before = composers();
    const n = new KeyboardEvent("keydown", { key: "n", bubbles: true, cancelable: true });
    await act(async () => { document.body.dispatchEvent(n); });
    await flush();
    expect(n.defaultPrevented).toBe(true);
    expect(composers()).toBe(before);
    // The shell's own Quit (modKey: ⌘ here, Ctrl on Windows — mod-key.test.ts) still passes through (#1540).
    const q = new KeyboardEvent("keydown", { key: "q", metaKey: true, bubbles: true, cancelable: true });
    await act(async () => { document.body.dispatchEvent(q); });
    expect(q.defaultPrevented).toBe(false);
    const chatWindow = root.querySelector(".bean-chat-window")!;
    const under = [...chatWindow.children].filter((el) => !el.classList.contains("bean-memory-review")) as HTMLElement[];
    expect(under.every((el) => el.inert)).toBe(true);
    await act(async () => { checked(); });
    await flush();
    expect(bean.claimChatClose).toHaveBeenCalledWith(5);
    expect(root.textContent).toContain("Stopping…"); // saved, awaiting main's approval: still covered
    await act(async () => { claimed(true); });
    await flush();
    expect(bean.allowChatClose).toHaveBeenCalledWith(5);
    expect(root.querySelector(".bean-memory-review")).toBeNull();
    expect(under.every((el) => el.inert)).toBe(true); // committed: inert until the window goes
  });

  it("a core switch (review) of a hidden busy chat shows it for the card; Keep working answers that request", async () => {
    bean.showChatForReview = vi.fn();
    bean.chatCloseKept = vi.fn();
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    await click("Off the record");
    await send("@claude go");
    await live({ type: "started", projectPath: "/scratch", handedOver: 0 });
    await act(async () => { listeners.onReviewBeforeClose!({ mode: "review", requestId: 5 }); });
    await flush();
    expect(bean.showChatForReview).toHaveBeenCalledWith(5);
    expect(root.textContent).toContain("Claude Code is still running");
    await click("Keep working");
    expect(bean.chatCloseKept).toHaveBeenCalledWith(5);
    expect(bean.allowChatClose).not.toHaveBeenCalled();
  });

  it("leaving a local core (#1950): its own chats' work isn't counted twice; a refused stop stops nothing", async () => {
    bean.showChatForReview = vi.fn();
    bean.claimPendingReview = vi.fn();
    bean.chatCloseStopping = vi.fn(async () => false);
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    expect(bean.claimPendingReview).toHaveBeenCalledTimes(1);
    await send("@claude go");
    await live({ type: "started", projectPath: "/scratch", handedOver: 0 });
    const host = { items: [{ kind: "live", name: "Claude Code · scratch", ids: ["live:s1"] }], to: "studio" };
    await act(async () => { listeners.onReviewBeforeClose!({ mode: "review", requestId: 5, host }); });
    await flush();
    expect(root.querySelector(".bean-memory-review-title")?.textContent).toBe("Switching to studio stops 1 agent on this Mac.");
    await click("Stop & switch");
    expect(bean.liveStop).not.toHaveBeenCalled();
    expect(bean.allowChatClose).not.toHaveBeenCalled();
    expect(root.querySelector(".bean-memory-review")).toBeNull();
  });

  it("a local-core quit closes mid-session without the card (#862)", async () => {
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    await send("@claude go");
    await live({ type: "started", projectPath: "/scratch", handedOver: 0 });
    await send("my staging db is pg-7");
    await act(async () => { listeners.onReviewBeforeClose!({ mode: "quit", requestId: 1 }); });
    await flush();
    expect(root.textContent).not.toContain("Claude Code is still running");
    expect(bean.allowChatClose).toHaveBeenCalledTimes(1);
  });

  it("an ended live session's row offers Continue live with its CLI session id", async () => {
    bean.liveResume = vi.fn(() => ({ sessionId: "s2", agent: "claude", projectPath: "/p" }));
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    await send("@claude go");
    await live({ type: "started", projectPath: "/scratch", handedOver: 0 });
    await live({ type: "session", receipt: { sessionId: "sess-a", agent: "claude", label: "claude · sess…" } });
    await live({ type: "ended", reason: "ended" });
    expect(root.textContent).toContain("Claude Code session ended");
    await click("Continue live");
    expect(bean.liveResume).toHaveBeenCalledWith("sess-a", expect.any(String));
  });

  it("End leaves a Continue live row once the child is gone", async () => {
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    await send("@claude go");
    await live({ type: "started", projectPath: "/scratch", handedOver: 0 });
    await live({ type: "session", receipt: { sessionId: "sess-a", agent: "claude", label: "claude · sess…" } });
    await click("End");
    expect(bean.liveStop).toHaveBeenCalledWith("s1", expect.any(String), true);
    const btn = (): HTMLButtonElement => [...root.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Continue live")!;
    expect(btn()).toBeUndefined();
    await live({ type: "ended", reason: "stopped" });
    expect(btn().disabled).toBe(false);
  });

  it("End on a core without roomLive says so, and stops nothing (#1952)", async () => {
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    await send("@claude go");
    await live({ type: "started", projectPath: "/scratch", handedOver: 0 });
    try {
      await act(async () => { bean.handshake = (async () => ({ ...await LOCAL_CORE.handshake(), ops: ["roomSend"] })) as never; listeners.onCoreStatus!({ kind: "none" }); listeners.onCoreStatus!({ kind: "remote", host: "me@box", state: "attached" }); });
      await flush();
      await click("End");
      expect(bean.liveStop).not.toHaveBeenCalled();
      expect(root.textContent).toContain("That isn't available on remote cores yet.");
    } finally {
      bean.handshake = LOCAL_CORE.handshake as never;
      await act(async () => { listeners.onCoreStatus!({ kind: "none" }); listeners.onCoreStatus!({ kind: "local" }); });
    }
  });

  it("reports a crash and keeps the addressee (#1452); an alias for a missing CLI never starts", async () => {
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    await send("@codex hi");
    expect(bean.liveStart).not.toHaveBeenCalled();
    expect(root.textContent).toContain("Codex isn't installed or is turned off in Settings.");

    await send("@claude go");
    await live({ type: "started", projectPath: "/scratch", handedOver: 0 });
    await live({ type: "ended", reason: "failed", error: "boom (stderr tail)" });
    expect(root.textContent).toContain("Claude Code stopped unexpectedly: boom (stderr tail).");
    expect(root.textContent).not.toContain("Back to Bean");
    // The next message still goes to Claude: with no receipt to reopen, a fresh session.
    await send("try again");
    expect(bean.liveStart).toHaveBeenCalledTimes(2);
    await send("@bean back to you");
    expect(chatCalls().at(-1)).toMatchObject({ message: "back to you", source: "typed" });
  });

  // #1435 (replaces #493's keep-the-draft rule): a message typed while Bean answers queues like one to a busy agent.
  const composer = (): HTMLTextAreaElement => root.querySelector("textarea.bean-input--composer") as HTMLTextAreaElement;
  const waiting = (): string[] => [...root.querySelectorAll(".bean-pending .bean-bubble--user")].map((b) => b.textContent?.replace(b.querySelector(".bean-bubble-time")?.textContent ?? "", "") ?? "");
  const hold = (): ((v: unknown) => void) => {
    let answer!: (v: unknown) => void;
    bean.chat!.mockImplementationOnce(() => new Promise((r) => { answer = r; }));
    return (v) => answer(v);
  };

  it("queued: Enter mid-turn posts Not read yet bubbles, clears the composer, and sends them in order as typed turns", async () => {
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    const answer = hold();
    await send("first");
    expect(composer().disabled).toBe(false);
    const second = hold();
    await send("second");
    await send("third");
    expect(bean.chat).toHaveBeenCalledTimes(1);
    expect(composer().value).toBe("");
    expect(waiting()).toEqual(["You: second (not read yet)", "You: third (not read yet)"]);
    expect(root.textContent).toContain("Not read yet");
    await act(async () => { answer({ reply: "ok", model: "m" }); });
    await flush();
    expect(chatCalls().map((c) => [c.message, c.source])).toEqual([["first", "typed"], ["second", "typed"]]);
    expect(waiting()).toEqual(["You: third (not read yet)"]);
    // A queued message is in no turn's history before it is sent.
    expect(JSON.stringify(chatCalls()[1]!.history)).not.toContain("third");
    // A reply ending in a card doesn't hold the queue; the card stays open.
    await act(async () => { second({ reply: "on it", model: "m", proposedDelegate: { projectPath: "/p", instruction: "audit", composedPrompt: "audit" } }); });
    await flush();
    expect(chatCalls().map((c) => c.message)).toEqual(["first", "second", "third"]);
    expect(waiting()).toEqual([]);
    expect([...root.querySelectorAll("button")].some((b) => b.textContent?.trim() === "Delegate")).toBe(true);
  });

  it("queued: a delegate result already queued goes first; a command mid-turn keeps the draft with a hint", async () => {
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    bean.chat!.mockResolvedValueOnce({ reply: "on it", model: "m", proposedDelegate: { projectPath: "/p", instruction: "audit", composedPrompt: "audit" } });
    await send("hi bean");
    await click("Delegate");
    const answer = hold();
    await send("long one");
    await act(async () => { listeners.onDelegateEvent!({ taskId: "task1", type: "done", result: "audit ok" } satisfies DelegateEvent); });
    await flush();
    await send("@bean");
    expect(composer().value).toBe("@bean");
    expect(root.textContent).toContain("Bean is still answering — send the command once the reply is in.");
    composer().value = "";
    await send("and then this");
    await act(async () => { answer({ reply: "done", model: "m" }); });
    await flush();
    await flush(); // the turn after the outcome's
    expect(chatCalls().slice(-3).map((c) => c.source)).toEqual(["typed", "loopback", "typed"]);
    expect(chatCalls().at(-1)!.message).toBe("and then this");
    expect(root.textContent).not.toContain("still answering");
  });

  it("queued: a failed turn or Stop sends nothing and returns the queued text above a newer draft", async () => {
    bean.chatStop = vi.fn();
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    let answer = hold();
    await send("first");
    await send("queued one");
    await send("queued two");
    composer().value = "newer draft";
    await act(async () => { answer({ reply: "Something went wrong.", model: "m", error: "boom" }); });
    await flush();
    expect(bean.chat).toHaveBeenCalledTimes(1);
    expect(waiting()).toEqual([]);
    expect(composer().value).toBe("queued one\n\nqueued two\nnewer draft");

    composer().value = "";
    answer = hold();
    await send("again");
    await send("after stop");
    await click("Stop");
    await act(async () => { answer({ reply: "", model: "m", stopped: true }); });
    await flush();
    expect(chatCalls().map((c) => c.message)).toEqual(["first", "again"]);
    expect(composer().value).toBe("after stop");
  });

  it("queued: a returned message whose reply can't fit beside the draft's stays as its bubble, marked not sent", async () => {
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    await send("hello");
    const replyTo = async (): Promise<void> => {
      const btn = [...root.querySelectorAll('[aria-label="Reply to this message"]')].at(-1) as HTMLButtonElement;
      await act(async () => { btn.click(); });
    };
    const answer = hold();
    await send("first");
    await replyTo();
    await send("quoting");
    await send("plain");
    await replyTo(); // the draft holds a reply now
    await act(async () => { answer({ reply: "Something went wrong.", model: "m", error: "boom" }); });
    await flush();
    expect(waiting()).toEqual([]);
    expect(composer().value).toBe("plain");
    expect(root.textContent).toContain("Not sent · Send again · Edit · Remove");
    expect([...root.querySelectorAll(".bean-bubble--user")].some((b) => b.textContent?.includes("quoting"))).toBe(true);
    // Renderer-only: sending the blocking draft keeps "quoting" out of that turn's history, then hands it back.
    await send("plain");
    expect(JSON.stringify(chatCalls().at(-1)!.history)).not.toContain("quoting");
    expect(root.textContent).not.toContain("Not sent");
    expect(composer().value).toBe("quoting");
  });

  it("queued: a connection lost as the reply comes changes nothing: the core sends what waits itself", async () => {
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    const answer = hold();
    await send("first");
    await send("queued");
    try {
      await act(async () => {
        answer({ reply: "ok", model: "m" });
        await Promise.resolve();
        listeners.onCoreStatus!({ kind: "remote", host: "me@box", state: "connecting" });
      });
      await flush();
      expect(chatCalls().map((c) => c.message)).toEqual(["first", "queued"]);
      expect(composer().value).toBe("");
    } finally {
      await act(async () => { listeners.onCoreStatus!({ kind: "local" }); });
    }
    await send("after reconnect");
    expect(chatCalls().at(-1)!.message).toBe("after reconnect");
    expect(waiting()).toEqual([]);
  });

  it("queued: a send while Bean answers frees room for a Not sent message too", async () => {
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    await send("hello");
    const replyTo = async (): Promise<void> => {
      const btn = [...root.querySelectorAll('[aria-label="Reply to this message"]')].at(-1) as HTMLButtonElement;
      await act(async () => { btn.click(); });
    };
    let answer = hold();
    await send("first");
    for (const t of ["q1", "q2", "q3"]) { await replyTo(); await send(t); }
    await act(async () => { answer({ reply: "x", model: "m", error: "boom" }); });
    await flush();
    expect(composer().value).toBe("q1");
    answer = hold();
    await send("q1"); // sent: q2 comes back, q3 still waits for room
    expect(composer().value).toBe("q2");
    await send("q2"); // queued behind q1's turn: q3 comes back now
    expect(composer().value).toBe("q3");
    expect(waiting()).toHaveLength(1);
    expect(waiting()[0]).toContain("q2");
    expect(root.textContent).not.toContain("Not sent");
  });

  it("queued: a Stop that loses the race to a finished reply still sends nothing", async () => {
    bean.chatStop = vi.fn();
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    const answer = hold();
    await send("first");
    await send("queued");
    await click("Stop");
    await act(async () => { answer({ reply: "done anyway", model: "m" }); });
    await flush();
    expect(chatCalls().map((c) => c.message)).toEqual(["first"]);
    expect(composer().value).toBe("queued");
  });

  it("queued: switching Off the record mid-turn hands the queued message back; a sent one keeps its bubble's id", async () => {
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    let answer = hold();
    await send("first");
    await send("typed on the record");
    await act(async () => { (root.querySelector(".bean-chat-incognito") as HTMLButtonElement).click(); });
    await flush();
    expect(waiting()).toEqual([]);
    expect(composer().value).toBe("typed on the record");
    composer().value = "";
    await send("queued off the record");
    const bubbleId = (root.querySelector(".bean-pending .bean-bubble--user") as HTMLElement).dataset.itemId;
    await act(async () => { answer({ reply: "ok", model: "m" }); });
    await flush();
    expect(chatCalls().at(-1)).toMatchObject({ message: "queued off the record", incognito: true, turnId: bubbleId });
  });

  it("queued: Cmd+W with a message queued hides the window and keeps it; a reviewed close drops only a private chat's, and asks first", async () => {
    bean.hideChat = vi.fn();
    bean.showChatForReview = vi.fn();
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    await act(async () => { (root.querySelector(".bean-chat-incognito") as HTMLButtonElement).click(); });
    hold();
    await send("first");
    await send("queued");
    await act(async () => { listeners.onReviewBeforeClose!({ mode: "tuck", requestId: 1 }); });
    await flush();
    expect(bean.hideChat).toHaveBeenCalledWith(1);
    expect(waiting()).toHaveLength(1);
    await act(async () => { listeners.onReviewBeforeClose!({ mode: "review", requestId: 2 }); });
    await flush();
    expect(bean.showChatForReview).toHaveBeenCalledWith(2);
    expect(root.textContent).toContain("Closing stops 2 tasks in 1 chat.");
    expect(bean.allowChatClose).not.toHaveBeenCalled();
    await click("Stop & close");
    expect(waiting()).toEqual([]);
    expect(bean.chat).toHaveBeenCalledTimes(1);
  });
  // #740: Stop / Esc Esc for Bean's own running turn.
  const esc = async (): Promise<void> => {
    const ta = root.querySelector("textarea.bean-input--composer") as HTMLTextAreaElement;
    await act(async () => { ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  };
  const hint = (): Element | null => root.querySelector(".bean-bubble--working .bean-agent-banner-hint");

  it("Bean's turn: the working row's Stop names that turn, shows Stopping…, then the receipts and Stopped by you.", async () => {
    bean.roomStop = vi.fn();
    Object.assign(bean, { stopWaits: true });
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    let answer!: (v: unknown) => void;
    bean.chat!.mockImplementationOnce(() => new Promise((r) => { answer = r; }));
    await send("first");
    const turnId = (bean.chat!.mock.calls[0]![0] as { turnId: string }).turnId;
    await click("Stop");
    expect(bean.roomStop).toHaveBeenCalledWith({ chatId: expect.any(String), turnId });
    const stopping = [...root.querySelectorAll(".bean-bubble--working button")].find((b) => b.textContent === "Stopping…") as HTMLButtonElement;
    expect(stopping.disabled).toBe(true);
    await act(async () => { answer({ reply: "", model: "m", stopped: true, actionsRan: false, remembered: [{ id: "x", text: "Lives in Seattle", createdAt: "" }] }); });
    await flush();
    expect(root.querySelector(".bean-bubble--working")).toBeNull();
    expect(root.textContent).toContain("🧠 Remembered — Lives in Seattle");
    expect([...root.querySelectorAll(".bean-status")].at(-1)?.textContent).toBe("Stopped by you. · Edit & resend");
    expect(root.textContent).not.toContain("Failed to reach Bean");
    await send("again");
    expect(root.textContent).toContain("ok");
    expect(bean.roomStop).toHaveBeenCalledTimes(1);
  });

  // #1866: Edit & resend on the stopped row.
  const lastStatus = (): string | null | undefined => [...root.querySelectorAll(".bean-status")].at(-1)?.textContent;
  const button = (label: string): boolean => [...root.querySelectorAll("button")].some((b) => b.textContent?.trim() === label);
  const stopNext = (res: Record<string, unknown> = {}): void => { bean.chat!.mockResolvedValueOnce({ reply: "", model: "m", stopped: true, ...res }); };

  it("stopped: warns unless the core says no action ran, never offers Try again, and only the latest turn has the button", async () => {
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    const warned = "Stopped by you. An action may already have run, so check before you resend. · Edit & resend";
    for (const [res, row] of [[{ actionsRan: false }, "Stopped by you. · Edit & resend"], [{ actionsRan: true }, warned], [{}, warned]] as const) {
      stopNext(res);
      await send("wrong date");
      expect(lastStatus()).toBe(row);
      expect(button("Try again")).toBe(false);
      expect([...root.querySelectorAll("button")].filter((b) => b.textContent === "Edit & resend")).toHaveLength(1);
    }
    await send("moving on");
    expect(button("Edit & resend")).toBe(false);
  });

  it("stopped: Edit & resend refills text, image and quote above a queued message Stop returned, and sends nothing", async () => {
    bean.chatStop = vi.fn();
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    await send("hello");
    const reply = async (): Promise<void> => { await act(async () => { ([...root.querySelectorAll('[aria-label="Reply to this message"]')].at(-1) as HTMLButtonElement).click(); }); };
    await reply();
    const paste = new Event("paste", { bubbles: true, cancelable: true });
    const file = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "shot.png", { type: "image/png" });
    Object.defineProperty(paste, "clipboardData", { value: { files: [file], items: [{ kind: "file", type: "image/png", getAsFile: () => file }], getData: () => "" } });
    await act(async () => { composer().dispatchEvent(paste); });
    await vi.waitFor(() => expect(root.querySelector(".bean-chat-pending-image")).not.toBeNull());
    const answer = hold();
    await send("wrong date");
    const sent = bean.chat!.mock.calls.at(-1)![0] as { images: unknown[]; history: ChatTurn[] };
    expect(sent.images).toHaveLength(1);
    await send("queued");
    await click("Stop");
    await act(async () => { answer({ reply: "", model: "m", stopped: true, actionsRan: false }); });
    await flush();
    expect(composer().value).toBe("queued");
    // A reply staged since doesn't fit beside the stopped one's: nothing is overwritten.
    await reply();
    await click("Edit & resend");
    expect(root.textContent).toContain("Send or clear the draft's images and reply first, then Edit & resend.");
    expect(composer().value).toBe("queued");
    await act(async () => { (root.querySelector('[aria-label="Cancel reply"]') as HTMLButtonElement).click(); });
    await click("Edit & resend");
    expect(composer().value).toBe("wrong date\nqueued");
    expect(root.querySelectorAll(".bean-chat-pending-image")).toHaveLength(1);
    expect([...root.querySelectorAll(".bean-bubble--user")].some((b) => b.textContent?.includes("wrong date"))).toBe(true);
    expect(bean.chat).toHaveBeenCalledTimes(2);
    await send("right date");
    const again = bean.chat!.mock.calls.at(-1)![0] as typeof sent;
    expect(again.images).toEqual(sent.images);
    expect(again.history.at(-1)).toEqual(sent.history.at(-1)); // the quote's framed block
  });

  it("stopped: a delegate's outcome turn keeps the plain row", async () => {
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    bean.chat!.mockResolvedValueOnce({ reply: "on it", model: "m", proposedDelegate: { projectPath: "/p", instruction: "audit", composedPrompt: "audit" } });
    await send("hi bean");
    await click("Delegate");
    stopNext();
    await act(async () => { listeners.onDelegateEvent!({ taskId: "task1", type: "done", result: "audit ok" } satisfies DelegateEvent); });
    await flush();
    expect(chatCalls().at(-1)).toMatchObject({ source: "loopback" });
    expect(lastStatus()).toBe("Stopped by you.");
  });

  it("Esc Esc stops Bean's turn; an Esc armed for one turn never carries to the queued loopback that follows", async () => {
    bean.roomStop = vi.fn();
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    bean.chat!.mockResolvedValueOnce({ reply: "on it", model: "m", proposedDelegate: { projectPath: "/p", instruction: "audit", composedPrompt: "audit" } });
    await send("hi bean");
    await click("Delegate");
    let first!: (v: unknown) => void;
    bean.chat!.mockImplementationOnce(() => new Promise((r) => { first = r; }));
    bean.chat!.mockImplementationOnce(() => new Promise(() => {}));
    await send("long one");
    // The delegate finishes mid-turn: its loopback queues behind it.
    await act(async () => { listeners.onDelegateEvent!({ taskId: "task1", type: "done", result: "audit ok" } satisfies DelegateEvent); });
    await flush();
    await esc();
    expect(hint()?.textContent).toBe("Esc again to stop");
    // The turn ends inside the Esc Esc window and the loopback starts in the same tick.
    await act(async () => { first({ reply: "done", model: "m" }); });
    await flush();
    expect(chatCalls().at(-1)).toMatchObject({ source: "loopback" });
    expect(hint()).toBeNull();
    await esc();
    expect(bean.roomStop).not.toHaveBeenCalled();
    await esc();
    expect(bean.roomStop).toHaveBeenCalledWith({ chatId: expect.any(String), turnId: (bean.chat!.mock.calls.at(-1)![0] as { turnId: string }).turnId });
  });

  it("agent mode: /skill runs its composed prompt in the live session — starts one, then steers it; no delegate card", async () => {
    bean.listSkills!.mockResolvedValue([
      { name: "Review PR", description: "review", body: "# Review PR\nCheck it.", target: "terminal" },
      { name: "shop", description: "browse", body: "# Shop\nBuy it.", target: "chat", browser: true },
    ]);
    bean.availableClis!.mockResolvedValue(["claude", "opencode"]);
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    await send("@claude");

    await send("/review-pr fix X");
    expect(bean.delegateStart).not.toHaveBeenCalled();
    const req = bean.liveStart!.mock.calls[0]![0];
    expect(req).toMatchObject({ agent: "claude", label: "▶ Review PR — fix X" });
    expect(req.ask).toContain("# Review PR");
    expect(req.ask).toContain("fix X");
    expect(root.textContent).toContain("▶ Review PR — fix X");
    expect(root.textContent).not.toContain("Check it.");

    await live({ type: "turn", result: "done" });
    await send("/skill:shop");
    expect(bean.liveSend).toHaveBeenCalledWith("s1", expect.stringContaining("# Shop"), expect.any(String));
    expect(bean.liveStart).toHaveBeenCalledTimes(1);

    // opencode has no browser: a browser skill is refused before anything is sent.
    await send("@opencode");
    await send("/shop");
    expect(root.textContent).toContain(`"shop" needs the browser; opencode can't`);
    expect(bean.liveStart).toHaveBeenCalledTimes(1);
    // An unknown /foo still goes to the CLI as typed.
    await send("/compact");
    expect(bean.liveStart).toHaveBeenLastCalledWith(expect.objectContaining({ agent: "opencode", ask: "/compact" }), expect.any(String));
    expect(bean.liveStart!.mock.calls.at(-1)![0].label).toBeUndefined();
  });
  describe("per-agent project + model (#612)", () => {
    const models = [
      { id: "sonnet", label: "sonnet", availableOn: ["claude"] },
      { id: "anthropic/opus", label: "opus", availableOn: ["claude"] },
      { id: "gpt-5", label: "gpt-5", availableOn: ["codex"] },
    ];
    const chip = (): HTMLElement => root.querySelector(".bean-agent-chip") as HTMLElement;
    const seg = (kind: "agent" | "project" | "model"): HTMLButtonElement =>
      root.querySelector(`.bean-agent-seg--${kind}`) as HTMLButtonElement;
    const openSeg = async (kind: "agent" | "project" | "model"): Promise<void> => {
      await act(async () => { seg(kind).click(); });
      await flush();
    };
    const modelRows = (): HTMLButtonElement[] => [...root.querySelectorAll<HTMLButtonElement>(".bean-chip-menu-row--model")];
    const pickIn = async (kind: "agent" | "project" | "model", label: string): Promise<void> => {
      await openSeg(kind);
      const row = [...root.querySelectorAll<HTMLButtonElement>(".bean-chip-menu-row")].find((b) => b.textContent?.trim().endsWith(label));
      if (!row) throw new Error(`no row "${label}" in ${kind}`);
      await act(async () => { row.click(); });
      await flush();
    };
    const liveSets = (): string[][] => bean.setModelMemory!.mock.calls.filter((c) => /^(live|desktop):/.test(String(c[0]))) as string[][];
    const mount = async (memory: Record<string, string>, customModels = models): Promise<void> => {
      bean.availableClis = vi.fn(async () => ["claude", "codex"]);
      bean.availableModels = vi.fn(async () => customModels);
      bean.listProjects = vi.fn(async () => [{ name: "P", path: "/p" }, { name: "Q", path: "/q" }]);
      bean.getModelMemory = vi.fn(async (k: string) => memory[k]);
      bean.setModelMemory = vi.fn(async () => undefined);
      await act(async () => { render(h(ChatWindow, {}), root); });
      await flush();
    };

    it("Bean mode shows the agent + effort segments with no project picker", async () => {
      await mount({});
      expect(chip().textContent?.trim()).toBe("Bean · default ▾");
      expect(seg("project")).toBeNull();
      await openSeg("agent");
      expect(root.textContent).not.toContain("No project — scratch workspace");
      expect(root.textContent).not.toContain("Agents work in");
    });

    it("Bean mode's effort is per chat: a pick rides on Bean's turns, default sends none", async () => {
      await mount({});
      await openSeg("model");
      const effortBtns = (): HTMLButtonElement[] => [...root.querySelectorAll<HTMLButtonElement>(".bean-effort-btn")];
      expect(effortBtns().map((b) => b.textContent)).toEqual(["default", "none", "low", "med", "high", "xhigh"]);
      await act(async () => { effortBtns().find((b) => b.textContent === "high")!.click(); });
      await flush();
      expect(chip().textContent?.trim()).toBe("Bean · high ▾");
      await send("think hard");
      expect(bean.chat!.mock.calls.at(-1)![0]).toMatchObject({ message: "think hard", effort: "high" });
      expect(bean.setModelMemory).not.toHaveBeenCalledWith(expect.stringContaining("effort"), expect.anything());
      await openSeg("model");
      await act(async () => { effortBtns().find((b) => b.textContent === "default")!.click(); });
      await flush();
      await send("plain");
      expect(bean.chat!.mock.calls.at(-1)![0]).not.toHaveProperty("effort");
    });

    it("first use picks the CLI's first configured model (no Agent default) and remembers model + project", async () => {
      await mount({});
      await send("@claude go");
      await click("Scratch");
      expect(bean.liveStart!.mock.calls[0]![0]).toMatchObject({ agent: "claude", projectPath: "", model: "sonnet" });
      expect(chip().textContent?.trim()).toBe("Claude Code · scratch · sonnet ▾");
      expect(liveSets()).toEqual([["live:model:claude", "sonnet"], ["desktop:live:project:claude", ""]]);
    });

    it("@claude <ask> in a new chat launches with Claude's remembered project and model; the chip and banner show them", async () => {
      await mount({ "live:model:claude": "anthropic/opus", "desktop:live:project:claude": "/q" });
      await send("@claude fix it");
      await enter(); // the picker's first choice: Claude's remembered project
      expect(bean.liveStart).toHaveBeenCalledWith(expect.objectContaining({ agent: "claude", projectPath: "/q", model: "anthropic/opus", ask: "fix it" }), expect.any(String));
      expect(chip().textContent?.trim()).toBe("Claude Code · Q · opus ▾");
      expect(root.querySelector(".bean-agent-banner")?.textContent).toContain("Claude Code · Q · opus");
      // While it runs, model rows are disabled; the picked one stays highlighted.
      await openSeg("model");
      expect(modelRows().map((b) => b.disabled)).toEqual([true, true]);
      expect(root.textContent).toContain("End session to change model");
      expect(modelRows().find((b) => b.classList.contains("bean-chip-menu-row--on"))?.textContent).toContain("opus");
    });

    it("a stale model falls back to the first configured model and a removed project is scratch", async () => {
      await mount({ "live:model:claude": "opus-old", "desktop:live:project:claude": "/gone" });
      await send("@claude go");
      expect(root.querySelector(".bean-project-picker")?.textContent).not.toContain("last used");
      await click("Scratch");
      expect(bean.liveStart!.mock.calls[0]![0]).toMatchObject({ projectPath: "", model: "sonnet" });
    });

    it("chip picks are per agent: claude → codex → claude keeps the unsent pick; re-picking the agent keeps it", async () => {
      await mount({ "live:model:codex": "gpt-5" });
      await pickIn("agent", "Claude Code");
      await pickIn("project", "P");
      await pickIn("model", "opus");
      expect(chip().textContent?.trim()).toBe("Claude Code · P · opus ▾");
      await openSeg("model");
      expect(modelRows().map((b) => b.textContent?.replace(/^✓ /, ""))).toEqual(["sonnet", "opus"]);
      await openSeg("model"); // the trigger toggles it closed
      await pickIn("agent", "Codex");
      // Codex has no remembered project: the window's stays; its own model comes back.
      expect(chip().textContent?.trim()).toBe("Codex · P · gpt-5 ▾");
      await pickIn("agent", "Claude Code");
      expect(chip().textContent?.trim()).toBe("Claude Code · P · opus ▾");
      await pickIn("agent", "Claude Code");
      expect(chip().textContent?.trim()).toBe("Claude Code · P · opus ▾");
      await send("go");
      expect(bean.liveStart).toHaveBeenCalledWith(expect.objectContaining({ agent: "claude", projectPath: "/p", model: "anthropic/opus" }), expect.any(String));
      expect(liveSets()).toEqual([["live:model:claude", "anthropic/opus"], ["desktop:live:project:claude", "/p"]]);
    });

    it("re-picking the project already shown holds it: an agent switch doesn't swap in that agent's remembered one", async () => {
      await mount({ "desktop:live:project:codex": "/q" });
      await pickIn("agent", "Claude Code");
      await pickIn("project", "No project — scratch workspace");
      await pickIn("agent", "Codex");
      expect(chip().textContent?.trim()).toContain("Codex · scratch");
      await send("go");
      expect(bean.liveStart!.mock.calls.at(-1)![0]).toMatchObject({ agent: "codex", projectPath: "" });
    });

    it("model + effort popover switches both in one open and remembers per-model effort", async () => {
      const withEfforts = [
        { id: "opus", label: "opus", availableOn: ["claude"], effortsByCli: { claude: { efforts: ["low", "medium", "high", "max"], defaultEffort: "high" } } },
        { id: "haiku", label: "haiku", availableOn: ["claude"], effortsByCli: { claude: { efforts: ["low", "medium", "high"], defaultEffort: "medium" } } },
      ];
      await mount({}, withEfforts as typeof models);
      await pickIn("agent", "Claude Code");
      expect(chip().textContent?.trim()).toBe("Claude Code · scratch · opus · high ▾");
      // Open model+effort once, switch to haiku (menu stays open and adopts haiku's default Medium), pick Low (menu closes).
      await openSeg("model");
      const haikuRow = modelRows().find((b) => b.textContent?.includes("haiku"))!;
      await act(async () => { haikuRow.click(); });
      await flush();
      expect(chip().textContent?.trim()).toBe("Claude Code · scratch · haiku · medium ▴");
      expect(root.querySelectorAll(".bean-effort-btn").length).toBe(3); // popover stayed open with haiku's efforts
      const lowBtn = [...root.querySelectorAll<HTMLButtonElement>(".bean-effort-btn")].find((b) => b.textContent === "low")!;
      await act(async () => { lowBtn.click(); });
      await flush();
      expect(root.querySelector(".bean-chip-menu-panel")).toBeNull();
      expect(chip().textContent?.trim()).toBe("Claude Code · scratch · haiku · low ▾");
      // Switching to opus restores opus's own default (High), not haiku's Low; picking Max on opus
      // then switching back to haiku restores haiku's remembered Low.
      await openSeg("model");
      const opusRow = modelRows().find((b) => b.textContent?.includes("opus"))!;
      await act(async () => { opusRow.click(); });
      await flush();
      expect(chip().textContent?.trim()).toBe("Claude Code · scratch · opus · high ▴");
      const maxBtn = [...root.querySelectorAll<HTMLButtonElement>(".bean-effort-btn")].find((b) => b.textContent === "max")!;
      await act(async () => { maxBtn.click(); });
      await flush();
      expect(chip().textContent?.trim()).toBe("Claude Code · scratch · opus · max ▾");
      await openSeg("model");
      const haikuRow2 = modelRows().find((b) => b.textContent?.includes("haiku"))!;
      await act(async () => { haikuRow2.click(); });
      await flush();
      expect(chip().textContent?.trim()).toBe("Claude Code · scratch · haiku · low ▴");
      // Close popover by clicking haiku again.
      const haikuRow3 = modelRows().find((b) => b.textContent?.includes("haiku"))!;
      await act(async () => { haikuRow3.click(); });
      await flush();
      await send("go");
      await click("Scratch");
      expect(bean.liveStart).toHaveBeenCalledWith(expect.objectContaining({ agent: "claude", model: "haiku", effort: "low" }), expect.any(String));
      expect(liveSets()).toEqual([
        ["live:model:claude", "haiku"],
        ["desktop:live:project:claude", ""],
        ["desktop:live:effort:claude:haiku", "low"],
      ]);
    });

    // The unit twin of live-stop.e2e.ts's chip check (#612).
    it("a relaunch restores the agent's project, model and effort from what the last start saved", async () => {
      const withEfforts = [
        { id: "sonnet", label: "sonnet", availableOn: ["claude"], effortsByCli: { claude: { efforts: ["low", "medium"], defaultEffort: "medium" } } },
        { id: "opus", label: "opus", availableOn: ["claude"], effortsByCli: { claude: { efforts: ["high", "max"], defaultEffort: "high" } } },
      ] as typeof models;
      await mount({}, withEfforts);
      await pickIn("agent", "Claude Code");
      await pickIn("project", "P");
      await pickIn("model", "opus");
      await act(async () => { [...root.querySelectorAll<HTMLButtonElement>(".bean-effort-btn")].find((b) => b.textContent === "max")!.click(); });
      await flush();
      await send("fix X");
      const saved = Object.fromEntries(liveSets()) as Record<string, string>;
      expect(saved).toEqual({ "live:model:claude": "opus", "desktop:live:project:claude": "/p", "desktop:live:effort:claude:opus": "max" });
      await act(async () => { render(null, root); });
      await mount(saved, withEfforts);
      expect(chip().textContent).toContain("Bean");
      await pickIn("agent", "Claude Code");
      expect(chip().textContent?.trim()).toBe("Claude Code · P · opus · max ▾");
    });

    it("an offer: a registered project wins, the card names the effective project and model, and its start isn't remembered", async () => {
      await mount({ "live:model:claude": "sonnet", "desktop:live:project:claude": "/q" });
      bean.chat!.mockResolvedValueOnce({ reply: "Hands-on.", model: "m", proposedLiveSession: { projectPath: "/p", instruction: "Do it" } });
      await send("do it");
      expect(root.textContent).toContain("This looks like a job for Claude Code in P on sonnet. Hand over this chat?");
      await click("Start");
      expect(bean.liveStart).toHaveBeenCalledWith(expect.objectContaining({ agent: "claude", projectPath: "/p", model: "sonnet", ask: "Do it" }), expect.any(String));
      expect(liveSets()).toEqual([]);
    });

    it("an offer with an unregistered project uses Claude's remembered one and first configured model", async () => {
      await mount({ "desktop:live:project:claude": "/q" });
      bean.chat!.mockResolvedValueOnce({ reply: "Hands-on.", model: "m", proposedLiveSession: { projectPath: "/scratch-abs", instruction: "Do it" } });
      await send("do it");
      expect(root.textContent).toContain("This looks like a job for Claude Code in Q on sonnet. Hand over this chat?");
      await click("Start");
      expect(bean.liveStart!.mock.calls[0]![0]).toMatchObject({ projectPath: "/q", model: "sonnet" });
    });

    it("a failed memory write doesn't fail the session", async () => {
      await mount({});
      bean.setModelMemory = vi.fn(async () => { throw new Error("disk full"); });
      const err = vi.spyOn(console, "error").mockImplementation(() => {});
      await send("@claude go");
      await click("Scratch");
      await live({ type: "started", projectPath: "/scratch", handedOver: 0 });
      expect(root.querySelector(".bean-agent-banner")).not.toBeNull();
      expect(bean.setModelMemory).toHaveBeenCalledTimes(1); // model failed → project not attempted
      err.mockRestore();
    });
  });

  describe("images (#628)", () => {
    const png = (): File => new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "shot.png", { type: "image/png" });
    const composer = (): HTMLTextAreaElement => root.querySelector("textarea.bean-input--composer") as HTMLTextAreaElement;
    /** `text` as an agent gets it: with the path the core gave each of `labels`. */
    const withPaths = (text: string, ...labels: number[]): RegExp =>
      new RegExp(`^${[`${text}\n`, ...labels.map((n) => `[Image #${n}]: `)].map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\n").replace(/: (?=\n|$)/g, ": /\\S+/bean-images-[^/]+/[0-9a-f-]{36}/[0-9a-f-]{36}\\.png")}$`);
    const drop = async (file: File): Promise<void> => {
      const ev = new Event("drop", { bubbles: true, cancelable: true });
      Object.defineProperty(ev, "dataTransfer", { value: { files: [file] } });
      await act(async () => { composer().dispatchEvent(ev); });
      await flush();
    };
    const mount = async (): Promise<void> => {
      bean.roomStageImage = vi.fn(async () => {});
      bean.getPathForFile = vi.fn(() => "");
      await act(async () => { render(h(ChatWindow, {}), root); });
      await flush();
    };

    it("a Finder drop and a browser drag are both staged; the agent gets the paths, the window only labels", async () => {
      await mount();
      await send("@claude");
      bean.getPathForFile!.mockReturnValueOnce("/Users/me/finder.png");
      await drop(png());
      await vi.waitFor(() => expect(composer().value).toBe("[Image #1] "));
      await drop(png());
      await vi.waitFor(() => expect(composer().value).toBe("[Image #1] [Image #2] "));
      expect(bean.roomStageImage).toHaveBeenCalledWith(expect.objectContaining({ do: "stage", image: { data: expect.any(String), mimeType: "image/png" }, create: {} }));
      await send(`compare ${composer().value}`);
      const req = bean.liveStart!.mock.calls[0]![0];
      expect(req.ask).toMatch(withPaths("compare [Image #1] [Image #2]", 1, 2));
      expect(req.label).toBe("compare [Image #1] [Image #2]");
      await live({ type: "started", projectPath: "/scratch", handedOver: 0 });
      // A label deleted before sending isn't sent; numbers keep increasing.
      await drop(png());
      await vi.waitFor(() => expect(composer().value).toBe("[Image #3] "));
      await send("and [Image #1] only");
      expect(bean.liveSend).toHaveBeenLastCalledWith("s1", expect.stringMatching(withPaths("and [Image #1] only", 1)), expect.any(String));
      expect(root.textContent).not.toContain("/Users/me/finder.png");
      expect(root.textContent).not.toContain("bean-images-");
      // Back in Bean mode a mapped label is refused inline; the text stays put.
      await send("@bean");
      await send("what about [Image #1]");
      expect(root.textContent).toContain("[Image #1] was attached for Claude Code — attach it again to show Bean.");
      expect(composer().value).toBe("what about [Image #1]");
      expect(bean.chat).not.toHaveBeenCalled();
    });

    it("Bean's image sent to several agents is staged once, though the send switches to the first of them", async () => {
      bean.availableClis!.mockResolvedValue(["claude", "codex"]);
      await mount();
      await drop(png());
      await vi.waitFor(() => expect(root.querySelector(".bean-chat-pending-image")).not.toBeNull());
      composer().value = "@claude @codex look";
      composer().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); // no act(): it would hold the renders in between
      await vi.waitFor(() => expect(composer().placeholder).toContain("Message Claude Code"));
      await flush();
      expect(bean.liveStart).toHaveBeenCalledTimes(2);
      expect(bean.roomStageImage).toHaveBeenCalledTimes(1);
      expect(composer().value).toBe("");
    });

    it("an image every one of several agents refuses comes back to Bean, and the resend gives it to each (#2021)", async () => {
      bean.availableClis!.mockResolvedValue(["claude", "codex"]);
      bean.liveStart!.mockImplementation(async () => ({ error: "Too many sessions." }));
      await mount();
      await drop(png());
      await vi.waitFor(() => expect(root.querySelector(".bean-chat-pending-image")).not.toBeNull());
      await send("@claude @codex look");
      await vi.waitFor(() => expect(composer().value).toBe("@claude @codex look"));
      await flush();
      expect(composer().placeholder).toContain("Message Bean");
      expect(root.querySelectorAll(".bean-chat-pending-image")).toHaveLength(1);
      bean.liveStart!.mockClear().mockImplementation(async (req: { agent: string }) => ({ sessionId: `s-${req.agent}`, handedOver: 0 }));
      await send(composer().value);
      await vi.waitFor(() => expect(bean.liveStart).toHaveBeenCalledTimes(2));
      for (const [req] of bean.liveStart!.mock.calls) expect(req.ask).toMatch(/^look \[Image #\d+\][\s\S]*\n\[Image #\d+\]: \//);
      expect(composer().placeholder).toContain("Message Claude Code");
    });

    it("a remote shell (#1540): a dropped file's own path means nothing to the core, so the image is staged", async () => {
      await mount();
      await send("@claude");
      try {
        await act(async () => { listeners.onCoreStatus!({ kind: "remote", host: "me@box", state: "attached" }); });
        await flush();
        bean.getPathForFile!.mockReturnValueOnce("C:\\Users\\me\\shot.png");
        await drop(png());
        await vi.waitFor(() => expect(composer().value).toBe("[Image #1] "));
        expect(bean.roomStageImage).toHaveBeenCalledTimes(1);
        // A Windows file dropped on the avatar arrives as its path — `C:` isn't a URL scheme.
        composer().value = "";
        await act(async () => { listeners.onComponentDroppedUrl!("C:\\Users\\me\\report.docx"); });
        await flush();
        expect(composer().value).toBe("");
        expect(root.textContent).toContain("That's a file on this machine — me@box can't open it.");
      } finally {
        await act(async () => { listeners.onCoreStatus!({ kind: "local" }); });
      }
    });

    it("a quoted message's [Image #N] label never expands in a multi-@ leg (#1513)", async () => {
      bean.availableClis!.mockResolvedValue(["claude", "codex"]);
      await mount();
      await send("@claude");
      bean.getPathForFile!.mockReturnValueOnce("/Users/me/finder.png");
      await drop(png());
      await vi.waitFor(() => expect(composer().value).toBe("[Image #1] "));
      await send("look at [Image #1]");
      const bubble = [...root.querySelectorAll(".bean-bubble--user")].find((b) => b.textContent?.includes("look at"))!;
      await act(async () => { (bubble.querySelector('[aria-label="Reply to this message"]') as HTMLButtonElement | null ?? bubble.parentElement!.querySelector('[aria-label="Reply to this message"]') as HTMLButtonElement).click(); });
      await flush();
      await send("compare @claude @codex");
      // The quote rides; its label is quoted text, not the user's own words: no path line.
      const codex = bean.liveStart!.mock.calls.map((c) => c[0] as { agent: string; ask: string }).find((r) => r.agent === "codex")!;
      expect(codex.ask).toContain("> look at [Image #1]");
      expect(codex.ask).not.toContain(".png");
      expect(bean.liveSend).toHaveBeenCalledWith(expect.anything(), expect.not.stringContaining(".png"), expect.anything());
    });

    it("an agent's [Image #N] label expands only for that agent, never a sibling (#1513)", async () => {
      bean.availableClis!.mockResolvedValue(["claude", "codex", "agy", "opencode"]);
      await mount();
      await send("@claude");
      bean.getPathForFile!.mockReturnValueOnce("/Users/me/finder.png");
      await drop(png());
      await vi.waitFor(() => expect(composer().value).toBe("[Image #1] "));
      await send("compare [Image #1] @claude @codex");
      expect(composer().value).toBe("");
      const ask = (agent: string): string => bean.liveStart!.mock.calls.map((c) => c[0] as { agent: string; ask: string }).find((r) => r.agent === agent)!.ask;
      expect(ask("claude")).toMatch(/\n\[Image #1\]: \/\S+\.png$/);
      expect(ask("codex")).toMatch(/^compare \[Image #1\]/);
      expect(ask("codex")).not.toContain(".png");
      // Neither recipient owns it: plain text for both.
      await send("again [Image #1] @agy @opencode");
      expect(ask("agy")).not.toContain(".png");
    });

    it("@claude <ask> carries pending Bean images as labels, and the hand-off marks earlier Bean image turns", async () => {
      bean.listSkills!.mockResolvedValue([{ name: "review", description: "r", body: "# review", target: "chat" }]);
      await mount();
      await drop(png());
      await send("what is this");
      expect(bean.chat).toHaveBeenCalledTimes(1);
      await drop(png());
      await vi.waitFor(() => expect(root.querySelector(".bean-chat-pending-image")).not.toBeNull());
      // `@claude /skill` can't carry Bean's image chips: refused, draft and chip kept.
      await send("@claude /review it");
      expect(root.textContent).toContain("Send @claude /skill without images");
      expect(composer().value).toBe("@claude /review it");
      expect(root.querySelector(".bean-chat-pending-image")).not.toBeNull();
      expect(bean.liveStart).not.toHaveBeenCalled();
      composer().value = "";
      await send("@claude fix it");
      await vi.waitFor(() => expect(bean.liveStart).toHaveBeenCalled());
      const req = bean.liveStart!.mock.calls[0]![0];
      expect(req.ask).toMatch(withPaths("fix it [Image #1]", 1));
      expect(req.history[0].text).toBe(`what is this\n${IMAGE_NOT_HANDED}`);
    });

    it("#951: a Finder drop and a paste each get a Bean-mode chip; ✕ and deleting the label remove it; the sent bubble shows thumbnails, never saved", async () => {
      await mount();
      await send("@claude");
      const chips = (): string[] => [...root.querySelectorAll(".bean-chat-pending-images .bean-chat-pending-image")].map((c) => c.getAttribute("title") ?? "");
      bean.getPathForFile!.mockReturnValueOnce("/Users/me/finder.png");
      await drop(png());
      const paste = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(paste, "clipboardData", { value: { items: [{ kind: "file", type: "image/png", getAsFile: () => png() }] } });
      await act(async () => { composer().dispatchEvent(paste); });
      await flush();
      await vi.waitFor(() => expect(chips()).toEqual(["[Image #1]", "[Image #2]"]));
      const chip = root.querySelector(".bean-chat-pending-image img") as HTMLImageElement;
      expect(chip.src).toMatch(/^data:image\/png;base64,/);
      // ✕ takes the label out of the composer; deleting the label text drops its chip.
      await act(async () => { (root.querySelector('button[aria-label="Remove [Image #1]"]') as HTMLButtonElement).click(); });
      expect(composer().value).not.toContain("[Image #1]");
      expect(chips()).toEqual(["[Image #2]"]);
      composer().value = "";
      await act(async () => { composer().dispatchEvent(new Event("input", { bubbles: true })); });
      expect(chips()).toEqual([]);
      // A sent bubble shows the thumbnail; it opens the preview overlay.
      await send("look [Image #2]");
      const thumb = root.querySelector(".bean-bubble--user .bean-chat-thumb img") as HTMLImageElement;
      expect(thumb.alt).toBe("[Image #2]");
      expect(chips()).toEqual([]);
      await act(async () => { (thumb.parentElement as HTMLButtonElement).click(); });
      expect(root.querySelector(".bean-image-preview")).not.toBeNull();
      expect(bean.liveStart!.mock.calls[0]![0].ask).toMatch(withPaths("look [Image #2]", 2));
      // Bean's history, the saved thread and the next agent's handoff keep the label only — no bytes,
      // no attachment marker.
      await live({ type: "started", projectPath: "/scratch", handedOver: 0 });
      await click("End"); // a fresh start next time: a new handoff
      await live({ type: "ended", reason: "stopped" });
      await send("hi");
      const history = chatCalls().at(-1)!.history;
      expect(history.some((t) => t.content.includes("[image attached]"))).toBe(false);
      const saved = JSON.stringify(chats.saved(chats.room().chatId));
      expect(saved).toContain("look [Image #2]");
      expect(saved).not.toContain("data:image");
      expect(saved).not.toContain("[image attached");
      await send("@claude again");
      const handoff = bean.liveStart!.mock.calls[1]![0].history.map((x: { text: string }) => x.text);
      expect(handoff).toContain("look [Image #2]");
      expect(JSON.stringify(handoff)).not.toMatch(/data:image|\[image attached/);
    });

    it("an image that can't be read or that the core refuses gets no label, and says why", async () => {
      await mount();
      await send("@claude");
      const failRead = vi.spyOn(FileReader.prototype, "readAsDataURL").mockImplementationOnce(function (this: FileReader) {
        setTimeout(() => this.onerror?.(new ProgressEvent("error") as ProgressEvent<FileReader>), 0);
      });
      await drop(png());
      await vi.waitFor(() => expect(root.textContent).toContain("Couldn't read that image."));
      failRead.mockRestore();
      await act(async () => { (root.querySelector(".bean-chat-incognito") as HTMLButtonElement).click(); });
      await flush();
      expect(bean.roomStageImage).toHaveBeenLastCalledWith(expect.objectContaining({ do: "invalidate", stickyPrivate: true }));
      await drop(png());
      await vi.waitFor(() => expect(root.textContent).toContain("Images can't be sent to agents in an off-the-record chat"));
      expect(composer().value).toBe("");
    });

    it("a draft with a staged image is back after a reload, and still sends it (#1942)", async () => {
      await mount();
      await send("@claude");
      await drop(png());
      await vi.waitFor(() => expect(composer().value).toBe("[Image #1] "));
      const { chatId, mountId } = (bean.roomStageImage!.mock.calls[0] as [{ chatId: string; mountId: string }])[0];
      window.dispatchEvent(new Event("pagehide"));
      expect(sessionStorage.getItem("bean.chat.stagedDrafts")).not.toContain("data:");
      bean.chatRelease = vi.fn();
      const release = chats.adapters.release;
      chats.adapters.release = () => {}; // a reloaded page lets go of nothing
      await act(async () => { render(null, root); });
      chats.adapters.release = release;
      await act(async () => { render(h(ChatWindow, {}), root); });
      await flush();
      expect(composer().value).toBe("[Image #1] ");
      await drop(png()); // a chip: the page is back on Bean
      await vi.waitFor(() => expect(root.querySelector(".bean-chat-pending-image")).not.toBeNull());
      await send("@claude see [Image #1]");
      await vi.waitFor(() => expect(bean.liveStart).toHaveBeenCalled());
      expect(bean.liveStart!.mock.calls[0]![0]).toMatchObject({ chatId });
      expect(bean.liveStart!.mock.calls[0]![1]).toBe(mountId);
      expect(bean.liveStart!.mock.calls[0]![0].ask).toMatch(/\n\[Image #1\]: \S+\.png\n\[Image #2\]: \S+\.png$/);
    });

    it("a note's own [Image #N] never brings the chat's image along; the note's real image does (#1942)", async () => {
      await mount();
      const data = `data:image/png;base64,${Buffer.from("note").toString("base64")}`;
      bean.noteImage = vi.fn(async () => data);
      bean.listNotes = vi.fn(async () => [{ slug: "plan", title: "Plan [Image #1]", version: 2, body: "old [Image #1] and ![](bean-image:0b0e8a3e-7c1d-4a55-9d0a-1f2e3d4c5b6a)" }]);
      await send("@claude hi");
      await live({ type: "started", projectPath: "/scratch", handedOver: 0 });
      await drop(png());
      await vi.waitFor(() => expect(composer().value).toBe("[Image #1] "));
      await act(async () => { bean.getPendingChatPrompt = vi.fn().mockResolvedValueOnce({ prompt: "Pick up Plan [Image #1].", label: "Continue: Plan", noteSlug: "plan", here: true }); listeners.onChatPrompt!(undefined); });
      await vi.waitFor(() => expect(bean.liveSend).toHaveBeenCalled());
      const sent = bean.liveSend!.mock.calls[0]![1] as string;
      expect(sent).not.toContain("[Image #1]");
      expect(sent).toContain("old [Image 1] and [Image #2]");
      expect(sent).toMatch(/\n\[Image #2\]: \S+\.png$/);
    });

    it("an image that can't follow its draft to another chat is said at once (#1942)", async () => {
      await mount();
      await send("@claude hi");
      await live({ type: "started", projectPath: "/scratch", handedOver: 0 });
      await live({ type: "turn", result: "hello" });
      await drop(png());
      await vi.waitFor(() => expect(composer().value).toBe("[Image #1] "));
      bean.roomStageImage = vi.fn(async () => { throw new Error("disk"); });
      await act(async () => { chats.rooms.deleted(chats.room().chatId); });
      await vi.waitFor(() => expect(root.textContent).toMatch(/Image #\d+ didn't come along to this chat — attach it again\./));
    });

    it("a draft whose chat is gone takes its images along to the new chat (#1942)", async () => {
      await mount();
      await send("@claude hi");
      await live({ type: "started", projectPath: "/scratch", handedOver: 0 });
      await live({ type: "turn", result: "hello" });
      await drop(png());
      await vi.waitFor(() => expect(composer().value).toBe("[Image #1] "));
      const gone = chats.room().chatId;
      await act(async () => { chats.rooms.deleted(gone); });
      await flush();
      await vi.waitFor(() => expect(composer().value).toMatch(/\[Image #\d+\]/));
      const label = /\[Image #(\d+)\]/.exec(composer().value)![1];
      expect(chats.adapters.images.holdsDraft((bean.roomStageImage!.mock.lastCall as [{ mountId: string; chatId: string }])[0].mountId)).toBe(true);
      expect((bean.roomStageImage!.mock.lastCall as [{ chatId: string }])[0].chatId).not.toBe(gone);
      await send(`@claude ${composer().value}`);
      await vi.waitFor(() => expect(bean.liveStart).toHaveBeenCalledTimes(2));
      expect(bean.liveStart!.mock.calls[1]![0].ask).toMatch(new RegExp(`\\n\\[Image #${label}\\]: \\S+\\.png$`));
    });

    describe("PDFs (#732)", () => {
      const pdf = (): File => new File(["%PDF-1.4\n%%EOF\n"], "r.pdf", { type: "application/pdf" });
      const paste = async (file: File): Promise<void> => {
        const ev = new Event("paste", { bubbles: true, cancelable: true });
        Object.defineProperty(ev, "clipboardData", { value: { items: [{ kind: "file", type: file.type, getAsFile: () => file }] } });
        await act(async () => { composer().dispatchEvent(ev); });
        await flush();
      };
      const pinned = async (path: string): Promise<void> => {
        bean.getPathForFile!.mockReturnValueOnce(path);
        await drop(pdf());
        await vi.waitFor(() => expect(root.querySelector(".bean-chat-pending-file")).not.toBeNull());
      };

      it("agent mode: a Finder drop inserts the path, a paste gets the notice; neither reaches Bean", async () => {
        await mount();
        await send("@claude");
        bean.getPathForFile!.mockReturnValueOnce("/Users/me/r.pdf");
        await drop(pdf());
        expect(composer().value).toBe("/Users/me/r.pdf ");
        composer().value = "";
        await paste(pdf());
        expect(root.textContent).toContain(DOC_NO_PATH);
        expect(composer().value).toBe("");
        expect(bean.chat).not.toHaveBeenCalled();
        expect(bean.liveStart).not.toHaveBeenCalled();
        expect(root.querySelector(".bean-chat-pending-file")).toBeNull();
      });

      it("a remote shell's avatar-dropped PDF (#1540): named from a Windows path, its path never handed to an agent", async () => {
        await mount();
        try {
          await act(async () => { listeners.onCoreStatus!({ kind: "remote", host: "me@box", state: "attached" }); });
          await flush();
          await act(async () => { listeners.onComponentDroppedUrl!([{ path: "C:\\Users\\me\\report.pdf", mimeType: "application/pdf", size: 15, data: "JVBERi0xLjQK" }]); });
          await vi.waitFor(() => expect(root.querySelector(".bean-chat-pending-file")?.textContent).toContain("report.pdf"));
          expect(root.querySelector(".bean-chat-pending-file")?.textContent).not.toContain("C:");
        } finally {
          await act(async () => { listeners.onCoreStatus!({ kind: "local" }); });
        }
        await send("@claude look");
        await vi.waitFor(() => expect(bean.liveStart).toHaveBeenCalled());
        expect((bean.liveStart!.mock.calls[0]![0] as { ask: string }).ask).not.toContain("report.pdf");
        expect(root.textContent).toContain(DOC_NO_PATH);
      });

      describe("text files (#1628)", () => {
        // A blank type, as Finder reports many of these.
        const text = (body: BlobPart = "a,b\n1,2\n", name = "Budget.CSV"): File => new File([body], name);
        const chip = (): Element | null => root.querySelector(".bean-chat-pending-file");
        const remote = async (textDocuments?: boolean): Promise<void> => {
          bean.handshake = vi.fn(async () => ({ contract: 10, core: "1.0.0", platform: "linux", capabilities: [], ...(textDocuments ? { textDocuments } : {}) }));
          await act(async () => { listeners.onCoreStatus!({ kind: "none" }); });
          await act(async () => { listeners.onCoreStatus!({ kind: "remote", host: "me@box", state: "attached" }); });
          await flush();
        };
        // Through "none", so the window reads this core's handshake again (it is kept module-wide).
        const local = async (): Promise<void> => {
          bean.handshake = vi.fn(async () => ({ contract: 10, core: "1.0.0", platform: "darwin", capabilities: ["systemControls", "terminalHandoff", "pty", "pathOpen"], textDocuments: true }));
          await act(async () => { listeners.onCoreStatus!({ kind: "none" }); });
          await act(async () => { listeners.onCoreStatus!({ kind: "local" }); });
          await flush();
        };
        const mountLocal = async (): Promise<void> => { await mount(); await local(); await flush(); };

        it("drop, avatar drop and paste pin one document, re-sent every turn; a new one replaces it", async () => {
          await mountLocal();
          await drop(text());
          await vi.waitFor(() => expect(chip()?.textContent).toContain("Budget.CSV · 1 KB"));
          expect(chip()?.textContent).not.toContain("Use path"); // no path on disk
          expect(bean.chat).not.toHaveBeenCalled();
          await send("what stands out?");
          await send("and now?");
          const doc = { data: btoa("a,b\n1,2\n"), filename: "Budget.CSV" };
          expect(bean.chat!.mock.calls.map((c) => (c[0] as { documents?: unknown }).documents)).toEqual([[doc], [doc]]);
          await paste(text("# hi", "n.md"));
          await vi.waitFor(() => expect(chip()?.textContent).toContain("n.md"));
          expect(root.textContent).toContain("n.md replaces Budget.CSV — Bean reads only one document per chat.");
        });

        it("an avatar drop attaches in Bean mode and is typed as its path in agent mode", async () => {
          await mountLocal();
          const dropped = [{ path: "/Users/me/n.txt", mimeType: "", size: 2, data: btoa("hi") }];
          await act(async () => { listeners.onComponentDroppedUrl!(dropped); });
          await vi.waitFor(() => expect(chip()?.textContent).toContain("n.txt"));
          // Picked in the pill, the chat stays blank, so the next drop lands in it rather than a new one.
          await act(async () => { root.querySelector<HTMLButtonElement>(".bean-agent-seg--agent")!.click(); });
          await act(async () => { [...document.querySelectorAll<HTMLButtonElement>(".bean-chip-menu-row")].find((b) => b.textContent!.includes("Claude Code"))!.click(); });
          await flush();
          expect(composer().value).toBe("/Users/me/n.txt"); // the pending file went over as its path
          composer().value = "";
          await act(async () => { listeners.onComponentDroppedUrl!([...dropped]); });
          await flush();
          expect(composer().value).toBe("/Users/me/n.txt ");
          composer().value = "";
          bean.getPathForFile!.mockReturnValueOnce("/Users/me/n.txt");
          await drop(text("hi", "n.txt"));
          expect(composer().value).toBe("/Users/me/n.txt ");
          expect(chip()).toBeNull();
        });

        it("refuses what it can't read whole, saying why; two documents or a folder never attach", async () => {
          await mountLocal();
          for (const [file, why] of [
            [text("x".repeat(1024 * 1024 + 1)), "1 MB or smaller"], [text(""), "empty"],
            [text(new Uint8Array([97, 0, 98])), "isn't plain text"], [text(new Uint8Array([0xff, 0x41])), "isn't UTF-8"],
          ] as const) {
            await drop(file);
            await vi.waitFor(() => expect(root.querySelector(".bean-status--error")?.textContent).toContain(why));
            expect(chip()).toBeNull();
          }
          const dropOf = async (dt: unknown): Promise<void> => {
            const ev = new Event("drop", { bubbles: true, cancelable: true });
            Object.defineProperty(ev, "dataTransfer", { value: dt });
            await act(async () => { composer().dispatchEvent(ev); });
            await flush();
          };
          await dropOf({ files: [text(), pdf()] });
          expect(root.textContent).toContain("Only one document can be attached per chat.");
          bean.getPathForFile!.mockReturnValueOnce("/Users/me/notes.md");
          await dropOf({ files: [text("", "notes.md")], items: [{ webkitGetAsEntry: () => ({ isDirectory: true }) }] });
          expect(composer().value).toBe("/Users/me/notes.md ");
          expect(chip()).toBeNull();
        });

        it("Use path instead swaps the file for its path; a rejected turn unpins it with fitting words", async () => {
          await mountLocal();
          bean.getPathForFile!.mockReturnValueOnce("/Users/me/b.csv");
          await drop(text("a", "b.csv"));
          await vi.waitFor(() => expect(chip()).not.toBeNull());
          composer().value = "read";
          composer().setSelectionRange(4, 4);
          await act(async () => { ([...root.querySelectorAll("button")].find((b) => b.textContent === "Use path instead"))!.click(); });
          expect(composer().value).toBe("read /Users/me/b.csv ");
          expect(chip()).toBeNull();
          composer().value = "";
          await drop(text("a", "b.csv"));
          await vi.waitFor(() => expect(chip()).not.toBeNull());
          bean.chat!.mockResolvedValueOnce({ reply: "Failed.", model: "m", error: "too long" });
          await send("sum");
          await vi.waitFor(() => expect(root.textContent).toContain("I couldn't read b.csv — it may be too long for this model."));
          expect(root.textContent).not.toMatch(/password-protected|too many pages/);
          expect(chip()).toBeNull();
        });

        it("a sprout report attaches unsent, with no path; an unused agent chat goes back to Bean, a used one is left alone (#1715)", async () => {
          await mountLocal();
          const report = (name: string) => [{ path: "", name, mimeType: "text/markdown", size: 2, data: btoa("hi") }];
          const first = "weekly report 2026-12-24 08-00.md";
          await act(async () => { root.querySelector<HTMLButtonElement>(".bean-agent-seg--agent")!.click(); });
          await act(async () => { [...document.querySelectorAll<HTMLButtonElement>(".bean-chip-menu-row")].find((b) => b.textContent!.includes("Claude Code"))!.click(); });
          await flush();
          composer().blur();
          await act(async () => { listeners.onComponentDroppedUrl!(report(first)); });
          await vi.waitFor(() => expect(chip()?.textContent).toContain(first));
          expect(composer().value).toBe("");
          expect(document.activeElement).toBe(composer());
          expect(chip()?.textContent).not.toContain("Use path");
          expect(bean.chat).not.toHaveBeenCalled();
          await send("compare 2 and 4");
          expect(bean.liveStart).not.toHaveBeenCalled();
          expect(bean.chat!.mock.calls.map((c) => (c[0] as { documents?: unknown }).documents)).toEqual([[{ data: btoa("hi"), filename: first }]]);
          // The chat is in use now: the next report opens another one.
          const second = "daily report 2026-12-24 09-00.md";
          await act(async () => { listeners.onComponentDroppedUrl!(report(second)); });
          await vi.waitFor(() => expect([...root.querySelectorAll(".bean-chat-pending-file")].some((c) => c.textContent!.includes(second))).toBe(true));
          expect(root.textContent).not.toContain(`replaces ${first}`);
          expect(bean.chat).toHaveBeenCalledTimes(1);
        });

        it("a report over 1 MB is refused with the reason (#1715)", async () => {
          await mountLocal();
          await act(async () => { listeners.onComponentDroppedUrl!([{ path: "", name: "w report 2026-12-24 08-00.md", mimeType: "text/markdown", size: 1024 * 1024 + 1 }]); });
          await flush();
          expect(root.textContent).toContain("Text files must be 1 MB or smaller.");
          expect(chip()).toBeNull();
        });

        const docsSent = (): unknown[] => bean.chat!.mock.calls.map((c) => {
          const r = c[0] as { message: string; documents?: Array<{ filename: string }> };
          return [r.message, r.documents?.map((d) => d.filename)];
        });
        const pin = async (name: string): Promise<void> => {
          await drop(text(name, name));
          await vi.waitFor(() => expect(chip()?.textContent).toContain(name));
        };
        const holdTurn = (): ((v: unknown) => Promise<void>) => {
          let finish!: (v: unknown) => void;
          bean.chat!.mockImplementationOnce(() => new Promise((r) => { finish = r; }));
          return async (v) => { await act(async () => { finish(v); }); await flush(); await flush(); };
        };

        it("a queued message never sends a file dropped after it; one sent with a file carries that file", async () => {
          await mountLocal();
          const finish = holdTurn();
          await send("first");
          await send("queued");
          await pin("late.md");
          await finish({ reply: "ok", model: "m" });
          expect(docsSent()).toEqual([["first", undefined], ["queued", undefined]]);
          expect(chip()?.textContent).toContain("late.md"); // still staged
          const finish2 = holdTurn();
          await act(async () => { (chip()!.querySelector("button[aria-label]") as HTMLButtonElement).click(); });
          await send("third");
          await pin("a.md");
          await send("about a");
          await pin("b.md");
          await finish2({ reply: "ok", model: "m" });
          expect(docsSent().slice(2)).toEqual([["third", undefined], ["about a", ["a.md"]]]);
          await send("about b");
          expect(docsSent().at(-1)).toEqual(["about b", ["b.md"]]);
        });

        it("removing a queued message's file sends the message without it; a failed turn hands both back unsent", async () => {
          await mountLocal();
          const finish = holdTurn();
          await send("first");
          await pin("a.md");
          await send("about a");
          await act(async () => { (chip()!.querySelector("button[aria-label]") as HTMLButtonElement).click(); });
          await finish({ reply: "ok", model: "m" });
          expect(docsSent()).toEqual([["first", undefined], ["about a", undefined]]);
          const fail = holdTurn();
          await send("second");
          await pin("b.md");
          await send("about b");
          await fail({ reply: "Failed.", model: "m", error: "boom" });
          expect(composer().value).toBe("about b");
          expect(chip()?.textContent).toContain("b.md");
          expect(docsSent()).toHaveLength(3);
          // The attached document is the chat's: every turn from here on has it.
          composer().value = "";
          await click("Try again");
          expect(docsSent().at(-1)).toEqual(["second", ["b.md"]]);
        });

        it("a file dropped while a mixed send stages its images holds that send (#1513)", async () => {
          bean.availableClis!.mockResolvedValue(["claude", "codex"]);
          await mountLocal();
          let staged!: () => void;
          bean.roomStageImage = vi.fn(() => new Promise<void>((r) => { staged = r; }));
          await drop(png());
          await vi.waitFor(() => expect(root.querySelector(".bean-chat-pending-image")).not.toBeNull());
          await send("@bean @claude look");
          bean.getPathForFile!.mockReturnValueOnce("/Users/me/late.md");
          await pin("late.md");
          await act(async () => { staged(); });
          await flush();
          expect(bean.chat).not.toHaveBeenCalled();
          expect(bean.liveStart).not.toHaveBeenCalled();
          expect(root.textContent).toContain("The attached document changed while the images were attached — nothing was sent.");
          expect(composer().value).toBe("@bean @claude look");
          expect(chip()?.textContent).toContain("late.md");
        });

        it("Try again takes the same file dropped again, for a follow-up too", async () => {
          await mountLocal();
          await pin("a.md");
          bean.chat!.mockResolvedValueOnce({ reply: "Failed.", model: "m", error: "boom" });
          await send("sum");
          expect(chip()).toBeNull();
          await pin("a.md");
          await click("Try again");
          expect(docsSent()).toEqual([["sum", ["a.md"]], ["sum", ["a.md"]]]);
          bean.chat!.mockResolvedValueOnce({ reply: "Failed.", model: "m", error: "boom" });
          await send("more");
          await pin("a.md");
          await click("Try again");
          expect(docsSent().slice(2)).toEqual([["more", ["a.md"]], ["more", ["a.md"]]]);
        });

        it.each([[true, "n.txt"], [undefined, "too old to read text files"]])("an avatar drop waits out a pending remote handshake (textDocuments: %s)", async (textDocuments, shown) => {
          // Fresh modules: the last handshake is kept module-wide, so only a new window has none.
          vi.resetModules();
          let answer!: (h: unknown) => void;
          bean.handshake = vi.fn(() => new Promise((r) => { answer = r; }));
          bean.getPathForFile = vi.fn(() => "");
          const p = await import("preact");
          const { act: act2 } = await import("preact/test-utils");
          const { ChatWindow: Fresh } = await import("../src/renderer/components/chat/ChatWindow.js");
          const settle = (fn: () => void): Promise<void> => act2(async () => { fn(); for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 5)); }) as Promise<void>;
          const el = document.body.appendChild(document.createElement("div"));
          const mine = { ...listeners }; // the fresh window's listeners replace the shared ones: put them back
          try {
            await settle(() => p.render(p.h(Fresh, {}), el));
            await settle(() => listeners.onCoreStatus!({ kind: "remote", host: "me@box", state: "attached" }));
            await settle(() => listeners.onComponentDroppedUrl!([{ path: "/Users/me/n.txt", mimeType: "", size: 2, data: btoa("hi") }]));
            expect(el.textContent).toContain("Waiting for the core…");
            expect(el.querySelector(".bean-chat-pending-file")).toBeNull();
            await settle(() => answer({ contract: 10, core: "1.0.0", platform: "linux", capabilities: [], ...(textDocuments ? { textDocuments } : {}) }));
            await vi.waitFor(() => expect(el.textContent).toContain(shown));
            expect(el.textContent).not.toContain("Waiting for the core…");
            expect(el.querySelector(".bean-chat-pending-file") !== null).toBe(textDocuments === true);
          } finally {
            await settle(() => p.render(null, el));
            el.remove();
            Object.assign(listeners, mine);
          }
        });

        it("a remote core reads one only when its handshake says so; an older one still takes PDFs", async () => {
          await mount();
          try {
            await remote();
            await drop(text());
            expect(root.textContent).toContain("The core on me@box is too old to read text files — update it");
            expect(chip()).toBeNull();
            await drop(pdf());
            await vi.waitFor(() => expect(chip()?.textContent).toContain("r.pdf"));
            await remote(true);
            bean.getPathForFile!.mockReturnValueOnce("/Users/me/Budget.CSV");
            await drop(text());
            await vi.waitFor(() => expect(chip()?.textContent).toContain("Budget.CSV"));
            expect(chip()?.textContent).not.toContain("Use path");
          } finally {
            await local();
          }
        });
      });

      it("@claude <ask> is measured with the pending PDF's path: too long holds the draft and keeps the PDF (#1512)", async () => {
        await mount();
        await pinned("/Users/me/r.pdf");
        const draft = `@claude ${"x".repeat(31_995)}`;
        await send(draft);
        expect(root.textContent).toContain("That message is too long to send");
        expect(composer().value).toBe(draft);
        expect(bean.liveStart).not.toHaveBeenCalled();
        expect(root.querySelector(".bean-chat-pending-file")).not.toBeNull();
      });

      it("@bean @claude with image chips and a PDF (#1513): staged once, Bean gets the bytes and file, Claude labels and paths", async () => {
        bean.availableClis!.mockResolvedValue(["claude", "codex"]);
        await mount();
        await drop(png());
        await vi.waitFor(() => expect(root.querySelector(".bean-chat-pending-image")).not.toBeNull());
        await pinned("/Users/me/r.pdf");
        await send("@bean @claude look");
        await vi.waitFor(() => expect(bean.chat).toHaveBeenCalled());
        expect(bean.roomStageImage).toHaveBeenCalledTimes(1);
        const req = bean.chat!.mock.calls[0]![0] as { message: string; images?: unknown[]; documents?: unknown[]; coRecipients?: string[] };
        expect(req).toMatchObject({ message: "look", coRecipients: ["claude"], documents: [{ filename: "r.pdf" }] });
        expect(req.images).toHaveLength(1);
        const ask = (bean.liveStart!.mock.calls[0]![0] as { ask: string }).ask;
        expect(ask).toMatch(/^\/Users\/me\/r\.pdf look \[Image #1\]/);
        expect(ask).toMatch(/\n\[Image #1\]: \/\S+\.png$/);
        expect(root.querySelectorAll(".bean-bubble--user")).toHaveLength(1);
      });

      it("the draft stays, read-only, until the images are staged; only then is it sent and cleared (#1513)", async () => {
        bean.availableClis!.mockResolvedValue(["claude", "codex"]);
        await mount();
        let staged!: () => void;
        bean.roomStageImage = vi.fn(() => new Promise<void>((r) => { staged = r; }));
        await drop(png());
        await vi.waitFor(() => expect(root.querySelector(".bean-chat-pending-image")).not.toBeNull());
        await send("@bean @claude look");
        expect(composer().value).toBe("@bean @claude look");
        expect(composer().readOnly).toBe(true);
        expect(bean.chat).not.toHaveBeenCalled();
        await act(async () => { staged(); });
        await flush();
        expect(composer().value).toBe("");
        expect(composer().readOnly).toBe(false);
        expect(bean.chat).toHaveBeenCalledTimes(1);
        expect(bean.liveStart).toHaveBeenCalledTimes(1);
      });

      it("a held multi-@ send never names the thread: the next send that goes does (#1513)", async () => {
        bean.availableClis!.mockResolvedValue(["claude", "codex"]);
        await mount();
        bean.roomStageImage = vi.fn(async () => { throw new Error("disk"); });
        await drop(png());
        await vi.waitFor(() => expect(root.querySelector(".bean-chat-pending-image")).not.toBeNull());
        await send("@bean @claude secret draft");
        await vi.waitFor(() => expect(root.textContent).toContain("Nothing was sent"));
        composer().value = "";
        await act(async () => { (root.querySelector('.bean-chat-pending-image button') as HTMLButtonElement | null)?.click(); });
        await send("plain hello");
        expect(chats.room().title).toBe("plain hello");
      });

      it("each queued mixed send carries its own PDF; a Stop on its first attachment unpins it (#1513)", async () => {
        bean.availableClis!.mockResolvedValue(["claude", "codex"]);
        let finish!: (v: unknown) => void;
        bean.chat!.mockImplementationOnce(() => new Promise((r) => { finish = r; }));
        await mount();
        const pin = async (name: string, path: string): Promise<void> => {
          bean.getPathForFile!.mockReturnValueOnce(path);
          await drop(new File([`%PDF-1.4\n% ${name}\n%%EOF\n`], name, { type: "application/pdf" }));
          await vi.waitFor(() => expect(root.querySelector(".bean-chat-pending-file")).not.toBeNull());
        };
        await send("think hard");
        await pin("a.pdf", "/Users/me/a.pdf");
        await send("@bean @claude summarize A");
        await pin("b.pdf", "/Users/me/b.pdf");
        await send("@bean @codex summarize B");
        bean.chat!.mockResolvedValueOnce({ reply: "on A", model: "m" }).mockResolvedValueOnce({ reply: "", model: "m", stopped: true, error: "stopped" });
        await act(async () => { finish({ reply: "done", model: "m" }); });
        await flush();
        await flush();
        const docs = bean.chat!.mock.calls.slice(1).map((c) => (c[0] as { message: string; documents?: Array<{ filename: string }> }));
        expect(docs.map((d) => [d.message, d.documents?.map((x) => x.filename)])).toEqual([
          ["summarize A", ["a.pdf"]], ["summarize B", ["b.pdf"]],
        ]);
        // B's turn was stopped while attaching b.pdf: it isn't pinned for the next message.
        await flush();
        await send("@bean anything else?");
        expect((bean.chat!.mock.calls.at(-1)![0] as { documents?: unknown }).documents).toBeUndefined();
      });

      it("a mixed send queued behind Bean keeps its PDF for Bean: a later agent send doesn't take it (#1513)", async () => {
        bean.availableClis!.mockResolvedValue(["claude", "codex"]);
        let finish!: (v: unknown) => void;
        bean.chat!.mockImplementationOnce(() => new Promise((r) => { finish = r; }));
        await mount();
        await send("think hard");
        await pinned("/Users/me/r.pdf");
        await send("@bean @claude summarize A");
        await send("@codex unrelated task");
        const ask = (agent: string): string => bean.liveStart!.mock.calls.map((c) => c[0] as { agent: string; ask: string }).find((r) => r.agent === agent)!.ask;
        expect(ask("claude")).toMatch(/^\/Users\/me\/r\.pdf summarize A/);
        expect(ask("codex")).not.toContain("r.pdf");
        await act(async () => { finish({ reply: "done", model: "m" }); });
        await flush();
        expect(bean.chat!.mock.calls[1]![0]).toMatchObject({ message: "summarize A", documents: [{ filename: "r.pdf" }] });
        expect([...root.querySelectorAll(".bean-bubble--user")].some((b) => b.textContent?.includes("summarize A") && b.querySelector(".bean-chat-file"))).toBe(true);
      });

      it("a failed staging sends nothing to anyone and keeps the draft (#1513)", async () => {
        bean.availableClis!.mockResolvedValue(["claude", "codex"]);
        await mount();
        bean.roomStageImage = vi.fn(async () => { throw new Error("disk"); });
        await drop(png());
        await vi.waitFor(() => expect(root.querySelector(".bean-chat-pending-image")).not.toBeNull());
        await send("@bean @claude look");
        await vi.waitFor(() => expect(composer().value).toBe("@bean @claude look"));
        expect(root.textContent).toContain("Nothing was sent");
        expect(root.querySelector(".bean-chat-pending-image")).not.toBeNull();
        expect(bean.chat).not.toHaveBeenCalled();
        expect(bean.liveStart).not.toHaveBeenCalled();
      });

      it("a pathless pending PDF holds a mixed @bean send; agents alone get one path and it leaves Bean (#1513)", async () => {
        bean.availableClis!.mockResolvedValue(["claude", "codex"]);
        await mount();
        await paste(pdf());
        await send("@bean @claude sum it");
        expect(root.textContent).toContain("That document has no file path");
        expect(composer().value).toBe("@bean @claude sum it");
        expect(bean.chat).not.toHaveBeenCalled();
        expect(bean.liveStart).not.toHaveBeenCalled();
        await act(async () => { (root.querySelector('.bean-chat-pending-file button') as HTMLButtonElement | null)?.click(); });
        await flush();
        await pinned("/Users/me/r.pdf");
        await send("@claude @codex sum it");
        const asks = bean.liveStart!.mock.calls.map((c) => (c[0] as { ask: string }).ask);
        expect(asks).toHaveLength(2);
        for (const a of asks) expect(a).toMatch(/^\/Users\/me\/r\.pdf sum it/);
        expect(root.querySelector(".bean-chat-pending-file")).toBeNull();
      });

      it("@claude <ask> carries a pending PDF as its path and unpins it", async () => {
        await mount();
        await pinned("/Users/me/r.pdf");
        await send("@claude sum it up");
        await vi.waitFor(() => expect(bean.liveStart).toHaveBeenCalled());
        expect(bean.liveStart!.mock.calls[0]![0].ask).toBe("/Users/me/r.pdf sum it up");
        await send("@bean");
        expect(root.querySelector(".bean-chat-pending-file")).toBeNull();
        expect(bean.chat).not.toHaveBeenCalled();
      });

      it("a pending PDF waits for the user's message: a delegate ending meanwhile doesn't send it", async () => {
        await mount();
        bean.chat!.mockResolvedValueOnce({ reply: "on it", model: "m", proposedDelegate: { projectPath: "/p", instruction: "audit", composedPrompt: "audit" } });
        await send("hi bean");
        await click("Delegate");
        await pinned("/Users/me/r.pdf");
        await act(async () => { listeners.onDelegateEvent!({ taskId: "task1", type: "done", result: "ok" } satisfies DelegateEvent); });
        await flush();
        expect(bean.chat!.mock.calls.at(-1)![0]).toMatchObject({ source: "loopback" });
        expect(bean.chat!.mock.calls.at(-1)![0]).not.toHaveProperty("documents");
        await send("sum it up");
        expect(bean.chat!.mock.calls.at(-1)![0]).toMatchObject({ source: "typed", documents: [{ filename: "r.pdf" }] });
        expect(root.querySelector(".bean-bubble--user .bean-chat-file")?.textContent).toContain("r.pdf");
      });

      it("@claude <ask> with a pathless pending PDF sends the ask alone, with the notice", async () => {
        await mount();
        await pinned("");
        await send("@claude sum it up");
        await vi.waitFor(() => expect(bean.liveStart).toHaveBeenCalled());
        expect(bean.liveStart!.mock.calls[0]![0].ask).toBe("sum it up");
        expect(root.textContent).toContain(DOC_NO_PATH);
      });

      it("a bare /claude puts a pending PDF's path in the composer; a sent one is marked in the hand-off, never its path", async () => {
        await mount();
        await pinned("/Users/me/r.pdf");
        await send("what is this");
        expect(bean.chat).toHaveBeenCalledTimes(1);
        await send("@claude");
        expect(composer().value).toBe("");
        await send("@bean");
        await pinned("/Users/me/s.pdf");
        await send("@claude");
        expect(composer().value).toBe("/Users/me/s.pdf");
        await send("go");
        const req = bean.liveStart!.mock.calls[0]![0];
        expect(req.history[0].text).toBe("what is this\n[PDF attached: r.pdf — not handed over]");
        expect(JSON.stringify(req.history)).not.toContain("/Users/me");
      });
    });

    it("a bare /claude hands pending Bean images back to the composer as labels", async () => {
      await mount();
      await drop(png());
      await vi.waitFor(() => expect(root.querySelector(".bean-chat-pending-image")).not.toBeNull());
      await send("@claude");
      await vi.waitFor(() => expect(composer().value).toBe("[Image #1] "));
      // The Bean chip became the label's chip (#951): one chip, titled by its label.
      expect([...root.querySelectorAll(".bean-chat-pending-image")].map((c) => c.getAttribute("title"))).toEqual(["[Image #1]"]);
      expect(bean.liveStart).not.toHaveBeenCalled();
    });
  });

  it("#746: a live row is \"Not read yet\" until picked up; pickup mid-turn splits the bubble; refusal and end clear rows", async () => {
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    const pending = (): string[] => [...root.querySelectorAll(".bean-pending .bean-bubble--user")].map((b) => b.textContent?.replace(b.querySelector(".bean-bubble-time")?.textContent ?? "", "") ?? "");
    await send("@claude fix X");
    await live({ type: "started", projectPath: "/scratch", handedOver: 0 });
    // Addressed rows carry a `→ Agent` badge (#1453).
    expect(pending()).toEqual(["You: → to Claude Codefix X (not read yet)"]);
    expect(root.querySelector(".bean-pending-caption")?.textContent).toBe("Not read yet");
    await live({ type: "consumed", count: 1 });
    expect(pending()).toEqual([]);
    await live({ type: "text", text: "Looking around." });
    await live({ type: "output", line: "▸ Bash" });

    // Mid-tool steer: the row waits below the open bubble, then pickup moves the bubble under it.
    await send("also add a test");
    expect(pending()).toHaveLength(1);
    await live({ type: "consumed", count: 1 });
    expect(pending()).toEqual([]);
    await live({ type: "text", text: "Adding the test." });
    await live({ type: "turn", result: "Adding the test.", durationMs: 1000 });
    const order = [...root.querySelectorAll(".bean-bubble--user, .bean-bubble--bean")].map((b) => b.textContent ?? "");
    const at = (s: string): number => order.findIndex((t) => t.includes(s));
    expect(at("fix X")).toBeLessThan(at("Looking around."));
    expect(at("Looking around.")).toBeLessThan(at("also add a test"));
    expect(at("also add a test")).toBeLessThan(at("Adding the test."));
    expect(root.querySelectorAll(".bean-agent-footer")).toHaveLength(1); // only the newest bubble

    // A refused send clears its own row.
    bean.liveSend!.mockReturnValueOnce({ error: "The agent's queue is full." });
    await send("one more");
    expect(pending()).toEqual([]);
    expect(root.textContent).toContain("The agent's queue is full.");

    // Ending the session clears what it never picked up; a late consume from it touches nothing.
    await send("and another");
    expect(pending()).toHaveLength(1);
    await click("End");
    await live({ type: "ended", reason: "stopped" });
    expect(pending()).toEqual([]);
  });

  it("#746/#1452: sibling sessions stay open; each one's consume and end clear only its own rows", async () => {
    bean.availableClis!.mockResolvedValue(["claude", "codex"]);
    await act(async () => { render(h(ChatWindow, {}), root); });
    await flush();
    const pending = (): string[] => [...root.querySelectorAll(".bean-pending .bean-bubble--user")].map((b) => b.textContent?.replace(b.querySelector(".bean-bubble-time")?.textContent ?? "", "") ?? "");
    await send("@claude first");
    await live({ type: "started", projectPath: "/scratch", handedOver: 0 });
    await send("queued in claude");
    expect(pending()).toHaveLength(2);
    bean.liveStart!.mockResolvedValueOnce({ sessionId: "s2", handedOver: 0 });
    await send("@codex second");
    expect(bean.liveStop).not.toHaveBeenCalled();
    expect(pending()).toEqual(["You: → to Claude Codefirst (not read yet)", "You: → to Claude Codequeued in claude (not read yet)", "You: → to Codexsecond (not read yet)"]);
    const ev = async (e: Record<string, unknown>): Promise<void> => {
      await act(async () => { listeners.onLiveEvent!({ seq: 1, ...e }); });
      await flush();
    };
    await ev({ sessionId: "s2", agent: "codex", type: "started", projectPath: "/scratch", handedOver: 0 });
    await ev({ sessionId: "s1", agent: "claude", type: "consumed", count: 1 });
    expect(pending()).toEqual(["You: → to Claude Codequeued in claude (not read yet)", "You: → to Codexsecond (not read yet)"]);
    await ev({ sessionId: "s1", agent: "claude", type: "ended", reason: "stopped" });
    expect(pending()).toEqual(["You: → to Codexsecond (not read yet)"]);
    await ev({ sessionId: "s2", agent: "codex", type: "consumed", count: 1 });
    expect(pending()).toEqual([]);
  });

  describe("several agents, cursors and auto-resume (#1452)", () => {
    const ev = async (e: Record<string, unknown>): Promise<void> => {
      await act(async () => { listeners.onLiveEvent!({ seq: 1, agent: "claude", ...e }); });
      await flush();
    };
    const lastDelta = (): string[] | undefined => (bean.liveSend!.mock.calls.at(-1)![3] as Array<{ text: string }> | undefined)?.map((d) => d.text);

    const picked = (): Promise<void> => live({ type: "consumed", count: 1 });

    it("an interrupted or failed turn leaves the cursor where it was: the next send carries the same catch-up", async () => {
      await act(async () => { render(h(ChatWindow, {}), root); });
      await flush();
      await send("@claude go");
      await picked();
      await live({ type: "turn", result: "went" });
      await send("@bean what now?");
      await send("@claude next");
      expect(lastDelta()).toEqual(["what now?", "ok"]);
      await picked();
      await live({ type: "turn", result: "", interrupted: true });
      await send("again");
      expect(lastDelta()).toEqual(["what now?", "ok"]);
      await picked();
      await live({ type: "turn", result: "", failed: "boom" });
      await send("once more");
      expect(lastDelta()).toEqual(["what now?", "ok"]);
      await picked();
      await live({ type: "turn", result: "done" });
      await send("and then");
      expect(lastDelta()).toBeUndefined(); // caught up: no delta at all
    });

    it("a turn commits only the sends it picked up: one queued behind it keeps its catch-up for its own turn", async () => {
      await act(async () => { render(h(ChatWindow, {}), root); });
      await flush();
      await send("@claude go");
      await picked();
      await live({ type: "turn", result: "went" });
      await send("@bean q1");
      await send("@claude A");
      expect(lastDelta()).toEqual(["q1", "ok"]);
      await picked(); // A's turn runs
      await send("@bean q2");
      await send("@claude B"); // queued behind A's turn
      expect(lastDelta()).toEqual(["q2", "ok"]);
      await live({ type: "turn", result: "A done" });
      await picked(); // B's turn
      await live({ type: "turn", result: "", interrupted: true });
      await send("C");
      expect(lastDelta()).toEqual(["q2", "ok"]);
    });

    it("a refused send keeps the cursor and its ids: the next send carries them again", async () => {
      await act(async () => { render(h(ChatWindow, {}), root); });
      await flush();
      await send("@claude go");
      await picked();
      await live({ type: "turn", result: "went" });
      await send("@bean q");
      bean.liveSend!.mockReturnValueOnce({ error: "The agent's queue is full." });
      await send("@claude next");
      expect(root.textContent).toContain("The agent's queue is full.");
      // Refused: it never reached Claude — out of the transcript (no handoff quotes it), back in the composer.
      expect((root.querySelector("textarea.bean-input--composer") as HTMLTextAreaElement).value).toBe("next");
      expect([...root.querySelectorAll(".bean-bubble--user")].some((b) => b.textContent?.includes("next"))).toBe(false);
      await send("retry");
      expect(lastDelta()).toEqual(["q", "ok"]);
    });

    it("@agent after End resumes its last session (no fresh handoff) and catches it up; a send while it's still stopping waits", async () => {
      bean.liveResume = vi.fn(() => ({ sessionId: "s2", agent: "claude", projectPath: "/scratch", scratch: true as const }));
      await act(async () => { render(h(ChatWindow, {}), root); });
      await flush();
      await send("@claude go");
      await live({ type: "session", receipt: { sessionId: "sess-a", agent: "claude", label: "l" } });
      await picked();
      await live({ type: "turn", result: "went" });
      await click("End");
      await send("@claude too soon");
      expect(root.textContent).toContain("Claude Code is still stopping");
      expect((root.querySelector("textarea.bean-input--composer") as HTMLTextAreaElement).value).toBe("too soon"); // the core refused it: back, still to Claude
      await live({ type: "ended", reason: "stopped" });
      await send("@bean bean q");
      await send("@claude more");
      expect(bean.liveStart).toHaveBeenCalledTimes(1);
      expect(bean.liveResume).toHaveBeenCalledWith("sess-a", expect.any(String));
      expect(bean.liveSend).toHaveBeenLastCalledWith("s2", "more", expect.any(String), expect.any(Array));
      expect(lastDelta()).toEqual(["bean q", "ok"]);
    });

    it("RESUME_REJECTED says so, hands the text back and offers a fresh start — the next send starts one, never silently", async () => {
      bean.liveResume = vi.fn(() => ({ sessionId: "s2", agent: "claude", projectPath: "/scratch", scratch: true as const }));
      await act(async () => { render(h(ChatWindow, {}), root); });
      await flush();
      await send("@claude go");
      await live({ type: "session", receipt: { sessionId: "sess-a", agent: "claude", label: "l" } });
      await live({ type: "ended", reason: "ended" });
      expect(root.textContent).toContain("@claude picks it up again");
      await send("more");
      expect(bean.liveResume).toHaveBeenCalledTimes(1);
      // A per-turn CLI reports pickup before it finds the id refused: the row still goes.
      await ev({ sessionId: "s2", type: "consumed", count: 1 });
      await ev({ sessionId: "s2", type: "ended", reason: "failed", error: "Couldn't reopen that session (expired or removed on the host). Nothing was sent." });
      expect(root.textContent).toContain("Nothing was sent. Send it again to start a fresh Claude Code session.");
      expect((root.querySelector("textarea.bean-input--composer") as HTMLTextAreaElement).value).toBe("more");
      // No agent read it: it leaves the transcript, so no later handoff quotes it.
      expect([...root.querySelectorAll(".bean-bubble--user")].some((b) => b.textContent?.includes("more"))).toBe(false);
      await send("more");
      expect(bean.liveResume).toHaveBeenCalledTimes(1);
      expect(bean.liveStart).toHaveBeenCalledTimes(2);
    });

    it("a refused auto-resume takes its row out and hands back the text and quote; a sibling's handoff never sees it", async () => {
      bean.availableClis!.mockResolvedValue(["claude", "codex"]);
      bean.liveResume = vi.fn(() => ({ error: "10 live agent sessions are already running — end one to start another." }));
      await act(async () => { render(h(ChatWindow, {}), root); });
      await flush();
      await send("@codex go");
      await act(async () => { listeners.onLiveEvent!({ sessionId: "s1", agent: "codex", seq: 1, type: "session", receipt: { sessionId: "cx-1", agent: "codex", label: "l" } }); });
      await flush();
      await act(async () => { listeners.onLiveEvent!({ sessionId: "s1", agent: "codex", seq: 2, type: "ended", reason: "ended" }); });
      await flush();
      await send("unsent codex draft");
      expect(bean.liveResume).toHaveBeenCalledWith("cx-1", expect.any(String));
      expect(root.textContent).toContain("end one to start another. Send it again to start a fresh Codex session.");
      expect((root.querySelector("textarea.bean-input--composer") as HTMLTextAreaElement).value).toBe("unsent codex draft");
      bean.liveStart!.mockResolvedValueOnce({ sessionId: "s2", handedOver: 1 });
      await send("@claude hi");
      const history = bean.liveStart!.mock.calls.at(-1)![0].history.map((x: { text: string }) => x.text);
      expect(history).not.toContain("unsent codex draft");
    });

    it("the project is locked while a session is open; after End all a new project's next send starts fresh there (#1453)", async () => {
      bean.listProjects!.mockResolvedValue([{ name: "p", path: "/p" }, { name: "q", path: "/q" }]);
      bean.getModelMemory = vi.fn(async (k: string) => (k === "desktop:live:project:claude" ? "/p" : undefined));
      bean.liveResume = vi.fn(() => ({ sessionId: "s9", agent: "claude", projectPath: "/p" }));
      bean.liveStart!.mockResolvedValueOnce({ sessionId: "s1", handedOver: 0 }).mockResolvedValueOnce({ sessionId: "s2", handedOver: 0 });
      await act(async () => { render(h(ChatWindow, {}), root); });
      await flush();
      await send("@claude go");
      await enter(); // first launch: the picker's last-used /p
      await live({ type: "session", receipt: { sessionId: "sess-p", agent: "claude", label: "l" } });
      await picked();
      await live({ type: "turn", result: "went" });
      await act(async () => { (root.querySelector(".bean-agent-seg--project") as HTMLButtonElement).click(); });
      await flush();
      expect(root.textContent).toContain("End all to change project");
      await click("q"); // locked: nothing ends, nothing changes
      expect(bean.liveStop).not.toHaveBeenCalled();
      await click("End");
      expect(bean.liveStop).toHaveBeenCalledWith("s1", expect.any(String), true);
      await live({ type: "ended", reason: "stopped" });
      await send("@claude");
      await act(async () => { (root.querySelector(".bean-agent-seg--project") as HTMLButtonElement).click(); });
      await flush();
      await click("q");
      await send("continue in q");
      expect(bean.liveResume).not.toHaveBeenCalled();
      expect(bean.liveStart!.mock.calls.map((c) => c[0].projectPath)).toEqual(["/p", "/q"]);
    });

    it("an offer's Start launches in the project its card showed — the pinned one — and waits while that agent's own session is open", async () => {
      bean.listProjects!.mockResolvedValue([{ name: "p", path: "/p" }, { name: "q", path: "/q" }]);
      bean.getModelMemory = vi.fn(async (k: string) => (k === "desktop:live:project:claude" ? "/p" : undefined));
      bean.liveStart!.mockResolvedValueOnce({ sessionId: "s1", handedOver: 0 }).mockResolvedValueOnce({ sessionId: "s2", handedOver: 0 });
      await act(async () => { render(h(ChatWindow, {}), root); });
      await flush();
      await send("@claude go");
      await enter();
      bean.chat!.mockResolvedValueOnce({ reply: "Hand it over?", model: "m", proposedLiveSession: { projectPath: "/q", instruction: "do it" } });
      await send("@bean bigger job");
      expect(root.textContent).toContain("Claude Code in p");
      await click("Start");
      expect(root.textContent).toContain("end it first");
      expect(bean.liveStart).toHaveBeenCalledTimes(1);
      await click("End");
      await live({ type: "ended", reason: "ended" });
      await click("Start"); // still offered
      expect(bean.liveStart!.mock.calls.map((c) => c[0].projectPath)).toEqual(["/p", "/q"]);
    });

    it("a project pick holds across addressee switches: two agents ended in P both start fresh in Q, said so", async () => {
      bean.availableClis!.mockResolvedValue(["claude", "codex"]);
      bean.listProjects!.mockResolvedValue([{ name: "p", path: "/p" }, { name: "q", path: "/q" }]);
      bean.getModelMemory = vi.fn(async (k: string) => (k.startsWith("desktop:live:project:") ? "/p" : undefined));
      bean.liveResume = vi.fn(() => ({ sessionId: "s9", agent: "claude", projectPath: "/p" }));
      bean.liveStart!.mockResolvedValueOnce({ sessionId: "s1", handedOver: 0 }).mockResolvedValueOnce({ sessionId: "s2", handedOver: 0 })
        .mockResolvedValueOnce({ sessionId: "s3", handedOver: 0 }).mockResolvedValueOnce({ sessionId: "s4", handedOver: 0 });
      await act(async () => { render(h(ChatWindow, {}), root); });
      await flush();
      await send("@claude go");
      await enter();
      await ev({ sessionId: "s1", type: "session", receipt: { sessionId: "cl-p", agent: "claude", label: "l" } });
      await send("@codex go");
      await ev({ sessionId: "s2", agent: "codex", type: "session", receipt: { sessionId: "cx-p", agent: "codex", label: "l" } });
      await click("End all");
      await ev({ sessionId: "s1", type: "ended", reason: "stopped" });
      await ev({ sessionId: "s2", agent: "codex", type: "ended", reason: "stopped" });
      await send("@claude");
      await act(async () => { (root.querySelector(".bean-agent-seg--project") as HTMLButtonElement).click(); });
      await flush();
      await click("q");
      await send("@claude on q");
      await send("@codex on q too");
      expect(bean.liveResume).not.toHaveBeenCalled();
      expect(bean.liveStart!.mock.calls.map((c) => c[0].projectPath)).toEqual(["/p", "/p", "/q", "/q"]);
      expect(root.textContent).toContain("Codex's last session here ran in p — starting a fresh one in q.");
    });

    it("a session's id is saved on its messages as soon as it arrives — a failed first turn still reopens after a reload", async () => {
      await act(async () => { render(h(ChatWindow, {}), root); });
      await flush();
      await send("@claude go");
      await live({ type: "session", receipt: { sessionId: "sess-a", agent: "claude", label: "l" } });
      await picked();
      await live({ type: "turn", result: "", failed: "boom" });
      expect(chats.saved(chats.room().chatId)?.find((it) => it.kind === "user" && it.text === "go")).toMatchObject({ live: { session: "sess-a" } });
    });

    const T = "11111111-1111-4111-8111-111111111111";
    const openThread = async (items: unknown[]): Promise<void> => {
      bean.chatThreadList = vi.fn(async () => [{ id: T, title: "work", updatedAt: new Date().toISOString(), agents: [], starred: false }]);
      bean.savedChat = vi.fn(async () => ({ id: T, title: "work", noteSlug: null, items }));
      await act(async () => { render(h(ChatWindow, {}), root); });
      await flush();
      const row = [...root.querySelectorAll(".bean-chat-sidebar-row")].find((b) => b.textContent?.includes("work"))?.querySelector(".bean-chat-sidebar-open");
      await act(async () => { (row as HTMLElement).click(); });
      await flush();
    };

    it("Continue live answered in a removed project's dir is refused before anything runs; the host's scratch reopens", async () => {
      bean.liveResume = vi.fn();
      bean.ranIn = vi.fn(() => "/gone");
      await openThread([
        { kind: "status", id: "e", text: "Claude Code ended", tone: "info", receipt: { sessionId: "old", agent: "claude", label: "l" } },
      ]);
      await click("Continue live");
      expect(bean.liveResume).not.toHaveBeenCalled();
      expect(root.textContent).toContain("Claude Code's last session ran in /gone, which isn't a configured project. @claude starts a fresh one.");
      await send("@claude hi");
      expect(bean.liveResume).not.toHaveBeenCalled();
      expect(bean.liveStart!.mock.calls.at(-1)![0]).toMatchObject({ agent: "claude", projectPath: "" });
    });

    it("Continue live on a scratch delegate (Bean proposes the absolute scratch path) reopens it as scratch", async () => {
      bean.liveResume = vi.fn(() => ({ sessionId: "s1", agent: "claude", projectPath: "/bean/workspace", scratch: true }));
      await act(async () => { render(h(ChatWindow, {}), root); });
      await flush();
      bean.chat!.mockResolvedValueOnce({ reply: "on it", model: "m", proposedDelegate: { projectPath: "/bean/workspace", instruction: "audit", composedPrompt: "audit" } });
      await send("hi bean");
      await click("Delegate");
      const receipt = { label: "l", command: "c", sessionId: "sess-1", agent: "claude" as const };
      await act(async () => { listeners.onDelegateEvent!({ taskId: "task1", type: "done", result: "ok", receipt } satisfies DelegateEvent); });
      await flush();
      await click("Continue live");
      expect(bean.liveStop).not.toHaveBeenCalled();
      await send("what changed?");
      expect(bean.liveSend).toHaveBeenCalledWith("s1", "what changed?", expect.any(String), expect.any(Array));
      expect(root.textContent).not.toContain("isn't a configured project");
    });

    it("an agent started after a scratch delegate runs in scratch (\"\"), and @agent after it ended reopens it", async () => {
      bean.availableClis!.mockResolvedValue(["claude", "codex"]);
      bean.liveResume = vi.fn(() => ({ sessionId: "s2", agent: "codex", projectPath: "/bean/workspace", scratch: true as const }));
      await act(async () => { render(h(ChatWindow, {}), root); });
      await flush();
      bean.chat!.mockResolvedValueOnce({ reply: "on it", model: "m", proposedDelegate: { projectPath: "/bean/workspace", instruction: "audit", composedPrompt: "audit" } });
      await send("hi bean");
      await click("Delegate");
      await send("@codex go");
      expect(bean.liveStart!.mock.calls.at(-1)![0]).toMatchObject({ agent: "codex", projectPath: "" });
      await act(async () => { listeners.onLiveEvent!({ sessionId: "s1", agent: "codex", seq: 1, type: "session", receipt: { sessionId: "cx-1", agent: "codex", label: "l" } }); });
      await flush();
      await act(async () => { listeners.onLiveEvent!({ sessionId: "s1", agent: "codex", seq: 2, type: "ended", reason: "ended" }); });
      await flush();
      await send("@codex more");
      expect(bean.liveResume).toHaveBeenCalledWith("cx-1", expect.any(String));
      expect(root.textContent).not.toContain("isn't configured anymore");
    });

    it("a restored chat keeps the project its newest session ran in: an agent's session from the old project never reopens", async () => {
      bean.availableClis!.mockResolvedValue(["claude", "codex"]);
      bean.listProjects!.mockResolvedValue([{ name: "p", path: "/p" }, { name: "q", path: "/q" }]);
      bean.getModelMemory = vi.fn(async (k: string) => (k.startsWith("desktop:live:project:") ? "/p" : undefined));
      bean.liveResume = vi.fn();
      await openThread([
        { kind: "user", id: "a", text: "review", to: "codex", live: { session: "cx-p", project: "/p" } },
        { kind: "reply", id: "b", text: "ok", agent: "codex" },
        { kind: "user", id: "c", text: "fix", to: "claude", live: { session: "cl-q", project: "/q" } },
        { kind: "reply", id: "d", text: "done", agent: "claude" },
      ]);
      await send("@codex again");
      expect(bean.liveResume).not.toHaveBeenCalled();
      expect(bean.liveStart!.mock.calls.at(-1)![0].projectPath).toBe("/q");
      expect(root.textContent).toContain("Codex's last session here ran in p — starting a fresh one in q.");
    });

    it("a last session whose run was in another project isn't reopened: a fresh one starts in the chat's, said so", async () => {
      bean.ranIn = vi.fn(() => "/p");
      bean.listProjects!.mockResolvedValue([{ name: "p", path: "/p" }, { name: "q", path: "/q" }]);
      bean.liveResume = vi.fn(() => ({ sessionId: "s9", agent: "claude", projectPath: "/p" }));
      await openThread([
        // An older chat's row: no recorded project.
        { kind: "status", id: "e", text: "Claude Code ended", tone: "info", receipt: { sessionId: "old", agent: "claude", label: "l" } },
        { kind: "user", id: "c", text: "fix", to: "codex", live: { session: "cx-q", project: "/q" } },
      ]);
      await send("@claude hi");
      expect(bean.liveResume).not.toHaveBeenCalled();
      expect(root.textContent).toContain("Claude Code's last session here ran in p — starting a fresh one in q.");
      expect(bean.liveStart!.mock.calls.at(-1)![0].projectPath).toBe("/q");
    });

    it("a start the host refuses (LIVE_CAP_REACHED) keeps the draft and sends nothing", async () => {
      const cap = "10 live agent sessions are already running — end one to start another.";
      bean.liveStart!.mockResolvedValueOnce({ error: cap });
      await act(async () => { render(h(ChatWindow, {}), root); });
      await flush();
      await send("@claude build it");
      expect(root.textContent).toContain(cap);
      expect((root.querySelector("textarea.bean-input--composer") as HTMLTextAreaElement).value).toBe("build it");
      expect([...root.querySelectorAll(".bean-bubble--user")].some((b) => b.textContent?.includes("build it"))).toBe(false);
    });

    it("removing a configured project refuses auto-resume from scratch, keeps the draft, and next send starts fresh in scratch", async () => {
      bean.listProjects!.mockResolvedValue([{ name: "q", path: "/q" }]); // /p was removed
      bean.liveResume = vi.fn(() => ({ sessionId: "s9", agent: "claude", projectPath: "/p" }));
      await openThread([
        { kind: "user", id: "a", text: "old work", to: "claude", live: { session: "cl-p", project: "/p" } },
        { kind: "reply", id: "b", text: "done", agent: "claude" },
      ]);
      // Explicitly select scratch and address Claude: must not resume /p.
      await send("@claude");
      await act(async () => { (root.querySelector(".bean-agent-seg--project") as HTMLButtonElement).click(); });
      await flush();
      await click("No project — scratch workspace");
      await send("new scratch task");
      expect(bean.liveResume).not.toHaveBeenCalled();
      expect(bean.liveStart).not.toHaveBeenCalled();
      expect(root.textContent).toContain("/p");
      expect(root.textContent).toContain("Send it again to start a fresh Claude Code session.");
      expect((root.querySelector("textarea.bean-input--composer") as HTMLTextAreaElement).value).toBe("new scratch task");
      // Next send starts fresh in scratch.
      await send("new scratch task");
      expect(bean.liveResume).not.toHaveBeenCalled();
      expect(bean.liveStart!.mock.calls.at(-1)![0].projectPath).toBe("");
    });

    describe("project gate (#1511)", () => {
      const composer = (): HTMLTextAreaElement => root.querySelector("textarea.bean-input--composer") as HTMLTextAreaElement;
      const picker = (): string | undefined => root.querySelector(".bean-project-picker")?.textContent ?? undefined;
      const strip = (): string | undefined => root.querySelector(".bean-dest-strip")?.textContent ?? undefined;
      const type = async (text: string): Promise<void> => {
        composer().value = text;
        await act(async () => { composer().dispatchEvent(new Event("input", { bubbles: true })); });
        await flush();
      };
      const mount = async (): Promise<void> => {
        await act(async () => { render(h(ChatWindow, {}), root); });
        await flush();
      };
      beforeEach(() => {
        bean.availableClis!.mockResolvedValue(["claude", "codex"]);
        bean.listProjects!.mockResolvedValue([{ name: "p", path: "/p" }, { name: "q", path: "/q" }]);
      });

      it("cold @claude from Bean mode holds the draft on the picker; a pick launches there and clears it", async () => {
        await mount();
        await send("@claude fix it");
        expect(bean.liveStart).not.toHaveBeenCalled();
        expect(composer().value).toBe("@claude fix it");
        expect(picker()).toBe("Pick a project for Claude Code:pqScratch");
        expect(composer().getAttribute("aria-activedescendant")).toMatch(/-0$/);
        await click("q");
        expect(bean.liveStart!.mock.calls[0]![0]).toMatchObject({ agent: "claude", projectPath: "/q", ask: "fix it" });
        expect(composer().value).toBe("");
        expect(picker()).toBeUndefined();
        // Established: the next cold start of another agent asks nothing.
        await live({ type: "ended", reason: "stopped" });
      });

      it("the Send button holds too, keeping the draft and its image chips; Esc closes the picker, keeping them", async () => {
        await mount();
        const drop = new Event("drop", { bubbles: true, cancelable: true });
        Object.defineProperty(drop, "dataTransfer", { value: { files: [new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "shot.png", { type: "image/png" })] } });
        await act(async () => { composer().dispatchEvent(drop); });
        await flush();
        expect(root.querySelectorAll(".bean-chat-pending-image")).toHaveLength(1);
        composer().value = "@claude look";
        await act(async () => { (root.querySelector("button.bean-send") as HTMLButtonElement).click(); });
        await flush();
        expect(bean.liveStart).not.toHaveBeenCalled();
        expect(picker()).toContain("Pick a project for Claude Code:");
        expect(root.querySelectorAll(".bean-chat-pending-image")).toHaveLength(1);
        await act(async () => { composer().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
        await flush();
        expect(picker()).toBeUndefined();
        expect(composer().value).toBe("@claude look");
        expect(root.querySelectorAll(".bean-chat-pending-image")).toHaveLength(1);
      });

      it("keyboard priority (#1514): picker > @ menu > quote > Esc Esc — ↑ and Esc go to the first one open", async () => {
        const key = async (k: string): Promise<void> => {
          await act(async () => { composer().dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true })); });
          await flush();
        };
        const quoted = (): boolean => root.querySelector(".bean-quote-draft") !== null;
        await mount();
        await send("hello bean"); // in the input history: ↑ could recall it
        bean.chat!.mockImplementationOnce(() => new Promise(() => {}));
        await send("think hard"); // Bean's turn runs: Esc Esc has a target
        const bubble = [...root.querySelectorAll(".bean-bubble--user")].find((b) => b.textContent?.includes("hello bean"))!;
        await act(async () => { (bubble.querySelector('[aria-label="Reply to this message"]') as HTMLButtonElement | null ?? bubble.parentElement!.querySelector('[aria-label="Reply to this message"]') as HTMLButtonElement).click(); });
        await flush();
        expect(quoted()).toBe(true);
        await send("@claude fix it"); // goes while Bean answers — held on the picker
        expect(picker()).toContain("Pick a project for Claude Code:");
        const at = composer().getAttribute("aria-activedescendant");
        await key("ArrowUp");
        expect(composer().value).toBe("@claude fix it"); // the picker moved, no recall
        expect(composer().getAttribute("aria-activedescendant")).not.toBe(at);
        await key("Escape");
        expect(picker()).toBeUndefined();
        expect(quoted()).toBe(true);
        expect(root.textContent).not.toContain("Esc again to stop");
        // The @ menu next: ↑ moves its row, Esc closes it — the quote and Bean's turn untouched.
        await type("@");
        const active = (): string | undefined => root.querySelector('.bean-slash-menu[aria-label="Agents"] [aria-selected="true"]')?.textContent ?? undefined;
        const first = active();
        await key("ArrowUp");
        expect(composer().value).toBe("@");
        expect(active()).not.toBe(first);
        await key("Escape");
        expect(root.querySelector('.bean-slash-menu[aria-label="Agents"]')).toBeNull();
        expect(quoted()).toBe(true);
        expect(root.textContent).not.toContain("Esc again to stop");
        // Nothing open: Esc cancels the quote first; only then does Esc arm Bean's Stop.
        await key("Escape");
        expect(quoted()).toBe(false);
        expect(root.textContent).not.toContain("Esc again to stop");
        await key("Escape");
        expect(root.textContent).toContain("Esc again to stop");
      });

      it("a click and an Enter together (or a held Enter) launch once; editing the draft closes the picker, keeping it", async () => {
        await mount();
        await send("@claude go");
        await act(async () => {
          composer().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, repeat: true }));
        });
        expect(bean.liveStart).not.toHaveBeenCalled();
        const opt = [...root.querySelectorAll<HTMLButtonElement>(".bean-project-option")].find((b) => b.textContent === "p")!;
        await act(async () => {
          opt.click();
          composer().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        });
        await flush();
        expect(bean.liveStart).toHaveBeenCalledTimes(1);
        await click("End");
        await live({ type: "ended", reason: "stopped" });
        // The strip names the established project; an edit closes a strip-opened picker.
        await type("@claude more");
        expect(strip()).toBe("→ Claude Code — you'll keep talking to Claude Code in p ▾");
        await click("p ▾");
        expect(picker()).toContain("Pick a project for Claude Code:");
        await type("@claude more!");
        expect(picker()).toBeUndefined();
        expect(composer().value).toBe("@claude more!");
      });

      it("a Finder path dropped into the draft closes the picker at once, and the strip follows the new text", async () => {
        bean.getPathForFile = vi.fn(() => "/tmp/a.json");
        await mount();
        await send("@claude fix it");
        expect(picker()).toContain("Pick a project for Claude Code:");
        composer().selectionStart = composer().selectionEnd = 0;
        const drop = new Event("drop", { bubbles: true, cancelable: true });
        Object.defineProperty(drop, "dataTransfer", { value: { files: [new File(["x"], "a.json", { type: "application/json" })] } });
        await act(async () => { composer().dispatchEvent(drop); });
        await flush();
        expect(composer().value).toBe("/tmp/a.json @claude fix it");
        expect(picker()).toBeUndefined();
        expect(strip()).toContain("→ Claude Code"); // an @claude anywhere still routes (#1512)
        expect(bean.liveStart).not.toHaveBeenCalled();
      });

      it("a stale project-list answer never lands over a newer one (overlapping loads on reattach)", async () => {
        let first!: (v: unknown) => void;
        bean.listProjects!.mockImplementationOnce(() => new Promise((r) => { first = r; })).mockRejectedValueOnce(new Error("broken"));
        await mount();
        await send("@claude go");
        expect(picker()).toBe("Loading projects from this Mac…");
        try {
          await act(async () => { listeners.onCoreStatus!({ kind: "remote", host: "me@box", state: "attached" }); });
          await flush();
          expect(picker()).toBe("Couldn't load projects from me@box ·RetryUse Scratch");
          await act(async () => { first([{ name: "p", path: "/p" }]); });
          await flush();
          expect(picker()).toBe("Couldn't load projects from me@box ·RetryUse Scratch");
        } finally {
          await act(async () => { listeners.onCoreStatus!({ kind: "local" }); });
        }
      });

      it("a draft changed under an open picker (a drop, a refill) voids its pick: nothing is sent, the draft stays", async () => {
        await mount();
        await send("@claude fix it");
        // A programmatic edit — no input event, like a Finder drop's inserted path.
        composer().value = "/tmp/a.txt @claude fix it";
        await click("p");
        expect(bean.liveStart).not.toHaveBeenCalled();
        expect(bean.chat).not.toHaveBeenCalled();
        expect(picker()).toBeUndefined();
        expect(composer().value).toBe("/tmp/a.txt @claude fix it");
      });

      it("a session opened while the picker is up pins the project: the stale pick sends nothing, the draft stays", async () => {
        bean.chat!.mockResolvedValueOnce({ reply: "Hand it over?", model: "m", proposedLiveSession: { projectPath: "/q", instruction: "do it" } });
        await mount();
        await send("big job");
        await send("@codex go");
        expect(picker()).toContain("Pick a project for Codex:");
        await click("Start"); // the offer opens Claude Code in q
        expect(bean.liveStart).toHaveBeenCalledTimes(1);
        await click("p");
        expect(bean.liveStart).toHaveBeenCalledTimes(1);
        expect(composer().value).toBe("@codex go");
        expect(strip()).toContain("in q");
      });

      it("a disabled agent is never named by the strip, and its refusal keeps the draft", async () => {
        bean.availableClis!.mockResolvedValue(["claude"]);
        await mount();
        await type("@codex go");
        expect(strip()).toBeUndefined();
        await enter();
        expect(root.textContent).toContain("Codex isn't installed or is turned off in Settings.");
        expect(composer().value).toBe("@codex go");
      });

      it("Send holds with focus back in the composer, so the next Enter confirms the pick", async () => {
        await mount();
        composer().value = "@claude go";
        const sendBtn = root.querySelector("button.bean-send") as HTMLButtonElement;
        sendBtn.focus();
        await act(async () => { sendBtn.click(); });
        await flush();
        expect(document.activeElement).toBe(composer());
        await enter();
        expect(bean.liveStart!.mock.calls[0]![0]).toMatchObject({ projectPath: "/p", ask: "go" });
      });

      it("the strip's project control sets the destination without sending; 0 projects reads plain Scratch", async () => {
        await mount();
        await type("@claude fix");
        expect(strip()).toBe("→ Claude Code — you'll keep talking to Claude Code in Choose project ▾");
        await click("Choose project ▾");
        await click("q");
        expect(bean.liveStart).not.toHaveBeenCalled();
        expect(strip()).toContain("in q ▾");
        await enter();
        expect(bean.liveStart!.mock.calls[0]![0]).toMatchObject({ projectPath: "/q", ask: "fix" });
        // A mid-sentence @ routes too (#1512): the strip follows it.
        await type("ask @codex later");
        expect(strip()).toBe("→ Codex — you'll keep talking to Codex in q");
        // Several: this message only.
        await type("ask @codex @claude later");
        expect(strip()).toBe("→ Codex · Claude Code · this message only in q");
      });

      it("no projects configured: no picker, scratch, and the strip says so", async () => {
        bean.listProjects!.mockResolvedValue([]);
        await mount();
        await type("@claude go");
        expect(strip()).toBe("→ Claude Code — you'll keep talking to Claude Code in Scratch");
        await enter();
        expect(bean.liveStart!.mock.calls[0]![0]).toMatchObject({ projectPath: "" });
      });

      it("a registry that fails to load is not \"no projects\": error picker, Retry reloads, Use Scratch launches in scratch", async () => {
        bean.listProjects!.mockRejectedValue(new Error("projects.json isn't a list of projects"));
        await mount();
        await send("@claude go");
        expect(bean.liveStart).not.toHaveBeenCalled();
        expect(picker()).toBe("Couldn't load projects from this Mac ·RetryUse Scratch");
        bean.listProjects!.mockImplementationOnce(() => new Promise(() => {}));
        await click("Retry");
        expect(picker()).toBe("Loading projects from this Mac…");
        await enter(); // nothing to pick while loading — never auto-sends
        expect(bean.liveStart).not.toHaveBeenCalled();
      });

      it("Use Scratch on the error picker launches in scratch and doesn't reopen it", async () => {
        bean.listProjects!.mockRejectedValue(new Error("EACCES"));
        await mount();
        await send("@claude go");
        await click("Use Scratch");
        expect(bean.liveStart!.mock.calls[0]![0]).toMatchObject({ projectPath: "", ask: "go" });
        expect(picker()).toBeUndefined();
      });

      it("a delegate never moves an established destination", async () => {
        await mount();
        await send("@claude go");
        await click("q");
        await click("End");
        await live({ type: "ended", reason: "stopped" });
        bean.chat!.mockResolvedValueOnce({ reply: "on it", model: "m", proposedDelegate: { projectPath: "/p", instruction: "audit", composedPrompt: "audit" } });
        await send("@bean audit p");
        await click("Delegate");
        await send("@codex go");
        expect(bean.liveStart!.mock.calls.at(-1)![0]).toMatchObject({ agent: "codex", projectPath: "/q" });
      });

      it("Home starts unset on load, offering its last project; ending its last session resets it to unset", async () => {
        bean.savedChat = vi.fn(async () => ({ id: HOME_THREAD_ID, title: "home", noteSlug: null, items: [
          { kind: "user", id: "a", text: "fix", to: "claude", live: { session: "cl-p", project: "/p" } },
          { kind: "reply", id: "b", text: "done", agent: "claude" },
        ] }));
        await act(async () => { render(h(ChatWindow, {}), root); });
        await flush();
        const row = root.querySelector(".bean-chat-sidebar-home .bean-chat-sidebar-open");
        await act(async () => { (row as HTMLElement).click(); });
        await flush();
        await send("@codex go");
        expect(bean.liveStart).not.toHaveBeenCalled();
        expect(picker()).toBe("Pick a project for Codex:p · last used ↵qScratch");
        await click("q");
        expect(bean.liveStart!.mock.calls[0]![0]).toMatchObject({ agent: "codex", projectPath: "/q" });
        await click("End"); // the last open session: Home asks again next time
        await act(async () => { listeners.onLiveEvent!({ sessionId: "s1", agent: "codex", seq: 9, type: "ended", reason: "stopped" }); });
        await send("@codex again");
        expect(bean.liveStart).toHaveBeenCalledTimes(1);
        expect(picker()).toBe("Pick a project for Codex:q · last used ↵pScratch");
      });

      it("a task chat restored on a project that's been removed drops to unset, said so, and asks", async () => {
        await openThread([
          { kind: "user", id: "a", text: "fix", to: "claude", live: { session: "cl-gone", project: "/gone" } },
          { kind: "reply", id: "b", text: "done", agent: "claude" },
        ]);
        expect(root.textContent).toContain("/gone isn't configured anymore — pick another");
        await send("@codex go");
        expect(bean.liveStart).not.toHaveBeenCalled();
        expect(picker()).toContain("Pick a project for Codex:");
      });
    });

    it("a session event never accepts a follow-up whose liveSend is still unresolved: a later refusal removes it and keeps it out of saves and handoffs", async () => {
      bean.availableClis!.mockResolvedValue(["claude", "codex"]);
      bean.liveResume = vi.fn(() => ({ sessionId: "s1", agent: "codex", projectPath: "/scratch", scratch: true as const }));
      let answerFollowUp!: () => void;
      bean.liveSend = vi.fn().mockReturnValueOnce({ caughtUp: 0, truncated: false }).mockReturnValueOnce({ error: "Queue full." });
      await openThread([
        { kind: "user", id: "a", text: "earlier", to: "codex", live: { session: "cx-1", project: "" } },
        { kind: "reply", id: "b", text: "ok", agent: "codex" },
      ]);
      await send("@codex first");
      chats.wire.roomAgentSend = (answer) => new Promise((r) => { answerFollowUp = () => r(answer); });
      await send("refused follow-up");
      // Session confirmation arrives before the follow-up's liveSend resolves.
      await ev({ sessionId: "s1", agent: "codex", type: "session", receipt: { sessionId: "cx-1", agent: "codex", label: "l" } });
      // Follow-up is then refused by the host.
      await act(async () => { answerFollowUp(); });
      await flush();
      expect(root.textContent).toContain("Queue full.");
      expect((root.querySelector("textarea.bean-input--composer") as HTMLTextAreaElement).value).toBe("refused follow-up");
      expect([...root.querySelectorAll(".bean-bubble--user")].some((b) => b.textContent?.includes("refused follow-up"))).toBe(false);
      // Saved thread and a sibling's fresh handoff must not contain the refused follow-up.
      expect(JSON.stringify(chats.saved(chats.room().chatId))).not.toContain("refused follow-up");
      await send("@claude take over");
      const handoff = bean.liveStart!.mock.calls.at(-1)![0].history as Array<{ text: string }>;
      expect(handoff.some((h) => h.text.includes("refused follow-up"))).toBe(false);
    });

    it("End while the core still checks a start gives its draft back; the next one typed goes out", async () => {
      bean.availableClis!.mockResolvedValue(["claude", "codex"]);
      bean.liveStart!.mockImplementation((req: { agent: string }) => (req.agent === "claude" ? new Promise(() => {}) : Promise.resolve({ sessionId: "s2", handedOver: 0 })));
      await act(async () => { render(h(ChatWindow, {}), root); });
      await flush();
      await send("@claude claude draft");
      await send("@codex codex draft");
      expect(bean.liveStart).toHaveBeenCalledTimes(1);
      await click("End");
      expect((root.querySelector("textarea.bean-input--composer") as HTMLTextAreaElement).value).toBe("claude draft");
      expect(bean.liveStart!.mock.calls.map((c) => c[0].agent)).toEqual(["claude", "codex"]);
    });

    it("sibling sessions share the chat's pinned project; Stop and End act on the addressed one", async () => {
      bean.availableClis!.mockResolvedValue(["claude", "codex"]);
      bean.listProjects!.mockResolvedValue([{ name: "a", path: "/a" }, { name: "b", path: "/b" }]);
      bean.getModelMemory = vi.fn(async (k: string) => (k === "desktop:live:project:claude" ? "/a" : k === "desktop:live:project:codex" ? "/b" : undefined));
      bean.liveStart!.mockResolvedValueOnce({ sessionId: "s1", handedOver: 0 }).mockResolvedValueOnce({ sessionId: "s2", handedOver: 0 });
      await act(async () => { render(h(ChatWindow, {}), root); });
      await flush();
      await send("@claude go");
      await enter();
      await send("@codex review");
      expect(bean.liveStart!.mock.calls.map((c) => c[0].projectPath)).toEqual(["/a", "/a"]);
      // Two open: the roster strip, a chip each with its own End (#1453).
      expect([...root.querySelectorAll(".bean-agent-roster-chip")].map((c) => c.textContent)).toEqual(["Claude CodeworkingStop×", "CodexworkingStop×"]);
      await act(async () => { (root.querySelector('[aria-label="End Codex"]') as HTMLButtonElement).click(); });
      await flush();
      expect(bean.liveStop!.mock.calls.map((c) => c[0])).toEqual(["s2"]);
    });

    describe("composer and roster (#1453)", () => {
      const composer = (): HTMLTextAreaElement => root.querySelector("textarea.bean-input--composer") as HTMLTextAreaElement;
      const type = async (text: string): Promise<void> => {
        const ta = composer();
        ta.value = text;
        ta.selectionStart = ta.selectionEnd = text.length;
        await act(async () => { ta.dispatchEvent(new Event("input", { bubbles: true })); });
        await flush();
      };
      const key = async (k: string): Promise<void> => {
        await act(async () => { composer().dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true })); });
        await flush();
      };

      it("@ opens the agent menu with live badges; Enter completes a partial name, then sends", async () => {
        bean.availableClis!.mockResolvedValue(["claude", "codex"]);
        await act(async () => { render(h(ChatWindow, {}), root); });
        await flush();
        await send("@codex");
        // An agent addressed, not yet started, then a live one: the @ hint stays in every online mode (#1514).
        expect(composer().placeholder).toMatch(/^Message Codex… \(Bean will hand over up to \d+ messages\) · @ for agents$/);
        await send("@claude go");
        expect(composer().placeholder).toBe("Message Claude Code… · @ for agents");
        await type("@");
        const rows = (): string[] => [...root.querySelectorAll('.bean-slash-menu[aria-label="Agents"] .bean-chip-menu-row')].map((r) => r.textContent ?? "");
        expect(rows()).toEqual(["Bean @bean", "Claude Code @claude · working", "Codex @codex · new"]);
        await type("@co");
        await key("Enter");
        expect(composer().value).toBe("@codex ");
        expect(rows()).toEqual([]);
        expect(bean.liveStart).toHaveBeenCalledTimes(1);
        // `@claude` typed in front of a draft: Enter completes it (a space goes in) and sends nothing.
        const ta = composer();
        ta.value = "@claudereview draft";
        ta.selectionStart = ta.selectionEnd = "@claude".length;
        await act(async () => { ta.dispatchEvent(new Event("input", { bubbles: true })); });
        await flush();
        await key("Enter");
        expect(composer().value).toBe("@claude review draft");
        expect(bean.liveStart).toHaveBeenCalledTimes(1);
        expect(bean.liveSend).not.toHaveBeenCalled();
        // The Send button takes the same path.
        ta.value = "@claudefix that";
        ta.selectionStart = ta.selectionEnd = "@claude".length;
        await act(async () => { ta.dispatchEvent(new Event("input", { bubbles: true })); });
        await flush();
        await act(async () => { (root.querySelector("button.bean-send") as HTMLButtonElement).click(); });
        await flush();
        expect(composer().value).toBe("@claude fix that");
        expect(bean.liveSend).not.toHaveBeenCalled();
      });

      it("a habitual /claude shows the @ hint while typed and on Enter, and the draft stays", async () => {
        await act(async () => { render(h(ChatWindow, {}), root); });
        await flush();
        await type("/claude fix it");
        expect(root.textContent).toContain("Use @claude — / is for skills now.");
        await key("Enter");
        expect(composer().value).toBe("/claude fix it");
        expect(bean.liveStart).not.toHaveBeenCalled();
        await type("fix it");
        expect(root.textContent).not.toContain("Use @claude");
      });

      it("one open agent keeps the banner while you talk to Bean; Esc Esc stops it, named; the concurrent notice and → badges show", async () => {
        bean.availableClis!.mockResolvedValue(["claude", "codex"]);
        bean.liveInterrupt = vi.fn(async () => true);
        await act(async () => { render(h(ChatWindow, {}), root); });
        await flush();
        await send("@claude go");
        await picked();
        await send("@bean hi");
        // Bean addressed, Claude still working: its banner stays, and Esc Esc stops it, naming it.
        expect(root.querySelector(".bean-agent-banner")?.textContent).toContain("Claude Code");
        expect(root.querySelector(".bean-agent-roster")).toBeNull();
        await key("Escape");
        expect(root.querySelector(".bean-agent-banner .bean-agent-banner-hint")?.textContent).toBe("Esc again to stop Claude Code");
        await key("Escape");
        expect(bean.liveInterrupt).toHaveBeenCalledWith("s1", expect.any(String), 0);
        // Addressing Codex while Claude works: a non-blocking notice; the roster shows both.
        bean.liveStart!.mockResolvedValueOnce({ sessionId: "s2", handedOver: 0 });
        await send("@codex");
        expect(root.textContent).toContain("Claude Code is also working in this project.");
        await send("review");
        expect(root.querySelector(".bean-agent-roster")).not.toBeNull();
        expect([...root.querySelectorAll(".bean-bubble-to")].map((b) => b.textContent)).toEqual(["→ to Claude Code", "→ to Codex"]);
        // Two working, neither addressed (Bean): Esc Esc has no target — each chip has its own Stop,
        // and Esc says so (#1514). No model picked: no tag, no tooltip.
        expect(root.querySelector(".bean-agent-roster-model")).toBeNull();
        expect(root.querySelector(".bean-agent-roster-chip")?.getAttribute("title")).toBeNull();
        await send("@bean");
        expect(root.textContent).not.toContain("Several agents working");
        await key("Escape");
        expect(root.textContent).not.toContain("Esc again to stop");
        expect(root.querySelector('.bean-agent-roster [role="status"]')?.textContent).toBe("Several agents working — stop each in the roster");
        // Addressing one of them: Esc arms its Stop again, and the hint is gone.
        await send("@codex");
        expect(root.textContent).not.toContain("Several agents working");
        await key("Escape");
        expect(root.textContent).toContain("Esc again to stop Codex");
        expect(root.textContent).not.toContain("Several agents working");
        expect([...root.querySelectorAll(".bean-agent-roster button")].map((b) => b.textContent).filter((t) => t !== "×")).toEqual(["Stopping…", "Stop", "Let them talk", "End all"]);
        await click("End all");
        expect(bean.liveStop!.mock.calls.map((c) => c[0]).sort()).toEqual(["s1", "s2"]);
        await act(async () => { for (const [sessionId, agent] of [["s1", "claude"], ["s2", "codex"]]) listeners.onLiveEvent!({ sessionId, agent, seq: 9, type: "ended", reason: "stopped" }); });
        await flush();
        expect(root.querySelector(".bean-agent-banner")).toBeNull();
      });

      it("catch-up reads \"Caught up on N messages → Agent\" and expands to the lines sent", async () => {
        await act(async () => { render(h(ChatWindow, {}), root); });
        await flush();
        await send("@claude go");
        await picked();
        await live({ type: "turn", result: "went" });
        await send("@bean what now?");
        bean.liveSend!.mockReturnValueOnce({ caughtUp: 2, truncated: false });
        await send("@claude next");
        const row = [...root.querySelectorAll("details.bean-status")].at(-1)!;
        expect(row.querySelector("summary")?.textContent).toBe("Caught up on 2 messages → Claude Code ▸");
        expect([...row.querySelectorAll(".bean-status-detail")].map((d) => d.textContent)).toEqual(["User: what now?", "Bean: ok"]);
      });
    });
  });
  describe("multi-@ fan-out (#1512)", () => {
    const composer = (): HTMLTextAreaElement => root.querySelector("textarea.bean-input--composer") as HTMLTextAreaElement;
    const userBubbles = (): string[] => [...root.querySelectorAll(".bean-bubble--user")].map((b) => b.textContent ?? "");
    const ev = async (agent: LiveCli, e: Record<string, unknown>): Promise<void> => {
      await act(async () => { listeners.onLiveEvent!({ seq: 1, sessionId: `s-${agent}`, agent, ...e }); });
      await flush();
    };
    const starts = (): Array<{ agent: string; ask: string }> => bean.liveStart!.mock.calls.map((c) => c[0]);
    // What Bean's history (the shared transcript) holds after one more Bean turn.
    const sharedUser = async (): Promise<string[]> => {
      await send("@bean ok?");
      return chatCalls().at(-1)!.history.filter((t) => t.role === "user").map((t) => t.content);
    };
    const mount = async (): Promise<void> => {
      await act(async () => { render(h(ChatWindow, {}), root); });
      await flush();
    };
    beforeEach(() => {
      bean.roomAgentSend = vi.fn();
      bean.availableClis!.mockResolvedValue(["claude", "codex", "agy"]);
      bean.liveStart!.mockImplementation(async (req: { agent: string }) => ({ sessionId: `s-${req.agent}`, handedOver: 0 }));
    });

    it("a trailing @a,@b,@c sends one shared bubble and starts all three at once; you talk to the first from then on", async () => {
      await mount();
      await send("帮我拟定5条例子 ,@claude,@codex,@agy");
      expect(starts().map((s) => s.agent)).toEqual(["claude", "codex", "agy"]);
      expect(starts()[1]!.ask).toMatch(/^帮我拟定5条例子\n\n\(Also sent to Claude Code, .+ — each replies separately\.\)$/);
      expect(bean.roomAgentSend).toHaveBeenCalledTimes(1);
      expect(bean.chat).not.toHaveBeenCalled(); // no Bean turn
      expect(composer().value).toBe("");
      expect(userBubbles()).toHaveLength(1);
      expect(userBubbles()[0]).toContain("Codex ◌");
      expect([...root.querySelectorAll(".bean-bubble--user .bean-sr-only")].map((x) => x.textContent)).toContain(": not read yet");
      expect(root.querySelector(".bean-pending-caption")).toBeNull();
      await ev("codex", { type: "consumed", count: 1 });
      expect(userBubbles()[0]).toContain("Codex ✓");
      expect(composer().placeholder).toContain("Message Claude Code");
      // Its End leaves you with an agent that's still open, never one asked to end already; Bean after the last.
      const to = [];
      for (const a of ["Claude Code", "Codex", AGENT_NAMES.agy]) {
        await act(async () => { (root.querySelector(`[aria-label="End ${a}"]`) as HTMLButtonElement).click(); });
        to.push(composer().placeholder);
      }
      expect(to).toEqual([expect.stringContaining("Message Codex"), expect.stringContaining(`Message ${AGENT_NAMES.agy}`), expect.stringContaining("Message Bean")]);
      expect(await sharedUser()).toContain(`[to Claude Code, Codex, ${AGENT_NAMES.agy}] 帮我拟定5条例子`);
    });

    it("each fresh start uses that agent's own remembered model, not the addressee's chip", async () => {
      bean.availableModels!.mockResolvedValue([
        { id: "opus", label: "opus", availableOn: ["claude"] }, { id: "sonnet", label: "sonnet", availableOn: ["claude"] },
        { id: "gpt", label: "gpt", availableOn: ["codex"] }, { id: "mini", label: "mini", availableOn: ["codex"] },
      ]);
      const memory: Record<string, string> = { [liveModelKey("claude")]: "sonnet", [liveModelKey("codex")]: "mini" };
      bean.getModelMemory = vi.fn(async (k: string) => memory[k]);
      await mount();
      await send("@codex");
      await send("go @claude @codex");
      const models = Object.fromEntries(starts().map((s) => [s.agent, (s as { model?: string }).model]));
      expect(models).toEqual({ claude: "sonnet", codex: "mini" });
      // The roster names each session's own model (#1514): a compact tag and the chip's tooltip.
      const chips = [...root.querySelectorAll<HTMLElement>(".bean-agent-roster-chip")];
      expect(chips.map((c) => c.querySelector(".bean-agent-roster-model")?.textContent)).toEqual(["sonnet", "mini"]);
      expect(chips.map((c) => c.title)).toEqual(["Claude Code · sonnet", "Codex · mini"]);
    });

    it("pre-flight holds everything with an inline hint before a thread exists: bare, incompatible /skill", async () => {
      bean.listSkills!.mockResolvedValue([{ name: "deploy", description: "d", body: "# deploy", target: "terminal" }]);
      await mount();
      await send("@claude @codex");
      expect(root.textContent).toContain("Add a message to send to Claude Code, Codex.");
      expect(composer().value).toBe("@claude @codex");
      await send("@bean @claude /deploy now");
      expect(root.textContent).toContain('"deploy" runs as a background agent');
      expect(composer().value).toBe("@bean @claude /deploy now");
      await send("@claude @codex /skill:nope x");
      expect(root.textContent).toContain('No skill "nope"');
      expect(bean.liveStart).not.toHaveBeenCalled();
      expect(bean.chat).not.toHaveBeenCalled();
      expect(bean.chatThreadSave ?? vi.fn()).not.toHaveBeenCalled();
    });

    describe("@bean beside agents (#1513)", () => {
      type BeanReq = { message: string; source: string; history: ChatTurn[]; turnId: string; coRecipients?: string[]; display?: string };
      const beanCalls = (): BeanReq[] => bean.chat!.mock.calls.map((c) => c[0] as BeanReq);
      const rowId = (n = -1): string => [...root.querySelectorAll(".bean-bubble--user")].at(n)!.getAttribute("data-item-id")!;

      it("@bean @claude @codex runs Bean and both agents on one shared row; Bean's history never holds the ask twice", async () => {
        await mount();
        await send("@bean @claude @codex compare zebras");
        expect(starts().map((s) => s.agent)).toEqual(["claude", "codex"]);
        expect(starts()[0]!.ask).toMatch(new RegExp(`^compare zebras\n\n\\(Also sent to ${AGENT_NAMES.bean}, Codex`));
        expect(beanCalls()).toHaveLength(1);
        expect(beanCalls()[0]).toMatchObject({ message: "compare zebras", source: "typed", coRecipients: ["claude", "codex"], turnId: rowId() });
        expect(beanCalls()[0]!.history.some((t) => t.content.includes("zebras"))).toBe(false);
        expect(userBubbles()).toHaveLength(1);
        expect(userBubbles()[0]).toContain(AGENT_NAMES.bean);
        expect(composer().value).toBe("");
        const later = await sharedUser();
        expect(later.filter((c) => c.includes("zebras"))).toEqual([`[to ${AGENT_NAMES.bean}, Claude Code, Codex] compare zebras`]);
      });

      it("while Bean answers: the agents start at once, the shared bubble shows Bean ⏳, Bean's leg runs after on that row", async () => {
        let finish!: (v: unknown) => void;
        bean.chat!.mockImplementationOnce(() => new Promise((r) => { finish = r; }));
        await mount();
        await send("think hard");
        await send("@bean @claude zebra time");
        expect(starts().map((s) => s.agent)).toEqual(["claude"]);
        expect(bean.chat).toHaveBeenCalledTimes(1);
        expect(userBubbles()).toHaveLength(2); // no separate queued bubble
        expect(userBubbles()[1]).toContain(`${AGENT_NAMES.bean} ⏳`);
        expect(composer().value).toBe("");
        const row = rowId();
        await act(async () => { finish({ reply: "done", model: "m" }); });
        await flush();
        expect(bean.chat).toHaveBeenCalledTimes(2);
        expect(beanCalls()[1]).toMatchObject({ message: "zebra time", coRecipients: ["claude"], turnId: row });
        expect(beanCalls()[1]!.history.some((t) => t.content.includes("zebra"))).toBe(false);
        expect(userBubbles()).toHaveLength(2);
        expect(userBubbles()[1]).not.toContain("⏳");
      });

      it("the turn before it fails: Bean's queued leg stops waiting, and a line says so", async () => {
        let finish!: (v: unknown) => void;
        bean.chat!.mockImplementationOnce(() => new Promise((r) => { finish = r; }));
        await mount();
        await send("think hard");
        await send("@bean @claude zebra time");
        const row = rowId();
        await act(async () => { finish({ reply: "boom", error: "x", model: "m" }); });
        await flush();
        expect(bean.chat).toHaveBeenCalledTimes(1);
        expect(root.textContent).toContain(`${AGENT_NAMES.bean} didn't answer this`);
        expect(userBubbles()[1]).not.toContain("⏳");
        expect(composer().value).toBe(""); // never back over the composer: Claude has it
      });

      it("Bean's leg fails while the agents got it: Try again retries only Bean on the shared row", async () => {
        bean.chat!.mockResolvedValueOnce({ reply: "That failed.", error: "bad", model: "m" });
        await mount();
        await send("@bean @claude zebra time");
        const row = rowId();
        await click("Try again");
        expect(bean.chat).toHaveBeenCalledTimes(2);
        expect(beanCalls()[1]).toMatchObject({ message: "zebra time", turnId: row, coRecipients: ["claude"] });
        expect(beanCalls()[1]!.history.some((t) => t.content.includes("zebra"))).toBe(false);
        expect(starts()).toHaveLength(1); // Claude isn't sent it again
        expect(userBubbles()).toHaveLength(1);
      });

      it("Edit & resend on a shared row prefills @bean with the agents it named escaped", async () => {
        bean.chat!.mockRejectedValueOnce(new Error("offline"));
        await mount();
        await send("@bean @codex what did @claude say");
        expect(starts().map((s) => s.agent)).toEqual(["codex", "claude"]);
        await click("Edit & resend");
        expect(composer().value).toBe("@bean what did \\@claude say");
        await send(composer().value);
        expect(starts()).toHaveLength(2);
        expect(beanCalls().at(-1)).toMatchObject({ message: "what did @claude say" });
        expect(beanCalls().at(-1)!.coRecipients).toBeUndefined();
      });

      it("Stop on a shared row keeps the plain row: its agents already have the message (#1866)", async () => {
        bean.chat!.mockResolvedValueOnce({ reply: "", model: "m", stopped: true, actionsRan: false });
        await mount();
        await send("@bean @claude zebra time");
        expect([...root.querySelectorAll(".bean-status")].some((s) => s.textContent === "Stopped by you.")).toBe(true);
        expect(root.textContent).not.toContain("Edit & resend");
      });

      it("two mixed rows queued behind Bean: each leg runs once, in order", async () => {
        let finish!: (v: unknown) => void;
        bean.chat!.mockImplementationOnce(() => new Promise((r) => { finish = r; }));
        await mount();
        await send("think hard");
        await send("@bean @claude first zebra");
        await send("@bean @codex second llama");
        await act(async () => { finish({ reply: "done", model: "m" }); });
        await flush();
        expect(beanCalls()[1]).toMatchObject({ message: "first zebra" });
        await flush();
        expect(beanCalls()[2]).toMatchObject({ message: "second llama" });
        expect(beanCalls()[2]!.history.filter((t) => t.content.includes("zebra"))).toHaveLength(1);
      });

      it("Edit & resend keeps a quoted mention quoted: the refilled draft routes to Bean only", async () => {
        bean.chat!.mockRejectedValueOnce(new Error("offline"));
        await mount();
        await send("@bean @claude\n> @codex suggest a fix\nIs this correct?");
        await click("Edit & resend");
        expect(composer().value).toBe("@bean\n> @codex suggest a fix\nIs this correct?");
        const starts0 = starts().length;
        await send(composer().value);
        expect(starts()).toHaveLength(starts0);
        expect(beanCalls().at(-1)!.coRecipients).toBeUndefined();
      });

      it("a multi-@ /skill carries a pending PDF's path into each agent's skill; Bean gets the file (#1513)", async () => {
        bean.listSkills!.mockResolvedValue([{ name: "review", description: "r", body: "# review\nCheck the work.", target: "chat" }]);
        bean.getPathForFile = vi.fn(() => "/Users/me/r.pdf");
        await mount();
        const ev = new Event("drop", { bubbles: true, cancelable: true });
        Object.defineProperty(ev, "dataTransfer", { value: { files: [new File(["%PDF-1.4\n%%EOF\n"], "r.pdf", { type: "application/pdf" })] } });
        await act(async () => { composer().dispatchEvent(ev); });
        await flush();
        await vi.waitFor(() => expect(root.querySelector(".bean-chat-pending-file")).not.toBeNull());
        await send("@bean @claude /review it");
        expect(starts()[0]!.ask).toContain("/Users/me/r.pdf it");
        expect(beanCalls()[0]).toMatchObject({ source: "skill", documents: [{ filename: "r.pdf" }] });
      });

      it("Edit & resend on a shared row won't merge into a draft that could reach an agent again", async () => {
        bean.chat!.mockRejectedValueOnce(new Error("offline"));
        await mount();
        await send("@bean @codex zebra time");
        composer().value = "@claude next task";
        await click("Edit & resend");
        expect(root.textContent).toContain("Send or clear your draft first, then Edit & resend.");
        expect(composer().value).toBe("@claude next task");
      });

      it("a multi-@ /skill composes once and fans out as one ▶ row; Bean runs its chat skill on it", async () => {
        bean.listSkills!.mockResolvedValue([{ name: "review", description: "r", body: "# review\nCheck the work.", target: "chat" }]);
        await mount();
        await send("@claude @codex /review the diff");
        expect(starts().map((s) => s.agent)).toEqual(["claude", "codex"]);
        for (const st of starts()) expect(st.ask).toContain("Check the work.");
        expect(userBubbles()[0]).toContain("▶ review — the diff");
        expect(bean.chat).not.toHaveBeenCalled();
        await send("@bean @agy /review again");
        expect(beanCalls()[0]).toMatchObject({ source: "skill", coRecipients: ["agy"], turnId: rowId() });
        expect(userBubbles().at(-1)).toContain("▶ review — again");
        expect(beanCalls()[0]!.message).toContain("Check the work.");
      });
    });

    it("a message to agents goes while Bean answers; a bare switch waits", async () => {
      bean.chat!.mockImplementationOnce(() => new Promise(() => {}));
      await mount();
      await send("think hard");
      await send("@claude");
      expect(composer().value).toBe("@claude");
      await send("@claude @codex draft it");
      expect(starts().map((s) => s.agent)).toEqual(["claude", "codex"]);
      expect(composer().value).toBe("");
    });

    it("a partial refusal keeps the siblings' bubble, drops that agent and offers Retry; Retry re-adds it once accepted", async () => {
      bean.liveStart!.mockImplementation(async (req: { agent: string }) => (req.agent === "agy"
        ? { error: "LIVE_CAP_REACHED: four sessions are open." } : { sessionId: `s-${req.agent}`, handedOver: 0 }));
      await mount();
      await send("go @claude @codex @agy");
      expect(userBubbles()).toHaveLength(1);
      expect(userBubbles()[0]).toContain("Claude Code");
      expect(userBubbles()[0]).not.toContain(AGENT_NAMES.agy);
      expect(root.textContent).toContain(`${AGENT_NAMES.agy} didn't get this: LIVE_CAP_REACHED: four sessions are open`);
      expect(composer().value).toBe(""); // siblings have it: nothing comes back
      expect(await sharedUser()).toContain("[to Claude Code, Codex] go");
      bean.liveStart!.mockImplementation(async (req: { agent: string }) => ({ sessionId: `s-${req.agent}`, handedOver: 0 }));
      await click("Retry");
      expect(starts().at(-1)).toMatchObject({ agent: "agy" });
      expect(starts().at(-1)!.ask).toMatch(/^go\n\n\(Also sent to Claude Code, Codex/);
      expect(userBubbles()[0]).toContain(AGENT_NAMES.agy);
      expect([...root.querySelectorAll("button")].some((b) => b.textContent === "Retry")).toBe(false);
    });

    it("Retry's warning follows the transcript: a sibling reply that lands after the refusal is named", async () => {
      bean.liveStart!.mockImplementation(async (req: { agent: string }) => (req.agent === "agy"
        ? { error: "LIVE_CAP_REACHED" } : { sessionId: `s-${req.agent}`, handedOver: 0 }));
      await mount();
      await send("go @claude @agy");
      const row = (): string => [...root.querySelectorAll(".bean-status")].find((r) => r.textContent?.includes("didn't get this"))!.textContent!;
      expect(row()).not.toContain("will see");
      await ev("claude", { type: "consumed", count: 1 });
      await ev("claude", { type: "turn", result: "Here you go" });
      expect(row()).toContain(`${AGENT_NAMES.agy} will see Claude Code's reply`);
    });

    it("one agent: too long holds the draft before the addressee switches; still stopping, the core gives it back", async () => {
      await mount();
      const long = `@claude ${"x".repeat(32_001)}`;
      await send(long);
      expect(root.textContent).toContain("That message is too long to send");
      expect(composer().value).toBe(long);
      expect(bean.liveStart).not.toHaveBeenCalled();
      expect(composer().placeholder).toContain("Message Bean"); // no switch
      await send("@claude go");
      await ev("claude", { type: "session", receipt: { sessionId: "sess-a", agent: "claude", label: "l" } });
      await click("End");
      await send("@bean hi");
      await send("@claude again");
      expect(root.textContent).toContain("Claude Code is still stopping");
      expect(composer().value).toBe("again");
      expect(composer().placeholder).toContain("Claude Code");
      expect(bean.liveResume ?? vi.fn()).not.toHaveBeenCalled();
    });

    it("a single @agent /skill is measured as its composed prompt: too long holds before the switch", async () => {
      bean.listSkills!.mockResolvedValue([{ name: "big", description: "b", body: `# big\n${"y".repeat(32_100)}`, target: "chat" }]);
      await mount();
      await send("@claude /big now");
      expect(root.textContent).toContain("That message is too long to send");
      expect(composer().value).toBe("@claude /big now");
      expect(bean.liveStart).not.toHaveBeenCalled();
      expect(composer().placeholder).toContain("Message Bean");
    });

    it("every leg refused: the row leaves and the draft comes back once", async () => {
      bean.liveStart!.mockResolvedValue({ error: "LIVE_CAP_REACHED" });
      await mount();
      await send("go @claude @codex");
      expect(userBubbles()).toHaveLength(0);
      expect(composer().value).toBe("go @claude @codex");
      expect([...root.querySelectorAll("button")].some((b) => b.textContent === "Retry")).toBe(false);
    });

    it("End all mid-start hands the draft back once, though the row rides two sessions", async () => {
      bean.liveStart!.mockImplementation(() => new Promise(() => {}));
      await mount();
      await send("go @claude @codex");
      await click("End all");
      expect(composer().value).toBe("go @claude @codex");
    });

    it("several that all refuse change who you talk to only if their send did, and you're still there (#2021)", async () => {
      let refuse: Array<() => void> = [];
      bean.liveStart!.mockImplementation(() => new Promise((r) => { refuse.push(() => r({ error: "Too many sessions." })); }));
      const refused = async (): Promise<void> => { await act(async () => { refuse.forEach((no) => no()); refuse = []; }); await flush(); };
      await mount();
      await send("go @claude @codex");
      expect(composer().placeholder).toContain("Message Claude Code");
      await refused();
      expect(composer().placeholder).toContain("Message Bean");
      expect(composer().value).toBe("go @claude @codex");
      await send(composer().value);
      await send("@agy"); // someone else meanwhile
      await refused();
      expect(composer().placeholder).toContain(`Message ${AGENT_NAMES.agy}`);
      await send("@claude"); // an agent already, before the send
      await send("go @claude @codex");
      await refused();
      expect(composer().placeholder).toContain("Message Claude Code");
    });

    it("End skips an agent another window is ending, not one that was only interrupted (#2021)", async () => {
      bean.liveInterrupt = vi.fn(async () => true);
      await mount();
      await send("go @claude @codex @agy");
      const { chatId, incarnation } = chats.room().cursor;
      const elsewhere = (ask: Record<string, unknown>): Promise<unknown> => window.bean.roomLive({ chatId, incarnation, mountId: "other", clientMsgId: crypto.randomUUID(), ...ask } as never);
      await window.bean.roomSubscribe(chatId, { mountId: "other" } as never);
      await act(async () => { await elsewhere({ do: "end", sessionIds: ["s-codex"] }); await elsewhere({ do: "interrupt", sessionId: "s-agy", turns: 0 }); });
      await flush();
      expect(chats.room().meta.live).toMatchObject([{ agent: "claude" }, { agent: "codex", state: "stopping", ending: true }, { agent: "agy", state: "stopping" }]);
      await act(async () => { (root.querySelector('[aria-label="End Claude Code"]') as HTMLButtonElement).click(); });
      expect(composer().placeholder).toContain(`Message ${AGENT_NAMES.agy}`);
    });

    it("a lost send answer marks delivery unknown: no Retry, no refill, siblings kept", async () => {
      await mount();
      await send("@claude first");
      await send("@codex first");
      bean.liveSend!.mockImplementation((sid: string) => {
        if (sid === "s-codex") throw new Error("reconnect");
        return { caughtUp: 0, truncated: false };
      });
      await send("more @claude @codex");
      expect(root.textContent).toContain("Delivery unknown — Codex may not have this message");
      expect([...root.querySelectorAll("button")].some((b) => b.textContent === "Retry")).toBe(false);
      expect(composer().value).toBe("");
      expect(userBubbles().at(-1)).toContain("more");
    });

    it("a reopened agent gets a shared message beside one that starts", async () => {
      bean.liveResume = vi.fn(() => ({ sessionId: "s-claude", agent: "claude", projectPath: "/x", scratch: true }));
      await mount();
      await send("@claude go");
      await ev("claude", { type: "session", receipt: { sessionId: "sess-a", agent: "claude", label: "l" } });
      await ev("claude", { type: "ended", reason: "ended" });
      await send("again @claude @codex");
      expect(bean.liveResume).toHaveBeenCalledWith("sess-a", expect.any(String));
      expect(bean.liveSend!.mock.calls.at(-1)![1]).toMatch(/again\n\n\(Also sent to Codex/);
      expect(starts().map((s) => s.agent)).toEqual(["claude", "codex"]);
    });

    it("Retry after a reload sends the refused leg alone, as it was asked (#1946)", async () => {
      const reload = async (): Promise<void> => {
        const release = chats.adapters.release;
        bean.chatRelease = vi.fn();
        chats.adapters.release = () => {}; // a reloaded page lets go of nothing
        await act(async () => { render(null, root); });
        chats.adapters.release = release;
        bean.chatThreadList = vi.fn(async () => [{ id: chat, title: "t", updatedAt: new Date().toISOString(), agents: [], starred: false }]);
        await mount();
        if (!root.textContent!.includes("didn't get this")) await act(async () => { root.querySelector<HTMLElement>(`[data-row="${chat}"] .bean-chat-sidebar-open`)!.click(); });
        await flush();
      };
      bean.liveStart!.mockImplementation(async (req: { agent: string }) => (req.agent === "codex" ? { error: "busy" } : { sessionId: `s-${req.agent}`, handedOver: 0 }));
      await mount();
      await send("go @claude @codex");
      const chat = chats.room().chatId;
      await reload();
      bean.liveStart!.mockClear().mockImplementation(async (req: { agent: string }) => ({ sessionId: `s-${req.agent}`, handedOver: 0 }));
      await click("Retry");
      expect(starts().map((s) => s.agent)).toEqual(["codex"]);
      expect(starts()[0]!.ask).toMatch(/^go\n\n\(Also sent to Claude Code/);
      expect(userBubbles()).toHaveLength(1);
      expect([...root.querySelectorAll("button")].some((b) => b.textContent === "Retry")).toBe(false);
    });

    it("End of one agent while a shared message goes out leaves it to the other; the draft stays out (#1946)", async () => {
      let start!: () => void;
      bean.liveStart!.mockImplementation((req: { agent: string }) => new Promise((r) => { const was = start; start = () => { was?.(); r({ sessionId: `s-${req.agent}`, handedOver: 0 }); }; }));
      bean.roomLive = vi.fn();
      await mount();
      await send("@claude");
      await send("go @claude @codex");
      await act(async () => { (root.querySelector('[aria-label="End Claude Code"]') as HTMLButtonElement).click(); });
      expect(composer().value).toBe("");
      await act(async () => { start(); });
      await flush();
      expect(root.querySelectorAll(".bean-agent-banner")).toHaveLength(1);
      expect(bean.liveStop).toHaveBeenCalledWith(expect.stringMatching(/^checking-/), expect.anything(), true);
      expect(composer().value).toBe("");
    });

    it("a core without roomAgentSend: several at once are held, and nothing starts (#1946)", async () => {
      await mount();
      try {
        await act(async () => { bean.handshake = (async () => ({ ...await LOCAL_CORE.handshake(), ops: ["roomSend"] })) as never; listeners.onCoreStatus!({ kind: "none" }); listeners.onCoreStatus!({ kind: "remote", host: "me@box", state: "attached" }); });
        await flush();
        await send("go @claude @codex");
        expect(composer().value).toBe("go @claude @codex");
        expect(bean.liveStart).not.toHaveBeenCalled();
        expect(bean.roomAgentSend).not.toHaveBeenCalled();
      } finally {
        bean.handshake = LOCAL_CORE.handshake as never;
        await act(async () => { listeners.onCoreStatus!({ kind: "none" }); listeners.onCoreStatus!({ kind: "local" }); });
      }
    });

    it("a chat switch mid-fan-out keeps the legs landing in their own chat", async () => {
      let resolve!: (v: unknown) => void;
      bean.liveStart!.mockImplementation((req: { agent: string }) => (req.agent === "codex"
        ? new Promise((r) => { resolve = r; }) : Promise.resolve({ sessionId: "s-claude", handedOver: 0 })));
      await mount();
      await send("go @claude @codex");
      await click("+ New task chat");
      await act(async () => { resolve({ error: "LIVE_CAP_REACHED" }); });
      await flush();
      expect(composer().value).toBe(""); // the new chat's composer gets nothing
      expect(root.textContent).toContain("Codex didn't get this: LIVE_CAP_REACHED");
    });
  });
});
