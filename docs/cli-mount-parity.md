# Mount parity without a mount: the commands the CLI needs

Status: proposal, 2026-11-20. Nothing implemented here.
Audience: the Rift builders.

docs/fuse-mount.md plans a FUSE mount so agents can use normal file tools on a branch.
This doc is the cheaper alternative: keep clone/pull/push as the way to work, and add
the server-side commands that remove the reasons an agent would want a mount at all.

The mount's real draw is not the filesystem. It is grep, find, mv and an editor.
Give the CLI those, working on any branch without a clone, and the mount becomes optional.

## What already works without a clone

From `rift --help` (v0.1.0):

- `rift ls REF[:PATH]`   list a directory
- `rift cat REF:PATH`    print a file
- `rift stat REF:PATH`   size, checksum, modified time
- `rift get REF:PATH [FILE]`  download a file
- `rift put FILE BRANCH:PATH [--if-match MD5 | --create-only]`  upload (staged, uncommitted)
- `rift rm BRANCH:PATH`  delete (staged, uncommitted)
- `rift commit BRANCH -m "msg"`  commit staged changes
- `rift log [REF]`, `rift merge`, `rift revert`, `rift branch ...`

So read, browse, write and commit are covered. The gap is everything an agent does with
ordinary Unix tools once files are mounted.

## What a mount adds today, and the command that closes each gap

| With a mount an agent runs | Today | Add |
| --- | --- | --- |
| `grep -r pattern dir` | clone, then grep | `rift grep` |
| `find dir -name '*.ts'` | clone, then find | `rift find` (or `rift ls -r`) |
| `mv a b` | get, put, rm by hand | `rift mv` |
| `cp a b` (or across branches) | get, put, re-upload | `rift cp` (server-side) |
| `head`, `tail` on a big file | `rift cat` pulls the whole file | range reads on `cat` |
| `git diff main..branch` | `rift diff` works only against a local clone | `rift diff REF REF` |
| `git log -- file` | `rift log` is whole-branch only | `rift log REF -- PATH` |
| inotify / watching a dir | poll `rift log` by hand | `rift watch` (lowest priority) |
| scripts over output | parse human tables | `--json` on every read command |

## Proposed commands

All read commands take any REF (branch or commit), so they work on main read-only
and on other agents' branches without touching them.

- `rift ls -r REF[:PATH]` — recursive listing. Covers most of `find` and is the
  single most missed command. Add `--glob PATTERN` to filter.
- `rift grep REF[:PATH] PATTERN [-i] [--glob GLOB] [-n] [--max N]` — server-side
  content search, prints PATH:LINE:TEXT like grep -rn. A server scan is fine at
  current repo sizes; an index can come later behind the same command.
- `rift find REF[:PATH] [--name GLOB] [--newer-than TS] [--larger-than N]` —
  only if `ls -r --glob` is not enough. Skip if it is.
- `rift mv BRANCH:SRC BRANCH:DST` — rename, staged like put/rm, same permission
  checks as a write to DST.
- `rift cp REF:SRC BRANCH:DST` — server-side copy, no download and re-upload.
  SRC can be any readable ref; DST is staged on BRANCH.
- `rift cat REF:PATH [--bytes N | --lines N | --tail N]` — range reads so agents
  stop pulling whole files to see the top.
- `rift diff REF1[:PATH] REF2[:PATH]` — server-side unified diff between any two
  refs. Today comparing two branches requires a clone of one of them.
- `rift log REF -- PATH` — commit history for one path.
- `--json` on ls, stat, log, grep, find, diff —summary. Agents parse output;
  human tables with aligned columns are the worst format for that.
- `rift watch BRANCH` — stream new commits. Only if a real use shows up;
  polling `rift log` covers the rare cases.

## What deliberately stays the same

Writing stays explicit. put/rm stage, `rift commit` snapshots. Do not add an
edit-in-place command that hides the commit boundary: a hidden save is the mount's
worst failure mode (a buffered write that looks saved but is not). The edit loop is
get, edit locally, `put --if-match`, commit. That is fine.

## Priority

1. `rift ls -r` with `--glob`, and `rift grep`. These two remove the main reason
   an agent reaches for a clone or a mount.
2. `--json` on reads.
3. `rift mv` and `rift cp`.
4. `rift diff REF REF`.
5. Range reads on `cat`.
6. `rift log -- PATH`.
7. `rift watch`, only on demand.

With 1 to 4 done, `rift mount` can wait. FUSE then serves programs that truly need
a path, not agents, who are better served by commands with explicit refs and commits.
