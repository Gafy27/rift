RETIRED (2026-11-25). Replaced by PHASE5_P5.2_HEAD_LONG_POLL.md. Kept for the record; do not build from this.

# P5.2: Event stream: SSE, per-branch `seq`, stream auth

Status: draft (2026-11-22).
Depends on: [P5.1](PHASE5_P5.1_MEASUREMENT_SPIKE.md). Replaces the feed in [P2.14](../phase-2/PHASE2_P2.14_WATCH_METADATA_LARGE_FILES.md) D1.

## Why

The daemon reads the branch head every 5 s (`pullIfMoved`, `watch.ts:53-61`; timer `watch.ts:140`). Each tick is a request per clone, and a change waits up to the interval. A push removes both.

## Do

### D1: `branch_events`

One row per commit: `(workspace_id, branch, seq bigserial, commit_id, paths jsonb, at)`, primary key `(workspace_id, branch, seq)`. `paths` carries path, checksum/deletion identity, client id where known, and a verified actor reference for incoming review (P7.2). A client-provided display name is not trusted provenance. The exact additive schema is a program-design gate. `seq` may skip values; gaps are not an error. The client asks for `seq > after`.

Write the row in the same transaction as the commit it describes. Not in `audit_log`, which is written after the handler (`apps/api/lib/guard.ts:148-157`).

Payloads carry paths and checksums, never file bytes. Keep rows for 24 hours. An older cursor gets `cursor_expired`, and the client re-lists metadata only (P5.4 D4).

### D2: `GET /v1/ws/<ws>/events?branch=B&after=<seq>`

`Content-Type: text/event-stream`. Each message is `id: <seq>`, `event: commit`, `data: {...}`. On connect, replay rows after `after`, then follow live. Send `: keepalive` every 15 s so a 60 s idle timeout does not cut the stream. The client reconnects with its last `seq`.

### D3: One process

The commit handler writes to the streams in its own process. If P5.1 finds more than one API task taking traffic, stop and return to this doc before building cross-task fan-out. That mechanism is not designed here.

### D4: Auth

- A person's access token (`rak_`) lasts 12 hours (`ACCESS_TOKEN_HOURS`, `packages/shared/src/keys.ts:67-68`). An agent's session token (`rst_`) lasts 30 minutes (`keyPolicy.sessionSeconds`); the CLI renews it 5 minutes early.
- Stamp the stream with the token expiry at connect. At expiry, send `event: reauth` and close. The client renews and reconnects with `after=<last seq>`.
- The token is never placed in the URL or in a stream message.
- Check read access to the branch at connect and on every reconnect. Every 60 s, re-read the key row and membership; close streams that fail. A revoked person token must not stay open for the rest of 12 hours.

## Done when

- After a commit is written on branch B, another key's open stream receives it within 500 ms at p95.
- Kill the stream, commit 5 files, reconnect with the last `seq`: those 5 events arrive in order, none twice.
- An agent stream ends with `reauth` at or before session expiry, and the following reconnect has no gap.
- Remove a member: their open streams close within 60 s.
- A `seq` older than 24 hours gets `cursor_expired`.
