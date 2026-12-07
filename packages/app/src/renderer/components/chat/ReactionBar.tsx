import type { ComponentChildren } from "preact";
import type { ChatItem, ReactionName } from "../../shared/chat-types.js";
import { isFeedback, offeredReactions, REACTION_GLYPH, REACTION_LABEL } from "./reactions.js";

/** The reaction bar on a Bean reply or Home post (#1287): a hover card on the bubble's top-right corner, invisible at
 * rest (opacity only, so it stays in the tab order) and shown on hover/focus; picks stay as pills.
 * `busy`/`failed` hold `<item id>:<emoji>` keys. Nothing when the item takes no reactions. */
export function ReactionBar({ item, incognito, busy, failed, onReact, children }: {
  item: ChatItem;
  incognito: boolean;
  busy: ReadonlySet<string>;
  failed: ReadonlySet<string>;
  onReact: (id: string, r: ReactionName) => void;
  /** More actions after the reactions (the chat's Reply). */
  children?: ComponentChildren;
}) {
  const offered = offeredReactions(item, incognito);
  if (offered.length === 0 || (item.kind !== "reply" && item.kind !== "post" && item.kind !== "dm")) return null;
  const picked = item.reactions ?? [];
  // A pick no longer offered (🌱 before 🕶 went on) still shows as its pill.
  const shown = [...offered, ...picked.filter((r) => !offered.includes(r))];
  const pill = (r: ReactionName, cls: string) => {
    const on = picked.includes(r);
    const key = `${item.id}:${r}`;
    const bad = failed.has(key);
    const feedback = isFeedback(r);
    const label = `${REACTION_LABEL[r]}${!feedback && on ? " — done" : ""}${bad ? " — didn't work, try again" : ""}`;
    return (
      <button
        key={r}
        type="button"
        class={`${cls}${on ? ` ${cls}--on` : ""}${bad ? ` ${cls}--failed` : ""}`}
        aria-label={label}
        title={label}
        aria-pressed={feedback ? on : undefined}
        disabled={!feedback && (on || busy.has(key) || !offered.includes(r))}
        onClick={() => onReact(item.id, r)}
      >
        {REACTION_GLYPH[r]}
      </button>
    );
  };
  // Kept (or failed) picks also sit under the bubble, Teams-style, where a click takes one back.
  const kept = shown.filter((r) => picked.includes(r) || failed.has(`${item.id}:${r}`));
  return (
    <>
      <div class="bean-reactions">
        <div class="bean-reactions-card" role="group" aria-label="Message actions">
          {shown.map((r) => pill(r, "bean-reaction"))}
          {children}
        </div>
      </div>
      {kept.length > 0 ? (
        <div class="bean-reaction-picks" role="group" aria-label="Your reactions">
          {kept.map((r) => pill(r, "bean-reaction-pick"))}
        </div>
      ) : null}
    </>
  );
}
