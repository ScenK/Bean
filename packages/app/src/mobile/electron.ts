// What preload.ts and the IPC adapters need of `electron`, inside one web view: the page is both sides,
// so an "IPC" call is a function call. esbuild.mobile.mjs resolves the `electron` import here.

type Handler = (e: { sender: { id: number } }, ...args: any[]) => unknown;
type Subscriber = (e: unknown, ...args: any[]) => void;

/** The one window's client id (Electron's webContents id). */
export const PAGE = 1;
const event = { sender: { id: PAGE } };
const handlers = new Map<string, Handler>();
const listeners = new Map<string, Handler>();
const subscribers = new Map<string, Subscriber[]>();
// Electron structured-clones every payload: a handler never shares an object with the page.
const clone = <T>(args: T): T => structuredClone(args);

export const ipcMain = {
  handle: (channel: string, fn: Handler): void => { handlers.set(channel, fn); },
  on: (channel: string, fn: Handler): void => { listeners.set(channel, fn); },
};

export const ipcRenderer = {
  invoke: async (channel: string, ...args: unknown[]): Promise<unknown> => {
    const fn = handlers.get(channel);
    if (!fn) throw new Error(`${channel} isn't available on this device.`);
    return clone(await fn(event, ...clone(args)));
  },
  send: (channel: string, ...args: unknown[]): void => {
    const fn = listeners.get(channel);
    if (fn) fn(event, ...clone(args));
    else console.warn(`bean: ${channel} isn't available on this device — dropped.`);
  },
  on: (channel: string, fn: Subscriber): void => { subscribers.set(channel, [...(subscribers.get(channel) ?? []), fn]); },
  removeListener: (channel: string, fn: Subscriber): void => { subscribers.set(channel, (subscribers.get(channel) ?? []).filter((f) => f !== fn)); },
};

/** A push to the page (Electron's `webContents.send`). */
export const pushToPage = (channel: string, payload: unknown): void => {
  for (const fn of subscribers.get(channel) ?? []) fn(event, clone(payload));
};

export const contextBridge = {
  exposeInMainWorld: (name: string, api: unknown): void => { (globalThis as Record<string, unknown>)[name] = api; },
};

/** No file here has a path the core's machine could open. */
export const webUtils = { getPathForFile: (): string => "" };
