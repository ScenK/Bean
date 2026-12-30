import type { ReactionName } from "../../shared/chat-types.js";

export { actionTook, FEEDBACK, isFeedback, offeredReactions, reactionRequest, validReactions, withReaction } from "@bean/core/chat-transcript";

// Desktop reactions (#1287): how they are drawn. Which ones an item offers is core's (the host checks a room's too, #1889).

export const REACTION_GLYPH: Record<ReactionName, string> = {
  thumbs_up: "👍", heart: "❤️", thumbs_down: "👎", seedling: "🌱", check: "✅", alarm: "⏰",
};
export const REACTION_LABEL: Record<ReactionName, string> = {
  thumbs_up: "Thumbs up", heart: "Love it", thumbs_down: "Thumbs down",
  seedling: "Plant a Seed", check: "Mark the Seed done", alarm: "Snooze 1 h",
};
