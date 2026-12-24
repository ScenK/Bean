// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import type { Routine, TodoItem } from "@bean/core";
import { RoutinesPanel } from "../src/renderer/components/routines/RoutinesPanel.js";

// The Queue tab (ticket 4). Generic, offline fixtures only.

const sprout: Routine = { name: "backlog", enabled: false, cron: "0 8 * * *", todoDriven: true, sinks: { note: true }, steps: [{ kind: "chat", id: "a", instruction: "do it" }] };
const todo = (id: string, status: TodoItem["status"], order: number, extra: Partial<TodoItem> = {}): TodoItem =>
  ({ id, routine: "backlog", text: `task ${id}`, status, createdAt: "2026-12-01T00:00:00.000Z", order, ...extra });
let todos: TodoItem[] = [];
const edits: [string, string][] = [];
const stubBean = (): void => {
  const fixed: Record<string, unknown> = {
    routinesState: {}, routinesBuilds: [], listSkills: [], listProjects: [], getConfig: {}, destinationsList: [],
    routinesSinkRecipients: {}, handshake: { capabilities: [] }, routinesList: [sprout],
  };
  const own = { availableClis: async () => ["claude"], availableModels: async () => [] };
  (window as unknown as { bean: unknown }).bean = new Proxy(own, {
    get: (t, key: string) => {
      if (key in t) return t[key as keyof typeof t];
      if (key === "todosList") return async () => todos;
      if (key === "todosEdit") return async (id: string, text: string) => { edits.push([id, text]); todos = todos.map((x) => (x.id === id ? { ...x, text } : x)); };
      if (key.startsWith("on")) return () => () => {};
      return async () => fixed[key];
    },
  });
};
(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class { observe(): void {} disconnect(): void {} };
const flush = async (): Promise<void> => { for (let i = 0; i < 6; i++) await act(async () => { await Promise.resolve(); }); };
const mountQueue = async (): Promise<HTMLElement> => {
  stubBean();
  const root = document.createElement("div");
  document.body.append(root);
  act(() => render(h(RoutinesPanel, null), root));
  await flush();
  act(() => root.querySelector<HTMLElement>(".bean-routines-row")!.click());
  await flush();
  act(() => [...root.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((t) => t.textContent!.startsWith("Queue"))!.click());
  await flush();
  return root;
};
const group = (root: HTMLElement, label: string): HTMLElement | undefined =>
  [...root.querySelectorAll<HTMLElement>(".bean-routines-queue-group")].find((g) => g.querySelector(".bean-field-label")?.textContent === label);
const texts = (el: Element | undefined | null): string[] => [...(el?.querySelectorAll(".bean-routines-todo-text") ?? [])].map((t) => t.textContent!);
afterEach(() => { for (const r of [...document.body.children]) act(() => render(null, r)); document.body.innerHTML = ""; edits.length = 0; });

describe("Queue tab", () => {
  it("failed todos float into NEEDS YOU with their reason, Retry and Dismiss; pending stay in UP NEXT in order", async () => {
    todos = [todo("p2", "pending", 2), todo("f1", "failed", 1, { resultSummary: "step 2 failed: merge conflict" }), todo("p1", "pending", 1), todo("r1", "running", 0)];
    const root = await mountQueue();
    const needs = group(root, "NEEDS YOU")!;
    expect(texts(needs)).toEqual(["task f1"]);
    expect(needs.querySelector(".bean-routines-todo-why")!.textContent).toBe("step 2 failed: merge conflict");
    expect([...needs.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Retry", "Dismiss"]);
    expect(texts(group(root, "RUNNING"))).toEqual(["task r1"]);
    expect(texts(group(root, "UP NEXT"))).toEqual(["task p2", "task p1"]); // todosList order, as the core sends it
  });

  it("a todo another sprout queued says which one (#1672)", async () => {
    todos = [todo("p1", "pending", 1, { source: "triage" }), todo("p2", "pending", 2)];
    const root = await mountQueue();
    expect([...root.querySelectorAll(".bean-routines-todo--pending")].map((el) => el.querySelector(".bean-routines-todo-chip")?.textContent)).toEqual(["from triage", undefined]);
  });

  it("no failed todos = no NEEDS YOU; done todos fold under one Finished row", async () => {
    todos = [todo("d1", "done", 1, { finishedAt: new Date(Date.now() - 2 * 3_600_000).toISOString() }), todo("d2", "done", 2), todo("p1", "pending", 3)];
    const root = await mountQueue();
    expect(group(root, "NEEDS YOU")).toBeUndefined();
    const finished = root.querySelector<HTMLElement>(".bean-routines-queue-finished")!;
    expect(finished.querySelector(".bean-notes-group-count")!.textContent).toBe("2");
    expect(finished.textContent).toContain("last one 2h ago");
    expect(texts(finished)).toEqual([]);
    act(() => finished.querySelector<HTMLButtonElement>(".bean-routines-queue-fold")!.click());
    expect(texts(finished)).toEqual(["task d1", "task d2"]);
  });

  it("inline edit saves on Enter and cancels on Esc", async () => {
    todos = [todo("p1", "pending", 1)];
    const root = await mountQueue();
    const editBtn = (): HTMLButtonElement => [...root.querySelectorAll<HTMLButtonElement>(".bean-routines-todo--pending button")].find((b) => b.textContent === "Edit")!;
    act(() => editBtn().click());
    let input = root.querySelector<HTMLInputElement>('input[aria-label="Edit todo"]')!;
    expect(root.querySelector(".bean-routines-todo-hint")!.textContent).toBe("↩ save · Esc cancel");
    act(() => { input.value = "never saved"; input.dispatchEvent(new Event("input")); });
    act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    expect(root.querySelector('input[aria-label="Edit todo"]')).toBeNull();
    expect(edits).toEqual([]);
    act(() => editBtn().click());
    input = root.querySelector<HTMLInputElement>('input[aria-label="Edit todo"]')!;
    act(() => { input.value = "task p1, reworded"; input.dispatchEvent(new Event("input")); });
    await act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" })); });
    await flush();
    expect(edits).toEqual([["p1", "task p1, reworded"]]);
    expect(root.querySelector('input[aria-label="Edit todo"]')).toBeNull();
    expect(texts(group(root, "UP NEXT"))).toEqual(["task p1, reworded"]);
  });
});
