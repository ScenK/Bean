import { useEffect, useRef, useState } from "preact/hooks";
import type { ReminderShiftResult, ReminderView } from "@bean/core";
import { useCapabilities } from "../../shared/capabilities.js";
import { dueLabel, refreshReminders } from "./reminders.js";

const GONE = "That reminder already fired or was cancelled.";
const FAILED = "Couldn't change that reminder.";
/** Why a skip or resume changed nothing; `unchanged` isn't an error — the row just refreshes. */
const REFUSED: Partial<Record<ReminderShiftResult["outcome"], string>> = {
  ends: "There's no later time before its end date. Use Stop repeating to end it.",
  due: "That reminder is about to go off.",
  moved: "That reminder's next time changed. Check the new time and try again.",
  missing: GONE,
  "one-off": FAILED,
};

/** Home's Reminders popover (#1364): each pending reminder with Cancel, or Stop repeating for a series
 * (the Discord/Teams receipt wording), no confirm. A series also gets Skip next, Undo or Resume now
 * (#1631), when the core can. Closes on Esc or an outside click,
 * and by itself once the list is empty — unless an error is showing. */
export function RemindersPopover({ items, onClose }: { items: ReminderView[]; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [gone, setGone] = useState<ReadonlySet<string>>(new Set());
  const [error, setError] = useState("");
  /** Rows with a call running. */
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  /** Series skipped from this popover → the next time the skip returned; reopened, they read as paused. */
  const [skipped, setSkipped] = useState<ReadonlyMap<string, string>>(new Map());
  const canShift = useCapabilities().support("shiftReminder") === "yes";

  useEffect(() => {
    void refreshReminders();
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

  // Waits for a call in flight: its error may land after a re-read (window focus) emptied the list.
  const done = items.length === 0 && !error && busy.size === 0;
  useEffect(() => { if (done) onClose(); }, [done]);

  /** One call at a time per row, held until the list is re-read so the next click sends the new time. */
  const run = async (r: ReminderView, call: () => Promise<void>, failed: string): Promise<void> => {
    setError("");
    setBusy((b) => new Set([...b, r.id]));
    try {
      await call();
    } catch {
      setError(failed);
    }
    await refreshReminders();
    setBusy((b) => new Set([...b].filter((id) => id !== r.id)));
  };
  const cancel = (r: ReminderView): Promise<void> => run(r, async () => {
    if (await window.bean.cancelReminder(r.id)) setGone((g) => new Set([...g, r.id]));
    else setError(GONE);
  }, "Couldn't cancel that reminder.");
  const shift = (r: ReminderView, action: "skip" | "resume"): Promise<void> => run(r, async () => {
    const res = await window.bean.shiftReminder(r.id, action, r.at);
    setSkipped((m) => {
      const next = new Map(m);
      if (res.outcome === "skipped") next.set(r.id, res.at);
      else next.delete(r.id);
      return next;
    });
    setError(REFUSED[res.outcome] ?? "");
  }, FAILED);
  const justSkipped = (r: ReminderView): boolean => skipped.get(r.id) === r.at;
  const shiftButton = (r: ReminderView, action: "skip" | "resume", label: string) => (
    <button
      type="button" class="bean-seed-link bean-reminder-shift" disabled={busy.has(r.id)}
      // A double-click's second click can land on what replaced this button: Undo, or another row's Skip next (the list re-sorts).
      onClick={(e) => { if (e.detail < 2) void shift(r, action); }}
    >
      {label}
    </button>
  );

  return (
    <div class="bean-reminders-pop" ref={ref} role="dialog" aria-label="Reminders">
      <div class="bean-seeds-head"><span class="bean-seeds-title">Reminders</span></div>
      {items.filter((r) => !gone.has(r.id)).map((r) => (
        <div key={r.id} class="bean-seed bean-reminder">
          <span class="bean-seed-text">{r.text}</span>
          <span class="bean-seed-note bean-reminder-when">{r.schedule ? `${r.paused && !justSkipped(r) ? "Paused · " : ""}Next ${dueLabel(r.at)} · ${r.schedule}` : dueLabel(r.at)}</span>
          <span class="bean-seed-actions">
            {!r.schedule || !canShift ? null
              : justSkipped(r) ? <span class="bean-reminder-skipped">Skipped · {shiftButton(r, "resume", "Undo")}</span>
                : r.paused ? shiftButton(r, "resume", "Resume now")
                  : shiftButton(r, "skip", "Skip next")}
            <button type="button" class="bean-seed-link bean-reminder-cancel" disabled={busy.has(r.id)} onClick={() => void cancel(r)}>
              {r.schedule ? "Stop repeating" : "Cancel"}
            </button>
          </span>
        </div>
      ))}
      {error ? <div class="bean-seeds-error" role="alert">{error}</div> : null}
    </div>
  );
}
