import type { DeviceKind, LiveCli, ProposedLiveSession } from "@bean/core";
import { cardStatus } from "./CardBubble.js";
import { DEVICES } from "./card-draft.js";
import { AgentAvatar, AGENT_NAMES } from "../../shared/AgentAvatar.js";

/** Bean's offer to hand this chat to a live agent. `agent` is undefined when no live agent is
 * enabled (Start then can't run). The ask line is shown so the user sees what the agent gets. */
export function LiveOfferCard({
  offer,
  agent,
  projectName,
  modelName,
  effortName,
  state,
  error,
  actedBy,
  blocked,
  onStart,
  onDismiss,
}: {
  offer: ProposedLiveSession;
  agent?: LiveCli;
  projectName: string;
  /** The model Start launches with; undefined = the agent's default (not named). */
  modelName?: string;
  /** The effort level Start launches with, when the model offers one. */
  effortName?: string;
  state: "pending" | "starting" | "started" | "dismissed" | "expired";
  /** Why the last Start didn't. */
  error?: string;
  /** The device that answered it. */
  actedBy?: DeviceKind;
  /** Why the core can't start it. */
  blocked?: string;
  onStart: () => void;
  onDismiss: () => void;
}) {
  const done = state !== "pending";
  return (
    <div class="bean-card">
      <div class="bean-offer-title">
        {agent ? (
          <>
            <AgentAvatar agent={agent} size={16} />
            <span>This looks like a job for {AGENT_NAMES[agent]} in <em>{projectName}</em>{modelName ? <> on <em>{modelName}{effortName ? ` · ${effortName}` : ""}</em></> : null}. Hand over this chat?</span>
          </>
        ) : (
          <span>This looks like a job for a coding agent, but none is turned on in Settings.</span>
        )}
        {done ? cardStatus(state === "started" ? "Started" : state === "starting" ? "Starting…" : state === "dismissed" ? "Not now" : "Expired", state === "started" ? "done" : "idle") : null}
      </div>
      <div class="bean-offer-ask">{offer.instruction}</div>
      {actedBy && state !== "pending" ? <div class="bean-offer-ask" role="note">{`${state === "dismissed" ? "Dismissed" : "Confirmed"} on ${DEVICES[actedBy]}`}</div> : null}
      {error && state === "pending" ? <div class="bean-status bean-status--error" role="alert">{`Didn't start: ${error.replace(/(?<![.\s])[.\s]+$/, "")}.`}</div> : null}
      {blocked && !done ? <div class="bean-offer-ask" role="note">{blocked}</div> : null}
      {done ? null : (
        <div class="bean-card-actions">
          <button type="button" class="bean-btn" disabled={!agent || blocked !== undefined} onClick={onStart}>Start</button>
          <button type="button" class="bean-btn bean-btn--ghost" onClick={onDismiss}>Not now</button>
        </div>
      )}
    </div>
  );
}
