import { h, render } from "preact";
import { act } from "preact/test-utils";
import { RoutinesPanel } from "../src/renderer/components/routines/RoutinesPanel.js";

(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class { observe(): void {} disconnect(): void {} };

export const settle = (): Promise<void> => act(async () => { await new Promise((r) => setTimeout(r, 0)); }) as Promise<void>;

/** The Sprouts window on its one sprout's History, over `answers`: a function is called, anything else resolved.
 * Returns the live stub too: a test swaps an answer on it. */
export async function openHistory(answers: Record<string, unknown>): Promise<{ root: HTMLElement; bean: Record<string, unknown> }> {
  const bean: Record<string, unknown> = {
    routinesList: [{ name: "Nightly", enabled: false, steps: [], sinks: {} }],
    routinesBuilds: [], listSkills: [], listProjects: [], getConfig: {}, destinationsList: [], todosList: [], routinesSinkRecipients: {},
    availableClis: [], availableModels: [], routinesAttempts: [], boardList: { items: [] }, coreStatus: { kind: "local" },
    // #1532: the controls follow the core's op support, which needs its handshake.
    handshake: { contract: 9, core: "1.0.0", platform: "darwin", capabilities: [] },
    ...answers,
  };
  (window as unknown as { bean: unknown }).bean = new Proxy(bean, {
    get: (t, key: string) => (typeof t[key] === "function" ? t[key] : key.startsWith("on") ? () => () => {} : async () => t[key]),
  });
  const root = document.body.appendChild(document.createElement("div"));
  await act(async () => { render(h(RoutinesPanel, null), root); });
  await settle();
  await act(async () => { root.querySelector<HTMLElement>(".bean-routines-row")!.click(); });
  await act(async () => { root.querySelector<HTMLElement>("#bean-routines-tab-history")!.click(); });
  await settle();
  return { root, bean };
}
