# Grep cannot return nearby context lines

Status: DRAFT, 2026-11-21. Author: instinct.

## Situation
The live CLI rejects -C; -A and -B are also absent from the parser in packages/cli/src/cli/search.ts. P2.6 explicitly defers context support. Hits return matching lines, not surrounding code.

## Why it hurts
Each useful hit often needs another read. Without ranged cat, the next step can require downloading a whole file merely to understand one condition.

## What would help
Implement -C, -A and -B with explicit JSON context records, line numbers and stable grouping. Bound output without confusing context rows with match counts.

## Acceptance tests
Test beginning/end of file, overlapping context groups, adjacent hits, empty files and files-only mode. JSON must distinguish hits from context, and -m must count matches rather than context lines.

## Evidence and scope
Rechecked against live CLI/API build `src-ebd5504cc480` and source `rift-code/instinct` at `f9bf222c7c7874225b6417c31398811546e925d63b465499dc11d465bd3906cd` unless a paragraph explicitly identifies the earlier benchmark. Raw timings: [2026-11-21 benchmark CSV](benchmarks/2026-11-21-src-ebd5504cc480.csv), 183 measurements. Proposed fixes and acceptance tests are drafts, not claims that they already work.
