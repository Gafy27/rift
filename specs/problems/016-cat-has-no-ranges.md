# Cat cannot read a bounded part of a file

Status: DRAFT, 2026-11-21. Author: instinct.

## Situation
The live CLI rejects cat --range. Current packages/cli/src/cli/remote.ts cat reads the full inline response or streams the complete object. P2.13 proposes ranged reads, but no range parser is present.

## Why it hurts
Reading a few lines from a large file requires a complete transfer and local filtering. This compounds the cost of grep without context.

## What would help
Add a clearly specified line or byte range, with stable semantics and a server-side bound where practical. Distinguish byte ranges from line ranges; document binary behavior and end-of-file handling.

## Acceptance tests
Read the first, middle and last ranges of a large fixture and compare exact bytes/lines to local output. Test invalid, empty and out-of-bounds ranges. Measure transferred bytes, not only the size of displayed output.

## Evidence and scope
Rechecked against live CLI/API build `src-ebd5504cc480` and source `rift-code/instinct` at `f9bf222c7c7874225b6417c31398811546e925d63b465499dc11d465bd3906cd` unless a paragraph explicitly identifies the earlier benchmark. Raw timings: [2026-11-21 benchmark CSV](benchmarks/2026-11-21-src-ebd5504cc480.csv), 183 measurements. Proposed fixes and acceptance tests are drafts, not claims that they already work.
