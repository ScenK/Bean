# Desktop chat Translate: renderer-only, never in the item

Translate on a chat bubble (#1321/#1323) is transient renderer state (`useTranslations()` in
`components/chat/translate.ts`), keyed by item id (ChatPanel) or by `syncedRowKeys()` (SyncedChat —
row indices shift on `/new` and compaction). Never put a translation on `ChatItem`: anything there
rides `normalizeForSave` into `desktop_chats` and `chatTurns` into the model's history.

- A per-key request token drops a hidden (or retried) call's late answer — no AbortController, the
  host call is stateless and capped at 4 in flight.
- Failures show fixed copy from `translateError()`, never the raw provider/IPC message.
- Layout: a Bean-side bubble and its `.bean-translation` sit in `.bean-chat-stack` inside the row; a
  user bubble's card is its **next sibling** in the transcript (no wrapper), because e2e selectors
  like `.bean-chat-divider + .bean-bubble--user` depend on user bubbles being direct children. The
  card never carries a `bean-bubble*` class.
- Copy (#1847) sits beside it and takes the same text (`messageText()`: none for a bare image/document
  send, its history markers included). A code block's Copy is `Markdown`'s chat-only `copyCode`: added to
  the DOM after sanitizing, never to the HTML string, only on plain-text blocks shaped like marked's own
  fences (raw HTML can hide text in a `<pre>` that Copy would put on the clipboard), and undone when the prop goes off.
