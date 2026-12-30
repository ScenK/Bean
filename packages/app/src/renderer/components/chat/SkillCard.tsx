import { lostEdits, useCardDraft } from "./card-draft.js";
import { blockedLine, cardHead, cardStatus, mayHaveGoneThrough } from "./CardBubble.js";
import type { DeviceKind, ProposedSkill, Skill } from "@bean/core";
import { SKILL_BROWSER_NOTES, skillBrowserChange } from "@bean/core/frontmatter";

const STATUS = { saving: "Saving", saved: "Saved", unknown: "Outcome unknown", dismissed: "Dismissed", expired: "Expired" } as const;

type SkillText = { name: string; body: string };

/** Draft-skill confirm card: name and body editable until confirmed. `collides` (live,
 * recomputed from the current `name` against the real skills list) drives the "replaces
 * existing" chip/label — skill.updating is only the initial-render assumption, since the
 * user can edit the name to collide with (or diverge from) a different existing skill. */
export function SkillCard({
  skill,
  skills,
  state,
  actedBy,
  blocked,
  onEdit,
  onSave,
  onDismiss,
}: {
  skill: ProposedSkill;
  skills: Skill[];
  state: "pending" | "saving" | "saved" | "unknown" | "dismissed" | "expired";
  /** The device that confirmed it. */
  actedBy?: DeviceKind;
  /** Why Save is off: this core can't confirm cards (`roomCard` unsupported). */
  blocked?: string;
  /** Keeps what was typed so far with the card. */
  onEdit?: (edited: SkillText) => void;
  onSave: (edited: SkillText) => void;
  onDismiss: () => void;
}) {
  const done = state !== "pending";
  const { value, set, flush, lost } = useCardDraft<SkillText>({ name: skill.name, body: skill.body }, !done, onEdit);
  const { name, body } = value;

  const trimmedName = name.trim();
  // Same traversal guard as SkillsPanel's saveNew/the shared saveSkill writer.
  const nameInvalid = !trimmedName || /[/\\]|\.\./.test(trimmedName);
  const existing = nameInvalid ? undefined : skills.find((s) => s.name === trimmedName);
  const collides = existing !== undefined;
  // Live from the edited body's parsed frontmatter, like the save itself (#1108).
  const browser = skillBrowserChange(body, existing?.browser === true);

  return (
    <div class="bean-card">
      {cardHead(
        collides ? "Update skill" : "Draft skill",
        collides ? "replaces existing" : undefined,
        done ? cardStatus(STATUS[state], state === "saved" ? "done" : state === "saving" ? "running" : "idle") : null,
      )}
      {state === "unknown" ? mayHaveGoneThrough("Skills") : null}
      {state === "dismissed" || state === "expired" ? null : lostEdits(lost && `${lost.name}\n\n${lost.body}`, actedBy)}
      {/* A permission change: its own wrapping line, never cut off in the header. */}
      {browser ? <div class="bean-delegate-ask">{SKILL_BROWSER_NOTES[browser]}</div> : null}
      <input
        class="bean-input bean-input--boxed"
        type="text"
        value={name}
        disabled={done}
        onInput={(e) => set({ name: (e.target as HTMLInputElement).value, body })}
        onBlur={flush}
      />
      {nameInvalid ? (
        <div class="bean-skills-error">{trimmedName ? "Name can't contain / \\ or .." : "Name is required"}</div>
      ) : null}
      <textarea
        class="bean-card-prompt"
        value={body}
        disabled={done}
        onInput={(e) => set({ name, body: (e.target as HTMLTextAreaElement).value })}
        onBlur={flush}
      />
      {done ? null : blockedLine(blocked)}
      {done ? null : (
        <div class="bean-card-actions">
          <button type="button" class="bean-btn" disabled={nameInvalid || blocked !== undefined} onClick={() => { const edited = { name: trimmedName, body }; if (trimmedName !== name) set(edited); onSave(edited); }}>
            {collides ? "Update skill" : "Save skill"}
          </button>
          <button type="button" class="bean-btn bean-btn--ghost" onClick={onDismiss}>Dismiss</button>
        </div>
      )}
    </div>
  );
}
