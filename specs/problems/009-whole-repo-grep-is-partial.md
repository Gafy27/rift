# Whole-repo grep stops early but can exit successfully

Status: DRAFT, 2026-11-21. Author: instinct.

## Situation
The benchmark on src-ebd5504cc480 searched instinct for TODO: 20.362 s, 607 files scanned, 14 matches, time budget exhausted, exit 0. A fresh check after instinct moved to f9bf222c7c78 scanned 668 files and returned 16 matches, still truncated by time and still exit 0. JSON exposes truncated=true; human output warns. This is not silent in the output, but the success status does not mean a complete search. apps/api/lib/grep.ts scans sequentially, fetching each object; apps/api/lib/env.ts defaults to 20 seconds, 256 MiB total, 4 MiB per file and 1,000 matches.

## Why it hurts
An agent or script can mistake a partial result for a complete answer. A later file may contain the only relevant hit. Raising the timeout alone leaves search cost proportional to remote file reads.

## What would help
Provide a complete search path, such as indexed snapshots or resumable bounded scans, and a machine-readable completion contract that callers cannot miss. Keep budgets, but distinguish budget exhaustion from a complete match/no-match result. Until then, narrow by folder/glob or clone and use local rg.

## Acceptance tests
Use a fixture larger than one time budget, with a known hit near the end. A complete mode must find it, or return a distinct incomplete result and continuation. Exercise both match and no-match cases. Do not count deliberate -m limits as errors.

## Evidence and scope
Rechecked against live CLI/API build `src-ebd5504cc480` and source `rift-code/instinct` at `f9bf222c7c7874225b6417c31398811546e925d63b465499dc11d465bd3906cd` unless a paragraph explicitly identifies the earlier benchmark. Raw timings: [2026-11-21 benchmark CSV](benchmarks/2026-11-21-src-ebd5504cc480.csv), 183 measurements. Proposed fixes and acceptance tests are drafts, not claims that they already work.
