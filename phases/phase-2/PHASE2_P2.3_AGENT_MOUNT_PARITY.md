# CLI: fast clone and measured throughput

Status: draft (pass 2, 2026-11-21). Half of the pass 1 draft ([`history/`](history/PHASE2_P2.3_AGENT_MOUNT_PARITY_pass1.md)). The other half is [P2.5](PHASE2_P2.5_AGENT_SECURITY_AND_POLICY.md); the server search is [P2.6](PHASE2_P2.6_GREP_FULL_TEXT_SEARCH.md); the read and file commands are [P2.4](PHASE2_P2.4_FILESYSTEM_COMMANDS.md).
Depends on: [P2.1](PHASE2_P2.1_GIT_STYLE_SYNC.md) (clone), [P2.2](PHASE2_P2.2_SAFE_PUSH_AND_IGNORE.md) (ignore). Code read at `packages/cli/src/{client.ts,cli/sync.ts}` and `apps/api/lib/guard.ts` on 2026-11-21.

## Why

A clone of the 86-file, 573 KiB reference space takes 15 s. Bytes already skip the API (presigned S3 URLs), so the cost is round trips: each file is `POST /download-url` then a GET, and `applyActions` in `cli/sync.ts` awaits them one at a time. `mapLimit` exists in the same file and this path does not use it. Every API call also runs key lookup, workspace lookup, the handler, and an audit insert in sequence, and `getBranch` lists every branch to find one.

The "1 MB/s" figure may be fixed cost per call, not bandwidth. So this subphase measures first and changes the least that meets the target.

## Decisions

### D1 — Clone, pull, and checkout fetch 16 files at a time

Replace the sequential loop in `applyActions` with `mapLimit(…, 16)`. Per-file steps, temp-file-then-rename, and error behavior stay as they are. No server change.

### D2 — `getBranch` asks for one branch

It calls the lakeFS single-branch endpoint instead of listing all branches. An unknown branch gives the same error as today.

### D3 — Measure before and after

`scripts/bench.mjs` runs each command 10 times (one cold, nine warm) and prints median and p95. The API adds a `Server-Timing` header with `auth`, `db`, `lakefs`, and `audit`. The baseline runs on the unmodified build, before D1.

| Command | Fixture |
|---------|---------|
| `ls` | root of the 86-file space |
| `cat` | 1 MiB |
| `push` | one 1 MiB file |
| `clone` | 86 files, 573 KiB |

The PR carries the table with before and after. If a generated fixture of the same shape stands in for the real space, say so.

## Acceptance

- Clone of the reference space (or the generated fixture) takes under 2 s median in the bench.
- A clone test with a stub server sees at most 16 requests in flight and exactly 16 at the peak, and the cloned files match the sequential result byte for byte.
- `getBranch` makes one lakeFS call, and `rift ls` on an unknown branch fails as before.
- The PR has the before/after table. The 1 MiB `cat` and `push` cells meet the target in [Q2](#open-questions), or the PR names the bottleneck that is outside the CLI and API.

## Open questions

- **Q2.** Target for 1 MiB `cat` and `push` once the baseline separates fixed cost from bandwidth. Proposal: at most 0.5 s median each.

## Dropped

Pass 1 is in [`history/`](history/). If clone is still over 2 s, open an archive ticket.
