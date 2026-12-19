import { useState } from "preact/hooks";
import { blockedLine, cardHead, cardStatus, mayHaveGoneThrough } from "./CardBubble.js";
import type { ProposedSkill, Skill } from "@bean/core";
import { SKILL_BROWSER_NOTES, skillBrowserChange } from "@bean/core/frontmatter";

const STATUS = { saving: "Saving", saved: "Saved", unknown: "Outcome unknown", dismissed: "Dismissed", expired: "Expired" } as const;

/** Draft-skill confirm card: name and body editable until confirmed. `collides` (live,
 * recomputed from the current `name` against the real skills list) drives the "replaces
 * existing" chip/label — skill.updating is only the initial-render assumption, since the
 * user can edit the name to collide with (or diverge from) a different existing skill. */
export function SkillCard({
  skill,
  skills,
  state,
  blocked,
  onSave,
  onDismiss,
}: {
  skill: ProposedSkill;
  skills: Skill[];
  state: "pending" | "saving" | "saved" | "unknown" | "dismissed" | "expired";
  /** Why Save is off: this core can't save skills (`saveSkill` unsupported). */
  blocked?: string;
  onSave: (edited: ProposedSkill) => void;
  onDismiss: () => void;
}) {
  const [name, setName] = useState(skill.name);
  const [body, setBody] = useState(skill.body);
  const done = state !== "pending";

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
      {/* A permission change: its own wrapping line, never cut off in the header. */}
      {browser ? <div class="bean-delegate-ask">{SKILL_BROWSER_NOTES[browser]}</div> : null}
      <input
        class="bean-input bean-input--boxed"
        type="text"
        value={name}
        disabled={done}
        onInput={(e) => setName((e.target as HTMLInputElement).value)}
      />
      {nameInvalid ? (
        <div class="bean-skills-error">{trimmedName ? "Name can't contain / \\ or .." : "Name is required"}</div>
      ) : null}
      <textarea
        class="bean-card-prompt"
        value={body}
        disabled={done}
        onInput={(e) => setBody((e.target as HTMLTextAreaElement).value)}
      />
      {done ? null : blockedLine(blocked)}
      {done ? null : (
        <div class="bean-card-actions">
          <button type="button" class="bean-btn" disabled={nameInvalid || blocked !== undefined} onClick={() => onSave({ ...skill, name: trimmedName, body })}>
            {collides ? "Update skill" : "Save skill"}
          </button>
          <button type="button" class="bean-btn bean-btn--ghost" onClick={onDismiss}>Dismiss</button>
        </div>
      )}
    </div>
  );
}
