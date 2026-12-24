import { test, expect, type ElectronApplication, type Page } from "@playwright/test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { launchBean } from "./fixtures/launch-app.js";
import { makeBeanHome } from "./fixtures/bean-home.js";
import { startStubOpenAI } from "./fixtures/stub-openai.js";

/** The Sprouts list is sectioned by project from the registry and each step's folder; Needs
 * fixing offers Register / Pick projects; Archived is folded and offers Restore; the fold lives
 * in localStorage — so this drives the real app twice against one userData dir. */
test("sprouts window: project sections, Needs fixing, Listed under, fold survives a restart", async () => {
  const home = await makeBeanHome();
  const stub = await startStubOpenAI();
  const userDataDir = await mkdtemp(join(tmpdir(), "bean-e2e-userdata-"));
  const loose = await mkdtemp(join(tmpdir(), "bean-e2e-loose-"));
  const beanDir = join(home.homeDir, ".bean");
  const sprout = (name: string, folder: string) => writeFile(join(beanDir, "routines", `${name}.json`), JSON.stringify({
    name, enabled: false, cron: "0 3 * * *", sinks: {},
    steps: [{ kind: "delegate", instruction: "check", project: folder }],
  }), "utf8");
  await sprout("in-demo", join(home.projectPath, "sub"));
  await sprout("loose-one", loose);
  // The temp dir holds the registered project: an ancestor folder is never offered for registering.
  await sprout("above", dirname(home.projectPath));
  // #1669: a file that doesn't load is named, not dropped; one that starts after another says nothing starts it.
  const brokenFile = join(beanDir, "routines", "broken.json");
  await writeFile(brokenFile, "{ nope", "utf8");
  await writeFile(join(beanDir, "routines", "follow-up.json"), JSON.stringify({
    name: "follow-up", enabled: true, triggered: true, sinks: {}, steps: [{ kind: "chat", instruction: "check" }],
  }), "utf8");
  // Ended long ago (#983): archived — listed only under the folded Archived section.
  await writeFile(join(beanDir, "routines", "old-ask.json"), JSON.stringify({
    name: "old-ask", description: "ping me when the visa letter lands", enabled: false, until: "2020-01-02",
    cron: "0 9 * * *", sinks: {}, steps: [{ kind: "chat", instruction: "check" }],
  }), "utf8");

  const open = async (app: ElectronApplication): Promise<Page> => {
    const avatar = await app.firstWindow();
    const [win] = await Promise.all([
      app.waitForEvent("window"),
      avatar.evaluate(() => (window as unknown as { bean: { openComponent: (k: string) => void } }).bean.openComponent("routines")),
    ]);
    return win;
  };
  const section = (win: Page, key: string) => win.locator(`.bean-routines-section[data-section="${key}"]`);
  const row = (win: Page, key: string, name: string) => section(win, key).locator(".bean-routines-row", { hasText: name });
  const fix = "!needs-fixing";

  const env = { HOME: home.homeDir, OPENAI_BASE_URL: stub.url };
  try {
    const app = await launchBean(env, userDataDir);
    try {
      const win = await open(app);
      await expect(row(win, home.projectPath, "in-demo")).toBeVisible();
      await expect(row(win, "", "nightly")).toBeVisible();
      await expect(row(win, fix, "above")).toContainText("not a project");
      await expect(row(win, fix, "above").getByRole("button", { name: "Register folder" })).toHaveCount(0);

      await expect(row(win, fix, "broken.json")).toBeVisible();
      await expect(row(win, fix, "broken.json").getByRole("switch")).toHaveCount(0);
      await expect(row(win, "", "follow-up")).toContainText("Nothing starts this yet");
      await expect(row(win, "", "nightly").locator(".bean-routines-row-standing")).toHaveCount(0);
      await rm(brokenFile);

      win.once("dialog", (d) => void d.accept());
      await row(win, fix, "loose-one").getByRole("button", { name: "Register folder" }).click();
      await expect(row(win, loose, "loose-one")).toBeVisible();
      const registry = JSON.parse(await readFile(join(beanDir, "projects.json"), "utf8")) as { name: string; path: string }[];
      expect(registry).toContainEqual({ name: basename(loose), path: loose });

      // Pick projects… opens the editor; toggling Listed under keeps an unsaved edit.
      await row(win, fix, "above").getByRole("button", { name: "Pick projects…" }).click();
      await win.locator(".bean-routines-desc-text").fill("unsaved note");
      await win.locator(".bean-routines-listed").getByRole("button", { name: "demo", exact: true }).click();
      await expect(win.locator(".bean-routines-desc-text")).toHaveValue("unsaved note");
      await win.getByRole("button", { name: "Save sprout" }).click();
      await expect(row(win, home.projectPath, "above")).toBeVisible();
      await expect(section(win, fix)).toHaveCount(0);

      await section(win, home.projectPath).locator(".bean-notes-group").click();
      await expect(row(win, home.projectPath, "in-demo")).toHaveCount(0);

      // Archived: folded by default; its row reads the ask and how it ended; Restore → Save turns it back on.
      const archivedHead = section(win, "!archived").locator(".bean-notes-group");
      await expect(archivedHead).toHaveAttribute("aria-expanded", "false");
      await expect(row(win, "!archived", "old-ask")).toHaveCount(0);
      await archivedHead.click();
      await expect(row(win, "!archived", "old-ask")).toContainText("ping me when the visa letter lands");
      await expect(row(win, "!archived", "old-ask")).toContainText("Nothing by Jan 2");
      await row(win, "!archived", "old-ask").getByRole("button", { name: "Restore" }).click();
      await expect(win.getByLabel("End date")).toHaveValue("");
      await win.getByRole("button", { name: "Save sprout" }).click();
      await expect(row(win, "", "old-ask")).toBeVisible();
      await expect(section(win, "!archived")).toHaveCount(0);
      const restored = JSON.parse(await readFile(join(beanDir, "routines", "old-ask.json"), "utf8")) as { enabled: boolean; until?: string };
      expect(restored).toMatchObject({ enabled: true });
      expect(restored.until).toBeUndefined();
    } finally {
      await app.close();
    }

    // #1671: two sprouts share a group, whatever its case.
    for (const [name, group] of [["ship", "Ops"], ["probe-disk", "ops"]] as const) {
      await writeFile(join(beanDir, "routines", `${name}.json`), JSON.stringify({
        name, group, enabled: true, cron: "0 3 1 1 *", sinks: {}, steps: [{ kind: "chat", instruction: "check" }],
      }), "utf8");
    }
    const restarted = await launchBean(env, userDataDir);
    try {
      const win = await open(restarted);
      await expect(row(win, "", "nightly")).toBeVisible();
      await expect(section(win, home.projectPath).locator(".bean-notes-group")).toHaveAttribute("aria-expanded", "false");
      await expect(row(win, home.projectPath, "in-demo")).toHaveCount(0);

      // By group: one section for both, its Pause beside the fold button, reached and used by keyboard.
      await win.getByRole("button", { name: "By group" }).click();
      const ops = section(win, "group:ops");
      await expect(ops.locator(".bean-routines-row")).toHaveCount(2);
      await expect(row(win, "!no-group", "nightly")).toBeVisible();
      await expect(win.locator("button button")).toHaveCount(0);
      await ops.locator(".bean-notes-group").focus();
      await win.keyboard.press("Tab");
      const pause = win.getByRole("button", { name: /^Pause group ops$/i });
      await expect(pause).toBeFocused();
      await win.keyboard.press("Enter");
      await win.getByRole("button", { name: "Until I resume it" }).click();
      await expect(ops.locator(".bean-routines-group-line")).toContainText("Paused until you resume it");
      const saved = JSON.parse(await readFile(join(beanDir, "routines", "ship.json"), "utf8")) as { enabled: boolean };
      expect(saved.enabled).toBe(true); // the pause is over the sprout, not in it
      await win.getByRole("button", { name: /^Resume group ops$/i }).click();
      await win.getByRole("button", { name: "Resume now" }).click();
      await expect(pause).toBeVisible();
      await expect(ops.locator(".bean-routines-group-line")).toHaveCount(0);
    } finally {
      await restarted.close();
    }
  } finally {
    await Promise.allSettled([stub.close(), home.cleanup(), rm(userDataDir, { recursive: true, force: true }), rm(loose, { recursive: true, force: true })]);
  }
});
