import { test, expect, type ElectronApplication, type Page } from "@playwright/test";
import { launchBean } from "./fixtures/launch-app.js";
import { makeBeanHome } from "./fixtures/bean-home.js";
import { startStubOpenAI } from "./fixtures/stub-openai.js";
import { appendMemories, dbFile, loadMemories } from "@bean/core";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";

// A bare open mounts a blank chat, then switches to Home once main's pending-Home pull answers, so for a
// moment the window holds two `.bean-chat` mounts (one hidden). Wait for Home before typing (#1043, #1317).
async function openChat(app: ElectronApplication): Promise<Page> {
  const [chat] = await Promise.all([
    app.waitForEvent("window"),
    (await app.firstWindow()).evaluate(() => (window as unknown as { bean: { openComponent: (k: string) => void } }).bean.openComponent("chat")),
  ]) as [Page, unknown];
  await chat.waitForLoadState("domcontentloaded");
  await expect(chat.locator(".bean-chat-sidebar-home--active")).toBeVisible();
  return chat;
}
const shownChat = (chat: Page) => chat.locator(".bean-chat:not([hidden])");

// #177 + episode memory: once the chat goes quiet, what mattered in the exchange is saved in one
// pass, silently (#1214: no chat row, no avatar bubble) — Persona's "Just remembered · Undo"
// forgets it; closing stays instant (no card).
test("auto memory: a quiet chat is remembered silently with Persona's Undo, close is instant", async () => {
  const home = await makeBeanHome();
  const stub = await startStubOpenAI();
  stub.queue({ content: "Noted!" }); // the chat turn
  stub.queue({ toolCall: { name: "remember", args: { text: "Prefers pnpm over npm", evidence: [1] } } }); // the episode
  // The quiet spell is 10 minutes in the product; the spec shortens it.
  const app = await launchBean({ HOME: home.homeDir, OPENAI_BASE_URL: stub.url, BEAN_EPISODE_IDLE_MS: "500" });
  try {
    const avatar = await app.firstWindow();
    const open = async (kind: string) => {
      const [win] = await Promise.all([
        app.waitForEvent("window"),
        avatar.evaluate((k) => (window as unknown as { bean: { openComponent: (k: string) => void } }).bean.openComponent(k), kind),
      ]);
      await win.waitForLoadState("domcontentloaded");
      return win;
    };
    const chat = await openChat(app);
    await shownChat(chat).locator(".bean-input--composer").fill("I prefer pnpm over npm");
    await shownChat(chat).locator(".bean-send").click();
    await expect(shownChat(chat).locator(".bean-bubble--bean")).toContainText("Noted!");

    const file = dbFile(join(home.homeDir, ".bean"));
    await expect.poll(async () => (await loadMemories(file)).map((m) => m.text)).toEqual(["Prefers pnpm over npm"]);
    await expect(chat.locator(".bean-status", { hasText: "Remembered" })).toHaveCount(0);
    await expect(avatar.locator('.bean-bubble[data-id="memory:batch"]')).toHaveCount(0);

    const persona = await open("persona");
    await persona.locator(".bean-memory-just", { hasText: "Just remembered" }).getByRole("button", { name: "Undo" }).click();
    await expect.poll(async () => (await loadMemories(file)).length).toBe(0);

    const started = Date.now();
    const closed = chat.waitForEvent("close");
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith("/chat.html"))!.close();
    });
    await closed;
    // ponytail: 200ms is the product bar; e2e allows CI jitter on top.
    expect(Date.now() - started).toBeLessThan(1500);
  } finally {
    await Promise.allSettled([app.close(), stub.close(), home.cleanup()]);
  }
});

// #177 PR 2: with ≥5 memories saved since the last dream (none yet), the quiet chat that saves the
// next batch also dreams; the digest shows as a bubble and Persona's "Last dream" row undoes it.
test("dream: a due save tidies memory in the background and Undo last dream restores it", async () => {
  const home = await makeBeanHome();
  const file = dbFile(join(home.homeDir, ".bean"));
  await appendMemories(file, ["a", "b", "c", "d", "e"].map((id) => ({ id, text: `seed fact ${id}`, createdAt: "2026-08-01T00:00:00.000Z" })));
  const stub = await startStubOpenAI();
  stub.queue({ content: "Noted!" });
  stub.queue({ toolCall: { name: "remember", args: { text: "Prefers pnpm over npm" } } }); // the episode
  stub.queue({ toolCall: { name: "drop_memory", args: { id: "a" } } }); // the dream pass
  const app = await launchBean({ HOME: home.homeDir, OPENAI_BASE_URL: stub.url, BEAN_EPISODE_IDLE_MS: "500" });
  try {
    const avatar = await app.firstWindow();
    const chat = await openChat(app);
    await shownChat(chat).locator(".bean-input--composer").fill("I prefer pnpm over npm");
    await shownChat(chat).locator(".bean-send").click();
    await expect(shownChat(chat).locator(".bean-bubble--bean")).toContainText("Noted!");
    const closed = chat.waitForEvent("close");
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith("/chat.html"))!.close();
    });
    await closed;

    const bubble = avatar.locator('.bean-bubble[data-id="memory:dream"]');
    await expect(bubble).toContainText("Tidied memory: removed 1");
    const [persona] = await Promise.all([app.waitForEvent("window"), bubble.click()]);
    await persona.waitForLoadState("domcontentloaded");
    await expect(persona.locator(".bean-memory-input")).toHaveCount(5); // a dropped, pnpm added
    await persona.getByRole("button", { name: /Details/ }).click();
    await expect(persona.locator(".bean-memory-dream-row")).toContainText("seed fact a → removed");
    await persona.locator(".bean-memory-just", { hasText: "Last dream" }).getByRole("button", { name: "Undo" }).click();
    await expect(persona.getByText("Last dream")).toHaveCount(0);
    await expect(persona.locator(".bean-memory-input")).toHaveCount(6);
  } finally {
    await Promise.allSettled([app.close(), stub.close(), home.cleanup()]);
  }
});

// #571: a forget turn (model → forget_memory → intent classifier yes → reply) shows a Forgot
// receipt per deleted fact; its Undo re-appends the row, so Persona lists the fact again.
test("forget: a Forgot receipt row whose Undo brings the memory back in Persona", async () => {
  const home = await makeBeanHome();
  await appendMemories(dbFile(join(home.homeDir, ".bean")), [
    { id: "f1", text: "Lives in Seattle", createdAt: "2026-08-01T00:00:00.000Z" },
    { id: "k1", text: "Uses zed", createdAt: "2026-08-01T00:00:00.000Z" },
  ]);
  const stub = await startStubOpenAI();
  stub.queue({ toolCall: { name: "forget_memory", args: { ids: ["f1"] } } }); // the chat turn
  stub.queue({ content: '{"remember": false, "forget": true}' }); // the intent check
  stub.queue({ content: "Forgotten." }); // the reply after the tool result
  const app = await launchBean({ HOME: home.homeDir, OPENAI_BASE_URL: stub.url });
  try {
    const avatar = await app.firstWindow();
    const open = async (kind: string) => {
      const [win] = await Promise.all([
        app.waitForEvent("window"),
        avatar.evaluate((k) => (window as unknown as { bean: { openComponent: (k: string) => void } }).bean.openComponent(k), kind),
      ]);
      await win.waitForLoadState("domcontentloaded");
      return win;
    };
    const chat = await openChat(app);
    await shownChat(chat).locator(".bean-input--composer").fill("forget where I live");
    await shownChat(chat).locator(".bean-send").click();
    await expect(shownChat(chat).locator(".bean-bubble--bean")).toContainText("Forgotten.");

    const row = shownChat(chat).locator(".bean-status--forgot");
    await expect(row).toHaveCount(1);
    await expect(row).toContainText("Forgot — Lives in Seattle");
    await row.getByRole("button", { name: "Undo" }).click();
    await expect(row).toHaveText("🧠 Restored — Lives in Seattle");

    const persona = await open("persona");
    await expect(persona.locator(".bean-memory-input")).toHaveCount(2);
    const texts = await persona.locator(".bean-memory-input").evaluateAll((els) => els.map((e) => (e as HTMLInputElement).value).sort());
    expect(texts).toEqual(["Lives in Seattle", "Uses zed"]);
  } finally {
    await Promise.allSettled([app.close(), stub.close(), home.cleanup()]);
  }
});

// #862: text typed to a live agent is only remembered at close — quitting (local core) must still run the
// chat's close catch-up and let it land before the process exits. The quit teardown must still SIGKILL
// the agent's tree first: closing the chat drops the session, and a tool in its own process group
// would then be orphaned. #1951: the same with the chat window closed before the quit, the agent still running.
const isAlive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};
test("quit: an agent-mode chat's close catch-up is saved before a local core exits, its tools killed", async () => {
  const home = await makeBeanHome({ disabledClis: ["opencode", "codex", "agy"] });
  const bin = join(home.homeDir, "fake-bin");
  await mkdir(bin, { recursive: true });
  // A fake claude that never answers (still running at quit) and has started a tool in its own session.
  const tool = "my $p = fork; if ($p == 0) { POSIX::setsid(); sleep 600; exit } "
    + "open my $f, '>', \"$ENV{HOME}/tool.pid\"; print $f $p; close $f; waitpid $p, 0";
  await writeFile(join(bin, "claude"), ["#!/bin/sh", `/usr/bin/perl -MPOSIX -e '${tool.replaceAll("'", "'\\''")}' &`, "cat > /dev/null", ""].join("\n"), "utf8");
  await chmod(join(bin, "claude"), 0o755);
  const stub = await startStubOpenAI();
  stub.queue({ toolCall: { name: "remember", args: { text: "Staging database is pg-seven" } } });
  const app = await launchBean({
    HOME: home.homeDir,
    OPENAI_BASE_URL: stub.url,
    PATH: [bin, "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(delimiter),
  });
  let toolPid: number | undefined;
  try {
    const avatar = await app.firstWindow();
    const [chat] = await Promise.all([
      app.waitForEvent("window"),
      avatar.evaluate(() => (window as unknown as { bean: { openComponent: (k: string) => void } }).bean.openComponent("chat")),
    ]);
    await chat.waitForLoadState("domcontentloaded");
    await chat.locator(".bean-agent-seg--agent").click();
    await chat.locator(".bean-chip-menu-row", { hasText: "Claude Code" }).first().click();
    const composer = chat.locator(".bean-input--composer");
    await composer.fill("fyi our staging database is pg-seven");
    await composer.press("Enter");
    // First launch from this chat (#1511): the inline picker asks where; the draft waits.
    await chat.locator(".bean-project-option", { hasText: "demo" }).click();
    await expect(chat.locator(".bean-bubble--user").last()).toContainText("pg-seven");
    await expect.poll(() => readFile(join(home.homeDir, "tool.pid"), "utf8").catch(() => ""), { timeout: 15_000 }).toMatch(/^\d+$/);
    toolPid = Number(await readFile(join(home.homeDir, "tool.pid"), "utf8"));
    expect(isAlive(toolPid)).toBe(true);
    const closed = chat.waitForEvent("close");
    await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith("/chat.html"))!.close(); });
    await closed;
    expect(isAlive(toolPid)).toBe(true);
    await app.close(); // app.quit(): waits for the save
    const saved = await loadMemories(dbFile(join(home.homeDir, ".bean")));
    expect(saved.map((m) => m.text)).toContain("Staging database is pg-seven");
    await expect.poll(() => isAlive(toolPid!), { timeout: 5_000 }).toBe(false);
  } finally {
    if (toolPid && isAlive(toolPid)) process.kill(toolPid, "SIGKILL");
    await Promise.allSettled([app.close(), stub.close(), home.cleanup()]);
  }
});
