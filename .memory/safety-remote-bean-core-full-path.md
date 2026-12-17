# Remote shell calls bean-core by full path

The shell runs `ssh <host> /usr/local/bin/bean-core <sub>` (`core-store.ts` `REMOTE_BEAN_CORE`), and
`coreCli` shows the same path in the update/rollback commands. Don't shorten it back to a bare
`bean-core`: on macOS, sshd gives a non-interactive command `PATH=/usr/bin:/bin:/usr/sbin:/sbin` (no
`/usr/local/bin`, and zsh reads no profile for it), so attach and `--version` fail with
`command not found` on a Mac core, even though the installer wrote the wrapper. Linux sshd's default
PATH includes `/usr/local/bin`, which is why it only broke on Mac cores. `install.sh` owns that
path; a container still runs plain `bean-core` on the image's own PATH.
