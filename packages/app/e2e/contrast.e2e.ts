import { test, expect, type Page } from "@playwright/test";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import {
  appendMemories, applyGroupHold, applyOwnerSignalMutation, claimSchedulerLease, commitRunOutcome, dbFile, groupDesktopChats, recordDestination,
  releaseSchedulerLease, saveDesktopChat, setAlias, upsertHeldSlot,
} from "@bean/core";
import { launchBean } from "./fixtures/launch-app.js";
import { makeBeanHome, seedWorks } from "./fixtures/bean-home.js";
import { startStubOpenAI } from "./fixtures/stub-openai.js";

// Walks every rendered text node in every component window, in both themes, and computes the
// real WCAG contrast against the composited backdrop. Colors are resolved through a canvas
// because getComputedStyle hands back `oklch(...)` verbatim in Chromium.
// Covers the default render of each window only: hover, selection and error states are not
// exercised here, so token-level coverage lives in __test__/theme-contrast.test.ts.
const SCAN = `(() => {
  const cv = document.createElement("canvas"); cv.width = cv.height = 1;
  const cx = cv.getContext("2d", { willReadFrequently: true });
  const parse = (s) => {
    if (!s || s === "transparent" || s === "none") return null;
    cx.clearRect(0, 0, 1, 1); cx.fillStyle = "#000"; cx.fillStyle = s;
    if (cx.fillStyle === "#000" && !/^#0{3,8}$|black|rgba?\\(0, ?0, ?0/.test(s)) return null;
    cx.fillRect(0, 0, 1, 1);
    const d = cx.getImageData(0, 0, 1, 1).data;
    return [d[0], d[1], d[2], d[3] / 255];
  };
  const lum = (c) => { const f = (v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4); return 0.2126 * f(c[0] / 255) + 0.7152 * f(c[1] / 255) + 0.0722 * f(c[2] / 255); };
  const over = (f, b) => (f[3] >= 1 ? f : [0, 1, 2].map((i) => f[i] * f[3] + b[i] * (1 - f[3])).concat([1]));
  // Stack two translucent layers into one, keeping the combined alpha.
  const merge = (t, b) => {
    const a = t[3] + b[3] * (1 - t[3]);
    if (a === 0) return [0, 0, 0, 0];
    return [0, 1, 2].map((i) => (t[i] * t[3] + b[i] * b[3] * (1 - t[3])) / a).concat([a]);
  };
  const ratio = (f, b) => { const x = lum(over(f, b)), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
  // CSS opacity fades an element *and its descendants* as one group, so the only correct model
  // is to composite inward-out: build the pixel inside the innermost group, then, at each step
  // outward, scale it by that group's opacity and lay it over the next ancestor's background.
  const scale = (c, k) => [c[0], c[1], c[2], c[3] * k];
  const chain = (el) => {
    const rows = [];
    for (let n = el; n; n = n.parentElement) {
      const cs = getComputedStyle(n);
      const bg = parse(cs.backgroundColor);
      rows.push({ alpha: Number(cs.opacity === "" ? 1 : cs.opacity), bg: bg && bg[3] > 0 ? bg : null });
    }
    return rows;
  };
  // The seed is the text color for the glyph pixel, or a transparent pixel for the backdrop it
  // sits on; both travel the same stack, which is what makes the two comparable.
  const fold = (rows, seed) => {
    let c = rows[0].bg ? merge(seed, rows[0].bg) : seed;
    for (let i = 1; i < rows.length; i++) {
      c = scale(c, rows[i - 1].alpha);
      if (rows[i].bg) c = merge(c, rows[i].bg);
    }
    return over(scale(c, rows[rows.length - 1].alpha), [255, 255, 255, 1]);
  };
  // Hearth keeps its original amber fill with white ink: 3.3:1, below AA and deliberate (see
  // .memory/convention-theme-contrast.md). Text painted in --bean-accent-ink is on that fill by
  // construction, so it is held to 3:1 — a regression past that still fails the run.
  const inkColor = parse(getComputedStyle(document.documentElement).getPropertyValue("--bean-accent-ink"));
  const sameColor = (a, b) => a && b && Math.abs(a[0] - b[0]) < 2 && Math.abs(a[1] - b[1]) < 2 && Math.abs(a[2] - b[2]) < 2;
  const fails = [];
  for (const el of document.querySelectorAll("*")) {
    const cs = getComputedStyle(el);
    if (cs.visibility === "hidden" || cs.display === "none" || Number(cs.opacity) < 0.3) continue;
    if (![...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())) continue;
    // WCAG exempts inactive controls, which is the whole point of the dimmed disabled state.
    if (el.closest('[disabled], [aria-disabled="true"]')) continue;
    const raw = parse(cs.color);
    if (!raw) continue;
    const rows = chain(el);
    // Hidden inside a hover-revealed control (an ancestor at opacity 0, e.g. a row's Group menu).
    if (rows.reduce((k, r) => k * r.alpha, 1) < 0.3) continue;
    const fg = fold(rows, raw);
    const bg = fold(rows, [0, 0, 0, 0]);
    const px = parseFloat(cs.fontSize);
    let need = px >= 24 || (Number(cs.fontWeight) >= 700 && px >= 18.66) ? 3 : 4.5;
    if (sameColor(parse(cs.color), inkColor)) need = 3;
    const got = ratio(fg, bg);
    if (got < need) fails.push(\`\${el.className || el.tagName} "\${(el.textContent || "").trim().slice(0, 30)}" \${got.toFixed(2)}:1 < \${need}:1\`);
  }
  // Agent mascots are graphics (WCAG 1.4.11): the body fill holds 3:1 against what it sits on.
  // Bean's own mark is exempt: it wears the desktop orb colors (~2.7:1 in hearth) by choice.
  for (const svg of document.querySelectorAll(".bean-agent-avatar:not(.bean-agent-avatar--bean)")) {
    const body = svg.firstElementChild;
    const fill = body && parse(getComputedStyle(body).fill);
    if (!fill) { fails.push(\`\${svg.getAttribute("class")} has no resolvable fill\`); continue; }
    const rows = chain(svg.parentElement);
    const got = ratio(fold(rows, fill), fold(rows, [0, 0, 0, 0]));
    if (got < 3) fails.push(\`\${svg.getAttribute("class")} \${got.toFixed(2)}:1 < 3:1\`);
  }
  return fails;
})()`;

// The pending row's dashed outline (#746) against the backdrop behind its wrapper. Its shimmer
// alternates two tokens; the computed border color is whichever the animation shows now, and both
// are 3:1 graphics tokens (theme-contrast.test.ts), so either sample holds the line.
const OUTLINE = `(() => {
  const cv = document.createElement("canvas"); cv.width = cv.height = 1;
  const cx = cv.getContext("2d", { willReadFrequently: true });
  const rgb = (s) => { cx.clearRect(0, 0, 1, 1); cx.fillStyle = s; cx.fillRect(0, 0, 1, 1); const d = cx.getImageData(0, 0, 1, 1).data; return [d[0], d[1], d[2], d[3] / 255]; };
  const lum = (c) => { const f = (v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4); return 0.2126 * f(c[0] / 255) + 0.7152 * f(c[1] / 255) + 0.0722 * f(c[2] / 255); };
  const el = document.querySelector(".bean-pending");
  let bg = null;
  for (let n = el; n && !bg; n = n.parentElement) { const c = rgb(getComputedStyle(n).backgroundColor); if (c[3] > 0) bg = c; }
  const fg = rgb(getComputedStyle(el, "::before").borderTopColor);
  const x = lum(fg), y = lum(bg);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
})()`;

// Theme colors transition (the orb body's fill eases over .3s): scan only once they've settled.
const setTheme = (win: Page, theme: string): Promise<void> => win.evaluate(async (t) => {
  document.documentElement.setAttribute("data-theme", t);
  await Promise.all(document.getAnimations().filter((a) => a instanceof CSSTransition).map((a) => a.finished.catch(() => {})));
}, theme);

const WINDOWS = ["chat", "skills", "projects", "routines", "dashboard", "settings", "persona", "about", "notes", "cores"];

test("every component window clears WCAG AA text contrast in both themes", { tag: "@ci" }, async () => {
  test.setTimeout(90_000); // ten windows: 26-28 s on arm64 CI, over the default 30 s on Intel
  const home = await makeBeanHome();
  // Two saved chats (one with an agent) so the history sidebar's rows, groups and mini-avatars are measured.
  const db = dbFile(join(home.homeDir, ".bean"));
  saveDesktopChat(db, { id: "11111111-1111-4111-8111-111111111111", title: "Plan the week", itemsJson: JSON.stringify([{ kind: "reply", agent: "claude", text: "ok" }]) });
  saveDesktopChat(db, { id: "22222222-2222-4222-8222-222222222222", title: "Older chat", itemsJson: "[]" }, new Date(Date.now() - 3 * 86_400_000));
  // #1514: a group-chat row (recipient marks) and a delegate whose completion is Unconfirmed.
  saveDesktopChat(db, { id: "55555555-5555-4555-8555-555555555555", title: "Group chat", itemsJson: JSON.stringify([
    { kind: "user", id: "u1", text: "compare these", targets: ["claude", "codex"] },
    { kind: "reply", id: "r1", agent: "claude", text: "Compared." },
    { kind: "delegate", id: "d1", state: "failed", tail: [], completionUnconfirmed: true, error: "The agent replied but never exited.",
      proposal: { projectPath: "", instruction: "Push the branch", composedPrompt: "Push the branch" } },
  ]) }, new Date(Date.now() - 86_400_000));
  // Two starred groups (#765), so each group's filled header and its ink are measured.
  for (const [id, group] of [["33333333-3333-4333-8333-333333333333", "Work"], ["44444444-4444-4444-8444-444444444444", "Home"]] as const) {
    saveDesktopChat(db, { id, title: `${group} chat`, itemsJson: "[]" });
    groupDesktopChats(db, [id], group);
  }
  // Settings → Destinations (#686): an unnamed row and a named one, so both row kinds are measured.
  recordDestination(db, { surface: "discord", conversationId: "c1", kind: "channel", platformName: "general", parentName: "Guild" });
  recordDestination(db, { surface: "teams", conversationId: "t1", kind: "channel", platformName: "Ops", parentName: "Team" });
  setAlias(db, { surface: "teams", conversationId: "t1" }, "Ops room", () => []);
  // Persona (#858) and its Recent view (#860): a memory with a context label, so
  // its muted re: line is measured.
  await appendMemories(db, [{ id: "mem1", text: "Only in staging", context: "deploy cluster", createdAt: new Date().toISOString() }]);
  // #1670: a sprout held on a pinned signal, a refused write and a handoff, for the
  // Sprouts window's Signals view.
  const seeded = new Date();
  await writeFile(join(home.homeDir, ".bean", "routines", "deployer.json"), JSON.stringify({
    name: "deployer", group: "Ops", enabled: true, cron: "0 7 * * 1", steps: [{ kind: "chat", instruction: "ship it" }], sinks: {}, requires: [{ mode: "blockIf", key: "ci", is: "red" }],
  }), "utf8");
  applyGroupHold(db, { action: "pause", group: "Old crew", version: 0, until: null }, seeded); // #1671
  applyOwnerSignalMutation(db, { action: "pin", key: "ci", version: 0, value: "red", note: "until the fix lands" }, seeded);
  claimSchedulerLease(db, "seed", "seed", seeded.getTime(), 60_000);
  commitRunOutcome(db, "seed", {
    routine: "weekly", runId: "11111111-2222-4333-8444-555555555555", signals: [{ op: "set", key: "ci", value: "ok", ttlMinutes: null }],
    rejected: [{ op: "set", key: "quota", value: "low", sourceKind: "chat", stepId: "ship" }],
    handoffs: [{ edgeId: "gone", target: "deployer", action: "start", correlationId: "c", hopCount: 1, definitionHash: "old" }],
  }, seeded);
  releaseSchedulerLease(db, "seed");
  await seedWorks(home); // #1786: the Desk, with work in every state
  // A fake claude that reads its turns and never picks one up, so the chat's live row stays
  // "Not read yet" (#746) for the scan below.
  const bin = join(home.homeDir, "fake-bin");
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, "claude"), "#!/bin/sh\ncat > /dev/null\n", "utf8");
  await chmod(join(bin, "claude"), 0o755);
  const stub = await startStubOpenAI();
  const app = await launchBean({
    HOME: home.homeDir, OPENAI_BASE_URL: stub.url, PATH: [bin, "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(delimiter),
  });
  try {
    const avatar = await app.firstWindow();
    for (const kind of WINDOWS) {
      const [win] = await Promise.all([
        app.waitForEvent("window"),
        avatar.evaluate((k) => (window as unknown as { bean: { openComponent: (kind: string) => void } }).bean.openComponent(k), kind),
      ]);
      await win.waitForLoadState("domcontentloaded");
      // Seed the chat transcript with a Bean reply so its mascot row is measured too. The CLI
      // agents' mascots have no producer until Agent mode (#477) — seed them there.
      // The renderer subscribes in a mount effect, after domcontentloaded, and a push sent before
      // that is dropped — so re-send until the row shows (a duplicate row is harmless here).
      if (kind === "chat") {
        await expect(async () => {
          await app.evaluate(({ BrowserWindow }) => {
            BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith("/chat.html"))!
              .webContents.send("bean:interrupted-run-notice", [{ text: "Seeded reply", display: "Seeded reply" }]);
          });
          await win.locator(".bean-chat-row .bean-agent-avatar--bean").first().waitFor({ timeout: 1000 });
        }).toPass({ timeout: 10_000 });
        await expect(win.locator(".bean-chat-sidebar-set > .bean-chat-sidebar-group")).toHaveCount(2);
        // Open the chat's terminal pane (#663) so its shell output is scanned in both themes too.
        await win.locator(".bean-input--composer").focus();
        await win.keyboard.press("Control+Backquote");
        await expect(win.locator(".bean-term .xterm-rows")).toBeVisible();
        await win.keyboard.type("echo scanned");
        await win.keyboard.press("Enter");
        await expect(win.locator(".bean-term .xterm-rows")).toContainText("scanned");
        // A second tab (#674), so the strip's active and inactive tabs are both measured.
        await win.keyboard.press("Meta+t");
        await expect(win.locator(".bean-term").getByRole("tab")).toHaveCount(2);
      }
      await win.waitForTimeout(600);
      for (const theme of ["hearth", "graphite"]) {
        await setTheme(win, theme);
        expect(await win.evaluate(SCAN), `${kind} / ${theme}`).toEqual([]);
      }
      // The steps outline (design C): agent label ink on rows, the strip and the read view, plus the
      // composer-styled edit panel, in both themes.
      if (kind === "routines") {
        // #1671: By group, one group paused so its line, dots and Resume are measured.
        await win.getByRole("button", { name: "By group" }).click();
        await win.getByRole("button", { name: "Pause group Ops" }).click();
        await win.getByRole("button", { name: "Until I resume it" }).click();
        await expect(win.locator(".bean-routines-group-line")).toContainText("Paused until you resume it");
        for (const theme of ["hearth", "graphite"]) {
          await setTheme(win, theme);
          expect(await win.evaluate(SCAN), `routines by group / ${theme}`).toEqual([]);
        }
        // Resumed: the Signals scan below reads the sprout as held on its signal.
        await win.getByRole("button", { name: "Resume group Ops" }).click();
        await win.getByRole("button", { name: "Resume now" }).click();
        await expect(win.getByRole("button", { name: "Pause group Ops" })).toBeVisible();
        await win.locator(".bean-routines-row", { hasText: "weekly" }).click();
        await win.locator(".bean-routines-step").nth(1).locator(".bean-routines-step-row").click();
        for (const theme of ["hearth", "graphite"]) {
          await setTheme(win, theme);
          expect(await win.evaluate(SCAN), `routines steps outline / ${theme}`).toEqual([]);
        }
        await win.locator(".bean-routines-step").nth(1).getByRole("button", { name: "Edit", exact: true }).click();
        await win.locator(".bean-routines-step").nth(1).locator("textarea").focus();
        for (const theme of ["hearth", "graphite"]) {
          await setTheme(win, theme);
          expect(await win.evaluate(SCAN), `routines step edit panel / ${theme}`).toEqual([]);
          // The one box holds its field: the bare textarea stays inside the panel, and a command keeps
          // mono while prose (step 1) is set like the read view in both themes — not graphite's mono input.
          const fit = await win.locator(".bean-routines-step-edit").evaluate((panel) => {
            const box = panel.getBoundingClientRect();
            const field = panel.querySelector("textarea")!.getBoundingClientRect();
            return field.left >= box.left && field.right <= box.right;
          });
          expect(fit, `edit panel textarea fits / ${theme}`).toBe(true);
          expect(await win.locator(".bean-routines-step-edit textarea").evaluate((t) => getComputedStyle(t).fontFamily)).toMatch(/mono/i);
        }
        await win.locator(".bean-routines-step").nth(0).locator(".bean-routines-step-row").click();
        await win.locator(".bean-routines-step").nth(0).getByRole("button", { name: "Edit", exact: true }).click();
        for (const theme of ["hearth", "graphite"]) {
          await setTheme(win, theme);
          expect(await win.locator(".bean-routines-step-edit textarea").evaluate((t) => getComputedStyle(t).fontFamily), `prose field font / ${theme}`).not.toMatch(/mono/i);
        }
        // #1670: the Signals view, its folds open and an edit under way.
        // Its waiting run, only now: a group's resume skips earlier slots, so the scheduler's next tick (30 s) drops them.
        const slotAt = new Date().toISOString();
        upsertHeldSlot(db, { routine: "deployer", cron: "0 7 * * 1", tz: Intl.DateTimeFormat().resolvedOptions().timeZone, slotAt, blockedSince: slotAt });
        await win.locator("[data-signals-row]").click();
        const pane = win.locator(".bean-dash-signals");
        await expect(pane.getByRole("button", { name: "Run anyway" })).toBeVisible();
        await expect(pane.getByRole("button", { name: "Unpin & use ok" })).toBeVisible();
        await expect(pane.locator("[data-handoff]")).toHaveCount(1);
        await expect(pane.locator('[data-group-hold="Old crew"]')).toBeVisible();
        await pane.locator("[data-signal-rejections] summary").click();
        await expect(pane.getByRole("button", { name: "Allow…" })).toBeVisible();
        for (const theme of ["hearth", "graphite"]) {
          await setTheme(win, theme);
          expect(await win.evaluate(SCAN), `routines signals / ${theme}`).toEqual([]);
        }
        await pane.getByRole("button", { name: "Edit ci" }).click();
        await expect(pane.getByLabel("Value of ci")).toBeFocused();
        await pane.getByLabel("Value of ci").fill("not valid!");
        for (const theme of ["hearth", "graphite"]) {
          await setTheme(win, theme);
          expect(await win.evaluate(SCAN), `routines signals edit / ${theme}`).toEqual([]);
        }
      }
      // #860: Persona's Recent view, with the seeded memory.
      if (kind === "persona") {
        await win.getByRole("button", { name: "Recent", exact: true }).click();
        await expect(win.locator(".bean-dash-remembered-row")).toHaveCount(1);
        for (const theme of ["hearth", "graphite"]) {
          await setTheme(win, theme);
          expect(await win.evaluate(SCAN), `persona recent / ${theme}`).toEqual([]);
        }
      }
      // The Dashboard's Runs open on a run.
      if (kind === "dashboard") {
        await win.getByRole("button", { name: "Runs", exact: true }).click();
        await expect(win.locator(".bean-dash-title")).toContainText("weekly");
        for (const theme of ["hearth", "graphite"]) {
          await setTheme(win, theme);
          expect(await win.evaluate(SCAN), `dashboard runs / ${theme}`).toEqual([]);
        }
      }
      // #1786: the Desk, its folded reports open and a filter on.
      if (kind === "dashboard") {
        await win.getByRole("button", { name: /^Desk/ }).click();
        await expect(win.locator(".bean-desk-wait")).not.toHaveCount(0);
        await win.getByRole("button", { name: /reports to read/ }).click();
        for (const filter of ["All projects", "demo"]) {
          await win.getByRole("button", { name: filter, exact: true }).click();
          await expect(win.locator(".bean-desk-row")).not.toHaveCount(0);
          for (const theme of ["hearth", "graphite"]) {
            await setTheme(win, theme);
            expect(await win.evaluate(SCAN), `dashboard desk, ${filter} / ${theme}`).toEqual([]);
          }
        }
        // #1791: a sprout's questions, one answered with something else.
        await win.getByRole("button", { name: "Answer: Asked with a ticket" }).click();
        await win.getByRole("radio", { name: "Something else" }).first().check();
        for (const theme of ["hearth", "graphite"]) {
          await setTheme(win, theme);
          expect(await win.evaluate(SCAN), `dashboard questions / ${theme}`).toEqual([]);
        }
        await win.getByRole("button", { name: "Back", exact: true }).click();
        // #1787: a work's page, with its comment form and a step of its path (#1788) open.
        await win.getByRole("button", { name: "Review: Accept me" }).click();
        await expect(win.locator("video.bean-work-media")).toBeVisible();
        await win.getByRole("button", { name: "Send back" }).click();
        await win.locator(".bean-work-path button").first().click();
        for (const theme of ["hearth", "graphite"]) {
          await setTheme(win, theme);
          expect(await win.evaluate(SCAN), `dashboard work page / ${theme}`).toEqual([]);
        }
        // #1789: the Library, with a filter that finds something and a search that doesn't.
        await win.getByRole("button", { name: "Library", exact: true }).click();
        await win.getByRole("button", { name: "Not finished", exact: true }).click();
        await expect(win.locator(".bean-library-card")).toHaveCount(1);
        for (const theme of ["hearth", "graphite"]) {
          await setTheme(win, theme);
          expect(await win.evaluate(SCAN), `dashboard library / ${theme}`).toEqual([]);
        }
        await win.getByLabel("Search titles and summaries").fill("nope");
        await expect(win.getByRole("button", { name: "Search all projects" })).toBeVisible();
        for (const theme of ["hearth", "graphite"]) {
          await setTheme(win, theme);
          expect(await win.evaluate(SCAN), `dashboard library, no match / ${theme}`).toEqual([]);
        }
      }
      // #505: the history sidebar inline (default width) is covered above; narrow the window and
      // scan its overlay too.
      if (kind === "chat") {
        await expect(win.locator(".bean-chat-sidebar")).toBeVisible();
        await app.evaluate(({ BrowserWindow }) => {
          BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith("/chat.html"))!.setSize(500, 600);
        });
        await expect(win.locator(".bean-chat-sidebar")).toHaveCount(0);
        await win.getByRole("button", { name: "Show chat history" }).click();
        await expect(win.locator(".bean-chat-sidebar--overlay")).toBeVisible();
        for (const theme of ["hearth", "graphite"]) {
          await setTheme(win, theme);
          expect(await win.evaluate(SCAN), `chat overlay / ${theme}`).toEqual([]);
        }
        await win.keyboard.press("Escape");
        await expect(win.locator(".bean-chat-sidebar--overlay")).toHaveCount(0);
        // #740: a running Bean turn's working row and its Stop (still narrow, sidebar hidden).
        stub.queue({ hang: true });
        await win.locator(".bean-input--composer").fill("hold on");
        await win.locator(".bean-input--composer").press("Enter");
        const stop = win.locator(".bean-bubble--working").getByRole("button", { name: "Stop", exact: true });
        await expect(stop).toBeVisible();
        for (const theme of ["hearth", "graphite"]) {
          await setTheme(win, theme);
          expect(await win.evaluate(SCAN), `chat working row / ${theme}`).toEqual([]);
        }
        await stop.click();
        await expect(win.getByText("Stopped by you.")).toBeVisible();
        // #1673: a pending group pause card, and a sprout card on hold.
        for (const [name, args, shows] of [
          ["propose_group_pause", { action: "pause", group: "Ops", until: null }, "deployer"],
          ["propose_sprout_run", { routine: "deployer" }, "On hold"],
        ] as const) {
          stub.queue({ toolCall: { name, args } });
          await win.locator(".bean-input--composer").fill("go on");
          await win.locator(".bean-input--composer").press("Enter");
          await expect(win.locator(".bean-card").last()).toContainText(shows);
          for (const theme of ["hearth", "graphite"]) {
            await setTheme(win, theme);
            expect(await win.evaluate(SCAN), `${name} card / ${theme}`).toEqual([]);
          }
          await win.locator(".bean-card").last().getByRole("button", { name: "Cancel" }).click();
        }
        // #746: a live message the agent hasn't picked up — its outline and "Not read yet" caption
        // (revealed after ~1.5s; toBeVisible waits past the hidden phase).
        await win.locator(".bean-agent-seg--agent").click();
        await win.locator(".bean-chip-menu-row", { hasText: "Claude Code" }).first().click();
        await win.locator(".bean-input--composer").fill("not picked up");
        await win.locator(".bean-input--composer").press("Enter");
        // First launch from this chat (#1511): the inline picker asks where; the draft waits.
        // #1514: scan it open — the destination strip's prompt and its options, the focused one outlined.
        await expect(win.locator(".bean-project-picker .bean-project-option--on")).toBeVisible();
        for (const theme of ["hearth", "graphite"]) {
          await setTheme(win, theme);
          expect(await win.evaluate(SCAN), `chat project picker / ${theme}`).toEqual([]);
        }
        await win.locator(".bean-project-option", { hasText: "demo" }).click();
        await expect(win.locator(".bean-pending-caption")).toBeVisible({ timeout: 10_000 });
        for (const theme of ["hearth", "graphite"]) {
          await setTheme(win, theme);
          expect(await win.evaluate(SCAN), `chat pending row / ${theme}`).toEqual([]);
          // The outline is a graphic: 3:1 against the surface it sits on (WCAG 1.4.11).
          expect(await win.evaluate(OUTLINE), `pending outline / ${theme}`).toBeGreaterThanOrEqual(3);
        }
        // A grouped chat opened (sidebar inline again): its tinted active card's dim ink and star.
        await app.evaluate(({ BrowserWindow }) => {
          BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith("/chat.html"))!.setSize(1000, 700);
        });
        await win.locator(".bean-chat-sidebar-row", { hasText: "Work chat" }).locator(".bean-chat-sidebar-open").click();
        await expect(win.locator(".bean-chat-sidebar-set .bean-chat-sidebar-row--active")).toHaveCount(1);
        for (const theme of ["hearth", "graphite"]) {
          await setTheme(win, theme);
          expect(await win.evaluate(SCAN), `chat grouped active / ${theme}`).toEqual([]);
        }
        // …and a ⌘-selected grouped row's tint; the selection starts with the open chat, so both rows.
        await win.locator(".bean-chat-sidebar-row", { hasText: "Home chat" }).locator(".bean-chat-sidebar-open").click({ modifiers: ["Meta"] });
        await expect(win.locator(".bean-chat-sidebar-set .bean-chat-sidebar-row--selected")).toHaveCount(2);
        for (const theme of ["hearth", "graphite"]) {
          await setTheme(win, theme);
          expect(await win.evaluate(SCAN), `chat grouped selected / ${theme}`).toEqual([]);
        }
        // #1514: the group-chat row's recipient marks and the Unconfirmed delegate badge.
        await win.locator(".bean-chat-sidebar-row", { hasText: "Group chat" }).locator(".bean-chat-sidebar-open").click();
        const shownChat = win.locator(".bean-chat:not([hidden])");
        await expect(shownChat.locator(".bean-bubble-to")).toContainText("Claude Code ✓");
        await expect(shownChat.locator(".bean-delegate-state--unconfirmed")).toHaveText("Unconfirmed");
        for (const theme of ["hearth", "graphite"]) {
          await setTheme(win, theme);
          expect(await win.evaluate(SCAN), `chat group row + unconfirmed / ${theme}`).toEqual([]);
        }
      }
      await win.close();
    }
  } finally {
    await Promise.allSettled([app.close(), stub.close(), home.cleanup()]);
  }
});
