// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import type { Routine, RoutineBrief } from "@bean/core";
import { RoutinesPanel } from "../src/renderer/components/routines/RoutinesPanel.js";
import { HandoffsEditor } from "../src/renderer/components/routines/Coordination.js";
import { DescribePane } from "../src/renderer/components/routines/RoutineBuilder.js";
import { StepsEditor } from "../src/renderer/components/routines/StepsEditor.js";

// Generic, offline fixtures: no real task, file or channel data.
const sprout = (extra: Partial<Routine> = {}): Routine => ({
  name: "report", enabled: false, cron: "0 6 * * *", sinks: { note: true },
  steps: [{ kind: "chat", id: "draft", instruction: "write it" }, { kind: "command", id: "publish", command: "true" }],
  ...extra,
});

let routines: Routine[] = [];
let states: Record<string, object> = {};
let core: { status: object; handshake: object } = { status: { kind: "local" }, handshake: { capabilities: [] } };
const saves: Routine[] = [];
let pushStatus: ((s: object) => void) | undefined;
const stubBean = (): void => {
  const fixed: Record<string, unknown> = {
    routinesList: routines, routinesState: states, routinesBuilds: [], listSkills: [], listProjects: [],
    getConfig: {}, destinationsList: [], todosList: [], routinesSinkRecipients: {}, handshake: core.handshake, coreStatus: core.status,
  };
  // Real keys for the ones a hook spreads (`{ ...window.bean }` drops proxy-only keys).
  const own = { availableClis: async () => ["claude"], availableModels: async () => [] };
  (window as unknown as { bean: unknown }).bean = new Proxy(own, {
    get: (t, key: string) => {
      if (key in t) return t[key as keyof typeof t];
      if (key === "routinesSave") return async (r: Routine) => { saves.push(r); routines = routines.some((x) => x.name === r.name) ? routines.map((x) => (x.name === r.name ? r : x)) : [r]; };
      if (key === "routinesList") return async () => routines;
      if (key === "onCoreStatus") return (fn: (s: object) => void) => { pushStatus = fn; };
      if (key.startsWith("on")) return () => () => {};
      return async () => fixed[key];
    },
  });
};

(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class { observe(): void {} disconnect(): void {} };

const flush = async (): Promise<void> => { for (let i = 0; i < 5; i++) await act(async () => { await Promise.resolve(); }); };
const mountPanel = async (): Promise<HTMLElement> => {
  stubBean();
  const root = document.createElement("div");
  document.body.append(root);
  act(() => render(h(RoutinesPanel, null), root));
  await flush();
  return root;
};
const openRow = async (root: HTMLElement, name: string): Promise<void> => {
  const row = [...root.querySelectorAll<HTMLElement>(".bean-routines-row")].find((r) => r.textContent!.includes(name))!;
  act(() => row.click());
  await flush();
  // The report controls live in the Report edit panel (Recipe tab): open it.
  act(() => root.querySelector<HTMLButtonElement>('[data-recipe-edit="report"]')?.click());
  await flush();
};
const report = (root: HTMLElement): HTMLSelectElement | null => root.querySelector<HTMLSelectElement>('select[aria-label="What each run reports"]');
const pick = (sel: HTMLSelectElement, value: string): void => act(() => { sel.value = value; sel.dispatchEvent(new Event("change")); });
const save = async (root: HTMLElement): Promise<void> => {
  const btn = [...root.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Save sprout")!;
  await act(async () => { btn.click(); });
  await flush();
};

afterEach(() => { document.body.innerHTML = ""; saves.length = 0; });

describe("manual editor: run report", () => {
  it("sets final-step output, keeps the chat brief separate, and survives save + reopen; Off omits the field", async () => {
    routines = [sprout({ sinks: { note: true, chatops: [{ transport: "discord", channel: "1" }] } })];
    let root = await mountPanel();
    await openRow(root, "report");
    expect(report(root)!.value).toBe("digest");
    pick(report(root)!, "final");
    expect(root.querySelector(".bean-routines-final-step")!.textContent).toContain("per task, the last step or group that ran supplies the report");
    const brief = root.querySelector<HTMLInputElement>(".bean-routines-chat-brief input")!;
    expect(brief.checked).toBe(true);
    await save(root);
    expect(saves.at(-1)).toMatchObject({ finalStepDigest: true });
    expect(saves.at(-1)!.sinks.chatopsVerbatim).toBeUndefined();

    act(() => render(null, root)); root.remove();
    root = await mountPanel();
    await openRow(root, "report");
    expect(report(root)!.value).toBe("final");
    pick(report(root)!, "digest");
    await save(root);
    expect("finalStepDigest" in saves.at(-1)!).toBe(false);
  });

  it("leaves a legacy sprout without the field when saved with an unrelated edit", async () => {
    routines = [sprout()];
    const root = await mountPanel();
    await openRow(root, "report");
    expect(report(root)!.value).toBe("digest");
    // A clean draft has no save bar; an unrelated edit brings Save sprout back.
    const desc = root.querySelector<HTMLTextAreaElement>(".bean-routines-desc-text")!;
    act(() => { desc.value = "an unrelated edit"; desc.dispatchEvent(new Event("input")); });
    await save(root);
    expect("finalStepDigest" in saves.at(-1)!).toBe(false);
  });

  it("offers no report choice on a notify-only watch", async () => {
    routines = [{ name: "feed", enabled: false, watch: { kind: "feed", url: "https://example.invalid/feed.xml" }, sinks: { note: true }, steps: [] }];
    const root = await mountPanel();
    await openRow(root, "feed");
    const editor = [...root.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Open in editor");
    if (editor) { act(() => editor.click()); await flush(); }
    act(() => root.querySelector<HTMLButtonElement>('[data-recipe-edit="report"]')?.click());
    await flush();
    expect(root.querySelector(".bean-routines-sink-heading")).not.toBeNull();
    expect(report(root)).toBeNull();
  });
});

describe("manual editor: when a run succeeds (#1781)", () => {
  const asks = (root: HTMLElement): HTMLSelectElement | null => root.querySelector<HTMLSelectElement>('select[aria-label="When a run succeeds"]');
  const target = (root: HTMLElement): HTMLSelectElement | null => root.querySelector<HTMLSelectElement>('select[aria-label="Changes go to"]');
  const reopen = async (root: HTMLElement): Promise<HTMLElement> => {
    act(() => render(null, root)); root.remove();
    const next = await mountPanel();
    await openRow(next, "report");
    return next;
  };

  it("saves each choice, offers only sprouts that take tasks, and clears with null", async () => {
    routines = [sprout(), sprout({ name: "dev", todoDriven: true }), sprout({ name: "plain" })];
    let root = await mountPanel();
    await openRow(root, "report");
    expect(asks(root)!.value).toBe("");
    expect(root.textContent).toContain("A failed or stopped run always shows as Stuck.");
    pick(asks(root)!, "accept");
    expect([...target(root)!.options].map((o) => o.value)).toEqual(["", "dev"]);
    pick(target(root)!, "dev");
    await save(root);
    expect(saves.at(-1)!.asks).toEqual({ for: "accept", sendTo: "dev" });

    root = await reopen(root);
    expect([asks(root)!.value, target(root)!.value]).toEqual(["accept", "dev"]);
    pick(asks(root)!, "read");
    expect(target(root)).toBeNull();
    const latest = [...root.querySelectorAll("label")].find((l) => l.textContent!.includes("Only keep the latest one unread"))!.querySelector("input")!;
    act(() => { latest.click(); });
    await save(root);
    expect(saves.at(-1)!.asks).toEqual({ for: "read", series: true });

    root = await reopen(root);
    pick(asks(root)!, "pass");
    expect(root.textContent).toContain("it shows as Stuck after 2 days");
    pick(asks(root)!, "");
    await save(root);
    expect(saves.at(-1)!.asks).toBeNull();
  });

  it("a broken value says so and any choice replaces it", async () => {
    routines = [sprout({ asks: { for: "maybe" } } as unknown as Partial<Routine>)];
    const root = await mountPanel();
    await openRow(root, "report");
    expect(asks(root)!.selectedOptions[0]!.textContent).toMatch(/Needs fixing/);
    pick(asks(root)!, "");
    await save(root);
    expect(saves.at(-1)!.asks).toBeNull();
  });

  it("isn't offered on a watch with no steps", async () => {
    routines = [{ name: "report", enabled: false, watch: { kind: "feed", url: "https://example.invalid/feed.xml" }, sinks: { note: true }, steps: [] }];
    const root = await mountPanel();
    await openRow(root, "report");
    expect(root.querySelector(".bean-routines-sink-heading")).not.toBeNull();
    expect(asks(root)).toBeNull();
  });
});

describe("Builder brief: run report", () => {
  const brief = (extra: Partial<RoutineBrief> = {}): RoutineBrief => ({
    name: "report", trigger: "schedule", cron: "0 6 * * *", steps: [{ kind: "chat", instruction: "write it" }], sinks: { note: true }, missing: [], ...extra,
  });
  const mount = (initial: RoutineBrief, opened: Routine[]): HTMLElement => {
    stubBean();
    const root = document.createElement("div");
    document.body.append(root);
    act(() => render(h(DescribePane, {
      initial, taken: [], skills: [], projects: [], clis: ["claude"], models: [],
      onCancel: () => {}, onBlank: () => {}, onBuild: async () => {}, onDrafting: () => {}, onOpenEditor: (r: Routine) => opened.push(r),
    }), root));
    return root;
  };
  const seg = (root: HTMLElement, label: string): HTMLButtonElement =>
    [...root.querySelectorAll<HTMLButtonElement>('[aria-label="What each run reports"] button')].find((b) => b.textContent!.includes(label))!;
  const openEditor = (root: HTMLElement): void =>
    act(() => [...root.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Open in editor")!.click());

  it("sets and clears final-step output and hands it to the editor", () => {
    const opened: Routine[] = [];
    const root = mount(brief(), opened);
    expect(seg(root, "digest").getAttribute("aria-pressed")).toBe("true");
    act(() => seg(root, "final step").click());
    expect(seg(root, "final step").getAttribute("aria-pressed")).toBe("true");
    openEditor(root);
    expect(opened.at(-1)).toMatchObject({ finalStepDigest: true });
    act(() => seg(root, "digest").click());
    openEditor(root);
    expect("finalStepDigest" in opened.at(-1)!).toBe(false);
  });

  it("hands a carried `asks` to the editor", () => {
    const opened: Routine[] = [];
    openEditor(mount(brief({ asks: { for: "accept", sendTo: "dev" } }), opened));
    expect(opened.at(-1)!.asks).toEqual({ for: "accept", sendTo: "dev" });
  });

  it("reopens a brief that carries it as selected", () => {
    const root = mount(brief({ finalStepDigest: true }), []);
    expect(seg(root, "final step").getAttribute("aria-pressed")).toBe("true");
  });

  it("offers no report choice on a notify-only watch", () => {
    const root = mount(brief({ trigger: "watch", source: "https://example.invalid/feed.xml", sourceKind: "feed", notifyOnly: true, steps: [] }), []);
    expect(root.querySelector('[aria-label="What each run reports"]')).toBeNull();
  });
});

describe("command step help", () => {
  it("names the inputs, when each exists, and a quoted-path example — never live data", () => {
    const root = document.createElement("div");
    document.body.append(root);
    act(() => render(h(StepsEditor, {
      steps: [{ kind: "chat", id: "a", instruction: "a" }, { kind: "command", id: "b", command: "true" }],
      onSteps: () => {}, skills: [], projects: [], clis: ["claude"], models: [],
    }), root));
    // Only the command step's edit panel offers it: open step 2, then Edit.
    expect(root.querySelectorAll(".bean-routines-command-help")).toHaveLength(0);
    act(() => root.querySelectorAll<HTMLButtonElement>(".bean-routines-step-row")[1]!.click());
    act(() => root.querySelector<HTMLButtonElement>(".bean-routines-step-editlink")!.click());
    const help = root.querySelectorAll(".bean-routines-command-help");
    expect(help).toHaveLength(1);
    const text = help[0]!.textContent!;
    for (const v of ["$BEAN_TODO_ID", "$BEAN_TODO_TEXT", "$BEAN_PRIOR_OUTPUT_FILE"]) expect(text).toContain(v);
    expect(text).toContain("only when the run works a queued task");
    expect(text).toContain("deleted when the command ends");
    expect(text).toContain('python3 publish.py "$BEAN_PRIOR_OUTPUT_FILE"');
  });
});

describe("Then start another sprout (#1669)", () => {
  const select = (root: HTMLElement, label: string): HTMLSelectElement => root.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)!;
  const press = async (root: HTMLElement, text: string): Promise<void> => {
    await act(async () => { [...root.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === text)!.click(); });
    await flush();
  };
  const routed = (): Routine => sprout({ steps: [
    { kind: "chat", id: "pick", skill: "triage", instruction: "choose", route: { paths: [{ when: "ship", goto: "publish" }, { when: "stop", goto: "end" }] } },
    { kind: "command", id: "publish", command: "true" },
  ] });

  it("wires a handoff on a step's choice, by step label, and saves it", async () => {
    routines = [routed(), sprout({ name: "next", enabled: true })];
    const root = await mountPanel();
    await openRow(root, "report");
    await press(root, "+ Then start another sprout…");
    pick(select(root, "Handoff 1 sprout"), "next");
    expect([...select(root, "Handoff 1 condition").options].map((o) => o.textContent)).toEqual(["it finishes ok", "step 1 · triage chooses ship", "step 1 · triage chooses stop"]);
    pick(select(root, "Handoff 1 condition"), "0");
    expect(root.querySelector(".bean-routines-handoffs")!.textContent).toContain("Starts right after this one.");
    await save(root);
    expect(saves[0]!.then).toEqual([{ id: "then-1", target: "next", action: "start", on: { route: "ship", stepId: "pick" } }]);
    // One digest line, whatever it hands off to.
    expect(root.querySelectorAll(".bean-routines-digest-line")).toHaveLength(1);
  });

  it("queues a task on a sprout that takes them, with when it runs and an optional dedupe key (#1672)", async () => {
    routines = [sprout(), sprout({ name: "next", enabled: true }), sprout({ name: "inbox", enabled: true, cron: undefined, triggered: true, todoDriven: true })];
    const root = await mountPanel();
    await openRow(root, "report");
    await press(root, "+ Then queue in…");
    expect([...select(root, "Handoff 1 sprout").options].map((o) => o.value)).toEqual(["", "inbox"]);
    pick(select(root, "Handoff 1 sprout"), "inbox");
    const type = (label: string, value: string): void => act(() => {
      const el = root.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
      el.value = value;
      el.dispatchEvent(new Event("input"));
    });
    type("Handoff 1 task", "Triage it");
    type("Handoff 1 dedupe key", "x");
    type("Handoff 1 dedupe key", "");
    expect(root.querySelector(".bean-routines-handoffs")!.textContent).toContain("Queues in inbox — runs when queued.");
    await save(root);
    expect(saves[0]!.then).toEqual([{ id: "then-1", target: "inbox", action: "queue", task: "Triage it" }]);
  });

  it("an off target says so and can be switched to After another sprout", async () => {
    routines = [sprout({ then: [{ id: "t", target: "next", action: "start" }] }), sprout({ name: "next" })];
    const root = await mountPanel();
    await openRow(root, "report");
    expect(root.querySelector(".bean-routines-handoffs")!.textContent).toContain("Off — won't start from other sprouts · Switch to After another sprout");
    window.confirm = () => true;
    await press(root, "Switch to After another sprout");
    expect(saves[0]).toMatchObject({ name: "next", triggered: true, enabled: true });
    expect(saves[0]!.cron).toBeUndefined();
    expect(root.querySelector(".bean-routines-handoffs")!.textContent).toContain("Starts right after this one.");
  });

  it("fixing a target that was changed elsewhere saves nothing and says so", async () => {
    routines = [sprout({ then: [{ id: "t", target: "next", action: "start" }] }), sprout({ name: "next" })];
    const root = await mountPanel();
    await openRow(root, "report");
    window.confirm = () => true;
    routines = [routines[0]!, sprout({ name: "next", description: "edited in chat" })];
    await press(root, "Switch to After another sprout");
    expect(saves).toEqual([]);
    expect(root.textContent).toContain('"next" was changed elsewhere, so nothing was saved');
  });

  it("Choose a sprout… saves the unstarted one, then drafts the handoff in the source's Report", async () => {
    routines = [sprout({ enabled: true }), sprout({ name: "next", cron: undefined, triggered: true, enabled: true })];
    const root = await mountPanel();
    act(() => [...root.querySelectorAll<HTMLElement>(".bean-routines-row")].find((r) => r.textContent!.startsWith("next"))!.click());
    await flush();
    const desc = root.querySelector<HTMLTextAreaElement>(".bean-routines-desc-text")!;
    act(() => { desc.value = "edited"; desc.dispatchEvent(new Event("input")); });
    act(() => root.querySelector<HTMLButtonElement>(".bean-routines-hold .bean-chip-menu-trigger")!.click());
    await press(root, "report");
    expect(saves.map((r) => [r.name, r.description])).toEqual([["next", "edited"]]);
    expect(root.querySelector(".bean-routines-name-text")!.textContent).toBe("report");
    expect(select(root, "Handoff 1 sprout").value).toBe("next");
    expect(root.textContent).toContain("Unsaved changes");
  });

  it("a new sprout can't take an existing name, whatever its case: not from Choose a sprout…, not from Save", async () => {
    routines = [sprout()];
    const root = await mountPanel();
    // Added elsewhere since the panel loaded.
    routines = [...routines, sprout({ name: "next", description: "keep me" })];
    await press(root, "Blank");
    const name = root.querySelector<HTMLInputElement>('[aria-label="Sprout name"]')!;
    act(() => { name.value = "Next"; name.dispatchEvent(new Event("input")); });
    act(() => root.querySelector<HTMLButtonElement>('[data-recipe-edit="when"]')!.click());
    await press(root, "After another sprout");
    act(() => root.querySelector<HTMLButtonElement>(".bean-routines-hold .bean-chip-menu-trigger")!.click());
    await press(root, "report");
    expect(root.textContent).toContain('a sprout named "next" already exists');
    expect(root.querySelector<HTMLInputElement>('[aria-label="Sprout name"]')!.value).toBe("Next");
    await save(root);
    expect(saves).toEqual([]);
  });

  it("a notify-only watch offers no handoff", async () => {
    routines = [sprout({ cron: undefined, enabled: true, steps: [], watch: { kind: "feed", url: "https://example.invalid/feed.xml" } })];
    const root = await mountPanel();
    await openRow(root, "report");
    expect(root.textContent).not.toContain("Then start another sprout");
  });
});

describe("Then check a watch, read truthfully (#1741)", () => {
  const press = async (root: HTMLElement, text: string): Promise<void> => {
    await act(async () => { [...root.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === text)!.click(); });
    await flush();
  };
  const click = async (root: HTMLElement, name: string): Promise<void> => {
    act(() => [...root.querySelectorAll<HTMLElement>(".bean-routines-row")].find((r) => r.querySelector(".bean-skills-row-name")!.textContent === name)!.click());
    await flush();
  };
  const describeIt = (root: HTMLElement): void => act(() => {
    const desc = root.querySelector<HTMLTextAreaElement>(".bean-routines-desc-text")!;
    desc.value = "edited"; desc.dispatchEvent(new Event("input"));
  });
  const title = (root: HTMLElement): string | undefined => root.querySelector(".bean-routines-name-text")?.textContent ?? undefined;
  const watch = (extra: Partial<Routine> = {}): Routine => sprout({ name: "feed", cron: undefined, enabled: true, todoDriven: true, watch: { kind: "feed", url: "https://example.invalid/feed.xml" }, ...extra });
  const checks = (extra: Partial<Routine> = {}): Routine => sprout({ enabled: true, then: [{ id: "c", target: "feed", action: "check" }], ...extra });
  const attach = async (handshake: object): Promise<void> => {
    core = { status: { kind: "remote", host: "me@box", state: "attached" }, handshake: { contract: 10, core: "1.0.0", platform: "linux", capabilities: [], ...handshake } };
    act(() => pushStatus?.({ kind: "remote", host: "me@box", state: "reconnecting" }));
    await flush();
  };
  afterEach(() => {
    core = { status: { kind: "local" }, handshake: { capabilities: [] } };
    states = {};
    act(() => pushStatus?.({ kind: "local" }));
    for (const el of [...document.body.children]) act(() => render(null, el));
  });

  it("the report says it checks the watch and warns before its first check; the watch says who checks it, reading and editing", async () => {
    routines = [checks(), watch()];
    states = { feed: { history: [], running: false, runningCount: 0, seeded: false } };
    const root = await mountPanel();
    await click(root, "report");
    expect(root.querySelector(".bean-routines-handoff-line")!.textContent).toBe("When it finishes ok, checks feed · Its first check only notes what's already there — nothing counts as new.");
    await click(root, "feed");
    const when = (): string => root.querySelector(".bean-routines-when")!.textContent!;
    expect(when()).toContain("Also checked after report");
    act(() => root.querySelector<HTMLButtonElement>('[data-recipe-edit="when"]')!.click());
    await flush();
    expect(when()).toContain("Also checked after report");
  });

  it("Open it and the rail ask before dropping unsaved edits; a never-enabled watch lands on its review card", async () => {
    routines = [checks(), watch({ enabled: false }), sprout({ name: "other" })];
    states = { feed: { history: [], running: false, runningCount: 0, seeded: false } };
    const root = await mountPanel();
    await openRow(root, "report");
    describeIt(root);
    const asked: string[] = [];
    let yes = false;
    window.confirm = (m) => { asked.push(m!); return yes; };
    await press(root, "Open it");
    await click(root, "other");
    await click(root, "report"); // the open one: nothing to ask
    expect(asked.map((m) => m.split("\n")[0])).toEqual(['Open "feed"?', 'Open "other"?']);
    expect(title(root)).toBe("report");
    expect(root.querySelector<HTMLTextAreaElement>(".bean-routines-desc-text")!.value).toBe("edited");
    yes = true;
    await press(root, "Open it");
    expect(asked).toHaveLength(3);
    expect([...root.querySelectorAll("button")].some((b) => b.textContent === "Open in editor")).toBe(true);
    await click(root, "other"); // nothing unsaved any more
    expect(asked).toHaveLength(3);
    expect(title(root)).toBe("other");
  });

  it("authors a check from the watches there are, keeping a target that lost its watch (#1742)", async () => {
    routines = [sprout(), sprout({ name: "next", enabled: true }), watch(), watch({ name: "old" })];
    states = { old: { history: [], running: false, runningCount: 0, ended: { archived: true, text: "Done" } } };
    const root = await mountPanel();
    await openRow(root, "report");
    await press(root, "+ Then check a watch…");
    const target = (i = 1): HTMLSelectElement => root.querySelector<HTMLSelectElement>(`select[aria-label="Handoff ${i} sprout"]`)!;
    expect([...target().options].map((o) => o.value)).toEqual(["", "feed"]);
    expect(target().hasAttribute("aria-describedby")).toBe(false);
    pick(target(), "feed");
    expect(document.getElementById(target().getAttribute("aria-describedby")!)!.textContent).toBe("Checks feed right after this one.");
    await save(root);
    expect(saves[0]!.then).toEqual([{ id: "then-1", target: "feed", action: "check" }]);

    for (const el of [...document.body.children]) act(() => render(null, el));
    routines = [sprout({ then: [{ id: "c", target: "next", action: "check" }] }), sprout({ name: "next", enabled: true })];
    const stale = await mountPanel();
    await openRow(stale, "report");
    const kept = stale.querySelector<HTMLSelectElement>('select[aria-label="Handoff 1 sprout"]')!;
    expect([kept.value, ...[...kept.options].map((o) => o.value)]).toEqual(["next", "", "next"]);
    expect(stale.querySelector('[aria-label="Open next"]')!.textContent).toBe("Open it");
    expect(stale.textContent).not.toContain("Then check a watch…"); // no watch left to pick
  });

  it("turns a start the watch can't take into a check, in the draft only, with the cursor on its target (#1742)", async () => {
    const edge = { id: "keep", target: "feed", action: "start" as const, on: { route: "ship", stepId: "draft" }, includeQuiet: true };
    const steps: Routine["steps"] = [{ kind: "chat", id: "draft", instruction: "x", route: { paths: [{ when: "ship", goto: "end" }] } }];
    const root = document.createElement("div");
    document.body.append(root);
    let draft = sprout({ steps, then: [{ id: "s", target: "next", action: "start" }, edge] });
    const fixed: string[] = [];
    const all = [sprout({ name: "next", enabled: true }), watch({ steps: [], todoDriven: undefined })];
    const show = (): void => render(h(HandoffsEditor, {
      draft, setDraft: (r: Routine) => { draft = r; show(); }, selected: "report", routines: [draft, ...all], states: {}, board: "yes", handoffCheck: "yes",
      zone: { timeZone: undefined, label: "local time", unknown: false, differs: false }, notifyOnly: false, canSave: false, fixTarget: (n: string) => fixed.push(n), openTarget: () => {},
    }), root);
    act(show);
    const button = root.querySelector<HTMLButtonElement>(`[aria-label="Check feed's watch instead"]`)!;
    expect([button.textContent, button.disabled]).toEqual(["Check its watch instead", false]);
    button.focus();
    act(() => button.click());
    expect(draft.then).toEqual([{ id: "s", target: "next", action: "start" }, { ...edge, action: "check" }]);
    expect(fixed).toEqual([]);
    expect(document.activeElement!.getAttribute("aria-label")).toBe("Handoff 2 sprout");
    expect((document.activeElement as HTMLSelectElement).value).toBe("feed");
    expect(root.textContent).not.toContain("Check its watch instead");
  });

  it("a notify-only source with handoffs says they never happen, and only lets them go (#1742)", async () => {
    routines = [watch({ name: "report", steps: [], todoDriven: undefined, then: [{ id: "c", target: "feed", action: "check" }] }), watch()];
    const root = await mountPanel();
    await openRow(root, "report");
    const handoffs = root.querySelector<HTMLElement>(".bean-routines-handoffs")!;
    expect(handoffs.textContent).toContain("It has no steps, so it never hands off");
    expect(handoffs.textContent).not.toContain("right after this one");
    expect(handoffs.textContent).not.toContain("+ Then");
    act(() => handoffs.querySelector<HTMLButtonElement>('[aria-label="Remove handoff 1"]')!.click());
    expect(handoffs.textContent).not.toContain("never hands off");
  });

  it("until the core says what it runs, a check can only be removed, with no claim about the core", () => {
    const root = document.createElement("div");
    document.body.append(root);
    const drafts: Routine[] = [];
    const draft = checks({ then: [{ id: "s", target: "other", action: "start" }, { id: "c", target: "feed", action: "check" }] });
    act(() => render(h(HandoffsEditor, {
      draft, setDraft: (r: Routine) => drafts.push(r), selected: "report", routines: [draft, watch()], states: {}, board: "unknown", handoffCheck: "unknown",
      zone: { timeZone: undefined, label: "local time", unknown: false, differs: false }, notifyOnly: false, canSave: true, fixTarget: () => {}, openTarget: () => {},
    }), root));
    expect(root.textContent).toBe("When it finishes ok, starts otherWhen it finishes ok, checks feed ×");
    expect(root.querySelector("select")).toBeNull();
    act(() => root.querySelector<HTMLButtonElement>('[aria-label="Remove the check of feed"]')!.click());
    expect(drafts[0]!.then).toEqual([{ id: "s", target: "other", action: "start" }]);
  });

  it("a core that refuses checks: the row only goes away, and switching off sends the saved copy", async () => {
    await attach({ ops: ["boardList", "routinesSave"] });
    routines = [checks(), watch()];
    const root = await mountPanel();
    act(() => pushStatus!(core.status));
    await flush();
    await openRow(root, "report");
    const handoffs = (): HTMLElement => root.querySelector(".bean-routines-handoffs")!;
    expect(handoffs().textContent).toContain("When it finishes ok, checks feed");
    expect(handoffs().textContent).toContain("This core can't check other sprouts, so this sprout won't run by itself.");
    expect(handoffs().querySelector("select")).toBeNull();
    expect(handoffs().textContent).not.toContain("Then check a watch…");
    describeIt(root);
    await act(async () => { root.querySelector<HTMLButtonElement>('.bean-routines-status-switch [role="switch"]')!.click(); });
    await flush();
    expect(saves).toEqual([{ ...checks(), enabled: false }]);
    act(() => handoffs().querySelector<HTMLButtonElement>('[aria-label="Remove handoff 1"]')!.click());
    expect(handoffs().textContent).not.toContain("can't check");
    await save(root);
    expect(saves.at(-1)!.then).toBeUndefined();
    await click(root, "feed");
    expect(root.querySelector(".bean-routines-when")!.textContent).not.toContain("Also checked after");
  });
});
