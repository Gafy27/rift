# P11.2: Linux helper `rift-fuse` and the mount commands

> **RETIRED by P11.2 pass 2** (2026-11-25) — do not run. Pass 1 of Phase 11 (mount over a lazy clone). Replaced by the pure mount in `../PHASE11_P11.1_SERVER_PREREQUISITES.md` and `../PHASE11_P11.2_LINUX_MOUNT_ENGINE.md`, because the lazy clone grows a disk copy of the branch (Gabriel, 2026-11-25). Links below are relative to the phase folder and may not resolve from `history/`.

Status: **DRAFT** (pass 1, 2026-11-25). Design only; not BINDING until Gabriel says yes. No program sibling or tickets.
Depends on: [P11.1](PHASE11_P11.1_MOUNT_OVER_LAZY_CLONE.md). Uses as is: [P4.1](../phase-4/PHASE4_P4.1_SYNC_DAEMON.md), [P4.3](../phase-4/PHASE4_P4.3_LAZY_PULL.md).

## Design explained

`rift mount` is a CLI command, a long-running Node process. It prepares the backing lazy clone, runs the sync loop, and starts the Rust helper `rift-fuse`. The two talk over a Unix socket that only the user can open. The helper serves the filesystem and asks the CLI for one thing: "make this folder's files real". It also reports which paths changed. The CLI pushes the new snapshot to it after every pull and push.

The helper is small. It is a passthrough filesystem with one hook on `open` and a scratch folder for editor temp files. It holds no key and opens no network connection.

## Decisions

### D1 — `rift-fuse` on `fuser`, pure-Rust mount

- `packages/fuse` builds one binary on the `fuser` crate (0.15, `default-features = false`). It mounts through `fusermount3` and needs neither libfuse headers nor root.
- Checked on navier's box on 2026-11-25: `/dev/fuse` is `crw-rw-rw-` and `fusermount3` is installed. `fuser` 0.15.1 builds with the box's rustc 1.85.
- Dispatch is single-threaded in v1. The only blocking call is a materialize request on `open` (P11.1 D3). Reads and writes are local disk I/O.
- The binary is shipped next to `rift.mjs` by the installer and `rift update`, checked against the same release checksum.

### D2 — Commands

```text
rift mount BRANCH DIR [--space S] [--read-only] [--foreground] [--settle MS]
rift umount DIR
rift mount --list
rift mount --refresh DIR
rift mount --resolve DIR PATH
```

- `DIR` must be an empty folder. `rift mount` resolves the space and key the way every command does, sets up the backing clone (P11.1 D1), starts the loop and the helper, and waits until `DIR` appears in `/proc/self/mountinfo` (30 s timeout). It then prints the PID, the backing folder and the log path and returns. The loop and the helper keep running in the background. `--foreground` stays attached; Ctrl-C unmounts and exits.
- `rift umount DIR` asks the CLI over the socket to finish its current push. If the CLI is gone, it runs `fusermount3 -u DIR`, then `fusermount3 -uz DIR`, and waits for both processes to exit. If there are unpushed changes, it says so, and they stay in the backing clone for the next mount or a `rift sync --once` there.
- State lives in `~/.rift/mounts/<space>/<branch-slug>/mount.json`: PIDs, DIR, the socket path and the log path. `--list` reads these, drops dead ones, and shows each mount's sync state (`syncing`, `stopped: conflict in …`, `stopped: foreign staged …`).

### D3 — The local socket

- `~/.rift/mounts/<…>/ctl.sock`, mode 600 in a 700 folder. One NDJSON message per line.
- **Helper → CLI:**
  - `{"op":"materialize","path":P}` gets `{"ok":true}`, or `{"ok":false,"error":…}`, which the helper turns into `EIO`;
  - `{"op":"changed","paths":[…]}` starts the settle timer.
- **CLI → helper:**
  - `{"op":"snapshot","base_commit":C,"entries":[[path,size,checksum,lazy],…]}`, sent at start and after each pull and push;
  - `{"op":"status","sync":"…"}`, which the helper shows as the read-only file `.rift-mount-status` at the mount root.
- No key, session token or presigned URL ever crosses the socket.

### D4 — POSIX operations

| Op | Served by | Network (through the CLI) |
|---|---|---|
| `lookup`, `getattr`, `readdir` | the snapshot plus the backing folder. Lazy files show their snapshot size; files are 0644, folders 0755, owned by the user | none |
| `open` read, lazy file | `materialize` its folder (P11.1 D3), then pass through | one `/download-urls` per folder, on a miss in `~/.rift/cache` |
| `open` / `read` / `write`, real file | pass through to the backing file | none |
| `create` | a new backing file, or a scratch file for temp names (P11.1 D5) | none |
| `release`, `fsync` | pass through, then `changed` | the push after the settle time |
| `truncate` | materialize if lazy, then pass through, then `changed` | as above |
| `mkdir` / `rmdir` | in the backing folder. Empty folders are never pushed, because Rift has no folders | none |
| `unlink` | remove the backing file (a lazy file loses its snapshot entry), then `changed` | a delete with `ifMatch` in the next batch |
| `rename` | `rename(2)` in the backing folder; moves between scratch and clone (P11.1 D5); a lazy source is materialized first; `RENAME_NOREPLACE` is honoured locally | one batch: a delete plus an add |
| `chmod`, `utimens` | pass through to the backing file. The mode is not pushed (Rift stores none) | none |
| `symlink`, `link`, xattrs | `ENOTSUP` in v1 | none |
| `statfs` | the backing folder's filesystem | none |

### D5 — Kernel caching

The attribute and entry TTL is 1 s, which costs nothing because the helper answers from memory. Page cache is kept for an unchanged file. On each `snapshot`, the helper invalidates the inodes whose checksum changed (`notify_inval_inode`).

### D6 — Read-only mounts

`--read-only` mounts with `ro`, and the CLI runs no push, only the poll and pull. It is forced for `main`, for protected branches (`isProtectedBranch`, `packages/shared/src/policy.ts:30`), and for read-role keys. The server would refuse those writes anyway. Forcing read-only only stops the mount from collecting local edits it can never push.

### D7 — Failure behaviour

| Event | Behaviour |
|---|---|
| Network down | Real and cached files work. A lazy `open` returns `EIO` after the CLI's request fails (15 s). Writes stay local, and the loop retries on the next poll. |
| Sync loop stopped (conflict, foreign staged, 3 busy passes) | The mount stays up, writes stay local, and `.rift-mount-status` and `--list` say why (P11.1 D7). |
| CLI process dies | The helper turns new lazy opens into `EIO`, keeps serving real files, and writes `sync: not running` to the status file. `rift mount` of the same DIR restarts the CLI side against the running helper. |
| Helper dies | `DIR` shows `ENOTCONN`. `rift umount` clears it with `fusermount3 -uz`. The backing clone is intact. |
| Key revoked or expired | The CLI's requests fail with 401. The loop stops with that message. Reads of fetched files keep working. |

### D8 — Logs and secrets

The CLI logs one line per batch, the same as `rift sync`, plus one line per materialize (path, file count, ms). The helper logs mount, unmount and errors only. Neither log contains file contents, keys, tokens or presigned URLs. File contents are data and are never interpreted.

## Acceptance

- `rift mount` and `rift umount` each finish in under 2 s on a 1,000-file branch with a warm backing clone.
- `ps -ef` and `/proc/*/environ` of both processes show no key or token. The socket is `srw-------`.
- `kill -9` of the helper, then `rift umount DIR`, leaves no mount, no process and an intact backing clone. `kill -9` of the CLI keeps fetched files readable.
- The op table (D4) holds for each row, checked with plain shell tools on a scratch branch.

## Open questions

- **Q1.** Should `rift mount` stay one Node process plus the helper (proposed), or should the CLI side run as `rift sync --serve` inside the backing clone, so `rift sync` gains the socket and the mount only adds the helper?
- **Q2.** Should `chmod` be passed through locally (proposed) or return `EPERM`, since Rift stores no modes?
- **Q3.** Should the installer ship `rift-fuse` to everyone, or should the first `rift mount` download it?

## Changelog

| Pass | Date | Status | Ids | Change | Rejected | Picked by |
|------|------|--------|-----|--------|----------|-----------|
| 1 | 2026-11-25 | draft | D1–D8 | First pass. The helper is a passthrough view with a materialize hook; the CLI owns the key, the API and sync. | A helper that holds the key, mints sessions and calls the API itself (earlier same-day draft): it would be a second engine next to the CLI, against Phase 7's one-engine rule. | Gabriel, chat 2026-11-25 (t397u–t400u) |
