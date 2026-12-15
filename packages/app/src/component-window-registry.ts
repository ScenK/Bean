import type { BrowserWindow } from "electron";
import type { ComponentKind } from "./channels.js";

export function trackComponentWindow(
  windows: Map<ComponentKind, BrowserWindow>,
  kind: ComponentKind,
  win: BrowserWindow,
): void {
  windows.set(kind, win);
  const forget = (): void => { if (windows.get(kind) === win) windows.delete(kind); };
  // Chat's close is usually held (hidden or reviewed, chat-close.ts): main forgets it when the close
  // actually passes through.
  if (kind !== "chat") win.once("close", forget);
  win.once("closed", forget);
}

export function sendToWindow(win: BrowserWindow, channel: string, payload: unknown): void {
  if (win.isDestroyed() || win.webContents.isDestroyed()) return;
  if (win.webContents.isLoadingMainFrame()) {
    win.webContents.once("did-finish-load", () => sendToWindow(win, channel, payload));
    return;
  }
  win.webContents.send(channel, payload);
}
