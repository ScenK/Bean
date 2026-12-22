// Loaded with `electron -r` before main.js (launch-app.ts): Electron has no headless mode on macOS, so a
// local run keeps its windows real but fully transparent, click-through and never focused.
const { app, BrowserWindow } = require("electron");

if (process.platform === "darwin") app.setActivationPolicy("accessory"); // no Dock icon, no activation at launch
// A window nobody can see must still paint and run its timers at full speed.
for (const s of ["disable-backgrounding-occluded-windows", "disable-renderer-backgrounding", "disable-background-timer-throttling"]) {
  app.commandLine.appendSwitch(s);
}
app.on("browser-window-created", (_e, win) => {
  win.setOpacity(0);
  win.setIgnoreMouseEvents(true);
});

// Main still sees the focus it asked for: an unfocused chat window would raise real notifications.
let focused;
const proto = BrowserWindow.prototype;
proto.show = function () { focused = this; this.showInactive(); };
proto.focus = proto.show;
proto.isFocused = function () { return focused === this && this.isVisible(); };
app.focus = () => {};
