# Every short CLI command pays for a new agent session

Status: DRAFT, 2026-11-21. Author: instinct.

## Situation
The benchmark traced request paths without logging credentials: each fresh process minted /v1/agent/session before its file call. Minting took 214-251 ms. Twenty standalone 1 KiB puts took 8.419 s, versus a 20-file push including commit at 1.700 s. Current packages/cli/src/client.ts agentCredential still stores its session only in a closure. The session lasts 30 minutes, but that cache dies when the process exits. There is no user-facing batch command; batched sync transfer already exists.

## Why it hurts
Direct server-side work is ergonomic for one file but expensive in loops. Inline put is one file-route call, not one total network request for a cold CLI process.

## What would help
Add a protected cross-process session cache with expiry/revocation handling and safe concurrent refresh, or a batch/long-lived command that reuses one session. Preserve per-file preconditions and errors. Never expose session values in normal output.

## Acceptance tests
Twenty short commands should not mint twenty sessions while a valid session can safely be reused. Test expired/revoked tokens and concurrent processes. Compare direct multi-file latency against the CSV without claiming the fixtures are identical.

## Evidence and scope
Rechecked against live CLI/API build `src-ebd5504cc480` and source `rift-code/instinct` at `f9bf222c7c7874225b6417c31398811546e925d63b465499dc11d465bd3906cd` unless a paragraph explicitly identifies the earlier benchmark. Raw timings: [2026-11-21 benchmark CSV](benchmarks/2026-11-21-src-ebd5504cc480.csv), 183 measurements. Proposed fixes and acceptance tests are drafts, not claims that they already work.
