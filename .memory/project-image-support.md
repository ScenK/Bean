# Image support (recognition + generation)

- **Recognition is latest-turn-only.** `ConverseInput.latestUserImages` attaches images to
  the current user turn; `ChatTurn`/history stays text with a `[image attached]` placeholder
  (all surfaces do this). Deliberate ceiling: multi-turn follow-ups about the same image lose
  the pixels — widen `ChatTurn` only if that ever matters. Never store base64 in bean.db — note images (#182) are
  raw BLOBs in their own `note_images` table, referenced by id, so prompt/search/history rows stay small.
  The host re-checks renderer-sent images (`checkImageAttachments`: list, ≤4, png/jpeg/webp, ≤10 MB by base64
  length) in the desktop chat handler (host `chat.ts`) and `stageImages` — the renderer's `imageFileGuard` is UX only (#733).
- **Generation is a per-request tool.** `makeGenerateImageTool()` (core `image-gen.ts`) must
  be built fresh per converse() call — its `paths` array collects that one turn's generated
  files (a shared instance leaks paths across requests). `converse()` never sets
  `ConverseResult.generatedImages`; surface handlers do (desktop fills `dataUrl`; bots use
  `BotEffects.sendFile` instead — Discord native upload). **Teams deliberately has no
  `sendFile`**: inline base64 exceeds Teams activity size limits, and hosting the file
  (public route + capability tokens + rate limiting — tried, then removed as overkill) isn't
  worth it; core's fallback posts the saved file's path and the user opens it locally.
  Live-session-captured channels (#629) download images only for a sender who may steer
  (`canSteer` and not a member — Discord reuses `canTranscribe`, Teams mirrors it); core's
  `steerLive` stages them under `<tmpdir>/bean-live-images/<conv hash>/` and sends
  `[Image #N]: /abs/path` lines (N counts per session on the registry entry); history gets
  `[image attached]`, never a path. Discord replies naming any attachment the agent didn't get.
- **Ingest limits**: vision accepts only png/jpeg/webp (GIF excluded — animated GIFs are
  rejected by the API and detecting animation isn't worth it) — every surface filters on
  core's `SUPPORTED_IMAGE_MIMES` and caps at `MAX_IMAGES_PER_MESSAGE` (4) — the renderer
  keeps copies in `chat-types.ts` (it can't import core values). A bare `image/*` check lets
  HEIC/SVG through and fails the turn at the API.
- **Model comes from config.** `~/.bean/config.json` `imageModel`, default `gpt-image-2`,
  no Settings UI — `saveConfig` must keep preserving it.
- **Slow-gen feedback**: the tool's `onStart` drives the desktop 🎨 working bubble
  (`IPC.chatImageProgress`) and the bots' "🎨 Working on your image…" post.
- **Teams attachment downloads need the bot's bearer token** — inline-image `contentUrl`s sit
  on the SMBA endpoint and 401 on a plain fetch. `images.ts` `downloadImages()` reads them via the
  SDK's `ctx.files.list({ attachmentStyle: "inlineImage" })` (token only to https URLs under the
  activity's JWT-checked service URL, no https→http redirects, token dropped cross-host) and
  `file.stream()` under its own 10 MB cap + timeout — never the unbounded `download()`, never a
  hand-rolled fetch with the token (#1271). Typed from magic bytes.
- **Teams paperclip uploads (#1274) are 1:1-DM-only**: the `application/vnd.microsoft.teams.file.download.info` attachment
  (SDK `FILE_DOWNLOAD_INFO_CONTENT_TYPE` — not bare `file.download.info`) carries a
  pre-authorized `downloadUrl` (a bearer secret — never log/persist it). `downloadUploadedImages()`
  fetches it via core `safeFetch({ httpsOnly, binary })` with **no** token, only when `direct`
  (a `/` pick in a shared chat isn't). Shared chats/channels would need Graph — not built. No image
  through → `UPLOAD_FALLBACK_NOTICE`. Dormant until the tenant gets the `1.3.0` manifest
  (`supportsFiles: true`).
- **Agent mode (#628): images are `[Image #N]` labels, never bytes.** The CLIs read an image from
  an absolute path in the prompt. Every paste and drop (a Finder one too) goes as bytes, one per `roomStageImage`, and core
  `stageImages()` writes it to `os.tmpdir()/bean-images-*/<chatId>` (0700, files 0600). The window's label map
  (`staged-images.ts`, chat-scoped, never cleared) holds an opaque id per `[Image #N]`, never a path. A send names the images
  its own words hold as `staged: [{ id, label, agent? }]` (never a quote's or a skill body's; an added note's own labels are made plain first, `plainImageLabels`) and the core (`room-images.ts` `expand`) adds the
  `[Image #N]: /path` lines to the agent's text only — the ChatItem, `typed` and the run-log label stay label-only, so no
  path reaches `bean.db`. An id the core doesn't have (it restarted) refuses the send by name, never goes out as plain text. A
  Bean-bound send holding mapped labels is refused inline; Bean-mode image turns hand over as
  `[image attached — not handed over]`. Previews (#951): a label map entry may carry the image's data URL
  (`preview`). The
  composer chips and sent-bubble thumbnails derive from the labels in the text, in the Bean-mode
  markup — renderer memory only, never on `ChatItem.images` (that drives `[image attached]`), so a
  restored chat shows bare labels.
- **Staged files live as long as the chat's room (#1942), not its window.** They go when the room closes, the chat goes off the record or
  the host quits, never in `leaveView`. A chat with no room yet has a *cold reservation*: its id is held by the one window that staged there,
  passes to the room that window's first message makes, comes back if that message is refused (`unmade`), and goes with the window.
  A page reload keeps both (`holdsDraft`, `room.staged`); the draft's text and ids wait in sessionStorage. A cold chat that goes off the record sends
  `{ do: "invalidate", stickyPrivate: true }`: dropped at once and never staged for again (a room says it itself, `goPrivate`). Numbers and
  the per-chat budget are taken before the write; after it everything is checked again and a late file is deleted. Dropping replaces the `Stage` object, which is how a
  running write knows. A draft that moves to another chat stages its images again there from the previews: an id is only good in its own chat.
  A staging chat id must be lowercase: it names a folder, and macOS takes both spellings for one.
  `chatStageImage` is unused and goes with #1952.
- **PDFs (#731, desktop Bean mode only) are pinned per chat, not per turn.** Drop/paste/avatar drop
  (`DroppedImage` carries PDFs too) → composer chip; `ChatSession`'s `pdfRef` holds the bytes and
  every Bean turn sends `documents` (one still staged skips outcome turns: they draw no chip) (core re-sends them as one framed message before history). Bytes
  never touch a `ChatItem`: the attaching user item has `pdf: { name, size }`, saved as
  `[PDF attached: name]`; a restored chat gets one "drop it again" row (`restoredPdf` dedupes). The host
  (`chat.ts`) runs `checkDocuments` before `converse()`; a thrown check or a `result.error` on a PDF turn
  unpins it so one bad file can't sink every later turn.
- **Text files (#1628: `.txt`/`.md`/`.csv`, by extension — the reported type is often blank) share the PDF pin**
  (`pdfRef`, `ChatItem.pdf`, `documents`; one document per chat). `@bean/core/text-document` is node-free and
  holds the 1 MB / UTF-8 / no-NUL check for both sides: the renderer on drop, the host every turn
  (`checkDocuments`). The model gets the text whole, `quoteFence`d, as a text part. Saved as `[File attached: name]`
  (`documentMarker`). A remote core announces it as `Handshake.textDocuments`; without it a text drop says to
  update the core. The attached document is the room's (`roomDocument`, #1923; a new chat's goes just before its first message) and rides on every message sent from then on,
  as each was admitted: one queued earlier and outcome turns never take it. It is in memory only: a restarted core says it was unpinned. A folder also reports a blank type, so `hasFolder` keeps `notes.md/` on the path route.
- **A sprout report (#1715) is a `DroppedImage` with `name` and an empty `path`**: no file on disk, so the name is
  never typed or handed to an agent (an unused agent chat goes back to Bean). `pdfAskAgain` recognises it by its
  name form (`<sprout> report <date> <time>.md`, `report-file.ts`) and points back to the sprout's History — nothing extra is
  saved, so changing the form breaks that message for older chats.
- **Agent-mode PDFs (#732) are path-only text** — no staging, no Bean call. A Finder drop inserts the
  path; a paste/browser drag (no path) gets `DOC_NO_PATH`. A *pending* (unsent) pin carried into an
  agent (`takePendingPdf`) leaves Bean: `/claude <ask>` prefixes its path, a mode switch refills the
  composer with it. A *sent* pin stays for Bean; the handoff marks the turn
  `[PDF attached: name — not handed over]`.
- **Agent-generated images (#1405 epic, desktop live sessions #1407).** The core sends paths only
  (`TurnSummary.images` → the `turn` push's `images`); the reply stores them as `agentImages` at once
  and `loadAgentImages` (`chat/agent-images.ts`) fills `images` one at a time via `chatPreviewFile`
  (works over remote attach). A path with no decoded thumbnail shows as a `[name](file:///…)` link,
  rendered outside the reply's Markdown. Saved threads keep the paths twice: `agentImages` and the
  link lines appended to `text`/`display` after the caps (older shells and thread search read those).
  The helpers live node-free in `@bean/core/agent-image-links`. Only readers of the *serialized*
  thread strip, and exactly one suffix the paths produce (`withoutImageLinks`/`savedReplyText`, never
  a regex — it ate agents' own links): `restoreItems` (before normalizing, and again after, so in
  memory the text is the agent's own for `chatTurns`/`handoffItems`/`keyedTurns`), host
  `chat.homeTurns` and core `main-cutover` (both read saved Home JSON before the main-log cutover). A
  new reader of saved desktop reply text that feeds a model must call `savedReplyText` too. No data URLs, no `[image attached]` for them. Paths are percent-encoded per segment
  (`imageFileUrl`) — a raw `#` would be cut as a fragment.
  Delegate cards (#1408): `done`/`failed` `DelegateEvent`s carry `images` (paths); the card item stores
  `agentImages` and loads through the same loader (skipped for a replayed `done` of a settled card);
  `ImageRow` (thumbnails + link fallback) is shared by replies and cards. A saved card keeps only
  `agentImages` (`images` dropped) — no links appended to its `result`, nothing model-facing reads them.
  Chatops (#1409): one `deliverImage()` (chatops `live-render.ts`) for Bean's own and agent images —
  `sendFile` (Discord) else the `(image saved to <path> …)` line (Teams). Live turns: `summary.images`
  hang on that turn's seal (`turnImages`, rebased with the seals) and go out in `flush` (live-render.ts) right
  after its sealed text, taken out of state first so a failed upload (logged) is never retried. Runs:
  `RunEvents.onDone`/`onError` carry `images` (trailing arg only when present); they ride into
  `outcomeTurn` and go out after its one final post (`postResultThenImages`). An automatic follow-up
  posts nothing, so the images carry into it (`continued.images`) and leave with the chain's settled
  message (or after "Run cancelled.").
