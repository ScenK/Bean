import type { RoutineDraftCard as RoutineDraft, SproutChange } from "@bean/core";
import { blockedLine, cardHead, cardStatus, mayHaveGoneThrough } from "./CardBubble.js";

export type RoutineDraftState = "pending" | "sending" | "saved" | "unknown" | "dismissed" | "expired";

/** The header line for what Save does to an existing sprout of the same name. */
export function draftReplaceLine(card: Pick<RoutineDraft, "name" | "replaces">): string | undefined {
  if (card.replaces === "archived") return `Replaces archived «${card.name}»`;
  if (card.replaces === "paused") return `Replaces «${card.name}» and turns it back on`;
  if (card.replaces === "live") return `Replaces «${card.name}»`;
  return undefined;
}

/** Changed text past this many characters or lines starts collapsed. */
const LONG_CHARS = 400;
const LONG_LINES = 6;

function Change({ change: c }: { change: SproutChange }) {
  if (!c.removed && !c.added) {
    return <div class="bean-routine-change"><b>{`${c.label}:`}</b>{` ${c.from ?? "not set"} → ${c.to ?? "removed"}`}</div>;
  }
  const lines = [...(c.removed ?? []).map((l) => ["-", l] as const), ...(c.added ?? []).map((l) => ["+", l] as const)];
  const diff = (
    <pre class="bean-proposal-diff" aria-label={`${c.label}: changed text`}>
      {lines.map(([op, l], i) => <div key={i} class={op === "+" ? "bean-diff-add" : "bean-diff-del"}>{op} {l}</div>)}
    </pre>
  );
  const long = lines.length > LONG_LINES || lines.reduce((n, [, l]) => n + l.length, 0) > LONG_CHARS;
  return long
    ? <details class="bean-routine-change"><summary><b>{`${c.label}:`}</b>{` ${c.removed?.length ?? 0} removed, ${c.added?.length ?? 0} added`}</summary>{diff}</details>
    : <div class="bean-routine-change"><b>{`${c.label}:`}</b>{diff}</div>;
}

/** propose_routine confirm card (#982): what Bean watches for, how, where it tells you and when it
 * stops. Main keeps the draft; Save hands back only the card id. Edits happen in Sprouts after. */
export function RoutineDraftCard({
  card,
  state,
  blocked,
  onSave,
  onDismiss,
}: {
  card: RoutineDraft;
  state: RoutineDraftState;
  /** Why Save is off: this core can't save drafts (`routineDraftSave` unsupported). */
  blocked?: string;
  onSave: () => void;
  onDismiss: () => void;
}) {
  const open = state === "pending";
  const replace = draftReplaceLine(card);
  const rows: Array<[string, string[]]> = card.problem ? [] : [
    ...(card.ask ? [[card.commitment ? "Watch for" : "About", [card.ask]] as [string, string[]]] : []),
    ["How", card.how],
    ["Tell you", card.tellYou],
    ...(card.stops ? [["Stops", [card.stops]] as [string, string[]]] : []),
  ];
  return (
    <div class="bean-card bean-routine-draft">
      {cardHead(
        `Sprout "${card.name}"`,
        "draft",
        open ? null : state === "sending" ? cardStatus("Saving", "running")
          : cardStatus(state === "saved" ? "Saved" : state === "unknown" ? "Outcome unknown" : state === "dismissed" ? "Cancelled" : "Expired", state === "saved" ? "done" : "idle"),
      )}
      {state === "unknown" ? mayHaveGoneThrough("Sprouts") : null}
      {replace && <div class="bean-offer-ask" role="note">{replace}</div>}
      {card.changes && !card.problem ? (
        <section class="bean-routine-changes" aria-label="What changes">
          <div class="bean-routine-changes-title">What changes</div>
          {card.changes.map((c, i) => <Change key={i} change={c} />)}
          <div>{card.changes.length > 0 ? "Nothing else changes." : "Nothing changes."}</div>
        </section>
      ) : null}
      {card.problem
        ? <div class="bean-offer-ask" role="alert">{`Can't save: ${card.problem}`}</div>
        : (
          <dl class="bean-routine-draft-rows">
            {rows.map(([label, lines]) => (
              <div key={label} class="bean-routine-draft-row">
                <dt>{label}</dt>
                {lines.map((l, i) => <dd key={i}>{l}</dd>)}
              </div>
            ))}
          </dl>
        )}
      {open ? blockedLine(blocked) : null}
      {open ? (
        <div class="bean-card-actions">
          <button type="button" class="bean-btn" disabled={card.problem !== undefined || blocked !== undefined} onClick={onSave}>Save</button>
          <button type="button" class="bean-btn bean-btn--ghost" onClick={onDismiss}>Cancel</button>
        </div>
      ) : null}
    </div>
  );
}
