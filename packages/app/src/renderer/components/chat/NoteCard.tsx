import { useState } from "preact/hooks";
import { lostEdits, useCardDraft } from "./card-draft.js";
import { blockedLine, cardHead, cardStatus, mayHaveGoneThrough } from "./CardBubble.js";
import type { DeviceKind, ProposedNote } from "@bean/core";

const STATUS = { saving: "Saving", saved: "Saved", unknown: "Outcome unknown", dismissed: "Dismissed", expired: "Expired" } as const;

type NoteText = { title: string; body: string };

/** Draft-note confirm card: like ProposalCard, everything is editable until confirmed.
 * note.slug present = an update in place (the chat's linked note, or one Bean read this turn —
 * `baseVersion`), and "Save as new" is the escape hatch. An update names its target and versions
 * and lists Bean's added/removed lines above the full note (#1428). */
export function NoteCard({
  note,
  state,
  linkedVersion,
  imageCount,
  actedBy,
  blocked,
  onEdit,
  onSave,
  onDismiss,
}: {
  note: ProposedNote;
  state: "pending" | "saving" | "saved" | "unknown" | "dismissed" | "expired";
  /** Current version of the linked note, when updating in place. */
  linkedVersion?: number;
  /** The chat's latest attached images, which the core has: saved into the note when checked. */
  imageCount?: number;
  /** The device that confirmed it. */
  actedBy?: DeviceKind;
  /** Why Save is off: this core can't confirm cards (`roomCard` unsupported). */
  blocked?: string;
  /** Keeps what was typed so far with the card. */
  onEdit?: (edited: NoteText) => void;
  onSave: (edited: NoteText, asNew: boolean, includeImages: boolean) => void;
  onDismiss: () => void;
}) {
  const [withImages, setWithImages] = useState(true);
  const done = state !== "pending"; // "saving" too: one tap per card
  const { value, set, flush, submit, lost } = useCardDraft<NoteText>({ title: note.title, body: note.body }, !done, onEdit);
  const { title, body } = value;
  const save = (asNew: boolean): void => { submit(value); onSave(value, asNew, !!imageCount && withImages); };
  const updating = note.slug !== undefined;
  const version = note.baseVersion ?? linkedVersion;
  const changed = [...(note.removed ?? []).map((l) => ["-", l] as const), ...(note.added ?? []).map((l) => ["+", l] as const)];

  return (
    <div class="bean-card">
      {cardHead(
        updating ? "Update note" : "Draft note",
        note.project ? `project · ${note.project}` : "general",
        done ? cardStatus(STATUS[state], state === "saved" ? "done" : state === "saving" ? "running" : "idle") : null,
      )}
      {state === "unknown" ? mayHaveGoneThrough("Notes") : null}
      {state === "dismissed" || state === "expired" ? null : lostEdits(lost && `${lost.title}\n\n${lost.body}`, actedBy)}
      {/* The overwrite target: its own wrapping line, never cut off in the header. */}
      {updating ? (
        <div class="bean-delegate-task" aria-label="Updates">
          {[note.originalTitle && `"${note.originalTitle}"`, version && `v${version} → v${version + 1}`].filter(Boolean).join(" · ")}
        </div>
      ) : null}
      {changed.length > 0 ? (
        <pre class="bean-proposal-diff" aria-label="Changed lines">
          {changed.map(([op, l], i) => <div key={i} class={op === "+" ? "bean-diff-add" : "bean-diff-del"}>{op} {l}</div>)}
        </pre>
      ) : null}
      <input
        class="bean-input bean-input--boxed"
        type="text"
        value={title}
        disabled={done}
        onInput={(e) => set({ title: (e.target as HTMLInputElement).value, body })}
        onBlur={flush}
      />
      <textarea
        class="bean-card-prompt"
        value={body}
        disabled={done}
        onInput={(e) => set({ title, body: (e.target as HTMLTextAreaElement).value })}
        onBlur={flush}
      />
      {imageCount ? (
        <label class="bean-card-check">
          <input type="checkbox" checked={withImages} disabled={done} onChange={(e) => setWithImages((e.target as HTMLInputElement).checked)} />
          {" "}{imageCount} image(s) attached
        </label>
      ) : null}
      {done ? null : blockedLine(blocked)}
      {done ? null : (
        <div class="bean-card-actions">
          <button type="button" class="bean-btn" disabled={blocked !== undefined} onClick={() => save(false)}>
            {updating ? "Update note" : "Save note"}
          </button>
          {updating ? (
            <button type="button" class="bean-btn bean-btn--ghost" disabled={blocked !== undefined} onClick={() => save(true)}>
              Save as new note
            </button>
          ) : null}
          <button type="button" class="bean-btn bean-btn--ghost" onClick={onDismiss}>Dismiss</button>
        </div>
      )}
    </div>
  );
}
