import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { release } from "node:os";
import { fileURLToPath } from "node:url";
import { join, dirname } from "node:path";
import { buildHandshake, createHost, HOME_JOB_ID, homeJob, listenRemote, LOCAL_SHELL, shellClientId, visibleJobs, type ChatopsBot, type ChatopsState, type Host, type TaskJob } from "@bean/host";
import { BOT_ORDER, awaySurfaces, botLabel, chatopsMenuRows, setTrayAway, trayAwayOn } from "./chatops-tray-menu.js";
import { installAvatarControls } from "./avatar-window.js";
import { createAvatarLog } from "./avatar-log.js";
import { createMainLog, teeConsole } from "./main-log.js";
import { app, globalShortcut, ipcMain, dialog, BrowserWindow, nativeTheme, Notification, Tray, Menu, nativeImage, shell, powerSaveBlocker, powerMonitor, screen, webContents } from "electron";
import type { MenuItemConstructorOptions } from "electron";
import {
  beanDir, ensurePrivateBeanDir, avatarLogFile, projectBeanDir, dbFile, schedulerLeaseHolder, listSkillProposals,
  scratchDir, outboxDir, claimOutbox, ackOutbox, loadPersonaNameSync, personaFile,
} from "@bean/core";
import type { Transport } from "@bean/core";
import { createAvatarWindow, loadAvatarWindow, createComponentWindow } from "./windows.js";
import { registerIpc, registerShellIpc, buildDroppedUrlStore, buildTargetDelivery, buildChatPromptStore, buildInterruptedRunStore, notificationOpens, buildPendingUpdateStore, type ChatPromptPayload, type ComponentPayload } from "./ipc.js";
import { IPC, SHELL_ONLY_KINDS, type Theme, type ComponentKind, type DashboardTarget, type ChatDrop, type CoreStatus, type CoreSwitchOutcome, deviceName } from "./channels.js";
import { registerNoCore } from "./channel-contract.js";
import { addCore, coreCli, coreFile, coreLabel, loadCoreChoice, oneTimeCommand, parseRemoteCore, probeCore, saveCoreChoice, sshArgs, type CoreChoice, type SshRun } from "./core-store.js";
import { createDeviceAttention } from "./device-attention.js";
import { createRemoteCore, createRemoteHomePoll, HEARTBEAT_MS, registerRemoteIpc, type RemoteCore } from "./remote-core.js";
import { createRemoteJobs, type RemoteJobs } from "./remote-jobs.js";
import { createRemoteTray, type RemoteBotRow, type RemoteTray } from "./remote-tray.js";
import { coreSupportsOp, SHELL_REMOTE_OPS } from "@bean/host/legacy-ops";
import { saveTheme, themeFile } from "./theme-store.js";
import { chatShortcutFile, createChatShortcut } from "./chat-shortcut-registration.js";
import {
  hasRequestedNotificationPermission, markNotificationPermissionRequested, notificationPermissionFile,
} from "./notification-permission-store.js";
import { sendToWindow, trackComponentWindow } from "./component-window-registry.js";
import { createChatClose, type ChatClose } from "./chat-close.js";
import { createCoreSwitch, withDevices } from "./core-switch.js";
import { createDeviceAccess, macRemoteHandshake, phoneAttachFile, type DeviceAccessControl } from "./phone-attach.js";
import { createPush, hostPush, roomPush, HOST_PUSH_CHANNELS } from "./push.js";
import { createDelegateNotices, createPlanNotices, type NoticeChat } from "./plan-notices.js";
import { createTerminalTasks, type PtyFactory, type TerminalTasks } from "./terminal-tasks.js";
import { createShellOps } from "./shell-ops.js";
import { createKeepAwake, keepAwakeFile, keepAwakeTooltip, loadKeepAwake, saveKeepAwake, type KeepAwakeState } from "./keep-awake.js";
import { checkAndDownloadUpdate, installAndRelaunch, installWindowsUpdate, cleanupStagedUpdate, cleanupStaleUpdates } from "./updater.js";
import { TRAY_TINT, tintBitmap } from "./tray-icon.js";

// dist/main.js sits next to package.json (esbuild output isn't relocated).
const pkg = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "package.json"), "utf8"));

// The shell's own OS. Off macOS (Windows) the shell is remote-only: no local core, no SF Symbols, Ctrl
// for Cmd, and self-update hands off to the NSIS installer instead of swapping a bundle (#813, #1279).
const IS_MAC = process.platform === "darwin";
const IS_WIN = process.platform === "win32";
// How long a local-core quit waits for the chat window's close and its memory catch-up (one model
// call per chat) before exiting anyway — and a remote quit for a chat window that never put its
// Keep/Stop card up (a hung renderer).
const QUIT_MEMORY_WAIT_MS = 10_000;
// Windows toasts are attributed by AppUserModelID; without it they show as Electron (or not at all).
// Literal, not pkg.build.appId: electron-builder strips `build` from the packaged package.json, so
// that read threw at boot in the installed app (keep in sync with package.json build.appId).
if (process.platform === "win32") app.setAppUserModelId("dev.scenk.bean");

// Main-process errors to ~/Library/Logs/Bean/main.log (#1092), installed before anything else can
// fail: a packaged app's stdout is kept by nobody. Same file for local and remote cores; the console
// still prints (dev keeps its terminal). A --user-data-dir launch (e2e) keeps it inside that dir so
// tests never write to the real user's logs.
{
  const logsDir = app.commandLine.hasSwitch("user-data-dir") ? join(app.getPath("userData"), "logs") : app.getPath("logs");
  const mainLog = createMainLog(join(logsDir, "main.log"));
  teeConsole(mainLog);
  // Monitor only: Electron's own uncaught-exception handling (its error dialog) is unchanged.
  process.on("uncaughtExceptionMonitor", (err, origin) => { mainLog("uncaught", [origin, err]); });
  // Electron's main process warns (not throws) on these; a listener replaces that print, so print it here.
  process.on("unhandledRejection", (reason) => { console.error("bean: unhandled rejection", reason); });
}

// Module-level so the Tray isn't garbage-collected (which removes it from the menu bar).
let tray: Tray | undefined;

// app.exit, not app.quit: quit is async, so whenReady would still fire in the doomed
// duplicate and briefly create a second tray/avatar before dying.
if (!app.requestSingleInstanceLock()) app.exit(0);

// Electron doesn't reliably quit on terminal signals once we hold a tray + hidden dock;
// without this, Ctrl+C on `pnpm dev` (SIGINT) or the dev relauncher's kill (SIGTERM)
// leaves an orphaned Bean holding the single-instance lock.
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => app.quit());

// Every Bean window is a local file:// renderer. A web link in a note/chat body must never
// navigate the window (it would replace the UI with the page) or spawn an Electron popup —
// hand http(s) to the default browser instead. One place, so every surface is covered.
const openExternally = (url: string): boolean => {
  if (!/^https?:\/\//i.test(url)) return false;
  void shell.openExternal(url);
  return true;
};
app.on("web-contents-created", (_e, contents) => {
  contents.setWindowOpenHandler(({ url }) => { openExternally(url); return { action: "deny" }; });
  // Never let renderer-initiated navigation replace a Bean window (e.g. a local `file:///` link in Markdown).
  contents.on("will-navigate", (e, url) => {
    if (openExternally(url) || url !== contents.getURL()) e.preventDefault();
  });
});

app.whenReady().then(async () => {
  // Boot is the shell (windows, tray, theme, updater) plus, only when it's the selected core, the local
  // core (#810), or a remote core over SSH (#811). With no core attached Bean never touches ~/.bean: the
  // avatar opens Add a core instead. Switching cores saves the pick and restarts Bean.
  const userData = app.getPath("userData");
  // The last update's installer can't delete itself while it runs; sweep it (best-effort) now.
  if (IS_WIN) void cleanupStaleUpdates();
  const corePath = coreFile(userData);
  let coreChoice: CoreChoice = await loadCoreChoice(corePath, process.platform);
  const localCore = coreChoice.selected === "local";
  const remoteTarget = coreChoice.cores.find((c) => c.id === coreChoice.selected);
  const dir = beanDir();
  if (localCore) {
    ensurePrivateBeanDir(dir); // before anything below creates ~/.bean world-readable
    // Chat delegates with no project (and project-less routine steps) run here; spawn needs the cwd.
    mkdirSync(scratchDir(dir), { recursive: true });
  }
  // Packaged builds don't contain the monorepo root, so projectBeanDir()'s "../../../.bean"
  // walk resolves outside the app bundle. electron-builder copies .bean into Resources/builtin
  // instead (see package.json build.extraResources) — use that when packaged.
  const projectDir = app.isPackaged ? join(process.resourcesPath, "builtin") : projectBeanDir();

  let quitting = false;
  // A quit closes the chat window first, then the core remembers what its chats said last (#1888). Remote core: a quit is a deliberate detach (the core stops this
  // shell's work), so it goes through the Keep/Stop review, like a core switch. Local core: a quit stops
  // the work as it always did (no card, `quitClosing`; teardown runs first, `onQuitTeardown`), and the
  // exit waits for those last episodes, which extract in this process — capped, so a hung renderer or model
  // call can't hold the quit.
  let remote: RemoteCore | undefined;
  let host: Host | undefined;
  let quitReviewed = false;
  let quitClosing = false;
  app.on("before-quit", (e) => {
    // `remote`/`host` first: both are set only after componentWindows exists, so a boot that fails
    // before then still quits (no TDZ throw here).
    const chat = (remote || host) && !quitReviewed ? componentWindows.get("chat") : undefined;
    const chatOpen = chat !== undefined && !chat.isDestroyed();
    // Chat window or not: a chat's last episode may still be waiting for it to go quiet.
    const rememberOnQuit = remote || quitReviewed ? undefined : host?.rememberOnQuit;
    if (chatOpen || rememberOnQuit) {
      e.preventDefault();
      if (remote) {
        let settled = false;
        const quit = (): void => { if (settled) return; settled = true; quitReviewed = true; app.quit(); };
        closeChatThen("review", quit, () => { settled = true; });
        // A card the user is looking at waits for them; otherwise (a renderer that never answered, or a
        // Stop & close that hangs — say a start waiting on a reattach) the quit goes ahead
        // QUIT_MEMORY_WAIT_MS after the card was last up.
        let since = Date.now();
        const check = (): void => {
          if (settled) return;
          if (chatClose()?.reviewing()) since = Date.now();
          if (Date.now() - since >= QUIT_MEMORY_WAIT_MS) quit(); else setTimeout(check, 1_000);
        };
        setTimeout(check, 1_000);
        return;
      }
      quitReviewed = quitClosing = true;
      const closed = chatOpen ? new Promise<void>((r) => closeChatThen("quit", r)) : Promise.resolve(); // teardown runs before its `then`
      const deadline = new Promise<void>((r) => setTimeout(r, QUIT_MEMORY_WAIT_MS));
      void Promise.race([closed.then(() => rememberOnQuit?.()).then(() => coreSave.catch(() => {})), deadline]).then(() => app.quit());
      return;
    }
    quitting = true;
  });
  // Quit teardown (host `onQuit`, chat terminals) runs once, as soon as the quit can't be called off:
  // the real quit, or a local-core quit's first before-quit. The latter must not wait for the chat
  // close — its cleanup SIGTERMs live agents and drops their sessions, and the SIGKILL of their
  // process trees (tools in their own groups) then finds nothing and orphans them.
  const onQuitTeardown = (fn: () => void): void => {
    let ran = false;
    app.on("before-quit", () => {
      if (ran || !(quitting || quitClosing)) return;
      ran = true;
      fn();
    });
  };
  const avatar = createAvatarWindow();
  // Evidence for a vanished avatar (#757): renderer/GPU deaths, sleep, displays, each recovery click.
  const avatarLogPath = avatarLogFile(localCore ? dir : userData);
  const writeAvatarLog = createAvatarLog(avatarLogPath);
  let avatarLogOk = true;
  const avatarLog = (event: string, fields?: Record<string, unknown>): void => { avatarLogOk = writeAvatarLog(event, fields); };
  avatar.webContents.on("render-process-gone", (_e, d) => avatarLog("render-process-gone", { reason: d.reason, exitCode: d.exitCode }));
  avatar.webContents.on("did-fail-load", (_e, errorCode, errorDescription) => avatarLog("did-fail-load", { errorCode, errorDescription }));
  avatar.on("unresponsive", () => avatarLog("unresponsive"));
  avatar.on("responsive", () => avatarLog("responsive"));
  app.on("child-process-gone", (_e, d) => avatarLog("child-process-gone", { type: d.type, reason: d.reason, exitCode: d.exitCode }));
  powerMonitor.on("suspend", () => avatarLog("suspend"));
  powerMonitor.on("resume", () => avatarLog("resume"));
  screen.on("display-added", () => avatarLog("display-added"));
  screen.on("display-removed", () => avatarLog("display-removed"));
  const avatarControls = installAvatarControls(avatar, {
    log: (event, fields) => avatarLog(event, event === "bring-back" ? { ...fields, version: pkg.version, os: release() } : fields),
    // Only runs after a reload, long after the host exists.
    replay: () => broadcastJobs(),
    // A notification, not a dialog: a parentless showMessageBox is app-modal on macOS and freezes
    // main (delegates, sessions, quit) until dismissed (#1121).
    fail: () => new Notification({
      title: "Bean couldn't bring the avatar back",
      body: "Recovery did not stop any running work. Relaunch Bean when it finishes."
        + ` ${avatarLogOk ? `Log: ${avatarLogPath}` : "Log unavailable."}`,
    }).show(),
  });
  // e2e hook (avatar-visibility.e2e.ts): the tray menu item isn't reachable from Playwright.
  (globalThis as { beanBringBack?: () => void }).beanBringBack = avatarControls.bringBack;
  // Keep the Mac awake while Bean works, or always if the tray toggle is on (#188).
  const keepAwake = createKeepAwake({
    start: (type) => powerSaveBlocker.start(type),
    stop: (id) => powerSaveBlocker.stop(id),
    onChange: (held) => tray?.setToolTip(keepAwakeTooltip(held)),
  });
  // Main → renderer pushes, by client and chat (mount) id (push.ts). Client = webContents id here
  // only; which client holds a mount comes from the host's chat mounts, once the host exists.
  // Remote core: chat mount id → the window (webContents id) holding it (remote-core.ts).
  const remoteMounts = new Map<string, number>();
  let remoteIpc: ReturnType<typeof registerRemoteIpc> | undefined;
  // A remote core's polled pending Home count (#961), and its chats' work projected from their pushes
  // (#1440) — the core sends a shell no job feed.
  let homeCount = 0;
  let remoteJobs: RemoteJobs | undefined;
  // A remote core's tray rows (#1542): the menu is built synchronously, so it reads this cache.
  let remoteTray: RemoteTray | undefined;
  const broadcastJobs = (jobs: TaskJob[] = host?.taskStatus.visibleFor(LOCAL_SHELL) ?? remoteJobs?.list() ?? []): void => push.broadcast(IPC.taskStatus, jobs);
  const isChatClient = (clientId: number): boolean => componentWindows.get("chat")?.webContents.id === clientId;
  const isReportClient = (clientId: number): boolean => (["routines", "dashboard"] as const).some((k) => componentWindows.get(k)?.webContents.id === clientId);
  const push = createPush({
    clientOfMount: (mountId) => host?.handlers.chat.clientOf(mountId) ?? remoteMounts.get(mountId),
    client: (id) => webContents.fromId(id),
    clients: () => BrowserWindow.getAllWindows().map((w) => w.webContents),
  });
  let avatarReady = false;
  // The avatar's away pills (local core): bean.db is written by the bots' DM `away` command and the
  // tray toggle, so main polls it and pushes only changes — plus the current set on every avatar
  // load, since any reload (View → Reload, Bring Bean Back) starts the page with none.
  // ponytail: 5 s poll, up to 5 s late after a DM command; a bot→host notify if that ever matters.
  let awayNow: ChatopsBot[] = [];
  const pushAway = (): void => push.broadcast(IPC.awayChanged, awayNow);
  const refreshAway = (): void => {
    let next: ChatopsBot[];
    try { next = awaySurfaces(dir); } catch (err) { console.error("away state read failed:", err); return; }
    if (next.join() === awayNow.join()) return;
    awayNow = next;
    pushAway();
  };
  avatar.webContents.on("did-finish-load", pushAway);
  // Mirrors SettingsWindow.tsx's scheduleErrorClear (same 3s window): a tray-only cache of when
  // each bot's current error first appeared, so the submenu can stop showing a stale error even
  // though the host's bot state (shared with Settings) keeps it until overwritten. Updated by the
  // host's `bots.onEvent` below; read by buildChatopsSubmenu's displayState.
  const CHATOPS_ERROR_DISPLAY_MS = 3000;
  const chatopsErrorSince: Partial<Record<ChatopsBot, number>> = {};
  // Menu-bar app: Cmd+W (the default app-menu Close role) should tuck the pet away, not destroy
  // it, so avatar.html stays loaded once and the bean stays re-summonable. Real quits (Cmd+Q /
  // Exit) set `quitting` first (before-quit, below), so the close proceeds then.
  avatar.on("close", (e) => {
    if (quitting) return;
    e.preventDefault();
    avatar.hide();
  });

  // A second launch (e.g. double-clicking Bean.app again) just surfaces the bean.
  app.on("second-instance", () => {
    avatarControls.reveal();
  });

  // Monochrome template image (regenerate with scripts/generate-icons.mjs); macOS inverts
  // it automatically for light/dark menu bars, elsewhere it's tinted bean orange instead. Falls back
  // to 🫘 text (macOS) if the asset is missing. Representations are added explicitly so retina
  // reliably gets the @2x instead of an upscaled 16px (createFromPath's DPI-suffix detection proved
  // flaky here).
  const assetsPath = join(dirname(fileURLToPath(import.meta.url)), "..", "assets");
  const trayIcon = nativeImage.createEmpty();
  for (const [scaleFactor, file] of [[1, "beanTemplate.png"], [2, "beanTemplate@2x.png"]] as const) {
    const png = join(assetsPath, file);
    if (!existsSync(png)) continue;
    const buffer = readFileSync(png);
    if (IS_MAC) { trayIcon.addRepresentation({ scaleFactor, buffer }); continue; }
    const img = nativeImage.createFromBuffer(buffer);
    trayIcon.addRepresentation({ scaleFactor, ...img.getSize(), buffer: tintBitmap(img.toBitmap(), TRAY_TINT) });
  }
  if (IS_MAC) trayIcon.setTemplateImage(true);
  // Settings/Persona/About/Exit — the avatar's left-click quick actions (Chat/Skills/Projects/
  // Notes, see QUICK_ACTIONS in renderer/avatar.ts) cover the rest. No right-click on the tray.
  // Icons are SF Symbols via createMenuSymbol (macOS-native, no asset files needed; no icons
  // elsewhere); accelerators follow macOS convention (⌘, for preferences, ⌘Q for quit, Ctrl off
  // macOS) — About has none, matching the system App menu, where About never gets a shortcut either.
  const symbol = (name: string) => (IS_MAC ? nativeImage.createMenuSymbol(name) : undefined);
  // Discord/Teams start/stop, folded into one "Chat Bots" submenu item instead of one tray
  // row per bot. Mirrors SettingsWindow.tsx's own Start/Stop toggle — same host bot
  // supervisor, so both surfaces stay in sync. Rebuilt fresh in buildTrayMenu() below (not just
  // once here) so the checkbox/dot state is current every time the tray menu opens.
  const botItems = (status: Record<ChatopsBot, RemoteBotRow>, toggle: (bot: ChatopsBot, start: boolean) => void,
    canToggle: (start: boolean) => boolean): MenuItemConstructorOptions[] => {
    const items: MenuItemConstructorOptions[] = [];
    for (const row of chatopsMenuRows(status)) {
      const pending = status[row.bot].pending;
      items.push({
        label: `${row.dot} ${row.label}${pending ? ` — ${pending}` : ""}`,
        type: "checkbox",
        checked: row.checked,
        enabled: !pending && canToggle(!row.checked),
        click: () => {
          shell.beep();
          toggle(row.bot, !row.checked);
        },
      });
      if (row.error) items.push({ label: `⚠️ ${row.error}`, enabled: false });
    }
    return items;
  };
  const buildChatopsSubmenu = (): MenuItemConstructorOptions[] => {
    const rawStatus = host?.bots.status() ?? { discord: { running: false, enabled: false }, teams: { running: false, enabled: false } };
    // Drop an error once it's past CHATOPS_ERROR_DISPLAY_MS old — see chatopsErrorSince above.
    const displayState = (bot: ChatopsBot, s: ChatopsState): ChatopsState => {
      const since = chatopsErrorSince[bot];
      const stale = s.error && since !== undefined && Date.now() - since > CHATOPS_ERROR_DISPLAY_MS;
      return stale ? { running: s.running, enabled: s.enabled } : s;
    };
    const status: Record<ChatopsBot, ChatopsState> = {
      discord: displayState("discord", rawStatus.discord),
      teams: displayState("teams", rawStatus.teams),
    };
    const items = botItems(status, (bot, start) => (start ? host?.bots.start(bot) : host?.bots.stop(bot)), () => true);
    // Away mode per bot (#906): bean.db state, read fresh here so a DM `away on|off` shows on the
    // next open; independent of the bot process above. Off sends the summary to the owner's DM.
    items.push({ type: "separator" });
    for (const bot of BOT_ORDER) {
      let on = false;
      try { on = trayAwayOn(dir, bot); } catch (err) { console.error("away state read failed:", err); }
      items.push({
        label: `Away on ${botLabel(bot)}`,
        type: "checkbox",
        checked: on,
        click: (item) => void setTrayAway(dir, bot, item.checked).then(refreshAway, (err: unknown) => console.error("away toggle failed:", err)),
      });
    }
    return items;
  };
  // Open at Login: the OS login-item registration is the source of truth (no Bean state), read
  // fresh on every rebuild so removing Bean in System Settings → Login Items shows here. Packaged
  // only — dev would register node_modules' Electron.app — and on macOS only from /Applications,
  // since a DMG or translocated copy registers a path that later disappears.
  const buildLoginItemRows = (): MenuItemConstructorOptions[] => {
    if (!app.isPackaged) return [];
    if (IS_MAC && !app.isInApplicationsFolder()) {
      return [{ label: "Move Bean to Applications to open at login", icon: symbol("power"), enabled: false }];
    }
    const { openAtLogin, status } = app.getLoginItemSettings();
    const rows: MenuItemConstructorOptions[] = [{
      label: "Open at Login",
      icon: symbol("power"),
      type: "checkbox",
      checked: openAtLogin && status !== "requires-approval",
      click: (item) => {
        shell.beep();
        app.setLoginItemSettings({ openAtLogin: item.checked });
      },
    }];
    if (status === "requires-approval") {
      rows.push({ label: "Approve Bean in System Settings → General → Login Items", enabled: false });
    }
    return rows;
  };
  // Always-on + display persist in userData; loaded right after the tray exists, outside the
  // OpenAI-config `try`, so a bad API key can't leave them off. Both toggles share one chained
  // writer (fixed temp name) that writes the full state.
  const keepAwakePath = keepAwakeFile(app.getPath("userData"));
  let keepAwakeSave: Promise<void> = Promise.resolve();
  const keepAwakeTouched = new Set<keyof KeepAwakeState>(); // clicked before the load landed
  let keepAwakeSaved: KeepAwakeState = { alwaysOn: false, display: false }; // on disk; a failed save reverts to it
  let keepAwakeRev = 0;
  const toggleKeepAwake = (field: keyof KeepAwakeState, on: boolean): void => {
    shell.beep();
    keepAwakeTouched.add(field);
    if (field === "alwaysOn") keepAwake.setAlwaysOn(on);
    else keepAwake.setDisplay(on);
    const rev = ++keepAwakeRev;
    // Snapshot when the save runs (after the load), so an untouched field keeps its persisted value.
    let state: KeepAwakeState;
    keepAwakeSave = keepAwakeSave.then(() => {
      state = { alwaysOn: keepAwake.alwaysOn(), display: keepAwake.display() };
      return saveKeepAwake(keepAwakePath, state);
    }).then(() => { keepAwakeSaved = state; }, (e: unknown) => {
      // Back to what's on disk — only fields whose save never landed actually change.
      if (rev === keepAwakeRev) { keepAwake.setAlwaysOn(keepAwakeSaved.alwaysOn); keepAwake.setDisplay(keepAwakeSaved.display); }
      dialog.showErrorBox(field === "alwaysOn" ? (IS_MAC ? "Keep Mac Awake" : "Keep PC Awake") : "Keep Display On", `Couldn't save the setting: ${e instanceof Error ? e.message : String(e)}`);
    });
  };
  // Retro drafts waiting for review (#263) — shown only when there are some.
  const proposalRows = (): MenuItemConstructorOptions[] => {
    let n = remoteTray?.proposalCount() ?? 0;
    if (localCore) {
      try { n = listSkillProposals(dbFile(dir)).length; } catch (err) { console.error("skill proposals count failed:", err); }
    }
    return n ? [{ label: `${n} Skill Proposal${n === 1 ? "" : "s"} Waiting`, icon: symbol("sparkles"), click: () => openComponent("skills") }] : [];
  };
  // The core list (#811): this Mac (macOS only), the saved remote cores, and Add Core… A pick restarts Bean
  // on that core, after the chat window's Keep/Stop review.
  const buildCoreSubmenu = (): MenuItemConstructorOptions[] => [
    ...(IS_MAC
      ? [{ label: "This Mac", type: "radio" as const, checked: coreChoice.selected === "local", click: () => void switchCore("local") }] : []),
    ...coreChoice.cores.map((c) => ({ label: coreLabel(c), type: "radio" as const, checked: c.id === coreChoice.selected, click: () => void switchCore(c.id) })),
    { type: "separator" },
    { label: "Add Core…", click: () => openComponent("cores") },
  ];
  const coreRowLabel = (): string => (remoteTarget ? `Core: ${coreLabel(remoteTarget)}` : localCore ? "Core: This Mac" : "Core: None");
  // A remote core's Chat Bots (#1542): status and Start/Stop from the cache, never the local Away rows.
  const chatBotsRow = (): MenuItemConstructorOptions[] => {
    if (localCore) return [{ label: "Chat Bots", icon: symbol("message"), submenu: buildChatopsSubmenu() }];
    const rows = remoteTray?.botRows();
    const t = remoteTray;
    return rows && t ? [{ label: "Chat Bots", icon: symbol("message"), submenu: botItems(rows, t.toggle, t.canToggle) }] : [];
  };
  // A Start/Stop error lands after the menu closed: said as a notification then (the next open shows its row).
  let trayMenuOpen = false;
  const buildTrayMenu = (): Menu => {
    const menu = buildTrayMenuTemplate();
    menu.on("menu-will-show", () => { trayMenuOpen = true; });
    menu.on("menu-will-close", () => { trayMenuOpen = false; });
    return menu;
  };
  // Open chat from anywhere (#1733): held from the end of boot (`restore` below);
  // the menu item is greyed until then.
  const chatShortcut = createChatShortcut({
    file: chatShortcutFile(userData),
    mac: IS_MAC,
    register: (accelerator) => globalShortcut.register(accelerator, () => openChat()),
    unregister: (accelerator) => globalShortcut.unregister(accelerator),
  });
  app.on("will-quit", () => chatShortcut.release());
  // Display only: `globalShortcut` owns the key.
  const openChatRow = (): MenuItemConstructorOptions => {
    const { choice, registered } = chatShortcut.state();
    return {
      label: "Open Chat", icon: symbol("bubble.left"), enabled: avatarReady, click: () => openChat(),
      ...(choice !== null && registered ? { accelerator: choice, registerAccelerator: false } : {}),
    };
  };
  const buildTrayMenuTemplate = (): Menu => Menu.buildFromTemplate([
    openChatRow(),
    { label: "Bring Bean Back", icon: symbol("location"), click: () => avatarControls.bringBack() },
    { label: coreRowLabel(), icon: symbol("server.rack"), submenu: buildCoreSubmenu() },
    ...proposalRows(),
    { label: "Settings", icon: symbol("gearshape"), accelerator: "CmdOrCtrl+,", click: () => openComponent("settings") },
    ...chatBotsRow(),
    { label: IS_MAC ? "Keep Mac Awake" : "Keep PC Awake", icon: symbol("cup.and.saucer"), type: "checkbox", checked: keepAwake.alwaysOn(), click: (item) => toggleKeepAwake("alwaysOn", item.checked) },
    // Greyed (no click, no beep) while Keep Mac Awake is off; the remembered choice still shows.
    { label: "Keep Display On", icon: symbol("display"), type: "checkbox", checked: keepAwake.display(), enabled: keepAwake.alwaysOn(), click: (item) => toggleKeepAwake("display", item.checked) },
    ...buildLoginItemRows(),
    { label: "Persona", icon: symbol("person.crop.circle"), accelerator: "CmdOrCtrl+P", click: () => openComponent("persona") },
    { label: "About", icon: symbol("info.circle"), click: () => openComponent("about") },
    { label: "Exit", icon: symbol("rectangle.portrait.and.arrow.right"), accelerator: "CmdOrCtrl+Q", click: () => app.quit() },
  ]);
  let trayMenu = buildTrayMenu();
  tray = new Tray(trayIcon);
  if (trayIcon.isEmpty()) tray.setTitle("🫘");
  tray.setToolTip(keepAwakeTooltip(keepAwake.held()));
  // Head of the save chain, so the persisted baseline is set before any early toggle's save runs.
  keepAwakeSave = loadKeepAwake(keepAwakePath).then((state) => {
    keepAwakeSaved = state;
    if (!keepAwakeTouched.has("display")) keepAwake.setDisplay(state.display);
    if (!keepAwakeTouched.has("alwaysOn")) keepAwake.setAlwaysOn(state.alwaysOn);
  });
  // A hidden avatar (tucked away by Cmd+W) is re-summoned by the first tray click; when the
  // bean is already visible, the click pops the menu as usual.
  const popTrayMenu = (): void => {
    trayMenu = buildTrayMenu();
    tray?.popUpContextMenu(trayMenu);
    remoteTray?.refresh(); // for the next open; this one shows the cache
  };
  tray.on("click", () => {
    if (!avatar.isDestroyed() && !avatar.isVisible()) {
      avatarControls.reveal();
      return;
    }
    popTrayMenu();
  });
  // Windows opens a tray icon's menu on right-click (always the menu, even with the bean hidden); there's
  // no context menu set, so wire it here.
  if (IS_WIN) tray.on("right-click", popTrayMenu);
  // Menu-bar app: no Dock icon; the tray is the persistent presence. Packaged builds are
  // already dock-less via LSUIElement (package.json build.mac.extendInfo), so this is only a
  // dev-run flip — and it stays AFTER Tray creation, and skipped entirely in dev: macOS 26.5
  // (Tahoe) races async status-item placement and can park the tray icon off-screen when the
  // app flips its activation policy (or owns floating windows) around Tray creation, see
  // .memory/safety-tray-tahoe-placement.md. Dev keeps the Dock icon, which doubles as the
  // re-summon path (the "activate" handler below) when the tray icon loses that race.
  if (app.isPackaged) app.dock?.hide();
  // Dock-icon click (dev only; packaged has no Dock icon) surfaces a Cmd+W-hidden bean —
  // mirrors the tray-click re-summon so a lost tray icon never strands the pet.
  app.on("activate", () => {
    avatarControls.reveal();
  });

  // The host registers its own synchronous teardown (delegates, live sessions, the scheduler and
  // its lease, the routine builder, the Discord and Teams bots) through `onQuit`; the shell-owned
  // pieces stop here.
  let killAllTerminals: () => void = () => {};
  // Chat terminals' shells and their jobs.
  onQuitTeardown(() => killAllTerminals());
  const componentWindows = new Map<ComponentKind, BrowserWindow>();
  const idleSeconds = (): number | undefined => { try { return powerMonitor.getSystemIdleTime(); } catch { return undefined; } };
  // What the person here looks at (#1975): the local core is told, a remote one gets it with a heartbeat.
  const attention = createDeviceAttention({
    isChatClient, isReportClient, power: powerMonitor,
    send: (shown) => { if (remote) remote.heartbeat(); else host?.attachments.localAttention({ ...shown, idleS: idleSeconds() }); },
    ...(localCore ? { refreshMs: HEARTBEAT_MS } : {}),
  });
  // Each chat window's close requests (chat-close.ts), answered only by its own renderer.
  const chatCloses = new WeakMap<BrowserWindow, ChatClose<number>>();
  const chatClose = (): ChatClose<number> | undefined => {
    const chat = componentWindows.get("chat");
    return chat && !chat.isDestroyed() ? chatCloses.get(chat) : undefined;
  };
  ipcMain.on(IPC.allowChatClose, (evt, requestId: unknown) => chatClose()?.allowClose(evt.sender.id, requestId));
  ipcMain.on(IPC.hideChat, (evt, requestId: unknown) => chatClose()?.hideChat(evt.sender.id, requestId));
  ipcMain.handle(IPC.claimChatClose, async (evt, requestId: unknown) =>
    (await coreSwitch.approve(evt.sender.id, requestId)) && (chatClose()?.claim(evt.sender.id, requestId) ?? false));
  ipcMain.on(IPC.showChatForReview, (evt, requestId: unknown) => chatClose()?.showChatForReview(evt.sender.id, requestId));
  ipcMain.handle(IPC.chatCloseStopping, (evt, requestId: unknown) => {
    chatClose()?.stopping(evt.sender.id, requestId);
    return coreSwitch.approve(evt.sender.id, requestId);
  });
  // A core switch or a quit waits for the chat window to close through its review (`review`: the
  // Keep/Stop card for busy work, shown even from a tucked window; `quit`: no card); "Keep working"
  // (chatCloseKept) calls it off.
  // A chat renderer that died (often unseen, tucked) took its terminals and off-the-record chats with it: a sticky
  // bubble says so. A remote shell's job list is only the Home bubble, so it gets a notification instead.
  const chatCrashed = (offRecord: boolean): void => {
    const text = `The chat window closed unexpectedly. Its terminals stopped; Bean's work continues.${offRecord ? " Off-the-record chats ended." : ""}`;
    if (host) {
      host.taskStatus.error("chat:crashed", { kind: "chat", name: "Chat", line: "Chat closed unexpectedly",
        detail: text });
    } else if (Notification.isSupported()) {
      new Notification({ title: "Bean", body: text }).show();
    }
  };
  const closeChatThen = (mode: "review" | "quit", run: () => void, kept?: () => void): void => {
    const close = chatClose();
    if (!close) { run(); return; }
    close.request(mode, { run, kept });
  };
  // Every cores.json write goes through one chain, each with the whole current choice.
  let coreSave: Promise<void> = Promise.resolve();
  const saveCores = (): Promise<void> => {
    const snapshot = coreChoice;
    coreSave = coreSave.catch(() => {}).then(() => saveCoreChoice(corePath, snapshot));
    return coreSave;
  };
  const coreSwitch = createCoreSwitch<number>({
    busy: () => {
      if (!host) return undefined;
      const { attachments, chatRooms } = host;
      const name = (shell: string): string => deviceName(attachments.deviceOf(shell));
      return withDevices(host.coreUpdate.busy(), attachments.seen().map((d) => ({ id: d.id, name: deviceName(d.device), connected: d.connected })),
        chatRooms.remotePrivates().map((p) => ({ ...p, name: name(p.owner), work: chatRooms.device(p.owner) })));
    },
    fence: (on) => host?.fenceRemote(on ? "Bean on that Mac is switching to another core." : undefined),
    label: (id) => { const c = coreChoice.cores.find((x) => x.id === id); return c ? coreLabel(c) : "This Mac"; },
    selected: () => coreChoice.selected,
    select: async (id) => {
      const before = coreChoice.selected;
      coreChoice = { ...coreChoice, selected: id };
      try { await saveCores(); } catch (err) { coreChoice = { ...coreChoice, selected: before }; throw err; }
    },
    chat: chatClose,
    openForReview: () => {
      openComponent("chat", undefined, true);
      const win = componentWindows.get("chat");
      if (!win) return undefined;
      win.once("show", () => toFront(win)); // the tray's pick may come from another app
      win.webContents.once("did-fail-load", () => { if (!win.isDestroyed()) win.destroy(); });
      return {
        close: () => { if (!win.isDestroyed()) win.close(); },
        destroy: () => { if (!win.isDestroyed()) win.destroy(); },
      };
    },
    front: () => { const win = componentWindows.get("chat"); if (win) toFront(win); },
    restart: () => { app.relaunch(); app.quit(); },
    // A notification, not a dialog: the core and its work go on (safety-no-parentless-modal-in-main).
    failed: (err) => {
      console.error("core switch: couldn't save the choice", err);
      if (Notification.isSupported()) new Notification({ title: "Bean couldn't switch cores", body: err instanceof Error ? err.message : String(err) }).show();
    },
    quitting: () => quitting || quitClosing,
  });
  const switchCore = (id: unknown): Promise<CoreSwitchOutcome> => {
    const known = id === "local" ? IS_MAC : coreChoice.cores.some((c) => c.id === id);
    if (!known || id === coreChoice.selected) return Promise.resolve("refused");
    return coreSwitch.to(id as string);
  };
  const coreStatus = (): CoreStatus => (remote ? remote.status() : host ? { kind: "local" } : { kind: "none" });
  // Drop-race fix: a URL dropped on the avatar can reach a chat window
  // whose renderer hasn't mounted (and subscribed to componentDroppedUrl) yet, silently losing
  // the push. droppedUrlStore.get() is stashed alongside every push so the renderer can pull it
  // on mount instead.
  const droppedUrlStore = buildDroppedUrlStore();
  // What to open in the Dashboard or Sprouts panel.
  const targets = buildTargetDelivery();
  const openComponent = (requested: ComponentKind, requestedPayload?: ComponentPayload, hidden = false): void => {
    // No core attached: every window that needs one opens Add a core instead (#810).
    const noCore = !host && !remote && !SHELL_ONLY_KINDS.includes(requested);
    const kind = noCore ? "cores" : requested;
    const payload = noCore ? undefined : requestedPayload;
    // A chat payload is a ChatDrop by now (openComponentPayload checks it per kind).
    const droppedUrl = kind === "chat" ? payload as ChatDrop | undefined : undefined;
    const existing = componentWindows.get(kind);
    if (existing && !existing.isDestroyed()) {
      if (existing.isMinimized()) existing.restore();
      // A tucked chat comes back as it was; any re-summon calls off a hide still on its way.
      chatCloses.get(existing)?.summon();
      if (kind === "chat") coreSwitch.summoned();
      existing.focus();
      targets.deliver(kind, payload, { loading: existing.webContents.isLoading(), push: (channel, target) => sendToWindow(existing, channel, target) });
      if (droppedUrl && kind === "chat") {
        droppedUrlStore.set(droppedUrl);
        sendToWindow(existing, IPC.componentDroppedUrl, droppedUrl);
      }
      return;
    }
    // Defense-in-depth: with hide-on-close the avatar isn't destroyed in normal use, but never
    // call getBounds() on a destroyed window (it throws) — fall back to default placement.
    const anchor = avatar.isDestroyed() ? undefined : avatar.getBounds();
    const win = createComponentWindow(kind, anchor, hidden);
    trackComponentWindow(componentWindows, kind, win);
    if (kind === "chat" || kind === "routines" || kind === "dashboard") attention.watch(win);
    if (kind === "chat") {
      // Captured now: the webContents is destroyed by the time `closed` fires.
      const clientId = win.webContents.id;
      let offRecord = false; // read before the crashed window's chats are released
      const close = createChatClose(clientId, {
        // A mounted page listens even before did-finish-load, and sendToWindow's wait can miss that event's
        // delivery (isLoadingMainFrame is still true inside it).
        send: (req) => {
          if (chatCloses.get(win)?.mounted() && !win.webContents.isDestroyed()) win.webContents.send(IPC.reviewBeforeClose, req);
          else sendToWindow(win, IPC.reviewBeforeClose, req);
        },
        hide: () => { if (!win.isDestroyed()) win.hide(); },
        show: () => { if (!win.isDestroyed()) win.show(); },
        close: () => { if (!win.isDestroyed()) win.close(); },
        destroy: () => { if (!win.isDestroyed()) win.destroy(); },
        crashed: () => chatCrashed(offRecord),
        quitting: () => quitting,
      });
      chatCloses.set(win, close);
      win.on("close", (e) => {
        // Cmd+W / the close button: held open for the renderer's answer — hide (`hideChat`: work or
        // unsaved state in some chat, no card, no Dock tile) or close (`allowChatClose`, after the
        // final saves and close-time memory). A quit or an allowed close passes through, and only
        // then does the window leave the registry (safety-window-behavior: chat is its own window,
        // so this never touches avatar/intake).
        if (close.onNativeClose()) { e.preventDefault(); return; }
        if (componentWindows.get(kind) === win) componentWindows.delete(kind);
      });
      // A dead renderer can't answer a close: destroyed, its cleanup below.
      win.webContents.on("render-process-gone", (_e, d) => {
        offRecord = host ? host.chatRooms.hasPrivate(LOCAL_SHELL) : remoteIpc?.hasPrivate() ?? false;
        close.renderGone(d.reason);
      });
      // A reload (Cmd+R) keeps this webContents but drops the page without its unmount releases: free
      // the old page's chats, or their threads stay held and the new page's restore is refused.
      // did-navigate, not did-start-navigation: a link click starts one that will-navigate cancels.
      win.webContents.on("did-navigate", () => {
        close.navigated();
        // A chat only loses the old page's view (#1890): its work and cards wait for the new one.
        host?.handlers.chat.reloadClient(clientId);
        remoteIpc?.reloadClient(clientId);
      });
      win.on("closed", () => {
        host?.handlers.chat.releaseClient(clientId);
        remoteIpc?.releaseClient(clientId);
        close.closed();
      });
    }
    if (kind === "settings") {
      // A recording that never got to say it ended: the window closed, reloaded or died.
      win.on("closed", () => chatShortcut.restore());
      win.webContents.on("did-navigate", () => chatShortcut.restore());
      win.webContents.on("render-process-gone", () => chatShortcut.restore());
    }
    if (droppedUrl && kind === "chat") {
      droppedUrlStore.set(droppedUrl);
      sendToWindow(win, IPC.componentDroppedUrl, droppedUrl);
    }
    targets.deliver(kind, payload);
  };
  // The chat window on Home (#961): pushed to an open window, pulled by one still loading. `asked` = for Home itself; else
  // a new window may go back to the chat it showed last instead (#1951).
  let pendingHome: boolean | "default" = false;
  const openChatHome = (asked = true): void => {
    const open = componentWindows.get("chat");
    const fresh = !open || open.isDestroyed();
    openComponent("chat");
    const chat = componentWindows.get("chat");
    if (!chat || chat.isDestroyed()) return; // no core: Add a core opened instead
    if (fresh && !asked) { pendingHome = "default"; return; }
    if (chat.webContents.isLoading()) pendingHome = true;
    sendToWindow(chat, IPC.chatShowHome, undefined);
  };
  const toFront = (win: BrowserWindow): void => {
    if (win.isDestroyed()) return;
    if (IS_MAC) app.focus({ steal: true }); // focus() alone doesn't bring Bean over another active app
    win.focus();
  };
  // The shortcut and the menu bar's Open Chat (#1733): the open chat as it was left, or a new window (openChatHome's default), in front of whatever app is active and ready to type.
  const openChat = (): void => {
    if (!avatarReady) return; // still booting: no core yet doesn't mean none is picked
    const open = (): BrowserWindow | undefined => componentWindows.get(host || remote ? "chat" : "cores");
    const existing = open();
    if (existing && !existing.isDestroyed()) openComponent("chat"); else openChatHome(false);
    const win = open();
    if (!win || win.isDestroyed()) return;
    const front = (): void => toFront(win);
    front();
    if (win !== existing) win.once("show", front); // a new window shows once painted
    else if (host || remote) sendToWindow(win, IPC.chatFocusComposer, undefined);
  };
  // e2e hook, as beanBringBack: neither a system-wide key nor the menu bar is reachable from Playwright.
  (globalThis as { beanOpenChat?: () => void }).beanOpenChat = openChat;
  // A bot live session bubble's click: the chat window on that synced chat; `desktop` = a saved chat by its id (a work's
  // Open chat, #1792), which needs no live mount. The target is stored and
  // the push only says "claim it" — a window whose mount effect hasn't subscribed yet claims it on
  // mount instead, so the click is never lost in between (.memory/project-e2e-ipc-ready-race.md).
  // `mountId` = the chat that asked, shown as is when the window still holds it.
  let pendingSynced: { surface: "discord" | "teams" | "desktop"; conversationId: string; mountId?: string } | undefined;
  const openChatOn = (target: NonNullable<typeof pendingSynced>): void => {
    openComponent("chat");
    const chat = componentWindows.get("chat");
    if (!chat || chat.isDestroyed()) return; // no core: Add a core opened instead
    pendingSynced = target;
    sendToWindow(chat, IPC.chatShowSynced, undefined);
  };
  ipcMain.on(IPC.openChatSynced, (_e, surface: unknown, conversationId: unknown) => {
    if ((surface !== "discord" && surface !== "teams" && surface !== "desktop") || typeof conversationId !== "string") return;
    openChatOn({ surface, conversationId });
  });
  ipcMain.handle(IPC.getPendingChatSynced, () => { const t = pendingSynced; pendingSynced = undefined; return t; });
  // A chat task's bubble or notification click: bring up the chat window on the chat that owns it. By its
  // thread (#1887), so a window opened after the owner's closed lands on it too; a chat with no thread
  // (unsaved, off the record) only exists in the window that holds its mount.
  const showChatOf = (mountId?: string, chatId?: string): void => {
    if (chatId !== undefined) { openChatOn({ surface: "desktop", conversationId: chatId, ...(mountId !== undefined ? { mountId } : {}) }); return; }
    openComponent("chat");
    if (mountId !== undefined) push.send(mountId, IPC.showChatMount, mountId);
  };
  ipcMain.on(IPC.openChatMount, (_e, mountId: unknown, chatId: unknown) => {
    if (typeof mountId === "string") showChatOf(mountId, typeof chatId === "string" ? chatId : undefined);
  });
  // Chat-target skill runs: stash the composed prompt (pull-on-mount, same race fix as
  // droppedUrlStore) and open/focus the chat window; an already-mounted chat also gets the push.
  const chatPromptStore = buildChatPromptStore();
  const interruptedRunStore = buildInterruptedRunStore();
  const pendingUpdateStore = buildPendingUpdateStore();
  const runInChat = (payload: ChatPromptPayload): void => {
    chatPromptStore.set(payload);
    openComponent("chat");
    const chat = componentWindows.get("chat");
    if (chat) sendToWindow(chat, IPC.chatPrompt, payload);
  };

  const themePath = themeFile(userData);
  const systemTheme = (): Theme => (nativeTheme.shouldUseDarkColors ? "graphite" : "hearth");
  let currentTheme: Theme = systemTheme();
  const getCurrentTheme = (): Theme => currentTheme;
  const setCurrentTheme = async (theme: Theme): Promise<void> => {
    currentTheme = theme;
    await saveTheme(themePath, theme);
  };

  // Tie the in-app theme to the OS light/dark setting: whenever the system
  // appearance changes, follow it live (the manual toggle still works, but a
  // later system change will win the next time the OS setting flips).
  nativeTheme.on("updated", () => {
    const next = systemTheme();
    if (next === currentTheme) return;
    currentTheme = next;
    push.broadcast(IPC.themeChanged, next);
  });

  // Desktop notifications: reminders, sprout digests and alarms (the host's `notification`).
  const personaTitle = (): string =>
    (localCore ? loadPersonaNameSync(personaFile(dir), personaFile(projectDir)).trim() || "Bean" : "Bean");
  const shownNotifications = new Set<Notification>();
  const notificationTransport: Transport = {
    name: "notification",
    available: () => Notification.isSupported(),
    send: (msg) => {
      const n = new Notification({ title: msg.title ?? personaTitle(), body: msg.body });
      const opens = notificationOpens(msg.meta);
      const release = (): void => { shownNotifications.delete(n); };
      n.on("click", () => { release(); if (opens.home) openChatHome(); else openComponent(opens.kind, opens.target); });
      n.on("close", release);
      // Electron drops a garbage-collected Notification's click handler, so a click hours later
      // would do nothing. ponytail: keep the newest 20 (`close` isn't guaranteed to fire); an
      // older one's click just activates Bean.
      shownNotifications.add(n);
      if (shownNotifications.size > 20) shownNotifications.delete(shownNotifications.values().next().value!);
      n.show();
    },
  };
  // A chat plan's finish, unasked pause or expiry (#1456, #1948) or a chat delegate run's end (#1561): raised here from
  // the plan's own moves, a remote chat's sidebar row, or the `delegate` push; fixed wording, not while the chat
  // is the one the focused chat window shows; a click shows that chat, open in a window or not.
  const chatOf = (mountId: string): string | undefined => (host ? host.chatOf(mountId) : remoteIpc?.threadOf(mountId));
  const chatNoticeDeps = {
    focused: ({ chatId, mountId }: NoticeChat) => {
      const { foreground, activeChatId } = attention.current();
      if (!foreground || componentWindows.get("chat")?.isFocused() !== true) return false;
      const chat = chatId ?? (mountId === undefined ? undefined : chatOf(mountId));
      return chat === undefined || activeChatId === chat;
    },
    show: ({ chatId, mountId }: NoticeChat, body: string) => {
      if (!Notification.isSupported()) return;
      const n = new Notification({ title: personaTitle(), body });
      const release = (): void => { shownNotifications.delete(n); };
      n.on("click", () => { release(); showChatOf(mountId, chatId ?? (mountId === undefined ? undefined : chatOf(mountId))); });
      n.on("close", release);
      shownNotifications.add(n);
      if (shownNotifications.size > 20) shownNotifications.delete(shownNotifications.values().next().value!);
      n.show();
    },
  };
  const planNotices = createPlanNotices(chatNoticeDeps);
  const delegateNotices = createDelegateNotices(chatNoticeDeps);
  // Request macOS's notification permission on first launch instead of waiting for it to
  // fire implicitly on the first reminder. Electron has no Notification.requestPermission() —
  // the OS prompt only appears the first time a Notification is actually constructed/shown —
  // so fire one once, ever (tracked via notificationPermissionFile), rather than on every launch.
  const notifPermissionPath = notificationPermissionFile(app.getPath("userData"));
  void (async () => {
    if (!Notification.isSupported()) return;
    if (await hasRequestedNotificationPermission(notifPermissionPath)) return;
    new Notification({ title: personaTitle(), body: "Notifications are on — I'll use these for reminders." }).show();
    await markNotificationPermissionRequested(notifPermissionPath);
  })();

  // The update relaunch's teardown of the local core's processes; nothing without one.
  let stopCore = (): void => {};
  /** Other devices' way in to this Mac's own core (#1977). */
  let deviceAccess: DeviceAccessControl | undefined;
  const shellOps = createShellOps();
  try {
    if (localCore) {
      // Chat windows' terminals die with their chat: release (incl. the window's `closed`, which
      // releases every chat it held), before-quit, and the update relaunch below. Created after the
      // host (it needs projectAllowed); a chat released before then has no terminals.
      let terminalTasks: TerminalTasks | undefined;
      onQuitTeardown(() => deviceAccess?.stop()); // before the host's own steps: it gives the lease up there
      // The Electron-free host: chats, delegates, live sessions, routines + scheduler, memory (@bean/host).
      const h = host = await createHost({
        dir,
        builtinDir: projectDir,
        push: (mountId, kind, payload) => {
          if (kind === "delegate") delegateNotices(payload);
          hostPush(push)(mountId, kind, payload);
        },
        chatRooms: roomPush(push),
        onPlan: (chatId, e, hidden) => {
          keepAwake.setPlan(chatId, e.state === "running" || e.active !== undefined);
          if (!hidden) planNotices.moved(chatId, e);
        },
        onJobs: (jobs) => {
          keepAwake.setJobs(jobs); // every job, and before the avatar check: the hold must track work even without a window
          // Mid-reload the old document is gone; the finished reload replays the current list.
          if (!avatarControls.reloading()) broadcastJobs(visibleJobs(jobs, LOCAL_SHELL));
        },
        notification: notificationTransport,
        isChatClient,
        onQuit: onQuitTeardown,
        onLease: (held) => deviceAccess?.lease(held),
        // One-time heads-up the first time memory saves itself (same one-shot flag-file shape as the
        // notification-permission prompt).
        onChatRelease: (mountId) => { void terminalTasks?.stopMount(mountId); }, // never rejects; the entry is held until the shell is gone
        bots: {
          root: app.isPackaged ? process.resourcesPath : dirname(projectBeanDir()),
          ...(app.isPackaged ? { serverEntries: { discord: "chatops/discord/server.js", teams: "chatops/teams/server.js" } } : {}),
          // Where the enabled set lived before the host owned it; copied into ~/.bean once.
          legacyEnabledFile: join(app.getPath("userData"), "chatops-enabled.json"),
          onEvent: (event) => {
            if (event.error) chatopsErrorSince[event.bot] = Date.now(); else delete chatopsErrorSince[event.bot];
            push.broadcast(IPC.chatopsEvent, event);
          },
          // Synced chats (host synced-chats.ts): re-read the sidebar.
          onSynced: (e) => push.broadcast(IPC.syncedChatEvent, e),
        },
      });
      const { runtime } = h;
      const access = deviceAccess = createDeviceAccess({
        file: phoneAttachFile(userData), host: h,
        listen: (gate) => listenRemote(dir, { handshake: macRemoteHandshake(pkg.version), role: "desktop", attachments: h.attachments, handlers: h.handlers, ...gate }),
        leaseHolder: () => schedulerLeaseHolder(dbFile(dir))?.label,
        isSettings: (sender) => componentWindows.get("settings")?.webContents.id === sender,
        pairing: () => ({
          exec: process.execPath, attach: app.isPackaged ? join(process.resourcesPath, "attach.cjs") : join(dirname(fileURLToPath(import.meta.url)), "attach.cjs"),
          packaged: app.isPackaged, inApplications: IS_MAC && app.isInApplicationsFolder(),
        }),
      });
      if (h.schedulerLease.held()) access.lease(true);

      // node-pty is loaded on first use, not at boot: a broken native module fails that terminal's
      // start, never the whole app. Packaged, it resolves from app.asar (spawn-helper unpacked).
      const requireNative = createRequire(import.meta.url);
      const spawnPty: PtyFactory = (file, args, opts) => (requireNative("node-pty") as typeof import("node-pty")).spawn(file, args, opts);
      const terminals = terminalTasks = createTerminalTasks({
        spawn: spawnPty,
        projectAllowed: h.projectAllowed,
        boundProject: h.boundProject,
        scratchPath: scratchDir(dir),
        send: (event) => push.send(event.mountId, IPC.terminalEvent, event),
      });
      killAllTerminals = terminals.killAll;

      // What the update relaunch must stop first: exit() skips before-quit.
      stopCore = () => {
        access.stop();
        h.bots.stopAll();
        h.killChildren(); // delegates, commands, live sessions: the same trees a normal quit reaps
        killAllTerminals();
        // Release now, or the new app waits out the lease's TTL.
        h.schedulerLease.stop();
      };

      registerIpc(ipcMain, {
        host: h.handlers,
        push,
        // In-process host on this Mac: everything; off macOS there's no Terminal.app or system controls.
        handshake: buildHandshake(pkg.version, process.platform, process.platform === "darwin"
          ? ["systemControls", "terminalHandoff", "pty", "pathOpen"] : ["pty", "pathOpen"],
        { tz: Intl.DateTimeFormat().resolvedOptions().timeZone, desktopNotify: true, textDocuments: true, handoffCheck: true, workRows: true }),
        shell: shellOps,
        terminalTasks: terminals,
        isChatClient,
        isReportClient,
        onLaunchError: (req, err) => {
          const label = req.mode === "open" ? "open the project in your editor" : `launch (${req.mode})`;
          dialog.showErrorBox("Bean", `Couldn't ${label}: ${err.message}`);
        },
        getTerminalApp: () => runtime.getTerminalApp(),
        getEditorApp: () => runtime.getEditorApp(),
        getAvailableClis: h.enabledClis,
        getCliModels: () => h.cliModels,
        beanDirPath: dir,
        chatopsStatus: h.bots.status,
        chatopsStart: h.handlers.chatopsStart,
        chatopsStop: h.handlers.chatopsStop,
      });
    } else if (remoteTarget) {
      // A core on another machine (#811): every window's calls and the core's pushes over one ssh child.
      mkdirSync(userData, { recursive: true });
      const remoteOps = new Set(SHELL_REMOTE_OPS);
      const supports = (op: string): boolean => coreSupportsOp(r.handshake(), op, remoteOps);
      // Mid-reload the old document is gone; the finished reload replays the current list.
      const jobs = remoteJobs = createRemoteJobs({
        chatOf,
        holds: (chatId) => remoteIpc?.holds(chatId) === true,
        send: (list, working) => {
          keepAwake.setWorking(working); // before the avatar check, as the local core's setJobs
          if (!avatarControls.reloading()) broadcastJobs(list);
        },
      });
      const r = remote = createRemoteCore({
        label: coreLabel(remoteTarget),
        spawn: () => spawn("ssh", sshArgs(remoteTarget), { stdio: ["pipe", "pipe", "pipe"] }),
        shellId: shellClientId(join(userData, "shell-id")),
        setupCommand: oneTimeCommand(remoteTarget),
        cli: coreCli(remoteTarget),
        target: { host: remoteTarget.host, ...(remoteTarget.container ? { container: remoteTarget.container } : {}) },
        idleSeconds,
        attention: attention.current,
        onPush: (mountId, kind, payload) => {
          // A chat this shell already released gets no bubble: nothing would ever end it.
          if (remoteMounts.has(mountId)) jobs.onPush(mountId, kind, payload);
          if (remoteMounts.has(mountId) && kind === "plan") planNotices.pushed(payload);
          if (remoteMounts.has(mountId) && kind === "delegate") delegateNotices(payload);
          if (Object.hasOwn(HOST_PUSH_CHANNELS, kind)) push.send(mountId, HOST_PUSH_CHANNELS[kind], payload);
        },
        // The core's bots started/stopped (#1330), a synced chat's row changed (#1331); the push's
        // contract check drops a malformed one.
        onEvent: (kind, payload) => {
          if (kind === "chatops") {
            push.broadcast(IPC.chatopsEvent, payload);
            remoteTray?.onChatopsEvent(payload);
          }
          else if (kind === "synced") push.broadcast(IPC.syncedChatEvent, payload);
          else if (kind === "threads") {
            push.broadcast(IPC.roomListChanged, payload);
            jobs.onRoomList(payload);
            planNotices.listChanged(payload);
          }
        },
        // Core-owned chats' own messages (#1890), to this machine's chat window.
        onRoom: (m) => remoteIpc?.onRoom(m, push),
        onStatus: (status) => {
          push.broadcast(IPC.coreStatusChanged, status);
          jobs.onStatus(status);
          if (status.kind === "remote" && status.state === "attached") { homePoll.attached(); remoteTray?.attached(); }
          else { homePoll.detached(); remoteTray?.detached(); }
          if (status.kind === "remote" && status.state === "attached") {
            remoteIpc?.reattach();
            // What goes on in chats no window here holds (#1926): it may have started or ended while this shell was away.
            if (supports("chatThreadList")) r.call("chatThreadList", []).then((rows) => { jobs.seedRooms(rows); planNotices.seed(rows); }, () => {});
            // A window that asked for the CLI catalog before the core was reachable refetches it now.
            push.broadcast(IPC.cliAvailabilityChanged, undefined);
          }
        },
      });
      const homePoll = createRemoteHomePoll({
        call: (op, args) => r.call(op, args),
        onCount: (n) => {
          homeCount = n;
          // The bubble is named after the core's persona (#1001), re-read with each count.
          const named = n > 0
            ? r.call("getPersona", []).then((p) => (p as { name?: unknown } | null)?.name, () => undefined)
            : Promise.resolve(undefined);
          void named.then((name) => {
            if (homeCount !== n) return; // a newer count landed meanwhile
            const since = jobs.list().find((j) => j.id === HOME_JOB_ID)?.startedAt;
            jobs.setHome(n > 0 ? homeJob(n, typeof name === "string" && name ? name : "Bean", since) : undefined);
          });
        },
      });
      remoteTray = createRemoteTray({
        call: (op, args) => r.call(op, args),
        supports,
        onToggleError: (bot, message) => {
          if (!trayMenuOpen) new Notification({ title: "Chat Bots", body: `${botLabel(bot)}: ${message}` }).show();
        },
      });
      remoteIpc = registerRemoteIpc(ipcMain, {
        core: r, mounts: remoteMounts, shellVersion: pkg.version,
        isChatClient,
        onBeanTurn: jobs.beanTurn,
        dismissTask: jobs.dismiss,
        onRelease: jobs.releaseMount,
        onChatSeen: () => { homePoll.check(); jobs.tagChats(); },
        // As the local save does (#1541): every window re-labels, and the Home bubble re-reads the name.
        onPersonaSaved: (name) => {
          push.broadcast(IPC.personaChanged, name);
          homePoll.check();
        },
        // As the local save does: a CLI switched off in Settings leaves every picker.
        onConfigSaved: () => push.broadcast(IPC.cliAvailabilityChanged, undefined),
      });
      // A rename on the core re-labels the bubble when the user comes back to Bean (#1001), not only at
      // the next poll. check() is a no-op while detached.
      app.on("browser-window-focus", () => homePoll.check());
      app.on("before-quit", () => { if (quitting) r.detach(); });
      stopCore = () => r.detach();
      r.connect();
    } else {
      registerNoCore(ipcMain);
    }

    registerShellIpc(ipcMain, {
      push,
      shell: shellOps,
      getAppInfo: () => ({
        version: pkg.version,
        author: pkg.author,
        description: pkg.description,
        isPackaged: app.isPackaged,
        selfUpdate: IS_MAC || IS_WIN,
      }),
      currentVersion: pkg.version,
      isPackaged: app.isPackaged,
      // macOS swaps the app bundle (ditto + codesign); Windows stages the signed NSIS installer.
      checkAndDownloadUpdate: (currentVersion: string) => (IS_MAC || IS_WIN ? checkAndDownloadUpdate(currentVersion)
        : Promise.resolve({ result: { status: "error" as const, message: "Download new versions from the releases page." } })),
      // The install ends in app.relaunch() + app.exit(), which skips before-quit — so the only
      // thing that would reap the chatops children is each server's 5s exitWhenOrphaned() poll,
      // and the replacement app can autostart Teams inside that window and lose the port to the
      // orphan. Kill them ourselves instead, while we still have handles (stopCore).
      //
      // Hung off the relaunch hook rather than done up front on purpose: installAndRelaunch()
      // reaches relaunch() only after the bundle swap has succeeded (every failure path rolls
      // back and throws first — see updater.test.ts), and exit() is the very next statement. A
      // failed install therefore leaves the bots running and untouched, instead of killing them
      // for an update that never happened and leaving the toggles showing Stop. Live agent
      // sessions likewise: their permissions-bypassed trees must not outlive their chat window.
      //
      // Windows likewise stops (detaches the remote core) only once the installer is running; NSIS
      // relaunches Bean itself, so there is no app.relaunch() there.
      installUpdate: (stagedUpdatePath: string) => (IS_WIN
        ? installWindowsUpdate(stagedUpdatePath, { onSpawned: () => stopCore() })
        : installAndRelaunch(stagedUpdatePath, {
          relaunch: () => {
            stopCore();
            app.relaunch();
          },
        })),
      pendingUpdateStore,
      cleanupStagedUpdate: (stagedUpdatePath: string) => cleanupStagedUpdate(stagedUpdatePath),
      openReleasesPage: () => { void shell.openExternal("https://github.com/ScenK/Bean/releases"); },
      getCurrentTheme, setCurrentTheme,
      deviceAttention: attention.report,
      deviceAccess: () => (IS_MAC ? deviceAccess : undefined),
      // Opening chat from the avatar lands on the main conversation (#1001) — unless the chat window is
      // tucked, which comes back on the chat it was hidden on; a drop still opens its chat.
      openComponent: (kind, payload) => (kind === "chat" && payload === undefined && !chatClose()?.tucked()
        ? openChatHome(false) : openComponent(kind, payload)),
      chatShortcut,
      openChatHome: () => openChatHome(),
      getPendingChatHome: () => { const h = pendingHome; pendingHome = false; return h; },
      getPendingDroppedUrl: droppedUrlStore.get,
      getPendingDashboardTarget: targets.takeDashboard,
      getPendingSproutsTarget: targets.takeSprouts,
      runInChat,
      getPendingChatPrompt: chatPromptStore.get,
      getPendingInterruptedRunNotices: interruptedRunStore.get,
      cores: {
        list: async () => ({
          selected: coreChoice.selected,
          cores: coreChoice.cores.map((c) => ({ id: c.id, label: coreLabel(c) })),
          canUseLocal: IS_MAC,
        }),
        add: async (hostName, container) => {
          const parsed = parseRemoteCore(hostName, container);
          if ("error" in parsed) return parsed;
          // Only a core that answers is added: a bad host or missing keys would otherwise boot Bean into
          // an endless "Connecting…" once picked.
          const unreachable = await probeCore(parsed, (args) => new Promise<SshRun>((resolve) => {
            execFile("ssh", args, { timeout: 30_000 }, (err, stdout, stderr) => resolve({
              code: err ? (typeof err.code === "number" ? err.code : null) : 0, stdout, stderr,
              ...(err && typeof err.code !== "number" ? { error: err.killed ? "timed out" : err.message } : {}),
            }));
          }));
          if (unreachable) return { error: unreachable };
          const { choice, core } = addCore(coreChoice, parsed);
          coreChoice = choice;
          await saveCores();
          return { id: core.id };
        },
        remove: async (id) => {
          if (id === coreChoice.selected) return; // switch away first
          coreChoice = { ...coreChoice, cores: coreChoice.cores.filter((c) => c.id !== id) };
          await saveCores();
        },
        switchTo: switchCore,
        status: coreStatus,
        closeKept: (senderId, requestId) => chatClose()?.kept(senderId, requestId),
        claimReview: (senderId) => coreSwitch.claim(senderId),
      },
    });

    await loadAvatarWindow(avatar);
    avatarReady = true;
    chatShortcut.restore();
    // Jobs the host raised while the avatar was still loading (the Home bubble at boot, #961) were
    // pushed to nobody: hand it the current list once it listens.
    broadcastJobs();
    if (localCore) {
      refreshAway();
      setInterval(refreshAway, 5_000);
    }

    // Report any delegate run interrupted by the previous quit (delegate-tasks.ts's
    // interruptAll()/main.ts's own before-quit handler leave one outbox notice per run). A
    // one-shot claim, not a poll loop: main.ts is the only possible producer for the "chat"
    // transport, and only while it's dying — see .memory/project-durable-run-queue.md.
    const chatNotices = localCore ? await claimOutbox(outboxDir(dir), "chat") : [];
    for (const m of chatNotices) await ackOutbox(outboxDir(dir), m);
    if (chatNotices.length > 0) {
      const notices = chatNotices.map((m) => ({ text: m.body, display: m.displayBody ?? m.body }));
      interruptedRunStore.set(notices);
      openComponent("chat");
      const chat = componentWindows.get("chat");
      if (chat) sendToWindow(chat, IPC.interruptedRunNotice, notices);
    }
  } catch (err) {
    if (!avatarReady) throw err;
    dialog.showErrorBox("Bean", err instanceof Error ? err.message : String(err));
  }
}).catch((err: unknown) => {
  dialog.showErrorBox("Bean could not start", err instanceof Error ? err.message : String(err));
  app.quit();
});

ipcMain.on(IPC.quit, () => app.quit());

// Never quit when the windows close (on any OS): the avatar only hides, and the tray's Exit is the one
// way out. A listener is required — without one Electron quits on window-all-closed off macOS.
app.on("window-all-closed", () => {});
