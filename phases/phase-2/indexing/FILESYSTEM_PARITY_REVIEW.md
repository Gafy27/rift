# Research: measurements for the filesystem parity notes

Status: draft, 2026-11-21. Measurements only. What to build is in the subphases. What already works is the code.
Code read: branch `instinct` @ `7cd85b608934`. Client: this box, about 25 ms to the API (`/health` median), so these times are lower than the 115 ms client in `specs/problems/`. Medians over 7 runs unless noted. Each CLI number includes Node startup. Writes went to `agent/navier/fs-parity`.

## Latencies

| Operation | Median | Notes |
|---|---|---|
| `rift --version` (Node startup only) | 79 ms | the floor for every command |
| `/health` with curl (no auth) | 25 ms | the network floor |
| `whoami` | 148 ms | 1 API call |
| `stat` | 157 ms | about 70 ms of API over startup |
| `log BRANCH` | 153 ms | |
| `ls` root | 175 ms | |
| `ls -r` root, 821 entries | 182 ms | one page |
| `cat` 11 KiB | 280 ms | download-url + S3 GET |
| `cat` 1 MiB | 311 ms | |
| `cat` 50 MiB to a file | 752 ms (1 run) | byte-identical, ~67 MiB/s |
| `put` 1 KiB | 318 ms | upload-url + S3 PUT + link |
| `put -` 1 KiB from stdin | 314 ms | |
| `put` 1 MiB | 407 ms | |
| `put` 50 MiB, from a file / from stdin | 1,107 / 1,658 ms (1 run each) | stdin buffered in RAM |
| 20 sequential `put` 1 KiB | 6,460 ms | 323 ms each |
| 20 sequential `rm` | 3,355 ms | |
| 20 parallel `cat` 11 KiB | 1,033 ms total | |
| 10 sequential `stat` | 1,543 ms | |

## Failures

| Probe | Result |
|---|---|
| 5–6 concurrent `put --create-only`, same path, 3 runs | 1 success each run, and the stored bytes were another writer's (r1: w2 ok, stored w6; r2: w1 ok, stored w6). Stored checksum ≠ md5 of the stored bytes. `link/route.ts` links the newest pending row for that path, then deletes every row |
| 5 concurrent `--if-match` with the same base | 3 succeeded. The check is stat-then-link |
| `put` of a file with mode 0755, then `get` | comes back 0644 |
| `put` of a symlink | uploads the target's bytes |
| `cat instinct:/README.md` | exit 1, raw zod JSON |
| `cat … \| head -c 5` | `rift: write EPIPE`, exit 1 |
| Live `cp` / `mv` | `HTTP 404 (internal)`. See the retest below |

`specs/problems/003` (about 1 MB/s) did not reproduce here: 50 MiB moved at about 45–67 MiB/s.

## `cp` and `mv` retest (2026-11-21, 01:29–01:31 ART)

A deploy of `cp`/`mv` was reported. The load balancer still did not serve the route: 18 of 18 unauthenticated `POST /v1/ws/rift-code/copy` answered 404 `text/html`. An unauthenticated `POST /link` answers JSON 401.

| Check | Result |
|---|---|
| `cp` within the branch | exit 1, `HTTP 404 (internal)`. Destination not created |
| `cp instinct:README.md` into the branch | exit 1, `HTTP 404 (internal)` |
| `mv` within the branch | exit 1, `HTTP 404 (internal)`. Source unchanged, destination absent |
| `cp` to `main` (expect 403) | exit 1, `HTTP 404 (internal)`. Never reaches the policy check |
| `mv` to `main` | refused by the CLI before any call: "mv stays on one branch" |

## Where the findings went

| Finding | Subphase |
|---|---|
| Wrong bytes, unverified checksum, non-atomic `--if-match` | [P2.9](../PHASE2_P2.9_WRITE_INTEGRITY.md) |
| `/copy` not deployed, served CLI lags source | [P2.10](../PHASE2_P2.10_DEPLOY_AND_VERSION_PARITY.md) |
| Current branch, `--json`, exit codes, EPIPE, paths, `--help` | [P2.11](../PHASE2_P2.11_SHELL_ERGONOMICS.md) |
