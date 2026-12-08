RETIRED (2026-11-25). Replaced by PHASE5_P5.2_HEAD_LONG_POLL.md. Kept for the record; do not build from this.

# P5.3: Ops, one queue per branch, coalesced commits

Status: draft (2026-11-22).
Depends on: [P5.1](PHASE5_P5.1_MEASUREMENT_SPIKE.md), [P5.2](PHASE5_P5.2_EVENT_STREAM.md). Amends [P2.7](../phase-2/PHASE2_P2.7_BATCHED_TRANSFER.md) and [P4.1](../phase-4/PHASE4_P4.1_SYNC_DAEMON.md).

## Why

A push today reads the head, may stop (`stopIfMoved`, `sync.ts:504-507`), refuses foreign staged paths (`sync.ts:519-528`), uploads, calls `link-batch`, then calls `commit` as a separate request (`sync.ts:580`). The daemon retries that sequence up to 3 times (`MAX_PASSES`, `watch.ts:24`) and then exits 4. Two clones writing different files still race, because they agree on the branch head.

The cause is lakeFS: `lakefs.commit` (`lakefs.ts:408-419`) takes a message and metadata, not a path list, and publishes everything staged on the branch.

## Do

### D1: An op

- `put path @ checksum, base X`, where X is the checksum the clone last saw, or `absent`
- `delete path, base X`

`base X` is the `if_match` check `link-batch` already does. The server, not the client, decides what a moved head means.

### D2: `POST /v1/ws/<ws>/ops`

Body: `{branch, ops, client_id, op_id}`. Bytes are uploaded first through `/upload-urls`. The response is per op; HTTP 200 means the body was valid: `applied`, `conflict` (current checksum included), `no_upload`, or `denied`. One rejection does not fail the rest. The same `op_id` returns the stored result and applies once.

Authorization uses the existing `write` checks, including verified server-side agent scope. Agent scope is open gate 1 in P7.2; this design grants no wider scope than that gate allows. `main` stays admin-only.

### D3: One queue per branch

The route does not call lakeFS. It validates, inserts into `branch_ops`, and returns when each op is decided. One worker per branch applies ops in insert order on the current head, comparing `base X` with `lakefs.statObject` (`lakefs.ts:312`). Non-overlapping ops both apply. A path whose checksum is not X is `conflict`.

Program design must resolve lock ownership, fencing, durable op identity and recovery of lakeFS staging/publication before implementation. A session-scoped advisory lock needs a retained session; do not assume a transaction-mode pooler supplies one. A matching checksum alone does not prove an op was applied or committed. Do not mark an uncertain op applied on that basis.

The worker is the only stager on a branch it serves: `link-batch`, `put` and `commit` on that branch return 409. Turn the worker on only when that branch's clients send `/ops` (P5.4). Do not pipe the old write routes into the queue. This is what removes the `MAX_PASSES` loop (`watch.ts:66-75`) and the exit 4 from `stopIfMoved`.

### D4: Commits

Commit when the oldest pending op is 500 ms old or 200 ops are waiting, whichever comes first. One commit may hold ops from several principals. lakeFS metadata keeps the single-author map from `provenance()` (`apps/api/lib/views.ts:62-74`), with `rift_principal` set to the worker. The principal and `client_id` of each op stay on its `branch_ops` row. Incoming review shows the verified actor per path/version from those rows, never the worker for every path; unknown or multiple contributors are shown as such. The commit writes one P5.2 event, and each path on it carries the `client_id` of the op that wrote it.

## Done when

- Two clones edit different files on one branch, 50 times each, at the same time: all 100 edits land. No exit 4. No retry loop.
- Two clones edit the same file from the same base: one `applied`, one `conflict` with the current checksum. Neither upload is discarded; the conflicting bytes stay available for Keep local or discard (P7.2 D4).
- 50 ops in one second produce at most 3 commits.
- The same `op_id` twice applies once.
- Kill the worker mid-queue: applied ops stay applied, undecided ops are applied by the next worker, none twice.
- `commit` on a branch the worker owns returns 409 and does not publish the staged paths.

## Open questions

- **Q1.** There is no lakeFS call that commits a subset of staged paths. If P5.1's p95 is over 400 ms after this coalescing, stop. Do not build a second staging area in this phase.
