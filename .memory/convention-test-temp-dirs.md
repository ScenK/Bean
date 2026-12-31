# Test temp folders go in one folder per run

Every package's `vitest.config.ts` has `globalSetup: ["../../scripts/vitest-temp.mjs"]`: it points
`TMPDIR` at one `bt-<pid>-*` folder and removes it when the run ends. Before it, tests that called `mkdtempSync`
and never cleaned up left about 460 GB (1.35 million folders) in the macOS temp dir by 2026-12-30.

- A new package with tests needs the same line. Per-test `rmSync` is not needed for disk space.
- Always build paths from `tmpdir()`, never a literal `/tmp`: a literal escapes the cleanup.
- Keep the `bt-` name short: macOS caps a unix socket path at 104 bytes and tests bind sockets under it.
- A killed run (Turbo kills the other packages when one fails) skips its teardown; the next run removes every
  `bt-<pid>-*` folder whose process is gone.
- The script is in `turbo.json` `globalDependencies` because it sits outside every package. Playwright does
  not use it: the e2e fixtures remove their own folders.
