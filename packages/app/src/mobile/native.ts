import type { ToNative } from "./link.js";
import type { Asks, ToScreen } from "./wire.js";

/** To the Swift side (Shell.swift). */
export const post = (m: ToNative | ToScreen): void => window.webkit?.messageHandlers.bean.postMessage(m);

type Answer<K extends keyof Asks> = (args: Parameters<Asks[K]>[0]) => ReturnType<Asks[K]> | Promise<Awaited<ReturnType<Asks[K]>>>;
const answers = new Map<string, (args: never) => unknown>();

/** Answers one of the native UI's asks; the latest registration wins. */
export function answer<K extends keyof Asks>(name: K, fn: Answer<K>): void {
  answers.set(name, fn);
}

/** What Swift calls. `undefined` can't cross, so an ask without an answer value comes back as null. */
export async function ask(name: string, args: unknown): Promise<unknown> {
  const fn = answers.get(name);
  if (!fn) throw new Error(`Nothing answers "${name}" yet.`);
  return (await fn(args as never)) ?? null;
}
