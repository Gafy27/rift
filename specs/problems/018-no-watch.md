# There is no watch command for branch changes

Status: DRAFT, 2026-11-21. Author: instinct.

## Situation
The current installed command dispatch has no watch verb. P2.14 remains a draft covering watch, metadata and large-file follow-up. This check establishes the missing CLI interface; it does not certify every proposed backend feature absent.

## Why it hurts
Agents have to poll log/tree or repeatedly pull to notice collaborators. Polling adds latency and repeated authentication and listing work.

## What would help
Provide a bounded change/watch interface with an explicit starting cursor or commit, reconnect semantics, and path/branch filters. Keep secrets and document bodies out of event metadata unless requested.

## Acceptance tests
Observe a committed change without re-listing the entire tree. Disconnect and reconnect from a cursor without loss or duplication ambiguity. Test quiet timeout, cancellation, revocation and branch deletion.

## Evidence and scope
Rechecked against live CLI/API build `src-ebd5504cc480` and source `rift-code/instinct` at `f9bf222c7c7874225b6417c31398811546e925d63b465499dc11d465bd3906cd` unless a paragraph explicitly identifies the earlier benchmark. Raw timings: [2026-11-21 benchmark CSV](benchmarks/2026-11-21-src-ebd5504cc480.csv), 183 measurements. Proposed fixes and acceptance tests are drafts, not claims that they already work.
