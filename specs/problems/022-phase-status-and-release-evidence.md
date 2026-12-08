# Phase status and release evidence are stale or ambiguous

Status: DRAFT, 2026-11-21. Author: instinct.

## Situation
The benchmark inspected instinct at 8c0e2021b825 and correctly found old auth source there. Before this documentation write, instinct advanced to f9bf222c7c78 with 899 files and the commit description says phase 1 and 2 were implemented. It now contains memberships, agent sessions, rotation and the revised per-space P1.3. Its checked-in CLI bundle matches the served src-ebd5504cc480 bundle except the build-version substitution. Therefore the earlier broad claim that current source lacks those deployed features is no longer accurate. Phase READMEs still say designing and mix draft, implemented and live-acceptance-pending labels; older problems 001-008 describe historical states.

## Why it hurts
Readers cannot reliably distinguish an unimplemented design, implemented code, a deployed feature, and an acceptance test that actually passed. Historical benchmark findings can outlive a fast source update.

## What would help
Maintain a dated phase acceptance matrix with source ref, release build and evidence for each claim. Mark historical problem docs superseded or partially fixed, without erasing their original evidence. Separate observed, source-inspected and untested states. Do not mark rotation/reuse detection live-tested: the benchmark deliberately did not rotate the saved keys.

## Acceptance tests
For every phase item, identify the current implementation and deployed acceptance evidence or a specific missing check. Verify the source/build relationship at a recorded ref. Fresh auth/session code must not still be described as absent solely because an older ref lacked it.

## Evidence and scope
Rechecked against live CLI/API build `src-ebd5504cc480` and source `rift-code/instinct` at `f9bf222c7c7874225b6417c31398811546e925d63b465499dc11d465bd3906cd` unless a paragraph explicitly identifies the earlier benchmark. Raw timings: [2026-11-21 benchmark CSV](benchmarks/2026-11-21-src-ebd5504cc480.csv), 183 measurements. Proposed fixes and acceptance tests are drafts, not claims that they already work.
