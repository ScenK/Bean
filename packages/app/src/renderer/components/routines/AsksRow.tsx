import type { Routine, RoutineAsks } from "@bean/core";
import { ASK_LABELS, asksOf } from "@bean/core/coordination-types";

// What a successful run asks you to do (#1781), under Report.

const NOTHING = "Nothing chosen: the work closes by itself";
const ORDER = ["accept", "read", "pass", "close"] as const;

export function AsksRead({ draft }: { draft: Routine }) {
  const { asks, error } = asksOf(draft);
  if (error) return <div class="bean-routines-report-warn" role="note">⚠ {error}</div>;
  return (
    <div class="bean-routines-sink-hint">
      {asks ? <>When a run succeeds: {ASK_LABELS[asks.for]}{asks.for === "accept" && asks.sendTo ? ` · changes go to ${asks.sendTo}` : ""}{asks.series ? " · only the latest one stays unread" : ""}</> : "No ending set"}
    </div>
  );
}

export function AsksEditor({ draft, setDraft, routines }: { draft: Routine; setDraft: (r: Routine) => void; routines: Routine[] }) {
  const { asks, error } = asksOf(draft);
  const set = (next: RoutineAsks | undefined): void => {
    const { asks: _a, ...rest } = draft;
    setDraft(next ? { ...rest, asks: next } : rest);
  };
  const takers = routines.filter((r) => r.todoDriven).map((r) => r.name);
  const sendTo = asks?.sendTo;
  return (
    <div class="bean-routines-asks">
      <label class="bean-routines-sink-row">
        <span>When a run succeeds</span>
        <select
          class="bean-routines-chip-select"
          aria-label="When a run succeeds"
          aria-describedby="bean-routines-asks-hint"
          value={error ? "broken" : asks?.for ?? ""}
          onChange={(e) => {
            const v = (e.target as HTMLSelectElement).value as RoutineAsks["for"] | "";
            set(v ? { for: v } : undefined);
          }}
        >
          {error ? <option value="broken" disabled>Needs fixing: choose again</option> : null}
          <option value="">{NOTHING}</option>
          {ORDER.map((v) => <option key={v} value={v}>{ASK_LABELS[v]}</option>)}
        </select>
      </label>
      <div class="bean-routines-sink-hint" id="bean-routines-asks-hint">A failed or stopped run always shows as Stuck.</div>
      {error ? <div class="bean-routines-coord-note bean-routines-coord-note--bad" role="note">⚠ {error}</div> : null}
      {asks?.for === "accept" ? (
        <label class="bean-routines-sink-row bean-routines-sink-suboption">
          <span>Changes go to</span>
          <select
            class="bean-routines-chip-select"
            aria-label="Changes go to"
            value={sendTo ?? ""}
            onChange={(e) => {
              const to = (e.target as HTMLSelectElement).value;
              set({ for: "accept", ...(to ? { sendTo: to } : {}) });
            }}
          >
            <option value="">no sprout chosen</option>
            {sendTo !== undefined && !takers.includes(sendTo) ? <option value={sendTo}>{sendTo} (doesn&apos;t take tasks)</option> : null}
            {takers.map((n) => <option key={n} value={n}>{n}</option>)}
          </select>
        </label>
      ) : null}
      {asks?.for === "read" ? (
        <label class="bean-routines-sink-row bean-routines-sink-suboption">
          <input
            type="checkbox"
            checked={asks.series === true}
            onChange={(e) => {
              const { series: _s, ...rest } = asks;
              set((e.target as HTMLInputElement).checked ? { ...rest, series: true } : rest);
            }}
          />
          Only keep the latest one unread
        </label>
      ) : null}
      {asks?.for === "pass" ? (
        <div class="bean-routines-sink-hint bean-routines-sink-suboption">If no sprout picks it up, it shows as Stuck after 2 days.</div>
      ) : null}
    </div>
  );
}
