import { translateText, type ConverseDeps } from "@bean/core";

/** How many bubble translations may run at once; more are refused at once, never queued. */
export const MAX_TRANSLATIONS = 4;

/** The host's stateless `translate` handler (#1322): Bean's configured model, capped in flight. */
export function buildTranslate(deps: { converse: ConverseDeps["chat"]; getModel: () => string }): (text: string) => Promise<string> {
  let inFlight = 0;
  return async (text) => {
    if (inFlight >= MAX_TRANSLATIONS) throw new Error("Too many translations running — try again in a moment.");
    inFlight++;
    try {
      return await translateText(text, { chat: deps.converse, model: deps.getModel() });
    } finally {
      inFlight--;
    }
  };
}
