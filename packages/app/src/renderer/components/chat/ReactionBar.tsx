import type { ChatItem, ReactionName } from "../../shared/chat-types.js";
import { isFeedback, offeredReactions, REACTION_GLYPH, REACTION_LABEL } from "./reactions.js";

/** The reaction bar on a Bean reply or Home post (#1287): on the bubble's bottom edge, invisible at
 * rest (opacity only, so it stays in the tab order) and shown on hover/focus; picks stay as pills.
 * `busy`/`failed` hold `<item id>:<emoji>` keys. Nothing when the item takes no reactions. */
export function ReactionBar({ item, incognito, busy, failed, onReact }: {
  item: ChatItem;
  incognito: boolean;
  busy: ReadonlySet<string>;
  failed: ReadonlySet<string>;
  onReact: (id: string, r: ReactionName) => void;
}) {
  const offered = offeredReactions(item, incognito);
  if (offered.length === 0 || (item.kind !== "reply" && item.kind !== "post")) return null;
  const picked = item.reactions ?? [];
  // A pick no longer offered (🧠 before 🕶 went on) still shows as its pill.
  const shown = [...offered, ...picked.filter((r) => !offered.includes(r))];
  return (
    <div class="bean-reactions" role="group" aria-label="Reactions">
      {shown.map((r) => {
        const on = picked.includes(r);
        const key = `${item.id}:${r}`;
        const bad = failed.has(key);
        const feedback = isFeedback(r);
        const label = `${REACTION_LABEL[r]}${!feedback && on ? " — done" : ""}${bad ? " — didn't work, try again" : ""}`;
        return (
          <button
            key={r}
            type="button"
            class={`bean-reaction${on ? " bean-reaction--on" : ""}${bad ? " bean-reaction--failed" : ""}`}
            aria-label={label}
            title={label}
            aria-pressed={feedback ? on : undefined}
            disabled={!feedback && (on || busy.has(key) || !offered.includes(r))}
            onClick={() => onReact(item.id, r)}
          >
            {REACTION_GLYPH[r]}
          </button>
        );
      })}
    </div>
  );
}
