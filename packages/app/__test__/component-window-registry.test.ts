import { EventEmitter } from "node:events";
import { expect, test } from "vitest";
import { sendToWindow, trackComponentWindow } from "../src/component-window-registry.js";

test("forgets a component window as soon as it starts closing", () => {
  const windows = new Map();
  const win = new EventEmitter() as EventEmitter & { isDestroyed: () => boolean };
  win.isDestroyed = () => false;

  trackComponentWindow(windows, "notes", win);
  win.emit("close");

  expect(windows.has("notes")).toBe(false);
});

test("sendToWindow skips destroyed windows", () => {
  const sent: unknown[] = [];
  const win = {
    isDestroyed: () => true,
    webContents: {
      isDestroyed: () => false,
      isLoadingMainFrame: () => false,
      once: () => {},
      send: (...args: unknown[]) => { sent.push(args); },
    },
  };

  sendToWindow(win as never, "channel", "payload");

  expect(sent).toEqual([]);
});

test("sendToWindow re-checks before sending after load", () => {
  const sent: unknown[] = [];
  let loading = true;
  let destroyed = false;
  let onLoad: (() => void) | undefined;
  const win = {
    isDestroyed: () => destroyed,
    webContents: {
      isDestroyed: () => destroyed,
      isLoadingMainFrame: () => loading,
      once: (_event: string, cb: () => void) => { onLoad = cb; },
      send: (...args: unknown[]) => { sent.push(args); },
    },
  };

  sendToWindow(win as never, "channel", "payload");
  loading = false;
  destroyed = true;
  onLoad?.();

  expect(sent).toEqual([]);
});

test("keeps the chat window through a held close and forgets it once closed", () => {
  const windows = new Map();
  const win = new EventEmitter() as EventEmitter & { isDestroyed: () => boolean };
  win.isDestroyed = () => false;

  trackComponentWindow(windows, "chat", win);
  win.emit("close");
  expect(windows.get("chat")).toBe(win);

  const next = new EventEmitter() as EventEmitter & { isDestroyed: () => boolean };
  windows.set("chat", next);
  win.emit("closed"); // the old window's late `closed` leaves a newer chat window alone
  expect(windows.get("chat")).toBe(next);
});
