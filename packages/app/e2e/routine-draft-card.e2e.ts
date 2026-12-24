import { test, expect } from "@playwright/test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { launchBean } from "./fixtures/launch-app.js";
import { makeBeanHome } from "./fixtures/bean-home.js";
import { startStubOpenAI } from "./fixtures/stub-openai.js";

// #982: a watch commitment drafted in the desktop chat → lead-in + card → Save writes an enabled
// sprout with its default end, the owner's ask and feedBrain, through the real IPC guard.
test("sprout draft card: a commitment shows when it stops; Save writes it on with until, ask and feedBrain", async () => {
  const home = await makeBeanHome({ autoMemory: false });
  const beanDir = join(home.homeDir, ".bean");
  const draft = {
    name: "album-watch", description: '"tell me when the album is out" — asked Nov 20, 2026', enabled: true,
    cron: "0 9 * * *", webSearch: true, feedBrain: true,
    steps: [{ kind: "chat", id: "check", instruction: "Is the album out? Search the web.",
      route: { paths: [{ when: "found", goto: "done" }, { when: "nothing", goto: "quiet" }] } }],
    sinks: {},
  };
  await writeFile(join(beanDir, "routines", "deployer.json"), JSON.stringify({
    name: "deployer", group: "Ops", enabled: true, cron: "0 7 * * 1", steps: [{ kind: "chat", instruction: "ship it" }], sinks: {},
  }), "utf8");
  const stub = await startStubOpenAI();
  stub.queue({ toolCall: { name: "propose_routine", args: { json: JSON.stringify(draft) } } });
  const app = await launchBean({ HOME: home.homeDir, OPENAI_BASE_URL: stub.url });
  try {
    const avatar = await app.firstWindow();
    const [chat] = await Promise.all([
      app.waitForEvent("window"),
      avatar.evaluate(() => (window as unknown as { bean: { openComponent: (k: string) => void } }).bean.openComponent("chat")),
    ]);
    await chat.waitForLoadState("domcontentloaded");
    await chat.locator(".bean-input--composer").fill("watch for the album, tell me when it's out");
    await chat.locator(".bean-send").click();

    const card = chat.locator(".bean-routine-draft");
    await expect(card).toContainText("album-watch");
    await expect(card).toContainText("Watch for");
    await expect(card).toContainText("tell me when the album is out");
    await expect(card).toContainText("Every day at 9:00 AM");
    await expect(card).toContainText("Seeds & check-ins (your chat with Bean");
    await expect(card).toContainText(/Stops.*or sooner if found/);

    await card.getByRole("button", { name: "Save" }).click();
    await expect(chat.locator(".bean-status").last()).toContainText('Saved sprout "album-watch" — it\'s on.');
    await expect(card.getByRole("status")).toHaveText("Saved");
    await expect(card.getByRole("button")).toHaveCount(0);

    const saved = JSON.parse(await readFile(join(beanDir, "routines", "album-watch.json"), "utf8")) as Record<string, unknown>;
    expect(saved).toMatchObject({ enabled: true, description: draft.description, feedBrain: true, sinks: {} });
    expect(saved.until).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    // #1695: a replacement lists a setting the draft dropped, before Save.
    const [step] = draft.steps;
    await writeFile(join(beanDir, "routines", "album-watch.json"), JSON.stringify({ ...saved, steps: [{ ...step, model: "model-a" }] }), "utf8");
    stub.queue({ toolCall: { name: "propose_routine", args: { json: JSON.stringify({ ...draft, until: saved.until }) } } });
    await chat.locator(".bean-input--composer").fill("search again tomorrow too");
    await chat.locator(".bean-send").click();
    const edit = chat.locator(".bean-routine-draft").last();
    const changes = edit.getByRole("region", { name: "What changes" });
    await expect(changes).toContainText("Step 1 model: model-a → default");
    await expect(changes).toContainText("Nothing else changes.");
    await expect(changes.locator(".bean-routine-change")).toHaveCount(1);
    await edit.getByRole("button", { name: "Cancel" }).click();

    // #1673: a group pause lists the sprouts it stops; Cancel leaves them running.
    for (const [button, settled] of [["Cancel", "Cancelled"], ["Pause", "Paused"]] as const) {
      stub.queue({ toolCall: { name: "propose_group_pause", args: { action: "pause", group: "Ops", until: null } } });
      await chat.locator(".bean-input--composer").fill("pause Ops");
      await chat.locator(".bean-send").click();
      const pause = chat.locator(".bean-card", { hasText: "Ops" }).last();
      await expect(pause).toContainText("deployer");
      await pause.getByRole("button", { name: button, exact: true }).click();
      await expect(pause.getByRole("status")).toHaveText(settled);
      const holds = await chat.evaluate(() => (window as unknown as { bean: { boardList: (q: object) => Promise<{ items: { group: string }[] }> } }).bean.boardList({ section: "groups" }));
      expect(holds.items.map((h) => h.group)).toEqual(button === "Pause" ? ["Ops"] : []);
    }
  } finally {
    await Promise.allSettled([app.close(), stub.close(), home.cleanup()]);
  }
});
