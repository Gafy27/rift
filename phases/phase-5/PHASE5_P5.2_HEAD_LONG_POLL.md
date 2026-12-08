# P5.2: Head long-poll and diff pull

Status: draft (2026-11-25). Build after P5.1 returns go.
Replaces P5.2 to P5.4 (retired in `history/`) and the `GET /events` feed in [P2.14](../phase-2/PHASE2_P2.14_WATCH_METADATA_LARGE_FILES.md) D1 for sync.

## Why

The daemon reads the branch head every 5 s (`pollMs`, `watch.ts:18`; `pullIfMoved`, `watch.ts:53`). When the head moves, `pullTo` lists the whole remote tree (`remoteSnapshot`, `sync.ts:31`, called at `sync.ts:524`). Fix both. Push stays as Phase 4 has it.

## Do

### D1: Long-poll on the branch route

`GET /v1/ws/<ws>/branches?name=B&after=<commit_id>&wait=<s>`

- `after` and `wait` are optional. `wait` is 0 to 25 s, default 0. Parse both with zod in `listBranchesQuery` (`packages/shared/src/schemas.ts:601`). The limits and the 500 ms re-read interval live in one schema, not as literals in the route.
- If `after` is missing or differs from the current head, answer at once with the head.
- Otherwise hold the request. Re-read the head every 500 ms until it differs from `after` or `wait` runs out. On timeout, return the unchanged head.
- The response shape does not change: `{results: [{name, commit_id}]}`. The client compares `commit_id` with its base.
- Auth: the existing `branch_list` check runs once, when the request starts. Each poll is a new request with its own token.

Route: `apps/api/app/v1/ws/[workspace]/branches/route.ts`. Read head: the same lakeFS call the route makes today.

### D2: Pull reads only what changed

When the head moves, `pullIfMoved` (`watch.ts:53`) does this in place of `pullTo`'s tree listing:

1. Call `GET /diff?left=<base>&right=<head>` (`apps/api/app/v1/ws/[workspace]/diff/route.ts`). It returns `{type, path, path_type, size_bytes}` per change, with no checksum.
2. For each `added` or `changed` path, get its checksum from one `stat` at the head. This is one request per changed path. Batch it if a batch route exists by the time this is built.
3. Build the remote view as the base snapshot with those changes applied. Pass it to the existing `syncTree` 3-way merge (`sync.ts:160`) and to `fetchFiles` (`sync.ts:50`).

Clone still lists the tree, because it has no base. Only the pull on a moved head changes.

### D3: The daemon's poll loop

- Remove `pollMs`. The daemon holds one long-poll request in flight, outside the job queue (`watch.ts:95-100`), with an AbortController that Ctrl-C can cancel.
- The long-poll job enqueues a pull only when the response shows a new head. Pushes and pulls still run one at a time through the queue.
- On an error or a dropped connection, wait 1 s and send the request again. No backoff, no jitter.
- Keep `settleMs` (200) and the `syncPass` retry as they are.

### D4: Out of this phase

- The events table, `seq` cursor, SSE, NOTIFY/LISTEN, `reauth` events, the 60 s revocation sweep, the metadata fallback, the preview cache, and the op queue. Each was a second source of truth or a stream to keep alive, and nothing measured needs them.
- Provenance and review rules for incoming changes (P7.2). Until P7.2 is built, the daemon applies every incoming commit, as it does now. That is a known gap, not a choice this spec makes.

## Done when

- A commit by another clone reaches an open daemon in under 1 s at p95, measured with the `job` test space as in the 2026-11-25 run.
- One changed file in a 10k-file branch downloads one file and makes one `diff` call and one `stat`. No tree listing. Counted from request logs.
- While idle, each clone has one request open to the branch route.
- Ctrl-C ends the held request within 1 s.
- Phase 4's done-when items still hold: batched push and `rift sync --once` confirming the push. The conflict stop is replaced by P5.3: a conflict marks the path and the daemon keeps syncing.

## Open

- **Q1.** Does the platform serving `api.rift.gripe` allow a 25 s response? P5.1 item 1 answers this.
- **Q2.** Each waiting request reads the head every 500 ms, so lakeFS load grows with the number of clones waiting. P5.1 item 3 measures this at 10 clones. The gain is lower latency and simpler clients, not less lakeFS load.
