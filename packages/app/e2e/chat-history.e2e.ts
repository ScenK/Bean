import { test, expect, type ElectronApplication, type Page } from "@playwright/test";
import { launchBean } from "./fixtures/launch-app.js";
import { startTaskChat } from "./fixtures/task-chat.js";
import { installFakeCli, makeBeanHome } from "./fixtures/bean-home.js";
import { startStubOpenAI } from "./fixtures/stub-openai.js";
import { ConversationCatalog, ConversationStore, dbFile, loadMemories, formatCarriedBlock, recordDelegateSession, getDesktopChat, HOME_THREAD_ID, insertHomePost, listPendingHomePosts, groupDesktopChats, listDesktopChats, saveDesktopChat, speakerLine, starDesktopChat } from "@bean/core";
import { join } from "node:path";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";

async function openChat(app: ElectronApplication): Promise<Page> {
  const avatar = await app.firstWindow();
  const [chat] = await Promise.all([
    app.waitForEvent("window"),
    avatar.evaluate(() => (window as unknown as { bean: { openComponent: (k: string) => void } }).bean.openComponent("chat")),
  ]);
  await chat.waitForLoadState("domcontentloaded");
  // Shown on ready-to-show, which can land after the DOM renders — later checks assume it's up.
  await expect.poll(() => app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith("/chat.html"))?.isVisible())).toBe(true);
  await startTaskChat(chat);
  return chat;
}

async function closeChat(app: ElectronApplication, chat: Page): Promise<void> {
  const closed = chat.waitForEvent("close");
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith("/chat.html"))!.close();
  });
  await closed;
}

// The chat BrowserWindow, and every close/hide it emits from here on (a switch must emit none).
const watchChat = (app: ElectronApplication) => app.evaluate(({ BrowserWindow }) => {
  const w = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith("/chat.html"))!;
  const g = globalThis as unknown as { chatEvents: string[] };
  g.chatEvents = [];
  w.on("close", () => g.chatEvents.push("close"));
  w.on("hide", () => g.chatEvents.push("hide"));
});
const chatState = (app: ElectronApplication) => app.evaluate(({ BrowserWindow }) => {
  const all = BrowserWindow.getAllWindows();
  const chats = all.filter((w) => w.webContents.getURL().endsWith("/chat.html"));
  return {
    ids: chats.map((w) => w.id), count: all.length, visible: chats.every((w) => w.isVisible()),
    events: (globalThis as unknown as { chatEvents: string[] }).chatEvents,
  };
});

// #504: a typed chat is written to desktop_chats and its final state survives the close.
test("chat history: a chat is saved through its close", async () => {
  const home = await makeBeanHome();
  const stub = await startStubOpenAI();
  stub.queue({ content: "Hello there!" });
  const app = await launchBean({ HOME: home.homeDir, OPENAI_BASE_URL: stub.url });
  try {
    const chat = await openChat(app);
    await chat.locator(".bean-input--composer").fill("hi bean, plan my week");
    await chat.locator(".bean-send").click();
    await expect(chat.locator(".bean-bubble--bean")).toContainText("Hello there!");
    await closeChat(app, chat);

    const file = dbFile(join(home.homeDir, ".bean"));
    const [row] = listDesktopChats(file);
    expect(row?.title).toBe("hi bean, plan my week");
    const items = JSON.parse(getDesktopChat(file, row!.id)!.itemsJson) as Array<{ kind: string; text?: string }>;
    expect(items.map((it) => it.kind)).toEqual(["user", "reply"]);
    expect(items[1]!.text).toBe("Hello there!");
  } finally {
    await Promise.allSettled([app.close(), stub.close(), home.cleanup()]);
  }
});

// #504: going off the record removes the saved chat, and nothing more is written — not even at close.
test("chat history: incognito removes the chat and blocks the close write", { tag: "@ci" }, async () => {
  const home = await makeBeanHome();
  const stub = await startStubOpenAI();
  stub.queue({ content: "First!" });
  stub.queue({ content: "Second!" });
  const app = await launchBean({ HOME: home.homeDir, OPENAI_BASE_URL: stub.url });
  const file = dbFile(join(home.homeDir, ".bean"));
  try {
    const chat = await openChat(app);
    await chat.locator(".bean-input--composer").fill("remember nothing");
    await chat.locator(".bean-send").click();
    await expect(chat.locator(".bean-bubble--bean")).toContainText("First!");
    await expect.poll(() => listDesktopChats(file).length).toBe(1);

    await chat.locator(".bean-chat-incognito").click();
    await expect(chat.locator(".bean-status", { hasText: "Removed from history" })).toBeVisible();
    await expect.poll(() => listDesktopChats(file).length).toBe(0);
    await chat.locator(".bean-chat-incognito").click(); // toggling back off doesn't resume saving
    await chat.locator(".bean-input--composer").fill("still here");
    await chat.locator(".bean-send").click();
    await expect(chat.locator(".bean-bubble--bean").last()).toContainText("Second!");
    // Cmd+W would end it: the window is tucked instead (#1951).
    await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith("/chat.html"))!.close(); });
    await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith("/chat.html"))?.isVisible())).toBe(false);
    expect(listDesktopChats(file)).toEqual([]);
    await app.close(); // the quit's last look at unread chats has nothing of this one
    expect(await loadMemories(file)).toEqual([]);
    expect(stub.requests).toHaveLength(2);
  } finally {
    await Promise.allSettled([app.close(), stub.close(), home.cleanup()]);
  }
});

// #505/#516: a saved chat survives a relaunch, and picking it in the sidebar restores it inside the
// same window — no close, no hide, no second window.
test("chat history: relaunch, pick the saved chat, transcript restored in the same window", { tag: "@ci" }, async () => {
  const home = await makeBeanHome({ autoMemory: false });
  const stub = await startStubOpenAI();
  stub.queue({ content: "Hello there!" });
  const env = { HOME: home.homeDir, OPENAI_BASE_URL: stub.url };
  let app = await launchBean(env);
  try {
    const first = await openChat(app);
    await first.locator(".bean-input--composer").fill("hi bean, plan my week");
    await first.locator(".bean-send").click();
    await expect(first.locator(".bean-bubble--bean")).toContainText("Hello there!");
    await closeChat(app, first);
    await app.close();
    // A chat whose saved rows can't be read (#1891).
    const file = dbFile(join(home.homeDir, ".bean"));
    const torn = "0b7f3a52-6c1d-4e8f-9a2b-3c4d5e6f7a8b", bytes = '[{"kind":"user","id":"u1","te';
    saveDesktopChat(file, { id: torn, title: "torn chat", itemsJson: bytes });

    app = await launchBean(env);
    const chat = await openChat(app);
    const row = chat.locator(".bean-chat-sidebar-row", { hasText: "hi bean, plan my week" });
    await expect(row).toBeVisible();
    await expect(chat.locator(".bean-bubble")).toHaveCount(0);
    await watchChat(app);
    const before = await chatState(app);
    await row.locator(".bean-chat-sidebar-open").click();
    await expect(chat.locator(".bean-bubble--bean")).toContainText("Hello there!");
    await expect(chat.locator(".bean-chat-sidebar-row--active")).toContainText("hi bean, plan my week");
    await expect(chat.locator(".bean-chat-sidebar-row--active .bean-chat-sidebar-row-delete")).toHaveCount(0);
    await expect(chat.locator(".bean-input--composer")).toBeFocused();
    expect(before).toMatchObject({ ids: [expect.any(Number)], visible: true });
    expect(await chatState(app)).toEqual({ ...before, events: [] });
    // The torn one says so, takes nothing, and is left as it was.
    await chat.locator(".bean-chat-sidebar-row", { hasText: "torn chat" }).locator(".bean-chat-sidebar-open").click();
    const shown = chat.locator(".bean-chat:not([hidden])");
    await expect(shown.locator(".bean-chat-unreadable")).toHaveText("This chat couldn't be read");
    await expect(shown.locator(".bean-input--composer")).not.toBeEditable();
    await closeChat(app, chat);
    expect(getDesktopChat(file, torn)!.itemsJson).toBe(bytes);
  } finally {
    await Promise.allSettled([app.close(), stub.close(), home.cleanup()]);
  }
});

// A fake `claude` on PATH: waits for `flag` (never written = runs until stopped), then reports one
// stream-json result — a delegate without a real CLI.
async function fakeClaude(flag: string): Promise<string> {
  const bin = await mkdtemp(join(tmpdir(), "bean-e2e-bin-"));
  await writeFile(join(bin, "claude"), `#!/bin/sh\nwhile [ ! -f '${flag}' ]; do sleep 0.2; done\necho '{"type":"result","result":"no issues in the PR"}'\n`, "utf8");
  await chmod(join(bin, "claude"), 0o755);
  return bin;
}

// #505/#516/#517: New chat opens empty in place (an unused one leaves no row); a running delegate
// doesn't hold a switch — its chat stays mounted, hidden, its summary lands there, and its row spins
// and then dots. Still the same window throughout.
test("chat history: New chat in place, and a delegate keeps running in a chat switched away from", async () => {
  const flag = join(tmpdir(), `bean-e2e-flag-${process.pid}-${Date.now()}`);
  const bin = await fakeClaude(flag);
  const home = await makeBeanHome({ autoMemory: false, disabledClis: ["codex", "opencode", "agy"] });
  const stub = await startStubOpenAI();
  stub.queue({ content: "First!" });
  const app = await launchBean({ HOME: home.homeDir, OPENAI_BASE_URL: stub.url, PATH: `${bin}:${process.env.PATH ?? ""}` });
  try {
    const chat = await openChat(app);
    const shown = chat.locator(".bean-chat:not([hidden])");
    await shown.locator(".bean-input--composer").fill("first chat");
    await shown.locator(".bean-send").click();
    await expect(shown.locator(".bean-bubble--bean")).toContainText("First!");
    await watchChat(app);
    const before = await chatState(app);
    expect(before).toMatchObject({ ids: [expect.any(Number)], visible: true });
    const firstRow = chat.locator(".bean-chat-sidebar-row", { hasText: "first chat" });

    await chat.locator(".bean-chat-sidebar-new").click();
    await expect(shown.locator(".bean-bubble")).toHaveCount(0);
    await expect(firstRow).toBeVisible();
    await expect(chat.locator(".bean-chat-sidebar-row--active")).toHaveCount(0);
    // Back and forth past the untouched new chat: it never becomes a row.
    await firstRow.locator(".bean-chat-sidebar-open").click();
    await expect(shown.locator(".bean-bubble--bean")).toContainText("First!");
    await expect(chat.locator(".bean-chat-sidebar-row")).toHaveCount(1);
    // `n` opens a New chat, but only when it isn't typed into the composer.
    await shown.locator(".bean-input--composer").focus();
    await chat.keyboard.press("n");
    await expect(shown.locator(".bean-input--composer")).toHaveValue("n");
    await expect(shown.locator(".bean-bubble--bean")).toContainText("First!");
    await shown.locator(".bean-input--composer").fill("");
    await shown.locator(".bean-input--composer").blur();
    await chat.keyboard.press("n");
    await expect(shown.locator(".bean-bubble")).toHaveCount(0);
    await expect(chat.locator(".bean-chat-sidebar-row--active")).toHaveCount(0);

    // #585: ↵ opens a pending card whose Start takes focus; a held Enter presses nothing, a second ↵ runs it.
    await shown.locator(".bean-input--composer").fill("/review");
    await expect(shown.locator(".bean-slash-menu")).toContainText("review-pr"); // catalogs loaded
    await shown.locator(".bean-input--composer").fill("/review-pr now");
    await chat.keyboard.down("Enter");
    const card = shown.locator(".bean-delegate");
    const start = card.getByRole("button", { name: "Delegate" });
    await expect(start).toBeFocused();
    await expect(shown.locator(".bean-bubble--bean")).toContainText("Here's what I'd do:"); // #978: no bare card
    await chat.keyboard.down("Enter"); // still held: a key-repeat, now on the focused Start
    await chat.keyboard.up("Enter");
    await chat.waitForTimeout(300);
    await expect(start).toBeEnabled(); // still pending
    await expect(card.getByRole("button", { name: /stop|cancel/i })).toHaveCount(0);
    await chat.keyboard.press("Enter");
    await expect(card.getByRole("button", { name: /stop|cancel/i })).toBeVisible();
    await expect(shown.locator(".bean-input--composer")).toBeFocused();
    const reviewRow = chat.locator(".bean-chat-sidebar-row", { hasText: "review-pr" });
    await expect(reviewRow).toBeVisible();

    await firstRow.locator(".bean-chat-sidebar-open").click();
    await expect(chat.locator(".bean-memory-review")).toHaveCount(0);
    await expect(shown.locator(".bean-bubble--bean")).toContainText("First!");
    await expect(reviewRow.locator(".bean-chat-sidebar-spinner")).toBeVisible();

    // The avatar's bubble for that delegate opens its (hidden) chat; then back to the first one.
    const taskBubble = (await app.firstWindow()).locator('.bean-bubble[title="Open chat"]');
    await taskBubble.click();
    await expect(chat.locator(".bean-chat-sidebar-row--active")).toContainText("review-pr");
    await expect(shown.locator(".bean-delegate")).toBeVisible();
    await firstRow.locator(".bean-chat-sidebar-open").click();
    await expect(shown.locator(".bean-bubble--bean")).toContainText("First!");

    // The delegate finishes while its chat is hidden: the loopback summary runs there.
    stub.queue({ content: "Summary: the PR is clean." });
    await writeFile(flag, "", "utf8");
    await expect(reviewRow.locator(".bean-chat-sidebar-dot")).toBeVisible();
    await expect(reviewRow.locator(".bean-chat-sidebar-spinner")).toHaveCount(0);
    await expect(shown).not.toContainText("Summary: the PR is clean.");

    await reviewRow.locator(".bean-chat-sidebar-open").click();
    await expect(shown.locator(".bean-bubble--bean").last()).toContainText("Summary: the PR is clean.");
    await expect(reviewRow.locator(".bean-chat-sidebar-dot")).toHaveCount(0);
    await expect(chat.locator(".bean-chat-sidebar-row")).toHaveCount(2);
    expect(await chatState(app)).toEqual({ ...before, events: [] });
  } finally {
    await Promise.allSettled([app.close(), stub.close(), home.cleanup(), rm(bin, { recursive: true, force: true }), rm(flag, { force: true })]);
  }
});

// The active card's "Bean · Claude Code" meta stays one line when hover's ✎ ★ narrow it, and an
// unsent draft (text + agent pick) survives switching to another chat and back.
test("chat history: active card keeps its height on hover; a draft survives a switch", async () => {
  const home = await makeBeanHome({ autoMemory: false, disabledClis: ["codex", "opencode", "agy"] });
  const file = dbFile(join(home.homeDir, ".bean"));
  const a = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
  const b = "2b3c4d5e-6f70-4b8c-9d0e-1f2a3b4c5d6e";
  saveDesktopChat(file, { id: a, title: "a long chat title that is cut short", itemsJson: JSON.stringify([{ kind: "user", id: "u", text: "hi" }, { kind: "reply", id: "r", agent: "claude", text: "ok" }]) });
  saveDesktopChat(file, { id: b, title: "other chat", itemsJson: JSON.stringify([{ kind: "user", id: "u", text: "other" }]) });
  const stub = await startStubOpenAI();
  const bin = await installFakeCli(home.homeDir, "claude");
  const app = await launchBean({ HOME: home.homeDir, OPENAI_BASE_URL: stub.url, PATH: `${bin}:${process.env.PATH ?? ""}` });
  try {
    const chat = await openChat(app);
    await chat.setViewportSize({ width: 900, height: 700 });
    const open = (id: string) => chat.locator(`[data-row="${id}"] .bean-chat-sidebar-open`);
    await open(a).click();
    const card = chat.locator(`[data-row="${a}"]`);
    await expect(card).toHaveClass(/bean-chat-sidebar-row--active/);
    await chat.mouse.move(0, 0);
    const resting = (await card.boundingBox())!.height;
    await card.hover();
    await expect(card.locator(".bean-chat-sidebar-row-rename")).toBeVisible();
    expect((await card.boundingBox())!.height).toBeCloseTo(resting, 1); // layout rounds sub-pixel: 54 vs 54.0000076

    const shown = chat.locator(".bean-chat:not([hidden])");
    await shown.locator(".bean-agent-seg--agent").click();
    await shown.locator(".bean-chip-menu-row", { hasText: "Claude Code" }).first().click();
    await shown.locator(".bean-input--composer").fill("half-typed thought");
    await open(b).click();
    await expect(shown.locator(".bean-input--composer")).toHaveValue("");
    await open(a).click();
    await expect(shown.locator(".bean-input--composer")).toHaveValue("half-typed thought");
    await expect(shown.locator(".bean-agent-chip")).toContainText("Claude Code");
  } finally {
    await Promise.allSettled([app.close(), stub.close(), home.cleanup()]);
  }
});

// #530: the owner's Discord DM, from bean.db's catalog + chatops_turns, shows in the sidebar with its
// badge and opens read-only while no bot runs. #1588: the owner's thread with a live session opens as a desk
// chat linked to it instead (history pulled, its session to Continue live), listed once; its live bubble opens it.
test("chat history: a synced Discord DM lists with its badge and opens read-only without a bot", async () => {
  const home = await makeBeanHome();
  const beanDir = join(home.homeDir, ".bean");
  await writeFile(join(beanDir, "discord.json"), JSON.stringify({ botToken: "t", ownerId: "u1" }));
  const file = dbFile(beanDir);
  new ConversationCatalog(file, "discord").upsert({ conversationId: "dm-1", place: { kind: "dm", title: "DM" }, ownerId: "u1" });
  const store = new ConversationStore(file);
  store.append("dm-1", { role: "user", content: speakerLine("Scen", "sent from my phone") });
  store.append("dm-1", { role: "assistant", content: "Got it on Discord." });
  const session = "0f8c2b1e-1111-4222-8333-944455556666";
  new ConversationCatalog(file, "discord").upsert({ conversationId: "th-1", place: { kind: "thread", title: "Fix CI" }, ownerId: "u1", live: { cli: "claude", sessionId: session } });
  recordDelegateSession(file, { surface: "discord", cli: "claude", sessionId: session, projectPath: home.homeDir, instruction: "fix" });
  store.append("th-1", { role: "user", content: speakerLine("Scen", "fix the build") }, { surface: "discord" });
  const app = await launchBean({ HOME: home.homeDir });
  try {
    const chat = await openChat(app);
    const row = chat.locator(".bean-chat-sidebar-row", { hasText: "DM" });
    await expect(row.locator(".bean-chat-sidebar-badge")).toHaveText("Discord");
    await expect(row.locator(".bean-chat-sidebar-row-delete")).toHaveCount(0);
    await row.locator(".bean-chat-sidebar-open").click();
    const synced = chat.locator(".bean-chat--synced");
    await expect(synced.locator(".bean-bubble--user")).toHaveText(/sent from my phone/);
    await expect(synced.locator(".bean-bubble--bean")).toContainText("Got it on Discord.");
    await expect(synced.locator(".bean-input--composer")).toBeDisabled();
    await expect(synced).toContainText("The Discord bot isn't running");
    await expect(synced).toContainText("Cards, approvals and memory receipts stay in Discord.");
    await expect(synced).toContainText("Read-only here: only your threads with a live session open as desk chats."); // #1588
    await expect(chat.locator(".bean-chat:not([hidden]):not(.bean-chat--synced)")).toHaveCount(0);
    expect(listDesktopChats(file)).toEqual([]);

    // #1588: the live thread adopts.
    const live = chat.locator(".bean-chat-sidebar-row", { hasText: "Fix CI" });
    await expect(live.locator(".bean-chat-sidebar-link")).toHaveAttribute("title", "Opens as a desk chat linked to this thread");
    await live.locator(".bean-chat-sidebar-open").click();
    const shown = chat.locator(".bean-chat:not([hidden]):not(.bean-chat--synced)");
    await expect(shown).toContainText("fix the build");
    await expect(shown).toContainText("Claude Code session from #Fix CI");
    await expect(synced).toHaveCount(0);
    await expect(live).toHaveCount(1);
    await expect(live.locator(".bean-chat-sidebar-badge")).toHaveCount(0);
    // Back on the DM's read-only view, a live bubble for the linked thread opens the desk chat.
    await row.locator(".bean-chat-sidebar-open").click();
    await expect(synced).toHaveCount(1);
    const avatar = await app.firstWindow();
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith("avatar.html"))!.webContents.send("bean:task-status", [
        { id: "live:s1", kind: "live", agent: "claude", name: "Claude Code · #Fix CI · on this Mac", line: "Working…", detail: "", startedAt: Date.now(), state: "running",
          synced: { surface: "discord", conversationId: "th-1" } },
      ]);
    });
    await avatar.locator('.bean-bubble[data-id="live:s1"]').click();
    await expect(synced).toHaveCount(0);
    await expect(shown).toContainText("Claude Code session from #Fix CI");
  } finally {
    await Promise.allSettled([app.close(), home.cleanup()]);
  }
});

// #753: a starred chat sits in Starred with no ✕, outlives the 90-day prune, and unstarring a
// thread past the cutoff lists it under Today.
test("chat history: star pins a chat past the prune; unstar returns it to Today", async () => {
  const home = await makeBeanHome();
  const file = dbFile(join(home.homeDir, ".bean"));
  const id = "7a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
  const seed = (at: Date): void => saveDesktopChat(file, { id, title: "keep me", itemsJson: JSON.stringify([{ kind: "user", id: "a", text: "keep me" }]) }, at);
  seed(new Date());
  const app = await launchBean({ HOME: home.homeDir });
  try {
    let chat = await openChat(app);
    const row = (c: Page) => c.locator(`[data-row="${id}"]`);
    const firstUnder = (c: Page, label: string) => c.locator(`.bean-chat-sidebar-group:has-text("${label}") + [data-row]`);
    await row(chat).hover(); // hidden controls are zero-wide
    await row(chat).locator(".bean-chat-sidebar-row-star").click();
    await expect(firstUnder(chat, "Starred")).toHaveAttribute("data-row", id);
    await expect(row(chat).locator(".bean-chat-sidebar-row-star")).toHaveAttribute("aria-pressed", "true");
    await expect(row(chat).locator(".bean-chat-sidebar-row-delete")).toHaveCount(0);
    await expect(chat.locator(".bean-chat-sidebar-head > span")).toHaveText("All chats · 1");
    await closeChat(app, chat);
    seed(new Date(Date.now() - 100 * 86_400_000)); // the save upsert keeps the star
    chat = await openChat(app);
    await expect(firstUnder(chat, "Starred")).toHaveAttribute("data-row", id);
    await row(chat).hover(); // hidden controls are zero-wide
    await row(chat).locator(".bean-chat-sidebar-row-star").click();
    await expect(firstUnder(chat, "Today")).toHaveAttribute("data-row", id);
    await expect(chat.locator(".bean-chat-sidebar-group", { hasText: "Starred" })).toHaveCount(0);
    await expect(row(chat).locator(".bean-chat-sidebar-row-delete")).toHaveCount(1);
    expect(listDesktopChats(file)).toMatchObject([{ id, starred: false }]);
  } finally {
    await Promise.allSettled([app.close(), home.cleanup()]);
  }
});

// #977: a chat resumed 3 h+ later shows one divider above the new message, sends Bean the core's gap
// marker exactly once (frozen into history on the next turn), and the divider survives a restore.
test("chat history: a 3 h gap renders one time divider and reaches Bean once as a marker", async () => {
  const home = await makeBeanHome({ autoMemory: false });
  const stub = await startStubOpenAI();
  stub.queue({ content: "Welcome back!" });
  stub.queue({ content: "Sure." });
  const file = dbFile(join(home.homeDir, ".bean"));
  const id = "8b2c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5e";
  const then = Date.now() - 5 * 3_600_000;
  saveDesktopChat(file, { id, title: "earlier", itemsJson: JSON.stringify([
    { kind: "user", id: "a", text: "earlier", at: new Date(then).toISOString() },
    { kind: "reply", id: "b", text: "Noted.", at: new Date(then + 1000).toISOString() },
  ]) });
  const app = await launchBean({ HOME: home.homeDir, OPENAI_BASE_URL: stub.url });
  const markers = (req: unknown): number => JSON.stringify(req).match(/\[— \d{4}-\d{2}-\d{2} \d{2}:\d{2} [+-]\d{2}:\d{2} —\]/g)?.length ?? 0;
  try {
    let chat = await openChat(app);
    const shown = (c: Page) => c.locator(".bean-chat:not([hidden])");
    await chat.locator(`[data-row="${id}"] .bean-chat-sidebar-open`).click();
    await expect(shown(chat).locator(".bean-bubble--bean")).toContainText("Noted.");
    await expect(shown(chat).locator(".bean-chat-divider")).toHaveCount(0);
    await chat.locator(".bean-input--composer").fill("back again");
    await chat.locator(".bean-send").click();
    await expect(shown(chat).locator(".bean-bubble--bean").last()).toContainText("Welcome back!");
    await expect(shown(chat).locator(".bean-chat-divider")).toHaveCount(1);
    await expect(shown(chat).locator(".bean-chat-divider + .bean-bubble--user")).toContainText("back again");
    expect(markers(stub.requests[0])).toBe(1);
    await chat.locator(".bean-input--composer").fill("one more");
    await chat.locator(".bean-send").click();
    await expect(shown(chat).locator(".bean-bubble--bean").last()).toContainText("Sure.");
    expect(markers(stub.requests[1])).toBe(1);
    await expect(shown(chat).locator(".bean-chat-divider")).toHaveCount(1);
    await closeChat(app, chat);
    chat = await openChat(app);
    await chat.locator(`[data-row="${id}"] .bean-chat-sidebar-open`).click();
    await expect(shown(chat).locator(".bean-bubble--bean").last()).toContainText("Sure.");
    await expect(shown(chat).locator(".bean-chat-divider")).toHaveCount(1);
  } finally {
    await Promise.allSettled([app.close(), stub.close(), home.cleanup()]);
  }
});

// #762: the open chat renamed by keyboard alone (focus a row, F2, type, Enter) keeps the new title
// through its next saves and the close; a closed chat renames from ✎ too.
test("chat history: rename a chat inline in the sidebar", async () => {
  const home = await makeBeanHome();
  const file = dbFile(join(home.homeDir, ".bean"));
  const closedId = "8b3c4d5e-6f70-4b8c-9d0e-1f2a3b4c5d6e";
  saveDesktopChat(file, { id: closedId, title: "old chat", itemsJson: JSON.stringify([{ kind: "user", id: "a", text: "old chat" }]) });
  const stub = await startStubOpenAI();
  stub.queue({ content: "Hello there!" });
  stub.queue({ content: "Again!" });
  const app = await launchBean({ HOME: home.homeDir, OPENAI_BASE_URL: stub.url });
  try {
    const chat = await openChat(app);
    const composer = chat.locator(".bean-chat:not([hidden]) .bean-input--composer");
    await composer.fill("plan my week");
    await chat.locator(".bean-chat:not([hidden]) .bean-send").click();
    await expect(chat.locator(".bean-bubble--bean")).toContainText("Hello there!");
    const active = chat.locator(".bean-chat-sidebar-row--active");
    await expect(active.locator(".bean-chat-sidebar-title")).toHaveText("plan my week");
    await active.locator(".bean-chat-sidebar-open").focus();
    await chat.keyboard.press("F2");
    const input = chat.locator(".bean-chat-sidebar-rename");
    await expect(input).toBeFocused();
    await chat.keyboard.type("Week plan");
    await chat.keyboard.press("Enter");
    await expect(active.locator(".bean-chat-sidebar-title")).toHaveText("Week plan");
    await expect(active.locator(".bean-chat-sidebar-row-rename")).toBeFocused();
    // The next save (the open chat re-sends its title) keeps the rename.
    await composer.fill("and next week?");
    await chat.locator(".bean-chat:not([hidden]) .bean-send").click();
    await expect(chat.locator(".bean-bubble--bean").last()).toContainText("Again!");
    await expect(active.locator(".bean-chat-sidebar-title")).toHaveText("Week plan");
    // A closed chat: ✎, then Escape cancels and an edit saves.
    const closed = chat.locator(`[data-row="${closedId}"]`);
    await closed.hover();
    await closed.hover(); // hidden controls are zero-wide
    await closed.locator(".bean-chat-sidebar-row-rename").click();
    await chat.keyboard.type("nope");
    await chat.keyboard.press("Escape");
    await expect(closed.locator(".bean-chat-sidebar-title")).toHaveText("old chat");
    await closed.hover(); // hidden controls are zero-wide
    await closed.locator(".bean-chat-sidebar-row-rename").click();
    await chat.keyboard.type("Renamed old");
    await chat.keyboard.press("Enter");
    await expect(closed.locator(".bean-chat-sidebar-title")).toHaveText("Renamed old");
    await closeChat(app, chat);
    expect(Object.fromEntries(listDesktopChats(file).map((t) => [t.title, t.id]))).toMatchObject({ "Week plan": expect.any(String), "Renamed old": closedId });
    const again = await openChat(app);
    await expect(again.locator(`[data-row="${closedId}"] .bean-chat-sidebar-title`)).toHaveText("Renamed old");
    await expect(again.locator(".bean-chat-sidebar-title", { hasText: "Week plan" })).toHaveCount(1);
  } finally {
    await Promise.allSettled([app.close(), stub.close(), home.cleanup()]);
  }
});

// #764: starred chats grouped from the row's Group menu, folded by keyboard (the fold survives a
// restart), renamed with F2; unstarring a member sends it back to its date section and the group
// goes once its last member leaves.
test("chat history: foldable named groups inside Starred", async () => {
  const home = await makeBeanHome();
  const file = dbFile(join(home.homeDir, ".bean"));
  const userDataDir = await mkdtemp(join(tmpdir(), "bean-e2e-userdata-"));
  const [a, b] = ["9c4d5e6f-7081-4c9d-8e0f-2a3b4c5d6e7f", "0d5e6f70-8192-4dae-9f10-3b4c5d6e7f80"];
  for (const [id, title] of [[a, "alpha"], [b, "beta"]] as const) {
    saveDesktopChat(file, { id, title, itemsJson: JSON.stringify([{ kind: "user", id: "a", text: title }]) });
    starDesktopChat(file, id, true);
  }
  const env = { HOME: home.homeDir };
  try {
    const app = await launchBean(env, userDataDir);
    try {
      const chat = await openChat(app);
      const row = (id: string) => chat.locator(`[data-row="${id}"]`);
      const header = chat.locator(".bean-chat-sidebar-group--named");
      await row(a).locator(".bean-chat-sidebar-row-group").selectOption({ label: "New group…" });
      await expect(chat.locator(".bean-chat-sidebar-rename")).toBeFocused();
      await chat.keyboard.type("Work");
      await chat.keyboard.press("Enter");
      await expect(header).toHaveText(/Work\s*1/);
      await expect(row(a).locator(".bean-chat-sidebar-row-group")).toBeFocused();
      await row(b).locator(".bean-chat-sidebar-row-group").selectOption("Work");
      await expect(header).toHaveText(/Work\s*2/);
      // Fold by keyboard: members hide, the count stays.
      await header.focus();
      await chat.keyboard.press("Enter");
      await expect(header).toHaveAttribute("aria-expanded", "false");
      await expect(chat.locator("[data-row]")).toHaveCount(0);
      // F2 renames the folded group; it stays folded.
      await chat.keyboard.press("F2");
      await expect(chat.locator(".bean-chat-sidebar-rename")).toBeFocused();
      await chat.keyboard.press("Meta+A");
      await chat.keyboard.type("Projects");
      await chat.keyboard.press("Enter");
      await expect(header).toHaveText(/Projects\s*2/);
      await expect(header).toHaveAttribute("aria-expanded", "false");
      await expect(header).toBeFocused();
      expect(listDesktopChats(file).map((t) => t.groupName)).toEqual(["Projects", "Projects"]);
    } finally {
      await app.close();
    }
    const restarted = await launchBean(env, userDataDir);
    try {
      const chat = await openChat(restarted);
      const row = (id: string) => chat.locator(`[data-row="${id}"]`);
      const header = chat.locator(".bean-chat-sidebar-group--named");
      await expect(header).toHaveAttribute("aria-expanded", "false");
      await header.click();
      await expect(header).toHaveAttribute("aria-expanded", "true");
      await row(a).hover();
      await row(a).hover(); // hidden controls are zero-wide
      await row(a).locator(".bean-chat-sidebar-row-star").click();
      await expect(chat.locator('.bean-chat-sidebar-group:has-text("Today") + [data-row]')).toHaveAttribute("data-row", a);
      await expect(header).toHaveText(/Projects\s*1/);
      await row(b).locator(".bean-chat-sidebar-row-group").selectOption({ label: "Remove from group" });
      await expect(header).toHaveCount(0);
      await expect(chat.locator('.bean-chat-sidebar-group:has-text("Starred") + [data-row]')).toHaveAttribute("data-row", b);
      expect(Object.fromEntries(listDesktopChats(file).map((t) => [t.id, [t.starred, t.groupName]]))).toEqual({ [a]: [false, null], [b]: [true, null] });
    } finally {
      await restarted.close();
    }
  } finally {
    await Promise.allSettled([home.cleanup(), rm(userDataDir, { recursive: true, force: true })]);
  }
});

// #766: a starred row drags onto a group header (move) or the Starred header (ungroup); a date
// section and the composer refuse it (nothing pasted), no highlight is left, and rows still open.
test("chat history: drag a starred chat between groups", async () => {
  const home = await makeBeanHome();
  const file = dbFile(join(home.homeDir, ".bean"));
  const [a, b, c] = ["1e6f7081-92a3-4bbf-8021-4c5d6e7f8091", "2f708192-a3b4-4cc0-9132-5d6e7f8091a2", "30819203-b4c5-4dd1-8243-6e7f8091a2b3"];
  for (const [id, title] of [[a, "alpha"], [b, "beta"], [c, "gamma"]] as const) {
    saveDesktopChat(file, { id, title, itemsJson: JSON.stringify([{ kind: "user", id: "a", text: title }]) });
  }
  starDesktopChat(file, a, true);
  starDesktopChat(file, b, true);
  groupDesktopChats(file, [a], "Work");
  const groups = () => Object.fromEntries(listDesktopChats(file).map((t) => [t.id, t.groupName]));
  const app = await launchBean({ HOME: home.homeDir });
  try {
    const chat = await openChat(app);
    const row = (id: string) => chat.locator(`[data-row="${id}"]`);
    const work = chat.locator('[data-section="group:Work"]');
    const starred = chat.locator('[data-section="starred"]');
    const composer = chat.locator(".bean-input--composer");
    await expect(row(c)).not.toHaveAttribute("draggable", "true");
    // Onto a date section or the composer: nothing moves, nothing is pasted.
    await row(b).dragTo(chat.locator('[data-section="date:Today"]'));
    await row(b).dragTo(composer);
    await expect(composer).toHaveValue("");
    expect(groups()).toEqual({ [a]: "Work", [b]: null, [c]: null });
    // Onto a group header: it moves there.
    await row(b).dragTo(work);
    await expect(work).toHaveText(/Work\s*2/);
    expect(groups()).toEqual({ [a]: "Work", [b]: "Work", [c]: null });
    // Onto Starred: out of its group.
    await row(a).dragTo(starred);
    await expect(work).toHaveText(/Work\s*1/);
    await expect(chat.locator('[data-section="starred"] + [data-row]')).toHaveAttribute("data-row", a);
    expect(groups()).toEqual({ [a]: null, [b]: "Work", [c]: null });
    await expect(chat.locator(".bean-chat-sidebar-group--drop")).toHaveCount(0);
    // Beside a row: that place in its section, against the time order. Then group headers reorder.
    const order = () => chat.locator("[data-section^='group:'], [data-row]").evaluateAll((els) => els.map((el) => (el as HTMLElement).dataset.section ?? (el as HTMLElement).dataset.row));
    const edge = async (id: string, end: "top" | "bottom") => ({ x: 40, y: end === "top" ? 3 : (await row(id).boundingBox())!.height - 3 });
    await row(a).dragTo(row(b), { targetPosition: await edge(b, "bottom") });
    await expect.poll(order).toEqual(["group:Work", b, a, c]);
    await row(a).dragTo(row(b), { targetPosition: await edge(b, "top") });
    await expect.poll(order).toEqual(["group:Work", a, b, c]);
    await row(b).locator(".bean-chat-sidebar-row-group").selectOption({ label: "New group…" });
    await chat.getByLabel('New group for "beta"').fill("Zoo");
    await chat.keyboard.press("Enter");
    await expect.poll(order).toEqual(["group:Work", a, "group:Zoo", b, c]);
    await chat.locator('[data-section="group:Zoo"]').dragTo(work, { targetPosition: { x: 40, y: 3 } });
    await expect.poll(order).toEqual(["group:Zoo", b, "group:Work", a, c]);
    // Rows still open after the drags.
    await row(a).locator(".bean-chat-sidebar-open").click();
    await expect(chat.locator(".bean-chat-sidebar-row--active")).toHaveAttribute("data-row", a);
  } finally {
    await Promise.allSettled([app.close(), home.cleanup()]);
  }
});

// #767: ⌘-click (or ⌘-Enter on a focused row) puts starred and unstarred chats into an existing group
// in one step (unstarred ones get starred); Escape drops the selection with nothing changed.
test("chat history: multi-select chats into a group", async () => {
  const home = await makeBeanHome();
  const file = dbFile(join(home.homeDir, ".bean"));
  const [a, b, c] = ["41920314-c5d6-4ee2-9354-7f8091a2b3c4", "52a31425-d6e7-4ff3-a465-8091a2b3c4d5", "63b42536-e7f8-4a04-b576-91a2b3c4d5e6"];
  for (const [id, title] of [[a, "alpha"], [b, "beta"], [c, "gamma"]] as const) {
    saveDesktopChat(file, { id, title, itemsJson: JSON.stringify([{ kind: "user", id: "a", text: title }]) });
  }
  starDesktopChat(file, a, true);
  groupDesktopChats(file, [a], "Work");
  starDesktopChat(file, b, true);
  const state = () => Object.fromEntries(listDesktopChats(file).map((t) => [t.id, [t.starred, t.groupName]]));
  const app = await launchBean({ HOME: home.homeDir });
  try {
    const chat = await openChat(app);
    const open = (id: string) => chat.locator(`[data-row="${id}"] .bean-chat-sidebar-open`);
    // Hidden row controls take no width: the title runs to the row's time.
    const widths = await chat.locator(`[data-row="${c}"] > :not(.bean-chat-sidebar-open)`).evaluateAll((els) => els.map((el) => el.getBoundingClientRect().width));
    expect(widths.length).toBeGreaterThan(0);
    expect(widths.every((w) => w === 0)).toBe(true);
    await open(b).click({ modifiers: ["Meta"] });
    await expect(chat.locator(".bean-chat-sidebar-new")).toHaveCount(0);
    await expect(chat.locator(".bean-chat-sidebar-bar-count")).toHaveText("1 selected");
    // Escape drops the selection; nothing changed, the sidebar stays.
    await chat.keyboard.press("Escape");
    await expect(chat.locator(".bean-chat-sidebar-bar")).toHaveCount(0);
    await expect(chat.locator(".bean-chat-sidebar-new")).toHaveCount(1);
    expect(state()).toEqual({ [a]: [true, "Work"], [b]: [true, null], [c]: [false, null] });
    // The open chat counts as picked: opening beta, then ⌘-Enter on gamma, selects both.
    await open(b).click();
    await expect(chat.locator(".bean-chat-sidebar-row--active")).toHaveAttribute("data-row", b);
    await expect(chat.locator(".bean-input--composer")).toBeFocused(); // the opened chat takes focus once it mounts
    await open(c).focus();
    await chat.keyboard.press("Meta+Enter");
    await expect(chat.locator(".bean-chat-sidebar-bar-count")).toHaveText("2 selected");
    await chat.locator('.bean-chat-sidebar-bar input[aria-label="Group name"]').focus();
    await chat.keyboard.type("Work");
    await chat.keyboard.press("Enter");
    const work = chat.locator('[data-section="group:Work"]');
    await expect(work).toHaveText(/Work\s*3/);
    await expect(work).toBeFocused();
    await expect(chat.locator(".bean-chat-sidebar-new")).toHaveCount(1);
    expect(state()).toEqual({ [a]: [true, "Work"], [b]: [true, "Work"], [c]: [true, "Work"] });
  } finally {
    await Promise.allSettled([app.close(), home.cleanup()]);
  }
});

// #601: after the bot's `/new`, the archive joins the sidebar on its push (no reload), reads
// `· archived` and stays read-only even with history; the live row shows the fresh start.
test("chat history: a /new archive lists on push, read-only, and the live row says where it went", async () => {
  const home = await makeBeanHome();
  const beanDir = join(home.homeDir, ".bean");
  await writeFile(join(beanDir, "discord.json"), JSON.stringify({ botToken: "t", ownerId: "u1" }));
  const file = dbFile(beanDir);
  new ConversationCatalog(file, "discord").upsert({ conversationId: "dm-1", place: { kind: "dm", title: "DM" }, ownerId: "u1" });
  const store = new ConversationStore(file);
  store.append("dm-1", { role: "user", content: speakerLine("Scen", "before the fresh start") });
  const app = await launchBean({ HOME: home.homeDir });
  try {
    const chat = await openChat(app);
    const rows = chat.locator(".bean-chat-sidebar-row", { hasText: "DM" });
    await expect(rows).toHaveCount(1);
    expect(store.clear("dm-1")).toBeTruthy();
    // Stands in for the bot's history-change activity, which main forwards as this push.
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith("/chat.html"))!
        .webContents.send("bean:synced-chat-event", { surface: "discord", conversationId: "dm-1" });
    });
    const archived = chat.locator(".bean-chat-sidebar-row", { hasText: "DM · archived" });
    await expect(archived).toHaveCount(1);
    await expect(rows).toHaveCount(2);

    await archived.locator(".bean-chat-sidebar-open").click();
    const synced = chat.locator(".bean-chat--synced");
    await expect(synced.locator(".bean-bubble--user")).toHaveText(/before the fresh start/);
    await expect(synced.locator(".bean-input--composer")).toBeDisabled();
    await expect(synced.locator(".bean-input--composer")).toHaveAttribute("placeholder", "Archived after /new — read only");
    await expect(synced.getByRole("button", { name: "Continue live" })).toHaveCount(0);
    await expect(synced).toContainText("Read-only here: only your threads with a live session open as desk chats."); // #1588

    await rows.filter({ hasNotText: "archived" }).locator(".bean-chat-sidebar-open").click();
    await expect(synced).toContainText("Fresh start — the earlier conversation is in the archived entry.");
  } finally {
    await Promise.allSettled([app.close(), home.cleanup()]);
  }
});

// #697: Continue in Discord needs the app-spawned Discord bot — disabled (with the reason) without it.
test("continue in Discord: the button is disabled while no Discord bot runs", async () => {
  const home = await makeBeanHome();
  const stub = await startStubOpenAI();
  stub.queue({ content: "Hello there!" });
  const app = await launchBean({ HOME: home.homeDir, OPENAI_BASE_URL: stub.url });
  try {
    const chat = await openChat(app);
    await chat.locator(".bean-input--composer").fill("plan my week");
    await chat.locator(".bean-send").click();
    await expect(chat.locator(".bean-bubble--bean")).toContainText("Hello there!");
    const button = chat.locator(".bean-chat:not([hidden]) .bean-chat-continue");
    await expect(button).toBeDisabled();
    await expect(button).toHaveAttribute("title", "Start the Discord bot in Settings first.");
  } finally {
    await Promise.allSettled([app.close(), stub.close(), home.cleanup()]);
  }
});

// #697: a continued chat restores read-only. #1581: a plain Continue's pointer offers Reconnect here — after it the
// composer is back, the chip shows and only the thread's later rows appear; an agent-mode one (an older build's move —
// agent chats link and stay writable since #1587) keeps Open thread.
test("continue in Discord: a plain continued chat reconnects; an agent one too (#1589)", async () => {
  const home = await makeBeanHome();
  const beanDir = join(home.homeDir, ".bean");
  await writeFile(join(beanDir, "discord.json"), JSON.stringify({ botToken: "t", ownerId: "u1" }));
  const file = dbFile(beanDir);
  new ConversationCatalog(file, "discord").upsert({ conversationId: "th-1", place: { kind: "thread", title: "Week plan" }, ownerId: "u1" });
  new ConversationStore(file).append("th-1", { role: "user", content: formatCarriedBlock("user: plan my week\nassistant: Sure", 2) });
  new ConversationStore(file).append("th-1", { role: "assistant", content: "Picked up from the desktop." });
  new ConversationCatalog(file, "discord").upsert({
    conversationId: "th-2", place: { kind: "thread", title: "Agent work" }, ownerId: "u1", live: { cli: "claude", sessionId: "s1" },
  });
  new ConversationStore(file).append("th-2", { role: "assistant", content: "The agent carried on here." });
  const pointer = (id: string, conversationId: string, title: string, text: string) => saveDesktopChat(file, {
    id, title: text,
    itemsJson: JSON.stringify([
      { kind: "user", id: "a", text },
      { kind: "reply", id: "b", text: "Sure" },
      { kind: "continued", id: "c", surface: "discord", conversationId, title },
    ]),
  });
  pointer("6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b", "th-1", "Week plan", "plan my week");
  pointer("7f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b", "th-2", "Agent work", "fix the build");
  const app = await launchBean({ HOME: home.homeDir });
  try {
    const chat = await openChat(app);
    const shown = chat.locator(".bean-chat:not([hidden]):not(.bean-chat--synced)");
    await chat.locator(".bean-chat-sidebar-row", { hasText: "plan my week" }).locator(".bean-chat-sidebar-open").click();
    await expect(shown.locator(".bean-chat-continued")).toContainText("Continued in Discord · Week plan");
    await expect(shown.locator(".bean-input--composer")).toHaveCount(0);
    await expect(shown.locator(".bean-chat-continued").getByRole("button", { name: "View thread" })).toBeVisible();
    await shown.locator(".bean-chat-continued").getByRole("button", { name: "Reconnect here" }).click();
    await expect(shown.locator(".bean-input--composer")).toBeEditable();
    await expect(shown.locator(".bean-chat-continued")).toHaveCount(0);
    // No bot runs here: the chip says so.
    await expect(shown.locator(".bean-chat-linked-chip")).toContainText("#Week plan · Discord offline");
    await expect(shown.locator(".bean-bubble--bean", { hasText: "Picked up from the desktop." })).toHaveCount(1);
    await expect(shown.locator(".bean-bubble--user", { hasText: "plan my week" })).toHaveCount(1);

    await chat.locator(".bean-chat-sidebar-row", { hasText: "fix the build" }).locator(".bean-chat-sidebar-open").click();
    await expect(shown.locator(".bean-chat-continued")).toContainText("Continued in Discord · Agent work");
    await expect(shown.locator(".bean-input--composer")).toHaveCount(0);
    // An agent-mode Continue reconnects too (#1589); no bot runs here, so its session isn't bot-held.
    await shown.locator(".bean-chat-continued").getByRole("button", { name: "Reconnect here" }).click();
    await expect(shown.locator(".bean-input--composer")).toBeEditable();
    await expect(shown.locator(".bean-chat-linked-chip")).toContainText("#Agent work · Discord offline");
    await expect(shown.locator(".bean-bubble--bean", { hasText: "The agent carried on here." })).toHaveCount(1);
    // Not bot-held (no bot runs here): the thread's catalogued session arrives as a row to Continue live.
    await expect(shown.locator(".bean-agent-banner--bot")).toHaveCount(0);
    await expect(shown).toContainText("Claude Code session from #Agent work");
  } finally {
    await Promise.allSettled([app.close(), home.cleanup()]);
  }
});

// #960: sprout posts drain into Home when it's shown — once, with no model turn — and a
// relaunch restores them from the transcript without draining them again.
test("chat history: Home drains pending sprout posts once and restores them after a relaunch", async () => {
  const home = await makeBeanHome({ autoMemory: false });
  const stub = await startStubOpenAI(); // nothing queued: a chat turn would fail the run
  const env = { HOME: home.homeDir, OPENAI_BASE_URL: stub.url };
  const file = dbFile(join(home.homeDir, ".bean"));
  insertHomePost(file, { sprout: "digest", body: "3 PRs merged" });
  insertHomePost(file, { sprout: "inbox", body: "2 new emails" });
  let app = await launchBean(env);
  try {
    let chat = await openChat(app);
    await chat.locator(".bean-chat-sidebar-home .bean-chat-sidebar-open").click();
    await expect(chat.locator(".bean-post-batch summary")).toHaveText("While you were away · 2");
    await expect(chat.locator(".bean-post")).toHaveCount(2);
    await expect.poll(() => listPendingHomePosts(file).length).toBe(0);
    const row = getDesktopChat(file, HOME_THREAD_ID);
    expect((JSON.parse(row!.itemsJson) as Array<{ kind: string }>).map((it) => it.kind)).toEqual(["post", "post"]);
    // Pinned, not a dated row.
    await expect(chat.locator(".bean-chat-sidebar-row")).toHaveCount(0);
    await closeChat(app, chat);
    await app.close();

    app = await launchBean(env);
    chat = await openChat(app);
    await chat.locator(".bean-chat-sidebar-home .bean-chat-sidebar-open").click();
    await expect(chat.locator(".bean-post")).toHaveCount(2);
    await expect(chat.locator(".bean-post").first()).toContainText("3 PRs merged");
    // The boot that puts Home on the main log may sum up what it held; nothing was answered.
    expect(stub.requests.filter((r) => !JSON.stringify(r).includes("Summarize this conversation excerpt"))).toHaveLength(0);
  } finally {
    await Promise.allSettled([app.close(), stub.close(), home.cleanup()]);
  }
});

// #976: Home never rolls over, so it's the chat that sits at the save cap (500 items / 2 MB). Times
// open, scroll and save on a restored full Home, then on the same mount grown past the live bound —
// which trims it back on screen, under the fixed "older messages" line. Timings go to the report.
test("chat history: a full Home opens, scrolls and saves in time; a long-running mount stays bounded", async () => {
  test.setTimeout(180_000);
  const home = await makeBeanHome({ autoMemory: false });
  const stub = await startStubOpenAI();
  const file = dbFile(join(home.homeDir, ".bean"));
  const para = "Bean checked the **build**, merged two PRs and filed a follow-up.\n\n- one\n- two\n\n";
  const text = (i: number): string => `${i}: ${para.repeat(Math.floor(3700 / para.length))}`;
  // 500 items, a rolling summary near the end (as compaction leaves it), so a turn's history stays small.
  const seeded = Array.from({ length: 500 }, (_, i) => (i === 494 ? { kind: "summary", id: `i${i}`, text: "They talked about builds." }
    : { kind: i % 2 ? "reply" : "user", id: `i${i}`, text: text(i) }));
  const itemsJson = JSON.stringify(seeded);
  expect(Buffer.byteLength(itemsJson)).toBeGreaterThan(1.8 * 1024 * 1024);
  saveDesktopChat(file, { id: HOME_THREAD_ID, title: "Home", itemsJson });
  const app = await launchBean({ HOME: home.homeDir, OPENAI_BASE_URL: stub.url });
  const timings: Record<string, number> = {};
  try {
    const chat = await openChat(app);
    const shown = chat.locator(".bean-chat:not([hidden])");
    let t = Date.now();
    await chat.locator(".bean-chat-sidebar-home .bean-chat-sidebar-open").click();
    // Same 15 s as the openMs ceiling below: a slow runner takes >5 s to render the 2 MB Home (#1202).
    await expect(shown.locator(".bean-bubble").last()).toContainText("499:", { timeout: 15_000 });
    timings.openMs = Date.now() - t;
    // 20 jumps top to bottom, one frame each: the mean frame time.
    const scrollFrameMs = (): Promise<number> => chat.evaluate(async () => {
      const el = document.querySelector(".bean-chat:not([hidden]) .bean-chat-scroll") as HTMLElement;
      const frame = (): Promise<void> => new Promise((r) => requestAnimationFrame(() => r()));
      const start = performance.now();
      for (let k = 0; k <= 20; k++) { el.scrollTop = (el.scrollHeight * k) / 20; await frame(); }
      return (performance.now() - start) / 21;
    });
    timings.scrollFrameMs = await scrollFrameMs();
    let n = 0;
    const turn = async (): Promise<void> => {
      stub.queue({ content: `ok ${n}` });
      await shown.locator(".bean-input--composer").fill(`more ${n}`);
      await shown.locator(".bean-send").click();
      await expect(shown.locator(".bean-bubble--bean").last()).toContainText(`ok ${n}`);
      n++;
    };
    // Save: send to the row holding the reply (the 1 s save debounce included). The save trims.
    const timedSave = async (): Promise<number> => {
      const start = Date.now();
      await turn();
      const want = `ok ${n - 1}`;
      await expect.poll(() => getDesktopChat(file, HOME_THREAD_ID)!.itemsJson.includes(want), { timeout: 15_000, intervals: [50] }).toBe(true);
      return Date.now() - start;
    };
    timings.saveMs = await timedSave();
    const saved = JSON.parse(getDesktopChat(file, HOME_THREAD_ID)!.itemsJson) as Array<{ kind: string; text?: string }>;
    expect(saved).toHaveLength(500);
    expect(saved[0]).toMatchObject({ kind: "status", text: "Older messages aren't kept here — Bean remembers what mattered." });
    // Still on screen until the live bound (cap + slack) trims the mount.
    await expect(shown.locator(".bean-bubble").first()).toContainText("0:");
    while (n < 26) await turn();
    await expect(shown.locator(".bean-chat-scroll").getByText("Older messages aren't kept here")).toHaveCount(1);
    await expect(shown.locator(".bean-bubble").first()).not.toContainText(/^0:/);
    timings.longScrollFrameMs = await scrollFrameMs();
    timings.longSaveMs = await timedSave();
    test.info().annotations.push({ type: "timings", description: JSON.stringify(timings) });
    console.log(`full Home timings: ${JSON.stringify(timings)}`);
    // Ceilings only catch a pathological regression; the numbers themselves are the record.
    expect(timings.openMs).toBeLessThan(15_000);
    expect(timings.scrollFrameMs).toBeLessThan(500);
    expect(timings.saveMs).toBeLessThan(15_000);
  } finally {
    await Promise.allSettled([app.close(), stub.close(), home.cleanup()]);
  }
});
