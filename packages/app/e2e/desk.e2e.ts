import { test, expect, type Page } from "@playwright/test";
import { join } from "node:path";
import { appendMemories, dbFile } from "@bean/core";
import { launchBean } from "./fixtures/launch-app.js";
import { makeBeanHome, seedWorks } from "./fixtures/bean-home.js";
import { startStubOpenAI } from "./fixtures/stub-openai.js";

type Bean = { bean: Window["bean"] };

/** #1787: the video plays, seeks and pauses. */
async function playsAndSeeks(win: Page): Promise<void> {
  const video = win.locator("video.bean-work-media");
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState), { timeout: 15_000 }).toBeGreaterThanOrEqual(2);
  expect(await video.evaluate(async (v: HTMLVideoElement) => {
    const sought = new Promise((r) => v.addEventListener("seeked", r, { once: true }));
    v.currentTime = 1;
    await sought;
    const at = v.currentTime;
    v.muted = true;
    await v.play();
    const playing = !v.paused;
    v.pause();
    return [at, playing, v.paused];
  })).toEqual([1, true, true]);
}

// #1786: real works through the real core: every state's line and actions, one action of each kind, and
// the layout down to the narrowest window. #1787: a work's page: look at the result, send it back, accept, undo. The rows' own logic is in __test__/desk*.test.ts.
test("dashboard: the Desk shows work in every state, acts on it, stacks at 320 px, and opens work to accept or send back; Remembered's Forget reaches Persona", async () => {
  test.setTimeout(90_000);
  const home = await makeBeanHome();
  await seedWorks(home);
  const stub = await startStubOpenAI();
  const now = new Date().toISOString();
  await appendMemories(dbFile(join(home.homeDir, ".bean")), [
    { id: "today", text: "Only in staging", context: "deploy cluster", createdAt: now },
    { id: "member", text: "Alice's private fact", subjectId: "discord:alice", createdAt: now },
    { id: "old", text: "An old fact", createdAt: "2026-08-01T00:00:00.000Z" },
  ]);
  const app = await launchBean({ HOME: home.homeDir, OPENAI_BASE_URL: stub.url, TZ: "UTC" });
  try {
    const avatar = await app.firstWindow();
    const [win] = await Promise.all([app.waitForEvent("window"), avatar.evaluate(() => (window as unknown as Bean).bean.openComponent("dashboard"))]);
    await expect(win.locator(".bean-desk-heading")).toHaveText("14 things need you");
    await expect(win.locator(".bean-desk-sub")).toContainText("Work is tracked from ");

    const waiting = win.locator('[data-section="waiting"] .bean-desk-wait');
    const rows = await waiting.evaluateAll((els) => els.map((el) => [
      el.querySelector(".bean-desk-title")!.textContent, el.querySelector(".bean-desk-word")!.textContent,
      [...el.querySelectorAll(".bean-desk-line")].map((l) => l.textContent).join(" | "), [...el.querySelectorAll(".bean-desk-actions > *")].map((b) => b.textContent).join(", "),
    ]));
    expect(rows).toEqual([
      ["Asked with a ticket", "Needs your answer", "weekly has 3 questions", "Open the ticket"],
      ["Asked without one", "Needs your answer", "weekly has 1 question", "Open"],
      ["Stalled", "Stalled", expect.stringMatching(/^Nothing has picked this up for 2 days\. Last: weekly finished \w+ \d+, \d\d:\d\d\.$/), "Open"],
      ["Checked", "Stopped by a check", "Review said no", "Open"],
      ["Cancelled", "Cancelled", "Removed from weekly's queue", "Close without finishing"],
      ["Not handed on", "Not handed on", "held is off", "Close without finishing"],
      ["Failed", "Failed", "Review failed: The registry can't be reached", "Retry, Open"],
      ["Interrupted", "Interrupted", "Bean stopped before this finished. Nothing was re-run.", "Retry, Open"],
      ["Stopped", "Stopped", "You stopped this at step 2", "Retry, Close without finishing"],
      ["Accept me", "Ready to accept", "What this run found. | 1 still open: #11", "Review"],
    ]);
    await expect(win.getByRole("button", { name: /4 reports to read, oldest / })).toBeVisible();

    const moving = win.locator('[data-section="moving"]');
    await expect(moving.locator(".bean-desk-row", { hasText: "Task 1 for held" })).toContainText("On hold: needs quota = ok (never set)");
    await expect(moving.locator(".bean-desk-row", { hasText: "Task 1 for held" }).locator(".bean-desk-actions button")).toHaveText(["Run anyway"]);
    await expect(moving.locator(".bean-desk-row", { hasText: "Task 2 for off" })).toContainText("off is turned off, so this won't start.");
    await expect(moving.locator(".bean-desk-row", { hasText: "Its child" })).toContainText("Waiting for the next sprout.");
    const recent = win.locator('[data-section="recent"]');
    await expect(recent.locator(".bean-desk-done")).toHaveCount(4);
    await expect(recent.locator(".bean-desk-count")).toContainText("weekly finished 2 times · no ending set");

    // The filter says what waits elsewhere.
    await win.getByRole("button", { name: "elsewhere", exact: true }).click();
    await expect(win.locator(".bean-desk-heading")).toHaveText("1 thing in elsewhere needs you.");
    await win.getByRole("button", { name: "Show all" }).click();
    await expect(win.locator(".bean-desk-heading")).toHaveText("14 things need you");

    // By keyboard: the row leaves, and focus goes to the next one.
    await win.getByRole("button", { name: "Close without finishing: Cancelled" }).focus();
    await win.keyboard.press("Enter");
    await expect(win.getByRole("status")).toHaveText("Closed without finishing.");
    await expect(win.getByRole("button", { name: "Close without finishing: Not handed on" })).toBeFocused();
    await expect(win.locator(".bean-desk-heading")).toHaveText("13 things need you");

    // A live run, and Stop.
    await win.evaluate(() => (window as unknown as Bean).bean.routinesRunNow("slow"));
    const live = moving.locator(".bean-desk-row", { hasText: "slow · " });
    await expect(live).toContainText("Step 1 of 2 · Check · 0 min", { timeout: 15_000 });
    await expect(live.locator(".bean-desk-seg")).toHaveCount(2);
    await live.getByRole("button", { name: /^Stop/ }).click();
    await win.mouse.move(5, 300);
    await expect(waiting.filter({ hasText: "slow · " })).toContainText("You stopped this at step 1", { timeout: 15_000 });

    // Narrow: the rail goes on top, and nothing runs off the side.
    await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith("/dashboard.html"))!.setSize(320, 700); });
    await expect.poll(() => win.evaluate(() => {
      const rail = document.querySelector(".bean-desk-rail")!.getBoundingClientRect();
      const desk = document.querySelector(".bean-desk")!;
      return rail.bottom <= desk.getBoundingClientRect().top + 1 && desk.scrollWidth <= desk.clientWidth;
    })).toBe(true);

    // A refresh under a still pointer: rows above it leave, and the same button stays under it.
    const target = win.getByRole("button", { name: "Close without finishing: Not handed on" });
    await target.scrollIntoViewIfNeeded();
    await target.hover();
    const place = await target.boundingBox();
    await win.evaluate(async () => {
      const { bean } = (window as unknown as Bean);
      for (const w of (await bean.workList({ section: "waiting" })).items) if (["Stalled", "Asked without one"].includes(w.title)) await bean.workAct(w.id, { kind: "dismiss" });
    });
    await expect(waiting.filter({ hasText: "This has moved on." })).toHaveCount(2, { timeout: 15_000 });
    expect(await target.boundingBox()).toEqual(place);
    await win.mouse.move(5, 5);
    await expect(waiting.filter({ hasText: "This has moved on." })).toHaveCount(0);
    await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith("/dashboard.html"))!.setSize(1200, 780); });

    // #1787: a result's page. Its script and remote image do nothing; HTML is only pointed at.
    await app.evaluate(({ shell }) => { shell.showItemInFolder = (p) => { (globalThis as { shown?: string }).shown = p; }; });
    const fetched: string[] = [];
    win.on("request", (r) => { if (/^https?:/.test(r.url())) fetched.push(r.url()); });
    await win.getByRole("button", { name: "Review: Accept me" }).click();
    await expect(win.locator(".bean-desk-heading")).toHaveText("Accept me");
    await playsAndSeeks(win);
    await expect(win.locator(".bean-work-prose h1")).toHaveText("Validation report");
    expect([await win.title(), await win.locator(".bean-work-prose :is(img, script)").count(), fetched]).toEqual([expect.not.stringContaining("hacked"), 0, []]);
    await win.getByRole("button", { name: "Show in Finder: page.html" }).click();
    await expect.poll(() => app.evaluate(() => (globalThis as { shown?: string }).shown)).toMatch(/\.bean\/work\/[0-9a-f-]{36}\.html$/);
    const panel = win.locator(".bean-work-panel");
    await expect(panel).toContainText("Still open: #11 Its child. It carries on by itself if you accept.");
    await expect(panel).toContainText(/Changed since this was recorded: #11 finished /);
    await expect(panel).toContainText("Send back undoes nothing: your comment goes to held, and this returns here once it has been checked again.");

    // Escape closes the comment and keeps its text, also over Back, which returns to the same place.
    await panel.getByRole("button", { name: "Send back" }).click();
    await win.getByLabel("What should change?").fill("Make it bigger");
    await win.keyboard.press("Escape");
    await expect(win.getByLabel("What should change?")).toHaveCount(0);
    await win.getByRole("button", { name: "Back", exact: true }).click();
    const opener = win.getByRole("button", { name: "Review: Accept me" });
    await expect(opener).toBeInViewport();
    await opener.click();
    await panel.getByRole("button", { name: "Send back" }).click();
    await expect(win.getByLabel("What should change?")).toHaveValue("Make it bigger");
    await panel.getByRole("button", { name: "Send back" }).last().click();
    await expect(win.getByRole("status")).toHaveText("Sent to held, 2 tasks ahead of it.");
    // #1788: the path, walked by keyboard. At 320 px it scrolls in its own box, from the newest node.
    const steps = win.locator(".bean-work-path button");
    await expect(steps).toHaveText([/^weeklyFinished/, /^#11 Its child/, /^YouSent back/, /^heldQueued/]);
    await steps.last().focus();
    await win.keyboard.press("ArrowLeft");
    await win.keyboard.press("Enter");
    await expect(win.locator(".bean-work-leg")).toContainText("You sent it back to held");
    await win.keyboard.press("ArrowLeft");
    await win.keyboard.press("Enter");
    await expect(win.locator(".bean-desk-heading")).toHaveText("Its child");
    const setSize = (width: number): Promise<void> => app.evaluate(({ BrowserWindow }, w) => { BrowserWindow.getAllWindows().find((x) => x.webContents.getURL().endsWith("/dashboard.html"))!.setSize(w, 780); }, width);
    await setSize(320);
    await win.getByRole("button", { name: "Back", exact: true }).click();
    await expect(steps).toHaveCount(4);
    await expect.poll(() => win.evaluate(() => {
      const [box, desk] = [document.querySelector(".bean-work-path-box")!, document.querySelector(".bean-desk")!];
      return [box.scrollWidth > box.clientWidth, box.scrollLeft + box.clientWidth >= box.scrollWidth - 1, desk.scrollWidth <= desk.clientWidth];
    })).toEqual([true, true, true]);
    await setSize(1200);
    await win.getByRole("button", { name: "Back", exact: true }).click();

    // Reopen, accept, undo, and accept with a ticket.
    await win.getByRole("button", { name: "Was accepted" }).click();
    await win.getByRole("button", { name: "More actions" }).click();
    await win.getByRole("button", { name: "Reopen" }).click();
    await panel.getByRole("button", { name: "Accept", exact: true }).click();
    await expect(win.getByRole("status")).toHaveText("Accepted. It's in the Library. Undo");
    await win.getByRole("button", { name: "Undo" }).click();
    await panel.getByRole("button", { name: "Accept, and open a ticket" }).click();
    await win.getByLabel("What should the new ticket fix?").fill("The small gap");
    await panel.getByRole("button", { name: "Accept and open the ticket" }).click();
    await expect(win.getByRole("status")).toHaveText("Accepted. held was asked to open the ticket.");
    await win.getByRole("button", { name: "Back", exact: true }).click();

    // Open the run lands on the leg's own in Runs.
    await win.getByRole("button", { name: "Open: Checked" }).click();
    await steps.first().click();
    await win.getByRole("button", { name: /^Open the run: nightly/ }).click();
    await expect(win.locator(".bean-desk")).toHaveCount(0);
    await expect(win.getByRole("button", { name: "Runs", exact: true })).toHaveAttribute("aria-current", "page");
    // On that run, not the day's newest: its digest is the open one, in view.
    await expect(win.locator(".bean-dash-title")).toContainText("nightly");
    await expect(win.getByRole("button", { name: /DIGEST · RUN 1/ })).toHaveAttribute("aria-expanded", "true");
    await expect(win.getByRole("button", { name: /DIGEST · RUN 2/ })).toHaveAttribute("aria-expanded", "false");
    await expect(win.locator(".bean-dash-run-head").nth(1)).toBeInViewport();
    expect(await win.evaluate(() => document.querySelector(".bean-desk-app")!.getBoundingClientRect().top)).toBe(0); // only the pane scrolled
    // The rail's height was held while the pointer was on a row: it is free again.
    expect(await win.evaluate(() => document.querySelector<HTMLElement>(".bean-desk-rail")!.style.height)).toBe("");

    // #860: Remembered lists today's rows the owner may see, read live from the memory list; Forget is the
    // shared per-row delete, so Persona loses the row too.
    const rememberedRow = win.locator(".bean-dash-row", { has: win.locator(".bean-dash-dot--remembered") });
    await expect(rememberedRow).toHaveCount(1); // today only: no entry for a day without rows
    await rememberedRow.click();
    await expect(win.locator(".bean-dash-title")).toContainText("Remembered");
    const memories = win.locator(".bean-dash-remembered-row");
    await expect(memories).toHaveCount(1); // another member's private row is not shown
    await expect(memories.first()).toContainText("Only in staging");
    await expect(memories.first()).toContainText("re: deploy cluster");
    await expect(win.locator(".bean-dash-remembered-group .bean-field-label")).toHaveText("Chats with Bean");
    await memories.first().getByRole("button", { name: "Forget" }).click();
    await expect(rememberedRow).toHaveCount(0);
    await expect(win.locator(".bean-dash-title")).not.toContainText("Remembered");
    const [persona] = await Promise.all([app.waitForEvent("window"), avatar.evaluate(() => (window as unknown as Bean).bean.openComponent("persona"))]);
    await persona.waitForLoadState("domcontentloaded");
    await expect(persona.locator(".bean-memory-input")).toHaveCount(2);
    await expect(persona.locator('[data-memory-id="today"]')).toHaveCount(0);
  } finally {
    await Promise.allSettled([app.close(), stub.close(), home.cleanup()]);
  }
});
