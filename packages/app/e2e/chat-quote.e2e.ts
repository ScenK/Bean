import { test, expect, type ElectronApplication, type Page } from "@playwright/test";
import { launchBean } from "./fixtures/launch-app.js";
import { startTaskChat } from "./fixtures/task-chat.js";
import { makeBeanHome } from "./fixtures/bean-home.js";
import { startStubOpenAI } from "./fixtures/stub-openai.js";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { ConversationStore, MAIN_CONVERSATION_ID, MAIN_CUTOVER_KEY, dbFile, formatRepliedBlock, speakerLine } from "@bean/core";

async function openChat(app: ElectronApplication): Promise<Page> {
  const avatar = await app.firstWindow();
  const [chat] = await Promise.all([
    app.waitForEvent("window"),
    avatar.evaluate(() => (window as unknown as { bean: { openComponent: (k: string) => void } }).bean.openComponent("chat")),
  ]);
  await chat.waitForLoadState("domcontentloaded");
  await startTaskChat(chat);
  return chat;
}

// Reply to an earlier message: hover Reply → the composer strip → the sent bubble's quote, which the
// model reads as a framed context turn (never in the typed text) and which jumps back to the original.
test("chat quote: replying to an earlier message", async () => {
  const home = await makeBeanHome();
  const stub = await startStubOpenAI();
  stub.queue({ content: "Option A is cheaper.\nOption B is faster." });
  stub.queue({ content: "Then go with B." });
  stub.queue({ content: `Padding ${"x ".repeat(1200)}\n\n\`\`\`\nretry()\n\`\`\`\n\n7\\. Move the retry into the scheduler.` });
  stub.queue({ content: "Because it leaks." });
  const app = await launchBean({ HOME: home.homeDir, OPENAI_BASE_URL: stub.url });
  try {
    const chat = await openChat(app);
    const shown = chat.locator(".bean-chat:not([hidden])");
    const composer = shown.locator(".bean-input--composer");
    await composer.fill("which option?");
    await shown.locator(".bean-send").click();
    const reply = shown.locator(".bean-bubble--bean").filter({ hasText: "Option A is cheaper." });
    await expect(reply).toBeVisible();

    await reply.hover();
    await reply.locator(".bean-reaction--reply").click();
    const strip = shown.locator(".bean-quote-draft");
    await expect(strip).toContainText("Replying to Bean");
    await expect(strip).toContainText("Option A is cheaper.");
    await expect(composer).toBeFocused();

    // ✕ (or Esc) cancels; Reply again to keep going.
    await composer.press("Escape");
    await expect(strip).toHaveCount(0);
    await reply.hover();
    await reply.locator(".bean-reaction--reply").click();

    await composer.fill("I care about speed");
    await composer.press("Enter");
    await expect(strip).toHaveCount(0);
    const sent = shown.locator(".bean-bubble--user").filter({ hasText: "I care about speed" });
    await expect(sent.locator(".bean-quote")).toContainText("Option A is cheaper.");
    const short = shown.locator(".bean-bubble--bean").filter({ hasText: "Then go with B." });
    await expect(short).toBeVisible();
    // A reply narrower than the action card: the card starts inside the bubble, never off the pane.
    await short.hover();
    const card = await short.locator(".bean-reactions-card").boundingBox();
    const bubble = await short.boundingBox();
    expect(card!.width).toBeGreaterThan(bubble!.width);
    expect(card!.x).toBeGreaterThanOrEqual(bubble!.x);

    // The time shows beside the hovered bubble only, inside the pane.
    await expect(short.locator(".bean-bubble-time")).toHaveCSS("opacity", "1");
    await expect(sent.locator(".bean-bubble-time")).toHaveCSS("opacity", "0");
    await sent.hover();
    await expect(sent.locator(".bean-bubble-time")).toHaveCSS("opacity", "1");
    await expect(short.locator(".bean-bubble-time")).toHaveCSS("opacity", "0");
    const time = (await sent.locator(".bean-bubble-time").boundingBox())!;
    expect(time.x + time.width).toBeLessThanOrEqual((await sent.boundingBox())!.x);
    expect(time.x).toBeGreaterThanOrEqual((await shown.locator(".bean-chat-scroll").boundingBox())!.x);

    // The second request: the framed quote right before the user's own, untouched words.
    const body = JSON.stringify(stub.requests[1]);
    expect(body).toContain("The user is replying to this earlier message by you (Bean)");
    expect(body).toContain("> Option A is cheaper.\\n> Option B is faster.");
    expect(body.indexOf("> Option B is faster.")).toBeLessThan(body.lastIndexOf("I care about speed"));

    await sent.locator(".bean-quote").click();
    await expect(reply).toHaveClass(/bean-quote-flash/);

    // #1865: Reply quotes just the selected text — a triple-click on the last paragraph runs its range past the time.
    const text = strip.locator(".bean-quote-text");
    const long = shown.locator(".bean-bubble--bean").filter({ hasText: "Move the retry" });
    await composer.fill("review it");
    await composer.press("Enter");
    await long.getByText("Move the retry").click({ clickCount: 3 });
    await long.locator(".bean-reaction--reply").click();
    await expect(text).toHaveText("7. Move the retry into the scheduler.");
    await expect(composer).toBeFocused();
    await composer.fill("why this one?");
    await composer.press("Enter");
    await expect(shown.locator(".bean-bubble--bean").filter({ hasText: "Because it leaks." })).toBeVisible();
    const partial = JSON.stringify(stub.requests[3]);
    expect(partial).toContain("information only");
    expect(partial).toContain("> 7. Move the retry into the scheduler.");
    expect(partial).not.toContain("> Padding");

    // The keyboard reads the selection too, and a code block's "Copied" stays out of it.
    await long.locator(".bean-code").hover();
    await long.locator(".bean-code-copy").click();
    await expect(long.locator(".bean-code-copy")).toHaveText("Copied");
    await long.locator(".bean-md").evaluate((el) => {
      window.getSelection()!.setBaseAndExtent(el.querySelector("pre")!, 0, el.lastElementChild!, 1);
    });
    await long.locator(".bean-reaction--reply").press("Enter");
    await expect(text).toHaveText(/^retry\(\)\s+7\. Move the retry into the scheduler\.$/);
    await composer.press("Escape");

    // Dragged across two messages: the whole message.
    const from = (await short.locator(".bean-md").boundingBox())!;
    const to = (await sent.locator(".bean-bubble-text").boundingBox())!;
    await chat.mouse.move(to.x + 20, to.y + to.height / 2);
    await chat.mouse.down();
    await chat.mouse.move(from.x + 40, from.y + from.height / 2, { steps: 5 });
    await chat.mouse.up();
    expect(await chat.evaluate(() => window.getSelection()!.toString())).toContain("Then");
    await short.hover();
    await short.locator(".bean-reaction--reply").click();
    await expect(text).toHaveText("Then go with B.");
  } finally {
    await app.close();
    await stub.close();
    await home.cleanup();
  }
});

// #1307: a Discord reply-to-message pulled into Home shows its quote caption, and a pulled DM row
// offers Reply like any other bubble — the quote reaches the model through the same framed turn.
test("chat quote: a pulled DM row shows its platform quote and can be replied to", async () => {
  const home = await makeBeanHome({ autoMemory: false });
  const file = dbFile(join(home.homeDir, ".bean"));
  const store = new ConversationStore(file);
  new DatabaseSync(file).prepare("INSERT INTO memory_meta (key, value) VALUES (?, ?)").run(MAIN_CUTOVER_KEY, new Date().toISOString());
  const dm = { surface: "discord" as const };
  store.append(MAIN_CONVERSATION_ID, { role: "user", content: formatRepliedBlock({ fromName: "Bean", byBean: true, text: "Ship it Friday?", at: Date.now() }) }, dm);
  store.append(MAIN_CONVERSATION_ID, { role: "user", content: speakerLine("Scen", "yes, Friday") }, dm);
  store.append(MAIN_CONVERSATION_ID, { role: "assistant", content: "Booked for Friday." }, dm);
  const stub = await startStubOpenAI();
  stub.queue({ content: "Moved to Monday." });
  const app = await launchBean({ HOME: home.homeDir, OPENAI_BASE_URL: stub.url });
  try {
    const chat = await openChat(app);
    await chat.locator(".bean-chat-sidebar-home .bean-chat-sidebar-open").click();
    const shown = chat.locator(".bean-chat:not([hidden])");
    await expect(shown.locator(".bean-dm .bean-bubble--user")).toContainText("yes, Friday");
    await expect(shown.locator(".bean-dm .bean-quote")).toContainText("Ship it Friday?");

    const booked = shown.locator(".bean-bubble--bean").filter({ hasText: "Booked for Friday." });
    await booked.hover();
    await booked.locator(".bean-reaction--reply").click();
    await expect(shown.locator(".bean-quote-draft")).toContainText("Booked for Friday.");
    const composer = shown.locator(".bean-input--composer");
    await composer.fill("make it Monday");
    await composer.press("Enter");
    const sent = shown.locator(".bean-bubble--user").filter({ hasText: "make it Monday" });
    await expect(sent.locator(".bean-quote")).toContainText("Booked for Friday.");
    await expect(shown.locator(".bean-bubble--bean").filter({ hasText: "Moved to Monday." })).toBeVisible();
    const body = JSON.stringify(stub.requests[0]);
    expect(body).toContain("The user is replying to this earlier message by you (Bean)");
    expect(body).toContain("> Booked for Friday.");
    await sent.locator(".bean-quote").click();
    await expect(booked).toHaveClass(/bean-quote-flash/);
  } finally {
    await Promise.allSettled([app.close(), stub.close(), home.cleanup()]);
  }
});
