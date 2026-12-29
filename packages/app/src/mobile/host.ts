// The page's `@bean/host`: the wire's contract without the host. Frames are JSON strings here — the
// native side adds and strips the length prefix (ios/Bean/FrameCodec.swift).
import { SHELL_REMOTE_OPS } from "../../../host/dist/legacy-ops.js";

export * from "../../../host/dist/contract.js";
export * from "../../../host/dist/legacy-ops.js";
export * from "../../../host/dist/preview.js";

// Same values as host's remote.ts, chat-sessions.ts and plan-tasks.ts, which import node modules (mobile-shims.test.ts).
export const MAX_IN_FLIGHT = 32;
export const MAX_FRAME_BYTES = 16 * 1024 * 1024;
export const KEEP_REASONS = ["working", "draft", "card", "terminal", "open"];
export const PLAN_CONTROLS = ["pause", "resume", "retry", "skip", "stop", "approve", "undoNote", "status", "oneMore", "continueExpired"];
/** The shell only asks which ops exist; the core holds their guards. */
export const REMOTE_OPS: Readonly<Record<string, true>> = Object.fromEntries(SHELL_REMOTE_OPS.map((op) => [op, true]));

export function encodeFrame(msg: unknown): string | undefined {
  const body = JSON.stringify(msg) ?? "null";
  return new TextEncoder().encode(body).length > MAX_FRAME_BYTES ? undefined : body;
}

export const frameReader = (onFrame: (msg: unknown) => void, onError: (why: string) => void) => (body: string): void => {
  let msg: unknown;
  try { msg = JSON.parse(body); } catch { onError("malformed frame"); return; }
  onFrame(msg);
};
