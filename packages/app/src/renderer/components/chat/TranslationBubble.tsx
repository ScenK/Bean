import { useEffect, useRef } from "preact/hooks";
import { Markdown } from "../../shared/Markdown.js";
import type { Translation } from "./translate.js";

/** The action bar's Translate: pressed while its bubble's translation shows; a click always toggles. */
export function TranslateButton({ on, onClick }: { on: boolean; onClick: () => void }) {
  return (
    <button type="button" class="bean-reaction bean-reaction--icon bean-reaction--translate" aria-pressed={on}
      aria-label="Translate" title={on ? "Hide translation" : "Translate"} onClick={onClick}>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 8 6 6" /><path d="m4 14 6-6 2-3" /><path d="M2 5h12" /><path d="M7 2h1" /><path d="m22 22-5-10-5 10" /><path d="M14 18h6" /></svg>
    </button>
  );
}

/** A bubble's translation, under it (#1323) — its own card, never a `bean-bubble`. `follow`: whether the
 * transcript was near the bottom, so a settled translation scrolls into view. `user`: right-aligned, the
 * user bubble's next sibling in the transcript (no wrapper, so `+ .bean-bubble--user` selectors hold). */
export function TranslationBubble({ t, beanName, follow, onRetry, user = false }: { t: Translation; beanName: string; follow: () => boolean; onRetry: () => void; user?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (t.status !== "loading" && follow()) ref.current?.scrollIntoView?.({ block: "nearest" });
  }, [t.status]);
  return (
    <div ref={ref} class={`bean-translation bean-translation--${t.status}${user ? " bean-translation--user" : ""}`}>
      {t.status === "done" ? <Markdown text={t.text} /> : null}
      <div class="bean-translation-status" aria-live="polite">
        {t.status === "loading" ? "Translating…" : t.status === "done" ? `✓ Translated by ${beanName}` : t.error}
        {t.status === "error" && t.retry ? <>{" "}<button type="button" class="bean-status-action" onClick={onRetry}>Try again</button></> : null}
      </div>
    </div>
  );
}
