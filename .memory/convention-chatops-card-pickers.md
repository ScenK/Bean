# Chatops card pickers — recompose at launch, respect Discord's select caps

Two rules every on-card picker (skill / project / model / cli) on a Discord or Teams
proposal card has to follow. Both were real bugs, not hypotheticals.

**1. Anything a picker can change must be re-derived at launch, never read from a value
converse() precomputed.** `ProposedDelegate.composedPrompt` is composed once, at propose
time, from the skill the model guessed. The delegate card's skill picker can change that
skill minutes later, so `startRun` (`core/src/chatops/bot.ts`) re-runs
`composePrompt(skill, instruction)` instead — same thing `startLiveSessionAction` already
did. If you add a picker for something folded into a precomputed string, move the
composition to the launch site too, or the card and the run silently disagree.

Corollary: a named-but-unresolvable skill (deleted/renamed while the 10-minute proposal sat,
or a bogus submitted value) **refuses the run**. Falling back to the bare instruction would
launch something other than what the card showed.

**2. Discord string selects: ≤ 25 options, and each option `value` ≤ 100 chars.** An
over-long value rejects the whole component payload, so the card never posts. With a sentinel
option (`__none__` for "no skill") only 24 real entries fit, and the *picked* entry must be
hoisted to the front — otherwise truncation drops the option the card is defaulting to, the
select renders with nothing selected, and pressing Run still uses the original pick. One
`skillSelectRows()` in `discord/src/components.ts` serves both the delegate and live-session
cards; a new picker should reuse or mirror it rather than re-slicing inline. Teams'
Adaptive Card `Input.ChoiceSet` has no such caps — the limits are Discord's alone.

Teams merges every `Input.*` value into the Run/Start submit, so its handler sees the picks
unconditionally; Discord applies selects live into a per-message `selections` map
(`discord/src/server.ts`) and only sends the ones the user actually touched. Guards in
`onCardAction` must therefore be no-ops when a field is absent.

Discord **embed field values cap at 1024 chars** (description 4096). Anything dynamic in a field —
the running card's progress tail is often a delegate's whole final answer — must be clamped in
`components.ts`; an over-limit edit is a 400, and it once crashed the bot mid-run (lost result).

**Edit prompt** on the delegate card edits the *instruction* only (skill still composed at
launch). Teams sends it as an `Input.Text` in the Run submit; Discord uses a modal +
`ProposalStore.updateInstruction`. Confirm peeks with `get()` and refuses a proposal from another
`conversationId` (ids are random UUIDs, so a card from before a restart
claims nothing, but the check stays: a forged submit would inject into another thread's
resumed session) and rejects >4000 chars — both *before* `claim()`, so the real card stays usable.

**Project picker on the delegate card** (#556): a submitted `projectPath` is client-supplied, so
confirm accepts only a path in a fresh `loadProjects()` or `__none__` (→ the bot's own
`scratchPath`), refused before `claim()`. The card never shows the scratch path (absolute, under
`$HOME`) — `delegateProjectLabel` names it "No project (scratch)". The Discord delegate card now
uses all 5 action rows (project, skill, cli, model, buttons): the next control needs a modal.

**Project picker on the live card** (#557): registry-checked on the *effective* path
(`v.projectPath || proposal.projectPath` — Discord's select writes the proposal, its Start carries
none) before `claim()`, and again at launch in `startLiveSessionAction` on the frozen claimed
proposal. No `__none__`/scratch on the live card. A resume keeps its recorded folder, registered or not.

Related: [project-live-sessions.md](project-live-sessions.md),
[project-config-driven-cli-models.md](project-config-driven-cli-models.md).
