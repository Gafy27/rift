# Merge can silently drop a file

Status: DRAFT, 2026-11-20.

## Situation
Observed 2026-11-20. `docs/agent-experience-problems.md` existed on branch `instinct`. On `main` the same file had been deleted in a later commit. Running `rift merge main instinct` printed only "Merged main into instinct" and the merge commit. No mention of the file. The file was gone from `instinct` afterward. Delete-vs-unchanged resolved to delete with no conflict and no report.

## Why it hurts
Silent loss is the worst outcome a version control system can produce. The merge output gave no hint that a file disappeared, so nothing prompted a review. Recovery meant knowing the old commit hash and reading the file out of history, which only worked because the deletion was noticed right away.

## What would help
- Merge output should list what it did: files added, changed and deleted, and from which side.
- Delete-vs-modified should be a conflict. Delete-vs-unchanged can still auto-resolve to delete, but it must be printed.
- `rift show COMMIT` (or `rift log` with a flag) should show a per-commit file change list, so any merge commit can be audited after the fact.

## Acceptance tests
- Merging a branch that deletes a file prints the deletion in the merge output.
- Delete-vs-modified stops with a conflict and a resolve path.
- `rift show <merge-commit>` lists added, changed and deleted files.

## Open questions
- Should merge print a full tree diff summary or only the changed paths?
