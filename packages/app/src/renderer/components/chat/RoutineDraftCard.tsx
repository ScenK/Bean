import type { RoutineDraftCard as RoutineDraft } from "@bean/core";
import { blockedLine, cardHead, cardStatus, mayHaveGoneThrough } from "./CardBubble.js";

export type RoutineDraftState = "pending" | "sending" | "saved" | "unknown" | "dismissed" | "expired";

/** The header line for what Save does to an existing sprout of the same name. */
export function draftReplaceLine(card: Pick<RoutineDraft, "name" | "replaces">): string | undefined {
  if (card.replaces === "archived") return `Replaces archived «${card.name}»`;
  if (card.replaces === "paused") return `Replaces «${card.name}» and turns it back on`;
  if (card.replaces === "live") return `Replaces «${card.name}»`;
  return undefined;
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
