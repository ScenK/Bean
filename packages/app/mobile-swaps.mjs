import { fileURLToPath } from "node:url";

/** The file the iOS page uses in place of a chat component it draws natively, or undefined. The
 * replacements themselves (src/mobile) still get the real one. Shared by the bundle and its tests. */
export function mobileSwap(path, importer) {
  const name = /^\.\/(ChatPanel|ChatSidebar|SyncedChat)\.js$/.exec(path)?.[1];
  return name && !/[\\/]src[\\/]mobile[\\/]/.test(importer) ? fileURLToPath(new URL(`./src/mobile/${name}.tsx`, import.meta.url)) : undefined;
}
