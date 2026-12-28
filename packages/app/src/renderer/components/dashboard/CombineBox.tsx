import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { WorkRow } from "@bean/core";
import { stripIpcPrefix } from "../../shared/remote-refusal.js";
import { shortRef, stateWord } from "./desk.js";

const TYPING_MS = 200;

/** Picks the open work that `work` belongs to, then asks before it moves there (#1794). */
export function CombineBox({ work, off, cancel, combine }: { work: WorkRow; off: boolean; cancel: () => void; combine: (into: WorkRow) => void }) {
  const [q, setQ] = useState("");
  const [found, setFound] = useState<{ items: WorkRow[]; more: boolean } | undefined>(undefined);
  const [error, setError] = useState("");
  const [into, setInto] = useState<WorkRow | undefined>(undefined);
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { box.current?.querySelector<HTMLElement>("input, button")?.focus(); }, [into]);
  useEffect(() => {
    let on = true;
    const read = async (): Promise<void> => {
      try {
        const text = q.trim();
        const pages = await Promise.all((["waiting", "moving"] as const).map((section) => window.bean.workList({ section, ...(text ? { q: text } : {}) })));
        if (!on) return;
        setFound({ items: pages.flatMap((p) => p.items).filter((w) => w.combinable && w.id !== work.id), more: pages.some((p) => p.next) });
        setError("");
      } catch (err) {
        if (on) setError(stripIpcPrefix(err));
      }
    };
    const t = setTimeout(() => void read(), q ? TYPING_MS : 0);
    return () => { on = false; clearTimeout(t); };
  }, [q, work.id]);

  return (
    <div class="bean-work-inline" ref={box} role="group" aria-label="Combine with other work" onKeyDown={(e) => { if (e.key === "Escape" && !e.isComposing) cancel(); }}>
      {into ? (
        <>
          <span>Moves this path into &quot;{into.title}&quot;. This can&apos;t be undone.</span>
          <button type="button" class="bean-btn bean-btn--ghost" onClick={() => setInto(undefined)}>Pick another</button>
          <button type="button" class="bean-btn" aria-disabled={off} onClick={() => { if (!off) combine(into); }}>Combine</button>
        </>
      ) : (
        <>
          <input type="search" class="bean-input--boxed" aria-label="Search open work" placeholder="Which work does this belong to?" maxLength={200} value={q} onInput={(e) => setQ(e.currentTarget.value)} />
          <button type="button" class="bean-btn bean-btn--ghost" onClick={cancel}>Cancel</button>
          <div class="bean-work-pick">
            {found?.items.map((w) => (
              <button key={w.id} type="button" class="bean-chip-menu-row" onClick={() => setInto(w)}>
                {w.ref ? `${shortRef(w.ref)} ` : ""}{w.title}
                <span class="bean-chip-menu-caption">{[w.project ?? "No project", stateWord(w, new Date())].join(" · ")}</span>
              </button>
            ))}
            <p class="bean-desk-dim" role="status">
              {error ? `Couldn't read the open work: ${error}` : !found ? "Loading…" : found.more ? "Search to find more." : found.items.length === 0 ? "No other open work can be combined with this." : ""}
            </p>
          </div>
        </>
      )}
    </div>
  );
}
