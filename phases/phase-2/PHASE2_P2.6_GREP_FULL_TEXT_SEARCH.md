# CLI: `rift find` and `rift grep` on the server

Status: implemented (2026-11-21), live acceptance pending. Offline checks pass: typecheck, unit tests, `next build`. The live run against `infra/lakefs` needs a key and is not done. Split out of the pass 1 draft of P2.3 ([`history/`](history/PHASE2_P2.3_AGENT_MOUNT_PARITY_pass1.md)). `find` and `grep` moved here from [P2.4](PHASE2_P2.4_FILESYSTEM_COMMANDS.md).
Amended by [P2.15](PHASE2_P2.15_GREP_COMPLETENESS.md) (2026-11-21): a budget stop exits 2 and carries a resume cursor, and D2's exit codes and summary change to match.
Depends on: the `read` action in `packages/shared/src/policy.ts`, `listObjects` and the presigned-read path in `apps/api/lib/lakefs.ts`. The API runs on ECS, so `POST /grep` streams and the engine is a native RE2 addon.

## Why

To search 573 KiB an agent has to clone the whole space. `find` matches file names. `grep` matches the text inside files. Both run on the server and return kilobytes. `grep` is a scan over the files at a ref, not an index, so there is no build step and no staleness.

`grep` is the one place the API reads object bodies. Everywhere else bytes go straight to S3 through presigned URLs. So that route needs hard budgets, and a regex engine that cannot be made to stall. `find` only lists paths.

## Decisions

### D1 — `find` matches names

`rift find REF[:PATH] [--glob PATTERN]` prints one path per line under that prefix. The glob is the whole search: it matches file names and does not open files. A pattern without `/` matches a name at any depth. A pattern with `/` is anchored at `PATH`.

`GET /tree` gains `glob`. The server lists with `listObjects` and filters. No regex engine and no scan budget. `--json` prints one object per line: `path`, `type`, `size_bytes`, `checksum`, `mtime`.

### D2 — `grep` command

`rift grep PATTERN REF[:PATH]` searches file contents. `PATTERN` is matched against the text inside files, with `-i`, `-n`, `-l`, `-F` (fixed string), and `-m N` (stop after N matches). `--glob` uses the same name rules as `find` and only chooses which files are opened. It is not a search. Output is `path:line:text`, or only paths with `-l`. A `REF` that is a branch is resolved to a commit id first, so one run reads one snapshot. Context lines (`-A/-B/-C` and the `--` separator) are a later ticket.

Exit code: 0 with matches, 1 with none, 2 on error, as `grep(1)`. This differs from the rest of the CLI, which exits 1 on any error.

`--json` prints one object per line: `{"type":"match","path","line","text"}` for each hit, then `{"type":"summary","files_scanned","files_skipped","matches","truncated"}`. With `-l`, a match object has `path` only. Key stability is in [phases/README.md](../README.md).

### D3 — `POST /grep`

Body: `{ref, pattern, path?, glob?, flags}`. The response is NDJSON, one `match` object per hit, then one `summary`. The summary lists skipped files with a reason (`binary`, `too_large`). Results come in path order, so a run is repeatable. Action `grep` needs `read`.

### D4 — Linear-time engine

Patterns run on an RE2-semantics engine. A pattern with a backreference or lookaround returns 400 and names the construct. `-F` escapes the pattern and uses the same engine.

### D5 — Budgets

Per request: 256 MiB scanned, 4 MiB read per file, 1 000 matches, 20 s. A file over 4 MiB is skipped and counted, not truncated. A file with a NUL byte in its first 8 KiB is binary: skipped, counted, and never printed. Hitting any budget stops the scan and sets `truncated: true` with a reason. Each budget has an environment override.

### D6 — The pattern is not logged

The audit row records pattern length, flags, files scanned, and match count. It does not record the pattern or any matched text, since a pattern can carry a secret.

## Acceptance

- `find --glob` lists only paths whose names match, and does not read file bodies.
- `grep PATTERN` matches `PATTERN` against file text. `grep --glob` scans only the named files and does not match `PATTERN` against names.
- Results of `grep -i/-n/-l/-F` match `grep -rn` over a clone of the same fixture, for the same flags.
- `grep '(a+)+$'` against a 100 000-character `aaaa…b` line returns within the 20 s budget, and a normal run on the fixture returns in well under 2 s.
- A pattern with a backreference or lookaround returns 400 that names it.
- A binary file and a file over 4 MiB are skipped and counted in `summary`. A fixture over the match budget ends with `truncated: true` and exactly 1 000 matches.
- Exit codes are 0, 1, and 2 as in D2, and a command with a bad pattern prints nothing on stdout.
- The audit row contains no pattern.
- A read-only key can grep. No grep changes server or clone state.

Pure logic (output formatter, budget accounting) has vitest tests with no services. The route is checked against the `infra/lakefs` compose stack, since `apps/api` has no tests today.

## Dropped from pass 1

Gzip of the NDJSON stream. A server-side ripgrep (needs files on local disk). An index or ranked search. Backtracking `RegExp`. A WASM build of RE2. A 2-per-key concurrency cap. Context lines (`-A/-B/-C` and `--` between groups) wait for a later ticket.

## Implementation notes (2026-11-21)

Where the build had to pick, and the open questions. Each one is a choice to confirm, not a silent change.

- **`-n` is accepted and does nothing.** Line numbers are always in the output, as the output format above says.
- **`-m N` caps the hits for the whole request**, not per file as grep(1) does. Reaching it stops the scan with `truncated: false`, since the caller asked for it.
- **The ref is resolved with one `log(ref, 1)` call.** It returns the commit id and fails with 404 before the stream opens.
- **The summary has `skipped: [{path, reason}]` and `truncated_reason`** next to the counts. `rift grep --json` passes the summary through, so its keys are a superset of the spec's.
- **Compile errors name the construct and never echo the pattern.** RE2 can echo the whole pattern (`missing ): (a`), and the audit row stores the error text.
- **Glob matching is `minimatch` with `dot: true`.** A glob without "/" matches the name at any depth; with "/" it is anchored at PATH.
- **Object reads are sequential**: one presign and one GET per file. The "well under 2 s" acceptance on the 86-file fixture is not measured yet; if it misses, the next step is a small read-ahead window that keeps path order.
- **Open: PATH is a folder prefix only.** `grep PATTERN main:README.md` searches nothing. A single-file search would need one `stat` before the listing.
- **Open: which grep flavour the acceptance compares with.** RE2 syntax is not POSIX BRE, which is grep's default. The `grep -rn` comparison holds for patterns both accept, or it should use `grep -rnE` or `-P`.
- **Build:** `re2` is a native addon, so `serverExternalPackages` lists it, and the ECS build stage installs `python3 make g++` for the fallback compile. The image is not built here.

