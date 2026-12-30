import { useEffect, useRef } from "preact/hooks";
import type { ChatItem } from "../../shared/chat-types.js";

/** Posts count as seen only by someone who is there: a key, a click or a scroll at most this long ago. */
export const HOME_ACTIVE_MS = 2 * 60_000;

export interface HomeLook { foreground: boolean; nearBottom: boolean; activeAt: number; now: number }
export const homeSeen = ({ foreground, nearBottom, activeAt, now }: HomeLook): boolean => foreground && nearBottom && now - activeAt <= HOME_ACTIVE_MS;

/** Tells the core which Home posts were seen (#1890): Home on screen, its end in view, and the user there. */
export function useHomeSeen(on: boolean, items: readonly ChatItem[], nearBottom: { current: boolean }): void {
  const upTo = items.findLast((it) => it.kind === "post")?.postId;
  const activeAt = useRef(Date.now()); // opening Home is a click
  const told = useRef<string | undefined>(undefined);
  useEffect(() => { if (on) activeAt.current = Date.now(); }, [on]);
  useEffect(() => {
    if (!on || upTo === undefined) return;
    const check = (): void => {
      const foreground = document.visibilityState === "visible" && document.hasFocus();
      if (told.current === upTo || !homeSeen({ foreground, nearBottom: nearBottom.current, activeAt: activeAt.current, now: Date.now() })) return;
      told.current = upTo;
      window.bean.homeMarkSeen(upTo).catch(() => { if (told.current === upTo) told.current = undefined; }); // the next look tries again
    };
    // After the panel: it follows new rows down, and its own scroll handler (which runs after this one) moves `nearBottom`.
    let t: ReturnType<typeof setTimeout> | undefined;
    const soon = (): void => { clearTimeout(t); t = setTimeout(check, 0); };
    const active = (): void => { activeAt.current = Date.now(); check(); };
    const acts = ["keydown", "pointerdown", "wheel"] as const;
    for (const e of acts) document.addEventListener(e, active, { capture: true, passive: true });
    document.addEventListener("scroll", soon, true);
    document.addEventListener("visibilitychange", check);
    window.addEventListener("focus", check);
    soon();
    return () => {
      clearTimeout(t);
      for (const e of acts) document.removeEventListener(e, active, true);
      document.removeEventListener("scroll", soon, true);
      document.removeEventListener("visibilitychange", check);
      window.removeEventListener("focus", check);
    };
  }, [on, upTo]);
}
