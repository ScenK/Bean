import { useEffect, useRef, useState } from "preact/hooks";
import type { ReminderView } from "@bean/core";
import { dueLabel, refreshReminders } from "./reminders.js";

/** Home's Reminders popover (#1364): each pending reminder with one button — Cancel, or Stop repeating
 * for a series (the Discord/Teams receipt wording), no confirm. Closes on Esc or an outside click. */
export function RemindersPopover({ items, onClose }: { items: ReminderView[]; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [gone, setGone] = useState<ReadonlySet<string>>(new Set());
  const [error, setError] = useState("");

  useEffect(() => {
    refreshReminders();
    const key = (e: KeyboardEvent): void => { if (e.key === "Escape") { e.stopPropagation(); onClose(); } };
    const down = (e: MouseEvent): void => {
      const t = e.target as Element | null;
      if (ref.current && t && !ref.current.contains(t) && !t.closest?.("[data-reminders-toggle]")) onClose();
    };
    document.addEventListener("keydown", key, true);
    document.addEventListener("mousedown", down);
    return () => {
      document.removeEventListener("keydown", key, true);
      document.removeEventListener("mousedown", down);
    };
  }, []);

  const cancel = async (r: ReminderView): Promise<void> => {
    setError("");
    try {
      if (await window.bean.cancelReminder(r.id)) setGone((g) => new Set([...g, r.id]));
      else setError("That reminder already fired or was cancelled.");
    } catch {
      setError("Couldn't cancel that reminder.");
    }
    refreshReminders();
  };

  return (
    <div class="bean-reminders-pop" ref={ref} role="dialog" aria-label="Reminders">
      <div class="bean-seeds-head"><span class="bean-seeds-title">Reminders</span></div>
      {items.filter((r) => !gone.has(r.id)).map((r) => (
        <div key={r.id} class="bean-seed bean-reminder">
          <span class="bean-seed-text">{r.text}</span>
          <span class="bean-seed-note bean-reminder-when">{r.schedule ? `Next ${dueLabel(r.at)} · ${r.schedule}` : dueLabel(r.at)}</span>
          <span class="bean-seed-actions">
            <button type="button" class="bean-seed-link bean-reminder-cancel" onClick={() => void cancel(r)}>
              {r.schedule ? "Stop repeating" : "Cancel"}
            </button>
          </span>
        </div>
      ))}
      {error ? <div class="bean-seeds-error" role="alert">{error}</div> : null}
    </div>
  );
}
