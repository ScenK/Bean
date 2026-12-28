# convention: a command step reports about its work through `$BEAN_WORK_OUT`

JSON lines, at most 64 KB and 32 lines, in a private file made per step (`work-out.ts`, #1782). Example:

```sh
printf '%s\n' '{"op":"summary","text":"Merged #12"}' '{"op":"end","as":"accept"}' > "$BEAN_WORK_OUT"
```

| Line | Effect |
|---|---|
| `{"op":"summary","text"}` | The leg's summary, in place of the digest. With a child's `ref`: a quiet leg on the child, which changes no state |
| `{"op":"work","childRef","title","url"?}` | Registers a follow-up (a child work). Again = no change |
| `{"op":"ask","title","questions":[{"text","options","recommended"?}],"defaultAt"?}` | An open question, in place of the one that work had. 1 to 10 questions, 2 to 10 options, `recommended` from 0, `defaultAt` ISO with offset |
| `{"op":"end","as":"accept"\|"read"\|"close"\|"pass"}` | Replaces the leg's `asks`. With a child's `ref`, only `close` |

- **`ref`** (any line) = the task's own work or a direct child of it; required when several works share the run (a merged handoff).
  A `work` line may take over an open work that has no parent (a poll often finds the new ticket before the run ends), never another work's child.
- **Command steps only.** A command after an agent step reads `$BEAN_PRIOR_OUTPUT_FILE` and decides what to report. Command watches have no such file.
- **When it counts.** The latest round of each step. A failed, stopped or timed-out step keeps only its `summary`, so the file is also read when
  the command rejects: the report rides on the error as `work`. Don't move that read behind the `await`.
- **Refusals.** A malformed file is refused whole, a line that names the wrong work alone. Neither fails the step; the leg's `problem` says why
  in Bean's own words, never the file's text, and the work shows as Stuck: a lost question must not close silently.
- **Applied when the leg settles**, before it (`settleReported`), so no work closes between the old state and a new question.
- **Closing a child adds a leg** that asks `close`; it is no verdict. What another sprout still asks there, or a failure, stays the owner's.
- **A question** is settled only by the owner's answer in Bean (`by: "desk"`, #1791), a poll item with that ref (`queueTodoLeg`, `by: "ticket"`) or a
  newer question (`by: "replaced"`). `defaultAt` is only shown: the sprout itself acts on it.
- A quiet run that registers a child, asks, or ends as anything but `close` counts as `ok`: a quiet leg's work would be dropped.
  Judge that, and a refusal, **per work**: in a shared run a line about one work must not settle or flag the others.
- *Retry last step* reuses the earlier steps' output, not their report: put `end` in the last step.

Checked against [[convention-new-external-surface]]: no network or caller besides the owner's own command; size read with a cap, no symlink or
pipe followed; closed set of ops and fields; UUID name in a 0700 folder, removed after the step and swept at start. Related: [[project-work-store]], [[convention-signals]].

## Files: `$BEAN_DELIVER_DIR` (`work-files.ts`, #1783)

```sh
cp walkthrough.mp4 "$BEAN_DELIVER_DIR/"
```

- A private empty folder per command step. What is in it when the step ends, **however it ends**, is on the leg; the latest round replaces.
- **Whose.** The run's one work. In a shared run, the one work the run's `summary` lines name by `ref` (a follow-up counts); none or two = nothing kept.
- **Kept:** `.mp4 .webm .png .jpg .webp .md .html` directly in the folder, regular files with one link, 10 MB each, 20 per leg. The rest is in the
  leg's `notKept` with Bean's reason (the first 100, then a count); it doesn't make the work Stuck. Checks run on the opened file, never on the path.
- **Two moves.** The step's end copies to `~/.bean/work/<pid>-<uuid>.part` (async); settling renames to `<file id>.<ext>` and inserts the `work_files` row
  inside the leg's transaction. The host drops copies no leg took (`RoutineHold.staged`), the start sweeps what a crash left.
  A link in place of `~/.bean/work` is refused by both, never followed: the sweep deletes.
  `sweepWorkFiles` holds a write lock so it can't see a rename whose row isn't committed: keep `storeFile` inside a transaction.
- A quiet run that hands in files counts as `ok`, like one that asks: its work would be dropped with them.
- Removing a work or a `work_files` row leaves the file until the next start, unless you remove it too.
