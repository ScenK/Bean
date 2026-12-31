# A chat-window reload must release its chats in main

Cmd+R reloads the chat page but keeps its webContents (same client id), and a page unload runs no
Preact unmount, so the old page's `chatRelease` never arrives. Main (`app/src/main.ts`) therefore
releases the client's chats on the chat window's `did-navigate`, as `closed` does — otherwise the
old mount keeps its thread pin (two mounts of this computer still refuse each other; a remote one shares, #1972) and the new page's Home restore fails "that chat is already open".

- Hook `did-navigate` (a committed navigation), **not** `did-start-navigation`: a clicked http(s)
  link starts a navigation that `will-navigate` then cancels, and releasing there would orphan every
  chat on a page that stays up ("unknown chat session").
- Release never stops a saved chat's work (#1951); it ends an off-the-record chat's with its last window.
- e2e: `home-arrival.e2e.ts` "home: reopens after the chat window reloads".
- A reload keeps the room of a chat with a pinned document though nothing else holds it (`reloadMount`): the file is nowhere else. The window's end lets it go.
- A core-owned chat (#1890) is the exception: `chat.reloadClient` takes only its view, and the new page asks for the same mount
  ([project-chat-rooms](project-chat-rooms.md)).
