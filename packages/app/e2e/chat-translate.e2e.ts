import { test, expect, type ElectronApplication, type Page } from "@playwright/test";
import { DatabaseSync } from "node:sqlite";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ConversationStore, MAIN_CONVERSATION_ID, MAIN_CUTOVER_KEY, dbFile, insertHomePost, speakerLine } from "@bean/core";
import { launchBean } from "./fixtures/launch-app.js";
import { startTaskChat } from "./fixtures/task-chat.js";
import { makeBeanHome } from "./fixtures/bean-home.js";
import { startStubOpenAI } from "./fixtures/stub-openai.js";

async function openChat(app: ElectronApplication): Promise<Page> {
  const avatar = await app.firstWindow();
  const [chat] = await Promise.all([
    app.waitForEvent("window"),
    avatar.evaluate(() => (window as unknown as { bean: { openComponent: (k: string) => void } }).bean.openComponent("chat")),
  ]);
  await chat.waitForLoadState("domcontentloaded");
  await expect(chat.locator(".bean-chat-sidebar-home")).toHaveClass(/bean-chat-sidebar-home--active/);
  return chat;
}

// #1323: Translate on a bubble's hover bar shows a transient card under it (Home post + DM rows, a
// reply with a table and a file:/// link, a user bubble), toggles it off, maps a failure to copy with
// Try again, drops a hidden call's late answer, and never reaches desktop_chats or the next turn.
// #1847: Copy beside it, and on a code block.
test("chat translate: cards under every bubble kind, retry, stale drop, never saved or sent", async () => {
  const home = await makeBeanHome({ autoMemory: false });
  const file = dbFile(join(home.homeDir, ".bean"));
  const store = new ConversationStore(file);
  new DatabaseSync(file).prepare("INSERT INTO memory_meta (key, value) VALUES (?, ?)").run(MAIN_CUTOVER_KEY, new Date().toISOString());
  store.append(MAIN_CONVERSATION_ID, { role: "user", content: speakerLine("Scen", "明天开会吗？") }, { surface: "discord" });
  store.append(MAIN_CONVERSATION_ID, { role: "assistant", content: "Yes, at ten." }, { surface: "discord" });
  insertHomePost(file, { sprout: "digest", body: "Three PRs merged." });
  const notes = join(home.homeDir, "notes.md");
  await writeFile(notes, "# notes\n", "utf8");
  const stub = await startStubOpenAI();
  const app = await launchBean({ HOME: home.homeDir, OPENAI_BASE_URL: stub.url });
  try {
    const chat = await openChat(app);
    const shown = chat.locator(".bean-chat:not([hidden])");
    const translate = async (bubble: ReturnType<Page["locator"]>): Promise<void> => {
      await bubble.hover();
      await bubble.locator(".bean-reaction--translate").click();
    };

    // Home: a sprout post and the bean DM row stack their card in the row; the owner's DM line keeps
    // it inside .bean-dm, above "via Discord".
    const post = shown.locator(".bean-post").filter({ hasText: "Three PRs merged." });
    stub.queue({ content: "合并了三个 PR。" });
    await translate(post);
    const postCard = shown.locator(".bean-chat-stack", { has: chat.locator(".bean-post") }).locator(".bean-translation");
    await expect(postCard).toContainText("合并了三个 PR。");
    await expect(postCard).toContainText("✓ Translated by Bean");
    const dmUser = shown.locator(".bean-dm .bean-bubble--user");
    stub.queue({ content: "Meeting tomorrow?" });
    await translate(dmUser);
    await expect(shown.locator(".bean-dm .bean-translation")).toContainText("Meeting tomorrow?");
    expect(await shown.locator(".bean-dm .bean-translation").evaluate((el) => el.nextElementSibling?.className)).toBe("bean-dm-via");
    const dmBean = shown.locator(".bean-bubble--bean").filter({ hasText: "Yes, at ten." });
    stub.queue({ content: "是的，十点。" });
    await translate(dmBean);
    await expect(shown.locator(".bean-chat-stack", { has: chat.locator(".bean-bubble--bean", { hasText: "Yes, at ten." }) }).locator(".bean-translation")).toContainText("是的，十点。");
    expect(JSON.stringify(stub.requests[0])).toContain("Three PRs merged.");
    expect(JSON.stringify(stub.requests[0])).toContain('"tools":[]');

    await startTaskChat(chat);
    const composer = shown.locator(".bean-input--composer");
    stub.queue({ content: `| Item | State |\n|---|---|\n| build | green |\n\nSee [the notes](file://${notes}).` });
    await composer.fill("status?");
    await composer.press("Enter");
    const reply = shown.locator(".bean-bubble--bean").filter({ hasText: "build" });
    await expect(reply).toBeVisible();
    const replyCard = shown.locator(".bean-chat-stack", { has: chat.locator(".bean-bubble--bean", { hasText: "build" }) }).locator(".bean-translation");

    // A table and a file:/// link survive, and the link opens the in-chat preview.
    stub.queue({ content: `| 项目 | 状态 |\n|---|---|\n| 构建 | 通过 |\n\n见[笔记](file://${notes})。` });
    await translate(reply);
    await expect(replyCard.locator("table")).toContainText("构建");
    await expect(reply.locator(".bean-reaction--translate")).toHaveAttribute("aria-pressed", "true");
    await replyCard.locator("a", { hasText: "笔记" }).click();
    await expect(chat.locator(".bean-file-preview")).toBeVisible();
    await chat.keyboard.press("Escape");
    await expect(chat.locator(".bean-file-preview")).toHaveCount(0);
    // A second click hides it.
    await translate(reply);
    await expect(replyCard).toHaveCount(0);
    await expect(reply.locator(".bean-reaction--translate")).toHaveAttribute("aria-pressed", "false");

    // A failure shows fixed copy and one-click Try again.
    const user = shown.locator(".bean-bubble--user").filter({ hasText: "status?" });
    // A user bubble's card is its next sibling (no wrapper), right-aligned.
    const userCard = shown.locator('.bean-bubble--user:has-text("status?") + .bean-translation--user');
    stub.queue({ content: "" });
    await translate(user);
    await expect(userCard).toContainText("Couldn't translate.");
    stub.queue({ content: "状态？" });
    await userCard.locator(".bean-status-action", { hasText: "Try again" }).click();
    await expect(userCard).toContainText("状态？");

    // Hidden mid-flight, then shown again: the slow first answer never lands.
    stub.queue({ content: "STALE 过期", delayMs: 1500 });
    await translate(reply);
    await expect(replyCard).toContainText("Translating…");
    await reply.locator(".bean-reaction--translate").click();
    await expect(replyCard).toHaveCount(0);
    stub.queue({ content: "FRESH 新的" });
    await reply.locator(".bean-reaction--translate").click();
    await expect(replyCard).toContainText("FRESH 新的");
    await chat.waitForTimeout(2000);
    await expect(replyCard).toContainText("FRESH 新的");
    await expect(shown.locator(".bean-translation", { hasText: "STALE" })).toHaveCount(0);

    // The next turn's model history and the saved chat carry none of it.
    const thanks = `You're welcome.\n\n\`\`\`sh\necho ${"long ".repeat(60)}end\n\`\`\``;
    stub.queue({ content: thanks });
    await composer.fill("thanks");
    await composer.press("Enter");
    await expect(shown.locator(".bean-bubble--bean").filter({ hasText: "You're welcome." })).toBeVisible();
    const last = JSON.stringify(stub.requests.at(-1));
    expect(last).toContain("thanks");
    for (const t of ["FRESH", "构建", "状态？"]) expect(last).not.toContain(t);
    const saved = (): string => JSON.stringify(new DatabaseSync(file).prepare("SELECT items_json FROM desktop_chats").all());
    await expect.poll(saved).toContain("You're welcome.");
    for (const t of ["FRESH", "构建", "状态？", "合并了三个"]) expect(saved()).not.toContain(t);

    // Copy (#1847): the message's Markdown, or one block's code; its button stays put as the code scrolls.
    // The clipboard is a stand-in, so a local run never overwrites the developer's own.
    await chat.evaluate(() => {
      const w = window as unknown as { copied: string[] };
      w.copied = [];
      navigator.clipboard.writeText = async (t) => { w.copied.push(t); };
    });
    const answer = shown.locator(".bean-bubble--bean").filter({ hasText: "You're welcome." });
    await answer.hover();
    await answer.locator(".bean-reaction--copy").click();
    await expect(answer.locator(".bean-reaction--copy")).toHaveText("Copied");
    const copyCode = answer.locator(".bean-code-copy");
    await answer.locator("pre").evaluate((el) => { el.scrollLeft = el.scrollWidth; });
    expect(await answer.locator("pre").evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
    await answer.locator("pre").hover();
    await expect(copyCode).toHaveCSS("opacity", "1");
    const [box, button] = [(await answer.locator("pre").boundingBox())!, (await copyCode.boundingBox())!];
    expect(button.x).toBeGreaterThan(box.x);
    expect(button.x + button.width).toBeLessThanOrEqual(box.x + box.width);
    await copyCode.click();
    await expect(copyCode).toHaveText("Copied");
    expect(await chat.evaluate(() => (window as unknown as { copied: string[] }).copied)).toEqual([thanks, `echo ${"long ".repeat(60)}end`]);
  } finally {
    await Promise.allSettled([app.close(), stub.close(), home.cleanup()]);
  }
});
