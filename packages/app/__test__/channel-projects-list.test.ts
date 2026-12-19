// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { ChannelProjectsList } from "../src/renderer/components/settings/ChannelProjectsList.js";

// #1255 review: each save sends the scope's whole list, so a second tick while the first is still
// saving must not fire — two saves from the same stale row could land out of order and re-grant.
let root: HTMLDivElement;
let resolveSet!: (v: unknown) => void;
const row = (projectPaths: string[]) => [{ surface: "discord", scopeId: "c1", label: "ops", detail: "Discord", projectPaths }];
/** What the fake core holds: a save changes it (#1533: the panel re-reads after each save). */
let current: string[] = [];
const set = vi.fn((...args: unknown[]) => new Promise((r) => { current = args[2] as string[]; resolveSet = r; }));

beforeEach(() => {
  set.mockClear();
  current = ["/a", "/b"];
  (window as unknown as { bean: unknown }).bean = {
    channelProjectsList: async () => row(current),
    listProjects: async () => [{ name: "a", path: "/a" }, { name: "b", path: "/b" }],
    channelProjectsSet: set,
  };
  root = document.createElement("div");
  document.body.appendChild(root);
});
afterEach(() => { render(null, root); document.body.innerHTML = ""; });

const flush = async (): Promise<void> => { await act(async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); }); };
const boxes = (): HTMLInputElement[] => [...root.querySelectorAll<HTMLInputElement>("input[type=checkbox]")];
const untick = async (el: HTMLInputElement): Promise<void> => {
  await act(async () => { el.checked = false; el.dispatchEvent(new Event("change", { bubbles: true })); });
};

it("holds the grant controls while a save is pending, then saves from the fresh list", async () => {
  await act(async () => { render(h(ChannelProjectsList, {}), root); });
  await flush();
  expect(boxes().map((b) => b.checked)).toEqual([true, true]);

  await untick(boxes()[0]!);
  expect(boxes().every((b) => b.disabled)).toBe(true);
  await untick(boxes()[1]!); // a change event that slips through is ignored, not queued
  expect(set).toHaveBeenCalledTimes(1);
  expect(set.mock.calls[0]).toEqual(["discord", "c1", ["/b"]]);

  await act(async () => { resolveSet(row(["/b"])); });
  await flush();
  expect(boxes().map((b) => [b.checked, b.disabled])).toEqual([[false, false], [true, false]]);

  await untick(boxes()[1]!);
  expect(set.mock.calls[1]).toEqual(["discord", "c1", []]);
});
