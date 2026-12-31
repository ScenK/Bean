import { test, expect, type Page } from "@playwright/test";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { launchBean } from "./fixtures/launch-app.js";
import { makeBeanHome } from "./fixtures/bean-home.js";
import { startStubOpenAI } from "./fixtures/stub-openai.js";

// #724: Stop and Esc Esc end the running live turn and keep the session. A fake claude logs every
// stdin line with its pid, starts a turn per user line that never finishes on its own, and answers
// the stream-json interrupt with claude's `error_during_execution` result. #1951: the window closed for real, the
// agent and the plan run on, and it opens on the chat that works; a core switch asks with no window open.
const FAKE_CLAUDE = `#!/bin/sh
pwd -P > "$HOME/claude-cwd.txt"
printf '%s\\n' "$@" > "$HOME/claude-argv.txt"
log="$HOME/claude-stdin.txt"
id=11111111-1111-4111-8111-111111111111
up=
while IFS= read -r line; do
  printf '%s %s\\n' "$$" "$line" >> "$log"
  case "$line" in
    *'"subtype":"interrupt"'*)
      echo '{"type":"result","subtype":"error_during_execution","is_error":true,"duration_ms":5,"session_id":"'$id'"}' ;;
    *'"type":"user"'*)
      n=$(grep -c '"type":"user"' "$log")
      [ -z "$up" ] && echo '{"type":"system","subtype":"init","session_id":"'$id'"}'
      up=1
      echo '{"type":"assistant","message":{"content":[{"type":"text","text":"Working on turn '$n'"}]}}' ;;
  esac
done
`;

// #1793: its third step runs until Bean quits, and logs each time it starts. #1948: the second waits for approval.
const PLAN = { steps: [
  { id: "one", kind: "command", command: "true" },
  { id: "two", kind: "command", command: "true", checkpoint: "push" },
  { id: "three", kind: "command", command: 'echo run >> "$HOME/plan-runs.txt"; sleep 120' },
] };

test("live agent: Stop and Esc Esc interrupt the turn, the session stays; a single Esc does nothing", async () => {
  test.setTimeout(120_000); // several real child processes and two launches: 30 s can't hold them under load (#1474)
  const home = await makeBeanHome({ disabledClis: ["opencode", "codex", "agy"], autoMemory: false });
  const bin = join(home.homeDir, "fake-bin");
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, "claude"), FAKE_CLAUDE, "utf8");
  await chmod(join(bin, "claude"), 0o755);
  await writeFile(join(home.homeDir, ".bean", "clis.json"), JSON.stringify([{ provider: "claude", models: [
    { id: "sonnet", efforts: ["low", "medium", "high"], defaultEffort: "medium" }, { id: "opus", efforts: ["low", "medium", "high", "max"], defaultEffort: "high" },
  ] }]), "utf8");
  const stub = await startStubOpenAI();
  const env = {
    HOME: home.homeDir,
    OPENAI_BASE_URL: stub.url,
    PATH: [bin, "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(delimiter),
  };
  const userData = await mkdtemp(join(tmpdir(), "bean-e2e-userdata-"));
  await writeFile(join(userData, "cores.json"), JSON.stringify({ selected: "local", cores: [{ id: "spare", host: "me@spare" }] }), "utf8");
  let app = await launchBean(env, userData);
  const lines = async (): Promise<string[]> =>
    (await readFile(join(home.homeDir, "claude-stdin.txt"), "utf8").catch(() => "")).split("\n").filter(Boolean);
  const interrupts = async (): Promise<number> => (await lines()).filter((l) => l.includes('"subtype":"interrupt"')).length;
  try {
    const avatar = await app.firstWindow();
    const [chat] = await Promise.all([
      app.waitForEvent("window"),
      avatar.evaluate(() => (window as unknown as { bean: { openComponent: (k: string) => void } }).bean.openComponent("chat")),
    ]) as [Page, unknown];
    await chat.waitForLoadState("domcontentloaded");

    await chat.getByRole("button", { name: "New task chat" }).click(); // Home's agents are no work (#1792)
    const composer = chat.locator(".bean-chat:not([hidden]) .bean-input--composer");
    const banner = chat.locator(".bean-agent-banner");
    const stop = banner.getByRole("button", { name: "Stop" });
    const footers = chat.getByText("— turn interrupted");

    // Turn 1 — the banner's Stop.
    // A cold `@claude` from Bean mode (#1511): the inline picker asks where; nothing spawns, the draft waits.
    await composer.fill("@claude first");
    await composer.press("Enter");
    await expect(chat.locator(".bean-project-picker")).toContainText("Pick a project for Claude Code:");
    await expect(composer).toHaveValue("@claude first");
    // Talk to it first, for its chip: the model and effort picked there start it (#612).
    await composer.fill("@claude");
    await composer.press("Enter");
    const chip = chat.locator(".bean-chat:not([hidden]) .bean-agent-chip");
    await chip.locator(".bean-agent-seg--model").click();
    await chat.locator(".bean-chip-menu-row", { hasText: "opus" }).first().click();
    await chat.locator(".bean-effort-btn", { hasText: "max" }).click();
    await composer.fill("first");
    await composer.press("Enter");
    expect(await readFile(join(home.homeDir, "claude-cwd.txt"), "utf8").catch(() => "")).toBe("");
    await chat.locator(".bean-project-option", { hasText: "demo" }).click();
    await expect(chat.getByText("Working on turn 1")).toBeVisible({ timeout: 15_000 });
    expect((await readFile(join(home.homeDir, "claude-cwd.txt"), "utf8")).trim()).toBe(await realpath(home.projectPath));
    const argv = (await readFile(join(home.homeDir, "claude-argv.txt"), "utf8")).split("\n");
    expect([argv[argv.indexOf("--model") + 1], argv[argv.indexOf("--effort") + 1]]).toEqual(["opus", "max"]);
    await expect(stop).toBeVisible();
    await stop.click();
    await expect(footers).toHaveCount(1);
    await expect(stop).toHaveCount(0);
    expect(await interrupts()).toBe(1);
    await expect(banner).toBeVisible();
    await expect(banner.getByRole("button", { name: "End" })).toBeVisible();

    // A reload talks to the same agent, on the same picks (#1945).
    await expect(chip).toContainText("Claude Code · demo · opus · max");
    await chat.reload();
    await chat.locator(".bean-chat-sidebar-row", { hasText: "first" }).locator(".bean-chat-sidebar-open").click();
    await expect(chip).toContainText("Claude Code · demo · opus · max");
    await expect(banner).toBeVisible();

    // Turn 2 — Esc Esc in the composer, on the same process.
    await composer.fill("second");
    await composer.press("Enter");
    await expect(chat.getByText("Working on turn 2")).toBeVisible();
    await expect(stop).toBeVisible();
    await composer.press("Escape");
    await expect(banner.getByText("Esc again to stop")).toBeVisible();
    await composer.press("Escape");
    await expect(footers).toHaveCount(2);
    expect(await interrupts()).toBe(2);

    // #1944: End, then a double tap on Continue live: one session, the same conversation on a new process.
    await banner.getByRole("button", { name: "End" }).click();
    const again = chat.getByRole("button", { name: "Continue live" });
    await expect(again).toBeEnabled({ timeout: 15_000 });
    await expect(banner).toHaveCount(0);
    await again.evaluate((b: HTMLButtonElement) => { b.click(); b.click(); });
    await expect(banner).toHaveCount(1);
    await expect(again).toHaveCount(0);

    // Turn 3 — a single Esc with the history overlay open only closes the overlay.
    await composer.fill("third");
    await composer.press("Enter");
    await expect(chat.getByText("Working on turn 3")).toBeVisible({ timeout: 15_000 }); // a new process
    await expect(stop).toBeVisible();
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith("/chat.html"))!.setSize(500, 600);
    });
    await chat.getByRole("button", { name: "Show chat history" }).click();
    await expect(chat.locator(".bean-chat-sidebar--overlay")).toBeVisible();
    await composer.focus();
    await composer.press("Escape");
    await expect(chat.locator(".bean-chat-sidebar--overlay")).toHaveCount(0);
    await chat.waitForTimeout(1_200); // past the Esc Esc window
    await expect(banner.getByText("Esc again to stop")).toHaveCount(0);
    expect(await interrupts()).toBe(2);
    await expect(footers).toHaveCount(2);

    // Every line reached one claude process, then the reopened one.
    expect(new Set((await lines()).map((l) => l.split(" ")[0])).size).toBe(2);

    // A plan in another chat, at its third step (#1793).
    const planRuns = async (): Promise<string> => readFile(join(home.homeDir, "plan-runs.txt"), "utf8").catch(() => "");
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith("/chat.html"))!.setSize(1000, 700);
    });
    await chat.getByRole("button", { name: "New task chat" }).click();
    stub.queue({ content: "Here is a plan:", toolCall: { name: "propose_plan", args: PLAN } });
    await composer.fill("ship the release");
    await composer.press("Enter");
    const shown = chat.locator(".bean-chat:not([hidden])");
    await shown.getByRole("button", { name: "Start", exact: true }).click({ timeout: 15_000 });
    // It waits for the user (#1948): the sidebar says so instead of spinning, and the chat can't be deleted from under it.
    await expect(shown.locator(".bean-plan-bar")).toContainText(/Step 2 of 3 · Waiting for approval · expires (today|tomorrow) \d/, { timeout: 15_000 });
    const planChat = chat.locator(".bean-chat-sidebar-row").filter({ hasText: "ship the release" });
    await expect(planChat.getByRole("img", { name: "Awaiting your OK" })).toBeVisible();
    await expect(planChat.getByRole("img", { name: "Working" })).toHaveCount(0);
    const waits = await chat.evaluate(async () => {
      const { bean } = window as unknown as { bean: { chatThreadList: () => Promise<{ id: string; activity?: { working: boolean; plan?: string; planNotice?: object } }[]>; chatThreadDelete: (id: string, opts: { force: true }) => Promise<unknown> } };
      const row = (await bean.chatThreadList()).find((t) => t.activity?.plan !== undefined);
      return { activity: row?.activity, deleted: row && await bean.chatThreadDelete(row.id, { force: true }) };
    });
    expect(waits).toMatchObject({ activity: { working: false, plan: "checkpoint", planNotice: { step: 2, state: "checkpoint" } }, deleted: { running: true } });
    await shown.locator(".bean-plan-bar").getByRole("button", { name: "Continue" }).click();
    await expect(shown.locator(".bean-plan-bar")).toContainText("Step 3 of 3", { timeout: 15_000 });
    await expect.poll(planRuns, { timeout: 15_000 }).toBe("run\n");

    // #1951: Cmd+W with an agent mid-turn and a plan running closes the window, and both run on.
    const alive = (pid: string): boolean => { try { process.kill(Number(pid), 0); return true; } catch { return false; } };
    const pid = (await lines()).at(-1)!.split(" ")[0]!;
    const closeChat = async (page: Page): Promise<void> => {
      const closed = page.waitForEvent("close");
      await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith("/chat.html"))!.close(); });
      await closed;
    };
    await closeChat(chat);
    // With no window open, leaving this core opens one to ask, and says what stops; Keep working closes it again.
    const [asking, kept] = await Promise.all([
      app.waitForEvent("window"),
      avatar.evaluate(() => { (window as unknown as { switched: Promise<string> }).switched = (window as unknown as { bean: { coreSwitch: (id: string) => Promise<string> } }).bean.coreSwitch("spare"); }),
    ]).then(async ([page]) => {
      await expect(page.locator(".bean-memory-review-title")).toHaveText("Switching to me@spare stops 1 agent and 1 running plan on this Mac.", { timeout: 15_000 });
      const gone = page.waitForEvent("close");
      await page.getByRole("button", { name: "Keep working" }).click();
      await gone;
      return [page, await avatar.evaluate(() => (window as unknown as { switched: Promise<string> }).switched)] as const;
    });
    expect(asking.isClosed()).toBe(true);
    expect(kept).toBe("kept");
    expect(alive(pid)).toBe(true);
    // Opened again: on the chat it showed last, its plan where it was; the agent is the same process.
    const [back] = await Promise.all([
      app.waitForEvent("window"),
      avatar.evaluate(() => (window as unknown as { bean: { openComponent: (k: string) => void } }).bean.openComponent("chat")),
    ]) as [Page, unknown];
    const onScreen = back.locator(".bean-chat:not([hidden])");
    await expect(onScreen.locator(".bean-plan-bar")).toContainText("Step 3 of 3", { timeout: 15_000 });
    expect(await planRuns()).toBe("run\n");
    await back.locator(".bean-chat-sidebar-row", { hasText: "first" }).locator(".bean-chat-sidebar-open").click();
    await onScreen.locator(".bean-agent-banner").getByRole("button", { name: "Stop" }).click();
    await expect(onScreen.getByText("— turn interrupted")).toHaveCount(3);
    await onScreen.locator(".bean-input--composer").fill("fourth");
    await onScreen.locator(".bean-input--composer").press("Enter");
    await expect(onScreen.getByText("Working on turn 4")).toBeVisible();
    expect((await lines()).at(-1)!.split(" ")[0]).toBe(pid);

    // #1792: the chat is one work, whatever its turns; Bean stopping cut the running one, and its row still opens the chat.
    await app.close();
    app = await launchBean(env, userData);
    const pet = await app.firstWindow();
    const [dashboard] = await Promise.all([
      app.waitForEvent("window"),
      pet.evaluate(() => (window as unknown as { bean: { openComponent: (k: string) => void } }).bean.openComponent("dashboard")),
    ]) as [Page, unknown];
    const rows = dashboard.locator(".bean-desk-wait");
    const planRow = rows.filter({ hasText: "ship the release" });
    await expect(planRow).toContainText("Interrupted at step 3 of 3. Nothing is running.", { timeout: 15_000 });
    const row = rows.filter({ hasNotText: "ship the release" });
    await expect(row).toContainText("Interrupted", { timeout: 15_000 });
    await expect(row).toHaveCount(1);
    const [reopened] = await Promise.all([app.waitForEvent("window"), row.getByRole("button", { name: /^Open chat/ }).click()]) as [Page, unknown];
    await expect(reopened.getByText("Working on turn 3")).toBeVisible();
    await reopened.getByRole("button", { name: "Done", exact: true }).click();
    await dashboard.mouse.move(1, 1); // off the row: the Desk keeps what is under the pointer
    await expect(row).toHaveCount(0, { timeout: 15_000 });

    await planRow.getByRole("button", { name: /^Open chat/ }).click();
    const card = reopened.locator(".bean-chat:not([hidden]) .bean-plan-card");
    await expect(card.locator(".bean-plan-step-state")).toHaveText(["done", "done", "interrupted"]);
    await card.getByRole("button", { name: "Continue from step 3" }).click();
    await expect(card).toHaveCount(2);
    await expect(card.last()).toContainText("Step 1 may already have done some of this.");
    await expect(card.last().locator(".bean-plan-step")).toHaveCount(1);
    await expect(card.last().getByRole("button", { name: "Start" })).toBeVisible();
    expect(await planRuns()).toBe("run\n"); // nothing ran by itself
    // #1949: Start runs only what is left, as the core worked it out; Pause and Stop reach it there.
    await card.last().getByRole("button", { name: "Start" }).click();
    const restBar = reopened.locator(".bean-chat:not([hidden]) .bean-plan-bar");
    await expect(restBar).toContainText("Step 1 of 1", { timeout: 15_000 });
    await expect.poll(planRuns, { timeout: 15_000 }).toBe("run\nrun\n");
    await expect(card).toHaveCount(2);
    await restBar.getByRole("button", { name: "Pause" }).click();
    await expect(restBar).toContainText("Paused by you");
    await restBar.getByRole("button", { name: "Stop" }).click();
    await expect(restBar).toHaveCount(0);
    await expect(card.last()).toContainText("Stopped");
  } finally {
    await Promise.allSettled([app.close(), stub.close(), home.cleanup()]);
    await rm(userData, { recursive: true, force: true });
  }
});
