# Move is not atomic and has no destination precondition

Status: DRAFT, 2026-11-21. Author: instinct.

## Situation
Current packages/cli/src/cli/remote.ts transfer calls copy, then deleteObject for every mv item. It accepts -r but no destination --create-only/--if-match protection. The benchmark confirmed basic mv works; that does not make it atomic. A failed delete can leave both copies, and a concurrent destination write can be overwritten.

## Why it hurts
Rename is normally treated as a single safe operation. Here it is a sequence of writes with a visible interruption window and weak overwrite protection.

## What would help
Provide a server-side move with explicit source/destination conditions and a documented atomicity boundary. Refuse overwrites by default or require an explicit overwrite policy. Recursive moves need a separate partial-failure contract if they are not transactional.

## Acceptance tests
Race a destination creator against move and verify no unapproved overwrite. Inject failure between copy/delete and show that the advertised atomicity or recovery contract holds. Check same-path, cross-branch and directory cases.

## Evidence and scope
Rechecked against live CLI/API build `src-ebd5504cc480` and source `rift-code/instinct` at `f9bf222c7c7874225b6417c31398811546e925d63b465499dc11d465bd3906cd` unless a paragraph explicitly identifies the earlier benchmark. Raw timings: [2026-11-21 benchmark CSV](benchmarks/2026-11-21-src-ebd5504cc480.csv), 183 measurements. Proposed fixes and acceptance tests are drafts, not claims that they already work.
