# safety: verification evidence stays local, keyed by an opaque Evidence-ID

`core/src/evidence.ts` (#1389) is the only code that touches `~/.bean/evidence/`.

- Screenshots/recordings live in `~/.bean/evidence/<id>/` (dir 0700, files 0600 via temp + rename).
  Trackers, chat digests and defect bodies carry only `Evidence-ID: <id>` — never a path or media.
- Every id from a ticket, todo or model goes through `resolveEvidence` (charset
  `^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$`, no `..`, real non-symlink dir inside the store; a symlinked
  store root is refused). Reads use `O_NOFOLLOW` + regular-file checks; don't add a `readFile` that
  follows symlinks.
- `manifest.json` is factual only (`file`, `sha256`, `acs`, strict ISO-UTC `capturedAt` — unknown
  keys rejected): the verifier judges the media, not a tester's narrative. Media must carry a real
  PNG/MP4 signature — an empty or renamed file is never evidence.
- The verdict is deterministic code, not a model: exactly one 4-field line per AC; PASS/FAIL must
  cite a manifest file captured for that AC with an unchanged hash; anything else → that AC is
  `inconclusive`, and **any** inconclusive AC makes the run `inconclusive` (incomplete output never
  triggers an automatic repair, even beside a valid FAIL). The report shows only `verdict.media`
  (files that validated).
- Loopback cap: `.epics/<project>-<epic>.json`, one round per distinct fingerprint (a retry resumes
  an unfinished round; a completed one is terminal and takes no new defects), never reset by new
  SHAs. Every ledger write and pruning share one lock (`.epics/store.lock`, via `withFileLock`), so a
  pin can't land between prune's pin read and its delete; prune renames doomed dirs to `.trash-*`
  under the lock and deletes after. Retention never deletes an open-defect pin and refuses to prune
  at all when a ledger is unreadable.
