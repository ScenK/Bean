import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { ComponentChildren } from "preact";

const GAP = 6; // matches the old CSS's `top: calc(100% + 6px)`
const VIEWPORT_MARGIN = 8;

// Reusable "click a chip, a floating menu opens below it" popover — the project and model
// pickers in DelegateCard both open one of these instead of the old always-visible chip row.
export function ChipMenu({
  chipLabel,
  chipClass,
  ariaLabel,
  disabled,
  menuWidth,
  up,
  children,
}: {
  chipLabel: ComponentChildren;
  chipClass?: string;
  /** The trigger's name, when its label alone doesn't say what it acts on. */
  ariaLabel?: string;
  disabled?: boolean;
  menuWidth?: number;
  /** Open above the chip whenever there's more room there (a chip right over the composer). */
  up?: boolean;
  children: (close: () => void) => ComponentChildren;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  // Screen-space position, computed from the trigger's rect rather than left to CSS
  // `position: absolute` — the plan/chat windows clip an absolutely-positioned descendant
  // that overflows a scrolling/overflow:hidden ancestor (bean-dashboard), which cut
  // off the model menu once it had enough rows to not fit below the chip. `position: fixed`
  // escapes that clipping (its containing block is the viewport, not those ancestors).
  const [pos, setPos] = useState<{ top: number; left: number; openUp: boolean; maxHeight: number } | undefined>(undefined);

  useEffect(() => {
    if (!open) return;
    const onOutside = (e: MouseEvent): void => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onOutside);
    return () => document.removeEventListener("mousedown", onOutside);
  }, [open]);

  // Recompute on open (and on resize, in case the window is resized while the menu is open) —
  // measures the actual panel size (not a guess) so both the flip-up and the right-edge clamp
  // are exact. Without a menuWidth prop the panel's width is content-driven (project names,
  // alias captions), so guessing it from the trigger chip's width — as an earlier version of
  // this did — could still under-clamp and let the real, wider panel spill off the right edge.
  useLayoutEffect(() => {
    if (!open) return;
    const reposition = (): void => {
      const trigger = triggerRef.current;
      const panel = panelRef.current;
      if (!trigger || !panel) return;
      const rect = trigger.getBoundingClientRect();
      const panelHeight = panel.offsetHeight;
      const panelWidth = panel.offsetWidth;
      const spaceBelow = window.innerHeight - rect.bottom - GAP - VIEWPORT_MARGIN;
      const spaceAbove = rect.top - GAP - VIEWPORT_MARGIN;
      // Open upward only when there's genuinely more room above. Either way, cap the panel to
      // the space available on that side so a long list scrolls inside the popover (overflow-y:
      // auto) instead of spilling past the viewport edge.
      const openUp = (up || panelHeight > spaceBelow) && spaceAbove > spaceBelow;
      const avail = openUp ? spaceAbove : spaceBelow;
      const maxHeight = Math.max(120, Math.min(panelHeight, avail));
      const left = Math.min(
        Math.max(rect.left, VIEWPORT_MARGIN),
        window.innerWidth - panelWidth - VIEWPORT_MARGIN,
      );
      const top = openUp ? rect.top - GAP - Math.min(panelHeight, maxHeight) : rect.bottom + GAP;
      setPos({ top, left, openUp, maxHeight });
    };
    // Content (project/model lists) is already loaded before the menu can be opened, so one
    // measure-then-place pass is enough — width/height don't depend on where the fixed box
    // ends up, only on its own content.
    reposition();
    window.addEventListener("resize", reposition);
    return () => window.removeEventListener("resize", reposition);
  }, [open, menuWidth]);

  return (
    <div class="bean-chip-menu" ref={ref} onKeyDown={(e) => {
      if (!open || e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
    }}>
      <button
        type="button"
        ref={triggerRef}
        class={`bean-chip-menu-trigger${chipClass ? ` ${chipClass}` : ""}`}
        aria-label={ariaLabel}
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
      >
        {chipLabel} <span class="bean-chip-menu-caret">{open ? "▴" : "▾"}</span>
      </button>
      {open ? (
        <div
          ref={panelRef}
          class="bean-chip-menu-panel"
          style={{
            width: menuWidth ? `${menuWidth}px` : undefined,
            // Invisible until pos is measured (first paint) — avoids a one-frame flash at the
            // default top:0/left:0 before reposition() runs.
            visibility: pos ? "visible" : "hidden",
            top: pos ? `${pos.top}px` : 0,
            left: pos ? `${pos.left}px` : 0,
            maxHeight: pos ? `${pos.maxHeight}px` : undefined,
          }}
        >
          {children(() => setOpen(false))}
        </div>
      ) : null}
    </div>
  );
}
