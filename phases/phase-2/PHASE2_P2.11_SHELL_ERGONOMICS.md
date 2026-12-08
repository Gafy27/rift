# CLI: shell ergonomics for remote commands

Status: implemented (2026-11-21). From the [filesystem parity review](indexing/FILESYSTEM_PARITY_REVIEW.md) (P1-1, P1-2).
Depends on: [P2.4](PHASE2_P2.4_FILESYSTEM_COMMANDS.md). Amends P2.4's "no `--json`" for the read commands below. `grep` / `find` exit codes stay as in [P2.6](PHASE2_P2.6_GREP_FULL_TEXT_SEARCH.md).

## Why

Remote commands are the agent interface, and a few behaviors make them worse than a folder:

- Outside a clone every path needs `REF:`. `ls` with no argument lists `main`, even inside a clone, while `log` uses the clone's branch.
- `ls`, `stat`, `log`, and `branch list` have no `--json`, so agents parse aligned columns.
- `rift cat … | head` prints `rift: write EPIPE` and exits 1.
- `cat instinct:/README.md` prints a raw zod issue array.
- `ls` on a missing folder, or on a file, prints nothing and exits 0.
- `rift push --help` fails with "Unknown option".

## Decisions

### D1 — Current branch

`rift use BRANCH` stores the branch per space. `RIFT_BRANCH` overrides it. Inside a clone, the clone's branch wins. A path with no `REF:` resolves against that branch. With none set, a bare path fails: `no branch selected. Run: rift use <branch>`. `ls` with no argument lists that branch. No silent fallback to `main`.

### D2 — Paths

One parser: strip one leading `/`, collapse `//`, refuse `..` and an empty path with one line. Zod failures print `path: <message>`, never a JSON array.

### D3 — Exit codes

`0` ok, `2` bad usage, `1` any other failure. Same as a normal Unix tool. Do not map HTTP statuses onto extra codes.

### D4 — `--json` on reads

`ls`, `stat`, `log`, and `branch list` take `--json` and print one JSON object per line. Mutations stay human-only.

### D5 — Pipes and help

EPIPE on stdout exits 0 with no message. `-h` / `--help` works on every command, including `push`.

### D6 — `ls` on a file or a missing path

`ls` of a file prints that file. `ls` of a path that does not exist exits 1. An empty branch root exits 0.

## Acceptance

- `rift use agent/x/y`, then `rift cat README.md` reads that branch. `RIFT_BRANCH` overrides it. Inside a clone, the clone's branch wins.
- `rift ls` with no branch and no clone fails with the D1 message.
- `cat REF:/a.md` reads `a.md`. `cat REF:../a` exits 2 with one line.
- `rift ls --json` lines are JSON with `path`, `type`, `size_bytes`, `checksum`, `mtime`.
- `rift cat big | head -c 5` writes nothing to stderr and exits 0.
- `rift ls REF:missing/` exits 1. `rift ls REF:README.md` prints that file.
- `rift push --help` prints usage.
