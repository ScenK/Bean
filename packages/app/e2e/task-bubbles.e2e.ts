import { test, expect } from "@playwright/test";
import { startStubOpenAI } from "./fixtures/stub-openai.js";
import { startTaskChat } from "./fixtures/task-chat.js";
import { launchBean } from "./fixtures/launch-app.js";
import { EARLIER_RUN, makeBeanHome, seedWorks } from "./fixtures/bean-home.js";

// The status bubbles (design 2a): a pushed job list renders above the bean, the avatar window
// grows upward to hold the stack without moving the bean, and an empty list shrinks it back.
test("status bubbles grow the avatar around a fixed bean and collapse when jobs clear", async () => {
  const home = await makeBeanHome({ disabledClis: ["claude", "codex", "opencode", "agy"] });
  const app = await launchBean({ HOME: home.homeDir });
  try {
    const page = await app.firstWindow();
    await expect(page.locator(".bean-orb-body")).toBeAttached();
    const avatarBounds = () => app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith("avatar.html"))!.getBounds());
    const beanCenter = async () => {
      const b = await avatarBounds();
      const r = await page.locator("#bean-orb").boundingBox();
      return { x: b.x + r!.x + r!.width / 2, y: b.y + r!.y + r!.height / 2 };
    };
    // The stack holds new/removed bubbles while hovered, and a click leaves the pointer on it, so
    // each push steps the pointer off first (as a user moving on would).
    const push = async (jobs: unknown[]) => {
      await page.locator(".bean-bubble-stack").dispatchEvent("pointerleave");
      await app.evaluate(({ BrowserWindow }, jobs) => {
        BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith("avatar.html"))!
          .webContents.send("bean:task-status", jobs);
      }, jobs);
    };

    const idle = await avatarBounds();
    const before = await beanCenter();
    const now = Date.now();
    await push([
      { id: "routine:nightly", kind: "routine", name: "nightly", line: "Run test suites", detail: "",
        steps: ["Pull repos", "Run test suites", "Write brief"], step: 1, startedAt: now - 65_000, state: "running" },
      { id: "d1", kind: "delegate", name: "demo", line: "Reading the <thread>…", detail: "fix the flaky test",
        startedAt: now - 5_000, state: "running" },
    ]);
    await expect(page.locator(".bean-bubble")).toHaveCount(2);
    await expect(page.locator(".bean-bubble--tail")).toHaveAttribute("data-id", "d1"); // newest gets the tail
    await expect(page.locator(`.bean-bubble[data-id="d1"] .bean-bubble-line`)).toContainText("<thread>"); // escaped, not parsed
    await expect.poll(async () => (await avatarBounds()).height).toBeGreaterThan(idle.height);
    const after = await beanCenter();
    expect(Math.abs(after.x - before.x)).toBeLessThan(2);
    expect(Math.abs(after.y - before.y)).toBeLessThan(2);

    if (process.env.BEAN_SHOT) { await page.waitForTimeout(800); await page.screenshot({ path: process.env.BEAN_SHOT.replace(".png", "-closed.png") }); }
    await page.locator('.bean-bubble[data-id="routine:nightly"]').click();
    await expect(page.locator(".bean-bubble-step")).toHaveCount(3);
    if (process.env.BEAN_SHOT) { await page.waitForTimeout(800); await page.screenshot({ path: process.env.BEAN_SHOT }); }

    // A failure stays until clicked away: first click expands it, the second asks main to dismiss.
    await app.evaluate(({ ipcMain }) => {
      ipcMain.on("bean:dismiss-task", (_e, id) => { (globalThis as { dismissed?: string }).dismissed = id; });
    });
    await push([{ id: "bot:discord", kind: "bot", name: "Discord", line: "exited unexpectedly (code 1)",
      detail: "exited unexpectedly (code 1)", startedAt: now, state: "failed", count: 3 }]);
    const failed = page.locator('.bean-bubble[data-id="bot:discord"]');
    await expect(failed.locator(".bean-bubble-meta")).toHaveText("failed ×3");
    await failed.click();
    await expect(page.locator(".bean-bubble-hint")).toBeVisible();
    await failed.click();
    await expect.poll(() => app.evaluate(() => (globalThis as { dismissed?: string }).dismissed)).toBe("bot:discord");

    // A busy chat channel: only the newest 4 show; the pill counts the rest (and their failures)
    // and expands them. The ChatOps turn bubble is the newest, so it keeps the tail.
    const many = [
      { id: "old-fail", kind: "delegate", name: "api", line: "Failed", detail: "", startedAt: now, state: "failed" },
      ...[1, 2, 3, 4, 5].map((n) => ({ id: `r${n}`, kind: "delegate", name: `job ${n}`, line: "Running…", detail: "", startedAt: now, state: "running" })),
      { id: "discord:turn:t1", kind: "chat", name: "Discord · #dev", line: "Replying to alice…", detail: "", startedAt: now, state: "running" },
    ];
    await push(many);
    await expect(page.locator(".bean-bubble")).toHaveCount(4);
    await expect(page.locator(".bean-bubble--tail")).toHaveAttribute("data-id", "discord:turn:t1");
    await expect(page.locator(".bean-bubble-more")).toHaveText("+3 more · 1 failed");
    await page.locator(".bean-bubble-more").click();
    await expect(page.locator(".bean-bubble")).toHaveCount(7);
    await expect(page.locator(".bean-bubble-more")).toHaveAttribute("aria-expanded", "true");
    await page.locator(".bean-bubble-more").click(); // "Show fewer"
    await expect(page.locator(".bean-bubble")).toHaveCount(4);
    await expect(page.locator(".bean-bubble-more")).toBeFocused(); // keyboard focus survives the re-render

    // The open job never folds into the pill: an older one folds in its place (#1093).
    const r6 = { id: "r6", kind: "delegate", name: "job 6", line: "Running…", detail: "", startedAt: now, state: "running" };
    await page.locator('.bean-bubble[data-id="r3"]').click();
    await expect(page.locator(".bean-bubble-line")).toHaveCount(1);
    await push([...many, r6]);
    await expect(page.locator(".bean-bubble")).toHaveCount(4);
    await expect(page.locator('.bean-bubble[data-id="r3"]')).toHaveAttribute("aria-expanded", "true");
    // An open job that leaves doesn't leave the visible ones muted.
    await push([...many.filter((j) => j.id !== "r3"), r6]);
    await expect(page.locator(".bean-bubble-line")).toHaveCount(4);
    // Focus on a job that then folds away lands on the newest bubble instead of vanishing.
    await page.locator('.bean-bubble[data-id="r4"]').focus();
    await push([...many, ...[6, 7].map((n) => ({ id: `r${n}`, kind: "delegate", name: `job ${n}`, line: "Running…", detail: "", startedAt: now, state: "running" }))]);
    await expect(page.locator(".bean-bubble--tail")).toBeFocused();

    await push([]);
    await expect(page.locator(".bean-bubble")).toHaveCount(0);
    await expect(page.locator(".bean-bubble-more")).toHaveCount(0);
    await expect.poll(avatarBounds).toEqual(idle);

    // Parked at the left screen edge, the bubble stays inside the window instead of spilling off.
    await app.evaluate(({ BrowserWindow, screen }) => {
      const work = screen.getPrimaryDisplay().workArea;
      BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith("avatar.html"))!
        .setBounds({ x: work.x, y: work.y + 400, width: 120, height: 120 });
    });
    await push([{ id: "d2", kind: "delegate", name: "demo", line: "hi", detail: "", startedAt: Date.now(), state: "running" }]);
    await expect(page.locator(".bean-bubble")).toHaveCount(1);
    await expect.poll(async () => (await page.locator(".bean-bubble").boundingBox())!.x).toBeGreaterThanOrEqual(0);
  } finally { await app.close(); await home.cleanup(); }
});

// #379, #1795: a finished routine bubble is one click to what its run did — it dismisses itself and opens
// the run's work, or the run in its sprout's History when it has none; an already-open Dashboard follows the next click.
// #1887: a chat task's bubble opens its chat even after the window that ran it closed.
test("a finished routine bubble opens the work of its run in the Dashboard, a failed turn's its chat", async () => {
  const home = await makeBeanHome({ disabledClis: ["claude", "codex", "opencode", "agy"], autoMemory: false });
  await seedWorks(home);
  const stub = await startStubOpenAI();
  const app = await launchBean({ HOME: home.homeDir, OPENAI_BASE_URL: stub.url });
  try {
    const page = await app.firstWindow();
    await expect(page.locator(".bean-orb-body")).toBeAttached();
    // The stack holds new/removed bubbles while hovered, and a click leaves the pointer on it, so
    // each push steps the pointer off first (as a user moving on would).
    const push = async (jobs: unknown[]) => {
      await page.locator(".bean-bubble-stack").dispatchEvent("pointerleave");
      await app.evaluate(({ BrowserWindow }, jobs) => {
        BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith("avatar.html"))!
          .webContents.send("bean:task-status", jobs);
      }, jobs);
    };
    await app.evaluate(({ ipcMain }) => {
      ipcMain.on("bean:dismiss-task", (_e, id) => { (globalThis as { dismissed?: string }).dismissed = id; });
    });
    const finished = (name: string, runId: string) => ({
      id: `routine:${name}`, kind: "routine", name, line: "Done · 2 steps", detail: "", steps: ["a", "b"],
      startedAt: Date.now(), state: "done", runId,
    });

    await push([finished("nightly", EARLIER_RUN)]);
    const bubble = page.locator('.bean-bubble[data-id="routine:nightly"]');
    await expect(bubble).toHaveAttribute("title", "Open in Dashboard");
    await expect(bubble).not.toHaveAttribute("aria-expanded", /.*/);
    const [dash] = await Promise.all([app.waitForEvent("window"), bubble.click()]);
    await dash.waitForLoadState("domcontentloaded");
    await expect.poll(() => app.evaluate(() => (globalThis as { dismissed?: string }).dismissed)).toBe("routine:nightly");
    await expect(dash.locator(".bean-work h1")).toHaveText("Checked");

    // Dashboard already open: the push reaches it; a run that made no work shows in Sprouts (#1797).
    await push([finished("weekly", "11111111-2222-4333-8444-555555555555")]);
    const [sprouts] = await Promise.all([app.waitForEvent("window"), page.locator('.bean-bubble[data-id="routine:weekly"]').click()]);
    await expect(sprouts.locator(".bean-routines-name-text")).toHaveText("weekly");
    await expect(sprouts.locator("details[open]").getByText("This run has no work.")).toBeVisible();

    // The menu's tile says how much waits.
    const waiting = await dash.locator(".bean-desk-nav-count").textContent();
    await page.evaluate(() => {
      document.getElementById("bean")!.dispatchEvent(new MouseEvent("mousedown", { button: 0 }));
      window.dispatchEvent(new MouseEvent("mouseup"));
    });
    await expect(page.locator('.bean-petal--menu[data-kind="dashboard"] .bean-petal-badge')).toHaveText(waiting!);

    // A real failed turn, its chat closed and Home shown since: the click opens that chat in a new window.
    const openChat = async () => {
      const [chat] = await Promise.all([app.waitForEvent("window"),
        page.evaluate(() => (window as unknown as { bean: { openComponent: (k: string) => void } }).bean.openComponent("chat"))]);
      return chat;
    };
    const chat = await openChat();
    await startTaskChat(chat);
    stub.queue({ status: 400 });
    await chat.locator(".bean-chat:not([hidden]) .bean-input--composer").fill("which chat was it");
    await chat.locator(".bean-chat:not([hidden]) .bean-send").click();
    const failedTurn = page.locator('.bean-bubble[data-id^="chat:error:"]');
    await expect(failedTurn).toBeAttached();
    await expect(chat.locator(".bean-chat-sidebar-row")).toContainText("which chat was it"); // saved
    const closed = chat.waitForEvent("close");
    await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith("/chat.html"))!.close(); });
    await closed;
    const [again] = await Promise.all([app.waitForEvent("window"), failedTurn.dispatchEvent("click")]);
    await expect(again.locator(".bean-chat-sidebar-row--active")).toContainText("which chat was it");
    await expect(again.locator(".bean-chat:not([hidden]) .bean-bubble--user")).toContainText("which chat was it");

    // #1951: closed again while Bean answers: the turn and its bubble go on, and the bubble opens its chat.
    stub.queue({ hang: true });
    await again.locator(".bean-chat:not([hidden]) .bean-input--composer").fill("take your time");
    await again.locator(".bean-chat:not([hidden]) .bean-send").click();
    const thinking = page.locator('.bean-bubble[data-id^="chat:"]', { hasText: "Thinking…" });
    await expect(thinking).toBeAttached();
    const gone = again.waitForEvent("close");
    await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith("/chat.html"))!.close(); });
    await gone;
    await expect(thinking).toBeAttached();
    const [third] = await Promise.all([app.waitForEvent("window"), thinking.dispatchEvent("click")]);
    await expect(third.locator(".bean-chat:not([hidden]) .bean-bubble--user").last()).toContainText("take your time");
  } finally { await Promise.allSettled([app.close(), stub.close(), home.cleanup()]); }
});

// #965: Stop's pill keeps one width — "Stopping…" under a held pointer mustn't grow it leftward over
// the bubble. #1681: a sibling run changes nothing about it.
test("an expanded sprout's Stop keeps its label beside a sibling run, and its width while stopping", async () => {
  const home = await makeBeanHome({ disabledClis: ["claude", "codex", "opencode", "agy"] });
  const app = await launchBean({ HOME: home.homeDir });
  try {
    const page = await app.firstWindow();
    await expect(page.locator(".bean-orb-body")).toBeAttached();
    const push = (jobs: unknown[]) => app.evaluate(({ BrowserWindow }, jobs) => {
      BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith("avatar.html"))!
        .webContents.send("bean:task-status", jobs);
    }, jobs);
    const now = Date.now();
    const run = (id: string, line = "Run test suites") => ({ id, kind: "routine", routine: "nightly", name: "nightly", line,
      detail: "", steps: ["Pull repos", "Run test suites"], step: 1, startedAt: now, state: "running" });
    await push([run("routine:nightly:1")]);
    await page.locator('.bean-bubble[data-id="routine:nightly:1"]').click();
    // Hold the stack as a pointer moving over it would (the window regrows under a real one, so it's flaky).
    await page.locator(".bean-bubble-stack").dispatchEvent("pointermove");
    const stop = page.locator(".bean-bubble-stop");
    const bubble = page.locator('.bean-bubble[data-id="routine:nightly:1"]');
    await expect(stop).toHaveText("Stop");
    // The stack re-renders its markup, so read each box in one evaluate rather than a stale handle.
    const box = (l: typeof stop) => l.evaluate((e) => { const r = e.getBoundingClientRect(); return { x: r.x, width: r.width }; });
    const { width } = await box(stop);
    const inside = async () => {
      const s = await box(stop), b = await box(bubble);
      expect(s.x).toBeGreaterThan(b.x);
      expect(s.x + s.width).toBeLessThan(b.x + b.width);
    };
    await inside();
    await push([run("routine:nightly:1", "Second step"), run("routine:nightly:2")]);
    await expect(bubble).toContainText("Second step");
    await expect(stop).toHaveText("Stop");
    await push([run("routine:nightly:1", "Stopping…"), run("routine:nightly:2")]);
    await expect(stop).toHaveText("Stopping…");
    expect((await box(stop)).width).toBeCloseTo(width, 0);
    await inside();
  } finally { await app.close(); await home.cleanup(); }
});

test("top-right persistent bubble keeps the bean still on hover/menu and never flashes above petals", async () => {
  const home = await makeBeanHome({ disabledClis: ["claude", "codex", "opencode", "agy"] });
  const app = await launchBean({ HOME: home.homeDir });
  try {
    const page = await app.firstWindow();
    await expect(page.locator(".bean-orb-body")).toBeAttached();
    const avatarWin = () => app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith("avatar.html"))!.getBounds());
    const beanCenter = async () => {
      const b = await avatarWin();
      const r = await page.locator("#bean-orb").boundingBox();
      return { x: b.x + r!.x + r!.width / 2, y: b.y + r!.y + r!.height / 2 };
    };
    // Park the idle avatar at the top-right corner and keep the hover poll from folding it.
    await app.evaluate(({ BrowserWindow, ipcMain, screen }) => {
      const win = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith("avatar.html"))!;
      ipcMain.emit("bean:move-window-by", { sender: win.webContents }, 10_000, -10_000);
      screen.getCursorScreenPoint = () => {
        const b = win.getBounds();
        return { x: b.x + b.width - 44, y: b.y + 44 };
      };
    });
    const corner = await beanCenter();
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith("avatar.html"))!
        .webContents.send("bean:task-status", [{
          id: "home:posts", kind: "home", name: "Bean", line: "Bean has 2 posts for you",
          detail: "", startedAt: Date.now(), state: "done", count: 2,
        }]);
    });
    await expect(page.locator("#bean-bubbles")).toHaveClass(/bean-bubbles--below/);
    const withBubble = await beanCenter();
    expect(Math.abs(withBubble.x - corner.x)).toBeLessThan(2);
    expect(Math.abs(withBubble.y - corner.y)).toBeLessThan(2);

    // Watch #bean-bubbles for any flip away from --below during hover, menu open, and collapse.
    await page.evaluate(() => {
      const el = document.getElementById("bean-bubbles")!;
      const flips: string[] = [];
      (window as unknown as { __bubbleFlips: string[] }).__bubbleFlips = flips;
      new MutationObserver(() => {
        if (!el.classList.contains("bean-bubbles--below")) flips.push(el.className);
      }).observe(el, { attributes: true, attributeFilter: ["class", "style"] });
    });

    // Hover to expand the dropbox: window origin and orb stay put.
    const beforeHover = await avatarWin();
    await page.evaluate(() => {
      const r = document.getElementById("bean-orb")!.getBoundingClientRect();
      document.documentElement.dispatchEvent(new MouseEvent("mousemove", { clientX: r.x + r.width / 2, clientY: r.y + r.height / 2 }));
    });
    await expect(page.locator("#bean")).toHaveClass(/bean-box--expanded/);
    expect(await avatarWin()).toEqual(beforeHover);
    const hovered = await beanCenter();
    expect(Math.abs(hovered.y - corner.y)).toBeLessThan(2);

    // Click to open petals: bubbles hide in place below, window origin and orb stay put.
    await page.evaluate(() => {
      document.getElementById("bean")!.dispatchEvent(new MouseEvent("mousedown", { button: 0 }));
      window.dispatchEvent(new MouseEvent("mouseup"));
    });
    await expect(page.locator(".bean-menu--open")).toBeAttached();
    await expect(page.locator("#bean-bubbles")).toHaveClass(/bean-bubbles--hidden/);
    const menuBounds = await avatarWin();
    expect({ x: menuBounds.x, y: menuBounds.y }).toEqual({ x: beforeHover.x, y: beforeHover.y });
    const inMenu = await beanCenter();
    expect(Math.abs(inMenu.x - corner.x)).toBeLessThan(2);
    expect(Math.abs(inMenu.y - corner.y)).toBeLessThan(2);

    // Close petals: bubbles re-appear below without ever flipping above.
    await page.keyboard.press("Escape");
    await expect(page.locator("#bean-bubbles")).not.toHaveClass(/bean-bubbles--hidden/);
    await expect.poll(avatarWin).toEqual(beforeHover);
    expect(await page.evaluate(() => (window as unknown as { __bubbleFlips: string[] }).__bubbleFlips)).toEqual([]);

    // Regression: closed menu tiles stay in the DOM at z-index:10 for their slide-out transition;
    // clicking a below-bean sprout bubble's text line or progress bar (overlapped by the closed
    // Chat tile) must expand/collapse its steps instead of opening the Chat window.
    await page.locator(".bean-bubble-stack").dispatchEvent("pointerleave");
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith("avatar.html"))!
        .webContents.send("bean:task-status", [{
          id: "routine:daily-idea", kind: "routine", routine: "Bean Daily Idea", name: "Bean Daily Idea",
          line: "Drafting ideas…", detail: "", steps: ["Gather", "Drafting ideas…", "Publish"],
          step: 1, startedAt: Date.now() - 10_000, state: "running",
        }]);
    });
    const sprout = page.locator('.bean-bubble[data-id="routine:daily-idea"]');
    await expect(sprout).toBeVisible();
    await expect(page.locator("#bean-bubbles")).toHaveClass(/bean-bubbles--below/);
    for (const sel of [".bean-bubble-line", ".bean-bubble-bar"]) {
      const hit = await page.locator(sel).evaluate((node) => {
        const r = node.getBoundingClientRect();
        // Probe the right half where the closed Chat tile sits (+52px translated).
        const target = document.elementFromPoint(r.left + r.width * 0.75, r.top + r.height / 2);
        return { inBubble: Boolean(target?.closest(".bean-bubble")), inMenu: Boolean(target?.closest("#bean-menu")) };
      });
      expect(hit).toEqual({ inBubble: true, inMenu: false });
    }
    const clickRightHalf = async (sel: string): Promise<void> => {
      const box = (await page.locator(sel).boundingBox())!;
      await page.mouse.click(box.x + box.width * 0.75, box.y + box.height / 2);
    };
    await clickRightHalf(".bean-bubble-line");
    await expect(page.locator(".bean-bubble-step")).toHaveCount(3);
    expect(app.windows()).toHaveLength(1);
    await clickRightHalf(".bean-bubble-bar");
    await expect(page.locator(".bean-bubble-step")).toHaveCount(0);
    expect(app.windows()).toHaveLength(1);
    await clickRightHalf(".bean-bubble-bar");
    await expect(page.locator(".bean-bubble-step")).toHaveCount(3);
    expect(app.windows()).toHaveLength(1);

    // Mid-screen with bubbles stacked above the bean: opening petals re-pins the fading stack
    // above the bean instead of leaving it over the petals while it fades out.
    await app.evaluate(({ BrowserWindow, ipcMain }) => {
      const win = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith("avatar.html"))!;
      ipcMain.emit("bean:move-window-by", { sender: win.webContents }, 0, 350);
    });
    await page.evaluate(() => window.bean.setAvatarMode("normal"));
    await expect(page.locator("#bean-bubbles")).not.toHaveClass(/bean-bubbles--below/);
    await page.evaluate(() => {
      document.getElementById("bean")!.dispatchEvent(new MouseEvent("mousedown", { button: 0 }));
      window.dispatchEvent(new MouseEvent("mouseup"));
    });
    await expect(page.locator(".bean-menu--open")).toBeAttached();
    const midOverlap = await page.evaluate(() => {
      const bub = document.getElementById("bean-bubbles")!.getBoundingClientRect();
      const orb = document.getElementById("bean-orb")!.getBoundingClientRect();
      return bub.bottom - orb.top;
    });
    expect(midOverlap).toBeLessThanOrEqual(0);
  } finally { await app.close(); await home.cleanup(); }
});
