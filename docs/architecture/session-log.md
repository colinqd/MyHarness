# Session event log and migrations

Sessions are append-only JSONL files under `.harness/sessions/<session-id>.jsonl`.

## Format version

The first event is the `session` header. Its `v` field is the session format version. The current format is version 1.

`SessionStore.resume()` runs the registered migration chain before returning a session:

- Version 0 (legacy headers with no `v`, or `v: 0`) migrates to version 1.
- The migration writes the current header version, fills missing cached-token counters with zero, and supplies the historical default safety-mode source when it was absent.
- Migration is sequential and deterministic. A log declaring a version newer than the runtime supports is rejected; it is never guessed or downgraded.

## Safe persistence

When a migration is required and every JSONL line parses:

1. The original file is copied once to `<session>.jsonl.v<old-version>.bak`.
2. The migrated event stream is written to a unique temporary file in the same directory.
3. The temporary file atomically replaces the original.

If the write or replacement fails, the original remains available and resume reports a migration error. The backup is retained; migration never deletes it.

Malformed lines are reported and skipped by the normal reader. If any malformed line exists, migration is applied in memory only and the source file is not rewritten. This avoids silently dropping unrecognized or damaged records.

## Adding a migration

When introducing format version N+1:

- Increment `SESSION_FORMAT_VERSION` and update the session header type.
- Add exactly one deterministic migration from N to N+1 in `session/migrations.ts`.
- Preserve event sequence numbers and timestamps.
- Add tests for the old format, backup preservation, idempotent resume, malformed-line preservation, and rejection of future versions.
- Do not edit or truncate an existing log in place without first creating a backup and using atomic replacement.
