// The page's `@bean/core`: only the values the shell adapters use, from modules with no node imports.
export { compareVersions } from "../../../core/dist/version.js";
export { PROACTIVITY_LEVELS } from "../../../core/dist/types.js";
// Copies of core's live-session.ts and note-images.ts, which import node modules (mobile-shims.test.ts holds them equal).
export const isLiveCli = (cli: unknown): boolean => ["claude", "codex", "opencode", "agy"].includes(cli as string);
export const MAX_NOTE_IMAGE_BYTES = 10 * 1024 * 1024;
