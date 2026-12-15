import { useState } from "preact/hooks";
import { cardHead, cardStatus } from "../components/chat/CardBubble.js";
import type { ProposedRun } from "@bean/core";

/** A `target: chat` propose_run card: the prompt runs in this chat on Bean's own model. A restored
 * card with any other target (a pre-#1179 Terminal launch) is inert — never re-run as a chat skill. */
export function ProposalCard({
  run,
  state,
  onConfirm,
  onCancel,
}: {
  run: ProposedRun;
  state: "pending" | "confirmed" | "cancelled" | "expired";
  onConfirm: (editedPrompt: string) => void;
  onCancel: () => void;
}) {
  const [prompt, setPrompt] = useState(run.composedPrompt);
  const [extra, setExtra] = useState("");
  const isChat = run.target === "chat";
  const shown = isChat || state !== "pending" ? state : "expired";
  const done = shown !== "pending";

  // ponytail: same "## Task" convention core's composePrompt() uses, applied here so users
  // can add instructions without editing the skill's own template text in the box above.
  const runFinalPrompt = (): void => {
    const task = extra.trim();
    onConfirm(task ? `${prompt}\n\n## Task\n${task}` : prompt);
  };

  return (
    <div class="bean-card">
      {cardHead(
        run.skillName,
        isChat ? "runs in chat" : undefined,
        done ? cardStatus(
          shown === "confirmed" ? (isChat ? "Running in chat" : "Launched in Terminal") : shown === "cancelled" ? "Cancelled" : "Expired",
          shown === "confirmed" ? "done" : "idle",
        ) : null,
      )}
      <textarea
        class="bean-card-prompt"
        value={prompt}
        disabled={done}
        onInput={(e) => setPrompt((e.target as HTMLTextAreaElement).value)}
      />
      <input
        class="bean-input bean-input--boxed"
        type="text"
        value={extra}
        disabled={done}
        placeholder="Add extra instructions for this run…"
        onInput={(e) => setExtra((e.target as HTMLInputElement).value)}
      />
      {done ? null : (
        <div class="bean-card-actions">
          <button type="button" class="bean-btn" onClick={runFinalPrompt}>Confirm & run</button>
          <button type="button" class="bean-btn bean-btn--ghost" onClick={onCancel}>Cancel</button>
        </div>
      )}
    </div>
  );
}
