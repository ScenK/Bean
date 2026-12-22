import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, expect, type Page } from "@playwright/test";
import { launchBean } from "./fixtures/launch-app.js";
import { makeBeanHome } from "./fixtures/bean-home.js";
import { startStubOpenAI } from "./fixtures/stub-openai.js";

// #731: a PDF dropped on the Bean-mode composer becomes a chip, is pinned to the chat, and rides
// as an `input_file` on the attaching turn and every turn after it. #1628: a text file does the same as
// fenced text, replaces the PDF, and can be swapped for its path.
test("chat: a dropped PDF, then a text file, is pinned and sent on consecutive turns", async () => {
  const home = await makeBeanHome({ autoMemory: false });
  const stub = await startStubOpenAI();
  stub.queue({ content: "It's a tiny PDF." });
  stub.queue({ content: "Still the same PDF." });
  stub.queue({ content: "Rent stands out." });
  stub.queue({ content: "Still rent." });
  const app = await launchBean({ HOME: home.homeDir, OPENAI_BASE_URL: stub.url });
  try {
    const avatar = await app.firstWindow();
    const [chat] = await Promise.all([
      app.waitForEvent("window"),
      avatar.evaluate(() => (window as unknown as { bean: { openComponent: (k: string) => void } }).bean.openComponent("chat")),
    ]) as [Page, unknown];
    await chat.waitForLoadState("domcontentloaded");
    // Drop only once the window has switched to Home — a drop before it pins the evicted blank mount (#1043).
    await expect(chat.locator(".bean-chat-sidebar-home--active")).toBeVisible();
    const composer = chat.locator(".bean-input--composer");
    await composer.evaluate((el) => {
      const dt = new DataTransfer();
      dt.items.add(new File(["%PDF-1.4\n%%EOF\n"], "report.pdf", { type: "application/pdf" }));
      el.dispatchEvent(new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true }));
    });
    await expect(chat.locator(".bean-chat-pending-file")).toContainText("report.pdf");
    await expect(chat.getByRole("button", { name: "Remove report.pdf" })).toBeVisible();

    await composer.fill("what is this?");
    await composer.press("Enter");
    await expect(chat.locator(".bean-bubble--user .bean-chat-file")).toContainText("report.pdf");
    await expect(chat.locator(".bean-bubble--bean").last()).toContainText("It's a tiny PDF.");
    await composer.fill("and again?");
    await composer.press("Enter");
    await expect(chat.locator(".bean-bubble--bean").last()).toContainText("Still the same PDF.");

    const files = stub.requests.map((body) => JSON.stringify(body).match(/"type":"input_file","filename":"report\.pdf","file_data":"data:application\/pdf;base64,/g)?.length ?? 0);
    expect(files).toEqual([1, 1]);
    // Only the attaching turn shows the file chip; the pin stays on the composer.
    await expect(chat.locator(".bean-bubble--user .bean-chat-file")).toHaveCount(1);
    await expect(chat.locator(".bean-chat-pending-file")).toContainText("report.pdf");

    // A file input gives the File a real path on disk, as a Finder drop does.
    const csv = join(home.homeDir, "budget.csv");
    await writeFile(csv, "item,cost\nrent,900\n");
    await chat.evaluate(() => { document.body.append(Object.assign(document.createElement("input"), { type: "file", id: "e2e-file" })); });
    await chat.locator("#e2e-file").setInputFiles(csv);
    await composer.evaluate((el) => {
      const dt = new DataTransfer();
      dt.items.add((document.getElementById("e2e-file") as HTMLInputElement).files![0]!);
      el.dispatchEvent(new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true }));
    });
    const chip = chat.locator(".bean-chat-pending-file");
    await expect(chip).toContainText("budget.csv");
    await composer.fill("what stands out?");
    await composer.press("Enter");
    await expect(chat.locator(".bean-bubble--bean").last()).toContainText("Rent stands out.");
    await composer.fill("sure?");
    await composer.press("Enter");
    await expect(chat.locator(".bean-bubble--bean").last()).toContainText("Still rent.");
    const texts = stub.requests.map((body) => JSON.stringify(body).includes("<<<\\nitem,cost\\nrent,900\\n\\n>>>"));
    expect(texts).toEqual([false, false, true, true]);
    await chip.getByRole("button", { name: "Use path instead" }).click();
    await expect(chip).toHaveCount(0);
    await expect(composer).toHaveValue(/budget\.csv $/);
  } finally {
    await Promise.allSettled([app.close(), stub.close(), home.cleanup()]);
  }
});
