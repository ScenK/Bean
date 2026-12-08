import { gatherTaskContext, type ChatTurn, type ConverseDeps, type TaskAnchor, type TaskContext } from "@bean/core";

/** How many Home context gathers may run at once; more are refused at once, never queued. */
export const MAX_GATHERS = 2;

/** The host's context gather for a task chat spun off Home (#1328): Bean's configured model, capped
 * in flight. `turns` is the caller's snapshot, taken before this awaits anything. */
export function buildGatherContext(deps: { converse: ConverseDeps["chat"]; getModel: () => string }): (turns: readonly ChatTurn[], anchor: TaskAnchor) => Promise<TaskContext> {
  let inFlight = 0;
  return async (turns, anchor) => {
    if (inFlight >= MAX_GATHERS) throw new Error("Too many task chats starting — try again in a moment.");
    inFlight++;
    try {
      return await gatherTaskContext({ anchor, turns, deps: { chat: deps.converse }, model: deps.getModel() });
    } finally {
      inFlight--;
    }
  };
}
