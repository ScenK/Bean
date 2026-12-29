import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { HOME_THREAD_ID, itemAgent, userLiveFor, userTargets, withoutPending, type UserItem } from "../src/chat-transcript.js";

it("Home's id is the UUID-shaped SHA-256 of bean:home", () => {
  const h = createHash("sha256").update("bean:home").digest("hex");
  expect(HOME_THREAD_ID).toBe([h.slice(0, 8), h.slice(8, 12), h.slice(12, 16), h.slice(16, 20), h.slice(20, 32)].join("-"));
});

it("imports only core modules, and those by type", () => {
  const source = readFileSync(new URL("../src/chat-transcript.ts", import.meta.url), "utf8");
  const statements = [...source.matchAll(/^(?:import|export)\b[^;]*?from "([^"]+)"/gm)];
  expect(statements.length).toBeGreaterThan(3);
  for (const [statement, from] of statements) {
    expect(statement).toMatch(/^import type /);
    expect(from).toMatch(/^\.\//);
  }
  expect(source).not.toMatch(/\bimport\s*\(|\brequire\(|^import "/m);
});

it("reads both addressing forms and drops an emptied pending map", () => {
  const live = { session: "s", project: "" };
  const one: UserItem = { kind: "user", id: "a", text: "x", to: "claude", live, pending: { claude: "k" } };
  const two: UserItem = { kind: "user", id: "b", text: "x", targets: ["bean", "codex"], lives: { codex: live } };
  expect([userTargets(one), userTargets(two), userTargets({ kind: "user", id: "c", text: "x" })]).toEqual([["claude"], ["bean", "codex"], ["bean"]]);
  expect([userLiveFor(one, "claude"), userLiveFor(two, "codex"), userLiveFor(two, "claude")]).toEqual([live, live, undefined]);
  expect(withoutPending(one, "claude")).not.toHaveProperty("pending");
  expect([itemAgent({ kind: "reply", id: "r", text: "" }), itemAgent(two)]).toEqual(["bean", undefined]);
});
