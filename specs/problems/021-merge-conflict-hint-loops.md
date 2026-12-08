# Merge-conflict recovery suggests another conflicting merge

Status: DRAFT, 2026-11-21. Author: instinct.

## Situation
The current merge error handler in packages/cli/src/cli/remote.ts recommends reversing source and destination first, then pulling, fixing and retrying. The benchmark produced a symmetric same-path conflict: the reverse merge conflicts too, before any usable resolution state is created. The merge itself safely preserved the destination.

## Why it hurts
The safety behavior is good, but its recovery instructions can trap an agent in repeated 409 responses rather than producing a resolvable working copy.

## What would help
Give an executable resolution procedure for server-side branch conflicts, with a supported way to materialize both sides/base and record the resolved result. If the CLI cannot do that yet, state the limitation rather than suggesting the reverse merge as a universal fix.

## Acceptance tests
Create diverged edits to the same path, follow the printed procedure exactly, resolve, then retry successfully. Verify neither branch changes before explicit resolution. Test add/add and delete/modify as well as edit/edit.

## Evidence and scope
Rechecked against live CLI/API build `src-ebd5504cc480` and source `rift-code/instinct` at `f9bf222c7c7874225b6417c31398811546e925d63b465499dc11d465bd3906cd` unless a paragraph explicitly identifies the earlier benchmark. Raw timings: [2026-11-21 benchmark CSV](benchmarks/2026-11-21-src-ebd5504cc480.csv), 183 measurements. Proposed fixes and acceptance tests are drafts, not claims that they already work.
