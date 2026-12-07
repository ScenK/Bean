# Chatops @mentions must not let model text ping anyone

A Bean message that @mentions a user also carries model/delegate text, which can contain
`@everyone`, `@here`, role or user pings and (on Teams) markup.

- **Discord:** every chunk of a mentioning send pins `allowedMentions: { parse: [], users: [<id>] }`
  (`packages/discord/src/notify.ts`). Never mention without it; chunk with `NOTIFY_CHUNK_LIMIT` so
  the `<@id> ` prefix still fits 2000 chars. Quote (`messageReference`) only a message in the
  same channel — after `startThread` the trigger lives in the parent (`sameChannelReplyTo`).
- **Teams:** build the `<at>` tag with `mentionTag` (`packages/teams/src/proactive.ts`): the SDK's
  `MessageActivity.addMention` does not escape the display name. Mentions go on text messages
  only, never Adaptive Cards.
