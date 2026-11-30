# safety: propose_run is chat-target-only (every surface)

`propose_run` for a terminal skill used to launch Terminal.app — which doesn't exist in
Discord/Teams or on a remote core; `bot.ts` used to answer any `proposedRun` with a "needs the
desktop app" dead end. Which tool the model picked was phrasing-dependent ("run X" → propose_run,
"investigate X" → propose_delegate), so the same skill silently worked or failed by wording.

The fix (2026-07, chatops via a `runAvailable` flag; #1177 retired the flag so it holds
everywhere, local desktop included): `converse()` offers — and validates — propose_run only for
`target: chat` skills, which run on Bean's own model (desktop: a card; chatops: in-line through
the same conversation, no card, no delegate CLI). Terminal-target skills are excluded from the
tool's enum entirely; run/launch phrasing routes to `propose_delegate` via the behavior
instructions. A stray terminal-skill propose_run is refused by converse's validation and fed back
as a tool error pointing at propose_delegate.

The desktop `ProposalCard` is chat-only too (#1179): no CLI/project/model pickers, no `launch`
branch in `confirmProposal`. A restored `desktop_chats` proposal without `target: chat` (pre-#1177
Terminal launches) renders inert/Expired — never re-read a missing `target` as chat.

**Don't re-add terminal skills to propose_run**; the `DESKTOP_ONLY` branch left in `bot.ts` is an
unreachable backstop.
