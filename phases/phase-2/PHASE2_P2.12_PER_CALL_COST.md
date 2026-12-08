# CLI and API: lower fixed cost per remote command

Status: draft (pass 2, 2026-11-21). From the [filesystem parity review](indexing/FILESYSTEM_PARITY_REVIEW.md).
Depends on: [P2.3](PHASE2_P2.3_AGENT_MOUNT_PARITY.md) D3 (bench, `Server-Timing`), [P2.9](PHASE2_P2.9_WRITE_INTEGRITY.md) (lock only when `if_match` is set, including `absent`).

## Why

Measured 2026-11-21 from a client about 25 ms from the API (medians of 7):

| | ms |
|---|---|
| `rift --version` (Node startup only) | 79 |
| `GET /health`, curl, no auth | 25 |
| `stat` (1 API call) | 157 |
| `cat` 11 KiB (download-url + S3 GET) | 280 |
| `put` 1 KiB (upload-url + S3 PUT + link) | 318 |
| 20 sequential `put` 1 KiB | 6,460 |

Each command is a new process, so it pays Node startup, then one or more API calls. On the server the handler waits for the audit insert before the response. Agent session auth is already one SQL join. Bandwidth is not the problem: 50 MiB went up in 1.1 s and down in 0.75 s.

Twenty separate `rift put` processes still pay startup twenty times. This subphase does not add a command for that. Many files in one process stay on `rift push` / `rift pull` and [P2.7](PHASE2_P2.7_BATCHED_TRANSFER.md).

## Decisions

### D1 — The audit row does not block the response

`writeAudit` is started before the response returns and is not awaited, for success, denial, and error. A failed insert is logged, as today. The response does not wait for it.

### D2 — Small files inline

`POST /put` takes `{branch, path, if_match?, content_base64}`. It requires `link` (same role and protected-branch rule as `upload_url`). No new action.

The decoded content is at most 1 MiB. A bigger body is refused with 413 before it is parsed, and nothing is staged. The server stages those bytes and links that staging address. It hashes the bytes it staged and sends that checksum and size. It does not read the object back, and it does not look up a pending row by path. `if_match`, including `absent`, takes the P2.9 lock. A put with no `if_match` does not.

`content_base64` is not written to the audit row or to logs. The row may carry branch, path, and size.

`rift put` uses this for files ≤ 1 MiB. Larger files keep the presigned upload-url, S3 PUT, and link path.

`POST /download-url` with `inline: true` returns `content_base64` and no `url` when the object is ≤ 64 KiB. The action stays `download_url`. A larger object still returns `url`. `rift cat` sends `inline: true`. For an object that comes back inline, the CLI does not GET S3. The API reads the object from storage, as `readObject` already does.

### D3 — Keep-alive to lakeFS

The API's lakeFS `fetch` uses a shared keep-alive agent, so a request does not open a new TCP connection to lakeFS. The client closes an idle socket after 20 s. lakeFS 1.86.0 sets no idle timeout; the load balancer in front of the production service closes idle connections after its default 60 s, so 20 s stays inside both. A dead socket fails that request. There is no retry.

## Acceptance

- `Server-Timing` on `stat` still has one `auth` entry. `audit` does not count toward the response time.
- `put` of 1 KiB is one file call (`POST /put`), and its median falls by at least a third from the 318 ms baseline on the same client. With an `rk_` key, the process also mints its session (`POST /v1/agent/session`) when it has none. That mint is not counted: the session stays in memory and dies with the process. The 318 ms baseline includes it. A human access token needs no mint.
- `cat` of an 11 KiB file is one file call. The CLI makes no S3 request.
- The P2.3 bench table gains `put 1 KiB` and `cat 11 KiB` rows, before and after.

## Dropped

One SQL join of `authenticate` and `findWorkspaceBySlug`. Agent session auth is already one join. That function is not in the code.

`rift batch`. A second command that reads NDJSON ops and runs them in one process.

Re-reading the staged object to verify a checksum. P2.9 pass 2 removed that check.

A promise that the route writes exactly one audit row. A failed insert is only logged.

A static binary to cut Node startup. Separate subphase.

## Changelog

| Pass | Date | Status | Change |
|------|------|--------|--------|
| 1 | 2026-11-21 | draft | Combined auth query, unawaited audit, inline put/cat, `rift batch`, lakeFS keep-alive. |
| 2 | 2026-11-21 | draft | Cut the auth query, `rift batch`, the checksum re-read, and the exactly-one audit row. Inline sizes are 1 MiB and 64 KiB. |
| 3 | 2026-11-21 | draft | Acceptance counts file calls. The per-process session mint for `rk_` keys is not counted. Keep-alive stays at 20 s, against lakeFS (no idle timeout) and the load balancer (60 s). |
