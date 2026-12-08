# P11.2: Pure mount engine on Linux

> **RETIRED by P11.1 pass 3** (2026-11-25) — do not run. Replaced by `../PHASE11_P11.1_MOUNT.md`: one process instead of a supervisor, a whole-file verified cache instead of blocks, a 3-way text merge, and autocommit only when all staged paths are the mount's. Links below may not resolve from `history/`.

Status: **DRAFT** (pass 2, 2026-11-25). Design only; not BINDING until Gabriel says yes. No program sibling or tickets.
Depends on: [P11.1](PHASE11_P11.1_SERVER_PREREQUISITES.md). Uses the implemented routes: `/tree`, `/download-url(s)`, `/upload-urls`, `/link-batch`, `/object`, `/commit`, `/v1/agent/session`. See [`indexing/CURRENT_CODE_READING.md`](indexing/CURRENT_CODE_READING.md).

## Design explained

`rift mount BRANCH DIR` starts two processes:

- **a small supervisor in the CLI.** It holds the key, as every `rift` command does, and hands out 30-minute session tokens.
- **`rift-fuse`, a Rust daemon on `fuser`.** It serves the filesystem.

There is no clone. On mount the daemon lists the branch once (`/tree`) and keeps the tree in memory. Every few seconds it asks `changes-since` what moved.

Reading a file streams it from storage with HTTP `Range` into a capped cache that evicts the least recently used bytes. Writing goes to a temp file. On close, the daemon uploads it with `if_match` set to the md5 it opened. If the server's copy changed in the meantime, the bytes go to a conflict copy next to it, and nothing is overwritten. A rename is one atomic `/move`. Commits happen in batches and cover only this mount's own paths.

The model is FlashDrive and SpaceFS. The disk holds only what was read recently, up to the cap.

## Decisions

### D1 — Rust daemon on `fuser`

- `packages/fuse` builds one binary, `rift-fuse`, on `fuser` 0.15 with `default-features = false`. It mounts through `fusermount3` with no root and no libfuse headers.
- Dispatch runs on a small thread pool (4 workers). A slow fetch or upload blocks only its own request, never `ls`.
- It is shipped by the installer and `rift update` next to `rift.mjs`, under the same release checksum.

### D2 — Metadata: in memory

- The in-memory tree maps path to `{size, md5, mtime, inode}`, with a folder index. Folders exist when a file is under them. Empty folders made with `mkdir` live in memory until unmount.
- Nothing is stored on disk for metadata. Each mount lists the tree again.
- **Mount:** one recursive `/tree` (1,000 per page, `packages/cli/src/client.ts:331`). The daemon keeps the head commit that listing reports and polls from it (D7).
- `lookup`, `getattr` and `readdir` never touch the network.
- Each local change bumps a generation counter. A poll result older than a local change never overwrites that path. This avoids a false conflict right after an upload.

### D3 — Content cache: md5-keyed, capped, LRU

- `~/.rift/mount-cache/` holds blocks named `<md5>.<block>`, with 4 MiB blocks. A file of 4 MiB or less is a single block.
- Default cap 10 GiB (`--cache-size`), the same default as FlashDrive's `flashdrive mount --cache-size`. LRU by last read, kept in memory. At mount, the index is rebuilt from the blocks' file mtimes. Eviction runs when the cap is passed and drops to 90 %.
- A file's cached blocks are checked against its md5 once all of them are cached. A mismatch drops them and re-stats the path.
- One cache per user, shared by all mounts. The same bytes on two branches are stored once.

### D4 — Reads: batched URLs per folder, bytes on demand

- The first `open` of an uncached file in a folder asks `/download-urls` for every file in that folder whose URL the daemon does not hold (up to 128 paths, `transferLimits.chunk`). That is one call. URLs are kept in memory until 30 s before `expires_at`, which is 300 s by default.
- A file with fresh cached blocks needs no network at all.

### D5 — Streaming reads with `Range`

- `read(offset, len)` maps to blocks. A missing block is one `GET` on the presigned URL with `Range: bytes=A-B` (P11.1 D5). Only the blocks a read touches are fetched.
- An expired URL (403) is re-asked once through `/download-url` for that path. A 404 means the file is gone: the path is marked removed, and the read returns `ENOENT`.

### D6 — Writes: temp file, then upload with `if_match` on close

- `open` for write copies the cached file into `~/.rift/mounts/<…>/tmp/<inode>`, or streams it there, unless `O_TRUNC` is set. `create` starts an empty temp file. The handle records `base`: the md5 at open, or `absent` for a new file.
- `write`, `truncate` and `O_APPEND` go to the temp file. `getattr` reports the temp file's size while it is open.
- `flush`, `fsync` and `release` upload if the file is dirty, in one path for every size: `/upload-urls`, a PUT, then `/link-batch` with `upload_id` (P2.7, P2.9). The cap is 5 GiB (P11.1 D4). Every upload sends `if_match: base`. On success, `base` becomes the new md5, the tree entry is updated, the bytes enter the cache under that md5, and the temp file is removed.
- **Conflict.** A 412, or `status: conflict` from `link-batch` (`lib/transfer.ts:142-144` in `apps/api`), means the server's copy changed since open. The daemon then:
  - writes the bytes to `name (conflict <UTC> <principal>).ext` with `if_match: "absent"`, the FlashDrive form (`report (conflict 20261114T010203Z a1b2c3d4).txt`, from FlashDrive's recovery guide). `<UTC>` is the compact time of the failed upload, `<principal>` is the principal's name (`principals.name`). A collision adds `-2`, `-3`… inside the parentheses. The copy goes beside the original;
  - logs a line and lists it in `rift mount --status`. It returns 0 to the program. The original path shows the server's version after the next poll.

  Nothing is overwritten and nothing is dropped.
- An upload that fails for any other reason keeps the temp file under `tmp/unsent/`, retries with backoff (1, 5, 30 s), and is listed by `rift mount --status`. `release` returns `EIO` only if the first attempt failed and the program waits on `fsync`.

### D7 — Freshness: poll `changes-since`

- Every 3 s by default (`--refresh SECS`), the daemon calls `changes-since?since=<head>` (P11.1 D1). An idle branch costs one small request per poll.
- For each changed path it updates the tree and calls `notify_inval_inode`, so the kernel drops cached pages. The old cache blocks stay until LRU removes them, because their md5 no longer matches anything.
- A `410 resync` reply means one full `/tree` and a rebuilt index.
- A path with an open dirty handle is not changed by a poll. Its `base` decides the conflict at close (D6).
- The long-poll is P11.3 L1. This design works without it.

### D8 — Editor and OS temp files

- These names are local only: kept in the mount's `tmp/scratch/`, never uploaded, never polled:
  `*.swp`, `*.swo`, `*.swx`, `*~`, `.#*`, `#*#`, `4913`, `.DS_Store`, `._*`, `Thumbs.db`, `.~lock.*#`.
  The branch's `.riftignore` patterns (`packages/cli/src/ignore.ts`, ported) are treated the same way.
- **Temp → real rename** (how most editors save) uploads the temp's bytes to the real path with `if_match` set to the real path's md5. That is one write, the same as D6.
- **Real → temp rename** (vim with `backupcopy=no`, some IDEs) is held locally for 10 s. If the real path is created and closed within that window, the result is one upload with the original `base`, not a delete plus a create. If not, the server path is deleted with `if_match`.

### D9 — Rename via `/move`

- `rename(a, b)` calls `POST /move` (P11.1 D2) with `src_if_match` set to a's md5. `dst_if_match` is b's md5 when b exists, and `absent` when it does not or when `RENAME_NOREPLACE` is set.
- A 412 returns `EBUSY` to the program, triggers a poll, and logs the reason. There is no conflict copy here, because the rename was refused and nothing was written.
- A folder rename uses the prefix form and applies the per-item results. A partial result is logged, and the tree shows what the server has.

### D10 — Commit policy

- **Default:** autocommit. Ten seconds after the last successful upload, the daemon calls `POST /commit {paths: <what this mount wrote since the last commit>, message: "rift mount: N change(s)"}` (P11.1 D3). It never commits others' staged work.
- `--no-autocommit` leaves writes staged for `rift commit`, the same as `rift put`.
- `rift umount` makes a final commit when autocommit is on.

### D11 — Keys and sessions: the daemon never holds the key

- The supervisor is a Node process started by `rift mount`. It loads the key from the normal store (credentials file or keychain, `packages/cli/src/config.ts`), mints a session at `POST /v1/agent/session` (30 min, `keyPolicy`, `packages/shared/src/keys.ts:76`), and gives `rift-fuse` only the session token, over its stdin pipe.
- The daemon asks for a new token 5 minutes before expiry, or on a 401 `token_expired`.
- The key never reaches `rift-fuse`: not in argv, the environment, a file or its memory.
- If the supervisor dies, the daemon keeps working until the token ends. After that it serves cached reads only, returns `EACCES` on writes and uncached reads, and says why in `rift mount --status`.
- **Known limit:** a session token works in every space the agent belongs to (`app/v1/agent/session/route.ts` in `apps/api`). A mount-scoped token (one space, one branch, read or write) is a later server ask (Q4).

### D12 — `grep -r` and `find`

- `find`, `ls -R`, `du` and `stat` are metadata only and cost no network.
- `grep -r` reads every byte. On a mount that means streaming the whole branch through the capped cache, evicting as it goes.
- `rift mount --help` says: use `rift grep PATTERN BRANCH:PATH` (server-side RE2, [P2.6](../phase-2/PHASE2_P2.6_GREP_FULL_TEXT_SEARCH.md)) or Phase 8 search.

### D13 — Supervisor, commands, stale mounts

```text
rift mount BRANCH DIR [--space S] [--read-only] [--foreground] [--refresh SECS] [--cache-size SIZE] [--no-autocommit]
rift umount DIR
rift mount --status DIR
```

- `rift mount` checks that `/dev/fuse` and `fusermount3` exist; if not, it says so and suggests `rift clone --lazy` plus `rift sync`. It also checks that `DIR` exists and is empty.
- It starts the supervisor and the daemon, waits until `DIR` appears in `/proc/self/mountinfo` (30 s), prints the PIDs and the log path, and returns. `--foreground` stays attached.
- `main`, protected branches (`isProtectedBranch`, `packages/shared/src/policy.ts:30`) and read-role keys mount `ro`.
- **Supervisor:** restarts the daemon up to 3 times in 60 s. On a crash it runs `fusermount3 -uz DIR` before restarting. Unsent temp files survive in `tmp/unsent/` and are retried by the new daemon.
- **Stale mount:** if `DIR` is still mounted but its daemon is dead (`ENOTCONN`), `rift mount` or `rift umount` runs `fusermount3 -uz DIR` first.
- **`rift mount --status DIR`** lists unsent uploads, conflict copies and any `EACCES` state, from the log.
- **`rift umount DIR`:** finishes uploads, makes the final commit (D10), then unmounts with `fusermount3 -u`, or with `-uz` after 10 s. It exits nonzero and names any file still in `tmp/unsent/`.
- **Logs** (`~/.rift/mounts/<…>/mount.log`) carry op, path, status and ms per network call. They never contain the key, a token, a presigned URL or file contents. File contents are untrusted data and are never interpreted.

### Failure modes

| Event | Behaviour |
|---|---|
| Network down | Cached reads work. An uncached read returns `EIO` after 15 s. Writes stay in `tmp/unsent/` and are retried. Polls back off up to 30 s. |
| Server copy changed while open | A conflict copy at close (D6). The original keeps the server's bytes. |
| Rename source changed | `EBUSY`, nothing moved (D9). |
| Branch deleted | Polls get 404. The mount turns read-only and `rift mount --status` says why. |
| Key revoked or session refused | Cached reads only. Writes and uncached reads return `EACCES`. Unsent files are kept. |
| Daemon crash | `ENOTCONN` until the supervisor restarts it (D13). |
| Disk full in `tmp/` | Writes return `ENOSPC` and nothing is uploaded half-written. |

### Not in v1

Symlinks, hard links and xattrs return `ENOTSUP`. `chmod` and `utimens` succeed as no-ops, because Rift stores no modes. There are no writable shared `mmap`s (`ENODEV`), no locks across machines (if-match plus conflict copies is the whole model, and leases are P11.3 L2), and one branch per mount (P11.3 L3).

## Acceptance

- Mounting `instinct` (about 1,000 files) takes one `/tree` and is ready in under 2 s. `ls -R` and `find` make no further call.
- `cat` of a 50 MiB file streams in 4 MiB ranges, and `head -c 100` of it transfers one block. With `--cache-size 100M`, reading 300 MiB of files leaves the cache at 100 MiB or less.
- On a scratch branch:
  - create, edit, append, truncate, `mkdir -p a/b && echo x > a/b/c`, rename (file and folder), and delete each show up in `rift cat` / `rift stat` with matching md5;
  - `vim -c wq` and "write a temp file, then rename it" each make one upload, and no `.swp`, `~` or `4913` path ever reaches the branch;
  - a 200 MiB file uploads in one PUT, and its `checksum` equals `md5sum`.
- A `rift put` to a file while it is open in the mount: at close, `name (conflict <UTC> <principal>).ext` holds the mount's bytes, `name` holds the `put` bytes, and `rift mount --status` lists it.
- `mv a b` onto an existing `b` that changed remotely gives `EBUSY`, and both stay as they were.
- With autocommit, 20 saves in 5 s make one commit, and another agent's staged file on the same branch stays uncommitted.
- `ps`, `/proc/<pid>/environ` and the log of `rift-fuse` show no `rk_` key. `kill -9` of the daemon is recovered by the supervisor, and `rift umount` leaves no mount and no process.

## Open questions

Decided by Gabriel (2026-11-25):

- **Q1. Autocommit by default** (D10). Yes.
- **Q2. Shared branches are writable.** A read-write mount works on any branch the key may write under `packages/shared/src/policy.ts`, such as `instinct`. Protected branches (`main`) stay `ro`. The mount adds no rule of its own.
- **Q3. FlashDrive-style conflict names** `name (conflict <UTC> <principal>).ext`, as in D6. P5.3 must use the same form. Its draft currently says `name.conflict-…`, so it needs the same change.
- **Q4. Ship with the current any-space session token** (D11). A mount-scoped token is later.
- **Q5. Default cache cap 10 GiB** (D3), as in FlashDrive. Not a share of free disk.

## Changelog

| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 2 | 2026-11-25 | draft | D1–D13 | Rewritten as a pure mount: no clone, in-memory metadata, a capped LRU cache, `Range` reads, if-match writes with conflict copies, `/move`, path-scoped autocommit, a session-only daemon. The id P11.2 was the pass 1 helper for the lazy-clone mount (now in `history/`). | Pass 1's lazy clone plus `rift sync` (a disk copy that grows); a daemon holding the key. | Gabriel, chat 2026-11-25 (t404u) |
| 2.1 | 2026-11-25 | draft | Q1–Q4, D6 | Open questions Q1–Q4 decided: autocommit; shared branches writable; FlashDrive conflict names; any-space session. Conflict name changed to the FlashDrive form. | `name.conflict-<principal>.ext` (P5.3's draft form). | Gabriel, chat 2026-11-25 |
| 2.2 | 2026-11-25 | draft | Q5, D3 | Default cache cap 10 GiB, as FlashDrive. | 2 GiB; a share of free disk. | Gabriel, chat 2026-11-25 |
| 2.3 | 2026-11-25 | draft | D2, D3, D4, D6, D9, D10, D11, D12, D13 | Cut SQLite metadata and the stable inode map; pinned cache blocks; block readahead and folder prefetch; the inline `/put` and multipart upload paths (one upload path, 5 GiB cap); the EXDEV fallback and the "if P11.1 D3 is not live" default; the `.rift-mount-status` file (use `rift mount --status`); `rift mount --list`, `--refresh DIR` and the 500-file grep hint. | SQLite `meta.db`; multipart; pinned blocks; the `.rift-mount-status` file. | Roaster, KBGA-77 (Gabriel, WhatsApp 2026-11-25) |
