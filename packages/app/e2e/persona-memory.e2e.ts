import { test, expect } from "@playwright/test";
import { launchBean } from "./fixtures/launch-app.js";
import { makeBeanHome } from "./fixtures/bean-home.js";
import { startStubOpenAI } from "./fixtures/stub-openai.js";
import { appendMemories, dbFile, loadMemories, type Memory } from "@bean/core";
import { join } from "node:path";

// #651: Persona groups memory into You (with the "N of 15 always on" header), categories,
// Uncategorized, Channels (by source), Others (🔒 member rows, legacy "Name:" rows) and Projects;
// moving a row and renaming a heading persist across reopening the window.
test("persona memory: categorized sections, move a row, rename a heading", async () => {
  const home = await makeBeanHome();
  const file = dbFile(join(home.homeDir, ".bean"));
  const at = (i: number): string => new Date(Date.UTC(2026, 7, 1, 0, i)).toISOString();
  const you: Memory[] = Array.from({ length: 16 }, (_, i) => ({
    id: `y${i}`, text: `You fact ${String(i).padStart(2, "0")}`, category: "You", createdAt: at(i),
  }));
  await appendMemories(file, [
    ...you,
    { id: "w1", text: "Uses zed at work", category: "Work", context: "laptop editor setup", createdAt: at(20) },
    { id: "n1", text: "Likes tea", createdAt: at(21) },
    { id: "c0", text: "Kim: deploys at noon", sourceId: "discord:42", sourceTitle: "old title", createdAt: at(19) },
    { id: "c1", text: "Sam: prefers rebase", sourceId: "discord:42", sourceTitle: "#eng", createdAt: at(22) },
    { id: "m1", text: "Alex's birthday is May 1", subjectId: "alex", createdAt: at(23) },
    { id: "l1", text: "Jo: ships on Fridays", createdAt: at(24) },
  ]);
  const stub = await startStubOpenAI();
  const app = await launchBean({ HOME: home.homeDir, OPENAI_BASE_URL: stub.url });
  try {
    const avatar = await app.firstWindow();
    const open = async () => {
      const [win] = await Promise.all([
        app.waitForEvent("window"),
        avatar.evaluate(() => (window as unknown as { bean: { openComponent: (k: string) => void } }).bean.openComponent("persona")),
      ]);
      await win.waitForLoadState("domcontentloaded");
      return win;
    };
    let persona = await open();
    const item = (id: string) => persona.locator(`.bean-memory-item[data-memory-id="${id}"]`);

    await expect(persona.getByText("You · 15 of 15 always on")).toBeVisible();
    await expect(persona.locator(".bean-memory-item--dim")).toHaveCount(1);
    await expect(item("y0")).toHaveClass(/bean-memory-item--dim/);
    await expect(persona.getByText("Uncategorized")).toBeVisible();

    const channel = persona.locator(".bean-memory-channel");
    await expect(channel).toHaveCount(1);
    await expect(channel.locator("summary")).toContainText("#eng");
    await channel.locator("summary").click();
    await expect(channel.locator(".bean-memory-input")).toHaveCount(2);
    await expect(item("c1")).toHaveCount(1); // only under Channels

    await expect(item("m1").locator(".bean-memory-private")).toHaveText("🔒");
    await expect(item("l1").locator(".bean-memory-cat")).toHaveCount(0); // Others: no category input
    // #858: a row with a context shows it as a muted re: line; one without shows nothing extra.
    await expect(item("w1").locator(".bean-memory-context")).toHaveText("re: laptop editor setup");
    await expect(item("n1").locator(".bean-memory-context")).toHaveCount(0);

    // Move "Likes tea" into a new category, then rename that heading.
    // Typed key by key: each keystroke must keep focus (the row regroups only on commit).
    await item("n1").locator(".bean-memory-cat").pressSequentially("Food");
    await expect(item("n1").locator(".bean-memory-cat")).toBeFocused();
    await item("n1").locator(".bean-memory-cat").press("Enter");
    const foodHeading = persona.getByRole("textbox", { name: "Rename category Food" });
    await expect(foodHeading).toHaveValue("Food");
    await foodHeading.fill("Drinks");
    await foodHeading.press("Enter");
    await expect(persona.getByRole("textbox", { name: "Rename category Drinks" })).toBeVisible();
    await expect.poll(async () => (await loadMemories(file)).find((m) => m.id === "n1")?.category).toBe("Drinks");

    const closed = persona.waitForEvent("close");
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes("persona"))!.close();
    });
    await closed;
    persona = await open();
    await expect(persona.getByRole("textbox", { name: "Rename category Drinks" })).toBeVisible();
    await expect(item("n1").locator(".bean-memory-cat")).toHaveValue("Drinks");
    await expect(persona.getByText("Uncategorized")).toHaveCount(0);

    // #858: a word only in the context finds the row.
    const search = persona.getByRole("searchbox", { name: "Search memories" });
    await search.fill("laptop");
    await expect(persona.locator(".bean-memory-input")).toHaveCount(1);
    await expect(item("w1")).toHaveCount(1);
    // Search keeps working across sections.
    await search.fill("rebase");
    await expect(persona.locator(".bean-memory-input")).toHaveCount(1);
    // The bulk forget takes the whole source, not just the rows the search shows — and says how many (#1846).
    await persona.locator(".bean-memory-channel summary").click(); // reopened window: the group starts collapsed
    const fromChannel = async () => (await loadMemories(file)).filter((m) => m.sourceId === "discord:42");
    const before = await fromChannel();
    await persona.locator(".bean-memory-channel").getByRole("button", { name: "Forget all 2 from here" }).click();
    await expect.poll(async () => (await fromChannel()).length).toBe(0);
    const line = persona.locator(".bean-memory-forgot");
    await expect(line).toContainText("Forgot 2 facts from #eng");
    await line.getByRole("button", { name: "Undo" }).click();
    await expect(line).toHaveCount(0);
    expect(await fromChannel()).toEqual(before);
  } finally {
    await Promise.allSettled([app.close(), stub.close(), home.cleanup()]);
  }
});
