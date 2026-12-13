# safety: verification evidence stays local, keyed by an opaque Evidence-ID

`core/src/evidence.ts` (#1389) is the only code that touches `~/.bean/evidence/`.

- Screenshots/recordings live in `~/.bean/evidence/<id>/` (dir 0700, files 0600 via temp + rename).
  Trackers, chat digests and defect bodies carry only `Evidence-ID: <id>` — never a path or media.
- Every id from a ticket, todo or model goes through `resolveEvidence` (charset
  `^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$`, no `..`, real non-symlink dir inside the store). Reads use
  `O_NOFOLLOW` + regular-file checks; don't add a `readFile` that follows symlinks.
- `manifest.json` is factual only (`file`, `sha256`, `acs`, `capturedAt` — unknown keys rejected):
  the verifier judges the media, not a tester's narrative.
- The verdict is deterministic code, not a model: one strict line per AC, PASS/FAIL must cite a
  manifest file captured for that AC with an unchanged hash, anything else → `inconclusive`.
- Loopback cap: `.epics/<project>-<epic>.json`, one round per distinct fingerprint (a retry resumes
  it), never reset by new SHAs; writes go through `withFileLock` (shared with reminders).
  Retention never deletes an Evidence-ID pinned by an open defect, and refuses to prune at all
  when a ledger is unreadable.
