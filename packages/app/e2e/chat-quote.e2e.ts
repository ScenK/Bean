import { test, expect, type ElectronApplication, type Page } from "@playwright/test";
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

    // The second request: the framed quote right before the user's own, untouched words.
    const body = JSON.stringify(stub.requests[1]);
    expect(body).toContain("The user is replying to this earlier message by you (Bean)");
    expect(body).toContain("> Option A is cheaper.\\n> Option B is faster.");
    expect(body.indexOf("> Option B is faster.")).toBeLessThan(body.lastIndexOf("I care about speed"));

    await sent.locator(".bean-quote").click();
    await expect(reply).toHaveClass(/bean-quote-flash/);
  } finally {
    await app.close();
    await stub.close();
    await home.cleanup();
  }
});
