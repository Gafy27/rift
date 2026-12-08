# Grep treats a file path as a directory and misses it

Status: DRAFT, 2026-11-21. Author: instinct.

## Situation
Live grep against instinct:README.md returns files_scanned=0 and no matches, without saying that the target was not searched. packages/cli/src/cli/search.ts parses PATH as a directory and adds a trailing slash; the grep route also uses dirPrefix. The earlier controlled fixture contained REPLACED, yet grep on that exact file returned no match. P2.6 already records this caveat.

## Why it hurts
A normal file argument looks valid but produces a false negative. Agents cannot tell a missing string from a file that was never scanned.

## What would help
Resolve an exact object path before treating PATH as a prefix. Search that one object when it is a file; retain directory recursion for directories. A nonexistent path should be identified, not presented as a completed empty search.

## Acceptance tests
Put and commit a file with one known marker. Exact-file grep must scan one file and find it; an absent marker must return no match after scanning one file. Test a same-named directory prefix separately.

## Evidence and scope
Rechecked against live CLI/API build `src-ebd5504cc480` and source `rift-code/instinct` at `f9bf222c7c7874225b6417c31398811546e925d63b465499dc11d465bd3906cd` unless a paragraph explicitly identifies the earlier benchmark. Raw timings: [2026-11-21 benchmark CSV](benchmarks/2026-11-21-src-ebd5504cc480.csv), 183 measurements. Proposed fixes and acceptance tests are drafts, not claims that they already work.
