# P11.3: Later

> **RETIRED by P11.1 pass 3** (2026-11-25) — folded into the Later list of `../PHASE11_P11.1_MOUNT.md`. Links below may not resolve from `history/`.

Status: **DRAFT** (pass 2, 2026-11-25). Design only, and later. Nothing in P11.1 or P11.2 depends on these items. Each one gets its own decision when it starts.

## Why

P11.2 polls, works on one branch, has no locks, and runs on Linux only. Each limit has a known fix, and none of them is needed for a first mount.

## Later items

### L1 — Push instead of poll: the Phase 5 long-poll or events

When the [P5.2](../phase-5/PHASE5_P5.2_HEAD_LONG_POLL.md) D1 long-poll on the branch route is built, the daemon holds one request with `after=<head>`, and on a new head calls `changes-since` (P11.1 D1). This replaces the 3 s poll in P11.2 D7. Nothing else in the mount changes. If an events feed is ever built instead ([P2.14](../phase-2/PHASE2_P2.14_WATCH_METADATA_LARGE_FILES.md) D1, retired for sync by P5.2), the same hook applies.

### L2 — Per-file leases

This is an opt-in advisory lease for files that must not fork, such as a shared notes file or a spreadsheet:

- `POST /lease {branch, path, ttl}` gives one holder for 60 s, renewed while the file is open for write;
- another mount opening the file for write gets `EBUSY`, or with `--lease=wait`, waits;
- reads are never blocked.

The default stays if-match plus conflict copies. [P4.4](../phase-4/PHASE4_P4.4_WRITE_LEASE.md) retired a *branch* lease for sync. A per-file lease for mounts is a different and smaller thing, but it must answer P4.4's objections (stale holders, `--steal`) before it is designed.

### L3 — Several branches in one mount

`rift mount --space S DIR` shows `DIR/<branch>/…` for each branch the key may read. Each branch has its own in-memory tree, and all share one content cache, where the md5 keys dedupe across branches. Writes still go to one branch per path. Branch creation and deletion are not done through `mkdir`/`rmdir` (P2.5 owns who may create branches).

### L4 — macOS: FUSE-T first, File Provider later

- **FUSE-T** serves the FUSE API over a local NFS server, with no kernel extension and no security prompt. `rift-fuse` would build against its libfuse-compatible API. The caching TTLs and `notify_inval_inode` behaviour need re-checking, because NFS caching is looser.
- **File Provider** gives Finder placeholders that download on open. It needs a signed app, so it belongs with the [Phase 7](../phase-7/README.md) desktop app, and would reuse the P11.2 engine through FFI.

### L5 — Windows: WinFsp or Cloud Files

- **WinFsp** gives a FUSE-like mount. `fuser` does not support it, so it needs a `winfsp` front end on the same engine.
- **The Cloud Files API** gives OneDrive-style placeholders and pins, and suits people better.

Both keep the P11.2 rules: if-match, conflict copies, `/move`, and path-scoped commit.

## Open questions

- **Q1.** L2: is a per-file lease wanted at all, given P4.4 was dropped?
- **Q2.** L4 and L5: should anyone build these before Phase 7 decides how the desktop app shows files?
