import type { CoordinationCard } from "@bean/core";
import { COORDINATION_WORDS } from "@bean/core/card-record";
import { blockedLine, cardHead, cardStatus, mayHaveGoneThrough } from "./CardBubble.js";

/** propose_signal / propose_group_pause confirm card (#1673): the change and everything it does, worked
 * out by the host, which also keeps it — a tap hands back only the card's id. */
export function CoordinationProposalCard({
  card,
  state,
  notice,
  blocked,
  onConfirm,
  onCancel,
}: {
  card: CoordinationCard;
  state: "pending" | "sending" | "done" | "failed" | "unknown" | "dismissed" | "expired";
  /** Why the last tap changed nothing. */
  notice?: string;
  /** Why the confirm is off: this core can't answer it. */
  blocked?: string;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { verb, done } = COORDINATION_WORDS[card.action];
  const status = state === "pending" ? null
    : state === "sending" ? cardStatus("Sending", "running")
    : state === "done" ? cardStatus(done, "done")
    : state === "failed" ? cardStatus("Not changed", "failed", notice)
    : cardStatus(state === "unknown" ? "Outcome unknown" : state === "dismissed" ? "Cancelled" : "Expired");
  return (
    <div class="bean-card">
      {cardHead(card.title, card.kind === "signal" ? "signal" : "sprout group", status)}
      {state === "unknown" ? mayHaveGoneThrough("Signals") : null}
      {notice ? <div class="bean-delegate-ask" role="note">{notice}</div> : null}
      <div class="bean-delegate-task">{card.change}</div>
      {card.lines.map((line) => <div key={line} class="bean-delegate-ask">{line}</div>)}
      {state === "pending" ? (
        <>
          {blockedLine(blocked)}
          <div class="bean-card-actions">
            <button type="button" class="bean-btn" disabled={blocked !== undefined} onClick={onConfirm}>{verb}</button>
            <button type="button" class="bean-btn bean-btn--ghost" onClick={onCancel}>Cancel</button>
          </div>
        </>
      ) : null}
    </div>
  );
}
