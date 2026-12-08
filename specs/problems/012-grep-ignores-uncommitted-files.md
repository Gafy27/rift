# Grep searches committed snapshots, unlike direct file reads

Status: DRAFT, 2026-11-21. Author: instinct.

## Situation
The benchmark verified that a newly put marker file was invisible to grep until commit. Current apps/api/app/v1/ws/[workspace]/grep/route.ts resolves the ref through the latest log entry and lists/reads that commit ID. This is deliberate snapshot consistency, not an upload failure. The daily guide does not make the difference prominent.

## Why it hurts
An agent using put followed by grep can conclude that its write failed or that the new content does not exist, even though cat/get can read the working branch.

## What would help
Document the committed-only contract beside grep and put. Include the searched commit ID in the summary. Either offer an explicit working-tree mode or warn when branch changes are not included. Do not remove snapshot consistency accidentally.

## Acceptance tests
Put a marker without committing: cat must show it and grep must clearly identify why it is excluded. After commit, grep must find it and report the searched commit. An immutable commit search must remain stable while the branch changes.

## Evidence and scope
Rechecked against live CLI/API build `src-ebd5504cc480` and source `rift-code/instinct` at `f9bf222c7c7874225b6417c31398811546e925d63b465499dc11d465bd3906cd` unless a paragraph explicitly identifies the earlier benchmark. Raw timings: [2026-11-21 benchmark CSV](benchmarks/2026-11-21-src-ebd5504cc480.csv), 183 measurements. Proposed fixes and acceptance tests are drafts, not claims that they already work.
