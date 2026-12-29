import { IPC, type CoreStatus, type Theme } from "../channels.js";
import { createPush, HOST_PUSH_CHANNELS } from "../push.js";
import { createRemoteCore, registerRemoteIpc } from "../remote-core.js";
import { ipcMain, PAGE, pushToPage } from "./electron.js";
import { heldChats } from "./held-chats.js";
import { createLink, type FromNative, type ToNative } from "./link.js";
import { answer, ask, post } from "./native.js";
import type { Asks, ToScreen } from "./wire.js";

// The iOS shell's "main process", in the page itself: main.ts's remote branch, minus the Mac.

declare global {
  interface Window {
    /** Set by the native side before any script runs. */
    beanDevice: { label: string; shellId: string; version: string };
    beanReceive: (m: FromNative) => void;
    /** The app came to the foreground: don't sit out a retry backoff. */
    beanForeground: () => void;
    /** The native UI's calls into the page (wire.ts Asks). */
    beanAsk: (name: string, args: unknown) => Promise<unknown>;
    webkit?: { messageHandlers: { bean: { postMessage: (m: ToNative | ToScreen) => void } } };
  }
}

const device = window.beanDevice;
const link = createLink(post);
window.beanReceive = link.receive;
window.beanAsk = ask;

const { mounts, releaseStale } = heldChats(localStorage, device.label);
const push = createPush({
  clientOfMount: (id) => mounts.get(id),
  client: () => ({ isDestroyed: () => false, send: pushToPage }),
  clients: () => [{ isDestroyed: () => false, send: pushToPage }],
});

let phone: Exclude<Parameters<Asks["phone"]>[0], { forget: true }> | null | undefined;
const core = createRemoteCore({
  label: device.label,
  spawn: link.spawn,
  shellId: device.shellId,
  setupCommand: "",
  phone: () => phone,
  onPush: (mountId, kind, payload) => {
    // The core asks for a chat this page's last life held (iOS killed it): let it go at once.
    if (kind === "handover" && !mounts.has(mountId)) return void core.call("chatYield", [mountId]).catch(() => {});
    if (Object.hasOwn(HOST_PUSH_CHANNELS, kind)) push.send(mountId, HOST_PUSH_CHANNELS[kind], payload);
  },
  onEvent: (kind, payload) => {
    if (kind === "chatops") push.broadcast(IPC.chatopsEvent, payload);
    else if (kind === "synced") push.broadcast(IPC.syncedChatEvent, payload);
  },
  onStatus: (status) => {
    // First: the broadcast below makes the page ask for Home, which its last life may still hold.
    if (status.kind === "remote" && status.state === "attached" && !core.handshake()?.ops?.includes("chatThreadTake")) releaseStale((id) => core.call("chatRelease", [id]));
    push.broadcast(IPC.coreStatusChanged, status);
    if (status.kind !== "remote") return;
    post({ type: "status", state: status.state, ...(status.message ? { message: status.message } : {}) });
    if (status.state !== "attached") return;
    remote.reattach();
    push.broadcast(IPC.cliAvailabilityChanged, undefined);
  },
});

answer("phone", (p) => { phone = "forget" in p ? null : p; core.beat(); });
answer("takeOver", () => core.takeOver());
answer("takeBack", () => core.takeBack());

const remote = registerRemoteIpc(ipcMain, {
  core, mounts, shellVersion: device.version,
  isChatClient: (id) => id === PAGE,
  onPersonaSaved: (name) => push.broadcast(IPC.personaChanged, name),
  onConfigSaved: () => push.broadcast(IPC.cliAvailabilityChanged, undefined),
});

const THEME_KEY = "bean.theme";
const theme = (): Theme => (localStorage.getItem(THEME_KEY) === "graphite" ? "graphite" : "hearth");
ipcMain.handle(IPC.getTheme, theme);
ipcMain.handle(IPC.setTheme, (_e, next: Theme) => {
  localStorage.setItem(THEME_KEY, next);
  push.broadcast(IPC.themeChanged, next);
});
ipcMain.handle(IPC.coreStatus, (): CoreStatus => core.status());
ipcMain.on(IPC.coreTakeBack, () => core.takeBack());
ipcMain.on(IPC.coreTakeOver, () => core.takeOver());
ipcMain.handle(IPC.getAppInfo, () => ({ version: device.version, author: "", description: "", isPackaged: true, selfUpdate: false }));
ipcMain.handle(IPC.getPendingChatHome, () => true); // a cold start opens Home, as the desktop's Home bubble does
// Nothing opens this page with a payload.
for (const channel of [IPC.getPendingChatSynced, IPC.getPendingChatPrompt, IPC.getPendingDroppedUrl, IPC.getPendingInterruptedRunNotices]) {
  ipcMain.handle(channel, () => undefined);
}
window.beanForeground = () => core.connect(); // a no-op while a connection is up or the user must act

core.connect();
