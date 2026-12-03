import { expect, test } from "vitest";
import {
  AGENT_RULES, REPO_PRECEDENCE, BEAN_GIT_IDENTITY, gitTrailerInstruction, setBeanGitIdentity, FAILED_SENTINEL_INSTRUCTION, FILE_LINKS_INSTRUCTION, withCliRules,
} from "../src/agent-rules.js";
import { makeOpenAIConverseWithClient } from "../src/openai-chat.js";

test("withCliRules appends rules, precedence, trailer, then the sentinel for delegates only", () => {
  const rules = `\n\n${AGENT_RULES}\n\n${REPO_PRECEDENCE}${gitTrailerInstruction()}`;
  expect(withCliRules("do it", "delegate")).toBe(`do it${rules}${FAILED_SENTINEL_INSTRUCTION}`);
  expect(withCliRules("do it", "live")).toBe(`do it${rules}`);
  expect(withCliRules("do it", "live")).not.toContain("FAILED:");
});

test("withCliRules asks for file:// links only when fileLinks is set (desktop chat)", () => {
  const rules = `\n\n${AGENT_RULES}\n\n${REPO_PRECEDENCE}${gitTrailerInstruction()}`;
  expect(withCliRules("do it", "live", { fileLinks: true })).toBe(`do it${rules}${FILE_LINKS_INSTRUCTION}`);
  expect(withCliRules("do it", "delegate", { fileLinks: true })).toBe(`do it${rules}${FAILED_SENTINEL_INSTRUCTION}${FILE_LINKS_INSTRUCTION}`);
  expect(withCliRules("do it", "live")).not.toContain("file://");
  expect(withCliRules("do it", "delegate", { fileLinks: false })).not.toContain("file://");
  expect(FILE_LINKS_INSTRUCTION).toContain("(file:///abs/path/pulse.ts#L179-L181)");
});

test("the moved trailer and sentinel stay byte-identical", () => {
  expect(gitTrailerInstruction()).toBe(
    "\n\nIf this task involves a git commit, append this trailer to the commit message: Co-Authored-By: Bean <bean@localhost>");
  expect(FAILED_SENTINEL_INSTRUCTION).toBe(
    "\n\nIf you could not fully complete the task — including when you couldn't read a source the task " +
    "needs (the page blocked you, needs JavaScript or a login, or a tool failed), when browser tools are " +
    "missing or the browser isn't reachable, or when you would need to ask the user anything (permission, " +
    "login, which browser) — your final message's first line must be `FAILED: <one-line reason>`, and the " +
    "rest of it must say what you did finish and what you didn't. Never " +
    "report \"nothing new\" for data you couldn't read. " +
    "A headless run ends when you answer; there are no background retries.");
});

test("setBeanGitIdentity sets author, committer and trailer; empty falls back to Bean <bean@localhost>", () => {
  const saved = { ...BEAN_GIT_IDENTITY };
  try {
    setBeanGitIdentity(" Sprout ", "sprout@example.com");
    expect(BEAN_GIT_IDENTITY).toEqual({
      GIT_AUTHOR_NAME: "Sprout", GIT_AUTHOR_EMAIL: "sprout@example.com",
      GIT_COMMITTER_NAME: "Sprout", GIT_COMMITTER_EMAIL: "sprout@example.com",
    });
    expect(withCliRules("x", "live")).toContain("Co-Authored-By: Sprout <sprout@example.com>");
    setBeanGitIdentity("", "");
    expect(gitTrailerInstruction()).toContain("Co-Authored-By: Bean <bean@localhost>");
  } finally {
    Object.assign(BEAN_GIT_IDENTITY, saved);
  }
});

test("every brain request carries AGENT_RULES as instructions, input unchanged", async () => {
  const seen: Array<Record<string, unknown>> = [];
  const client = { responses: { create: async (args: Record<string, unknown>) => { seen.push(args); return { output: [] }; } } };
  const chat = makeOpenAIConverseWithClient(client as never);
  await chat({ model: "m", messages: [{ role: "system", content: "persona" }, { role: "user", content: "hi" }], tools: [] });
  await chat({ model: "m", messages: [{ role: "tool", content: "ok", toolCallId: "c1" }], tools: [] });
  expect(seen.map((a) => a.instructions)).toEqual([AGENT_RULES, AGENT_RULES]);
  expect(seen[0]?.input).toEqual([{ role: "system", content: "persona" }, { role: "user", content: "hi" }]);
});

test("withCliRules adds the project boundary only for a scoped (non-owner) delegate", () => {
  const scoped = withCliRules("do it", "delegate", { scopedProjectPath: "/p/web" });
  expect(scoped).toContain("only the project at /p/web");
  expect(scoped).toContain("~/.bean");
  expect(scoped).toMatch(/FAILED: <one-line reason>`? instead\.$/);
  expect(withCliRules("do it", "delegate")).not.toContain("/p/web");
  expect(withCliRules("do it", "delegate")).not.toContain("shared chat");
});
