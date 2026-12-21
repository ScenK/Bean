// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import type { Routine, RoutineBrief } from "@bean/core";
import { RoutinesPanel } from "../src/renderer/components/routines/RoutinesPanel.js";
import { DescribePane } from "../src/renderer/components/routines/RoutineBuilder.js";
import { StepsEditor } from "../src/renderer/components/routines/StepsEditor.js";

// Generic, offline fixtures: no real task, file or channel data.
const sprout = (extra: Partial<Routine> = {}): Routine => ({
  name: "report", enabled: false, cron: "0 6 * * *", sinks: { note: true },
  steps: [{ kind: "chat", id: "draft", instruction: "write it" }, { kind: "command", id: "publish", command: "true" }],
  ...extra,
});

let routines: Routine[] = [];
const saves: Routine[] = [];
const stubBean = (): void => {
  const fixed: Record<string, unknown> = {
    routinesList: routines, routinesState: {}, routinesBuilds: [], listSkills: [], listProjects: [],
    getConfig: {}, destinationsList: [], todosList: [], routinesSinkRecipients: {}, handshake: { capabilities: [] },
  };
  // Real keys for the ones a hook spreads (`{ ...window.bean }` drops proxy-only keys).
  const own = { availableClis: async () => ["claude"], availableModels: async () => [] };
  (window as unknown as { bean: unknown }).bean = new Proxy(own, {
    get: (t, key: string) => {
      if (key in t) return t[key as keyof typeof t];
      if (key === "routinesSave") return async (r: Routine) => { saves.push(r); routines = [r]; };
      if (key === "routinesList") return async () => routines;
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
