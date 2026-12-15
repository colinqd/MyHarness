# Overflow spill-file retention

Bash and other sandbox backends may capture more output than is safe to return to the model. The bounded capture keeps the returned text small and writes the captured bytes to:

`.harness/overflow/<session-id>/<label>.<stdout|stderr>.log`

## Per-session retention policy

Before each agent turn, Harness prunes only the current session's overflow directory:

- Remove regular `.log` files older than 30 days.
- If the directory exceeds 100 MiB or 1,000 files, remove the oldest files until it is at or below 80 MiB and 800 files.
- Preserve recent spill files while the directory remains within its limits.
- Never recurse into subdirectories, follow symlinks, or remove non-regular files.
- If the session overflow directory itself is a symlink or resolves to a different path, skip cleanup and emit a warning.
- Cleanup errors are warnings and do not prevent the agent from starting a turn.

The quota is per session, not a global workspace quota. A session that is never resumed is not actively pruned by this per-turn policy. A future workspace maintenance command can provide global garbage collection without deleting spill files from active sessions.

## Retention semantics

A truncated tool result may contain a path to a spill file. That path is guaranteed only while the file remains within the retention window and quota. When retention removes a file, the corresponding old pointer may no longer resolve. The agent emits a warning with the number of files and bytes pruned.

The defaults are centralized in `packages/core/src/overflow.ts` and can be overridden in tests through the retention options.
