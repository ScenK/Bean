import { useState } from "preact/hooks";
import { blockedLine, cardHead, cardStatus, mayHaveGoneThrough } from "./CardBubble.js";
import type { ProposedNote } from "@bean/core";

const STATUS = { saving: "Saving", saved: "Saved", unknown: "Outcome unknown", dismissed: "Dismissed", expired: "Expired" } as const;

/** Draft-note confirm card: like ProposalCard, everything is editable until confirmed.
 * note.slug present = an update in place (the chat's linked note, or one Bean read this turn —
 * `baseVersion`), and "Save as new" is the escape hatch. An update names its target and versions
 * and lists Bean's added/removed lines above the full note (#1428). */
export function NoteCard({
  note,
  state,
  linkedVersion,
  images,
  blocked,
  onSave,
  onDismiss,
}: {
  note: ProposedNote;
  state: "pending" | "saving" | "saved" | "unknown" | "dismissed" | "expired";
  /** Current version of the linked note, when updating in place. */
  linkedVersion?: number;
  /** The chat's latest attached images (data URLs), saved into the note when checked. */
  images?: string[];
  /** Why Save is off: this core can't save notes (`saveNote` unsupported). */
  blocked?: string;
  onSave: (edited: ProposedNote, asNew: boolean, images?: string[]) => void;
  onDismiss: () => void;
}) {
  const [title, setTitle] = useState(note.title);
  const [body, setBody] = useState(note.body);
  const [withImages, setWithImages] = useState(true);
  const done = state !== "pending"; // "saving" too: one tap per card
  const carried = images?.length && withImages ? images : undefined;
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
        onInput={(e) => setTitle((e.target as HTMLInputElement).value)}
      />
      <textarea
        class="bean-card-prompt"
        value={body}
        disabled={done}
        onInput={(e) => setBody((e.target as HTMLTextAreaElement).value)}
      />
      {images?.length ? (
        <label class="bean-card-check">
          <input type="checkbox" checked={withImages} disabled={done} onChange={(e) => setWithImages((e.target as HTMLInputElement).checked)} />
          {" "}{images.length} image(s) attached
        </label>
      ) : null}
      {done ? null : blockedLine(blocked)}
      {done ? null : (
        <div class="bean-card-actions">
          <button type="button" class="bean-btn" disabled={blocked !== undefined} onClick={() => onSave({ ...note, title, body }, false, carried)}>
            {updating ? "Update note" : "Save note"}
          </button>
          {updating ? (
            <button type="button" class="bean-btn bean-btn--ghost" disabled={blocked !== undefined} onClick={() => onSave({ ...note, title, body }, true, carried)}>
              Save as new note
            </button>
          ) : null}
          <button type="button" class="bean-btn bean-btn--ghost" onClick={onDismiss}>Dismiss</button>
        </div>
      )}
    </div>
  );
}
