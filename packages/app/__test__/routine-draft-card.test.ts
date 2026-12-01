import { expect, test } from "vitest";
import { routineDraftCard, homeDestination, type Routine } from "@bean/core";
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
