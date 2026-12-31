import type { BrowserWindow, PowerMonitor } from "electron";
import { uuidGuard } from "@bean/host";

// What the person at this computer looks at (#1975): the chat or the sprout report the focused window shows. The renderer
// names it, main decides whether anyone can see it. A local core hears it through `send` (kept fresh every `refreshMs`), a
// remote one on the heartbeat (`send` = one at once).

/** At most one id. No `foreground` = nobody looks at one of these windows, and nothing is named. */
export interface ShownNow { foreground: boolean; activeChatId?: string; activeReportId?: string }

export interface DeviceAttentionDeps {
  isChatClient: (clientId: number) => boolean;
  isReportClient: (clientId: number) => boolean;
  power: Pick<PowerMonitor, "on">;
  send: (shown: ShownNow) => void;
  refreshMs?: number;
}

export function createDeviceAttention(deps: DeviceAttentionDeps) {
  const windows = new Map<number, BrowserWindow>(); // by webContents id
  const shown = new Map<number, Omit<ShownNow, "foreground">>();
  /** Blurred or hidden: said by the event, whose window may still answer `isFocused` with yes. */
  const away = new Set<number>();
  const asleep = new Set<"lock" | "suspend">();

  const current = (): ShownNow => {
    if (asleep.size > 0) return { foreground: false };
    for (const [id, win] of windows) {
      if (!away.has(id) && !win.isDestroyed() && win.isFocused() && win.isVisible() && !win.isMinimized()) return { foreground: true, ...shown.get(id) };
    }
    return { foreground: false };
  };
  let last = JSON.stringify(current());
  const changed = (): void => {
    const now = current();
    const key = JSON.stringify(now);
    if (key === last) return;
    last = key;
    deps.send(now);
  };
  const power = (event: "lock-screen" | "unlock-screen" | "suspend" | "resume", why: "lock" | "suspend", on: boolean): void => {
    deps.power.on(event as "suspend", () => { if (on) asleep.add(why); else asleep.delete(why); changed(); });
  };
  power("lock-screen", "lock", true);
  power("unlock-screen", "lock", false);
  power("suspend", "suspend", true);
  power("resume", "suspend", false);
  if (deps.refreshMs !== undefined) setInterval(() => { last = JSON.stringify(current()); deps.send(current()); }, deps.refreshMs);

  return {
    current,
    /** A chat, Sprouts or Dashboard window just made. */
    watch: (win: BrowserWindow): void => {
      const id = win.webContents.id; // gone by the time `closed` fires
      windows.set(id, win);
      const back = (): void => { away.delete(id); changed(); };
      const left = (): void => { away.add(id); changed(); };
      const unnamed = (): void => { shown.delete(id); changed(); }; // the new page names its own
      win.on("focus", back);
      win.on("show", back);
      win.on("restore", back);
      win.on("blur", left);
      win.on("hide", left);
      win.on("minimize", left);
      win.webContents.on("did-navigate", unnamed);
      win.webContents.on("render-process-gone", unnamed);
      win.on("closed", () => { windows.delete(id); away.delete(id); unnamed(); });
    },
    /** What a window's page says it shows: a chat only from the chat window, a report only from Sprouts or the Dashboard. */
    report: (clientId: number, said: unknown): void => {
      const chat = deps.isChatClient(clientId);
      if (!chat && !deps.isReportClient(clientId)) return;
      const { activeChatId, activeReportId } = (typeof said === "object" && said !== null ? said : {}) as Record<string, unknown>;
      const [id, other] = chat ? [activeChatId, activeReportId] : [activeReportId, activeChatId];
      if (uuidGuard(id) && other === undefined) shown.set(clientId, chat ? { activeChatId: id as string } : { activeReportId: id as string });
      else shown.delete(clientId);
      changed();
    },
  };
}
