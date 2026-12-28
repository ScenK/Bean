import { useState } from "preact/hooks";
import type { Memory } from "@bean/core";
import { memorySource } from "@bean/core/memory";
import { dayLabel } from "../../shared/local-date.js";
import { usePersonaName } from "../../shared/persona-name.js";
import { stripIpcPrefix } from "../../shared/remote-refusal.js";
import { REMEMBERED_DAYS, rememberedDays } from "./remembered.js";

const clock = (iso: string): string => new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });

/** Its rows by where they came from, in order of each one's newest. */
const bySource = (rows: Memory[]): [string, Memory[]][] => {
  const groups = new Map<string, Memory[]>();
  for (const m of rows) groups.set(memorySource(m), [...(groups.get(memorySource(m)) ?? []), m]);
  return [...groups];
};

/** What was remembered in the last days, newest day first, with Forget (#860). It was the Dashboard's Remembered. */
export function RecentView({ memories, ownerIds, canForget, forget }: {
  memories: Memory[]; ownerIds: string[]; canForget: boolean; forget: (id: string) => Promise<void>;
}) {
  const beanName = usePersonaName();
  const [error, setError] = useState("");
  const now = new Date();
  const days = rememberedDays(memories, ownerIds, now);
  const press = (id: string): void => { setError(""); forget(id).catch((err: unknown) => setError(stripIpcPrefix(err))); };
  return (
    <>
      <div class="bean-memory-empty">
        {days.length > 0 ? `What ${beanName} saved in the last ${REMEMBERED_DAYS} days. Forget anything that's wrong.` : `${beanName} saved nothing in the last ${REMEMBERED_DAYS} days.`}
      </div>
      {error ? <div class="bean-persona-error" role="alert">Forget failed: {error}</div> : null}
      {days.map((day) => (
        <section key={day.date} class="bean-persona-day" data-day={day.date}>
          <h2>{dayLabel(day.date, now)}</h2>
          {bySource(day.rows).map(([source, rows]) => (
            <div key={source} class="bean-dash-remembered-group">
              <div class="bean-field-label">{source}</div>
              {rows.map((m) => (
                <div key={m.id} class="bean-dash-remembered-row" data-memory-id={m.id}>
                  <span class="bean-dash-meta">{clock(m.createdAt)}</span>
                  <div class="bean-dash-remembered-main">
                    <div class="bean-dash-remembered-text">{m.text}</div>
                    {m.context ? <div class="bean-dash-meta" title={m.context}>re: {m.context}</div> : null}
                  </div>
                  <button type="button" class="bean-btn bean-btn--ghost" disabled={!canForget} onClick={() => press(m.id)}>Forget</button>
                </div>
              ))}
            </div>
          ))}
        </section>
      ))}
    </>
  );
}
