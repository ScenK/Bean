# Reactions (#1281 epic; core #1282)

One Electron-free policy for inbound reactions on every surface: `dispatchReaction(event, deps)`
in `core/src/chatops/reactions.ts`. Surfaces only normalize the platform event and inject deps.

- **Vocabulary** (one meaning everywhere): 🌱 plant a Seed (owner), ✅ cross off
  a single-Seed Pulse post's Seed (owner, at the version the post showed), ⏰ snooze a fired reminder
  1 h (its `setBy` or the owner — checked inside `snoozeReminder` under the `updateReminders` lock;
  re-armed under a fresh id so the old post never snoozes a later firing),
  🤫 hush a chime-in's channel 30 min (anyone there, like typed `quiet`; never touches memory),
  👍❤️👎 inert feedback (member+ in channels, owner in DMs/Home). 🧠 was removed — quoting + asking Bean to remember covers it without single-message misattribution.
- **Silent and cheap first**: removals, bots, Bean's own receipts (`botId`), unknown emoji, a verb that
  doesn't fit the target kind, and a role that may not use it are dropped before `event.target()`
  (the message fetch) or any model call. Nothing is ever said back to a refused actor.
- **Target kinds** come from `bean_messages` (`chatops/bean-messages.ts`): metadata only, never text,
  30-day prune. Untracked messages are "not Bean's" — only 🌱 applies there.
- **Idempotency**: action verbs claim `reaction_receipts(surface, message_id, actor_id, verb)`
  before acting; an action that changed nothing (memory off, capped, stale Seed, forbidden snooze,
  failed call) releases the claim so a later try works. Success → the 1 → 2 same-emoji receipt.
- **Feedback is Option A** (owner decision 2026-12-06): one framed user-role history line
  `[reaction: 👍 from <name> on "<excerpt>"]`, deduped by `turn_key`; no score table, no receipt row,
  no reaction back. Removals are ignored in core (the desktop toggle is #1286's call).
- **Mirrors (#1308)**: an outbox `mirror: true` send (Home ↔ owner-DM copies) binds as `reply`, checked after
  reminder/Pulse/sprout so it never overrides them. Both surfaces' `target()` pass the text through core
  `mirrorReplyText` (`quote-block.ts`): only the leading generated `> 🖥|📱|↩️ **…**` header blocks are stripped,
  so 👍/🌱 act on Bean's reply (or, with no reply, the owner's unescaped words); other blockquotes stay.
- Pulse posts carry `PulseResult.seed` only when the model names exactly one seed (`seedKey`) that is
  active after the commit **at a version the pass showed or wrote** (read and untouched, its own reword,
  or 1 if it planted it); an owner edit during the model call leaves the post untagged. Delivery records
  it so ✅ never closes several Seeds or unseen wording.
- **Outbound emoji chime-ins (#1283)**: in a `chatty` channel the chime-in model may answer with exactly one
  of `CHIME_EMOJI` (👍😂❤️🎉, semantic names — the surface maps them) → `ChimeInFx.reactLatest` on the newest
  message, no text. Same claim/mute/stale/live re-checks as a text reply; `release(…, "reacted")` restarts the
  cooldown but never counts against the 24/day spoken cap; the ambient block is persisted (the advanced cutoff
  would otherwise hide it from the next turn) with no assistant turn. No `reactLatest` = silent.
- **Discord (#1284)**: `GuildMessageReactions` + `DirectMessageReactions` intents, `Message`/`Reaction`/`User`
  partials (a reaction on a pre-restart message, or from an uncached DM reactor — without `User` the DM
  event is dropped). `discord/src/reactions.ts` drops Bean/bots/custom/unknown emoji before reading
  the channel or fetching; a partial user's name falls back (owner name / "someone"), never fetched.
  `bot.onReaction` (core) assembles the deps and maps the owner's own DM to the main conversation.
  Recorded: replies (`effectsFor` reply/post), chime-ins (`ChimeInFx.postChimeIn` — `post` also carries
  the memory notice and away line, which stay untracked), and outbox posts via `outboxBeanMessage`
  (`reminderId` set by `reminderOutbox`/`deliverUntargeted`, Pulse `seed` by `deliverPulsePost`). Record
  failures only log: throwing after delivery would make the outbox resend.
- **Teams (#1285)**: `app.on("messageReaction")` behind the same cross-tenant drop. Teams sends it only for
  Bean's own messages and with no text, so `teams/src/reactions.ts`'s `makeSentLog` keeps the sent text in
  memory (500, lost on restart: 👍/🌱 on an older post then skip; ✅/⏰/🤫 don't need text). IDs follow
  Microsoft's Teams reactions reference: plain names (`like`, `yes`, `heart`, `no`, `seedling`, `lipssealed`)
  plus the `<hex codepoint>_<name>` form (`2705_…`, `23f0_…`) via `parseReactionEmoji`, `-toneN`
  stripped; outbound names → `TEAMS_REACTION` (😂 = `cwl`, not `laugh` 😆). Never guess an ID from the glyph. Recorded: `proactiveEffects`' `onReply` (reply/post — never
  `postHere`, which carries notices), chime-ins via `postChimeIn`, outbox posts via `outboxBeanMessage`.
  Every Bean reaction goes through `emojiReactor` (one 5 s try, warns, never throws).
- **Desktop (#1286)**: `chatReact` (core channel, in `REMOTE_OPS`) → `host/src/chat-react.ts` → `dispatchReaction` as
  the owner (`OWNER_SUBJECT`). A desktop message id is its **main-log turn key**: `post:<id>` for a Home post (bound
  by `insertHomePost` with the Pulse post's one Seed — same key as its DM copies), `desktop:<turnId>:reply` for Bean's
  Home reply (bound as `reply` as chat.ts logs it, so compaction can't orphan it; any other assistant turn is bound on first react). Home vs task chat and incognito
  come from the mount (chat sessions), never the request. Task chats (no core history) and Home before the cutover:
  🌱 only. Incognito: ✅ only. `removed` (the 👍❤️👎 toggle-off) changes nothing on the core.
- **Desktop bar (#1287)**: `components/chat/ReactionBar.tsx` + pure `reactions.ts`. A reply reacts by `target` =
  `desktop:<turn id>:reply` (set when the reply lands — the item's own id is remapped on restore, so never use it);
  older replies without `target`, live-agent turns and streaming replies get no bar. A Home post reacts by `post:<postId>`;
  ✅ shows only when the post carries `seed` (`listPendingHomePosts` joins its desktop `bean_messages` binding).
  `reactions` on the item = kept picks (saved; core `chat-transcript-validators.ts` validates). 👍❤️👎 toggle locally first (a rejected
  call puts it back); 🌱✅ keep a pill only when the core answers `done` or `replay`. Pills hide with `opacity: 0`.
  ⏰ (#1345) shows only on a `postKind: "reminder"` post (no 👍❤️👎 there — core takes no feedback on a
  reminder binding); the host wires `remindersFile` and lets ⏰/✅ through off the record (neither writes history).
- **Home DM rows (#1309)**: a `dm` Bean row reacts as `main:<seq>` (its main-log seq; renderer `reactionRequest`).
  The host re-reads that row on **every** call via core `mainDmBeanText` (Home only; main log, discord/teams surface,
  `mapSyncedTurn` → `bean`) — a stale `bean_messages` binding never short-circuits it, since compaction can take
  the seq — and uses the log's text as the excerpt, never the request's. Owner/agent/status rows get no bar; no ✅.
  An old core doesn't know `main:` and answers untracked, so only 🌱 applies there.
- **DM feedback on Home (#1310)**: `mainSince` turns a discord/teams user row matching core `parseFeedbackLine`
  (the whole `feedbackLine` grammar, 👍❤️👎 only, beside its writer) into a status row `<glyph> on “<excerpt>”`; the
  renderer's `· via Discord|Teams` names the surface. Display only. Typed text is always `[Name]: `-prefixed, so it
  can't imitate one; change the writer and the parser together.
