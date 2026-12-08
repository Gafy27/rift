# CLI and API: change feed, file metadata, and large uploads (later)

Status: draft (pass 1, 2026-11-21). From the [filesystem parity review](indexing/FILESYSTEM_PARITY_REVIEW.md) (P2 list). Lower priority than P2.9–P2.13. Build each part when a real use shows up.
Depends on: [P2.9](PHASE2_P2.9_WRITE_INTEGRITY.md) (upload ids, verification), [P2.11](PHASE2_P2.11_SHELL_ERGONOMICS.md) (`--json`). Merge reporting is [P2.5](PHASE2_P2.5_AGENT_SECURITY_AND_POLICY.md).

## Why

- **Watching.** A process cannot wait for a file to change. Polling `rift log` costs about 150 ms per check and misses uncommitted writes. `audit_log` already has a row for every link, delete, and commit (`guard.ts:144-166`).
- **Metadata.** `put` of a 0755 script comes back 0644 after `get`. `put` of a symlink uploads the target's bytes. `mtime` is lakeFS staging time and can't be set.
- **Large files.** A 50 MiB put takes 1.1 s (fine), but it is one PUT (5 GiB S3 limit), with no resume, and `put -` holds all of stdin in memory (`remote.ts:173,193-197`).

## Decisions

### D1 — `GET /events` and `rift watch` (deferred 2026-11-25)

Not built. Sync does not use it: Phase 5 P5.2 pulls with a long-poll on the branch route. Build this only when an agent needs a change feed.

`GET /events?branch=B&prefix=P&after=<cursor>&wait=30` long-polls a write-event view over `audit_log` (link, object delete, copy, move, commit, merge). It returns `{events:[{seq, type, path, commit?, principal, at}], cursor}`. It is state-light: an agent that falls too far behind gets `cursor_expired` and re-lists. `rift watch BRANCH[:PREFIX]` prints NDJSON. Action `log` (read).

### D2 — Mode, symlink, and mtime as object metadata

At link time the CLI may send `user_metadata`: `rift-mode` (octal), `rift-type: symlink` (content = target path), `rift-mtime` (unix seconds). lakeFS stores them on the object. `get`, `clone`, and `pull` apply mode and mtime and recreate symlinks, refusing targets that leave the tree. `stat` and `ls -l` show them. `push` and `put` record them from the local file.

### D3 — Multipart and resumable uploads

Above 64 MiB, and for `put -` of unknown length, the CLI uses S3 multipart through presigned part URLs (`POST /upload-url` with `parts`). It hashes while streaming, and records completed parts in a local journal so a retry resumes. The verified digest is the client md5 checked by the server after completion (P2.9 D2 does not apply to multipart ETags).

## Acceptance

- (Deferred with D1.) `rift watch B` prints an event within 2 s of a `put` on `B` by another key. A restarted watcher with the last cursor misses nothing.
- A 0755 script round-trips as 0755 through `put`/`get` and push/clone. A symlink round-trips as a symlink. A target outside the tree is refused.
- A 1 GiB `put -` keeps CLI memory under 128 MiB. A killed upload resumes without re-sending finished parts.

## Open questions

- **Q1.** Event view over `audit_log`, or a dedicated `events` table written in the same transaction?
- **Q2.** Should `rift-mode` keep only the exec bit (like git) or the full mode? Proposal: exec bit only.
