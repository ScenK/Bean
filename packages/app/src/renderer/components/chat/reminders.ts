import { useEffect, useState } from "preact/hooks";
import type { ReminderView } from "@bean/core";

// Home's Reminders chip (#1364): the owner's pending reminders, read through `listReminders` (a remote
// core too). No push channel — re-read on mount, window focus, a popover open and after a Home turn.
// Independent of the proactivity dial and the Brain. A failed read hides the chip (an empty list).

let list: ReminderView[] = [];
const subs = new Set<(v: ReminderView[]) => void>();
let seq = 0;

/** Re-reads the list; only the latest read counts. Settles when this read has. */
export function refreshReminders(): Promise<void> {
  const mine = ++seq;
  const set = (v: ReminderView[]): void => {
    if (mine !== seq) return;
    list = v;
    for (const s of subs) s(v);
  };
  return Promise.resolve().then(() => window.bean.listReminders()).then((v) => set(Array.isArray(v) ? v : []), () => set([]));
}

/** The shared list; refreshes on mount and on every window focus. */
export function useReminders(): ReminderView[] {
  const [v, setV] = useState(list);
  useEffect(() => {
    subs.add(setV);
    refreshReminders();
    window.addEventListener("focus", refreshReminders);
    return () => { subs.delete(setV); window.removeEventListener("focus", refreshReminders); };
  }, []);
  return v;
}

/** "Fri, Dec 12, 3:00 PM", local time. */
export const dueLabel = (at: string): string =>
  new Date(at).toLocaleString("en-US", { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
