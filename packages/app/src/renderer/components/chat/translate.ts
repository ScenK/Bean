import { useMemo, useState } from "preact/hooks";
import type { ChatItem } from "../../shared/chat-types.js";
import type { SyncedChatRow } from "@bean/core";
import { coreTooOld, isRemoteUnsupported } from "../../shared/remote-refusal.js";

/** A bubble's Translate (#1323): transient renderer state only. Translations live outside `ChatItem`,
 * so `normalizeForSave` never saves them and `chatTurns` never sends them to the model. */

// Only a bare image/document send's stand-in text and the markers history keeps for its files.
const STAND_IN = /^(?:\s|\((?:image|PDF|file)\)|\[(?:image|PDF|File) attached[^\]\n]*\])*$/;
/** A message's own text, or undefined when there's nothing to translate or copy. */
export const messageText = (text: string | undefined): string | undefined => (text === undefined || STAND_IN.test(text) ? undefined : text);

/** The text a bubble's Translate sends and its Copy copies, or undefined when it offers neither. */
export function translatableText(it: ChatItem): string | undefined {
  let text: string | undefined;
  if (it.kind === "user") text = it.display ?? it.text;
  else if (it.kind === "reply") text = it.streaming ? undefined : it.display ?? it.text;
  else if (it.kind === "post") text = it.text;
  else if (it.kind === "dm") text = it.role === "status" ? undefined : it.text;
  return messageText(text);
}

/** Stable per-row keys for a synced transcript: `/new` and compaction drop leading rows, so an index
 * would hand one row's translation to another. Role + text + which repeat of that pair it is. */
export function syncedRowKeys(rows: readonly SyncedChatRow[]): string[] {
  const seen = new Map<string, number>();
  return rows.map((r) => {
    const base = `${r.role}\u0000${r.text}`;
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    return `${base}\u0000${n}`;
  });
}

export type Translation =
  | { status: "loading" }
  | { status: "done"; text: string }
  | { status: "error"; error: string; retry: boolean };

/** User-facing copy for a failed translate — never the raw provider error. */
export function translateError(err: unknown): { error: string; retry: boolean } {
  const msg = err instanceof Error ? err.message : String(err);
  if (coreTooOld(err)) return { error: "This core is too old to translate — update it.", retry: false };
  if (isRemoteUnsupported(err)) return { error: "Translate isn't available on this core.", retry: false };
  if (msg.includes("20,000")) return { error: "Too long to translate (20,000 character limit).", retry: false };
  if (msg.includes("Not connected to")) return { error: "Offline — reconnect to translate.", retry: true };
  if (msg.includes("Too many translations")) return { error: "Too many translations running — try again in a moment.", retry: true };
  return { error: "Couldn't translate.", retry: true };
}

/** The shown translations, keyed by bubble. Each start bumps its key's token, so a result from a call
 * hidden (or retried) since is dropped. */
export function translationStore(translate: (text: string) => Promise<string>, onChange: (shown: ReadonlyMap<string, Translation>) => void) {
  const shown = new Map<string, Translation>();
  const tokens = new Map<string, number>();
  const set = (key: string, t: Translation | undefined): void => {
    if (t) shown.set(key, t); else shown.delete(key);
    onChange(new Map(shown));
  };
  const start = (key: string, text: string): void => {
    const token = (tokens.get(key) ?? 0) + 1;
    tokens.set(key, token);
    set(key, { status: "loading" });
    translate(text).then(
      (out) => { if (tokens.get(key) === token) set(key, { status: "done", text: out }); },
      (err: unknown) => { if (tokens.get(key) === token) set(key, { status: "error", ...translateError(err) }); },
    );
  };
  return {
    /** Show (start) or hide a bubble's translation. */
    toggle(key: string, text: string): void {
      if (shown.has(key)) { tokens.set(key, (tokens.get(key) ?? 0) + 1); set(key, undefined); }
      else start(key, text);
    },
    retry: start,
  };
}

export function useTranslations() {
  const [shown, setShown] = useState<ReadonlyMap<string, Translation>>(new Map());
  const store = useMemo(() => translationStore((text) => window.bean.translate(text), setShown), []);
  return { shown, toggle: store.toggle, retry: store.retry };
}
