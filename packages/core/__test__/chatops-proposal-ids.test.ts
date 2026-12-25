import { expect, test } from "vitest";
import { LiveSessionProposalStore } from "../src/chatops/live-session-proposals.js";
import { ProposalStore } from "../src/chatops/proposals.js";
import { SkillProposalStore } from "../src/chatops/skill-proposals.js";
import { SproutRunProposalStore } from "../src/chatops/sprout-run-proposals.js";
import { TodoProposalStore } from "../src/chatops/todo-proposals.js";

interface Store { add(p: never): { id: string }; claim(id: string): unknown }

// Two instances = the process before and after a restart (#1719).
test.each<[string, new () => Store]>([
  ["prop", ProposalStore],
  ["live", LiveSessionProposalStore],
  ["skill", SkillProposalStore],
  ["todo", TodoProposalStore],
  ["sprout", SproutRunProposalStore],
])("a %s id from one store claims nothing in another", (prefix, Store) => {
  const old = new Store().add({} as never).id;
  const now = new Store();
  const { id } = now.add({} as never);
  expect(old).toMatch(new RegExp(`^${prefix}-[0-9a-f-]{36}$`));
  expect(now.claim(old)).toBeUndefined();
  expect(now.claim(id)).toBeDefined();
});
