import { test, expect } from "@playwright/test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { launchBean } from "./fixtures/launch-app.js";
import { makeBeanHome } from "./fixtures/bean-home.js";
import { startStubOpenAI } from "./fixtures/stub-openai.js";

test("proposal (in-chat target): confirming sends the composed prompt in chat", async () => {
  const home = await makeBeanHome({ autoMemory: false });
  // #1673: held while the signal the chat sets below says so.
  await writeFile(join(home.homeDir, ".bean", "routines", "ship.json"), JSON.stringify({
    name: "ship", enabled: true, cron: "0 7 * * 1", steps: [{ kind: "chat", instruction: "ship it" }], sinks: {}, requires: [{ mode: "blockIf", key: "deploy", is: "busy" }],
  }), "utf8");
  const stub = await startStubOpenAI();
  // First request: the model proposes running the "draft-reply" skill (target: chat).
  // Skill fixture written by makeBeanHome().
  stub.queue({
    toolCall: { name: "propose_run", args: { skill: "draft-reply", project: home.projectPath, instruction: "reply to Jane" } },
  });
  // Second request: the follow-up send triggered by confirming an in-chat proposal.
  stub.queue({ content: "Here's a draft reply to Jane." });
  const app = await launchBean({ HOME: home.homeDir, OPENAI_BASE_URL: stub.url });
  try {
    const avatar = await app.firstWindow();
    const [chat] = await Promise.all([
      app.waitForEvent("window"),
      avatar.evaluate(() => (window as unknown as { bean: { openComponent: (k: string) => void } }).bean.openComponent("chat")),
    ]);
    await chat.waitForLoadState("domcontentloaded");
    // A bare open lands on Home: a send before the switch goes to the evicted mount (#1043).
    await expect(chat.locator(".bean-chat-sidebar-home--active")).toBeVisible();
    await chat.locator(".bean-input--composer").fill("draft a reply to Jane");
    await chat.locator(".bean-send").click();

    const card = chat.locator(".bean-card");
    await expect(card).toContainText("draft-reply");
    await card.locator(".bean-btn").first().click(); // "Confirm & run"

    await expect(chat.locator(".bean-status")).toContainText("Running here");
    await expect(chat.locator(".bean-bubble--bean").last()).toContainText("Here's a draft reply to Jane.");

    // #1673: a signal card says what it holds before the tap; the sprout it holds then offers the run past it.
    const ask = async (text: string): Promise<void> => {
      await chat.locator(".bean-input--composer").fill(text);
      await chat.locator(".bean-send").click();
    };
    stub.queue({ toolCall: { name: "propose_signal", args: { action: "set", key: "deploy", value: "busy", ttlMinutes: null } } });
    await ask("mark the deploy busy");
    const signal = chat.locator(".bean-card", { hasText: "deploy" }).last();
    await expect(signal).toContainText("ship");
    await signal.getByRole("button", { name: "Set", exact: true }).click();
    await expect(signal.getByRole("status")).toHaveText("Set");
    stub.queue({ toolCall: { name: "propose_sprout_run", args: { routine: "ship" } } });
    await ask("run ship");
    const ship = chat.locator(".bean-card", { hasText: 'Sprout "ship"' });
    await expect(ship).toContainText("On hold: deploy = busy");
    stub.queue({ content: "Shipped past the hold." });
    stub.queue({ content: "It shipped." }); // the run's brief
    stub.queue({ content: "Ship is done." }); // then the result's own Bean turn
    await ship.getByRole("button", { name: "Run anyway" }).click();
    await expect(ship.getByRole("status")).toHaveText("Finished");
    expect(stub.requests.some((r) => JSON.stringify(r).includes("ship it"))).toBe(true);
    // Before the next ask: that turn would take its queued reply.
    await expect(chat.locator(".bean-bubble--bean").last()).toContainText("Ship is done.");

    // #1762: the same sprout at a set time: the card names it, and the tap schedules it instead of running it.
    const at = new Date(Date.now() + 2 * 3_600_000).toISOString();
    stub.queue({ toolCall: { name: "propose_sprout_run", args: { routine: "ship", at } } });
    await ask("run ship in two hours");
    const timed = chat.locator(".bean-card", { hasText: "Runs once" });
    await expect(timed.getByRole("button")).toHaveText(["Schedule", "Cancel"]);
    await timed.getByRole("button", { name: "Schedule" }).click();
    await expect(chat.locator(".bean-card", { hasText: "Scheduled for" }).getByRole("status")).toContainText("Scheduled");
    const states = JSON.parse(await readFile(join(home.homeDir, ".bean", "routines", ".state.json"), "utf8")) as Record<string, { runOnce?: unknown }>;
    expect(states.ship?.runOnce).toEqual({ at, origin: { surface: "desktop" } });
  } finally {
    await Promise.allSettled([app.close(), stub.close(), home.cleanup()]);
  }
});
