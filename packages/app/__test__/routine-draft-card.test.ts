import { expect, test } from "vitest";
import { routineDraftCard, homeDestination, type Routine, type SproutChange } from "@bean/core";
import { RoutineDraftCard } from "../src/renderer/components/chat/RoutineDraftCard.js";

function text(value: unknown): string {
  if (Array.isArray(value)) return value.map(text).join(" ");
  if (typeof value === "string") return value;
  if (typeof value !== "object" || value === null) return "";
  return text((value as { props?: { children?: unknown } }).props?.children);
}

const update = { kind: "chat" as const, id: "check", instruction: "Any news?",
  route: { paths: [{ when: "update", goto: "end" }, { when: "nothing", goto: "quiet" }] } };
const ongoing: Routine = { name: "news", enabled: true, cron: "0 9 * * *", feedBrain: true, steps: [update], sinks: {} };

const render = (r: Routine, ctx?: { checkInsOff?: boolean }): string =>
  text(RoutineDraftCard({
    card: routineDraftCard("d1", { routine: r, updating: false }, undefined, homeDestination("Pip"), ctx),
    state: "pending", onSave: () => {}, onDismiss: () => {},
  }));

test("the Stops row says it runs until turned off, or shows the end date (#1222)", () => {
  expect(render(ongoing)).toMatch(/Stops Runs until you turn it off/);
  expect(render({ ...ongoing, until: "2026-12-20" })).toMatch(/Stops Dec 20, 2026/);
});

test("a feedBrain draft says when check-ins are off in Settings (#1222)", () => {
  expect(render(ongoing, { checkInsOff: true })).toContain("Seeds & check-ins (your chat with Pip) — check-ins are off in Settings");
  expect(render(ongoing)).not.toContain("check-ins are off");
});

/** The vnode tree with function components rendered, so nested parts can be read. */
function nodes(value: unknown): { type: unknown; props: Record<string, unknown> }[] {
  if (Array.isArray(value)) return value.flatMap(nodes);
  if (typeof value !== "object" || value === null) return [];
  const v = value as { type: unknown; props: Record<string, unknown> };
  if (typeof v.type === "function") return nodes((v.type as (p: unknown) => unknown)(v.props));
  return [v, ...nodes(v.props?.children)];
}
const withChanges = (changes?: SproutChange[]) => {
  const all = nodes(RoutineDraftCard({
    card: { ...routineDraftCard("d1", { routine: ongoing, updating: true }, "archived"), ...(changes ? { changes } : {}) },
    state: "pending", onSave: () => {}, onDismiss: () => {},
  }));
  return { all, lines: all.filter((n) => typeof n.type === "string").map((n) => text(n)) };
};

test("What changes lists old → new, added and removed text, and ends with Nothing else changes (#1695)", () => {
  const { all, lines } = withChanges([
    { label: "Step 1 model", from: "model-a", to: "default" }, { label: "Step 1 routes", from: "found: done" },
    { label: "Group", to: "Ops" }, { label: "Step 1 instruction", removed: ["Old."], added: ["New."] },
  ]);
  expect(lines).toContain("Replaces archived «news»");
  for (const l of ["Step 1 model:  model-a → default", "Step 1 routes:  found: done → removed", "Group:  not set → Ops", "Nothing else changes."]) expect(lines).toContain(l);
  expect(lines.map((l) => l.replace(/\s+/g, " "))).toEqual(expect.arrayContaining(["- Old.", "+ New."]));
  expect(all.some((n) => n.type === "details")).toBe(false);
});

test("long changed text starts collapsed in a native, keyboard-operable details (#1695)", () => {
  const { all } = withChanges([{ label: "Step 1 instruction", removed: ["x".repeat(500)] }]);
  const details = all.find((n) => n.type === "details");
  expect(details?.props.open).toBeUndefined();
  expect(text(all.find((n) => n.type === "summary"))).toContain("1 removed, 0 added");
});

test("no difference says Nothing changes; a card without the field looks as before (#1695)", () => {
  expect(withChanges([]).lines).toContain("Nothing changes.");
  expect(withChanges().lines.join()).not.toMatch(/What changes|Nothing/);
});

test("a draft with a problem says why and offers no Save (#1702)", () => {
  const buttons = (problem?: string): string[] => nodes(RoutineDraftCard({
    card: { ...routineDraftCard("d1", { routine: ongoing, updating: false }, undefined), ...(problem ? { problem } : {}) },
    state: "pending", onSave: () => {}, onDismiss: () => {},
  })).filter((n) => n.type === "button").map((n) => text(n));
  expect(buttons()).toEqual(["Save", "Cancel"]);
  expect(buttons("Bean can't read it")).toEqual(["Cancel"]);
});
