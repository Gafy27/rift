# P11.1: `rift mount` v1

Status: **DRAFT** (pass 4, 2026-11-25). Design only. Pass 3 is in `history/PHASE11_P11.1_MOUNT_pass3.md`.
Source checked: `instinct` `71d260cdcd8b`. Code facts: [`indexing/CURRENT_CODE_READING.md`](indexing/CURRENT_CODE_READING.md).

## What it is

```text
rift mount BRANCH [DIR]     # DIR defaults to ./BRANCH ("/" becomes "-"), created if missing
rift mount                  # list mounts: unsent saves, conflict copies, why read-only
rift umount DIR
```

No flags. The space is the current one (`rift use`), as for every command. One branch shows up as ordinary files. Opening a file downloads it. Saving uploads it on close. If someone else changed the file meanwhile, the save is merged, or saved beside the original. Nothing is overwritten and nothing is dropped.

Changes from others show up within a few seconds (polling).

## Server: three changes

### S1 — `GET /changes-since`

`GET /v1/ws/<ws>/changes-since?branch=B&since=<commit_id>&cursor&limit=1000`

- Reply: `{head, results: [{path, op: put|delete, checksum?, size_bytes?, mtime?}], next_cursor}`.
- It is the diff `since..head` (`lakefs.diffRefs`, `apps/api/lib/lakefs.ts:431`) plus the branch's staged changes (`lib/lakefs.ts:397`), with each path's checksum from a stat (`changeView` drops it today, `lib/views.ts:16-23`).
- Staged entries come back on every poll until they are committed. The client ignores the ones whose checksum it already has.
- `since` not an ancestor of the head, or more than 10,000 changes: `410` with `code: "resync"`. The client relists with `/tree`.
- Auth: the `diff` action, read role.

### S2 — `dst_if_match` on `/copy`

`POST /copy` takes an optional `dst_if_match: <md5>|"absent"`, checked under the path lock (`withPathLocks`, `lib/transfer.ts:83-91`). 412 on a mismatch, and nothing changes. Without it, `/copy` behaves as today.

No new route and no new action.

### S3 — Commit only if the staged set is what you expect

`POST /commit` takes an optional `expect: [{path, checksum | null}]` (`null` = a delete).

- Every route that stages a change (`put`, `link`, `link-batch`, `DELETE /object`, `copy`, `delete-tree`, `edit`, `revert`) takes a shared advisory lock on `[workspace, branch]` for its lakeFS call, conditional or not.
- A commit with `expect` takes that lock exclusively, reads `GET /changes`, and commits only if the staged set equals `expect` (same paths, same checksums). Otherwise `409` with `code: "foreign_staged"` and the extra paths. Nothing is committed.
- Without `expect`, `/commit` behaves as today.

lakeFS commits everything staged and stamps it with the caller's provenance (`lib/views.ts:63`), so this is the only way to stop a commit from publishing someone else's staged files under your name. `rift sync` has the same race today with a wider window (it checks at `sync.ts:666-674`, then uploads, then commits), so it switches to `expect` too.

Nothing else changes on the server.

## Client: one process

### C1 — `rift-fuse`

- `packages/fuse`, one Rust binary on `fuser` 0.15 (`default-features = false`), mounted through `fusermount3`, no root. Shipped by the installer and `rift update` next to `rift.mjs`.
- `rift mount` checks `/dev/fuse` and `fusermount3`, creates `DIR` if missing (it must be empty), starts `rift-fuse`, waits until `DIR` is mounted, and returns. Without FUSE it says so and suggests `rift clone` plus `rift sync`.
- `rift-fuse` reads the key from the normal credential store (`packages/cli/src/config.ts`) and mints and renews its own session tokens.
- A small worker pool, so a slow download or upload never blocks `ls`.
- The mount is read-only exactly when `packages/shared/src/policy.ts` denies this key writes on this branch. The mount adds no rule of its own; `rift mount` prints why.
- Cache size comes from the CLI config (zod, default 10 GiB). No flag.

### R1 — Metadata in memory

- At mount: one recursive `/tree`. The tree (path → size, md5, mtime) and the head commit live in memory. `ls`, `stat` and `find` never touch the network.
- Every 3 s: `changes-since?since=<head>`. A path is updated only if the server's md5 differs from ours, so our own uploads never look like changes. A path open for write is skipped; its close decides (W1).
- Folders exist when a file is under them. An empty `mkdir` lives in memory until unmount.

### R2 — Whole-file cache

- The first `open` downloads the whole file with a presigned GET (`/download-urls`) into `~/.rift/mount-cache/<md5>`.
- The bytes are hashed as they land. On a mismatch with the tree's md5 the download is retried once. If it still differs, the bytes are served from a temp file, not cached, and the mismatch is logged. (The server never checks client checksums, so a wrong one must not make a file unreadable.)
- LRU above the cap, down to 90 %. A file is pinned while any handle has it open, and its base is pinned while a write handle is open (W1).
- One cache per user. Same md5, same file, across branches.

### W1 — Saving

Every write path ends in one routine, **save(path, bytes, base)**:

1. Upload with `/upload-urls`, PUT, `/link-batch` with `if_match: base`. Success: the tree and cache take the new md5. Done.
2. **412** (the server's copy changed):
   - Server copy deleted: upload again with `if_match: "absent"`. An edit beats a delete.
   - Text (no NUL bytes in the first 8 KiB, as `looksBinary` in the CLI) and a base exists: 3-way merge of base, ours and theirs. A clean merge uploads with `if_match` = theirs, up to 3 tries.
   - Otherwise (binary, overlapping hunks, no base, 3 failed tries): the bytes go to `name (conflict <UTC> <principal>).ext` with `if_match: "absent"` (clash: `-2`, `-3`). The original keeps the server's version.
3. Any other failure: the bytes and their base go to `tmp/unsent/` and retry (1, 5, 30 s, then every 30 s). The next mount of the branch sends what is left.

The content merge is new: Rift has none today (`rift sync` decides per path in `plan.ts` and writes two-way markers, `sync.ts:97-118`; `rift put` refuses on 412). The server never sees two merges of one conflict: each `save` holds `if_match`, so a second client merges against the first one's result. Still, any later merger (P5.3, desktop) must give the same bytes, so the rule is fixed here: diff3 semantics with `git merge-file` output, and golden cases in `packages/shared/test/merge-fixtures/` (base, ours, theirs, expected) that the Rust tests read. Any other merger must pass the same folder.

`close` always returns 0 once the bytes are safe locally. `rift mount` lists merges, conflict copies and unsent saves.

Where `save` is called:

- **Close of a write handle.** Open copies the cached file to a temp file (or starts empty for `create` / `O_TRUNC`) and records `base`: the md5 at open, or `absent`. A dirty close calls `save`. A clean close drops the temp file and takes the server's state.
- **Rename onto an existing file** (how `sed -i`, vim, emacs and JetBrains save): `save(dst, src bytes, base = dst's md5 in our tree)`, then delete `src` with `if_match`. So an atomic save that collides is merged or becomes a conflict copy, the same as an in-place save.
- **Rename to a new name:** `/copy` with `dst_if_match: "absent"`, then delete `src`. If the destination appeared meanwhile, it is the case above. A folder rename goes file by file; if it stops halfway, some files exist under both names and none are lost.
- **Delete** is `DELETE /object` with `if_match`. A 412 means someone changed it: the file stays, with their version.

### W2 — Editor junk stays local

`*.swp`, `*.swo`, `*.swx`, `*~`, `.#*`, `#*#`, `4913`, `.DS_Store`, `._*`, `Thumbs.db`, `.~lock.*#` and the branch's `.riftignore` patterns live only in the mount's scratch folder. They are never uploaded and never polled. Nothing else is special-cased.

### W3 — Autocommit

- 10 s after the last successful upload, the mount commits with `expect` (S3) set to the paths and checksums it staged (`rift mount: N change(s)`).
- A `409 foreign_staged` means someone else has staged work. No commit happens; the mount keeps its writes staged, retries after the next upload or every 60 s, and `rift mount` names the foreign paths. The mount never commits a file it did not write.
- `rift umount` tries a final commit the same way. On a 409 it unmounts anyway and says the mount's writes are still staged for `rift commit`.

### F1 — Failures

| Event | Behaviour |
|---|---|
| Network down | Cached reads work. Uncached reads give `EIO` after 15 s. Saves wait in `tmp/unsent/`. Polls back off to 30 s. |
| Branch deleted | The mount turns read-only; `rift mount` says why. |
| Key revoked | Cached reads only; writes and uncached reads give `EACCES`; unsent saves are kept. |
| `rift-fuse` dies | The mount gives `ENOTCONN`. `rift mount` or `rift umount` runs `fusermount3 -uz DIR` first. |
| Disk full | `ENOSPC`, nothing is uploaded half-written. |

Logs (`~/.rift/mounts/<…>/mount.log`) hold op, path, status and ms. Never a key, a token, a presigned URL or file contents.

Not in v1: symlinks, hard links, xattrs (`ENOTSUP`); `chmod` and `utimens` are no-ops (files show as 0644, so run scripts with `bash x.sh`); no writable shared `mmap` (`ENODEV`); no cross-machine locks; one branch per mount; files up to 5 GiB (single PUT).

## Milestones

1. **Read-only mount.** No server change: `/tree` and `/download-urls` only. R1 without polling, R2, C1.
2. **Writes.** S1, S2, polling, W1 without merge (conflict copies only), W2, F1.
3. **Merge and autocommit.** The 3-way merge in W1 with its fixtures, S3 (and `rift sync` on it), and W3.

## Acceptance

- `rift mount instinct` (about 1,000 files) creates `./instinct`, takes one `/tree`, and is ready in under 2 s. `ls -R` makes no further call.
- With a 100 MiB cache, reading 300 MiB of files leaves the cache at 100 MiB or less.
- On a scratch branch, create, edit, append, truncate, `mkdir -p a/b && echo x > a/b/c`, rename and delete each show in `rift stat` with the matching md5. `vim -c wq` never uploads a `.swp`, `~` or `4913` path.
- A `rift put` to a text file while it is open in the mount, touching other lines: at close the server has both edits. Touching the same lines: the conflict copy holds the mount's bytes, `name` holds the `put` bytes. Same for any binary file.
- The same two cases with `sed -i` in the mount instead of an editor writing in place.
- A `rift rm` of a file while it is open and edited in the mount: at close the file is back with the mount's bytes.
- 20 saves in 5 s make one commit. With another agent's file staged, no commit happens and `rift mount` names it.
- Race: an agent stages a file in a loop while the mount commits in a loop, 1,000 rounds. No commit authored by the mount ever contains the agent's path.
- The Rust merge passes every case in `packages/shared/test/merge-fixtures/`.
- With branch protection off, `main` mounts writable for a key that may write it; with it on, read-only.
- `kill -9` of `rift-fuse`, then `rift umount`, leaves no mount and no process. The next mount sends what was unsent.

## Later

- **Long-poll:** wait on the Phase 5 branch long-poll instead of the 3 s poll.
- **Verified checksums** on the server; multipart above 5 GiB.
- **Range reads** for very large files.
- **Several branches per mount, per-file leases, macOS (FUSE-T), Windows (WinFsp), a mount-scoped token.**
- **Flags** (`--read-only`, `--no-autocommit`, `--cache-size`), if someone asks.

## Decisions

Pass 3 (Gabriel, 2026-11-25), kept: one process that reads the key like the CLI; whole-file cache; md5 compare; 3 s polling; FlashDrive-style conflict names (P5.3 must use the same form); autocommit only when every staged path is ours. Pass 4 closes the race with S3 instead of documenting it.

## Changelog

| Pass | Date | Change |
|------|------|--------|
| 4 | 2026-11-25 | Fixed: rename onto a changed file gave `EBUSY`, so `sed -i` and atomic-save editors lost the merge (now one `save` routine for every write); `main` forced read-only against the "no new rule" line and the current protection flag (now policy only); remote delete of an open file was undefined; a wrong client checksum made a file unreadable; the autocommit race could commit someone else's staged files under the mount's name (now S3, `expect` on `/commit`, also used by `rift sync`); the content merge had no fixed rule another client could match (now diff3 plus shared golden fixtures). Cut: `/move` route and `move` action (`dst_if_match` on `/copy` instead), `rift mv` change, `src_if_match`, `--read-only`, `--no-autocommit`, `--cache-size`, `--status` (bare `rift mount`), the empty-existing-DIR requirement (DIR is optional and created). |
| 3 | 2026-11-25 | One spec replaces pass 2's three. See `history/PHASE11_P11.1_MOUNT_pass3.md`. |
