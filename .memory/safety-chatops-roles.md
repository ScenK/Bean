# Chatops roles: owner / admin / member / guest (#254, #280)

Teams and Discord speakers get one of four roles (`guest < member < admin < owner`) from
`core/src/chatops/roles.ts` `makeRoles()`: **owner** (config `ownerId`, global), **admin** (granted
per channel / group chat by the owner with `add-admin @x`, `bean.db` `chatops_admins`), **member**
(Discord config `memberIds`, household-wide so DMs too, restart to change; Teams has none yet),
**guest** (everyone else: Bean's own model only). Desktop and routines run as the owner.

- **Capabilities, not role names**: `NEEDS` in roles.ts maps each capability to its least role
  and `can(role, cap)` reads it — the tool list, `permitted()` runtime checks and `cardActionNeeds`
  all go through it. Members get memory, reminders and todos only: no notes, delegates, chat skills, images,
  `system_control`, live sessions, skill or routine writes or run cancels. A member refusal says the owner
  sets those up (`memberRefusal`, also for owner-only capabilities), never "ask to be made admin".
- **Notes are owner-only** (`NEEDS.notes`): no admin or member gets `retrieve_note`, `propose_note`,
  `propose_note_archive` or their card taps. The `notes` table has no per-note owner or visibility,
  so any wider role would read and edit every note — add per-note scoping before widening it.
- **DM gate** is `dmAllowed(role, roles)` (member+, or `allowGuestDms`) in both `bot.ts` and the
  surfaces' pre-work gates. The non-member DM line points at `whoami`.
- **Member is checked before admin grants** in `roleOf`: a household member never gains admin
  powers from a stale channel grant.
- **Live capture runs before the role checks**, so it excludes members itself (bot.ts capture
  branch, Discord's transcription gate and `/stop`): no steering even in war-room mode or as a
  co-driver — live sessions bypass permissions.

- **Enforcement is two layers — keep both.** (1) `onMessage` builds the tool list, catalog and
  memories from the role (guests get `[]` for all of them). (2) Runtime checks: `converse()` refuses
  any tool call that wasn't offered this turn (it used to act on `propose_delegate` whenever
  `scratchPath` was set), and `bot.ts` re-checks the role before acting on each `result.proposed*`.
- **Card taps check the role before `claim()`** (`cardActionNeeds`), so a refused tap leaves the card
  usable. Discord gates its own selects/modals/edit buttons with the same table *before* they mutate
  pending state; a new Discord-only component id must be named so `cardActionNeeds` maps it right
  (`live-*` / `*-live` / `*-skill` = owner).
- **Admin scope is the channel, not the thread**: Discord thread → parent channel (computed before
  `startThread`), Teams channel → `bareChannelId`. History/cards/runs keep the full conversation id.
  DMs never have admins. An admin's `cancel` / `cancel-run` only touches runs started from the same
  conversation (`RunRegistry.cancel(path, conversationId)`).
- **Fail closed**: no owner (Teams setup mode) or no actor id = guest; `roles` is a required dep.
  Identity comes only from platform ids (`from.id`, `aadObjectId`, `author.id`), never names.
- **Role check runs before paid pre-work**: a non-owner DM with `allowGuestDms` off gets no
  transcription/downloads, then one fixed line per user per process (`whoami` still answers).
- Admins are trusted operators of the owner's Mac (delegates bypass permissions) — accepted.
  The role line in the trailing system message is guidance only; never treat it as the gate.
- Live sessions: every *launch* entry point is owner-only; steering a running one keeps the
  starter/co-driver/war-room model ([project-live-sessions](project-live-sessions.md)).
- **Daily turn cap (#284, Discord)**: every non-owner gets 200 addressed turns a day (`turn-cap.ts`,
  `chatops_turn_counts` keyed by message id, day = local date in `TZ`). Checked in `server.ts`
  right after the role check, before transcription/downloads/thread title; keyword commands,
  blocked DMs and live steering don't count. One atomic `INSERT … SELECT WHERE count < cap` —
  don't split it into read-then-write. Owner `usage` lists today's counts.
- **Admin routine drafts (#322)**: `routineDrafts` (admin) offers `propose_routine` with an empty
  catalog; `routineWrites` (owner) keeps replacing a sprout. Draft taps are bound
  to the proposer (`proposedById`, checked before `claim()`); a non-owner Save forces `enabled:false`
  plus `needsOwnerApproval:true` and uses create-only `createRoutine` (`link`, `EEXIST`) after a
  case-insensitive name check; the owner gets an outbox DM (`notifyOwner`). The admin reply never
  claims the owner was notified.
- **Admin `sprouts`/`enable`/`disable` (#1254)**: `sproutToggle` (admin), scoped by `isSproutAllowed`
  against the chat's exposed projects (`scopeFor`, read per command). Out-of-scope names get the
  byte-identical "No sprout named" line — never a distinct refusal that confirms existence. An admin's
  `enable` of a `needsOwnerApproval` sprout is refused (any admin, not just its drafter), else an admin
  could draft a `command` step and switch it on. Only owner paths clear the marker (`ownerApproved`):
  `setSproutEnabled` on enable (reached by admins only after that refusal), the host's
  `routines.save`/`extend`, `enableWatch`, and the owner's chatops Save. Don't strip it in core
  `saveRoutine` — bots' admin `disable` and scheduler lifecycle writes go through it.
  `read_sprout`, `run_history`, `propose_sprout_run` stay owner-only.
- **Run a sprout from chat (#636)**: `runRoutines` (owner) offers `propose_sprout_run` only when the
  bot has `routines.sprouts`: headless Discord (this process owns the scheduler) or an app-spawned
  Discord/Teams bot (asks the app over IPC, #637 — see project-teams-bot "Sprout triggers"); a
  standalone bot without headless routines has none, so never offer it there. `run-sprout`/`cancel-sprout` map to it in `cardActionNeeds`
  (names deliberately don't end in `-routine`, which would mean admin). The card is also bound to its
  conversation and asker before `claim()`; the action is frozen on the card. The finish reply is one
  fixed outbox line from the scheduler host (`withFinishReply`), never step output.
- **Send by name (#689)**: `send` (owner) — and only in the owner's real DM, checked via the
  adapter's `CardAction.direct`; see [project-chat-destinations](project-chat-destinations.md).
- **Away mode (#903)**: `chatops/away.ts`, `chatops_away` (one row per surface, missing = off).
  `away on [reason]|off|status` = `NEEDS.away` (owner) **and** `msg.direct` (a Teams targeted `/`
  pick is not direct); every other use hears one fixed `awayRefusal` line that never reveals the
  state. Keyword command, never a model call, not in `CHATOPS_COMMANDS` (typed only, no Teams
  manifest change); Discord's thread/turn-cap exemptions reuse `parseAwayCommand`. While on, the
  owner's addressed answers on that surface get `awayReminder` appended (not saved to history).
  Owner tags while away (#904): [convention-chatops-away-tags](convention-chatops-away-tags.md).
  **Paid work for guests, by design (#909)**: an owner tag from *anyone* (guest included) may start a
  silent read-only prepare run (a claude/codex plan-mode delegate) — the one path where a non-member
  makes Bean spend CLI time. It is bounded by code, not by role: plan mode enforced by argv
  ([safety-plan-delegate-read-only](safety-plan-delegate-read-only.md)), persisted caps (5 queued,
  20/surface/day, 5/sender/day, 1 running, 20 min, no retry), and output that reaches only the owner's
  DM summary. Don't widen it to ordinary (write-capable) delegates or to a public result.
- **Chatty setting (#444)**: `chatops/chatter.ts`, `chatops_chatty` (missing row = off), scoped like
  admins (channel, never a thread). `chatty on|off` = `NEEDS.chatty` (admin); `chatty status`,
  addressed mute (`quiet|hush|mute|be quiet|stay quiet [for] <n><unit>`, whole message only, 30 min
  default, clamped 1 min–24 h) and `unmute` are open to anyone. In a DM, chatty is refused and
  mute/unmute stay model turns (Mac volume). Not in `CHATOPS_COMMANDS` (no Teams manifest change);
  Discord's thread/turn-cap exemptions reuse `parseChatterCommand`.
- **Channel project scope (#1253)**: a non-owner reaches only the projects the owner opened to
  their chat (`expose|unexpose <project>`, owner-only keyword, not in `CHATOPS_COMMANDS`; Discord's
  thread/turn-cap exemptions reuse `parseExposeCommand`) plus global skills — never Scratch, and
  nothing in a DM or an unexposed chat. Grants are read per use (`scopeFor`), so `unexpose` is
  immediate. Checked in four places — keep all: the turn's catalog (projects/skills/scratch/offered
  grant), the card tap before `claim()`, `continueTask`, and `startRun` at dispatch (all paths,
  follow-ups included; a continuation re-reads after its card post — no await may sit between that
  read and dispatch). A chat skill re-reads scope after the model call. `expose` runs as a command
  even while a live session captures the chat. A non-owner card never resumes the thread's earlier session (it may be the
  owner's). Non-owner runs set `scopedProjectPath` → `withCliRules` appends the advisory boundary
  rule; the code checks are the gate. Discord's Edit-prompt re-render scopes by the proposer's role.
  Rules for the grant store: [safety-channel-project-scope](safety-channel-project-scope.md).
