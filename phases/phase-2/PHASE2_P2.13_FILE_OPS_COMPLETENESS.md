# CLI and API: file commands

Status: draft (pass 2, 2026-11-21). From the [filesystem parity review](indexing/FILESYSTEM_PARITY_REVIEW.md).
Depends on: [P2.4](PHASE2_P2.4_FILESYSTEM_COMMANDS.md) (base commands; this adds `head` and `tail` where that doc says no byte range), [P2.9](PHASE2_P2.9_WRITE_INTEGRITY.md) (the per-path lock), [P2.8](PHASE2_P2.8_SERVER_SIDE_EDIT.md) (4 MiB cap). `find` and `grep` stay in [P2.6](PHASE2_P2.6_GREP_FULL_TEXT_SEARCH.md). Exit codes stay as [P2.11](PHASE2_P2.11_SHELL_ERGONOMICS.md): 0, 1, or 2.

## Why

These are the file operations an agent expects, and today each is missing or takes N calls:

- `rm` of a folder is 404, and `rm` of a folder path with a slash is 400. 20 sequential `rm` took 3.4 s.
- `mv` is a copy and then a delete, two client calls. A failure between them leaves both paths. The destination is overwritten with no check. `cp --create-only` is parsed as a path.
- `cat` reads the whole object. `rift grep … | head` is a local pipe: EPIPE is already quiet (P2.11). There is no remote `head` or `tail`, so the start or end of a large file still downloads the file.
- Append is `cat` plus `put`: two full transfers, and racy.
- `ls` prints size and path only. The tree listing already has checksum and mtime. `stat` of a folder is 404.

## Commands

`ls`, `cat`, `head`, `tail`, `stat`, `cp`, `mv`, `rm`, `put`, `append`, `find`, `grep`.

`find` and `grep` are unchanged. `put`, `cat`, and `stat` of a file stay as they are, plus the decisions below.

## Decisions

### D1 — `mv` is one call on a branch

`POST /move` takes `{branch, src_path, dst_path, if_match?}`. It requires `copy`. That rule is the same as `object_delete`. No new action.

The route locks both paths in path order, with the same lock as P2.9. It checks that the source exists and that the destination matches `if_match`, copies, then deletes the source. If the source delete fails, it deletes the new path and returns 502. A move across branches stays `cp` then `rm` on the client.

### D2 — Destination precondition on `cp` and `mv`

`--create-only` and `--if-match MD5` apply to the destination, not both. `--create-only` sends `if_match: "absent"`, as `put` does. `/copy` gains `if_match` and takes the P2.9 lock on the destination.

### D3 — Recursive `rm`, `cp`, `mv`

**`rm -r` is now designed in [P2.17](PHASE2_P2.17_RECURSIVE_RM.md), which replaces this section for `rm`.** The rest of this section covers `cp -r` and `mv -r`.

`-r` is a prefix. One call handles up to 1,000 paths: `objects/delete` for `rm -r`, and a copy per object for `cp -r` and `mv -r` (then the source delete for `mv`). The CLI repeats the call until the prefix is done. lakeFS calls inside a request stay at a small fixed concurrency.

The response is `{done, failed:[{path, reason}]}`. Not a transaction. A failed item is reported and the rest continue. Nothing is committed until `rift commit`.

### D4 — `head` and `tail`

`rift head [-n N | -c N] REF:PATH` and `rift tail [-n N | -c N] REF:PATH`. The default is `-n 10`. Passing both `-n` and `-c` is exit 2.

`-c`, and `tail -c`, send `Range` on the presigned GET. `head -n` reads from the start and stops after N newlines. `tail -n` ranges from the end until it has N lines. No API change. `cat` stays a whole-file read.

### D5 — `rift append`

`POST /append` takes `{branch, path, content_base64, if_match?}`. It requires `link`. No new action. The route always takes the P2.9 lock, because it reads the object, appends, and links. A missing file is created. Text or binary. The result is at most 4 MiB; over that the answer is 413 and nothing is written. The bytes are not written to the audit row or to logs.

`rift append BRANCH:PATH FILE|-`.

### D6 — `ls -l` and `stat` of a prefix

`ls -l` prints `size  mtime  checksum  path`. `stat` of a file gains `type: "file"`. `stat` of a prefix that has a child returns `type: "dir"`. A missing path stays an error.

## Acceptance

- `mv a b` onto an existing `b` with `--create-only` exits 1 and both files are unchanged. If the source delete fails, the new path is removed and only `a` remains.
- `cp --create-only` onto an existing path exits 1, and nothing is written.
- `rm -r REF:dir` removes every path under `dir/`. Up to 1,000 paths are one API call. `ls` then shows no `dir/`.
- `head -c 100` of a 50 MiB file transfers about 100 bytes. `tail -c 10` prints the last 10 bytes. `head` with no flags prints 10 lines and stops.
- 10 concurrent `append`s of one line each leave 10 lines, none lost.
- `ls -l` shows mtime and checksum. `stat` of a prefix that has a child is `type: "dir"`.

## Dropped

`--yes` past 10,000 paths. The CLI already loops in chunks of 1,000. No confirmation prompt.

A child count on `stat` of a directory. A count of the first page is wrong once there is another page.

`cat --range`, `--bytes`, `--tail`, and `--lines`. `head` and `tail` are the commands.

A `create_only` field next to `if_match`. Create-only is `if_match: "absent"`.

Exit code 3. A conflict is exit 1.

`mkdir` and `rmdir`. A folder is a prefix that contains a file.

`chmod` and `chown`. Objects have no mode or owner.

`ln`. A symlink is not stored.

`touch`. An empty file is `put`. mtime is not settable.

`du`, `df`, and `wc`. Those numbers come from `ls`, `stat`, or the file text.

## Changelog

| Pass | Date | Status | Change |
|------|------|--------|--------|
| 1 | 2026-11-21 | draft | Atomic move, destination checks, recursive ops, cat ranges, append, `ls -l`. |
| 2 | 2026-11-21 | draft | `head` and `tail` replace the cat range flags. Cut `--yes`, the directory child count, exit 3, and the POSIX commands the store cannot represent. |
