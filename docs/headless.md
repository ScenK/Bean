# Headless Bean (`bean-core`)

`bean-core` is Bean with no desktop app: the sprout scheduler and reminders, plus the Discord and
Teams bots. It runs natively as a service (launchd on macOS, systemd on Linux) or in a Linux
container. A desktop app on a Mac or a Windows PC can attach to it over SSH. This page is the
owner's setup checklist: pick a core, run it, then (optionally) attach a shell.

## Which core to run

- **Native, on a development machine — for coding.** Delegates and live sessions run on the core's
  machine, so they need that machine's projects, toolchains, SSH keys and CLI logins. Run the core
  natively where that work lives ([Native service](#native-service-a-core-used-for-coding)).
- **Docker — for an isolated chat and sprout core** (a household or team bot). The container sees
  only its volume: no projects, no personal logins ([Container](#container)). Don't bind-mount a
  host directory into it to "give it a project": the container's `node` user (uid 1000) often
  doesn't match the owner's uid (a macOS user is 501), so files come out unreadable or
  wrong-owned; file sharing on macOS Docker is slow; and delegates run with permissions skipped,
  so the mount hands that whole directory to anyone who can run a delegate. Need projects? Run a
  native core instead.

One data directory runs one scheduler, so run one core per `~/.bean` (or per volume).

## What `bean-core` does

- Runs the host (`@bean/host`, `packages/host/dist/bean-core.js`) under plain Node. No Electron.
- On its first boot, starts the Discord bot when `~/.bean/discord.json` exists and the Teams bot
  when `~/.bean/teams.json` exists, and records that set in `~/.bean/chatops-enabled.json`. Later
  boots start what that file lists, so a bot stopped from a shell's Settings stays stopped. Delete
  the file to re-seed it. Neither bot is required. With no bot, it still runs sprouts and reminders.
- Holds the scheduler lease in `bean.db`. One data directory runs one scheduler. A second
  `bean-core` (or the desktop app) on the same `~/.bean` stands by and logs
  `bean-core: Sprouts failed: Sprouts and reminders paused: another Bean is scheduling — …`. It
  takes over when the holder stops, or up to ~2 min after the holder crashes. A native install takes over
  at once from a crashed native install on the same machine; Docker always waits. While it stands by, no other
  computer can attach to it: it opens its socket when it takes over, and closes it if it loses the lease.
- Sends desktop notices (reminders without a chat target, failing watches,
  sprouts missed while it was down or cut off mid-run) to the owner's DM through the first configured bot (Discord,
  then Teams). With no bot, it logs them. Paired iPhones and iPads get them too. A sprout's `notify` sink goes to those phones only;
  with none, the run records that it was skipped.
- Finds CLIs (`claude`, `codex`, `opencode`, `agy`) through the login shell's `PATH`, as the desktop app
  does, because a service gets a minimal `PATH`. `agy` (Antigravity) has no credentials file to
  check, so its auth reads `agy=unknown`; sign in by running `agy` once on that machine. agy on
  headless Linux and in the Docker image is not verified yet (#1015), and the image doesn't install it.
- Logs one boot line, for example
  `bean-core on: TZ=America/Toronto, data /data/.bean, clis: claude, codex (auth claude=yes codex=no), 2 sprout(s) (1 enabled), bots: discord, scheduler on`.

## Native service (a core used for coding)

Use this when the core runs on the machine that has your projects, toolchains, SSH keys and CLI
logins. It needs Node 24 or newer (`brew install node` on macOS; NodeSource's Node 24.x on Linux).
Each release attaches `bean-core-<ver>.tar.gz` (+ `.sig`, Ed25519, same key as the desktop
update): one artifact for macOS and Linux. `pnpm pack:core` builds the same tarball into `release/`.

Install as the account the core will serve (not root; the installer calls `sudo` itself):

```bash
tar xzf bean-core-<ver>.tar.gz
./bean-core-<ver>/install.sh            # --tz America/Toronto to override the detected time zone
```

It checks Node (missing or older than 24: it prints how to install it and changes nothing), then:

- copies the release to `~/.local/share/bean-core/versions/<ver>/` and points `current` at it
  (the version it replaces becomes `previous`);
- writes `/usr/local/bin/bean-core` (sudo), a wrapper with absolute paths, because a
  non-interactive SSH session's `PATH` is minimal: the shell runs this wrapper by its full path;
- writes `~/.bean/config.json` as `{ "openaiApiKey": "" }` (0600) if there is none, so the
  service boots; paste the key in the shell's Settings;
- installs and starts the service with the system time zone as `TZ`:
  - **macOS:** LaunchAgent `~/Library/LaunchAgents/dev.bean.core.plist` (`RunAtLoad`,
    `KeepAlive`), log `~/Library/Logs/bean-core.log`. A LaunchAgent starts at login, so to keep
    Bean running across a reboot with nobody at the screen, turn on automatic login for that
    account. Install from a logged-in session (a LaunchAgent needs the GUI session).
  - **Linux:** `/etc/systemd/system/bean-core.service` (sudo; `User=` you, `Restart=always`),
    enabled and started. Log: `journalctl -u bean-core -f`.
- waits for the boot line (`bean-core on: …`) and prints it, or the first error, then
  `Add this core in Bean: <user>@<host>`.

Day to day:

```bash
bean-core update                 # latest signed release; lists running work and asks before stopping it
bean-core update --yes           # same, stops running work without asking
./bean-core-<newer>/install.sh   # upgrade from a tarball: installs that version, flips current/previous, restarts
bean-core rollback               # swap current and previous, restart (a version without group pauses runs paused groups)
bean-core --version              # prints `bean-core <ver> contract <n>` (or `<min>..<max>`); reads nothing
bean-core audit --since 24h      # who ran what from Discord/Teams (see Run audit log)
./bean-core-<ver>/install.sh --uninstall   # or ~/.local/share/bean-core/current/install.sh --uninstall
```

`bean-core update` asks the running core to update itself: it downloads the latest release's
`bean-core-<ver>.tar.gz`, verifies its signature, unpacks it beside the others and runs its
`--version`. Only then does it stop accepting new work and check what is running. Busy (a
delegate, sprout run, chat turn, open agent session, or a bot's run) → it lists the work and
changes nothing unless you confirm (or passed `--yes`). Otherwise it flips the links and exits;
launchd / systemd start the new version. With no core running, the command updates the links
itself and restarts the service. If the core on this machine only stands by for another Bean (the desktop app on the same
`~/.bean`, say), the command names it and changes nothing: quit that one first.

Rolling back (or a release note for a downgrade): a core from before sprout signals skips sprouts that
start after another one (`"triggered": true`) when it loads them, and ignores `requires`, so held
sprouts run regardless. Their files are kept and work again after the next update.

`--uninstall` stops and removes the service, the wrapper and every installed version. It keeps
`~/.bean` (config, memories, notes, sprouts) and the macOS log; delete them yourself.

If `node` comes from nvm, the installer warns: the service runs that exact binary and breaks when
that Node version is removed. Re-run the installer after switching Node. Do not run the desktop
app's local core on the same `~/.bean`: it stands by while `bean-core` holds the lease.

Restart by hand: `launchctl kickstart -k gui/$(id -u)/dev.bean.core` (macOS) or
`sudo systemctl restart bean-core` (Linux).

## Container

The recipe is the repo-root `Dockerfile`.

- Builds `@bean/core`, `@bean/host` and both bot servers. The Electron app is not in the image.
- Runs `bean-core` as the non-root `node` user, under `tini` as PID 1.
- Sets `HOME=/data`, which is the volume. `~/.bean`, the CLI logins and their MCP config all
  live there.
- Installs the `claude` and `codex` CLIs.
- Exposes port 3978 for the Teams bot. Discord needs no inbound port.
- Mounts no Docker socket and no personal directories. Keep it that way.

```bash
docker build -t bean-household .
docker volume create bean-household
docker run -d --name bean --restart unless-stopped \
  -v bean-household:/data \
  -e TZ=America/Toronto \
  -e CLAUDE_CODE_OAUTH_TOKEN \
  bean-household
docker logs -f bean
```

Run one container per volume. The image puts `bean-core` on `/usr/local/bin` for remote attach.

## Run audit log

`bean.db`'s `run_audit` table keeps one row per Discord/Teams delegate run attempt and per chatops
live session: who asked, confirmed (or, for a cardless continuation, whose grant it ran under) and
cancelled, the trigger, project, skill, CLI, model, the instruction, the session id and the outcome
(`running`, `done`, `failed`, `cancelled`, `refused`, `interrupted`). It never holds prompts, skill
bodies, memories, CLI output or error text. A row left `running` by a crash becomes `interrupted`
at the next boot.

The image has no `sqlite3`, so `bean-core` reads it for you. Read-only, needs no `TZ` or config,
and prints `No chatops runs recorded.` when there is nothing (or no `bean.db`) yet:

```bash
bean-core audit                                   # newest 50
bean-core audit --since 7d --limit 200            # --since takes m, h, d or w
bean-core audit --project my-repo --actor 1234567890   # project path substring; a platform user id in any role
docker exec bean bean-core audit --since 24h      # the container
```

Names, channel names and instructions are user text: control characters, newlines and escape
sequences print as `\n`, `\x1b` and so on. With `sqlite3` on hand, the same read, opened read-only:

```bash
sqlite3 -readonly ~/.bean/bean.db \
  "SELECT started_at, outcome, trigger, surface, asked_by_id, confirmed_by_id, authority_id, cancelled_by_id, project_path, cli, instruction
   FROM run_audit WHERE started_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 day') ORDER BY started_at DESC LIMIT 50;"
```

## Teams ingress

Discord needs no inbound port. Teams does: Microsoft's Bot Service must reach the bot's messaging
endpoint (port 3978 by default, `port` in `teams.json`), at `https://<public-host>/api/messages` set
as the Azure Bot messaging endpoint.

- **Native:** set the `"devtunnel"` key in `teams.json` and the bot runs `devtunnel host` for you
  (setup in `packages/teams/README.md`), or put your own HTTPS reverse proxy in front of 3978.
- **Container:** the image does not include `devtunnel`, so the `"devtunnel"` key does not work
  inside it. Either publish the port (`-p 3978:3978`) behind your own HTTPS reverse proxy, or run
  `devtunnel host -p 3978` on the Docker host and use its URL plus `/api/messages`.

## Attach a desktop shell (SSH only)

`bean-core` listens on a unix socket, `~/.bean/core.sock` (0600, inside the 0700 data directory).
It opens no TCP port. A desktop app on another machine reaches it through SSH, which pipes stdio
to that socket:

```bash
ssh <user@host> /usr/local/bin/bean-core attach          # native (the installer's wrapper)
ssh <user@host> docker exec -i bean bean-core attach     # container named bean
```

A key can be held to attaching, as one named device: see [Pair one device's key](#pair-one-devices-key).

**On the core's machine:**

1. `bean-core` is running (service or container) as the user you'll SSH in as — the socket lives
   in that user's `~/.bean`.
2. SSH is on. macOS: System Settings → General → Sharing → Remote Login. Linux: `sshd`.
3. Native: the `bean-core` wrapper the installer writes ([Native service](#native-service-a-core-used-for-coding)).
   Container: the SSH user can run `docker` (in the `docker` group).

**On the shell's machine — SSH keys only** (Bean never asks for or stores a password):

- **macOS:** `ssh-keygen -t ed25519` (skip if `~/.ssh/id_ed25519` exists), then
  `ssh-copy-id <user@host>`. It accepts the host key and installs your key.
- **Windows:** the built-in OpenSSH client (Settings → System → Optional features → OpenSSH
  Client). In PowerShell, `ssh-keygen -t ed25519`, then
  `type $env:USERPROFILE\.ssh\id_ed25519.pub | ssh <user@host> "mkdir -p ~/.ssh && cat >> ~/.ssh/authorized_keys"`.
- Check: `ssh <user@host> /usr/local/bin/bean-core --version` prints the version with no password
  prompt (by full path: on macOS a non-interactive SSH command's `PATH` has no `/usr/local/bin`). Bean runs
  SSH with `BatchMode=yes` and `StrictHostKeyChecking=yes`, so an unknown host key or a missing
  key fails instead of prompting.

**In Bean:** open the **Cores** panel (tray → Core → Add Core…, or the avatar when no core is
attached), enter `user@host` and, for Docker, the container name, then **Add core** and **Use**.
Bean restarts attached to it. If the first attach fails, the panel shows SSH's error and the
one-time setup line above for this OS. The Windows app has no local core, so it always attaches.

### Several devices at once

Up to 10 devices can be attached at a time, in the same chats too, next to the Mac app's own windows when it is the core.
Nobody is thrown off: one more is told "10 devices are already connected." The same install connecting again takes its own
place. Only the core that holds the scheduler lease has the socket. A `bean-core` standing by on the same `~/.bean` has none, so
`attach` there says `no bean-core is listening on … (it may be standing by for another Bean)`; it opens the socket when it
takes over, and one that loses the lease drops every device. A dropped connection keeps
live sessions running for 30 minutes and replays their output on reconnect; delegates run to their end
(an off-the-record chat's stop after the 30 minutes too).

The socket refuses everything outside an allowlist: everything the core does — chats and their
history, agent sessions, delegates, Sprouts, Skills, Persona and memories, Notes (images included),
Dashboard, Settings with the API key write-only — but nothing that needs the core machine's desktop.
Path opens, terminals, Mac control and the Terminal.app hand-off are never reachable remotely, so the
shell hides them. An older core runs fewer of these; the shell says "needs a newer core" for the rest. If the socket
can't be opened, `bean-core` logs `bean-core: remote attach is off — …` and keeps running without one.

### Pair one device's key

An iPhone or iPad has to be paired; for a computer it is optional. Put the device's public key in `~/.ssh/authorized_keys` of
the user `bean-core` runs as, on one line, with a fresh UUID (`uuidgen`) per key and `mac`, `windows`, `ios` or `ipad`:

```
restrict,command="/usr/local/bin/bean-core attach --key-id <uuid> --device ios" ssh-ed25519 AAAA…
```

For the container, the command is `docker exec -i bean bean-core attach --key-id <uuid> --device ios`.

- `restrict` and the forced command leave the key nothing but the attach: no shell, no terminal, no forwarding, whatever the
  device asks for. (`bean-core --version` works too, except through `docker exec`, which doesn't pass on what was asked.)
- The UUID is who the device is to Bean. Never use one twice, and keep it if you only replace the key.
- Only a key with `ios` or `ipad` can register for notifications.

### Notifications on an iPhone or iPad

`bean-core` sends them straight to Apple, signed with your own key. Without one, phones can register but nothing is sent.

1. In your Apple Developer account, make a key for the Apple Push Notifications service and download its `.p8` file.
2. Write `~/.bean/apns.json`, readable by you only (`chmod 600`; anything looser is refused):
   `{ "teamId": "<10 characters>", "keyId": "<10 characters>", "topic": "<the app's bundle id>", "key": "<the .p8 file's text, line breaks as \n>" }`.
   No restart is needed.
3. Open the app on the phone and allow notifications: it registers each time it connects. `~/.bean/phones.json` is Bean's own
   list of them, at most 10.

If the app says that notifications from this core are off, the core still has the phone from an earlier setup. Take the old entry, whose
`shellId` is `key:<uuid>` with a UUID that the phone's line in `authorized_keys` doesn't have, out of `~/.bean/phones.json` (keep the file at 0600; no restart needed). The phone registers again the next time it connects.

Only apps installed from Xcode get them (Apple's sandbox), not ones from TestFlight or the App Store.

### Shut a device out

A headless core has no switch for this. For a lost phone, do all three, on the core's machine:

1. Delete its line from `~/.ssh/authorized_keys`: it can't connect again.
2. End the connection it may still have: restart `bean-core` ([Native service](#native-service-a-core-used-for-coding), or
   `docker restart bean`). That stops running work too.
3. Delete its entry, the one whose `shellId` is `key:<uuid>` with the UUID from that line, from `~/.bean/phones.json`: until then it
   still gets notifications. Keep the file at 0600; it is read again for each one, so no restart is needed. With no other phone in it,
   delete the file.

Deleting `~/.bean/apns.json` stops notifications to every phone.

## Owner checklist

In the container, write files into the volume with `docker exec -it bean sh` (or a throwaway
container on the same volume before first start); `~/.bean` is `/data/.bean` there. Natively,
`~/.bean` is the service user's.

1. **`TZ` (required).** Cron sprouts and reminders run in local time. Without `TZ`, `bean-core`
   exits at boot:
   `bean-core: needs TZ set (e.g. TZ=America/Toronto) — cron sprouts and reminders fire in local time.`

2. **`~/.bean/config.json`** with the OpenAI API key:
   `{ "openaiApiKey": "sk-..." }` (`model` defaults to `gpt-4o-mini`). This file is the only one
   `bean-core` requires. Bean's own chat always uses this key. The Claude/Codex subscription login
   covers delegates only. Boot error when it is missing:
   `bean-core: no config — create …/.bean/config.json with { "openaiApiKey": "sk-..." }.`

3. **Bots (optional).** Each bot starts only when its file exists (and, after the first boot, it
   isn't stopped in `chatops-enabled.json`; a bot added later is started from Settings). Files are read at startup only:
   **restart `bean-core` after changing one** (`docker restart bean`).
   - `~/.bean/discord.json`: bot token, owner, and members.
     `{ "botToken": "...", "ownerId": "<your id>", "ownerName": "<your name>", "memberIds": ["<id>", "<id>"] }`.
     Bot setup (intents, invite scopes) is in `packages/discord/README.md`.
   - `~/.bean/teams.json`: see `packages/teams/README.md`, and set `ownerId` so notices reach
     your 1:1 chat. DM the bot once first; until then Teams has no conversation to post to.
   A bot that fails to start is logged (`bean-core: discord stopped — …`) and retried twice.

4. **Notices.** Desktop notifications on a Mac (reminders, a failing watch,
   sprouts missed while `bean-core` was down or cut off when it stopped) arrive as DMs to the owner of the first configured
   bot, or as log lines with no bot. Missed sprouts do not catch up; they resume at their next slot. A run
   that was cut off is marked failed and isn't run again.

5. **Shared delegate login.** Use a separate, dedicated subscription account, never your
   personal login.
   - Claude: on any machine, run `claude setup-token` while logged in as that dedicated account.
     Pass the token as the `CLAUDE_CODE_OAUTH_TOKEN` secret (`-e` from your shell, or a
     compose/orchestrator secret). Never write it into an image or a committed file.
   - Codex: `docker exec -it bean sh -c 'mkdir -p "$CODEX_HOME" && codex login --device-auth'`. The login lands in
     `CODEX_HOME=/data/.codex`, on the volume, so it survives restarts.
   - Check: the boot line reports each CLI's auth, for example
     `bean-core on: TZ=America/Toronto, data /data/.bean, clis: claude, codex (auth claude=yes codex=no), 0 sprout(s) (0 enabled), bots: discord, scheduler on`.

6. **Shared-only MCPs.** Add only MCP servers meant for everyone who uses this Bean, in the container's
   CLI config (on the volume):
   - Claude: `docker exec -it bean claude mcp add --scope user <name> -- <command>` (writes
     `/data/.claude.json`).
   - Codex: `[mcp_servers.<name>]` tables in `/data/.codex/config.toml`.

7. **Back up `bean.db`.** It holds memories, notes, chat history and run logs. It is in WAL
   mode, so do not copy the file alone while `bean-core` runs. Take a consistent snapshot instead:

   ```bash
   docker exec bean node -e 'new (require("node:sqlite").DatabaseSync)("/data/.bean/bean.db").exec("VACUUM INTO \x27/data/bean-backup.db\x27")'
   docker cp bean:/data/bean-backup.db ./bean-backup-$(date +%F).db
   docker exec bean rm /data/bean-backup.db
   ```

   Back up `/data/.bean/routines/` and the config files too, or snapshot the whole volume.

8. **Member onboarding.**
   1. The new member DMs the bot `whoami`. Bean replies with their Discord id, even before they
      are added.
   2. Add that id to `memberIds` in `discord.json`.
   3. Restart the container.

   Members get memory, todos and reminders, DMs included. Each member has a daily turn
   cap (200); over the cap, Bean refuses the turn. Members get no notes, delegates, live
   sessions, skills or Mac control (notes are owner-only).

## Accepted risk

Delegates run with permissions skipped, so a delegate can read anything on the volume:
`config.json` (the OpenAI key), `discord.json` (the bot token), `bean.db` (every member's private
memories) and the CLI logins. Bean passes only an allowlisted environment to spawned CLIs, but
the files are still readable. This is why members never get delegates, live sessions or
skills. A channel admin (`add-admin`) can run delegates and skills, so on this install grant
admin to no one: keep delegates owner-only. It is also why the delegate login is a separate, dedicated account and the container mounts
nothing personal.

## Lifecycle

- `docker stop` / `systemctl stop` / `launchctl bootout` send SIGTERM. `bean-core` stops the
  scheduler, stops the bots (each marks its in-flight runs interrupted), kills running delegates
  and command steps, releases the lease, and exits.
- If another Bean takes the lease over (this one stalled past its heartbeat), `bean-core` exits
  with code 1. The service manager restarts it, and it stands by.
- On boot, run records left in `~/.bean/runs/` by dead processes are cleared.
