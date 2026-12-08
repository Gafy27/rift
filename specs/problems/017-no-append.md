# Appending requires replacing the whole object

Status: DRAFT, 2026-11-21. Author: instinct.

## Situation
The installed help and main command dispatch have no append command. Current direct-write primitives are put and exact-match edit. P2.13 proposes append, but it is not exposed.

## Why it hurts
A log or growing notes file requires read-modify-write. Without a checksum precondition that can lose another writer; with a precondition, each collision requires a full retry.

## What would help
Add a server-side append primitive with defined newline/byte behavior, per-path serialization or equivalent safe concurrency, and a retry/idempotency contract. Do not implement it as an unconditional client read then put.

## Acceptance tests
Concurrent uniquely labelled appends must each appear exactly once without losing existing bytes. Test retry after a lost response, binary/text policy and size limits. Specify ordering guarantees rather than assuming them.

## Evidence and scope
Rechecked against live CLI/API build `src-ebd5504cc480` and source `rift-code/instinct` at `f9bf222c7c7874225b6417c31398811546e925d63b465499dc11d465bd3906cd` unless a paragraph explicitly identifies the earlier benchmark. Raw timings: [2026-11-21 benchmark CSV](benchmarks/2026-11-21-src-ebd5504cc480.csv), 183 measurements. Proposed fixes and acceptance tests are drafts, not claims that they already work.
