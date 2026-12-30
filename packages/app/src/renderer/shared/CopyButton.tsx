import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";

const SHOWN_MS = 1500;

/** One-click copy (#1847): an icon that briefly turns into Copied, or Couldn't copy when the clipboard
 * refuses — announced too. `children` = words in place of the icon. */
export function CopyButton({ text, label, class: cls, children }: { text: string; label: string; class: string; children?: ComponentChildren }) {
  const [said, setSaid] = useState<"" | "Copied" | "Couldn't copy">("");
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = async (): Promise<void> => {
    let ok = true;
    try { await navigator.clipboard.writeText(text); } catch { ok = false; }
    setSaid(ok ? "Copied" : "Couldn't copy");
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setSaid(""), SHOWN_MS);
  };
  return (
    <>
      <button type="button" class={cls} aria-label={label} title={label} onClick={() => void copy()}>
        {said || children || <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="12" height="12" rx="2" /><path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1" /></svg>}
      </button>
      <span class="bean-sr-only" role="status">{said}</span>
    </>
  );
}
