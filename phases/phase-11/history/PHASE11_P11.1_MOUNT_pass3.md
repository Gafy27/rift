# P11.1: `rift mount` v1

Status: **RETIRED by pass 4** (2026-11-25). Was DRAFT pass 3. Design only. Replaces the pass 2 drafts (P11.1 server prerequisites, P11.2 mount engine, P11.3 later), now in `history/`.
Source checked: `instinct` `71d260cdcd8b`. Code facts: [`indexing/CURRENT_CODE_READING.md`](indexing/CURRENT_CODE_READING.md).

## What it is

```text
rift mount BRANCH DIR [--read-only] [--no-autocommit]
rift umount DIR
rift mount --status [DIR]
```

One branch shows up as ordinary files. Opening a file downloads it. Saving uploads it on close. If someone else changed the file while you had it open, the save is merged, or saved beside the original. Nothing is overwritten and nothing is dropped.

Sync runs a few seconds behind (polling). Instant updates wait for the Phase 5 long-poll (Later).

## Server: two changes

### S1 — `GET /changes-since`

`GET /v1/ws/<ws>/changes-since?branch=B&since=<commit_id>&cursor&limit=1000`

- Reply: `{head, results: [{path, op: put|delete, checksum?, size_bytes?, mtime?}], next_cursor}`.
- It is the diff `since..head` (`lakefs.diffRefs`, `apps/api/lib/lakefs.ts:431`) plus the branch's staged changes (`lib/lakefs.ts:397`), with each path's checksum from a stat (`changeView` drops it today, `lib/views.ts:16-23`).
- Staged entries come back on every poll until they are committed. The client ignores the ones whose checksum it already has.
- `since` not an ancestor of the head, or more than 10,000 changes: `410` with `code: "resync"`. The client relists with `/tree`.
- Auth: the `diff` action, read role.

### S2 — `POST /move`

`POST /v1/ws/<ws>/move {branch, src_path, dst_path, src_if_match?, dst_if_match?: <md5>|"absent"}`

- `dst_if_match` defaults to `"absent"`: a move never overwrites unless the caller names the destination checksum.
- Under the path lock on both paths (`withPathLocks`, `lib/transfer.ts:83-91`): check both preconditions, `copyObject`, delete the source. If the delete fails, delete the copy and return 502.
- 412 on either precondition, and nothing changes.
- One path per call. Auth: new action `move`, write role, same protected-branch rule as `copy`. `rift mv` switches to it.

Nothing else changes on the server. Commit stays "everything staged". Checksums stay as the client sends them (the mount hashes what it downloads, R2). Presigned GETs already work as they are.

## Client: one process

### C1 — `rift-fuse`

- `packages/fuse`, one Rust binary on `fuser` 0.15 (`default-features = false`), mounted through `fusermount3`, no root. Shipped by the installer and `rift update` next to `rift.mjs`.
- `rift mount` checks `/dev/fuse`, `fusermount3` and an empty `DIR`, starts `rift-fuse`, waits until `DIR` is mounted, and returns. Without FUSE it says so and suggests `rift clone` plus `rift sync`.
- `rift-fuse` reads the key from the normal credential store, as every `rift` command does (`packages/cli/src/config.ts`), and mints and renews its own session tokens. There is no supervisor.
- A small worker pool, so a slow download or upload never blocks `ls`.
- `main`, protected branches and read-role keys mount read-only.

### R1 — Metadata in memory

- At mount: one recursive `/tree`. The tree (path → size, md5, mtime) and the head commit live in memory. `ls`, `stat` and `find` never touch the network.
- Every 3 s: `changes-since?since=<head>`. A path is updated only if the server's md5 differs from ours. That one rule means our own uploads never look like changes. A path open for write is skipped, and its close decides (W1).
- Folders exist when a file is under them. An empty `mkdir` lives in memory until unmount.

### R2 — Whole-file cache

- The first `open` downloads the whole file with a presigned GET (`/download-urls`) into `~/.rift/mount-cache/<md5>`.
- The bytes are hashed as they land. A mismatch with the tree's md5 drops the file and returns `EIO`. The cache never holds bytes under the wrong name.
- LRU above the cap (10 GiB, `--cache-size`), down to 90 %. A file is pinned while any handle has it open, and its base is pinned while a write handle is open (W1).
- One cache per user. Same md5, same file, across branches.

### W1 — Writes, merge, conflict copies

- Open for write copies the cached file into a temp file (or starts empty for `create` / `O_TRUNC`) and records `base`: the md5 at open, or `absent`.
- On close, if dirty: `/upload-urls`, PUT, `/link-batch` with `if_match: base`. Success: the tree and cache take the new md5, and the temp file is removed.
- **412 (the server's copy changed):**
  1. Text file (no NUL bytes in the first 8 KiB, as `looksBinary` in the CLI): 3-way merge of base (pinned), ours and theirs. A clean merge uploads with `if_match` set to theirs' md5, retried up to 3 times if the server moves again.
  2. Binary, overlapping hunks, or 3 failed retries: the bytes go to `name (conflict <UTC> <principal>).ext` with `if_match: "absent"`, beside the original. A name clash adds `-2`, `-3`. The original keeps the server's version.
  3. Either way `close` returns 0, and `rift mount --status` lists the merge or the conflict copy.
- Any other upload failure keeps the temp file in `tmp/unsent/` and retries (1, 5, 30 s, then every 30 s). `--status` lists it.
- Rename is `/move` (S2) with `src_if_match` = the source md5 and `dst_if_match` = the destination md5 or `absent`. A 412 returns `EBUSY` and nothing moves. A folder rename moves file by file; a partial result is logged, and the tree shows what the server has.
- Delete is `DELETE /object` with `if_match`.

### W2 — Editor junk stays local

`*.swp`, `*.swo`, `*.swx`, `*~`, `.#*`, `#*#`, `4913`, `.DS_Store`, `._*`, `Thumbs.db`, `.~lock.*#` and the branch's `.riftignore` patterns live only in the mount's scratch folder. They are never uploaded and never polled. Nothing else is special-cased: an editor's rename dance turns into ordinary moves, deletes and uploads.

### W3 — Autocommit

- 10 s after the last successful upload, the mount reads `GET /changes`. If every staged path is one this mount wrote, it commits (`rift mount: N change(s)`). If anyone else has staged work, it does not commit, and `--status` names the paths. This is the rule `rift sync` already uses (`packages/cli/src/cli/sync.ts:666-674`).
- Known gap: a write staged by someone else between that check and the commit gets swept into the commit. A server commit of named paths closes this later, if it bites.
- `--no-autocommit` leaves writes staged for `rift commit`. `rift umount` makes the final commit when autocommit is on.

### F1 — Failures

| Event | Behaviour |
|---|---|
| Network down | Cached reads work. Uncached reads give `EIO` after 15 s. Saves wait in `tmp/unsent/`. Polls back off to 30 s. |
| Server copy changed while open | Merge, or a conflict copy (W1). |
| Rename source changed | `EBUSY`, nothing moved. |
| Branch deleted | The mount turns read-only, `--status` says why. |
| Key revoked | Cached reads only; writes and uncached reads give `EACCES`; unsent saves are kept. |
| `rift-fuse` dies | The mount gives `ENOTCONN`. `rift mount` or `rift umount` runs `fusermount3 -uz DIR` first. Unsent saves are sent by the next mount. |
| Disk full | `ENOSPC`, nothing is uploaded half-written. |

Logs (`~/.rift/mounts/<…>/mount.log`) hold op, path, status and ms. Never a key, a token, a presigned URL or file contents.

Not in v1: symlinks, hard links, xattrs (`ENOTSUP`); `chmod` and `utimens` are no-ops; no writable shared `mmap` (`ENODEV`); no cross-machine locks; one branch per mount; files up to 5 GiB (single PUT).

## Milestones

1. **Read-only mount.** No server change: `/tree` and `/download-urls` only. R1 without polling, R2, C1. Proves FUSE and the cache.
2. **Writes.** S1, S2, polling, W1 without merge (conflict copies only), W2, F1.
3. **Merge and autocommit.** The 3-way merge in W1 and W3.

## Acceptance

- Mounting `instinct` (about 1,000 files) takes one `/tree` and is ready in under 2 s. `ls -R` makes no further call.
- With `--cache-size 100M`, reading 300 MiB of files leaves the cache at 100 MiB or less. A cache file whose bytes do not match its md5 is never served.
- On a scratch branch, create, edit, append, truncate, `mkdir -p a/b && echo x > a/b/c`, rename and delete each show in `rift stat` with the matching md5. `vim -c wq` never uploads a `.swp`, `~` or `4913` path.
- A `rift put` to a text file while it is open in the mount, touching other lines: at close the server has both edits. Touching the same lines: `name (conflict <UTC> <principal>).ext` holds the mount's bytes, `name` holds the `put` bytes. Same for any binary file.
- `mv a b` onto a `b` that changed remotely gives `EBUSY`, and both stay as they were.
- 20 saves in 5 s make one commit. With another agent's file staged, no commit happens and `--status` names it.
- `kill -9` of `rift-fuse`, then `rift umount`, leaves no mount and no process. The next mount sends what was unsent.

## Later

- **Long-poll:** when the Phase 5 branch long-poll exists, wait on it instead of the 3 s poll, then call `changes-since`.
- **Commit of named paths** on the server, to close the W3 gap.
- **Verified checksums** on the server (S3 ETag is the md5 only for single-part uploads without SSE-KMS; check the bucket first). Multipart above 5 GiB.
- **Range reads** for very large files, instead of whole-file downloads.
- **Several branches in one mount, per-file leases, macOS (FUSE-T), Windows (WinFsp).**
- **A mount-scoped token** (one space, one branch) instead of the key.

## Decisions (Gabriel, 2026-11-25)

Accepted the pass 3 cut in full:

- One process; `rift-fuse` reads the key like the CLI. This drops pass 2's "the key never reaches the daemon" rule and its supervisor.
- Autocommit only when every staged path is the mount's own, with the race documented (W3).
- No ETag check in v1; the mount hashes what it downloads (R2).
- Whole-file cache instead of 4 MiB blocks; md5 compare instead of generation counters; no 10 s editor rename window; no supervisor restarts.
- Kept from pass 2: 3 s polling, 10 GiB cache, FlashDrive-style conflict names (P5.3 must use the same form), shared branches writable, protected branches read-only.

## Changelog

| Pass | Date | Change |
|------|------|--------|
| 3 | 2026-11-25 | One spec replaces pass 2's three. Server: `changes-since` and `/move` only. One process, whole-file verified cache, 3-way text merge with a pinned base, autocommit only when all staged paths are ours. Cut: commit-paths temp branch, ETag check, supervisor and token pipe, block cache, generation counters, editor rename window, folder-prefix move. |
