import { EventEmitter } from "node:events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { BrowserWindow } from "electron";
import { createDeviceAttention } from "../src/device-attention.js";

const CHAT = "c0000000-0000-4000-8000-000000000001";
const RUN = "c0000000-0000-4000-8000-000000000002";
const [CHAT_WIN, SPROUTS_WIN, NOTES_WIN] = [1, 2, 3];

function fakeWindow(id: number) {
  const webContents = Object.assign(new EventEmitter(), { id });
  const at = { focused: false, visible: true, minimized: false };
  const win = Object.assign(new EventEmitter(), {
    webContents, at, isFocused: () => at.focused, isVisible: () => at.visible, isMinimized: () => at.minimized, isDestroyed: () => false,
    focus: () => { at.focused = true; win.emit("focus"); },
  });
  return win;
}

function setup(refreshMs?: number) {
  const power = new EventEmitter();
  const send = vi.fn();
  const attention = createDeviceAttention({
    isChatClient: (c) => c === CHAT_WIN, isReportClient: (c) => c === SPROUTS_WIN, power: power as never, send, ...(refreshMs ? { refreshMs } : {}),
  });
  const open = (id: number) => { const w = fakeWindow(id); attention.watch(w as unknown as BrowserWindow); return w; };
  return { power, send, attention, open };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it("takes a chat only from the chat window and a report only from Sprouts or the Dashboard", () => {
  const { attention, open } = setup();
  const [chat, sprouts] = [open(CHAT_WIN), open(SPROUTS_WIN)];
  chat.focus();
  attention.report(NOTES_WIN, { activeChatId: CHAT });
  attention.report(CHAT_WIN, { activeReportId: RUN });
  expect(attention.current()).toEqual({ foreground: true });
  attention.report(CHAT_WIN, { activeChatId: CHAT });
  expect(attention.current()).toEqual({ foreground: true, activeChatId: CHAT });
  for (const bad of [{ activeChatId: CHAT, activeReportId: RUN }, { activeChatId: "nope" }, null, "x", {}]) {
    attention.report(CHAT_WIN, { activeChatId: CHAT });
    attention.report(CHAT_WIN, bad);
    expect(attention.current()).toEqual({ foreground: true });
  }
  attention.report(SPROUTS_WIN, { activeReportId: RUN });
  expect(attention.current()).toEqual({ foreground: true }); // open, not in front
  chat.at.focused = false;
  sprouts.focus();
  expect(attention.current()).toEqual({ foreground: true, activeReportId: RUN });
});

it("says at once that nobody looks any more, and that someone does again", () => {
  const { attention, open, send, power } = setup();
  const win = open(CHAT_WIN);
  win.focus();
  attention.report(CHAT_WIN, { activeChatId: CHAT });
  const seen = { foreground: true, activeChatId: CHAT };
  for (const [gone, back] of [
    // The window may still answer that it is focused while it says it isn't.
    [() => win.emit("blur"), () => win.emit("focus")],
    [() => win.emit("hide"), () => win.emit("show")],
    [() => win.emit("minimize"), () => win.emit("restore")],
    [() => power.emit("lock-screen"), () => power.emit("unlock-screen")],
    [() => power.emit("suspend"), () => power.emit("resume")],
  ] as const) {
    send.mockClear();
    gone();
    expect(send.mock.calls).toEqual([[{ foreground: false }]]);
    back();
    expect(send.mock.calls.at(-1)).toEqual([seen]);
  }
  // Waking up behind the lock screen isn't back yet.
  for (const e of ["lock-screen", "suspend", "resume"]) power.emit(e);
  expect(attention.current()).toEqual({ foreground: false });
  power.emit("unlock-screen");
  win.webContents.emit("did-navigate");
  expect(send).toHaveBeenLastCalledWith({ foreground: true });
  attention.report(CHAT_WIN, { activeChatId: CHAT });
  win.emit("closed");
  expect(send).toHaveBeenLastCalledWith({ foreground: false });
});

it("a change is sent once; a local core also hears the same again every 10 s", () => {
  const { attention, open, send } = setup(10_000);
  open(CHAT_WIN).focus();
  attention.report(CHAT_WIN, { activeChatId: CHAT });
  attention.report(CHAT_WIN, { activeChatId: CHAT });
  expect(send).toHaveBeenCalledTimes(2); // focused, then named
  vi.advanceTimersByTime(20_000);
  expect(send).toHaveBeenCalledTimes(4);
  expect(send).toHaveBeenLastCalledWith({ foreground: true, activeChatId: CHAT });
});
