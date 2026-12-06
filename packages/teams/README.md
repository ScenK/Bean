# @bean/teams — Bean as a Teams bot (1:1 or group chat)

Local Node server that lets you chat with Bean in a Teams 1:1 chat or @mention it in a
group. Chat goes through
`converse()`; delegate runs (headless `claude`/`opencode`) are confirm-first via an
Adaptive Card and execute on THIS machine.

## One-time setup

1. **Azure Bot registration** (free tier): portal.azure.com → "Azure Bot" → create with
   type *Single Tenant* (Azure no longer offers *Multi Tenant* for new registrations).
   Note the **Microsoft App ID** and the **Tenant ID** shown on the bot's Overview page —
   this must be your organization's actual Microsoft 365 tenant ID (Teams admin center →
   Org settings → Org info), not a different Azure subscription's tenant, or Teams will
   silently refuse to route any conversation to the bot.
2. **Client secret** — NOT created on the bot resource, it lives on the underlying app
   registration: portal search bar → **"App registrations"** (under Microsoft Entra ID,
   formerly Azure AD). If it doesn't show under **Owned applications**, check **All
   applications** — someone else may have created it for you, in which case you also need
   to be added as an **Owner** on it (or have them create the secret and hand you the value)
   before **+ New client secret** will work. Open the entry whose **Application (client)
   ID** matches the Microsoft App ID above → **Certificates & secrets** → **Client secrets**
   tab → **+ New client secret**. After clicking Add, copy the **Value** column immediately
   (shown once) — that's `botAppPassword`, not the Secret ID column.
3. **Enable the Microsoft Teams channel** — Azure Bot resource → **Channels** → add
   **Microsoft Teams** → Save. Easy to skip, and skipping it doesn't fail loudly: the bot
   still answers Test-in-Web-Chat and any direct HTTP call fine, but adding it to an actual
   Teams chat fails with a generic "Bad Request" (backend error text, if you can see it:
   `Failed to execute Skype backend request BulkMembershipRequest`) because Teams has no
   channel registration to attach chat membership to. If you hit that error and everything
   else (endpoint, auth, tenant) checks out, this is almost certainly why — check it first.
4. **Config**: create `~/.bean/teams.json`:
   `{ "botAppId": "<app-id>", "botAppPassword": "<client-secret>", "tenantId": "<tenant-id>", "port": 3978 }`
   Add `"ownerId": "<your Teams user id (29:...) or AAD object id>"` and `"ownerName"`. The
   owner has full powers and alone receives channel-less sprout digests as DMs. Without
   `ownerId` the bot runs in setup mode: everyone is a guest (chat only) — DM Bean `whoami` to
   read your ids. Everyone else is a guest unless the owner runs `add-admin @name` in a channel
   or group chat; `admins` lists them. `"allowGuestDms": true` lets guests DM Bean (default off).
   Note: generated images aren't displayed inline on Teams (activity size limits) — Bean
   posts the saved file's path instead.
5. **Tunnel** (macOS) — **let Bean host it (recommended)**: install `devtunnel` (below), then add
   `"devtunnel": "<tunnel-name>"` to `~/.bean/teams.json`. On every start the Teams server logs
   in to devtunnel **as the bot's own service principal** (`botAppId`/`botAppPassword`/`tenantId`
   — no browser, no user session that expires), creates the tunnel + port if missing, and hosts
   it until the server stops; a dropped host re-logs-in and re-hosts on its own. Set the Azure Bot
   messaging endpoint to what **Settings → Chat bots → Messaging endpoint** shows (Copy button;
   standalone, the server logs `devtunnel: Connect via browser: …` — add `/api/messages`). The
   tunnel name is **not** part of that URL. It stays the same while the
   tunnel exists (expiry is 30 days *unused*, so a hosted tunnel doesn't lapse); if Bean ever has
   to recreate it, it logs `created tunnel … update the Azure Bot messaging endpoint`.
   Caveats: this replaces your personal `devtunnel user login` with
   the bot's identity (run `devtunnel user login` again if you need yours), and the bot's client
   secret's expiry is now the only expiry — rotate it in `teams.json` when Azure says so.
   The manual steps below still work if you'd rather run the tunnel yourself.

   Manual: install via `curl -sL https://aka.ms/DevTunnelCliInstall | bash`
   (adds `devtunnel` to `~/bin` — put that on `PATH`, e.g. `export PATH="$HOME/bin:$PATH"`
   in `~/.zshrc`), then `devtunnel user login` once. Run `devtunnel host -p 3978
   --allow-anonymous` — it mints a **new random URL every restart**, so if you're going to
   stop/start it a lot, make it persistent instead: `devtunnel create --allow-anonymous` →
   `devtunnel port create -p 3978` → `devtunnel host` (same URL forever after that). Set the
   bot's **messaging endpoint** (Azure Bot resource → Configuration) to
   `https://<tunnel-id>.devtunnels.ms/api/messages` — note the trailing **`/api/messages`**
   (plural); `/api/message` is a common typo and 404s silently as a Teams-side "Bad Request".
   (Bot Framework JWT auth on the endpoint is the real access gate; the anonymous tunnel only
   exposes reachability.) Sanity-check reachability directly:
   `curl -i -X POST https://<tunnel-id>.devtunnels.ms/api/messages -d '{}'` should return
   **401 Unauthorized** (proves the tunnel + server are up and the auth gate is live — a 404
   means the path is wrong *or the tunnel has no port* (`devtunnel port list` shows 0 — a bare
   `devtunnel host` on a persistent tunnel forwards nothing until `devtunnel port create -p 3978`
   ran, and the running host must be restarted to pick a new port up); a 502 means the port
   was created with `--protocol https` (the local server is plain http — leave protocol at its
   default); a connection error means the tunnel or server is down). Use the URL `devtunnel host`
   prints as "Connect via browser" — it is `<id>-3978.<cluster>.devtunnels.ms`, not the tunnel's
   friendly name.
6. **Teams app package**: `teamsAppManifest/` next to this README holds a fill-in template —
   `id` needs a fresh GUID (`uuidgen`), `bots[0].botId` and `webApplicationInfo.id` = the App
   ID. It needs two icons: `color.png` (192×192) and `outline.png` (32×32) — generic starter
   ones (Bean's own logo, resized) are already in this folder; swap in your own with
   `sips -z 192 192 logo.png --out color.png` (macOS built-in, no extra tooling) if you want
   something else. Zip the three files **flat, no subfolder** (`zip -j app.zip manifest.json
   color.png outline.png`) and upload via Teams → Apps → Manage your apps → **Upload a
   custom app**.
   - **Corporate tenants**: if you don't have direct upload rights, this doesn't fail — it
     silently routes into a **custom app submission queue** instead (you'll see it under
     Apps → Manage your apps → **Pending requests**). There's no default notification for
     this; an admin has to know to look. Tell them where: Teams admin center → Manage apps
     → change **Filter by action** to **Apps requests** (or just search the app name) → open
     it → **User requests** tab → **Approve**. They can also set up a **Rule** there to get
     notified automatically next time. After approval the app is unblocked org-wide, but
     nobody has it *installed* yet — you (or anyone) still add it from Apps → search the name.
7. **Ambient channel history (optional)**: for "@Bean summarize the last 10 minutes" to see
   messages that didn't mention Bean, the manifest must grant the RSC (resource-specific
   consent) permissions already present in the template — `ChannelMessage.Read.Group` (team
   channels) and `ChatMessage.Read.Chat` (group chats) under `authorization.permissions.resourceSpecific`.
   These are purely a Teams-manifest/consent mechanism (a team owner or chat member consents
   when installing) — no corresponding Azure AD app-registration permission is needed. With
   RSC granted, Teams delivers *every* channel message to the bot; Bean stores the
   non-mention ones in memory (last ~200 per conversation, lost on restart) and never replies
   to them. Without RSC, everything else still works — Bean just can't see ambient chatter.
   **Chatty mode needs RSC too**: `@Bean chatty on` (admin) in a channel or group chat lets Bean
   chime in now and then after a lull, as a reply in the thread the chatter came from (two
   threads in one channel share its cooldown and daily budget). Without RSC no un-addressed
   message arrives, so Bean never chimes in. Personal chats never chime in. `@Bean quiet 30m` /
   `@Bean unmute` / `@Bean chatty off` stop it.

## Slash commands

Typing `/` in a channel, group chat or meeting chat lists Bean's keyword commands (manifest
`bots[0].commandLists`, triggers `slash` + `mention`). Picking one sends a Teams *targeted
message* to Bean (`recipient.isTargeted`), which Bean treats as addressed to it — the same as
`@Bean <command>`. You can still type any command (`@Bean stop`, or plain `stop` in a 1:1).

| Command | 1:1 | Channel | Group chat |
|---|---|---|---|
| `stop`, `cancel`, `new`, `whoami`, `live-session <prompt>` | ✓ | ✓ | ✓ |
| `drivers`, `admins`, `add-admin @name`, `remove-admin @name` | | ✓ | ✓ |
| `sprouts`, `enable <sprout name>`, `disable <sprout name>` | ✓ | | |

- **Bean's replies are always visible to the whole chat.** Only your picked message is private.
  A live-session card still shows the prompt and who started it.
- **Targeted messages enter Bean's conversation context for that chat**, like any message
  addressed to it. They never enter the untagged ambient context.
- **The menu is only for finding commands; it does not grant permission.** Owner/admin/member/
  guest checks are unchanged — a guest picking `enable` is still refused.
- A picked command with no arguments (bare `enable`) is a normal chat turn; add the argument
  shown in the command's description.
- The `/` picker may not appear in 1:1 chats; the mention menu and typed commands still work.
- **Changing the menu needs a manifest `version` bump and a re-upload**, which on corporate
  tenants can go through the admin approval queue again (unlike Discord, which registers
  commands at bot startup). Batch menu changes; new behavior can ship bot-side and be typed
  (`@Bean foo`) before it gets a menu entry.
- **The repo manifest is 1.3.0 (`sprouts`); your tenant may still run 1.2.0 (`routines`)** until
  the next batched upload. The old menu entry keeps working — Bean answers a typed or picked
  `routines` the same as `sprouts`.

## Testing before rolling out to the org

Three ways to validate the bot without touching your employer's tenant or IT policy:

- **[Microsoft 365 Agents Playground](https://learn.microsoft.com/microsoft-365/agents-sdk/test-with-toolkit-project)**
  — replacement for the now-deprecated Bot Framework Emulator, fastest loop. No tunnel, no
  Teams channel, no manifest upload needed. Since this bot uses `SingleTenant` auth, use
  *authenticated* mode (anonymous mode won't pass the JWT check):
  ```bash
  npx @microsoft/m365agentsplayground -e "http://localhost:3978/api/messages" -c "emulator" \
    --client-id "<app-id>" --client-secret "<client-secret>" --tenant-id "<tenant-id>"
  ```
  Renders Adaptive Cards (including clicking Run/Cancel) same as Teams. Good for iterating
  on `bot.ts`/`cards.ts` behavior.
- **Azure Bot resource → Settings → "Test in Web Chat"** — quick sanity check that the
  server/tunnel/auth chain works end-to-end, straight from the Azure portal.
- **A personal [Microsoft 365 Developer sandbox](https://developer.microsoft.com/microsoft-365/dev-program)**
  — free, self-service tenant where you're Global Admin, so "upload custom apps" and the Azure
  Bot's Teams channel are yours to enable with no approval. Register the bot (step 1), create
  `~/.bean/teams.json` pointing at *that* tenant's App ID/tenant ID, run the tunnel + server,
  and sideload the manifest for yourself only. This is the real Teams client — actual @mention
  and card rendering — entirely outside your org, testing solo (talk to the bot directly; no
  need to invite anyone into the sandbox for this).

## Run

    pnpm build
    pnpm --filter @bean/teams start

Then @mention the bot in the group chat (a 1:1 chat needs no mention). Merely naming it ("we
should add x to bean") is deliberately not an address — that message is kept as ambient
context, not answered. Saying which CLI/model to use ("with opencode on GPT-5.5") is honored;
otherwise Bean uses the last-used or first-detected CLI. Delegate results post back to the
thread when the run finishes.

Two plain-text commands: `cancel` stops in-flight runs, and `/new` clears the conversation's
chat context (including ambient chatter) so the next message starts fresh.

The owner can describe a sprout ("every weekday at 9, summarize my inbox here") and get a
card to save it; its digest posts to the channel or group chat it was drafted in, or DMs the
owner from a 1:1 chat. `sprouts`, `enable <name>` and `disable <name>` list and switch them
(typing the old `routines` still works). Sprouts run only while a Bean core runs (the desktop app's local core or `bean-core`). A
channel or group-chat admin can draft a new sprout too: it saves switched off (never replacing an existing one), and the owner gets a DM
with `enable <name>`. **DM the bot once as the owner** so it knows your 1:1 chat — until then
those notices (and channel-less digests) wait in the outbox.

Members can ask for a reminder ("remind me at 5 to call the vet") in a channel thread, a group
chat, or a 1:1 chat; it fires back into that same place (a thread reminder replies in the thread)
with a receipt card whose **Cancel** works for whoever set it or the owner. `list_reminders` in a
channel shows only that channel's reminders. Reminders fire only while a Bean core is running — one
due while it was off fires late, on the next start.

A Bean core (the desktop app's local core, or `bean-core`) spawns this exact same built
`dist/server.js` when the Teams bot is on — don't also run `pnpm --filter @bean/teams start` at
the same time, they'll fight over port 3978. Headless setup and Teams ingress (port 3978 from a
container): [`docs/headless.md`](../../docs/headless.md).

## Troubleshooting "Bad Request" when adding the bot to a chat

Roughly in order of likelihood — check each before changing config, since most of these fail
silently with the same generic Teams error and guessing wastes a round trip:

1. **Teams channel not enabled** on the Azure Bot resource (see step 3 above) — the most
   common cause. Symptom: endpoint answers fine directly (curl gets 401) and Test in Web
   Chat works, but the add-to-chat call never even reaches your server.
2. **Wrong/typo'd messaging endpoint path** — must end in `/api/messages` (plural).
3. **Stale tunnel URL** — with `"devtunnel"` set, check the Teams row in Settings for a
   `devtunnel ... failed` error. Manually, `devtunnel host` (non-persistent) mints a new URL every restart;
   confirm the URL it's currently printing matches what's saved in Azure Bot → Configuration.
4. **Tenant mismatch** — `teamsConfig.tenantId` must be your org's actual Microsoft 365
   tenant ID, not whatever Azure subscription/tenant the app registration happened to be
   created under.
5. To see the *real* error instead of the generic toast: reproduce on `teams.microsoft.com`
   in a browser with DevTools open (Network tab, filter fetch/XHR) — the failing request's
   response body has Microsoft's actual `errorCode`/`message`.

## Teams SDK migration (botbuilder → `@microsoft/teams.apps` 2.2)

`botbuilder` (archived, support ended 2025-12-31) is replaced by `@microsoft/teams.apps` +
`@microsoft/teams.api` at behavioral parity. Upgrading is zero-touch: `teams.json`,
`~/.bean/teams-conversations.json` (same `bot`/`user`/`conversation`/`serviceUrl` schema core reads)
and the app manifest are unchanged — no re-sideload, no tenant re-approval.

What changed under the hood (`src/server.ts`, `src/teams-app.ts`, `src/teams-transport.ts`):

- Inbound `POST /api/messages` is registered by the SDK's `ExpressAdapter` on Bean's own Express
  app (Bean still owns `listen()`, the `EADDRINUSE` exit and `SIGTERM`; `app.start()` is never
  called). No or a bad JWT → `401`. An activity naming another tenant is dropped before Bean sees it.
- Every outbound send (replies, cards, card updates, live-session stream edits, typing, outbox
  digests, desk turns) goes to the stored ref's **own** regional `serviceUrl`
  (`app.api.clone({ serviceUrl }).conversations.activities(id)`). Never `app.send` (one app-wide
  service URL) and never `ctx.send`/`ctx.reply` — those auto-target a reply to a `/` pick, and
  Bean's replies stay public.
- Pasted images come from `ctx.files.list({ attachmentStyle: "inlineImage" })`: only https URLs
  under the activity's service URL get the bot token, https→http redirects are refused and the
  token is dropped on a cross-host hop. Bean streams each with a 10 MB cap and a 30 s timeout and
  types it from its bytes (a pasted GIF arrives as a PNG). The role/DM/live-steer gate still runs
  before any download.
- Paperclip-uploaded images (PNG/JPEG/WebP; the image pipeline takes no GIF) work in **1:1 DMs
  only**: Teams hands the bot a short-lived pre-authorized `downloadUrl` (an
  `application/vnd.microsoft.teams.file.download.info` attachment, needs the manifest's
  `supportsFiles: true`, shipped in `1.3.0`). Bean fetches it through core's `safeFetch`
  (https-only on every hop, private addresses refused, 10 MB cap, 30 s timeout) with **no** bot
  token, never logs the URL, and types the file from its bytes. Group chats and channels still take
  pasted inline images only (uploads there need Microsoft Graph), and a `/` pick in a shared chat is
  not a DM. When an upload can't be read and no image got through, Bean replies asking to paste the
  image inline or resend it in the 1:1 chat.
- SDK warnings/errors go to stderr as `[teams-sdk] …` (Settings → Chat bots, `main.log`).

## Manual verification checklist

Migration sign-off (tenant testing; not a merge gate):

- [ ] 1:1 DM: hello → reply; a card tap works; `whoami` answers.
- [ ] Group chat: @Bean → reply in the chat; untagged chatter gets no reply.
- [ ] Meeting chat: @Bean once → the destination shows the meeting's title (Settings destinations).
- [ ] Group chat and meeting chat: @Bean twice quickly → each answer shows a native quote bubble of
  the message it answers; a card, a `/` pick's reply, a DM or channel reply, and a digest carry none.
- [ ] Channel: @Bean in a new post → reply lands in that post's thread; a sprout digest to the
      channel lands as a **new** post; an interrupted-run notice lands in the `;messageid=` thread.
- [ ] (RSC) ambient context and `chatty on` chime-ins behave as below.
- [ ] (RSC) Household memory receipt: untagged channel/group chatter with a durable fact → after
      the ~10-min lull Bean adds a 🧠 reaction (`1f9e0_brain`) to the message the memory rests on;
      a DM, an @mention and a `/` pick get none. Bot reactions are a Microsoft **preview** API: a
      403/404 or timeout (5 s, no retry) only logs `teams 1f9e0_brain reaction failed:` — the memory is still
      saved. Check a meeting chat too (reactions there may be refused; note what you see).
- [ ] Reactions on Bean's own messages (#1285; Teams delivers `messageReaction` only for messages the
      bot sent, in 1:1 chats and channels — no manifest change): 👍/❤️/👎 on a reply → a silent
      `[reaction: …]` line in that history (DM: owner only; channel: member+); ✅ on a single-Seed
      Pulse check-in → the Seed is done; ⏰ on a fired reminder → snoozed 1 h; 🤫 on a chime-in →
      the channel is hushed 30 min; 🧠/🌱 on a reply → a memory / a Seed. Each action adds Bean's
      same emoji back (1 → 2). A guest's reaction, a removal and any other emoji do nothing. After a
      restart, 👍/🧠/🌱 on a message sent before it do nothing (its text is held in memory only).
      In a `chatty on` channel, an emoji-only chime-in shows as Bean's reaction (`like`, `cwl` 😂, `heart`, `1f389_partypopper`) on the
      newest message.
- [ ] `/` command pick in a group chat → the reply and any card are visible to everyone (not "only
      you can see this"); it is not treated as a DM.
- [ ] Paste a PNG, a JPEG and a GIF → Bean sees the images (the GIF as a still); a >10 MB image is
      skipped; a guest DM with guest DMs off gets the refusal line and no download.
- [ ] (after the `1.3.0` manifest upload) 1:1 DM: attach a PNG via the paperclip → Bean sees it;
      attach a PDF → the "paste the image inline or resend" notice.
- [ ] Live session: streamed text edits in place; the typing indicator shows while it works.
- [ ] Reminder fires back in place; a digest queued while the bot was down is delivered on restart
      (outbox).
- [ ] Desktop: a desk turn into a catalogued Teams conversation posts; Continue live resumes.
- [ ] Microsoft 365 Agents Playground: a message gets a reply.
- [ ] A curl `POST /api/messages` with no Authorization → `401`, and a `[teams-sdk] warn` line in
      Settings → Chat bots.

General:


- [ ] Server starts and logs detected CLIs.
- [ ] @Bean hello → replies in-thread.
- [ ] @Bean "summarize the bean repo" → proposal card appears with cli/model dropdowns.
- [ ] Run → card flips to "Running… (started by <you>)", tail lines update.
- [ ] Result posts to the thread; card shows "done".
- [ ] Second confirm on the same project while running → polite refusal.
- [ ] Cancel run → card shows "cancelled".
- [ ] A proposal left >10 min → "expired" on confirm.
- [ ] (RSC granted) chat without mentioning Bean, then "@Bean summarize the last 10 minutes"
      → summary references the ambient messages; the non-mention messages got no reply.
- [ ] (RSC granted) an untagged message naming Bean ("bean is slow today") → no reply at all.
- [ ] (RSC granted, `@Bean chatty on` in the channel) chat a question in a thread without
      mentioning Bean, then pause → any chime-in lands as a reply in that thread, not a new post;
      the same in a group chat; never in a 1:1.
- [ ] "@Bean /new" → "Fresh start"; a follow-up shows no memory of the prior chat or ambient.
- [ ] (owner) "@Bean every weekday at 9 post a standup reminder here" in a channel → sprout
      card; Save → `sprouts` lists it; its digest lands as a new channel post.
- [ ] "@Bean remind me in 2 minutes to stretch" in a channel thread, a group chat and a 1:1
      chat → "⏰ Reminder set" card with a local time; each fires back in the same place (thread
      reply for the thread) while a Bean core runs; Cancel on another one → "Reminder cancelled".
