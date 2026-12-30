import { test, expect } from "@playwright/test";
import { chmod, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { launchBean } from "./fixtures/launch-app.js";
import { makeBeanHome } from "./fixtures/bean-home.js";
import { startStubOpenAI } from "./fixtures/stub-openai.js";

// The delegate card's CLI pick reaches the real spawn: a fake codex records its argv and cwd. The run outlives its
// window (#1926): destroyed mid-run, the chat still gets the result and Bean's one answer to it.
// Run against a packaged build with BEAN_E2E_EXECUTABLE (launch-app.ts).
test("delegate card: picking codex over a claude-only remembered model spawns codex in the picked project", { tag: "@ci" }, async () => {
  const home = await makeBeanHome({ disabledClis: ["opencode", "agy"], autoMemory: false });
  const bin = join(home.homeDir, "fake-bin");
  await mkdir(bin, { recursive: true });
  for (const cli of ["claude", "codex"]) {
    const run = cli === "codex" // goes on until released
      ? `while [ ! -f "$HOME/release" ]; do sleep 0.2; done\necho '{"type":"item.completed","item":{"type":"agent_message","text":"codex-said-done"}}'\necho '{"type":"turn.completed"}'\n` : "";
    await writeFile(join(bin, cli), `#!/bin/sh\n{ pwd -P; printf '%s\\n' "$@"; } > "$HOME/argv-${cli}.txt"\n${run}exit 0\n`, "utf8");
    await chmod(join(bin, cli), 0o755);
  }
  await writeFile(join(home.homeDir, ".bean", "clis.json"), JSON.stringify([
    { provider: "claude", models: ["sonnet"] },
    { provider: "codex", models: ["gpt-codex"] },
  ]), "utf8");
  const stub = await startStubOpenAI();
  const app = await launchBean({
    HOME: home.homeDir,
    OPENAI_BASE_URL: stub.url,
    PATH: [bin, "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(delimiter),
  });
  try {
    const avatar = await app.firstWindow();
    const [chat] = await Promise.all([
      app.waitForEvent("window"),
      avatar.evaluate(() => (window as unknown as { bean: { openComponent: (k: string) => void } }).bean.openComponent("chat")),
    ]);
    await chat.waitForLoadState("domcontentloaded");
    await chat.evaluate(() => (window as unknown as { bean: { setModelMemory: (s: string, m: string) => Promise<void> } })
      .bean.setModelMemory("review-pr", "sonnet"));
    const composer = chat.locator(".bean-input--composer");
    await composer.fill("/review-pr fix X");
    await composer.press("Enter");

    const card = chat.locator(".bean-card").filter({ hasText: "background agent" });
    const trigger = (text: string) => card.locator(".bean-chip-menu-trigger", { hasText: text });
    await expect(trigger("claude")).toBeVisible(); // the remembered claude-only model picks claude
    await expect(trigger("sonnet")).toBeVisible();
    await trigger("claude").click();
    await chat.locator(".bean-chip-menu-row", { hasText: "codex" }).click();
    await expect(trigger("gpt-codex")).toBeVisible(); // the stale model is swapped for codex's
    await trigger("project ·").click();
    await chat.locator(".bean-chip-menu-row", { hasText: "demo" }).click();
    await card.getByRole("button", { name: "Delegate" }).click();

    await expect.poll(() => readFile(join(home.homeDir, "argv-codex.txt"), "utf8").catch(() => ""), { timeout: 15_000 })
      .not.toBe("");
    const [cwd, ...argv] = (await readFile(join(home.homeDir, "argv-codex.txt"), "utf8")).trim().split("\n");
    expect(cwd).toBe(await realpath(home.projectPath)); // `pwd -P`: the real cwd, not the PWD env
    expect(argv[0]).toBe("exec");
    expect(argv).toContain("gpt-codex");
    expect(argv).not.toContain("sonnet");
    await expect(readFile(join(home.homeDir, "argv-claude.txt"), "utf8")).rejects.toThrow();

    await expect(chat.locator(".bean-delegate").getByRole("button", { name: /stop|cancel/i })).toBeVisible();
    const asked = stub.requests.length;
    stub.queue({ content: "Summary: codex is done." });
    // Gone for good, not hidden as Cmd+W does with a busy chat.
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith("/chat.html"))!.destroy();
    });
    await expect.poll(() => chat.isClosed()).toBe(true);
    await expect(avatar.locator('.bean-bubble[title="Open chat"]')).toBeVisible(); // still running
    await writeFile(join(home.homeDir, "release"), "", "utf8");
    const outcomes = (): number => stub.requests.slice(asked).filter((r) => JSON.stringify(r).includes("codex-said-done")).length;
    await expect.poll(outcomes, { timeout: 15_000 }).toBe(1);

    const [again] = await Promise.all([
      app.waitForEvent("window"),
      avatar.evaluate(() => (window as unknown as { bean: { openComponent: (k: string) => void } }).bean.openComponent("chat")),
    ]);
    const shown = again.locator(".bean-chat:not([hidden])");
    await expect(shown.locator(".bean-delegate")).toContainText("Finished");
    await expect(shown.locator(".bean-bubble--bean", { hasText: "Summary: codex is done." })).toHaveCount(1);
    await again.waitForTimeout(500); // a reopened window sends no second one
    expect(outcomes()).toBe(1);
  } finally {
    await Promise.allSettled([app.close(), stub.close(), home.cleanup()]);
  }
});

