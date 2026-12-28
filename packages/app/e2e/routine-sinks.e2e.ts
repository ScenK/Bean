import { test, expect, type ElectronApplication, type Page } from "@playwright/test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { launchBean } from "./fixtures/launch-app.js";
import { makeBeanHome } from "./fixtures/bean-home.js";
import { startStubOpenAI } from "./fixtures/stub-openai.js";

const QUIET = "Only message Discord and Teams when a run needs me";
const BRIEF = "Sum up as a short brief";

/** Only-on-problems: shown with a chat sink, round-trips through save, dropped when the last chat
 * sink is unticked, and hidden on a notify-only watch (its fires are always ok). A legacy DM-only
 * sprout is never folded (#1221): Needs fixing names it and the editor removes the row. */
test("routines: only-on-problems chat rule round-trips and hides for notify-only watches", async () => {
  const home = await makeBeanHome();
  const stub = await startStubOpenAI();
  const dir = join(home.homeDir, ".bean", "routines");
  const file = join(dir, "quiet.json");
  await writeFile(file, JSON.stringify({
    name: "quiet", enabled: false, cron: "0 6 * * *", sinks: { chatops: [{ transport: "discord", channel: "111" }] },
    steps: [{ kind: "chat", instruction: "check the build" }],
  }), "utf8");
  await writeFile(join(dir, "feed-watch.json"), JSON.stringify({
    name: "feed-watch", enabled: false, watch: { kind: "feed", url: `${stub.url}/feed.xml` },
    sinks: { chatops: [{ transport: "discord", channel: "111" }] }, steps: [],
  }), "utf8");
  const dmOnly = join(dir, "dm-only.json");
  await writeFile(dmOnly, JSON.stringify({
    name: "dm-only", enabled: false, cron: "0 7 * * *", sinks: { chatops: [{ transport: "discord" }], chatopsOnlyOnProblems: true },
    steps: [{ kind: "chat", instruction: "check the build" }],
  }), "utf8");
  const saved = async (): Promise<{ chatops?: unknown[]; chatopsOnlyOnProblems?: boolean }> =>
    (JSON.parse(await readFile(file, "utf8")) as { sinks: { chatops?: unknown[]; chatopsOnlyOnProblems?: boolean } }).sinks;

  const openPanel = async (app: ElectronApplication): Promise<Page> => {
    const avatar = await app.firstWindow();
    const [win] = await Promise.all([
      app.waitForEvent("window"),
      avatar.evaluate(() => (window as unknown as { bean: { openComponent: (k: string) => void } }).bean.openComponent("routines")),
    ]);
    return win;
  };

  const app = await launchBean({ HOME: home.homeDir, OPENAI_BASE_URL: stub.url });
  try {
    const win = await openPanel(app);
    await win.locator(".bean-routines-row", { hasText: "quiet" }).click();
    await win.getByRole("button", { name: "Edit the report" }).click(); // sink controls live in the Report edit panel
    const quiet = win.getByLabel(QUIET);
    await expect(quiet).not.toBeChecked();
    await quiet.check();
    await expect(win.locator(".bean-routines-digest-line")).toContainText("1 Discord channel only when a run needs you");
    await win.getByRole("button", { name: "Save sprout" }).click();
    await expect.poll(async () => (await saved()).chatopsOnlyOnProblems).toBe(true);
    // Save confirms itself like Settings' Save, and reverts once the draft is edited again.
    await expect(win.getByRole("button", { name: "Saved ✓" })).toBeVisible();
    await quiet.uncheck();
    await expect(win.getByRole("button", { name: "Save sprout" })).toBeVisible();
    await quiet.check();

    await win.reload();
    await win.locator(".bean-routines-row", { hasText: "quiet" }).click();
    await win.getByRole("button", { name: "Edit the report" }).click(); // sink controls live in the Report edit panel
    await expect(win.getByLabel(QUIET)).toBeChecked();
    await win.getByRole("button", { name: "Remove Discord channel" }).click();
    await expect(win.getByLabel(QUIET)).toHaveCount(0);
    await win.getByRole("button", { name: "Save sprout" }).click();
    await expect.poll(async () => {
      const s = await saved();
      return s.chatops === undefined && s.chatopsOnlyOnProblems === undefined;
    }).toBe(true);

    await expect(win.locator(".bean-routines-fix-text", { hasText: "DM-to-you sink is retired" })).toBeVisible();
    await win.locator(".bean-routines-row", { hasText: "dm-only" }).click();
    await win.getByRole("button", { name: "Edit the report" }).click(); // sink controls live in the Report edit panel
    await expect(win.getByLabel("Let Bean watch what this finds")).not.toBeChecked();
    await win.getByRole("button", { name: "Remove Discord DM to you" }).click();
    await expect(win.getByLabel(QUIET)).toHaveCount(0);
    await win.getByRole("button", { name: "Save sprout" }).click();
    await expect.poll(async () => (JSON.parse(await readFile(dmOnly, "utf8")) as { sinks: unknown }).sinks).toEqual({});

    await win.locator(".bean-routines-row", { hasText: "feed-watch" }).click();
    await win.getByRole("button", { name: "Open in editor" }).click(); // never run → review view first
    await win.getByRole("button", { name: "Edit the report" }).click(); // sink controls live in the Report edit panel
    await expect(win.getByLabel("Discord channel id")).toHaveValue("111");
    await expect(win.getByLabel(QUIET)).toHaveCount(0);
    await expect(win.getByLabel("What each run reports")).toHaveCount(0);
    await expect(win.getByRole("button", { name: "+ Then start another sprout…" })).toHaveCount(0); // nothing runs (#1669)
  } finally {
    await app.close();
    await Promise.allSettled([stub.close(), home.cleanup()]);
  }
});

/** "Sum up as a short brief": checked by default with a chat sink; unchecking saves
 * `chatopsVerbatim: true`, re-checking removes it, and dropping the last chat sink drops it too.
 * The run report (#1397) is its own choice: "Use final step output" saves `finalStepDigest`,
 * survives a reload, and the default digest omits it. Then the queue and check handoffs, authored to delivered. */
test("routines: chat brief switch round-trips chatopsVerbatim", async () => {
  const home = await makeBeanHome();
  const dir = join(home.homeDir, ".bean", "routines");
  const file = join(dir, "brief.json");
  await writeFile(file, JSON.stringify({
    name: "brief", enabled: false, cron: "0 6 * * *", sinks: { chatops: [{ transport: "discord", channel: "111" }], note: true },
    steps: [{ kind: "chat", instruction: "check the build" }],
  }), "utf8");
  await writeFile(join(dir, "plain.json"), JSON.stringify({
    name: "plain", enabled: false, cron: "0 6 * * *", sinks: { note: true },
    steps: [{ kind: "chat", instruction: "check the build" }],
  }), "utf8");
  // #1672: feeder queues on inbox, whose schedule doesn't come up during the test.
  await writeFile(join(dir, "feeder.json"), JSON.stringify({
    name: "feeder", enabled: false, cron: "0 6 * * *", sinks: {}, steps: [{ kind: "command", command: "echo fed" }],
  }), "utf8");
  await writeFile(join(dir, "inbox.json"), JSON.stringify({
    name: "inbox", enabled: true, cron: "0 3 1 1 *", todoDriven: true, sinks: {}, steps: [{ kind: "command", command: "true" }],
  }), "utf8");
  // #1742: prober checks newsfeed, whose own timer doesn't come up during the test.
  await writeFile(join(dir, "prober.json"), JSON.stringify({
    name: "prober", enabled: false, cron: "0 6 * * *", sinks: { notify: true }, asks: { for: "accept" }, steps: [{ kind: "command", command: "echo done" }],
  }), "utf8");
  const feed = join(home.homeDir, "feed.jsonl");
  const publish = (...ids: string[]): Promise<void> => writeFile(feed, ids.map((id) => JSON.stringify({ id, text: `Item ${id}` })).join("\n"), "utf8");
  await publish("1");
  await writeFile(join(dir, "newsfeed.json"), JSON.stringify({
    name: "newsfeed", enabled: true, todoDriven: true, watch: { kind: "command", command: `cat '${feed}'`, everyMinutes: 60 }, sinks: {}, steps: [{ kind: "command", command: "true" }],
  }), "utf8");
  const saved = async (): Promise<Record<string, unknown>> =>
    (JSON.parse(await readFile(file, "utf8")) as { sinks: Record<string, unknown> }).sinks;

  const app = await launchBean({ HOME: home.homeDir });
  try {
    const avatar = await app.firstWindow();
    const [win] = await Promise.all([
      app.waitForEvent("window"),
      avatar.evaluate(() => (window as unknown as { bean: { openComponent: (k: string) => void } }).bean.openComponent("routines")),
    ]);
    // Notifications are kept instead of shown, so the test can click one.
    await app.evaluate(({ Notification }) => {
      Notification.prototype.show = function (this: Electron.Notification) { (globalThis as { shown?: Electron.Notification }).shown = this; };
    });
    await win.locator(".bean-routines-row", { hasText: "plain" }).click();
    await win.getByRole("button", { name: "Edit the report" }).click(); // sink controls live in the Report edit panel
    await expect(win.getByLabel(BRIEF)).toHaveCount(0);

    await win.locator(".bean-routines-row", { hasText: "brief" }).click();
    await win.getByRole("button", { name: "Edit the report" }).click(); // sink controls live in the Report edit panel
    const footer = win.locator(".bean-routines-digest-line");
    await expect(win.getByLabel(BRIEF)).toBeChecked();
    await expect(footer).toContainText("Posts a brief to 1 Discord channel and a digest to your Daily Dashboard");
    await win.getByLabel(BRIEF).uncheck();
    await expect(footer).toContainText("Posts a digest to your Daily Dashboard, 1 Discord channel");
    await win.getByRole("button", { name: "Save sprout" }).click();
    await expect.poll(async () => (await saved()).chatopsVerbatim).toBe(true);

    const report = win.getByLabel("What each run reports");
    await expect(report).toHaveValue("digest");
    await report.selectOption("final");
    await win.getByRole("button", { name: "Save sprout" }).click();
    await expect.poll(async () => (JSON.parse(await readFile(file, "utf8")) as { finalStepDigest?: boolean }).finalStepDigest).toBe(true);

    await win.reload();
    await win.locator(".bean-routines-row", { hasText: "brief" }).click();
    await win.getByRole("button", { name: "Edit the report" }).click(); // sink controls live in the Report edit panel
    await expect(win.getByLabel(BRIEF)).not.toBeChecked();
    await expect(win.getByLabel("What each run reports")).toHaveValue("final");
    await win.getByLabel("What each run reports").selectOption("digest");
    await win.getByLabel(BRIEF).check();
    await win.getByRole("button", { name: "Save sprout" }).click();
    await expect.poll(async () => "chatopsVerbatim" in (await saved())).toBe(false);
    expect(JSON.parse(await readFile(file, "utf8"))).not.toHaveProperty("finalStepDigest");

    await win.getByLabel(BRIEF).uncheck();
    await win.getByRole("button", { name: "Remove Discord channel" }).click();
    await expect(win.getByLabel(BRIEF)).toHaveCount(0);
    await win.getByRole("button", { name: "Save sprout" }).click();
    await expect.poll(saved).toEqual({ note: true });

    // Then queue in… (#1672): two runs leave one waiting task, marked with the sprout it came from.
    await win.locator(".bean-routines-row", { hasText: "feeder" }).click();
    await win.getByRole("button", { name: "Edit the report" }).click();
    await win.getByRole("button", { name: "+ Then queue in…" }).click();
    await win.getByLabel("Handoff 1 sprout").selectOption("inbox");
    await win.getByLabel("Handoff 1 task").fill("Sort the feed");
    await expect(win.locator(".bean-routines-handoffs")).toContainText("Queues in inbox — next runs");
    await win.getByRole("button", { name: "Save sprout" }).click();
    await expect.poll(async () => (JSON.parse(await readFile(join(dir, "feeder.json"), "utf8")) as { then?: unknown }).then)
      .toEqual([{ id: "then-1", target: "inbox", action: "queue", task: "Sort the feed" }]);
    const statuses = (): Promise<string[]> => win.evaluate(async () => {
      const page = await (window as unknown as { bean: Window["bean"] }).bean.boardList({ section: "events" });
      return page.items.map((e) => (e as { status: string }).status);
    });
    for (const want of [["delivered"], ["deduped", "delivered"]]) {
      await win.evaluate(() => (window as unknown as { bean: Window["bean"] }).bean.routinesRunNow("feeder"));
      await expect.poll(statuses).toEqual(want);
    }
    await win.locator(".bean-routines-row", { hasText: "inbox" }).click();
    await win.getByRole("tab", { name: /^Queue/ }).click();
    const waiting = win.locator(".bean-routines-todo--pending");
    await expect(waiting).toHaveCount(1);
    await expect(waiting).toContainText("Sort the feed");
    await expect(waiting).toContainText("from feeder");

    // Then check a watch… (#1742): each run polls it right away. The first finds nothing new (it, or
    // the tick the queueing woke, noted what's there), a new item is queued once, and the Dashboard says so.
    await win.locator(".bean-routines-row", { hasText: "prober" }).click();
    await win.getByRole("button", { name: "Edit the report" }).click();
    await win.getByRole("button", { name: "+ Then check a watch…" }).click();
    await win.getByLabel("Handoff 1 sprout").selectOption("newsfeed");
    await win.getByRole("button", { name: "Save sprout" }).click();
    await expect.poll(async () => (JSON.parse(await readFile(join(dir, "prober.json"), "utf8")) as { then?: unknown }).then)
      .toEqual([{ id: "then-1", target: "newsfeed", action: "check" }]);
    const outcomes = (): Promise<string[]> => win.evaluate(async () => {
      const page = await (window as unknown as { bean: Window["bean"] }).bean.boardList({ section: "events" });
      return (page.items as { target: string; status: string; reason?: string }[]).filter((e) => e.target === "newsfeed").map((e) => `${e.status}: ${e.reason}`);
    });
    const want: unknown[] = [];
    for (const [ids, outcome] of [[["1"], /^delivered: (first check of this source|nothing new)/], [["1", "2"], /^delivered: 1 new, queued/], [["1", "2"], /^delivered: nothing new/]] as const) {
      await publish(...ids);
      want.unshift(expect.stringMatching(outcome));
      await win.evaluate(() => (window as unknown as { bean: Window["bean"] }).bean.routinesRunNow("prober"));
      await expect.poll(outcomes, { timeout: 10_000 }).toEqual(want);
    }
    expect((await win.evaluate(() => (window as unknown as { bean: Window["bean"] }).bean.todosList("newsfeed"))).map((t) => t.text)).toEqual(["Item 2"]);
    // #1796: Signals is a view of Sprouts. The Dashboard's old target lands there: in the open window, and in a fresh one.
    const oldTarget = () => avatar.evaluate(() => (window as unknown as { bean: Window["bean"] }).bean.openComponent("dashboard", { view: "signals" } as never));
    await oldTarget();
    await expect(win.locator("[data-connection]", { hasText: "newsfeed" })).toContainText("checks its watch");
    await win.close();
    const [signals] = await Promise.all([app.waitForEvent("window"), oldTarget()]);
    await expect(signals.locator("[data-connection]", { hasText: "newsfeed" })).toContainText("checks its watch");
    expect(signals.url()).toMatch(/routines\.html$/);
    const checked = signals.locator("[data-handoff]", { hasText: "newsfeed" }).nth(1);
    await expect(checked).toContainText("checked");
    await expect(checked).toContainText("1 new, queued");

    // #1795: its notification opens the run's work, also once that was accepted.
    const clickNotification = () => app.evaluate(() => { (globalThis as { shown?: Electron.Notification }).shown!.emit("click"); });
    const [dashboard] = await Promise.all([app.waitForEvent("window"), clickNotification()]);
    await expect(dashboard.locator(".bean-work h1")).toContainText("prober · ");
    await dashboard.getByRole("button", { name: "Accept", exact: true }).click();
    await expect(dashboard.locator(".bean-desk-word")).toHaveText("You accepted it");
    await dashboard.getByRole("button", { name: "Library" }).click();
    await expect(dashboard.locator(".bean-work")).toHaveCount(0);
    await clickNotification();
    await expect(dashboard.locator(".bean-work h1")).toContainText("prober · ");
    await expect(dashboard.locator(".bean-desk-word")).toHaveText("You accepted it");
  } finally {
    await app.close();
    await home.cleanup();
  }
});

/** Several channels per transport: every entry shows, each row edits only itself, and save trims,
 * drops blank rows and exact duplicates; a Discord `user` entry survives and removes. (The owner's
 * DM folds into Home on load since #1068.) */
test("routines: chat sinks show and edit several channels per transport", async () => {
  const home = await makeBeanHome();
  const file = join(home.homeDir, ".bean", "routines", "multi.json");
  await writeFile(file, JSON.stringify({
    name: "multi", enabled: false, cron: "0 6 * * *",
    sinks: { chatops: [
      { transport: "discord", channel: "111" },
      { transport: "discord", channel: "222" },
      { transport: "discord", user: "u1" },
      { transport: "teams", channel: "19:abc@thread.v2" },
    ] },
    steps: [{ kind: "chat", instruction: "check the build" }],
  }), "utf8");
  const chatops = async (): Promise<unknown> =>
    (JSON.parse(await readFile(file, "utf8")) as { sinks: { chatops?: unknown } }).sinks.chatops;

  const app = await launchBean({ HOME: home.homeDir });
  try {
    const avatar = await app.firstWindow();
    const [win] = await Promise.all([
      app.waitForEvent("window"),
      avatar.evaluate(() => (window as unknown as { bean: { openComponent: (k: string) => void } }).bean.openComponent("routines")),
    ]);
    await win.locator(".bean-routines-row", { hasText: "multi" }).click();
    await win.getByRole("button", { name: "Edit the report" }).click(); // sink controls live in the Report edit panel
    const discord = win.getByLabel("Discord channel id");
    await expect(discord).toHaveCount(2);
    await expect(discord.nth(0)).toHaveValue("111");
    await expect(discord.nth(1)).toHaveValue("222");
    await expect(win.getByLabel("Teams conversation id")).toHaveValue("19:abc@thread.v2");
    await expect(win.getByText("Discord member DM (u1)")).toBeVisible();
    await expect(win.locator(".bean-routines-digest-line"))
      .toContainText("2 Discord channels, 1 Discord member DM, 1 Teams conversation");

    await discord.nth(0).fill("333");
    await win.getByRole("button", { name: "+ Add Teams conversation" }).click();
    await win.getByLabel("Teams conversation id").nth(1).fill(" 19:new@thread.v2 ");
    await win.getByRole("button", { name: "+ Add Discord channel" }).click(); // left blank
    await win.getByRole("button", { name: "+ Add Discord channel" }).click();
    await discord.nth(3).fill("222"); // exact duplicate
    await win.getByRole("button", { name: "Save sprout" }).click();
    await expect.poll(chatops).toEqual([
      { transport: "discord", channel: "333" },
      { transport: "discord", channel: "222" },
      { transport: "discord", user: "u1" },
      { transport: "teams", channel: "19:abc@thread.v2" },
      { transport: "teams", channel: "19:new@thread.v2" },
    ]);

    await win.getByRole("button", { name: "Remove Discord member DM u1" }).click();
    await win.getByRole("button", { name: "Save sprout" }).click();
    await expect.poll(chatops).toEqual([
      { transport: "discord", channel: "333" },
      { transport: "discord", channel: "222" },
      { transport: "teams", channel: "19:abc@thread.v2" },
      { transport: "teams", channel: "19:new@thread.v2" },
    ]);
  } finally {
    await app.close();
    await home.cleanup();
  }
});

/** "Let Bean watch what this finds" (`feedBrain`): ticking saves `feedBrain: true`, shows Home +
 * owner-DM copy hint and footer, survives enabled/todo-driven flips, and unticking removes it. */
test("routines: Let Bean watch what this finds round-trips feedBrain", async () => {
  const home = await makeBeanHome();
  const file = join(home.homeDir, ".bean", "routines", "homey.json");
  await writeFile(file, JSON.stringify({
    name: "homey", enabled: false, cron: "0 6 * * *", sinks: { note: true },
    steps: [{ kind: "chat", instruction: "check the build" }],
  }), "utf8");
  const saved = async (): Promise<Record<string, unknown>> => JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
  // An owner set on Discord: that DM is reachable, so check-ins are copied there (#1184).
  await writeFile(join(home.homeDir, ".bean", "discord.json"), JSON.stringify({ botToken: "t", ownerId: "u1" }));

  const app = await launchBean({ HOME: home.homeDir });
  try {
    const avatar = await app.firstWindow();
    const [win] = await Promise.all([
      app.waitForEvent("window"),
      avatar.evaluate(() => (window as unknown as { bean: { openComponent: (k: string) => void } }).bean.openComponent("routines")),
    ]);
    await win.locator(".bean-routines-row", { hasText: "homey" }).click();
    await win.getByRole("button", { name: "Edit the report" }).click(); // sink controls live in the Report edit panel
    await expect(win.getByText("Post to your chat with Bean")).toHaveCount(0);
    await win.getByLabel("Let Bean watch what this finds").check();
    // Fixture starts with proactivity off: the editor warns that Check-ins are off in Settings.
    await expect(win.locator(".bean-routines-home-dms")).toContainText("Check-ins are off in Settings");
    // Turn proactivity on via Settings IPC and refocus to verify the Home + Discord DM copy hint branch too.
    await win.evaluate(() => (window as unknown as { bean: { saveConfig: (u: unknown) => Promise<void> } }).bean.saveConfig({ proactivity: "medium" }));
    await win.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(win.locator(".bean-routines-home-dms")).toContainText("Check-ins go to your chat with Bean and your Discord DM");
    await expect(win.locator(".bean-routines-digest-line")).toContainText("feeds Bean's Seeds");
    await win.getByRole("button", { name: "Save sprout" }).click();
    await expect.poll(saved).toMatchObject({ feedBrain: true, sinks: { note: true } });
    await expect(win.getByRole("button", { name: "Saved ✓" })).toBeVisible();

    await win.getByRole("switch").click();
    await expect.poll(async () => (await saved()).enabled).toBe(true);
    await win.getByRole("tab", { name: "Settings" }).click(); // Type lives in the Settings tab
    await win.getByRole("button", { name: "⚡ Todo-driven" }).click();
    await expect.poll(async () => (await saved()).todoDriven).toBe(true);
    expect((await saved()).feedBrain).toBe(true);

    await win.reload();
    await win.locator(".bean-routines-row", { hasText: "homey" }).click();
    await win.getByRole("button", { name: "Edit the report" }).click(); // sink controls live in the Report edit panel
    await expect(win.getByLabel("Let Bean watch what this finds")).toBeChecked();
    await win.getByLabel("Let Bean watch what this finds").uncheck();
    await win.getByRole("button", { name: "Save sprout" }).click();
    await expect.poll(async () => "feedBrain" in (await saved())).toBe(false);
  } finally {
    await app.close();
    await home.cleanup();
  }
});
