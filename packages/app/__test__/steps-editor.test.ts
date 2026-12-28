// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { h, render } from "preact";
import { useState } from "preact/hooks";
import { act } from "preact/test-utils";
import type { AvailableModel, RoutineStep, Skill } from "@bean/core";
import { StepsEditor } from "../src/renderer/components/routines/StepsEditor.js";
import { moveStep, removeStep } from "../src/renderer/components/routines/step-ids.js";

const d = (id: string, extra: Partial<RoutineStep> = {}): RoutineStep => ({ kind: "delegate", id, skill: "code", cli: "claude", instruction: id, ...extra } as RoutineStep);

let latest: RoutineStep[] = [];
const mount = (initial: RoutineStep[], models: AvailableModel[] = [], skills: Skill[] = [], note?: (i: number) => string | undefined): HTMLElement => {
  const root = document.createElement("div");
  document.body.append(root);
  latest = initial;
  const Host = () => {
    const [steps, setSteps] = useState(initial);
    return h(StepsEditor, { steps, onSteps: (next) => { latest = next; setSteps(next); }, skills, projects: [{ name: "Bean", path: "/p/bean" }], clis: ["claude", "codex"], models, note });
  };
  act(() => render(h(Host, null), root));
  return root;
};
const stepEls = (root: HTMLElement): HTMLElement[] => [...root.querySelectorAll<HTMLElement>(".bean-routines-step")];
const row = (root: HTMLElement, i: number): HTMLButtonElement => stepEls(root)[i]!.querySelector<HTMLButtonElement>(".bean-routines-step-row")!;
/** Step i's edit panel: expand its row, then Edit (rule 3) — which collapses any other open step. */
const card = (root: HTMLElement, i: number): HTMLElement => {
  const panel = (): HTMLElement | null => stepEls(root)[i]!.querySelector<HTMLElement>(".bean-routines-step-edit");
  if (panel()) return panel()!;
  if (!stepEls(root)[i]!.querySelector(".bean-routines-step-read")) act(() => row(root, i).click());
  act(() => stepEls(root)[i]!.querySelector<HTMLButtonElement>(".bean-routines-step-editlink")!.click());
  return panel()!;
};
const chip = (card: HTMLElement): HTMLButtonElement | undefined =>
  [...card.querySelectorAll<HTMLButtonElement>(".bean-chip-menu-trigger")].find((b) => b.textContent!.includes("↻"));
const open = (card: HTMLElement): HTMLButtonElement[] => {
  act(() => chip(card)!.click());
  return [...card.querySelectorAll<HTMLButtonElement>(".bean-chip-menu-row")];
};
const opened = (root: HTMLElement): HTMLElement[] => [...root.querySelectorAll<HTMLElement>(".bean-routines-step-read, .bean-routines-step-edit")];

afterEach(() => { document.body.innerHTML = ""; localStorage.clear(); });

describe("continue-session chip", () => {
  it("shows on delegate steps with an earlier delegate, lists only delegates, and disables an ineligible one with the validator's wording", () => {
    const root = mount([d("a"), { kind: "chat", id: "c", instruction: "c" }, d("b", { cli: "codex" }), d("e", { project: "/p/bean" }), d("f")]);
    expect(chip(card(root, 0))).toBeUndefined();
    expect(chip(card(root, 1))).toBeUndefined();
    const last = card(root, 4);
    expect(chip(last)!.textContent).toContain("↻ new session");
    expect(chip(last)!.className).toContain("--dashed");

    const rows = open(last);
    expect(rows.map((r) => r.querySelector(".bean-chip-menu-row-title")!.textContent)).toEqual(["✓ new session", "↻ continue step 1", "↻ continue step 3", "↻ continue step 4"]);
    const [, ok, otherCli, otherProject] = rows;
    expect(ok!.disabled).toBe(false);
    expect(ok!.textContent).toContain("code · agent · claude · no project");
    expect(otherCli!.disabled).toBe(true);
    expect(otherCli!.className).toContain("--dimmed");
    expect(otherCli!.textContent).toContain("step 5: step 3 runs on codex, this step on claude — a session only continues on the same coding agent");
    expect(otherProject!.disabled).toBe(true);
    expect(otherProject!.textContent).toContain("code · agent · claude · Bean");
    expect(otherProject!.textContent).toContain("works in a different project");

    act(() => ok!.click());
    expect(latest[4]).toMatchObject({ continues: "a" });
    const cont = card(root, 4);
    expect(chip(cont)!.textContent).toContain("↻ continues step 1");
    expect(cont.textContent).toContain("continues step 1's session");
    // The row badge and the strip segment carry it too.
    expect(stepEls(root)[4]!.querySelector(".bean-routines-step-edge")).toBeNull();
    expect([...root.querySelectorAll(".bean-routines-seg")][4]!.textContent).toBe("5 · Claude ↻1");
    expect(card(root, 0).textContent).toContain("its session continues in step 5");
    expect(stepEls(root)[4]!.querySelector(".bean-routines-step-edge")!.textContent).toBe("↻1");
    // The diagram sits in a closed fold under the list.
    expect(root.querySelector("svg")).toBeNull();
    act(() => [...root.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "▸ Show the diagram")!.click());
    expect(root.querySelector("svg")!.getAttribute("aria-label")).toContain("Shared sessions: steps 1, 5");
  });

  it("flags a dangling target after a delete or reorder, never fixing it", () => {
    const steps = [d("a"), d("b"), d("c", { continues: "b" })];

    const deleted = mount(removeStep(steps, 1));
    const cont = card(deleted, 1);
    expect(chip(cont)!.textContent).toContain("↻ continues step ?");
    expect(cont.querySelector("[role=alert]")!.textContent).toBe('step 2: continues step "b" doesn\'t exist');
    document.body.innerHTML = "";

    const moved = mount(moveStep(steps, 2, 0));
    const first = card(moved, 0);
    expect(chip(first)!.textContent).toContain("↻ continues step 3");
    expect(first.querySelector("[role=alert]")!.textContent).toBe("step 1: continues must point to an earlier step");
    // An unrelated edit keeps the broken field as it is.
    act(() => {
      const t = first.querySelector<HTMLTextAreaElement>("textarea")!;
      t.value = "edited";
      t.dispatchEvent(new Event("input"));
    });
    expect(latest[0]).toMatchObject({ continues: "b", instruction: "edited" });

    // Picking "new session" is the explicit clear.
    const [fresh] = open(card(moved, 0));
    act(() => fresh!.click());
    expect("continues" in latest[0]!).toBe(false);
  });

  it("chat steps pin effort for Bean's own model: declared efforts on a pinned model, Bean's set otherwise", () => {
    const models: AvailableModel[] = [
      { id: "gpt-x", label: "gpt-x", availableOn: ["codex"], effortsByCli: { codex: { efforts: ["low", "high"], defaultEffort: "high" } } },
    ];
    const root = mount([
      { kind: "chat", id: "c", model: "gpt-x", instruction: "summarize" },
      { kind: "chat", id: "b", instruction: "brief" },
    ], models);
    const trigger = (card: HTMLElement, text: string) =>
      [...card.querySelectorAll<HTMLButtonElement>(".bean-chip-menu-trigger")].find((b) => b.textContent!.includes(text))!;
    const effortBtns = (card: HTMLElement) => [...card.querySelectorAll<HTMLButtonElement>(".bean-effort-btn")];

    card(root, 0); act(() => trigger(card(root, 0), "gpt-x").click());
    expect(effortBtns(card(root, 0)).map((b) => b.textContent)).toEqual(["default", "low", "high"]);
    card(root, 0); act(() => effortBtns(card(root, 0))[2]!.click());
    expect(latest[0]).toMatchObject({ kind: "chat", model: "gpt-x", effort: "high" });
    expect(trigger(card(root, 0), "gpt-x").textContent).toContain("gpt-x · high");

    card(root, 1); act(() => trigger(card(root, 1), "Bean picks model").click());
    expect(effortBtns(card(root, 1)).map((b) => b.textContent)).toEqual(["default", "none", "low", "med", "high", "xhigh"]);
    card(root, 1); act(() => effortBtns(card(root, 1))[2]!.click());
    expect(latest[1]).toMatchObject({ kind: "chat", effort: "low" });
    expect("model" in latest[1]!).toBe(false);

    // Back to default drops the key rather than saving effort: undefined.
    card(root, 1); act(() => trigger(card(root, 1), "Bean picks model").click());
    card(root, 1); act(() => effortBtns(card(root, 1))[0]!.click());
    expect("effort" in latest[1]!).toBe(false);
  });
});

describe("read-only and fresh-context toggles (#1388)", () => {
  const toggle = (card: HTMLElement, label: string): HTMLButtonElement =>
    [...card.querySelectorAll<HTMLButtonElement>("button[aria-pressed]")].find((b) => b.textContent === label)!;
  const agentRows = (card: HTMLElement): HTMLButtonElement[] => {
    const agent = card.querySelector<HTMLButtonElement>(".bean-routines-agent-chip")!;
    act(() => agent.click());
    return [...card.querySelectorAll<HTMLButtonElement>(".bean-chip-menu-row")];
  };

  it("read-only pins auto to claude, locks auto/opencode/agy, captions the step and warns on a browser skill", () => {
    const skills = [{ name: "web", description: "", body: "", browser: true }] as unknown as Skill[];
    const root = mount([{ kind: "delegate", id: "v", skill: "web", instruction: "verify" }], [], skills);
    expect(root.querySelector(".bean-routines-step-path")).toBeNull();
    card(root, 0); act(() => toggle(card(root, 0), "read-only").click());
    expect(latest[0]).toMatchObject({ mode: "plan", cli: "claude" });
    const card0 = card(root, 0);
    expect(toggle(card0, "read-only").getAttribute("aria-pressed")).toBe("true");
    expect(card0.querySelector(".bean-routines-step-path")!.textContent).toBe("read-only");
    expect(card0.textContent).toContain("Skill web uses the browser — a read-only step runs without it.");
    const rows = agentRows(card0);
    const by = (t: string) => rows.find((r) => r.querySelector(".bean-chip-menu-row-title")!.textContent!.replace("✓ ", "") === t)!;
    for (const t of ["auto", "opencode", "agy"]) {
      expect(by(t).disabled).toBe(true);
      expect(by(t).textContent).toContain("can't run read-only");
    }
    expect(by("codex").disabled).toBe(false);

    card(root, 0); act(() => toggle(card(root, 0), "read-only").click());
    expect("mode" in latest[0]!).toBe(false);
    expect(latest[0]).toMatchObject({ cli: "claude" });
  });

  it("fresh context clears continues, hides the session chip and shows in the caption", () => {
    const root = mount([d("a"), d("b", { continues: "a" })]);
    card(root, 1); act(() => toggle(card(root, 1), "fresh context").click());
    expect(latest[1]).toMatchObject({ freshContext: true });
    expect("continues" in latest[1]!).toBe(false);
    const card1 = card(root, 1);
    expect(chip(card1)).toBeUndefined();
    expect(card1.querySelector(".bean-routines-step-path")!.textContent).toBe("fresh context");
    card(root, 1); act(() => toggle(card(root, 1), "fresh context").click());
    expect("freshContext" in latest[1]!).toBe(false);
    expect(chip(card(root, 1))!.textContent).toContain("↻ new session");
  });
});

describe("outline (design C)", () => {
  it("rule 2: one step is open at a time — expanding or editing another collapses it, keeping its edits", () => {
    const root = mount([d("a"), d("b"), { kind: "command", id: "c", command: "pnpm test" }]);
    expect(opened(root)).toHaveLength(0);
    expect(root.querySelector("textarea")).toBeNull();
    expect(row(root, 0).getAttribute("aria-expanded")).toBe("false");

    act(() => row(root, 0).click());
    expect(opened(root)).toHaveLength(1);
    expect(stepEls(root)[0]!.querySelector(".bean-routines-step-read")).not.toBeNull();
    expect(row(root, 0).getAttribute("aria-expanded")).toBe("true");

    act(() => row(root, 1).click());
    expect(opened(root)).toHaveLength(1);
    expect(stepEls(root)[0]!.querySelector(".bean-routines-step-read")).toBeNull();
    expect(stepEls(root)[1]!.querySelector(".bean-routines-step-read")).not.toBeNull();

    // An editing step counts as open: editing step 2 closes step 2's read view, expanding step 3 closes the editor.
    const panel = card(root, 1);
    expect(opened(root)).toEqual([panel]);
    expect(panel.querySelectorAll("textarea")).toHaveLength(1);
    act(() => {
      const t = panel.querySelector<HTMLTextAreaElement>("textarea")!;
      t.value = "edited";
      t.dispatchEvent(new Event("input"));
    });
    act(() => row(root, 2).click());
    expect(opened(root)).toHaveLength(1);
    expect(stepEls(root)[2]!.querySelector(".bean-routines-step-code")!.textContent).toBe("pnpm test");
    expect(latest[1]).toMatchObject({ instruction: "edited" });
    expect(row(root, 1).textContent).toContain("edited");

    // Escape is Done: back to the read view, focus on the row.
    const again = card(root, 1);
    act(() => { again.querySelector("textarea")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(stepEls(root)[1]!.querySelector(".bean-routines-step-edit")).toBeNull();
    expect(stepEls(root)[1]!.querySelector(".bean-routines-step-read")).not.toBeNull();
    expect(document.activeElement).toBe(row(root, 1));

    // A strip segment opens its step too, and rings it.
    act(() => root.querySelectorAll<HTMLButtonElement>(".bean-routines-seg")[0]!.click());
    expect(opened(root)).toHaveLength(1);
    expect(stepEls(root)[0]!.querySelector(".bean-routines-step-read")).not.toBeNull();
    expect(root.querySelectorAll(".bean-routines-seg")[0]!.className).toContain("--open");
  });

  it("a shorter step list (a redraft) leaves nothing open rather than a stale index; the field is bare, not .bean-input", () => {
    const root = document.createElement("div");
    document.body.append(root);
    const props = { onSteps: () => {}, skills: [], projects: [], clis: ["claude" as const], models: [] };
    act(() => render(h(StepsEditor, { ...props, steps: [d("a"), d("b"), d("c")] }), root));
    act(() => root.querySelectorAll<HTMLButtonElement>(".bean-routines-step-row")[2]!.click());
    act(() => root.querySelector<HTMLButtonElement>(".bean-routines-step-editlink")!.click());
    expect(root.querySelector("textarea")!.classList.contains("bean-input")).toBe(false);
    expect(root.querySelector(".bean-routines-strip-note")!.textContent).toBe("editing step 3");
    act(() => render(h(StepsEditor, { ...props, steps: [d("x")] }), root));
    expect(opened(root)).toHaveLength(0);
    expect(root.querySelector(".bean-routines-strip-note")).toBeNull();
  });

  it("rule 8: a collapsed step still shows its first alert, and its strip segment is flagged", () => {
    const skills = [{ name: "code", description: "", body: "" }] as unknown as Skill[];
    const root = mount(
      [d("a"), d("b", { skill: "gone" }), d("c"), { kind: "chat", id: "e", instruction: "report" }],
      [], skills, (i) => (i === 2 ? "Which repo should it fix?" : undefined),
    );
    expect(opened(root)).toHaveLength(0);
    const alertOf = (i: number) => stepEls(root)[i]!.querySelector(".bean-routines-step-alert");
    expect(alertOf(0)).toBeNull();
    expect(alertOf(1)!.textContent).toBe("⚠ skill · gone — not found");
    expect(alertOf(2)!.textContent).toBe("⚠ Which repo should it fix?");
    expect(alertOf(3)).toBeNull();
    // The alert replaces the instruction snippet.
    expect(row(root, 2).textContent).not.toContain("c▸");
    const segs = [...root.querySelectorAll(".bean-routines-seg")];
    expect(segs.map((s) => s.classList.contains("bean-routines-seg--problem"))).toEqual([false, true, true, false]);
    // Opened, the full alerts read as today.
    act(() => row(root, 1).click());
    expect(stepEls(root)[1]!.textContent).toContain("Runs on its instruction alone. Pick No skill to remove the link.");
    act(() => row(root, 2).click());
    expect(stepEls(root)[2]!.querySelector(".bean-routines-step-missing")!.textContent).toBe("Which repo should it fix?");
  });

  it("Edit focuses the text in the commit that shows the panel, not a frame later", async () => {
    const root = mount([d("a"), d("b")]);
    act(() => row(root, 1).click());
    // No act(): it flushes passive effects, which would hide a late focus.
    stepEls(root)[1]!.querySelector<HTMLButtonElement>(".bean-routines-step-editlink")!.click();
    await Promise.resolve();
    const text = stepEls(root)[1]!.querySelector(".bean-routines-step-edit textarea");
    expect(text).not.toBeNull();
    expect(document.activeElement).toBe(text);
  });

  it("Full shows every step read-only and is remembered; past 8 steps the strip is dots", () => {
    const many = Array.from({ length: 9 }, (_, k) => d(`s${k}`));
    const root = mount(many);
    expect(root.querySelectorAll(".bean-routines-seg--dot")).toHaveLength(9);
    expect(root.querySelector(".bean-routines-seg--dot")!.getAttribute("aria-label")).toBe("1 · Claude");
    const view = (name: string) => [...root.querySelectorAll<HTMLButtonElement>(".bean-routines-view button")].find((b) => b.textContent === name)!;
    expect(view("Outline").getAttribute("aria-pressed")).toBe("true");
    act(() => view("Full").click());
    expect(view("Full").getAttribute("aria-pressed")).toBe("true");
    expect(root.querySelectorAll(".bean-routines-step-read")).toHaveLength(9);
    expect(localStorage.getItem("bean.routines.stepView")).toBe("true");
    // Edit still opens one panel at a time.
    card(root, 3);
    card(root, 5);
    expect(root.querySelectorAll(".bean-routines-step-edit")).toHaveLength(1);
    expect(root.querySelectorAll(".bean-routines-step-read")).toHaveLength(8);
    document.body.innerHTML = "";
    expect(mount(many.slice(0, 8)).querySelectorAll(".bean-routines-seg--dot")).toHaveLength(0);
  });
});
