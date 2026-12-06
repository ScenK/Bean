# Bot fire-and-forget sends must `.catch`

The Teams/Discord bot servers have no `unhandledRejection` handler, so any un-awaited send
that rejects kills the process — and a restart wipes every in-memory proposal store, so
already-posted cards answer "That proposal expired".

- Never `void somePromise()` a send/update in a bot or `chatops/` callback. Use
  `.catch(() => {})` (typing pings) or `.catch(logRunEffectError)` (anything worth logging).
- Teams (Teams SDK since #1271): every send goes through `proactiveEffects` on the ref's own
  `serviceUrl`, never `ctx.send` — so nothing depends on a live turn context, but a rejected
  un-awaited send still kills the process. (botbuilder used to throw `Cannot perform 'set' on a
  proxy that has been revoked` for a send in flight when the turn ended.)
