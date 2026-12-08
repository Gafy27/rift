# CLI: server file commands

Status: draft (pass 3, 2026-11-21).
Depends on the existing `ls`, `cat`, `put`, `rm`, and `stat`. No clone. Ignore and `--prune` do not apply. Writes stay uncommitted until `rift commit`.

`find` and `grep` are in [P2.6](PHASE2_P2.6_GREP_FULL_TEXT_SEARCH.md). No name filter, text search, byte range, watcher, `--json`, or `mkdir`. A folder exists when a file is in it.

## Commands

| Command | What it does |
|---------|----------------|
| `rift ls [-r] REF[:PATH]` | List one directory. `-r` lists every path under that prefix. |
| `rift cat REF:PATH` | Print a file. |
| `rift put FILE BRANCH:PATH` | Upload a file. Uncommitted. `--if-match MD5` or `--create-only`, not both. |
| `rift put - BRANCH:PATH` | Same, body read from stdin. |
| `rift rm BRANCH:PATH` | Delete a file. Uncommitted. |
| `rift mv BRANCH:PATH BRANCH:PATH` | Rename on the branch. Uncommitted. |
| `rift cp REF:PATH BRANCH:PATH` | Copy on the server. The bytes do not pass through the client. The new path is uncommitted. |
| `rift stat REF:PATH` | Size, checksum, modified time. |

## Acceptance

- `ls` lists one directory. `ls -r` lists every path under the prefix.
- `put -` writes the stdin bytes and prints the same uncommitted line as `put` from a file. `--if-match` and `--create-only` still apply.
- `mv` leaves the old path gone and the new path present, uncommitted. `cp` leaves both paths present, and the new path uncommitted.
- `rm` of a missing path fails. There is no `mkdir`.
