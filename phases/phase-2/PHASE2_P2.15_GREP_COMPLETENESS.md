# CLI and API: grep that says whether it finished, and can continue

Status: implemented (2026-11-21), pass 3 included. Live acceptance passed on the local stack (2026-11-21): 10 of 10 checks, default budgets, with a fixture of about 280 MiB. From [problem 009](../../specs/problems/009-whole-repo-grep-is-partial.md).
Depends on: [P2.6](PHASE2_P2.6_GREP_FULL_TEXT_SEARCH.md) (`POST /grep`, budgets, the summary), [P2.11](PHASE2_P2.11_SHELL_ERGONOMICS.md) (exit codes 0, 1, 2). Amends P2.6 D2 (exit code) and D5 (a budget stop is resumable). Single-file `PATH` is [problem 010](../../specs/problems/010-single-file-grep-misses.md) and is not in this subphase.

## Why

Measured on 2026-11-21 against `instinct`: the time budget stops the scan, the summary says `truncated: true`, and the process still exits 0 when any hit was printed. A script reads that as "done". A truncated run with no hits exits 1, which `grep(1)` defines as "searched everything, nothing found".

## Decisions

### D1 — Exit code

| Result | Exit |
|---|---|
| finished the file list, at least one match | 0 |
| finished the file list, no match | 1 |
| `-m N` reached | 0 |
| a budget stopped it (`truncated: true`), with or without hits | 2 |
| bad usage or error | 2 |

Hits found before the stop are still printed. Exit 2 is the signal a caller cannot miss. `truncated` already says the same thing in JSON. `-m` stays `truncated: false`, as in P2.6.

### D2 — Resume

On a budget stop the summary adds `resume: {commit, path, line}`. `commit` is the snapshot that was scanned. `path` is the file to read next, inclusive. `line` is how many lines of that file are done; the next call starts at the next line and does not return the lines already done. A hit that did not fit in this call is not done, so the next call returns it. A stop before any line of `path` was scanned uses `line: 0`. The next call sends `resume` and the same pattern and flags, on that commit. The cursor holds no secret. Every call is authorized on its own.

## Acceptance

- A fixture larger than one budget, with the only hit in the last file: `grep` exits 2 and the summary has `resume`. The same fixture with the marker nowhere also exits 2.
- A follow-up call with that `resume` reaches the end. The hit case exits 0 and includes the last-file hit. The no-hit case exits 1.
- `-m 5` on a fixture with more than 5 hits exits 0 and prints 5, with `truncated: false` and no `resume`.
- A file with more hits than the match budget: the first call exits 2, and `resume.line` stops before the hit that did not fit. The next call does not repeat the hits already returned, returns that hit, and moves `line` forward. Following `resume` reaches the end of the file.

Pure logic (exit-code mapping, cursor) has vitest tests with no services. The route is checked on the `infra/lakefs` compose stack.

## Dropped

An index. P2.6 chose a scan.

A raised default timeout. It does not change the cost per file.

A `--partial-ok` flag. That is the failure in problem 009.

A stored cursor id. The cursor is a position in a fixed snapshot.

A `complete` or `limit_reached` field. Exit code plus the existing `truncated` flag already say this.

Skipping the rest of a file that exceeded the match budget. Those hits are lost, which is the failure in problem 009. `line` is on the cursor instead. A stop with `line: 0` still rereads that file from the top.

The CLI looping by itself (`--max-calls`, a base64 token, a merged summary). The caller sends `resume`.

Read-ahead. Speed, not whether the run finished. Revisit if one call still cannot cover a real repo.

Context lines and byte-ranged `cat`. Problems 015 and 016.

## Implementation notes (2026-11-21)

- **The resume start is inclusive, and lakeFS `after` is not.** The listing starts just below `path` (`listAfter`) and keeps the paths at or after it (`atOrAfter`, in lakeFS byte order). A resumed call does not list the prefix from the top.
- **The CLI flag is `--resume COMMIT:PATH`.** A commit id has no colon; a path may, so the line is not a third colon field. When `line` is not 0 the printed command adds `--line N`, and `--json` passes `resume` through. `--line` without `--resume` is a usage error.
- **The first file of a call is always read.** A byte budget smaller than one file cannot stall a resume.
- A resumed call's `files_skipped` counts only the files that call skipped.

## Changelog

| Pass | Date | Status | Change |
|------|------|--------|--------|
| 1 | 2026-11-21 | draft | Completion contract, resume cursor, exit 2 on a budget stop, CLI auto-continue, read-ahead. |
| 2 | 2026-11-21 | draft | Cut to exit 2 and a `{commit, path}` resume. Dropped extra summary fields, the CLI loop, and read-ahead. |
| 3 | 2026-11-21 | draft | `resume` gains `line`. A path-only cursor loops on a file with more hits than the match budget. |
