# Help advertises --space everywhere, but file commands reject it

Status: DRAFT, 2026-11-21. Author: instinct.

## Situation
The installed help says --space works everywhere. Fresh live checks of ls --space rift-code, cat --space rift-code and branch list --space rift-code all fail with usage exit 2. RIFT_SPACE=rift-code works. packages/cli/src/cli/remote.ts parses these commands without a space flag, while account/auth commands have their own support.

## Why it hurts
The documented way to choose the account/space fails on common reads. Agents may fall back to an unintended saved default when repairing the command.

## What would help
Normalize global --space before dispatch, or remove the universal claim and document the supported alternative consistently. Prefer one explicit, testable space-selection precedence across commands.

## Acceptance tests
Run ls, cat, branch list, put and grep with two configured spaces and an explicit --space. Each must target that space regardless of saved default; test both documented flag positions or reject unsupported positions clearly.

## Evidence and scope
Rechecked against live CLI/API build `src-ebd5504cc480` and source `rift-code/instinct` at `f9bf222c7c7874225b6417c31398811546e925d63b465499dc11d465bd3906cd` unless a paragraph explicitly identifies the earlier benchmark. Raw timings: [2026-11-21 benchmark CSV](benchmarks/2026-11-21-src-ebd5504cc480.csv), 183 measurements. Proposed fixes and acceptance tests are drafts, not claims that they already work.
