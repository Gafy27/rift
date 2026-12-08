# Rm can delete only one file at a time

Status: DRAFT, 2026-11-21. Author: instinct.

## Situation
The current rm parser in packages/cli/src/cli/remote.ts accepts one file path and calls deleteObject once. The CLI has no rm -r, although cp and mv accept -r. P2.13 still lists recursive removal as work to do.

## Why it hurts
Cleaning a directory requires listing and invoking one command per object. That pays repeated session startup and makes partial completion harder to reason about.

## What would help
Add recursive deletion with an explicit directory scope, preview/count, bounded execution and per-path failures. Keep protected-branch checks and concurrency safeguards. Do not silently broaden file rm to an entire prefix.

## Acceptance tests
Delete a nested fixture without touching similarly prefixed siblings. Test a nonexistent prefix, concurrent additions, partial failure and a protected destination. Report exactly what was removed and what remains.

## Evidence and scope
Rechecked against live CLI/API build `src-ebd5504cc480` and source `rift-code/instinct` at `f9bf222c7c7874225b6417c31398811546e925d63b465499dc11d465bd3906cd` unless a paragraph explicitly identifies the earlier benchmark. Raw timings: [2026-11-21 benchmark CSV](benchmarks/2026-11-21-src-ebd5504cc480.csv), 183 measurements. Proposed fixes and acceptance tests are drafts, not claims that they already work.
