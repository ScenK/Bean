// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { availableModels, resolveDelegateSelection, type CliModels, type CliName, type Project, type Skill } from "@bean/core";
import {
  isLocalPath, legacyAgentSlash, resolveSlash, skillPrefill, slashEntries, slashInsert, slashMenu, slashPick, slashToken, slugify, terminalDestination, type SlashCatalogs, type SlashDelegate,
} from "../src/renderer/components/chat/slash-commands.js";
import { ChatWindow } from "../src/renderer/components/chat/ChatWindow.js";
import { LOCAL_CORE, roomBean } from "./room-bean.js";

const skill = (name: string, extra: Partial<Skill> = {}): Skill => ({ name, description: `${name} desc`, body: `# ${name}\nDo it.`, target: "chat", ...extra });

const catalogs: SlashCatalogs = {
  skills: [
    skill("Review Code", { description: "Look over a diff" }),
    skill("deploy", { target: "terminal" }),
    skill("secret", { hidden: true }),
    skill("off", { enabled: false }),
    skill("quiet", { quickLaunch: false }),
    skill("Nightly"),
    skill("claude"), // a skill named like an agent: `/` is skills-only, so it owns /claude
  ],
};

describe("slash commands", () => {
  it("slugs any script's letters and digits, ASCII unchanged; /name and /skill:name both pick a skill", () => {
    expect(slugify("代码 审查")).toBe("代码-审查");
    expect(slugify("Café Notes 2")).toBe("café-notes-2");
    expect(slugify("!!")).toBe("");
    const c: SlashCatalogs = { skills: [skill("代码 审查"), skill("codex")] };
    expect(resolveSlash("/skill:代码-审查 hi", "bean", c)).toEqual({ kind: "skill", name: "代码 审查", rest: "hi" });
    expect(resolveSlash("/codex", "bean", c)).toEqual({ kind: "skill", name: "codex", rest: "" });
    expect(resolveSlash("/skill:codex x", "bean", c)).toEqual({ kind: "skill", name: "codex", rest: "x" });
  });

  it("/ is skills-only (#1450): a leading /agent no skill claims is a legacy hint, never a command", () => {
    const c: SlashCatalogs = { skills: [skill("codex")] };
    expect(resolveSlash("/claude fix it", "bean", c)).toBeUndefined();
    expect(legacyAgentSlash("/claude fix it", "bean", c)).toBe("claude");
    expect(legacyAgentSlash("/Bean", "claude", c)).toBe("bean");
    expect(legacyAgentSlash("/agy", "bean", c)).toBe("agy");
    expect(legacyAgentSlash("/codex", "bean", c)).toBeUndefined(); // the skill owns it
    expect(legacyAgentSlash("/claudex", "bean", c)).toBeUndefined();
    expect(legacyAgentSlash("see /claude", "bean", c)).toBeUndefined();
    expect(legacyAgentSlash("@claude", "bean", c)).toBeUndefined();
    expect(slashMenu("/", "bean", c).map((e) => e.kind)).toEqual(["skill"]);
    expect(slashMenu("/cl", "bean", c)).toEqual([]);
  });

  it("a skill drop's prefill: qualified command, param as-is, trailing space; a remote core leaves out local paths", () => {
    expect(skillPrefill({ kind: "skill", skill: "Review Code" }, true)).toEqual({ text: "/skill:review-code ", refused: false });
    expect(skillPrefill({ kind: "skill", skill: "claude", param: "https://x.test/a b" }, false))
      .toEqual({ text: "/skill:claude https://x.test/a b ", refused: false });
    expect(skillPrefill({ kind: "skill", skill: "deploy", param: "/Users/me/a.md" }, true)).toEqual({ text: "/skill:deploy /Users/me/a.md ", refused: false });
    for (const p of ["/Users/me/a.md", "~/a.md", "C:\\x\\a.md", "c:/x", "\\\\srv\\share", "file:///a"]) {
      expect(isLocalPath(p)).toBe(true);
      expect(skillPrefill({ kind: "skill", skill: "deploy", param: p }, false)).toEqual({ text: "/skill:deploy ", refused: true });
    }
    expect(skillPrefill({ kind: "skill", skill: "deploy", param: "ship the docs" }, false)).toEqual({ text: "/skill:deploy ship the docs ", refused: false });
    expect(skillPrefill({ kind: "skill", skill: "!!" }, true)).toBeUndefined();
    const { text } = skillPrefill({ kind: "skill", skill: "deploy", param: "https://x.test" }, true)!;
    expect(slashToken(text, text.length)).toBe("");
  });

  it("slugs names with spaces and mixed case", () => {
    expect(slugify("  Review Code! ")).toBe("review-code");
    expect(resolveSlash("/review-code fix the diff", "bean", catalogs)).toEqual({ kind: "skill", name: "Review Code", rest: "fix the diff" });
    expect(resolveSlash("/Review-Code", "bean", catalogs)).toEqual({ kind: "skill", name: "Review Code", rest: "" });
  });

  it("a bare name and /skill: pick the same skill; sprouts aren't commands", () => {
    expect(resolveSlash("/claude go", "bean", catalogs)).toEqual({ kind: "skill", name: "claude", rest: "go" });
    expect(resolveSlash("/skill:claude go", "bean", catalogs)).toEqual({ kind: "skill", name: "claude", rest: "go" });
    expect(resolveSlash("/nightly", "bean", catalogs)).toEqual({ kind: "skill", name: "Nightly", rest: "" });
    expect(resolveSlash("/sprout:nightly", "bean", catalogs)).toBeUndefined(); // plain text to Bean
    expect(resolveSlash("/sprout:pings", "bean", catalogs)).toBeUndefined();
  });

  it("menu commands are the bare slug", () => {
    const cmd = (name: string): string | undefined => slashEntries("bean", catalogs).find((e) => e.name === name)?.command;
    expect(cmd("Review Code")).toBe("/review-code");
    expect(cmd("claude")).toBe("/claude");
    expect(cmd("Nightly")).toBe("/nightly");
  });

  it("never resolves a slug collision silently, typed or picked from the menu", () => {
    const clash = { ...catalogs, skills: [skill("Foo Bar"), skill("foo-bar")] };
    const res = { kind: "ambiguous", of: "skill", slug: "foo-bar", names: ["Foo Bar", "foo-bar"] };
    expect(resolveSlash("/foo-bar", "bean", clash)).toEqual(res);
    expect(resolveSlash("/skill:Foo-Bar x", "bean", clash)).toEqual(res);
    // A menu pick runs the entry's command, which resolves the same way.
    for (const e of slashMenu("/foo", "bean", clash)) expect(resolveSlash(e.command, "bean", clash)).toEqual(res);
  });

  it("unknown bare stays text; unknown /skill: is an error; agent mode knows skills", () => {
    expect(resolveSlash("/nope hi", "bean", catalogs)).toBeUndefined();
    expect(resolveSlash("/skill:nope", "bean", catalogs)).toEqual({ kind: "unknown", of: "skill", slug: "nope" });
    expect(resolveSlash("see /review-code", "bean", catalogs)).toBeUndefined();
    expect(resolveSlash("/review-code fix it", "claude", catalogs)).toEqual({ kind: "skill", name: "Review Code", rest: "fix it" });
    expect(resolveSlash("/deploy", "claude", catalogs)).toEqual({ kind: "skill", name: "deploy", rest: "" });
    expect(resolveSlash("/nightly", "claude", catalogs)).toEqual({ kind: "skill", name: "Nightly", rest: "" });
    expect(resolveSlash("/sprout:nightly", "claude", catalogs)).toBeUndefined();
    expect(resolveSlash("/compact", "claude", catalogs)).toBeUndefined();
    expect(resolveSlash("/skill:nope", "claude", catalogs)).toEqual({ kind: "unknown", of: "skill", slug: "nope" });
    expect(resolveSlash("/bean", "claude", catalogs)).toBeUndefined();
    const menu = slashMenu("/", "claude", catalogs);
    expect(menu.find((e) => e.name === "deploy")).toMatchObject({ kind: "skill", caption: "→ Claude Code", command: "/deploy" });
    expect(slashMenu("/skill:", "claude", catalogs).map((e) => e.name)).toContain("Review Code");
    expect(slashMenu("/sprout:", "claude", catalogs)).toEqual([]);
  });

  it("filters hidden/disabled skills", () => {
    const names = slashEntries("bean", catalogs).map((e) => e.name);
    expect(names).toContain("quiet");
    expect(names).not.toContain("secret");
    expect(names).not.toContain("off");
    expect(resolveSlash("/secret", "bean", catalogs)).toBeUndefined();
    expect(resolveSlash("/deploy fix it", "bean", catalogs)).toEqual({ kind: "skill", name: "deploy", rest: "fix it" });
  });

  it("terminal destination: first assigned project > scratch; CLI = main's pick", () => {
    const p = (name: string, extra: Partial<Project> = {}): Project => ({ name, path: `/p/${name}`, ...extra });
    const projects = [p("first"), p("mine", { skills: ["deploy"] }), p("also", { skills: ["deploy"] })];
    const d: SlashDelegate = { projects, clis: ["claude"], models: [], delegateCli: "", lastUsedModels: {} };
    expect(terminalDestination("deploy", d)).toEqual({ projectPath: "/p/mine", projectName: "mine", cli: "claude" });
    expect(terminalDestination("deploy", { ...d, projects: [projects[0]!, projects[2]!] })).toMatchObject({ projectPath: "/p/also" });
    expect(terminalDestination("other", d)).toMatchObject({ projectPath: "", projectName: "scratch" }); // unlinked
    expect(terminalDestination("deploy", { ...d, projects: [] })).toMatchObject({ projectPath: "", projectName: "scratch" });
    expect(terminalDestination("deploy", { ...d, clis: [] }).cli).toBeUndefined();
    expect(slashEntries("bean", { ...catalogs, delegate: d }).find((e) => e.name === "deploy")?.caption).toBe("→ Claude Code · mine");
    expect(slashEntries("bean", { ...catalogs, delegate: { ...d, clis: [], projects: [] } }).find((e) => e.name === "deploy")?.caption)
      .toBe("→ no coding agent · scratch");

    // The caption's CLI is the one main's resolveDelegateSelection starts, for the remembered model.
    const cliModels: CliModels[] = [{ provider: "claude", models: ["sonnet"] }, { provider: "codex", models: ["gpt-5.6-sol"] }];
    const cases: Array<[CliName[], string, string | undefined]> = [
      [["claude", "codex"], "", undefined], [["claude", "codex"], "codex", undefined], [["codex", "claude"], "codex", "sonnet"],
      [["codex"], "claude", "sonnet"], [["claude", "codex"], "", "gone"],
    ];
    for (const [clis, delegateCli, model] of cases) {
      const dest = terminalDestination("deploy", {
        ...d, clis, delegateCli, models: availableModels(cliModels, clis), lastUsedModels: model ? { deploy: model } : {},
      });
      expect(dest.cli).toBe(resolveDelegateSelection(cliModels, clis, delegateCli, model)?.cli);
      expect(dest.model).toBe(model);
      // The card sends that CLI explicitly; main resolves it back to the same one (no mismatch failure).
      if (dest.cli) expect(resolveDelegateSelection(cliModels, clis, dest.cli, model)?.cli).toBe(dest.cli);
    }
  });

  it("menu: skills only, prefix before description matches, captions", () => {
    expect(slashMenu("/", "bean", catalogs)).toEqual(slashEntries("bean", catalogs));
    // No cap: 20 skills all listed.
    const many = { ...catalogs, skills: Array.from({ length: 20 }, (_, i) => skill(`s${i}`)) };
    expect(slashMenu("/", "bean", many)).toHaveLength(20);
    expect(slashMenu("/sprout:", "bean", catalogs)).toEqual([]);
    const ranked = slashMenu("/beta", "bean", { skills: [skill("alpha", { description: "beta things" }), skill("Beta")] });
    expect(ranked.map((e) => e.name)).toEqual(["Beta", "alpha"]); // prefix, then description
    expect(slashEntries("bean", catalogs).find((e) => e.name === "Review Code")?.caption).toBe("→ chat");
  });

  it("menu: leaves out sprout-step skills, which still resolve when typed in full", () => {
    const step = skill("nightly-step", { usedBy: ["nightly"], quickLaunch: false });
    const c = { ...catalogs, skills: [...catalogs.skills, step, skill("linked-step", { usedBy: ["nightly"], quickLaunch: false })],
      delegate: { projects: [{ name: "p", path: "/p", skills: ["linked-step"] }], clis: [], models: [], delegateCli: "", lastUsedModels: {} } };
    const names = slashMenu("/", "bean", c).map((e) => e.name);
    expect(names).not.toContain("nightly-step");
    expect(names).toContain("linked-step"); // linked to a project: not step-only
    expect(resolveSlash("/nightly-step go", "bean", c)).toEqual({ kind: "skill", name: "nightly-step", rest: "go" });
  });

  it("menu: the row a typed command resolves to leads, so Enter on the first row matches resolveSlash", () => {
    const c = { ...catalogs, skills: [...catalogs.skills, skill("claude-review"), skill("night-owl")] };
    expect(slashMenu("/claude", "bean", c).map((e) => e.command)).toEqual(["/claude", "/claude-review"]);
    expect(slashMenu("/nightly", "bean", c)[0]?.name).toBe("Nightly");
    for (const t of ["/claude", "/nightly", "/review-code", "/deploy"]) {
      const first = slashMenu(t, "bean", c)[0]!;
      const res = resolveSlash(t, "bean", c);
      expect(res && "name" in res ? res.name : undefined).toBe(first.name);
    }
  });
});

describe("ChatWindow slash commands", () => {
  const listeners: Record<string, (arg: unknown) => void> = {};
  let bean: Record<string, ReturnType<typeof vi.fn>>;
  let root: HTMLDivElement;

  const flush = async (): Promise<void> => { await act(async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); }); };
  const composer = (): HTMLTextAreaElement => root.querySelector("textarea.bean-input--composer") as HTMLTextAreaElement;
  const type = async (text: string): Promise<void> => {
    const ta = composer();
    ta.value = text;
    await act(async () => { ta.dispatchEvent(new Event("input", { bubbles: true })); });
    await flush();
  };
  const key = async (k: string, init: KeyboardEventInit = {}): Promise<void> => {
    await act(async () => { composer().dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...init })); });
    await flush();
  };
  const send = async (text: string): Promise<void> => { composer().value = text; await key("Enter"); };
  const statuses = (): string[] => [...root.querySelectorAll(".bean-status")].map((e) => e.textContent ?? "");

  beforeEach(() => {
    bean = {
      ...LOCAL_CORE,
      getModel: vi.fn(async () => "m"),
      getTheme: vi.fn(async () => "light"),
      listProjects: vi.fn(async () => []),
      listSkills: vi.fn(async () => catalogs.skills),
      availableClis: vi.fn(async () => ["claude"]),
      availableModels: vi.fn(async () => []),
      chat: vi.fn(async () => ({ reply: "ok", model: "m" })),
      routinesRunNow: vi.fn(async () => ({ started: true })),
    };
    roomBean(bean, listeners);
    root = document.createElement("div");
    document.body.appendChild(root);
  });
  afterEach(() => { render(null, root); document.body.innerHTML = ""; });

  const mount = async (): Promise<void> => { await act(async () => { render(h(ChatWindow, {}), root); }); await flush(); };

  it("a chat skill runs its composed prompt as a skill turn (no memory tools)", async () => {
    await mount();
    await send("/review-code the auth diff");
    const call = bean.chat!.mock.calls[0]![0];
    expect(call.source).toBe("skill");
    expect(call.message).toContain("# Review Code");
    expect(call.message).toContain("## Task\nthe auth diff");
    expect(root.textContent).toContain("▶ Review Code — the auth diff");
  });

  it("/sprout:x and a sprout's bare name are plain text to Bean — nothing runs, no error row", async () => {
    bean.routinesList = vi.fn(async () => [{ name: "nightly-run", enabled: true, cron: "0 9 * * *", steps: [{ kind: "chat", prompt: "x" }], sinks: { note: true } }]);
    await mount();
    await send("/sprout:nightly");
    await send("/nightly-run");
    expect(bean.routinesRunNow).not.toHaveBeenCalled();
    expect(statuses()).toEqual([]);
    expect(bean.chat!.mock.calls.map((c) => c[0].message)).toEqual(["/sprout:nightly", "/nightly-run"]);
  });

  it("unknown bare goes to Bean; unknown qualified and ambiguous are error rows with no model work", async () => {
    bean.listSkills!.mockResolvedValue([...catalogs.skills, skill("Foo Bar"), skill("foo-bar")]);
    await mount();
    await send("/skill:nope");
    await send("/foo-bar");
    expect(bean.chat).not.toHaveBeenCalled();
    expect(statuses()).toEqual([
      'No skill "nope" — check the / menu.',
      '/foo-bar matches more than one skill: "Foo Bar", "foo-bar" — rename one in Skills.',
    ]);
    await send("/nope hi");
    expect(bean.chat!.mock.calls[0]![0]).toMatchObject({ message: "/nope hi", source: "typed" });
  });

  it("a terminal skill opens a pending card at its caption's destination; Start (focused) runs it once", async () => {
    bean.listProjects!.mockResolvedValue([{ name: "Bean", path: "/p/bean", skills: ["deploy"] }]);
    bean.getModelMemory = vi.fn(async (name: string) => (name === "deploy" ? "sonnet" : undefined));
    bean.setModelMemory = vi.fn(async () => {});
    bean.availableModels!.mockResolvedValue([{ id: "sonnet", label: "Sonnet", availableOn: ["claude"] }]);
    bean.getConfig = vi.fn(async () => ({ delegateCli: "claude" }));
    let started!: (taskId: string) => void;
    bean.delegateStart = vi.fn(() => new Promise<string>((r) => { started = r; }));
    await mount();
    await type("/dep");
    expect(root.querySelector(".bean-slash-menu")?.textContent).toContain("/deploy → Claude Code · Bean");
    await key("Escape");

    await send("/deploy fix X");
    expect(bean.delegateStart).not.toHaveBeenCalled(); // pending: the user can still change where it runs
    expect(root.textContent).toContain("project · Bean");
    expect(root.textContent).toContain("Sonnet"); // the remembered model
    const startButton = document.activeElement as HTMLButtonElement;
    expect(startButton.closest(".bean-card-actions")).not.toBeNull(); // ↵ ↵ runs it
    const held = new KeyboardEvent("keydown", { key: "Enter", repeat: true, bubbles: true, cancelable: true });
    startButton.dispatchEvent(held);
    expect(held.defaultPrevented).toBe(true); // a held Enter can't press Start

    await act(async () => { startButton.click(); });
    await flush();
    expect(document.activeElement).toBe(composer());
    expect(bean.delegateStart).toHaveBeenCalledTimes(1);
    const req = bean.delegateStart!.mock.calls[0]![0];
    expect(req).toMatchObject({ projectPath: "/p/bean", skillName: "deploy", model: "sonnet", cli: "claude", instruction: "deploy — fix X" });
    expect(req.prompt).toContain("## Task\nfix X");
    expect(Object.keys(req).sort()).toEqual(["cardId", "chatId", "cli", "instruction", "model", "projectPath", "prompt", "skillName"]); // no browser flag
    expect(bean.setModelMemory).toHaveBeenCalledWith("deploy", "sonnet");
    expect(bean.chat).not.toHaveBeenCalled();
    expect(root.querySelector(".bean-delegate-state")?.textContent).toMatch(/^Starting \d+:\d\d$/);
    expect(root.querySelector(".bean-card .bean-card-actions")).toBeNull(); // Start/Dismiss gone once started
    const buttons = (): HTMLButtonElement[] => [...root.querySelectorAll<HTMLButtonElement>(".bean-card .bean-delegate-links button")];
    expect(root.querySelector(".bean-card .bean-chip-menu-trigger")).toBeNull(); // pickers locked once started

    await act(async () => { started("t1"); });
    await flush();
    bean.delegateCancel = vi.fn();
    await act(async () => { buttons().find((b) => b.textContent === "Cancel")!.click(); });
    expect(bean.delegateCancel).toHaveBeenCalledWith("t1");
    await act(async () => { listeners.onDelegateEvent!({ taskId: "t1", type: "done", result: "fixed" }); });
    await flush();
    expect(bean.chat!.mock.calls[0]![0]).toMatchObject({ source: "loopback" });

    await send("/deploy x");
    expect(bean.delegateStart).toHaveBeenCalledTimes(1); // a new pending card, not a run
    expect(root.querySelectorAll(".bean-card").length).toBe(2);
  });

  it("Dismiss on a terminal skill's card ends the chat's delegate task: the next follow-up asks again (#1928)", async () => {
    bean.liveStop = vi.fn();
    await mount();
    await send("hi"); // a chat the core has: before that there is no task to end
    await send("/deploy fix X");
    await act(async () => { [...root.querySelectorAll("button")].find((b) => b.textContent === "Dismiss")!.click(); });
    await flush();
    expect(root.querySelector(".bean-card")).toBeNull();
    expect(bean.liveStop).toHaveBeenCalledExactlyOnceWith("", expect.any(String), true);
  });

  it("a terminal skill's card runs where the user picks — another project, then scratch", async () => {
    bean.listProjects!.mockResolvedValue([{ name: "Other", path: "/p/other" }, { name: "Bean", path: "/p/bean", skills: ["deploy"] }]);
    bean.delegateStart = vi.fn(async () => "t2");
    await mount();
    await send("/deploy");
    const trigger = (): HTMLButtonElement => root.querySelector<HTMLButtonElement>(".bean-card .bean-chip-menu-trigger")!;
    await act(async () => { trigger().click(); });
    const rows = (): HTMLButtonElement[] => [...root.querySelectorAll<HTMLButtonElement>(".bean-chip-menu-row")];
    expect(rows().map((r) => r.textContent)).toEqual(["✓ Bean", "Other", "No project — scratch"]); // assigned first
    await act(async () => { rows()[2]!.click(); });
    expect(trigger().className).toContain("bean-chip-menu-trigger--dashed");
    expect(trigger().textContent).toContain("project · scratch");
    await act(async () => { trigger().click(); });
    await act(async () => { rows()[1]!.click(); });
    await act(async () => { (document.activeElement as HTMLButtonElement).click(); });
    await flush();
    expect(bean.delegateStart!.mock.calls[0]![0]).toMatchObject({ projectPath: "/p/other", skillName: "deploy" });
    expect(root.querySelector(".bean-delegate-meta")?.textContent).toBe("claude · Other"); // the committed project
  });

  it("a Bean-proposed delegate card gets the project picker but never takes the composer's focus", async () => {
    bean.listProjects!.mockResolvedValue([{ name: "Bean", path: "/p/bean" }]);
    bean.chat!.mockResolvedValue({ reply: "On it?", model: "m", proposedDelegate: { projectPath: "/p/bean", instruction: "check", composedPrompt: "go" } });
    await mount();
    await send("check the repo");
    expect(root.querySelector(".bean-card .bean-chip-menu-trigger")?.textContent).toContain("project · Bean");
    expect(document.activeElement).toBe(composer());
  });

  it("a terminal skill with no project runs in scratch and shows main's no-CLI failure on the card", async () => {
    bean.delegateStart = vi.fn(async () => "t9");
    await mount();
    await send("/deploy");
    await act(async () => { (document.activeElement as HTMLButtonElement).click(); });
    await flush();
    expect(bean.delegateStart!.mock.calls[0]![0]).toMatchObject({ projectPath: "", skillName: "deploy" }); // scratch: main maps ""
    await act(async () => { listeners.onDelegateEvent!({ taskId: "t9", type: "failed", message: "No enabled delegate CLI found — enable one in Settings." }); });
    await flush();
    expect(root.textContent).toContain("No enabled delegate CLI found — enable one in Settings.");
    expect(root.querySelector(".bean-delegate-meta")?.textContent).toMatch(/ · scratch$/);
  });

  it("commands parse only from the composer — a pushed chat prompt is sent as is", async () => {
    await mount();
    await act(async () => { bean.getPendingChatPrompt = vi.fn().mockResolvedValueOnce({ prompt: "/review-code x", label: "x" }); listeners.onChatPrompt!(undefined); });
    await flush();
    expect(bean.chat!.mock.calls[0]![0]).toMatchObject({ message: "/review-code x", source: "skill" });
  });

  it("the placeholder hints @ only while a live CLI is enabled (#1514)", async () => {
    bean.availableClis = vi.fn(async () => []);
    await mount();
    expect(composer().placeholder).toBe("Message Bean · type / for skills");
  });

  it("menu: refreshes catalogs on open, arrows + Enter run a row, Tab completes, Esc closes", async () => {
    await mount();
    const before = bean.listSkills!.mock.calls.length;
    await type("/");
    expect(bean.listSkills!.mock.calls.length).toBe(before + 1);
    expect(root.querySelector(".bean-slash-menu")?.textContent).toContain("Skills");
    expect(root.querySelector(".bean-slash-menu")?.textContent).not.toContain("Switch to");
    // A live CLI is enabled: the placeholder points at @ too (#1514).
    expect(composer().placeholder).toBe("Message Bean · type / for skills · @ for agents");

    await type("/skill:");
    await key("ArrowDown");
    await key("ArrowDown");
    expect(root.querySelector(".bean-chip-menu-row--on")?.textContent).toContain("/quiet");
    await key("Enter");
    expect(bean.chat!.mock.calls[0]![0].message).toContain("# quiet");
    expect(composer().value).toBe("");

    await type("/rev");
    await key("Tab");
    expect(composer().value).toBe("/review-code ");
    expect(root.querySelector(".bean-slash-menu")).toBeNull();

    await type("/rev");
    await key("Escape");
    expect(root.querySelector(".bean-slash-menu")).toBeNull();

    // IME composition: Enter belongs to the input method.
    await type("/rev");
    await key("Enter", { isComposing: true });
    expect(bean.chat).toHaveBeenCalledTimes(1); // only the /quiet pick above
  });

  it("opens on a / typed in front of a draft and keeps the draft as the instruction", () => {
    expect(slashToken("/rev1234", 4)).toBe("/rev");
    expect(slashToken("/ 1234", 1)).toBe("/");
    expect(slashToken("/rev", 4)).toBe("/rev");
    expect(slashToken("/rev 1234", 9)).toBe(""); // past the command: closed
    expect(slashToken("1234/", 5)).toBe("");
    expect(slashToken("and/or", 4)).toBe(""); // a / inside a word never opens it
  });

  it("mid-text: a / after whitespace opens the menu and a pick completes the name in place", () => {
    expect(slashToken("写评测\n/rev", 8)).toBe("/rev");
    expect(slashToken("fix this /re now", 12)).toBe("/re");
    expect(slashToken("fix this /re now", 16)).toBe(""); // past the word: closed
    expect(slashInsert("写评测\n/rev", 8, "/rev", "/review-skill")).toEqual({ value: "写评测\n/review-skill ", caret: 18 });
    expect(slashInsert("fix /re now", 7, "/re", "/review-code")).toEqual({ value: "fix /review-code now", caret: 17 });
    expect(slashPick("/rev1234", "/rev", "/review-code")).toBe("/review-code 1234");
    expect(slashPick("/ 1234", "/", "/claude")).toBe("/claude 1234");
    expect(slashPick("/rev", "/rev", "/review-code")).toBe("/review-code");
  });

  it("menu: opens on a / typed before a draft; a caret that left the /word makes Enter a plain send", async () => {
    await mount();
    const typeAt = async (text: string, caret: number): Promise<void> => {
      const ta = composer();
      ta.value = text;
      ta.selectionStart = ta.selectionEnd = caret;
      await act(async () => { ta.dispatchEvent(new Event("input", { bubbles: true })); });
      await flush();
    };
    await typeAt("/1234", 1);
    expect(root.querySelector(".bean-slash-menu")?.textContent).toContain("Skills");
    composer().selectionStart = composer().selectionEnd = 5;
    await key("Enter");
    expect(bean.chat!.mock.calls.map((c) => c[0].message)).toEqual(["/1234"]);

    // A pick keeps the draft as the skill's instruction.
    await typeAt("/quiet1234", 6);
    await key("Enter");
    expect(bean.chat!.mock.calls[1]![0].message).toContain("1234");
    expect(bean.chat!.mock.calls[1]![0].message).toContain("# quiet");
  });

  it("a habitual /codex and a two-agent @mention never send: an inline hint, the draft kept (#1450)", async () => {
    await mount();
    await send("/codex fix it"); // (the mounted catalog's "claude" skill owns /claude)
    expect(root.textContent).toContain("Use @codex — / is for skills now.");
    expect(composer().value).toBe("/codex fix it");
    await send("@claude @codex fix it");
    expect(root.textContent).toContain("Codex isn't installed or is turned off in Settings."); // all-or-nothing (#1512)
    expect(composer().value).toBe("@claude @codex fix it");
    expect(bean.chat).not.toHaveBeenCalled();
  });

  it("Enter on an open menu for a habitual /bean hints instead of running a fuzzy-matched skill", async () => {
    bean.listSkills!.mockResolvedValue([...catalogs.skills, skill("reader", { description: "read a page for bean" })]);
    await mount();
    await type("/bean");
    expect(root.querySelector(".bean-slash-menu")?.textContent).toContain("/reader"); // the description match
    await key("Enter");
    expect(root.textContent).toContain("Use @bean — / is for skills now.");
    expect(composer().value).toBe("/bean");
    expect(bean.chat).not.toHaveBeenCalled();
  });

  it("menu: mid-text it lists skills only and a pick completes the name without sending", async () => {
    await mount();
    const ta = composer();
    ta.value = "写评测\n/qu";
    ta.selectionStart = ta.selectionEnd = ta.value.length;
    await act(async () => { ta.dispatchEvent(new Event("input", { bubbles: true })); });
    await flush();
    const menu = root.querySelector(".bean-slash-menu")?.textContent ?? "";
    expect(menu).toContain("/quiet");
    expect(menu).not.toContain("Switch to");
    await key("Enter");
    expect(composer().value).toBe("写评测\n/quiet ");
    await key("Enter", { repeat: true }); // the held key that picked must not also send
    expect(bean.chat).not.toHaveBeenCalled();
    expect(root.querySelector(".bean-slash-menu")).toBeNull();
  });
});
