# Clicked local paths (chat, sprout reports): main decides, packages reveal-only

Desktop chat Cmd+click (#779): `renderer/components/chat/chat-links.ts` finds the URL/path token
under the pointer at click time (no Markdown rewriting; inline `<code>` = its whole text); URLs go
to `terminalOpenLink`, paths to `chatOpenPath`. The printed text is untrusted model/CLI output, so:

- **All validation is in main/host** (`host/src/chat-file-preview.ts` `parseChatFileRef`, wrapped by `app/src/chat-open-path.ts`):
  sender must own the mount, length cap, no control chars, local `file:///` / `file://localhost/` only (non-local `file://host/...`
  and all other URI schemes refused), `~/` only, `:line[:col]`, `:start-end` and `#Lstart[-Lend]` parsed/stripped, missing = no-op.
  The renderer never supplies a working directory — a relative path resolves only against
  the host's `liveProjectOf(mount)` (`host/src/live-tasks.ts` `projectOf`) (kept past the session, cleared on release;
  the chat's sessions share one pinned project, so it's the last one used, #1451).
- **Sprout reports (#1771):** a click on a local `file:///` link in a digest or on a work's page goes to `reportOpenPath`: the same
  validation and dispatch, only from the Sprouts and Dashboard windows (`isReportClient`), no project (relative = refused). Bound to `pathOpen`, never in `REMOTE_OPS`; on a
  remote core the panel says the file is on the other machine and sends nothing.
- **In-chat preview (`chatPreviewFile`, core channel + `REMOTE_OPS`):** plain click on a local `file:///` `<a href>`
  opens `FilePreview` (native `<dialog>`); Cmd+click still routes to `chatOpenPath`. The host refuses Bean's secret
  config files (`config.json`, `discord.json`, `teams.json`, checked after `realpath`), caps text reads at 512 KB and
  raster images (`png`/`jpeg`/`webp`) at 8 MB, and never auto-executes anything.
- **A directory with an extension is only revealed** (`.app`, `.xcodeproj`): a click never launches a bundle.
  Dispatch runs on the `realpath`, so an extensionless symlink to a bundle is revealed too.
- **Editor guard:** files open via `execFile("/usr/bin/open", ["-a", editorApp, abs])`; if `editorApp`
  is unset, Terminal/iTerm or the configured `terminalApp`, the file is revealed instead
  (`open -a Terminal x.sh` would run it). A failed launch reveals.
- **Default app only for `.html`, `.mp4`, `.mov`, `.webm`** (`DEFAULT_APP_EXTS`; regular files, by the realpath's extension).
  The owner's decision (#1771, 2026-12-27), knowing a linked page can run its scripts in the browser. Every other type
  never reaches its default app — don't widen the list. The preview's Open in Editor passes `inEditor` to skip it.
- A non-http(s) `<a href>` anywhere never navigates (`Markdown.tsx` prevents default and `main.ts`'s `will-navigate`
  blocks any URL other than `contents.getURL()`); in chat/preview, plain click on local `file:///` previews via
  `chatPreviewFile`, Cmd+click routes to `chatOpenPath`.
- **Desktop CLIs are asked for `file:///` links** (#1224): `withCliRules(…, { fileLinks: true })`
  (`FILE_LINKS_INSTRUCTION`) is set only by the host's desktop `live-tasks.ts` and `delegate-tasks.ts`;
  chatops and routines leave it off — a phone can't open the host's `file://` URL.
